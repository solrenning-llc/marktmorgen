"""What the tests of the reviewers' server share (test_runs.py and test_serve.py): a repository made for them and a program
in review.py's place that writes the run it is told to. Nothing is sent anywhere else."""
import json, os, subprocess, sys, tempfile

import publish, runs
from steps import REVIEWERS

COUNT, FAILED = [0], [0]
TMP = tempfile.TemporaryDirectory(); ROOT = TMP.name
TERRA, NEON = REVIEWERS
publish.PAUSE = 0
os.environ.update({k: v for role in ("AUTHOR", "COMMITTER") for k, v in ((f"GIT_{role}_NAME", "t"), (f"GIT_{role}_EMAIL", "t@example.com"))})
os.environ["GITHUB_TOKEN"] = os.environ["OPENROUTER_API_KEY"] = "never-given-to-a-run"


def check(name, got, expected):
    COUNT[0] += 1
    if got != expected: FAILED[0] += 1; print(f"FAIL {name}\n  expected {expected!r}\n  got      {got!r}")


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
          "answer": f"what {who} wrote of {arg('--head')[:7]}", "numbers": None, "cost_known": True, **say.get("record", {})}
names = ("ABERTOS", "INDEFINIDOS", "NOVOS", "FORA") if record["conference"] else ("ACHADOS", "PREEXISTENTES")
if record["numbers"] is None: record["numbers"] = {n: int(n == names[0] and record["verdict"] == "CHANGES") for n in names}
text = json.dumps({"record": record, "comments": [f"{who} of {arg('--head')}: {record['verdict']}", f"record of {who}"]})
def stop(*_): sys.stdout.write(text); sys.stdout.flush(); os._exit(1)
if say.get("wait"):
    signal.signal(signal.SIGTERM, stop); w = os.path.join(here, "waiting"); open(w + ".new", "w").write(str(os.getpid())); os.replace(w + ".new", w); time.sleep(60); sys.exit("never told to end")
time.sleep(say.get("after", 0))
if say.get("dies"): sys.exit("it broke")
sys.stdout.write(text)
''')
runs.HERE = os.path.join(ROOT, "bin")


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


def pull(number=7, head=HEAD, **kw):
    kw = {"repo": "O/R", **kw}
    return {"number": number, "state": "open", "draft": False, "base": {"ref": "main", "repo": {"full_name": "o/r"}}, "user": {"login": kw.get("login", "author")},
            "head": {"sha": head, "ref": kw.get("ref", "claude/x"), "repo": {"full_name": kw.get("repo")} if kw.get("repo", "O/R") else None}}
def settings(**kw):
    state = tempfile.mkdtemp(dir=ROOT)
    limits = lambda uid: {"provider": {"order": ["p"]}, "effort": "high", "max_tokens": 64, "budget": 10, "usual": 4, "max_turns": 45,
                          "tests": {"most": 40, "uid": uid, "gid": uid, "packages": "/p", "browsers": None}}
    return {"repo": "o/r", "author": "author", "branches": ["claude/"], "first": 1, "state": state, "work": ROOT,
            "git": os.path.join(ROOT, "mirror"), "app": "1", "key": "/k", "by": "the app", "daily": 100.0,
            "reviewers": {TERRA: limits(901), NEON: limits(902)}, **kw}
def arg(s, name): return s["argv"][s["argv"].index(name) + 1] if name in s["argv"] else None
def told(**say):
    """Says what each reviewer's run is to write, and forgets what the runs before were started with."""
    open(os.path.join(ROOT, "bin", "seen"), "w").close()
    with open(os.path.join(ROOT, "bin", "say.json"), "w") as f: json.dump({{"terra": TERRA, "neon": NEON}[k]: v for k, v in say.items()}, f)
def started():
    """What each run made since was started with, in the reviewers' order."""
    with open(os.path.join(ROOT, "bin", "seen")) as f: return sorted((json.loads(x) for x in f), key=lambda s: REVIEWERS.index(arg(s, "--model")))
def onto(new): git("push", "-qf", "origin", f"{new}:main"); return new
def refused(what, *args, **kw):
    """How what ends the program, or None."""
    try: what(*args, **kw); return None
    except SystemExit as e: return e.code


def finish():
    """Ends the tests: how many were made, and the exit code."""
    TMP.cleanup()
    print(f"{FAILED[0]} of {COUNT[0]} checks failing." if FAILED[0] else f"{COUNT[0]} checks, all passing.")
    sys.exit(1 if FAILED[0] else 0)
