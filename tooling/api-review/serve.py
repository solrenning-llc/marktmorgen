#!/usr/bin/env python3
"""One pass of the reviewers' server: publishes the runs already made, finds the oldest PR that is owed a review by API
(next_step, steps.py), makes its runs with review.py and publishes them (publish.py). A timer starts it again.

    python3 -I serve.py CONFIG.json

What it knows of a PR is only what GitHub says of it and what is kept in the state's folder, one folder for each PR, with,
for each run n: n.pull, what GitHub said of the PR, and n.plan, both written before the run starts; n.run, what review.py
wrote; n.run.begun, which publish.py makes before its first post; and n.done, once it is published. A pass that stops
anywhere is gone on with by the next one, and never makes a run twice.

It stops asking for runs, on every PR, while there is a run that says the machine or the key needs a person: one that
left nothing, or one the API refused for its key or its credit. It also asks for none that could pass the day's limit.
A PR on which a run was left half published (publish.py) gets no other. What waits for a person is said once in a comment
on its PR, and the author answers there, in a comment that is one of these lines alone:

    Run N counts      or      Run N does not count      or      Publish run N again

A run is published again no sooner than half an hour after it was last begun, so nothing of that time is still to come.

review.py is started with neither GitHub's token nor the API's key, which the machine's own proxy adds (RA (d)).
"""
import collections, datetime, fcntl, fnmatch, hashlib, json, os, re, signal, subprocess, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # python3 -I leaves it out
from app_token import token
from facts import WRITERS, answers, run_facts
from publish import API, belongs, github, need, publish, read_run, refused, turn
import publish as posting
from steps import REVIEWERS, next_step

HERE = os.path.dirname(os.path.abspath(__file__))
KEYS = {"repo", "author", "branches", "first", "state", "work", "git", "app", "key", "by", "daily", "reviewers"}
LIMITS = {"provider", "effort", "max_tokens", "budget", "max_turns", "tests"}
CHECKS = 9                  # the "All checks (...)" of the CI (CV (a))
MORE = 2                    # how many times the limits of a run that did not count its next one has (RA (c))
AGAIN_SECONDS = 1800        # what is waited, from when it was begun, before a run is published again (settled)
RUN_SECONDS = 4 * 3600      # the longest a run may take before it is stopped
REDIS_TESTS = "scripts/test_*_redis.py"   # the tests of the scripts of Redis, on a real one (RA (f))
KEY_REFUSED = re.compile(r'(\bHTTP |"code": ?)(401|402|403)\b')   # by its status, or in the reply's stream
SAID = re.compile(r"Run ([1-9][0-9]*) (counts|does not count)")
AGAIN = re.compile(r"Publish run ([1-9][0-9]*) again")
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


# What GitHub says.

def get(call, path):
    status, reply = call("GET", path)
    need(status == 200, refused("GET", path, status, reply))
    return reply


def pages(call, path, name=None):
    """Every item of a list, page by page."""
    found = []
    for page in range(1, 101):
        reply = get(call, f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}")
        items = reply if name is None else reply[name]
        found += items
        if len(items) < 100: return found
    raise SystemExit(f"GET {path}: more than 100 pages")


def ours(pr, c):
    """Whether the PR is one this server reviews: of the repository itself, never of a fork, by the author, on one of its
    branches, and not older than the first."""
    head = pr["head"]
    return ((head["repo"] or {}).get("full_name", "").lower() == c["repo"].lower() and pr["user"]["login"] == c["author"]
            and head["ref"].startswith(tuple(c["branches"])) and pr["number"] >= c["first"])


def ci(call, repo, head):
    """The CI at a head: green when its nine checks passed, and nothing else (CV (a))."""
    ends = [r["conclusion"] for r in pages(call, f"/repos/{repo}/commits/{head}/check-runs", "check_runs")
            if r["name"].startswith("All checks (")]
    return "green" if ends == ["success"] * CHECKS else "waiting"


def said(comments, author):
    """({run: whether it counts}, as the author last said it on the PR; {run: how many times the author asked for it to be
    published again})."""
    counts, again = {}, collections.Counter()
    for c in comments:
        text = (c["body"] or "").strip()
        if (c["user"] or {}).get("login") != author or c["author_association"] not in WRITERS: continue
        if m := SAID.fullmatch(text): counts[int(m[1])] = m[2] == "counts"
        if m := AGAIN.fullmatch(text): again[int(m[1])] += 1
    return counts, again


# What one PR is owed.

def facts(runs, word, owed):
    """The runs as next_step takes them, on a PR that owes these tests of Redis. A person's word on a run is about whether it counts; one that left nothing has
    no verdict, so it never counts."""
    found = []
    for r in runs:
        if r["record"] is None:
            f = {"who": r["who"], "round": r["round"], "head": r["head"], "reviewed": r["reviewed"], "tests": r["tests"],
                 "ran": False, "redis": False, "counts": False if r["n"] in word else None, "verdict": None, "refused": False, "found": False}
        else:
            f = run_facts(r["record"], r["round"], r["reviewed"], owed)
            if f["counts"] is not False and r["n"] in word: f["counts"] = word[r["n"]]
        found.append(f)
    return found


def earlier(runs, given, who):
    """What a reviewer wrote before on the PR, in order, as a conference is given it: a run that does not count with why."""
    found = []
    for r, f in zip(runs, given):
        if r["who"] != who or r["record"] is None or not (r["record"]["answer"] or "").strip(): continue
        x = {"kind": "conferencia" if r["round"] else "completa", "head": r["head"], "text": r["record"]["answer"]}
        if not f["counts"]: x["why"] = "; ".join(r["record"]["not_counted"]) or "algo ficou sem conferir"
        found.append(x)
    return found


def git(c, *args):
    r = subprocess.run(["git", "-C", c["git"], *args], capture_output=True, text=True, timeout=600)
    need(r.returncode == 0, f"git {args[0]}: {r.stderr.strip()[-300:]}")
    return r.stdout.split("\0" if "-z" in args else "\n")[:-1]


def fetch(c, pr):
    git(c, "fetch", "-q", "--no-tags", "origin", "+refs/heads/main:refs/heads/main", f"+refs/pull/{pr}/head:refs/pr/{pr}")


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
    held = any(x.split(":", 1)[1] in files for at in (bases[0], head) for x in found(c, "-l", "-E", r"redis\.p?call\(", at))
    names = {t: set() for t in tests}
    for x in found(c, "-o", "-E", r"[]A-Za-z0-9_*./[()-]+\.[a-z]+", head, "--", REDIS_TESTS):
        _, test, name = x.split(":", 2); names[test].add(name)
    runs = lambda t: any(n.endswith(".mjs") or n.startswith(("tests/", "./tests/")) for n in names[t])
    return [t for t in tests if t in files or names[t] & files or held and runs(t)]


def found(c, *args):
    """What git grep finds in a commit, a line for each; nothing when it finds none."""
    r = subprocess.run(["git", "-C", c["git"], "grep", "-I", *args], capture_output=True, text=True, errors="replace", timeout=600)
    need(r.returncode in (0, 1), f"git grep: {r.stderr.strip()[-300:]}")
    return r.stdout.splitlines()


def base_of(c, pr, head):
    """(the base of a head, None), or (None, why a review by API does not count on it), after the head is fetched."""
    fetch(c, pr)
    bases = git(c, "merge-base", "--all", "refs/heads/main", head)
    if len(bases) != 1: return None, f"the head {head} has {len(bases)} bases in main"
    files = git(c, "diff", "--no-renames", "--name-only", "-z", bases[0], head)
    held = [f for f in files if any(fnmatch.fnmatchcase(f, p) for p in NOT_BY_API)]
    return (None, f"it changes {', '.join(held)}, and a review by API does not count on such a PR (RA (e))") if held \
        else (bases[0], None)


# The runs.

def plan(c, pull, step, base, day, given):
    """A run to be made, as it is kept, with what GitHub said of its PR."""
    limits = c["reviewers"][step["who"]]; times = MORE if step["more"] else 1
    return {**{k: step[k] for k in ("who", "round", "head", "reviewed", "tests")}, "base": base, "day": day,
            "budget": limits["budget"] * times, "max_turns": limits["max_turns"] * times, "given": given, "pull": pull}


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


def post(c, call, pr, at):
    """Publishes a run on the PR, and keeps that it was done: None, or why it is there in part, or may be, or another one is,
    which a person puts right. When GitHub could not be read, or this machine's disk could not be written, that ends the
    pass instead, and the next one tries again."""
    with turn(c["state"]):
        _, _, comments, sha = read_run(at + ".run", named(at))
        try: publish(comments, sha, c["repo"], pr, c["login"], os.path.realpath(at + ".run") + ".begun", c["state"], call)
        except SystemExit as e:
            if re.search(r"^GET | could not be (made|taken away): ", str(e.code)): raise
            return str(e.code)
    write(at + ".done", "")


def tell(c, call, pr, text):
    """Says something once in a comment of the PR. It is kept as said before it is sent, so one whose answer never came is
    not sent again; one GitHub refused is, by the next pass."""
    folder = os.path.join(c["state"], str(pr)); os.makedirs(folder, exist_ok=True)
    at = os.path.join(folder, f"told-{hashlib.sha256(text.encode()).hexdigest()[:16]}")
    if os.path.exists(at): return
    write(at, ""); path = f"/repos/{c['repo']}/issues/{pr}/comments"; time.sleep(posting.PAUSE)
    status, reply = call("POST", path, {"body": text})
    if status != 201: os.unlink(at); raise SystemExit(refused("POST", path, status, reply))


def free(c, pr, at, times):
    """Makes a run that stopped halfway one not begun, when the author asked for it (times) since it last was, and it was begun
    long enough ago: what it sent without an answer could still arrive until then. publish.py still posts nothing of it
    while any comment of it is on the PR."""
    begun = os.path.realpath(at + ".run") + ".begun"
    if not os.path.exists(begun) or times <= freed(at) or time.time() - os.stat(begun).st_mtime < AGAIN_SECONDS: return
    hold, line = posting.held(c["state"], c["repo"], pr), read(begun)
    if os.path.exists(hold) and read(hold) == line: os.unlink(hold)
    os.unlink(begun); write(at + ".freed", str(times))


def freed(at):
    """How many times the author had asked for the run when it was last made one not begun."""
    return int(read(at + ".freed")) if os.path.exists(at + ".freed") else 0


def publish_runs(c, call, runs, again):
    """Publishes every run kept that is not yet, in order (RA (c)). {PR: why a run of it stopped halfway}, and the author is
    told on that PR what to do; again(PR) is how many times each run of it was asked for again."""
    held = {}
    for pr, mine in runs.items():
        for r in mine:
            if r["record"] is None or os.path.exists(r["at"] + ".done"): continue
            if os.path.exists(r["at"] + ".run.begun"): free(c, pr, r["at"], again(pr)[r["n"]])
            why = post(c, call, pr, r["at"])
            if why is None: continue
            held[pr] = f"run {r['n']} was left half published"; asked = freed(r["at"])
            print(f"#{pr}: run {r['n']}: {why}", file=sys.stderr, flush=True)
            tell(c, call, pr, f"Reviews by API: this PR waits, because run {r['n']} ({r['who']}) was left half published on it{f' again (request {asked})' if asked else ''}. Once none"
                              f" of its comments is left here, the author answers with a comment that is only this line: Publish run {r['n']} again")
            break
    return held


def one_pass(c, call, day, make=make):
    """One pass: what it did, or what it waits for, as a line for each PR."""
    done = []
    for pr, mine in kept(c["state"]).items():   # what a pass that stopped left with no name
        for r in mine:
            if r["record"] is None: keep(c, r["at"])
    runs = kept(c["state"])
    words, asked, halted = {}, {}, False
    def comments(pr):
        found = pages(call, f"/repos/{c['repo']}/issues/{pr}/comments"); words[pr], asked[pr] = said(found, c["author"]); return found
    def again(pr): comments(pr); return asked[pr]
    held = publish_runs(c, call, runs, again)
    for pr, mine in runs.items():
        for r in mine:
            why = halting(r)
            if why is None: continue
            if pr not in words: comments(pr)
            if r["n"] in words[pr]: continue
            halted = True
            tell(c, call, pr, f"Reviews by API: every review waits. Run {r['n']} of this PR ({r['who']}) {why}. Once that is"
                              f" put right, the author answers with a comment that is only this line: Run {r['n']} does not count")
            done.append(f"#{pr}: halted: run {r['n']} {why}")
    for pr in sorted(pages(call, f"/repos/{c['repo']}/pulls?state=open&sort=created&direction=asc"), key=lambda p: p["number"]):
        if not ours(pr, c): continue
        number, head, mine = pr["number"], pr["head"]["sha"], runs.get(pr["number"], [])
        if number in held: done.append(f"#{number}: person: {held[number]}"); continue
        found = comments(number)
        given, why = answers(found, c["author"])
        if given is None: what, detail = "person", why
        else:
            owed = redis_tests(c, number, head)
            f = facts(mine, words[number], owed)
            what, detail = next_step({"open": pr["state"] == "open", "draft": pr["draft"], "base": pr["base"]["ref"],
                                      "head": head, "ci": ci(call, c["repo"], head), "redis": bool(owed)}, f,
                                     changed(c, number, given))
        if what == "run" and not halted:
            base, why = base_of(c, number, head)
            if base is None: what, detail = "person", why
            else:
                plans = [plan(c, pr, s, base, day, None if not s["round"] else
                              {"reviewed": s["reviewed"], "reviews": earlier(mine, f, s["who"]), "answer": given[-1]["text"]})
                         for s in detail]
                left = c["daily"] - spent([r for m in runs.values() for r in m], day)
                if sum(p["budget"] for p in plans) > left: what, detail = "wait", f"the day's limit: {left:.2f} dollars left"
                else:
                    make(c, number, plans, len(mine) + 1)
                    publish_runs(c, call, {number: kept(c["state"])[number]}, again)
                    return done + [f"#{number}: made {len(plans)} runs at {head}"]
        if what in ("person", "ended"): tell(c, call, number, f"Reviews by API at {head}: {what}: {detail}")
        done.append(f"#{number}: {what}: {detail}")
    return done


def main(argv, api=API):
    need(len(argv) == 1, "serve.py CONFIG.json")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit("stopped"))   # so make ends its runs, which then write what they did
    c = config(argv[0])
    with open(os.path.join(c["state"], "lock"), "w") as lock:
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise SystemExit("another pass is going on") from None
        day = datetime.datetime.now(datetime.timezone.utc).date().isoformat()   # the key's day ends at midnight UTC too
        given, c["login"] = token(c["app"], c["key"], c["repo"], {"pull_requests": "write", "checks": "read"}, api)
        call = github(given, api)
        for line in one_pass(c, call, day): print(line, flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
