#!/usr/bin/env python3
"""The tests of serve.py, whole passes of it: with a repository made for them, a GitHub of their own on this machine and
a program in review.py's place that writes the run it is told to. Nothing is sent anywhere else."""
import contextlib, http.server, io, json, os, re, signal, subprocess, sys, tempfile, threading, time

sys.dont_write_bytecode = True   # nothing is left beside the program
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import publish, serve
from steps import REVIEWERS

CHECKS, FAILED = 0, 0
TMP = tempfile.TemporaryDirectory(); ROOT = TMP.name
TERRA, NEON = REVIEWERS
publish.PAUSE = 0
os.environ.update({k: v for role in ("AUTHOR", "COMMITTER") for k, v in ((f"GIT_{role}_NAME", "t"), (f"GIT_{role}_EMAIL", "t@example.com"))})
os.environ["GITHUB_TOKEN"] = os.environ["OPENROUTER_API_KEY"] = "never-given-to-a-run"


def check(name, got, expected):
    global CHECKS, FAILED
    CHECKS += 1
    if got != expected: FAILED += 1; print(f"FAIL {name}\n  expected {expected!r}\n  got      {got!r}")


# The program in review.py's place: what it was started with goes to seen, and it writes what say.json gives for its reviewer.
os.mkdir(os.path.join(ROOT, "bin"))
with open(os.path.join(ROOT, "bin", "review.py"), "w") as f: f.write('''
import json, os, signal, sys, time
here = os.path.dirname(os.path.abspath(__file__)); a = sys.argv
arg = lambda n: a[a.index(n) + 1] if n in a else None
who, at = arg("--model"), arg("--from")
say = json.load(open(os.path.join(here, "say.json"))).get(who, {})
with open(os.path.join(here, "seen"), "a") as f:
    f.write(json.dumps({"argv": a[1:], "env": sorted(os.environ), "given": json.load(open(at)) if at else None}) + "\\n")
record = {"pr": int(arg("--pr")), "head": arg("--head"), "model": who, "conference": a[1] == "conference",
          "tests": [{"path": "tests/a.test.ts", "tree": "head", "args": [], "files": [], "steps": []}] if arg("--tests") else None, "not_counted": [], "verdict": "READY", "ended": "natural", "why": None, "cost": 1.0,
          "answer": f"what {who} wrote of {arg('--head')[:7]}", "numbers": None, **say.get("record", {})}
names = ("ABERTOS", "INDEFINIDOS", "NOVOS", "FORA") if record["conference"] else ("ACHADOS", "PREEXISTENTES")
if record["numbers"] is None: record["numbers"] = {n: int(n == names[0] and record["verdict"] == "CHANGES") for n in names}
text = json.dumps({"record": record, "comments": [f"{who} of {arg('--head')}: {record['verdict']}", f"record of {who}"]})
def stop(*_): sys.stdout.write(text); sys.stdout.flush(); os._exit(1)
if say.get("wait"):
    signal.signal(signal.SIGTERM, stop); open(os.path.join(here, "waiting"), "w").close(); time.sleep(60)
if say.get("dies"): sys.exit("it broke")
sys.stdout.write(text)
''')
serve.HERE = os.path.join(ROOT, "bin")


def git(*args, at="work"):
    return subprocess.run(["git", "-C", os.path.join(ROOT, at), *args], check=True, capture_output=True, text=True).stdout.strip()
def commit(name, text, parent=None):
    """A commit that changes one file, on parent."""
    if parent: git("checkout", "-q", "--detach", parent)
    path = os.path.join(ROOT, "work", name); os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f: f.write(text)
    git("add", "-A"); git("commit", "-qm", name); return git("rev-parse", "HEAD")
for d in ("work", "origin", "mirror"): subprocess.run(["git", "init", "-q", *(["--bare"] if d != "work" else []), "-b", "main", os.path.join(ROOT, d)], check=True)
git("remote", "add", "origin", os.path.join(ROOT, "origin")); git("remote", "add", "origin", os.path.join(ROOT, "origin"), at="mirror")
BASE = commit("lib/a.ts", "1"); git("push", "-q", "origin", "main")
HEAD, FIXED, LAST = commit("lib/a.ts", "2", BASE), commit("lib/a.ts", "3"), commit("lib/a.ts", "4")
git("checkout", "-q", HEAD); git("commit", "-qm", "nothing", "--allow-empty"); SAME = git("rev-parse", "HEAD")   # HEAD's files, in another commit
RUNNER = commit("tests/run.mjs", "x", BASE)
git("mv", "tests/run.mjs", "tests/other.mjs"); git("commit", "-qm", "away")
AWAY = git("rev-parse", "HEAD")
ONE, TWO = commit("one", "1", BASE), commit("two", "2", BASE)   # and two commits that join them both ways: two bases
git("checkout", "-q", ONE); git("merge", "-q", "-m", "join", TWO); JOINED = git("rev-parse", "HEAD")
git("checkout", "-q", TWO); git("merge", "-q", "-m", "join", ONE); CROSSED = git("rev-parse", "HEAD")


class GitHub(http.server.ThreadingHTTPServer):
    """What the program asks GitHub: the PRs, their checks and their comments, which it can post too."""
    daemon_threads = True
    def __init__(self, *prs):
        super().__init__(("127.0.0.1", 0), Handler)
        self.fails = lambda method, path, body: False   # whether GitHub answers a request with 502, and does nothing
        self.prs, self.checks, self.comments, self.posts = {p["number"]: p for p in prs}, {}, {p["number"]: [] for p in prs}, 0
        self.commits = {p["number"]: [] for p in prs}   # every head each PR had
        for p in prs: self.push(p["number"], p["head"]["sha"])
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.call = publish.github("t", f"http://127.0.0.1:{self.server_address[1]}")
    def push(self, pr, head, ends=("success",) * 9):
        self.prs[pr]["head"]["sha"] = head; self.commits[pr].append({"sha": head}); self.checks[head] = ends
        git("push", "-qf", "origin", f"{head}:refs/pull/{pr}/head")
    def comment(self, pr, body, login="author", role="OWNER", **kw):
        self.posts += 1
        c = {"id": self.posts, "body": body, "user": {"login": login}, "author_association": role, "created_at": 1, "updated_at": 1, **kw}
        self.comments[pr].append(c); return c
    def said(self, pr): return [re.sub(r"\A<!-- api-review run [^\n]* -->\n\n", "", c["body"]) for c in self.comments[pr] if (c["user"] or {}).get("login") == "app"]


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def answer(self):
        g = self.server; path, _, query = self.path.removeprefix("/repos/o/r").partition("?")
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        page, size = (int((re.search(rf"\b{k}=(\d+)", query) or [0, d])[1]) for k, d in (("page", 1), ("per_page", 30)))
        cut = lambda x: x[size * (page - 1):size * page]
        status = 200
        if g.fails(self.command, path, body.decode()): status, reply = 502, {}
        elif path == "/pulls": reply = cut(list(g.prs.values()))
        elif m := re.fullmatch(r"/pulls/(\d+)", path): reply = g.prs[int(m[1])]
        elif m := re.fullmatch(r"/pulls/(\d+)/commits", path): reply = cut(g.commits[int(m[1])])
        elif m := re.fullmatch(r"/commits/(\w+)/check-runs", path):
            reply = {"check_runs": cut([{"name": f"other {i}", "conclusion": "failure"} for i in range(95)]
                                       + [{"name": f"All checks ({i})", "conclusion": e} for i, e in enumerate(g.checks[m[1]])])}
        elif m := re.fullmatch(r"/issues/(\d+)/comments", path):
            if self.command == "POST": status, reply = 201, g.comment(int(m[1]), json.loads(body)["body"], "app", "NONE")
            else: reply = cut(g.comments[int(m[1])])
        else: status, reply = 404, {}
        data = json.dumps(reply).encode()
        self.send_response(status); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    do_GET = do_POST = answer


def pull(number=7, head=HEAD, **kw):
    kw = {"repo": "O/R", **kw}
    return {"number": number, "state": "open", "draft": False, "base": {"ref": "main", "repo": {"full_name": "o/r"}}, "user": {"login": kw.get("login", "author")},
            "head": {"sha": head, "ref": kw.get("ref", "claude/x"), "repo": {"full_name": kw.get("repo")} if kw.get("repo", "O/R") else None}}
def settings(**kw):
    state = tempfile.mkdtemp(dir=ROOT)
    limits = lambda uid: {"provider": {"order": ["p"]}, "effort": "high", "max_tokens": 64, "budget": 10, "max_turns": 45,
                          "tests": {"most": 40, "uid": uid, "gid": uid, "packages": "/p", "browsers": None}}
    return {"repo": "o/r", "author": "author", "branches": ["claude/"], "first": 1, "state": state, "work": ROOT,
            "git": os.path.join(ROOT, "mirror"), "app": "1", "key": "/k", "by": "the app", "daily": 100.0,
            "reviewers": {TERRA: limits(901), NEON: limits(902)}, **kw}
def go(g, c, day="2027-01-01", **say):
    """A pass, with what each reviewer's run is told to be: its lines, and what the runs it made were started with."""
    seen = os.path.join(ROOT, "bin", "seen"); open(seen, "w").close()
    with open(os.path.join(ROOT, "bin", "say.json"), "w") as f: json.dump({{"terra": TERRA, "neon": NEON}[k]: v for k, v in say.items()}, f)
    lines = serve.one_pass({**c, "login": "app"}, g.call, day)
    with open(seen) as f: return lines, sorted((json.loads(x) for x in f), key=lambda s: REVIEWERS.index(arg(s, "--model")))
def arg(s, name): return s["argv"][s["argv"].index(name) + 1] if name in s["argv"] else None
CHANGES = {"record": {"verdict": "CHANGES"}}
def answer(n, reviewed, head): return f"Author's answer, round {n}, from the reviewed head {reviewed} to the head {head}\n\nA1: corrected."

# The course of a PR, from its complete reviews to READY.
g, c = GitHub(pull()), settings()
lines, seen = go(g, c, terra=CHANGES)
check("a PR whose CI is green gets the complete review of each reviewer, at its head", lines, [f"#7: made 2 runs at {HEAD}"])
check("each is started as review.py's command line takes it, with its own limits and its own user for the tests",
      [s["argv"] for s in seen], [["full", "--repo", c["git"], "--pr", "7", "--head", HEAD, "--base", BASE, "--model", w, "--provider",
        '{"order": ["p"]}', "--effort", "high", "--max-tokens", "64", "--budget", "10", "--max-turns", "45", "--by", "the app",
        "--work", ROOT, "--tests", json.dumps(c["reviewers"][w]["tests"])] for w in REVIEWERS])
check("and with neither GitHub's token nor the API's key", [{"GITHUB_TOKEN", "OPENROUTER_API_KEY"} & set(s["env"]) for s in seen], [set()] * 2)
check("the runs are published on the PR, in order", g.said(7),
      [f"{TERRA} of {HEAD}: CHANGES", f"record of {TERRA}", f"{NEON} of {HEAD}: READY", f"record of {NEON}"])
lines, seen = go(g, c)
check("while the author has not answered, nothing is run or posted again", (lines, seen, len(g.said(7))),
      ([f"#7: wait: the author's answer to each complete review at {HEAD}"], [], 4))
g.push(7, FIXED); g.comment(7, answer(1, HEAD, FIXED), login="other"); g.comment(7, answer(1, HEAD, FIXED))
lines, seen = go(g, c)
check("the answer gets the conference of each reviewer, with what that reviewer wrote before and the answer, whole",
      (lines, [(s["argv"][0], arg(s, "--head"), arg(s, "--base"), s["given"]) for s in seen]),
      ([f"#7: made 2 runs at {FIXED}"], [("conference", FIXED, BASE, {"reviewed": HEAD, "answer": answer(1, HEAD, FIXED),
        "reviews": [{"kind": "completa", "head": HEAD, "text": f"what {w} wrote of {HEAD[:7]}"}]}) for w in REVIEWERS]))
check("READY from both ends it", (go(g, c), len(g.said(7))), (([f"#7: done: {FIXED}"], []), 8))
g.comments[7] = [x for x in g.comments[7] if x["user"]["login"] != "app"]
check("what was published is not asked for again: a comment taken off the PR later stops no pass", go(g, c),
      ([f"#7: done: {FIXED}"], []))

g, c = GitHub(pull()), settings()
go(g, c, terra=CHANGES); g.push(7, FIXED); g.comment(7, answer(1, HEAD, FIXED)); go(g, c, neon=CHANGES)
g.push(7, LAST); g.comment(7, answer(2, FIXED, LAST) + " Again.")
lines, seen = go(g, c, terra=CHANGES)
check("the second answer gets the second conference, with that answer", [(s["given"]["reviewed"], s["given"]["answer"]) for s in seen],
      [(FIXED, answer(2, FIXED, LAST) + " Again.")] * 2)
lines, seen = go(g, c)
ENDED = f"ended: the second round ended with CHANGES at {LAST} (DC (i))"
check("after which CHANGES ends the PR's reviews, and the author is told", (lines, seen, g.said(7)[-1]),
      ([f"#7: {ENDED}"], [], f"Reviews by API at {LAST}: {ENDED}"))

def answered(head, said):
    """A PR whose first review ended with CHANGES, and what the pass after the author's answer to it says."""
    g, c = GitHub(pull()), settings(); go(g, c, terra=CHANGES); g.push(7, head); g.comment(7, answer(1, HEAD, said)); return go(g, c)
NOTHING = "person: answer 1 changed no file, so who owes its conference is read in the reviews (DC (e))"
DUE = f"with the first conference of {TERRA}, {NEON} at {'9' * 40} still due"
check("an answer that changed no file, at the same head or at another one, or that names a commit nobody has, is for a person",
      [answered(*x) for x in ((HEAD, HEAD), (SAME, SAME), (FIXED, "9" * 40))],
      [([f"#7: {NOTHING}"], [])] * 2 + [([f"#7: person: the head is {FIXED}, {DUE}"], [])])

# What is not reviewed.
g = GitHub(pull(1), pull(2, repo="fork/r"), pull(3, repo=None), pull(4, login="other"), pull(5, ref="other/x"))
check("a fork's PR, another account's, one on another branch and one older than the first are left alone",
      go(g, settings(first=2)), ([], []))
g = GitHub(pull())
def at_ci(*ends): g.checks[HEAD] = ends; return go(g, settings())
check("no run before the nine checks pass, nor when one of them ends otherwise",
      [at_ci(*["success"] * 8), at_ci(*["success"] * 8, None), at_ci(*["success"] * 8, "failure"), at_ci(*["success"] * 9, "cancelled")],
      [([f"#7: wait: the CI, green at the head"], [])] * 4)
g, c = GitHub(pull(7, RUNNER), pull(8)), settings()
lines, seen = go(g, c)
check("a PR that changes what runs the CI's tests goes to a person, who is told on it, and the next PR gets its runs",
      (lines, len(seen), g.said(7)), ([f"#7: person: it changes tests/run.mjs, and a review by API does not count on such a PR (RA (e))",
       f"#8: made 2 runs at {HEAD}"], 2,
       [f"Reviews by API at {RUNNER}: person: it changes tests/run.mjs, and a review by API does not count on such a PR (RA (e))"]))
go(g, c)
check("and is told once", len(g.said(7)), 1)
del g.comments[7][:]; go(g, c)
check("also when what it was told is taken off the PR", g.said(7), [])
g = GitHub(pull(7, AWAY)); git("push", "-qf", "origin", f"{RUNNER}:main")
check("one that takes such a file away under another name is held too", go(g, settings())[0][0].startswith("#7: person: it changes tests/run.mjs"), True)
g = GitHub(pull(7, JOINED)); git("push", "-qf", "origin", f"{CROSSED}:main")
check("one with two bases in main goes to a person", go(g, settings())[0], [f"#7: person: the head {JOINED} has 2 bases in main"])
git("push", "-qf", "origin", f"{BASE}:main")

# Runs that do not count.
g, c = GitHub(pull(7), pull(8)), settings()
lines, seen = go(g, c, neon={"dies": True})
check("a run that wrote nothing is kept as it was planned, and the other one is published", (len(seen), g.said(7)),
      (2, [f"{TERRA} of {HEAD}: READY", f"record of {TERRA}"]))
lines, seen = go(g, c)
WHY = "left nothing: the machine stopped it, or it failed before it could write what it did"
check("and then no PR gets a run, and the author is told on that PR, once", (lines[0], [l[:9] for l in lines[1:]], seen, go(g, c)[1], g.said(7)[2:]),
      (f"#7: halted: run 2 {WHY}", ["#7: perso", "#8: run: "], [], [],
       [f"Reviews by API: every review waits. Run 2 of this PR ({NEON}) {WHY}. Once that is put right, the author answers with a comment"
        " that is only this line: Run 2 does not count",
        f"Reviews by API at {HEAD}: person: whether it counts is read in its text: complete review of {NEON} at {HEAD}"]))
g.comment(7, "Run 2 does not count", login="other"); g.comment(7, "Run 2 does not count", role="NONE"); g.comment(7, "Run 2 does not count.")
check("another account's word, or other words, are not the author's", go(g, c)[1], [])
g.comment(7, " Run 2 does not count\n")
lines, seen = go(g, c)
check("the author's word lets the runs go on, and that one is asked for once more, with higher limits",
      (lines, [(arg(s, "--model"), arg(s, "--budget"), arg(s, "--max-turns")) for s in seen]), ([f"#7: made 1 runs at {HEAD}"], [(NEON, "20", "90")]))
for why, name in (('Permanent: HTTP 402: no credit', "by its status"), ('Permanent: API error in the stream: {"code": 401, "message": "x"}', "in the stream")):
    g, c = GitHub(pull(7), pull(8)), settings()
    go(g, c, terra={"record": {"ended": "stopped", "why": why, "verdict": None, "not_counted": ["parada: x"]}})
    lines, seen = go(g, c)
    check(f"a run the API refused for its key or its credit, {name}, stops every other", (lines[0], seen),
          ("#7: halted: run 1 was refused by the API for its key or its credit", []))
    g.comment(7, "Run 1 does not count")
    check("until the author's word", [arg(s, "--model") for s in go(g, c)[1]], [TERRA])
g, c = GitHub(pull()), settings()
go(g, c, terra={"record": {"pr": 8}})
check("a run that is of another PR is not this one's", (g.said(7)[0], go(g, c)[0][0]), (f"{NEON} of {HEAD}: READY", f"#7: halted: run 1 {WHY}"))
g, c = GitHub(pull()), settings()
go(g, c, terra={"record": {"verdict": "CONFERIR", "not_counted": ["CONFERIR"]}}); g.comment(7, "Run 1 counts")
check("the author's word never makes a run count that its own record says does not", [arg(s, "--budget") for s in go(g, c)[1]], ["20"])
g, c = GitHub(pull()), settings(); SAME_TEXT = {"record": {"verdict": "CONFERIR", "not_counted": ["CONFERIR"]}}
go(g, c, terra=SAME_TEXT); go(g, c, terra=SAME_TEXT)
check("two runs that wrote the same are both published", g.said(7).count(f"{TERRA} of {HEAD}: CONFERIR"), 2)
g, c = GitHub(pull()), settings()
FILTER = 'Permanent: HTTP 403: This content was flagged for possible cybersecurity risk'
go(g, c, terra={"record": {"ended": "stopped", "why": FILTER, "verdict": None, "not_counted": ["parada: x"]}})
lines, seen = go(g, c)
check("one the provider's filter refused is asked for again without tests, with the same limits",
      [(arg(s, "--model"), arg(s, "--tests"), arg(s, "--budget")) for s in seen], [(TERRA, None, "10")])
g, c = GitHub(pull()), settings()
go(g, c, terra=CHANGES); g.push(7, FIXED); g.comment(7, answer(1, HEAD, FIXED))
LEFT = {"record": {"verdict": "CHANGES", "numbers": {"ABERTOS": 0, "INDEFINIDOS": 1, "NOVOS": 0, "FORA": 0}}}
go(g, c, terra=LEFT)
check("a conference with something INDEFINIDO waits for the author's word", go(g, c),
      ([f"#7: person: whether it counts is read in its text: first conference of {TERRA} at {FIXED}"], []))
word = g.comment(7, "Run 3 counts")
check("which may be that it counts", go(g, c)[0], [f"#7: wait: the author's answer to each first conference at {FIXED}"])
word["body"] = "Run 3 does not count"
lines, seen = go(g, c)
check("or that it does not: it is then made again, and is given the one before with why it does not count",
      [(arg(s, "--model"), s["given"]["reviewed"], [(r["kind"], r["head"], r.get("why")) for r in s["given"]["reviews"]]) for s in seen],
      [(TERRA, HEAD, [("completa", HEAD, None), ("conferencia", FIXED, "algo ficou sem conferir")])])

# A PR that changes a script of Redis.
def owed(*heads):
    """The tests of Redis that a PR owes at each head, each by its letter."""
    c = settings(); g = GitHub(pull())
    for h in heads: g.push(7, h); yield "".join(re.fullmatch(r"scripts/test_(.)_redis\.py", t)[1] for t in serve.redis_tests(c, 7, h))
def onto(new): git("push", "-qf", "origin", f"{new}:main"); return new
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
FILTER_RUN = {"record": {"ended": "stopped", "why": FILTER, "verdict": None, "not_counted": ["parada: x"]}}
ran = lambda *names: {"record": {"tests": [{"path": f"scripts/test_{n}_redis.py", "tree": "head", "args": [], "files": [], "steps": [{"step": "s", "code": 0, "limit": None}]} for n in names]}}
NAMED = commit("lib/n.ts", "9", HOLDS)
g, c = GitHub(pull(7, NAMED)), settings(); go(g, c, terra=ran("n"), neon=ran("m", "n"))
check("there two runs that ran each of them are enough", go(g, c), ([f"#7: done: {NAMED}"], []))
g, c = GitHub(pull(7, NAMED)), settings(); go(g, c, terra=ran("n"), neon=ran("m"))
check("and one that left one out waits for a person", (lambda x: (x[0][0][:12], NEON in x[0][0], TERRA in x[0][0], x[1]))(go(g, c)), ("#7: person: ", True, False, []))
onto(NAMED); git("checkout", "-q", NAMED); git("mv", "lib/n.ts", "lib/o.ts"); git("commit", "-qm", "moved")
check("a file that a test names owes it when it is moved too", list(owed(git("rev-parse", "HEAD"))), ["n"]); onto(HOLDS)
one, two = commit("one", "1", HOLDS), commit("two", "2", HOLDS)
git("checkout", "-q", one); git("merge", "-q", "-m", "join", two); both = git("rev-parse", "HEAD")
git("checkout", "-q", two); git("merge", "-q", "-m", "join", one); onto(git("rev-parse", "HEAD"))
check("one with two bases in main owes every test there is", list(owed(both)), ["mntuz"])
check("a run that left nothing ran none of them", [f["redis"] for f in serve.facts([{"n": 0, "who": "a", "round": 0, "head": both, "reviewed": None, "tests": True, "record": None}], {}, ["x"])], [False])
onto(HOLDS)
g, c = GitHub(pull(7, NAMED)), settings()
go(g, c, terra=FILTER_RUN, neon=ran("n"))
check("there a run the provider refused is not made again without tests: a person decides", go(g, c),
      ([f"#7: person: the complete review at {NAMED} does not count, and is not asked for again: {TERRA}: the provider refused it, and without tests it does not count here (RA (f))"], []))
git("push", "-qf", "origin", f"{BASE}:main")

# The day's limit.
g, c = GitHub(pull(7), pull(8), pull(9)), settings(daily=21.0)
go(g, c); lines, seen = go(g, c)
check("no run that could pass the day's limit is made: what the day's runs cost, and the most the next ones may",
      (lines, seen), (["#7: done: " + HEAD] + [f"#{n}: wait: the day's limit: 19.00 dollars left" for n in (8, 9)], []))
check("and the next day has its own", go(g, c, day="2027-01-02")[0][-1], f"#8: made 2 runs at {HEAD}")
c = settings(daily=30.0); g = GitHub(pull(7), pull(8)); go(g, c, neon={"dies": True}); g.comment(7, "Run 2 does not count")
check("a run that left nothing costs its whole limit", go(g, c)[0][0], f"#7: wait: the day's limit: 19.00 dollars left")

# A pass that stops, anywhere.
class Stop(Exception): pass
def stopped(at, g, c):
    """A pass stopped as the function at is called, and the next one: how many runs were made in all, and what is on the PR."""
    kept, made = getattr(serve, at), 0
    def stop(*a, **k): raise Stop
    setattr(serve, at, stop)
    try: made += len(go(g, c)[1])
    except Stop:
        with open(os.path.join(ROOT, "bin", "seen")) as f: made += len(f.readlines())
    finally: setattr(serve, at, kept)
    return made + len(go(g, c)[1]), g.said(7)
ALL = [f"{TERRA} of {HEAD}: READY", f"record of {TERRA}", f"{NEON} of {HEAD}: READY", f"record of {NEON}"]
check("a pass stopped before the runs are named, or before they are published, is gone on with, and no run is made or posted twice",
      [stopped(at, GitHub(pull()), settings()) for at in ("keep", "post")], [(2, ALL)] * 2)
g, c = GitHub(pull()), settings()
kept, serve.write = serve.write, lambda path, text: kept(path, text) if not path.endswith(".done") else (_ for _ in ()).throw(Stop)
try: go(g, c)
except Stop: pass
finally: serve.write = kept
go(g, c)
check("nor is a comment posted twice when the pass stopped before it could say the run was published", g.said(7), ALL)

# A run that stops halfway while it is published.
def once(*wanted):
    """What answers with 502 the first request that has each of the texts wanted, and no other."""
    left = [*wanted]
    def fails(method, path, body):
        for w in left:
            if w in f"{method} {path} {json.loads(body)['body'] if body else ''}": left.remove(w); return True
        return False
    return fails
def quiet(g, c, **say):
    """A pass, with what it says of a run half published put away: its lines, or how it ended, and how many runs it made."""
    with contextlib.redirect_stderr(io.StringIO()):
        try: lines, seen = go(g, c, **say); return lines, len(seen)
        except SystemExit as e: return e.code, None
def quiet_tell(c, g, text):
    """What serve.tell ends with, saying text on the PR."""
    try: return serve.tell(c, g.call, 7, text)
    except SystemExit as e: return e.code
HALF = "run 1 was left half published"
TOLD = (f"Reviews by API: this PR waits, because run 1 ({TERRA}) was left half published on it. Once none of its comments is left here,"
        " the author answers with a comment that is only this line: Publish run 1 again")
g, c = GitHub(pull(7), pull(8)), settings()
g.fails = once("record of " + TERRA)
FAILS = "POST /repos/o/r/issues/7/comments: GitHub answered 502"
check("when GitHub refuses a comment in the middle of a run, that PR waits, with its author told once, no other run and nothing else posted, and the next PR goes on",
      ([quiet(g, c) for _ in "123"], g.said(7)),
      ([([f"#7: made 2 runs at {HEAD}"], 2), ([f"#7: person: {HALF}", f"#8: made 2 runs at {HEAD}"], 2), ([f"#7: person: {HALF}", f"#8: done: {HEAD}"], 0)], [ALL[0], TOLD]))
g.comment(7, "Publish run 1 again", login="other"); g.comment(7, "Publish run 2 again"); g.comment(7, "Publish run 1 again, please"); g.comments[7].pop(0)
g.comment(7, None); g.comment(7, "Publish run 1 again", user=None)
check("another account's word, or one on another run, or other words, does not have it published again", (quiet(g, c)[0][0], g.said(7)), (f"#7: person: {HALF}", [TOLD]))
def waited(c, name):
    """The time a run waits before it is published again, gone by since its file name was made; a minute less leaves it waiting."""
    path = os.path.join(c["state"], "7", name); at = time.time() - serve.AGAIN_SECONDS; os.utime(path, (at + 60, at + 60))
    early = quiet(g, c)[0][0]; os.utime(path, (at, at)); return early
waited(c, "1.run.begun")
check("nor does it go by the time alone", (quiet(g, c)[0][0], g.said(7)), (f"#7: person: {HALF}", [TOLD]))
os.utime(os.path.join(c["state"], "7", "1.run.begun"))
g.comment(7, "Publish run 1 again")
check("nor does the author's, while what was sent the time before could still arrive", (quiet(g, c)[0][0], g.said(7)), (f"#7: person: {HALF}", [TOLD]))
check("whose wait ends half an hour after the run was begun", (waited(c, "1.run.begun"), g.said(7), serve.AGAIN_SECONDS), (f"#7: person: {HALF}", [TOLD], 1800))
g.fails = once("record of " + TERRA)
check("the author's word does, and when it stops halfway again that is said too", (quiet(g, c)[0], quiet(g, c)[0][0], g.said(7)),
      ([f"#7: person: {HALF}", f"#8: done: {HEAD}"], f"#7: person: {HALF}", [TOLD, ALL[0], TOLD.replace("on it.", "on it again (request 1).")]))
kept = [*g.comments[7]]; g.comments[7] = [x for x in kept if ALL[0] not in (x["body"] or "")]; waited(c, "1.run.begun")
check("one word has it published again once", (quiet(g, c)[0][0], [x for x in g.said(7) if x in ALL]), (f"#7: person: {HALF}", []))
os.utime(os.path.join(c["state"], "7", "1.run.begun")); g.comments[7] = kept
g.comment(7, "Publish run 1 again"); g.comment(7, "Publish run 1 again"); here = [*g.comments[7]]
g.comments[7] = [x for x in here if ALL[0] not in (x["body"] or "")]
check("and the wait is from the last time it was begun, however many times it was asked for", (quiet(g, c)[0][0], [x for x in g.said(7) if x in ALL]), (f"#7: person: {HALF}", []))
g.comments[7] = here; waited(c, "1.run.begun")
check("while a comment of the run is on the PR it is not published, whatever was asked", (quiet(g, c)[0][0], g.said(7).count(ALL[0])), (f"#7: person: {HALF}", 1))
g.comments[7] = [x for x in g.comments[7] if ALL[0] not in (x["body"] or "")]
check("and once none is, every run of the PR is, whole and in order", (quiet(g, c)[0][0], [x for x in g.said(7) if x in ALL]), (f"#7: done: {HEAD}", ALL))
g, c = GitHub(pull()), settings()
g.fails = once("record of " + TERRA, "this PR waits")
check("when what is said of it stops halfway too, that ends one pass alone, and the PR waits", ([quiet(g, c)[0] for _ in "123"], g.said(7)),
      ([FAILS, [f"#7: person: {HALF}"], [f"#7: person: {HALF}"]], [ALL[0], TOLD]))
g, c = GitHub(pull(7), pull(8)), settings()
silent = lambda method, path, body=None: (_ for _ in ()).throw(SystemExit("POST x: no answer from GitHub (TimeoutError)")) if method == "POST" else answers(method, path, body)
serve.tell(c, g.call, 7, "one"); answers, g.call = g.call, silent
check("a word whose answer never came is not said again, and one said is said once", (quiet_tell(c, g, "two"), quiet_tell(c, g, "two"), quiet_tell(c, g, "one"), g.said(7)),
      ("POST x: no answer from GitHub (TimeoutError)", None, None, ["one"]))
g, c = GitHub(pull()), settings()
with publish.turn(c["state"]):
    check("no run is published while another one is, by whoever it is", quiet(g, c)[0].endswith("another run is being published: start this one again after it"), True)
check("and it is by the next pass", (quiet(g, c), g.said(7)), (([f"#7: done: {HEAD}"], 0), ALL))
def disk(name, wanted):
    """How a pass ends when the disk refuses os.name of a file whose name ends with wanted, and the next one, with none refused."""
    g, c, real = GitHub(pull()), settings(), getattr(os, name)
    def fake(at, *a, **k):
        if str(at).endswith(wanted): raise OSError(28, "No space left on device")
        return real(at, *a, **k)
    if name == "open": publish.open, real = fake, open
    else: setattr(os, name, fake)
    try: ended = quiet(g, c)[0]
    finally:
        if name == "open": del publish.open
        else: setattr(os, name, real)
    return str(ended).endswith("OSError: No space left on device"), quiet(g, c)[0], g.said(7)
check("a disk that could not be written ends the pass, with nothing said on the PR, and the next one goes on",
      [disk("open", ".begun"), disk("open", ".posting"), disk("unlink", ".posting")], [(True, [f"#7: done: {HEAD}"], ALL)] * 3)
g, c = GitHub(pull()), settings(); g.fails = once("record of " + TERRA); quiet(g, c)
hold = publish.held(c["state"], "o/r", 7); line = open(hold).read()
with open(hold, "w") as f: f.write("another run's")
g.comments[7].clear(); g.comment(7, "Publish run 1 again"); waited(c, "1.run.begun")
check("a run asked for again takes away what holds the PR only when it is its own", (quiet(g, c)[0], [x for x in g.said(7) if x in ALL], open(hold).read()), ([f"#7: person: {HALF}"], [], "another run's"))
g, c = GitHub(pull()), settings(); g.checks[HEAD] = ("success",) * 9
go(g, c, terra={"record": {"head": FIXED}})
check("a run at another head than the one asked for is not this one's", (g.said(7)[0], go(g, c)[0][0]), (f"{NEON} of {HEAD}: READY", f"#7: halted: run 1 {WHY}"))
g, c = GitHub(pull()), settings()
g.fails = once("GET /pulls/7")
try: go(g, c); ended = None
except SystemExit as e: ended = e.code
check("a run that could not be published at all ends the pass, and the next one publishes it", (ended, go(g, c)[0], g.said(7)),
      ("GET /repos/o/r/pulls/7: GitHub answered 502", [f"#7: done: {HEAD}"], ALL))
g, c = GitHub(pull()), settings()
g.fails = lambda method, path, body: method == "GET" and path == "/issues/7/comments" and len(g.said(7)) == 2   # the first run, read after its last post
check("nor is anything said of a run that is whole there when GitHub could not be read", (quiet(g, c)[0], setattr(g, "fails", once()), quiet(g, c)[0], g.said(7)),
      ("GET /repos/o/r/issues/7/comments?per_page=50&page=1: GitHub answered 502", None, [f"#7: done: {HEAD}"], ALL))

# The program itself.
c = settings(); path = os.path.join(ROOT, "config.json")
def configured(**kw):
    with open(path, "w") as f: json.dump({**c, **kw}, f)
    try: serve.config(path); return True
    except SystemExit: return False
check("a configuration that is not whole is refused before anything is asked", [configured(), configured(more=1), configured(repo="r"),
      configured(author=""), configured(branches=[]), configured(branches=[""]), configured(state="x"), configured(git=ROOT + "/none"),
      configured(first="1"), configured(daily=0), configured(reviewers={TERRA: c["reviewers"][TERRA]}),
      configured(reviewers={**c["reviewers"], NEON: {}})], [True] + [False] * 11)
configured()
with open(os.path.join(c["state"], "lock"), "w") as lock:
    import fcntl; fcntl.flock(lock, fcntl.LOCK_EX)
    try: serve.main([path], "http://127.0.0.1:1"); ended = None
    except SystemExit as e: ended = e.code
check("two passes never go on at the same time", ended, "another pass is going on")
g, asked = GitHub(pull()), []
serve.token = lambda *a: asked.append(a) or ("t", "app")
code = f"""
import sys; sys.path.insert(0, {os.path.dirname(os.path.abspath(serve.__file__))!r})
import serve; serve.HERE = {serve.HERE!r}; serve.token = lambda *a: ("t", "app")
serve.main([{path!r}], "http://127.0.0.1:{g.server_address[1]}")
"""
with open(os.path.join(ROOT, "bin", "say.json"), "w") as f: json.dump({w: {"wait": True} for w in REVIEWERS}, f)
p = subprocess.Popen([sys.executable, "-B", "-c", code], stderr=subprocess.PIPE, text=True)
end = time.monotonic() + 20
while not os.path.exists(os.path.join(ROOT, "bin", "waiting")) and time.monotonic() < end: time.sleep(0.02)
time.sleep(0.3); p.send_signal(signal.SIGTERM); err = p.communicate(timeout=30)[1]
check("a pass told to end has its runs end too, and keeps what they wrote", (p.returncode, err, sorted(f for f in os.listdir(os.path.join(c["state"], "7")) if f.endswith(".run"))),
      (1, "stopped\n", ["1.run", "2.run"]))
out = io.StringIO()
with contextlib.redirect_stdout(out): serve.main([path], f"http://127.0.0.1:{g.server_address[1]}")
check("the next one publishes them, with a token for this repository alone that only reads the checks and writes on PRs",
      (out.getvalue(), g.said(7), asked[0][:4]), (f"#7: done: {HEAD}\n", ALL, ("1", "/k", "o/r", {"pull_requests": "write", "checks": "read"})))

TMP.cleanup()
print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
