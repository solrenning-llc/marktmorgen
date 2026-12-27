"""The runs of the reviewers' server (serve.py): its configuration, what it keeps of each run, what git says of a PR, and
the making of a run with review.py. It asks GitHub for nothing but the PR's commits, by git, and posts nothing.

There is one folder for each PR in the state's folder, with, for each run n: n.pull, what GitHub said of the PR, and
n.plan, both written before the run starts; n.given, what a conference is given; n.out and n.err, what review.py wrote
as it went; and n.run, the run's record and comments, once it is whole and is the one asked for. A run with a plan and
no n.run left nothing.

review.py is started with neither GitHub's token nor the API's key, which the machine's own proxy adds (RA (d)).
"""
import fnmatch, json, os, re, subprocess, sys

from facts import run_facts
from publish import belongs, need, read_run
from steps import REVIEWERS

HERE = os.path.dirname(os.path.abspath(__file__))
KEYS = {"repo", "author", "branches", "first", "state", "work", "git", "app", "key", "by", "daily", "reviewers"}
LIMITS = {"provider", "effort", "max_tokens", "budget", "usual", "max_turns", "tests"}   # usual: what a dear run of it costs
MORE = 2                    # how many times the limits of a run that did not count its next one has (RA (c))
RUN_SECONDS = 4 * 3600      # the longest a run may take before it is stopped
REDIS_TESTS = "scripts/test_*_redis.py"   # the tests of the scripts of Redis, on a real one (RA (f))
KEY_REFUSED = re.compile(r'(\bHTTP |"code": ?)(401|402|403)\b')   # by its status, or in the reply's stream
# what decides which tests the CI runs, or whether a failure fails a job: a review by API does not count on a PR that
# changes one of these (RA (e), and item 4 of the DC's "Revisão só em leitura: os testes")
NOT_BY_API = (".github/*", "package.json", "scripts/ci_*", "scripts/ci-*", "scripts/test_ci_*", "tests/run.mjs", "tests/test-runner.mjs",
              "tests/test-config.mjs", "tests/check.ts", "tests/e2e/store-copy-parts.mjs")


def config(path):
    with open(path, encoding="utf-8") as f: c = json.load(f)
    need(type(c) is dict and set(c) == KEYS, f"the configuration gives {', '.join(sorted(KEYS))}")
    need(type(c["repo"]) is str and re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_-][A-Za-z0-9._-]*", c["repo"]), "repo is OWNER/NAME")
    need(all(type(c[k]) is str and c[k] for k in ("author", "app", "key", "by")), "author, app, key and by are texts")
    need(type(c["branches"]) is list and c["branches"] and all(type(b) is str and b for b in c["branches"]),
         "branches is the beginnings of the branches reviewed")
    need(all(type(c[k]) is str and os.path.isabs(c[k]) and os.path.isdir(c[k]) for k in ("state", "work", "git")),
         "state, work and git are existing folders, named from the root")
    need(type(c["first"]) is int, "first is the number of the first PR reviewed")
    need(type(c["daily"]) in (int, float) and c["daily"] > 0, "daily is the most dollars of one day")
    need(type(c["reviewers"]) is dict and set(c["reviewers"]) == set(REVIEWERS)
         and all(type(r) is dict and set(r) == LIMITS for r in c["reviewers"].values()),
         f"reviewers gives {', '.join(sorted(LIMITS))} of each of {', '.join(REVIEWERS)}")
    return c


# What is kept of the runs.

def write(path, text):
    """Puts text in a file whole: it has its name only once it is on the disk."""
    with open(path + ".new", "w", encoding="utf-8") as f: f.write(text); f.flush(); os.fsync(f.fileno())
    os.replace(path + ".new", path); os.sync()


def read(path):
    with open(path, encoding="utf-8") as f: return f.read()


def kept(state):
    """{PR: its runs, in order}, each the plan as it was written, with n, its folder's path without the ending (at), and
    its record, None when the run left nothing."""
    found = {}
    for pr in sorted((d for d in os.listdir(state) if d.isdigit()), key=int):
        folder = os.path.join(state, pr); runs = found[int(pr)] = []
        for n in range(1, len(os.listdir(folder)) + 1):
            at = os.path.join(folder, str(n))
            if not os.path.exists(at + ".plan"): break
            record = json.loads(read(at + ".run"))["record"] if os.path.exists(at + ".run") else None
            runs.append({**json.loads(read(at + ".plan")), "n": n, "at": at, "record": record})
    return found


def named(at):
    """The name publish.py knows a run by, which no other run of this server has: its PR and its number."""
    return "server-run-" + "-".join(at.split(os.sep)[-2:])


def keep(c, at):
    """Gives what a run wrote its name, when it is whole, of the PR and at the head it was asked for; otherwise it stays as it is,
    for a person."""
    if not os.path.exists(at + ".out"): return
    try: of, head, *_ = read_run(at + ".out", named(at)); belongs(at + ".pull", c["repo"], of, head)
    except SystemExit: return
    write(at + ".run", read(at + ".out"))


def halting(run):
    """Why a run stops every other one until a person says whether it counts, or None."""
    r = run["record"]
    if r is None: return "left nothing: the machine stopped it, or it failed before it could write what it did"
    if r["ended"] == "stopped" and not run_facts(r, run["round"], run["reviewed"])["refused"] and KEY_REFUSED.search(r["why"]):
        return "was refused by the API for its key or its credit"
    return None


def spent(runs, day):
    """The most the runs of a day cost: a run that left nothing costs its whole limit."""
    return sum(r["budget"] if r["record"] is None else r["record"]["cost"] for r in runs if r["day"] == day)


# What git says of a PR.

def git(c, *args):
    r = subprocess.run(["git", "-C", c["git"], *args], capture_output=True, text=True, errors="replace", timeout=600)
    need(r.returncode == 0, f"git {args[0]}: {r.stderr.strip()[-300:]}")
    return r.stdout.split("\0" if "-z" in args else "\n")[:-1]


def fetch(c, pr):
    git(c, "fetch", "-q", "--no-tags", "origin", "+refs/heads/main:refs/heads/main", f"+refs/pull/{pr}/head:refs/pr/{pr}")


def found(c, *args):
    """What git grep finds in a commit, with each file's name as it is, ended by a NUL; nothing when it finds none."""
    r = subprocess.run(["git", "-C", c["git"], "grep", "-I", "-z", *args], capture_output=True, text=True, errors="replace", timeout=600)
    need(r.returncode in (0, 1), f"git grep: {r.stderr.strip()[-300:]}")
    return r.stdout


def base_of(c, pr, head):
    """(the base of a head, None), or (None, why a review by API does not count on it), after the head is fetched."""
    fetch(c, pr)
    bases = git(c, "merge-base", "--all", "refs/heads/main", head)
    if len(bases) != 1: return None, f"the head {head} has {len(bases)} bases in main"
    files = git(c, "diff", "--no-renames", "--name-only", "-z", bases[0], head)
    held = [f for f in files if any(fnmatch.fnmatchcase(f, p) for p in NOT_BY_API)]
    return (None, f"it changes {', '.join(held)}, and a review by API does not count on such a PR (RA (e))") if held \
        else (bases[0], None)


def changed(c, pr, given):
    """The author's answers as next_step takes them, with whether each one changed a file. A head that is no commit of the
    repository differs from the other: next_step then gives the answer to a person for its heads."""
    if given: fetch(c, pr)
    differ = lambda a: subprocess.run(["git", "-C", c["git"], "diff", "--quiet", a["reviewed"], a["head"], "--"],
                                      stderr=subprocess.DEVNULL, timeout=600).returncode != 0
    return [{"reviewed": a["reviewed"], "head": a["head"], "changed": a["reviewed"] != a["head"] and differ(a)} for a in given]


def redis_tests(c, pr, head):
    """The tests of the scripts of Redis that a review of the PR has to run (RA (f)), after the head is fetched: those its
    whole diff changes; those that name a file it changes; and, when it changes a file with a call of such a script in it,
    before or after, those that run code of the repository (they name an .mjs, or a file of tests/), for what that code
    reads is not looked into. One too many is no harm: a run that left it out waits for a person."""
    fetch(c, pr)
    tests = fnmatch.filter(git(c, "ls-tree", "-r", "--name-only", "-z", head, "--", "scripts/"), REDIS_TESTS)
    bases = git(c, "merge-base", "--all", "refs/heads/main", head)
    if len(bases) != 1: return tests   # a person has it already (base_of)
    files = set(git(c, "diff", "--no-renames", "--name-only", "-z", bases[0], head))
    held = any(x.split(":", 1)[1] in files for at in (bases[0], head) for x in found(c, "-l", "-E", r"redis\.p?call\(", at).split("\0")[:-1])
    names = {t: set() for t in tests}
    for x in found(c, "-o", "-E", r"[]A-Za-z0-9_*./[()-]+\.[a-z]+", head, "--", REDIS_TESTS).splitlines():
        at, name = x.split("\0"); names[at.split(":", 1)[1]].add(name)
    runs = lambda t: any(n.endswith(".mjs") or n.startswith(("tests/", "./tests/")) for n in names[t])
    return [t for t in tests if t in files or names[t] & files or held and runs(t)]


# The making of a run.

def plan(c, pull, step, base, day, given):
    """A run to be made, as it is kept, with what GitHub said of its PR."""
    limits = c["reviewers"][step["who"]]; times = MORE if step["more"] else 1
    return {**{k: step[k] for k in ("who", "round", "head", "reviewed", "tests")}, "base": base, "day": day,
            "budget": limits["budget"] * times, "usual": limits["usual"] * times, "max_turns": limits["max_turns"] * times, "given": given, "pull": pull}


def command(c, pr, p, at):
    """review.py's command line for a run (its main)."""
    limits = c["reviewers"][p["who"]]
    line = [sys.executable, "-I", os.path.join(HERE, "review.py"), "conference" if p["round"] else "full",
            "--repo", c["git"], "--pr", str(pr), "--head", p["head"], "--base", p["base"], "--model", p["who"],
            "--provider", json.dumps(limits["provider"]), "--effort", limits["effort"],
            "--max-tokens", str(limits["max_tokens"]), "--budget", str(p["budget"]), "--max-turns", str(p["max_turns"]),
            "--by", c["by"], "--work", c["work"]]
    if p["tests"]: line += ["--tests", json.dumps(limits["tests"])]
    if p["round"]: line += ["--from", at + ".given"]
    return line


def make(c, pr, plans, first):
    """Makes the runs of a PR, side by side, numbered from first: each one's plan is kept before any starts, and what it
    wrote once it ended, when it is a run (read_run)."""
    folder = os.path.join(c["state"], str(pr)); os.makedirs(folder, exist_ok=True)
    env = {k: v for k, v in os.environ.items() if k in ("PATH", "HOME", "LANG", "HTTPS_PROXY", "NO_PROXY", "SSL_CERT_FILE")}
    going = []
    for n, p in enumerate(plans, first):
        at = os.path.join(folder, str(n))
        if p["given"] is not None: write(at + ".given", json.dumps(p["given"]))
        write(at + ".pull", json.dumps(p["pull"]))
        write(at + ".plan", json.dumps({k: v for k, v in p.items() if k not in ("given", "pull")}))
    try:
        for n, p in enumerate(plans, first):
            at = os.path.join(folder, str(n))
            with open(at + ".out", "wb") as out, open(at + ".err", "wb") as err:
                going.append((at, subprocess.Popen(command(c, pr, p, at), stdin=subprocess.DEVNULL, stdout=out, stderr=err,
                                                   env=env)))
        for at, child in going: child.wait(RUN_SECONDS)
    finally:   # a run stopped here is told to end, and writes what it did (review.py's SIGTERM)
        for _, child in going:
            if child.poll() is None: child.terminate()
        for at, child in going:
            try: child.wait(600)
            except subprocess.TimeoutExpired: child.kill(); child.wait()
            keep(c, at)
