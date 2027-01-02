#!/usr/bin/env python3
"""The tests of runs.py, with a repository made for them and a program in review.py's place that writes the run it is told
to (bench.py). Nothing is sent anywhere."""
import fcntl, json, math, os, re, sys, tempfile, time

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
check("nor is a limit that is not a number above zero taken", [configured(daily=math.inf), configured(daily="100"), configured(daily=True)]
      + [configured(reviewers={**c["reviewers"], NEON: {**c["reviewers"][NEON], **kw}}) for kw in ({"budget": "30"}, {"budget": -1}, {"usual": 0},
         {"usual": math.nan}, {"budget": math.inf}, {"max_turns": "45"}, {"max_turns": 0}, {"max_turns": 4.5}, {"max_tokens": None})], [False] * 12)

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

# The scripts of Redis that a PR changes, whose tests on a real one a person asks for (RA (f)).
SCRIPT = 'const S = `-- it\'s one\n${TWO}\nredis.call("GET", KEYS[1])`;\n// redis.call( in a comment, and "this one\'s\nconst other = 1;\n'
START = onto(commit("lib/k.ts", 'const TWO = `return 1`;\nconst THREE = 3;\n', commit("lib/s.ts", SCRIPT, BASE)))
def scripts(head):
    """The files said to change such a script, or None where the PR has a base."""
    why = base(head)[1]; m = why and re.fullmatch(r"it changes a script of Redis or its tests \((.*)\), which each reviewer has to run on a real one, as a person asks them to \(RA \(f\)\)", why)
    return m[1].split(", ") if m else why
def of(name, text): return scripts(commit(name, text, START))
check("a change of a script's words holds the PR, wherever in it, and so does a file with one that is new or gone",
      [of("lib/s.ts", SCRIPT.replace(*x)) for x in (("GET", "SET"), ("it's one", "it's two"), ("${TWO}", ""))] + [of("lib/n.ts", "x(`redis.pcall('X')`)"), of("lib/s.ts", "none")],
      [["lib/s.ts"]] * 3 + [["lib/n.ts"], ["lib/s.ts"]])
check("so does a name that it takes in, in its file or in another one, and a call that no text holds",
      [of("lib/s.ts", SCRIPT + "const TWO = 2;\n"), of("lib/k.ts", "const TWO = `return 2`;\nconst THREE = 3;\n"), of("lib/n.ts", "redis.call(1)")],
      [["lib/s.ts"], ["lib/s.ts"], ["lib/n.ts"]])
MORE = "export const FOUR = [\n  ONE,\n  2,\n].join();\nexport const FIVE = `x\n${FOUR.length}`;\nconst SIX = 6;\nconst SEVEN = `${FIVE}`;\n"
LONG = onto(commit("lib/m.ts", MORE, commit("lib/s.ts", SCRIPT.replace("${TWO}", "${SEVEN}${a.SIX}"), START)))
check("so does what a name takes in, by a line of it that says no name, through another file and other names",
      [scripts(commit("lib/m.ts", MORE.replace(*x), LONG)) for x in (("  2,", "  3,"), ("= `x", "= `y"), ("SIX = 6", "SIX = 7"))], [["lib/s.ts"], ["lib/s.ts"], None])
INNER = "function f() {\n  const one = 1;\n  return `redis.call(${one})`;\n}\n"
onto(commit("lib/f.ts", INNER, START)); check("and a name of its own file that is not at the margin", scripts(commit("lib/f.ts", INNER.replace("= 1", "= 2"))), ["lib/f.ts"])
onto(START)
check("and a change to one that a slash in the code makes look like a comment", [scripts(commit("lib/w.ts", "x(/^\\/*/, `redis.call(2)`)", commit("lib/w.ts", "x(/^\\/*/, `redis.call(1)`)", START)))], [["lib/w.ts"]])
check("and a test of one, or what those tests run", [of("scripts/test_n_redis.py", "9"), of("tests/security/a.redis-run.ts", "9"), of("tests/a-journey.ts", "9"), of("scripts/a-redis.mjs", "9")],
      [["scripts/test_n_redis.py"], ["tests/security/a.redis-run.ts"], ["tests/a-journey.ts"], ["scripts/a-redis.mjs"]])
check("any other change holds none: one beside a script, a name after a dot, one it does not take, or a test that only names one",
      [of("lib/s.ts", SCRIPT.replace(*x)) for x in (("other = 1", "other = 2"), ("const other = 1", "other.TWO()"))]
      + [of("lib/k.ts", "const TWO = `return 1`;\nconst THREE = 4;\n"), of("tests/a.test.ts", 'x.includes("redis.call(")'), of("docs/a.md", "`redis.call(1)`")], [None] * 5)
check("the whole diff counts, not what its last commit changes, and a file moved is one gone and one new",
      [scripts(commit("lib/z.ts", "1", commit("lib/s.ts", "none", START))), scripts((git("checkout", "-q", START), git("mv", "lib/s.ts", 'lib/\u00e9 "s.ts'), git("commit", "-qm", "moved"), git("rev-parse", "HEAD"))[-1])],
      [["lib/s.ts"], ["lib/s.ts", 'lib/\u00e9 "s.ts']])
onto(BASE)
git("checkout", "-q", "--orphan", "alone"); git("commit", "-qm", "alone"); ALONE = git("rev-parse", "HEAD")
check("a head with no base in main ends no pass", base(ALONE), (None, f"the head {ALONE} has 0 bases in main"))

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
LEFT = "left no run that can be read: the machine stopped it, or it failed, before or after it began"
check("a run that left nothing, or that is of another PR or at another head, has no record, stops every other and costs its whole limit",
      [made(dies=True), made(record={"pr": 8}), made(record={"head": FIXED})], [(None, LEFT, 10)] * 3)
def ended(why, how="stopped"): return made(record={"ended": how, "why": why, "verdict": None, "not_counted": ["parada: x"]})[1]
KEY = "was refused by the API for its key or its credit"
check("one the API refused for its key or its credit stops every other, and one that ended otherwise does not",
      [ended(w) for w in ("Permanent: HTTP 401: x", "Permanent: HTTP 402: no credit", 'API error in the stream: {"code": 403}', "Permanent: HTTP 500: x",
                          "Permanent: HTTP 403: This content was flagged for possible cybersecurity risk")] + [ended("HTTP 402", "natural")], [KEY] * 3 + [None] * 3)
FULL = "the run ended with an error: SystemExit: no test runs: its disk has less than 2147483648 bytes left"
check("nor any after one on whose machine no test could run", ended(FULL), f"could run no test on this machine ({FULL[-120:]})")
check("a run whose whole cost is not known counts as its limit, or as what is known of it", [made(record={"cost_known": False, "cost": x})[2] for x in (1, 12)], [10, 12])
check("no run is asked for under a name that GitHub does not write as the configuration does", refused(runs.plan, settings(repo="O/r"), pull(), step(TERRA), BASE, "2027-01-01", None),
      "the configuration's repo is not written as GitHub does: o/r")
check("a day's cost is that day's alone", [runs.spent(runs.kept(c["state"])[7], d) for d in ("2027-01-01", "2027-01-02", "2027-01-03")], [1.0, 1.0, 0])
kept, runs.RUN_SECONDS = runs.RUN_SECONDS, 0.5
late = settings(); told(terra={"wait": True})
try: runs.make(late, 7, [FIRST], 1); ends = None
except Exception as e: ends = type(e).__name__
runs.RUN_SECONDS = 1.5; told(terra={"after": 1.2}, neon={"wait": True}); began = time.monotonic()
try: runs.make(settings(), 7, [FIRST, {**AGAIN, "pull": FIRST["pull"]}], 1)
except Exception: pass
both = time.monotonic() - began
runs.RUN_SECONDS = kept
check("a run that takes too long is told to end, and what it wrote then is kept", (ends, runs.kept(late["state"])[7][0]["record"]["model"]), ("TimeoutExpired", TERRA))
check("two side by side have that time together, not one after the other", both < 2.2, True)
with open(os.path.join(ROOT, "lock"), "w") as lock:
    fcntl.flock(lock, fcntl.LOCK_EX); told(terra={"wait": True}); at = os.path.join(ROOT, "bin", "waiting")
    if os.path.exists(at): os.unlink(at)
    pid = os.fork()
    if not pid:   # a pass that the machine kills while its run goes on
        runs.make({**settings(), "lock": [lock.fileno()]}, 7, [FIRST], 1); os._exit(0)
    while not os.path.exists(at): time.sleep(0.01)
    os.kill(pid, 9); os.waitpid(pid, 0)
def free():
    with open(os.path.join(ROOT, "lock"), "w") as f:
        try: fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB); return True
        except BlockingIOError: return False
still = free(); child = int(runs.read(at)); os.kill(child, 15)
while os.path.exists(f"/proc/{child}") and runs.read(f"/proc/{child}/stat").rsplit(")", 1)[1].split()[0] != "Z": time.sleep(0.01)
check("no other pass begins while the run of one that was killed goes on", (still, free()), (False, True))
told(); runs.make(late, 10, [FIRST], 1)
check("the PRs come from the oldest", list(runs.kept(late["state"])), [7, 10])
one = os.path.join(c["state"], "whole"); runs.write(one, "a")
with open(one + ".new", "w") as f: f.write("cut")
runs.write(one, "b")
check("a file is written whole, over the one before, and leaves no other", (runs.read(one), [f for f in os.listdir(c["state"]) if f.startswith("whole")]), ("b", ["whole"]))

finish()
