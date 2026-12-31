"""The runs of the reviewers' server (serve.py): its configuration, what it keeps of each run, what git says of a PR, and
the making of a run with review.py. It asks GitHub for nothing but the PR's commits, by git, and posts nothing.

There is one folder for each PR in the state's folder, with, for each run n: n.pull, what GitHub said of the PR, and
n.plan, both written before the run starts; n.given, what a conference is given; n.out and n.err, what review.py wrote
as it went; and n.run, the run's record and comments, once it is whole and is of the PR and at the head asked for. A run
with a plan and no n.run left nothing that can be read, or never began.

review.py is started with neither GitHub's token nor the API's key, which the machine's own proxy adds (RA (d)).
"""
import fnmatch, json, math, os, re, subprocess, sys, time

from facts import run_facts
from publish import belongs, need, read_run
from steps import REVIEWERS

HERE = os.path.dirname(os.path.abspath(__file__))
KEYS = {"repo", "author", "branches", "first", "state", "work", "git", "app", "key", "by", "daily", "reviewers"}
LIMITS = {"provider", "effort", "max_tokens", "budget", "usual", "max_turns", "tests"}   # usual: what a dear run of it costs
MORE = 2                    # how many times the limits of a run that did not count its next one has (RA (c))
RUN_SECONDS = 4 * 3600      # the longest a run may take before it is stopped
# the tests of the scripts of Redis, on a real one (RA (f)), and what they run
REDIS_TESTS = ("scripts/test_*_redis.py", "scripts/*-redis.mjs", "tests/security/*", "tests/*-journey.ts")
KEY_REFUSED = re.compile(r'(\bHTTP |"code": ?)(401|402|403)\b')   # by its status, or in the reply's stream
NO_TESTS = "no test runs: "   # how review.py says that the machine cannot run one (its disk is full, or runs before it hang)
CALL = re.compile(r"\bredis\.p?call\(")
TEXTS = re.compile(r"""//[^\n]*|/\*.*?\*/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`""", re.S)   # what the code quotes, and its comments
NAME = re.compile(r"(?<![.\w$])[A-Za-z_$][\w$]*")
DECLARED = re.compile(r"^(?:export )?(?:default )?(?:async )?(?:const|let|var|function\*?|class) ([A-Za-z_$][\w$]*)", re.M)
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
    number = lambda x, *kinds: type(x) in kinds and 0 < x < math.inf
    need(number(c["daily"], int, float), "daily is the most dollars of one day")
    need(type(c["reviewers"]) is dict and set(c["reviewers"]) == set(REVIEWERS)
         and all(type(r) is dict and set(r) == LIMITS for r in c["reviewers"].values()),
         f"reviewers gives {', '.join(sorted(LIMITS))} of each of {', '.join(REVIEWERS)}")
    need(all(number(r[k], int, float) for r in c["reviewers"].values() for k in ("budget", "usual"))
         and all(number(r[k], int) for r in c["reviewers"].values() for k in ("max_tokens", "max_turns")), "each limit is a number above zero")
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
    if r is None: return "left no run that can be read: the machine stopped it, or it failed, before or after it began"
    if r["ended"] == "stopped" and not run_facts(r, run["round"], run["reviewed"])["refused"] and KEY_REFUSED.search(r["why"]):
        return "was refused by the API for its key or its credit"
    if r["ended"] == "stopped" and NO_TESTS in r["why"]: return f"could run no test on this machine ({r['why'][-120:]})"
    return None


def spent(runs, day):
    """What the runs of a day cost, at most: one whose whole cost is not known counts as its limit, or as what is known of it
    where that is more."""
    def cost(run):
        r = run["record"]
        return run["budget"] if r is None else r["cost"] if r["cost_known"] else max(run["budget"], r["cost"])
    return sum(cost(r) for r in runs if r["day"] == day)


# What git says of a PR.

def git(c, *args):
    r = subprocess.run(["git", "-C", c["git"], *args], capture_output=True, text=True, errors="replace", timeout=600)
    need(r.returncode == 0 or args[0] == "merge-base" and r.returncode == 1, f"git {args[0]}: {r.stderr.strip()[-300:]}")   # 1: no base
    return r.stdout.split("\0" if "-z" in args else "\n")[:-1]


def fetch(c, pr):
    git(c, "fetch", "-q", "--no-tags", "origin", "+refs/heads/main:refs/heads/main", f"+refs/pull/{pr}/head:refs/pr/{pr}")


def base_of(c, pr, head):
    """(the base of a head, None), or (None, why a review by API does not count on it), after the head is fetched."""
    fetch(c, pr)
    bases = git(c, "merge-base", "--all", "refs/heads/main", head)
    if len(bases) != 1: return None, f"the head {head} has {len(bases)} bases in main"
    files = git(c, "diff", "--no-renames", "--name-only", "-z", bases[0], head)
    held = [f for f in files if any(fnmatch.fnmatchcase(f, p) for p in NOT_BY_API)]
    if held: return None, f"it changes {', '.join(held)}, and a review by API does not count on such a PR (RA (e))"
    scripts = redis_scripts(c, bases[0], head, files)
    if scripts: return None, (f"it changes a script of Redis or its tests ({', '.join(scripts)}), which each reviewer has to run"
                              " on a real one, as a person asks them to (RA (f))")
    return bases[0], None


def changed(c, pr, given):
    """The author's answers as next_step takes them, with whether each one changed a file. A head that is no commit of the
    repository differs from the other: next_step then gives the answer to a person for its heads."""
    if given: fetch(c, pr)
    differ = lambda a: subprocess.run(["git", "-C", c["git"], "diff", "--quiet", a["reviewed"], a["head"], "--"],
                                      stderr=subprocess.DEVNULL, timeout=600).returncode != 0
    return [{"reviewed": a["reviewed"], "head": a["head"], "changed": a["reviewed"] != a["head"] and differ(a)} for a in given]


def redis_scripts(c, base, head, files):
    """Which of the product's files have a script of Redis that the files changed from base to head change, and which of
    those files are tests of one. A script is a text of the code that calls Redis, a comment too. It changes when its
    words do, or when something that it takes in (${NAME}) does: a name on a changed line of its own file, or one
    declared at the margin of any file whose declaration changed, or takes in another one that did; in a file that the
    PR leaves as it is, only one that begins its ${...}. A changed file with a call outside such a text, and one of
    REDIS_TESTS, count whole. What is put in a script any other way is not seen."""
    ours = [p for p in files if p.endswith((".ts", ".tsx", ".mjs", ".js")) and not p.startswith("tests/")]
    held = {p for p in files if any(fnmatch.fnmatchcase(p, t) for t in REDIS_TESTS)}
    texts, changed = {p: [shown(c, at, p) for at in (base, head)] for p in ours}, set()
    for before, after in texts.values():
        was, now = map(declared, (before, after)); changed |= {n for n in {**was, **now} if was.get(n) != now.get(n)}
    fresh = changed
    while fresh:   # what takes in a name that changed changes too
        for p in taking(c, head, sorted(fresh)): texts.setdefault(p, [shown(c, head, p)] * 2)
        fresh = {n for _, after in texts.values() for n, text in declared(after).items() if taken(text) & changed} - changed
        changed |= fresh
    for path, (before, after) in texts.items():
        was, now = ([t for t in TEXTS.findall(x) if CALL.search(t)] for x in (before, after))
        lines = "\n".join(l[1:] for l in git(c, "diff", "--no-renames", "-U0", base, head, "--", path)[4:] if l[:1] in "+-") if path in ours and now else ""
        loose = path in ours and any(CALL.search(TEXTS.sub("", x)) for x in (before, after))
        if was != now or loose or {n for t in now for n in taken(t)} & (changed | set(NAME.findall(lines))): held.add(path)
    return sorted(held)


def declared(code):
    """{name: the text from its declaration, at the margin, to the next one}."""
    parts = DECLARED.split(code); return dict(zip(parts[1::2], parts[2::2]))


def taken(text):
    """The names that a text takes in: those inside each ${...}, but not one after a dot."""
    return {n for e in re.findall(r"\$\{([^}]*)", text) for n in NAME.findall(e)}


def taking(c, at, names):
    """The product's files that begin a ${...} with one of these names, at a commit."""
    asked = [x for n in names for x in ("-e", "${" + n)]
    r = subprocess.run(["git", "-C", c["git"], "grep", "-l", "-I", "-z", "-F", *asked, at, "--", "lib", "app", "components"],
                       capture_output=True, text=True, errors="replace", timeout=600)
    need(r.returncode in (0, 1), f"git grep: {r.stderr.strip()[-300:]}")
    return [x.split(":", 1)[1] for x in r.stdout.split("\0")[:-1]]


def shown(c, at, path):
    """A file of a commit, and nothing when it is not there."""
    r = subprocess.run(["git", "-C", c["git"], "show", f"{at}:{path}"], capture_output=True, text=True, errors="replace", timeout=600)
    return r.stdout if r.returncode == 0 else ""


# The making of a run.

def plan(c, pull, step, base, day, given):
    """A run to be made, as it is kept, with what GitHub said of its PR."""
    need(pull["base"]["repo"]["full_name"] == c["repo"], f"the configuration's repo is not written as GitHub does: {pull['base']['repo']['full_name']}")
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
    wrote once it ended, when it is a run (read_run). A run holds the pass's lock (c["lock"]) too, so no other pass begins
    while one that this program could not end still goes on."""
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
                                                   env=env, pass_fds=c.get("lock", ()))))
        end = time.monotonic() + RUN_SECONDS
        for at, child in going: child.wait(max(0, end - time.monotonic()))
    finally:   # a run stopped here is told to end, and writes what it did (review.py's SIGTERM)
        for _, child in going:
            if child.poll() is None: child.terminate()
        for at, child in going:
            try: child.wait(600)
            except subprocess.TimeoutExpired: child.kill(); child.wait()
            keep(c, at)
