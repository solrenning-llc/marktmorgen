#!/usr/bin/env python3
"""The tests of runs.py, with a repository made for them and a program in review.py's place that writes the run it is told
to (bench.py). Nothing is sent anywhere."""
import json, os, re, sys, tempfile

sys.dont_write_bytecode = True   # nothing is left beside the program
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import runs
from bench import *

# The configuration.
c = settings(); path = os.path.join(ROOT, "config.json")
def configured(**kw):
    with open(path, "w") as f: json.dump({k: v for k, v in {**c, **kw}.items() if v is not ...}, f)
    try: runs.config(path); return True
    except SystemExit: return False
check("a configuration that is not whole is refused before anything is asked", [configured(), configured(more=1), configured(by=...), configured(repo="r"),
      configured(author=""), configured(branches=[]), configured(branches=[""]), configured(state="x"), configured(state="."), configured(git=ROOT + "/none"),
      configured(first="1"), configured(daily=0), configured(reviewers={TERRA: c["reviewers"][TERRA]}),
      configured(reviewers={**c["reviewers"], NEON: {}})], [True] + [False] * 13)

# What git says of a PR.
def pushed(head, pr=7): git("push", "-qf", "origin", f"{head}:refs/pull/{pr}/head"); return head
def base(head): return runs.base_of(c, 7, pushed(head))
NOT_HERE = "and a review by API does not count on such a PR (RA (e))"
check("the base of a head is where its branch left main, even when main went on", [base(HEAD), onto(ONE) and base(HEAD), onto(BASE) and base(LAST)], [(BASE, None)] * 3)
check("one that changes what decides the tests the CI runs has none, nor one that takes such a file away",
      [base(RUNNER), (onto(RUNNER), base(AWAY))[1], (onto(BASE), base(commit(".github/workflows/a.yml", "x", BASE)))[1]],
      [(None, f"it changes {f}, {NOT_HERE}") for f in ("tests/run.mjs", "tests/run.mjs", ".github/workflows/a.yml")])
onto(CROSSED); check("nor one with two bases in main", base(JOINED), (None, f"the head {JOINED} has 2 bases in main")); onto(BASE)
check("a head that GitHub does not have ends the pass", re.sub(r":.*", "", refused(runs.base_of, c, 8, HEAD), flags=re.S), "git fetch")
def answered(a, b): return runs.changed(c, 7, [{"reviewed": a, "head": b, "id": 1, "text": "x"}])[0]["changed"]
check("an answer changed a file when the two heads differ in one, or when one of them is no commit here",
      [answered(HEAD, FIXED), answered(HEAD, HEAD), answered(HEAD, pushed(SAME)), answered(HEAD, "9" * 40), answered("9" * 40, "9" * 40)], [True, False, False, True, False])

# The tests of Redis that a PR owes (RA (f)).
def owed(*heads):
    """The tests of Redis that a PR owes at each head, each by its letter."""
    for h in heads: yield "".join(re.fullmatch(r"scripts/test_(.)_redis\.py", t)[1] for t in runs.redis_tests(c, 7, pushed(h)))
NONE = commit("lib/s.ts", 'const S = `redis.call("GET", KEYS[1])`', BASE)
for test, text in {"n": 'read("lib/n.ts"), read("lib/[id]/a.ts")', "m": 'run("x.mjs")', "t": "ROOT, 'tests/j/*.run.ts'", "u": "['./tests/a.ts']", "z": "the lib/tests/z.ts of it"}.items():
    TESTS = commit(f"scripts/test_{test}_redis.py", text)
commit("scripts/sub/test_q_redis.py.txt", "lib/n.ts"); HOLDS = onto(commit("scripts/test_v_redis.mjs", "lib/n.ts"))
git("rm", "-q", "lib/s.ts"); git("commit", "-qm", "gone"); GONE = git("rev-parse", "HEAD")
check("a file with a call of such a script, before or after, owes the tests that run code, whatever they name",
      list(owed(commit("lib/s.ts", "none", HOLDS), GONE, commit("lib/t.ts", "redis.pcall('X')", HOLDS))), ["mtu"] * 3)
check("a file that a test names owes that test, though it has no call, and those too when it has one",
      list(owed(commit("lib/n.ts", "9", HOLDS), commit("lib/[id]/a.ts", "9", HOLDS), commit("lib/n.ts", "redis.call(1)", HOLDS))), ["n", "n", "mntu"])
check("a test that changes, or that is new, is owed itself", list(owed(commit("scripts/test_z_redis.py", "9", HOLDS), commit("scripts/test_w_redis.py", "9", HOLDS))), ["z", "w"])
check("any other change owes none", list(owed(commit("lib/z.ts", "redisXcall()", HOLDS), commit("lib/a.ts", "9", HOLDS))), ["", ""])
check("its whole diff counts, not what its last commit changes", list(owed(commit("lib/z.ts", "1", commit("lib/s.ts", "none", HOLDS)))), ["mtu"])
NAMED = onto(commit("lib/n.ts", "9", HOLDS)); git("checkout", "-q", NAMED); git("mv", "lib/n.ts", "lib/o.ts"); git("commit", "-qm", "moved")
check("a file that a test names owes it when it is moved too", list(owed(git("rev-parse", "HEAD"))), ["n"]); onto(HOLDS)
one, two = commit("one", "1", HOLDS), commit("two", "2", HOLDS)
git("checkout", "-q", one); git("merge", "-q", "-m", "join", two); both = git("rev-parse", "HEAD")
git("checkout", "-q", two); git("merge", "-q", "-m", "join", one); onto(git("rev-parse", "HEAD"))
check("one with two bases in main owes every test there is", list(owed(both)), ["mntuz"])
onto(HOLDS)
ODD = commit("lib/\u00e9 \"a.ts", "redis.call(1)", HOLDS)
check("a name that git would quote is read as it is", list(owed(ODD)), ["mtu"]); onto(BASE)

# The making of a run.
def step(who, **kw): return {"who": who, "round": 0, "head": HEAD, "reviewed": None, "tests": True, "more": False, **kw}
GIVEN = {"reviewed": HEAD, "reviews": [], "answer": "A1: corrected."}
FIRST = runs.plan(c, pull(), step(TERRA), BASE, "2027-01-01", None)
AGAIN = runs.plan(c, pull(7, FIXED), step(NEON, round=1, head=FIXED, reviewed=HEAD, tests=False, more=True), BASE, "2027-01-02", GIVEN)
check("a run asked for again after a limit has twice its limits", [(p["budget"], p["max_turns"]) for p in (FIRST, AGAIN)], [(10, 45), (20, 90)])
def line(kind, head, who, budget, turns, *more):
    return [kind, "--repo", c["git"], "--pr", "7", "--head", head, "--base", BASE, "--model", who, "--provider", '{"order": ["p"]}', "--effort", "high",
            "--max-tokens", "64", "--budget", budget, "--max-turns", turns, "--by", "the app", "--work", ROOT, *more]
told(); runs.make(c, 7, [FIRST, AGAIN], 1); folder = os.path.join(c["state"], "7")
check("each run is started as review.py's command line takes it, a conference with its file and one without tests with none",
      [s["argv"] for s in started()], [line("full", HEAD, TERRA, "10", "45", "--tests", json.dumps(c["reviewers"][TERRA]["tests"])),
                                       line("conference", FIXED, NEON, "20", "90", "--from", os.path.join(folder, "2.given"))])
check("a conference's file has what it was given, and no run is given GitHub's token or the API's key",
      [(s["given"], {"GITHUB_TOKEN", "OPENROUTER_API_KEY"} & set(s["env"])) for s in started()], [(None, set()), (GIVEN, set())])
check("each is kept with its plan and its record, by its number, and by no name of another",
      [(r["n"], r["who"], r["day"], r["head"], r["record"]["model"], runs.named(r["at"]), "pull" in r) for r in runs.kept(c["state"])[7]],
      [(1, TERRA, "2027-01-01", HEAD, TERRA, "server-run-7-1", False), (2, NEON, "2027-01-02", FIXED, NEON, "server-run-7-2", False)])
def made(pr=7, **say):
    """What is kept of one run of TERRA, told what to write: its record's verdict, or None, and why it stops every other."""
    c = settings(); told(terra=say); runs.make(c, pr, [FIRST], 1); r = runs.kept(c["state"])[pr][0]
    return r["record"] and r["record"]["verdict"], runs.halting(r), runs.spent([r], "2027-01-01")
LEFT = "left nothing: the machine stopped it, or it failed before it could write what it did"
check("a run that left nothing, or that is of another PR or at another head, has no record, stops every other and costs its whole limit",
      [made(dies=True), made(record={"pr": 8}), made(record={"head": FIXED})], [(None, LEFT, 10)] * 3)
def ended(why, how="stopped"): return made(record={"ended": how, "why": why, "verdict": None, "not_counted": ["parada: x"]})[1]
KEY = "was refused by the API for its key or its credit"
check("one the API refused for its key or its credit stops every other, and one that ended otherwise does not",
      [ended(w) for w in ("Permanent: HTTP 401: x", "Permanent: HTTP 402: no credit", 'API error in the stream: {"code": 403}', "Permanent: HTTP 500: x",
                          "Permanent: HTTP 403: This content was flagged for possible cybersecurity risk")] + [ended("HTTP 402", "natural")], [KEY] * 3 + [None] * 3)
check("a day's cost is that day's alone", [runs.spent(runs.kept(c["state"])[7], d) for d in ("2027-01-01", "2027-01-02", "2027-01-03")], [1.0, 1.0, 0])
kept, runs.RUN_SECONDS = runs.RUN_SECONDS, 0.5
late = settings(); told(terra={"wait": True})
try: runs.make(late, 7, [FIRST], 1); ends = None
except Exception as e: ends = type(e).__name__
runs.RUN_SECONDS = kept
check("a run that takes too long is told to end, and what it wrote then is kept", (ends, runs.kept(late["state"])[7][0]["record"]["model"]), ("TimeoutExpired", TERRA))
one = os.path.join(c["state"], "whole"); runs.write(one, "a")
with open(one + ".new", "w") as f: f.write("cut")
runs.write(one, "b")
check("a file is written whole, over the one before, and leaves no other", (runs.read(one), [f for f in os.listdir(c["state"]) if f.startswith("whole")]), ("b", ["whole"]))

finish()
