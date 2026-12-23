#!/usr/bin/env python3
"""The tests of publish.py, against a GitHub of its own on this machine: nothing is sent anywhere else."""
import contextlib, http.server, io, json, os, signal, socket, subprocess, sys, tempfile, threading, time
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True   # nothing is left beside the program
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import publish as P

for name in [n for n in os.environ if n.lower().endswith("_proxy")]: del os.environ[name]   # the GitHub here is reached with no proxy
P.PAUSE, WHOLE = 0.0, P.WHOLE
ME = "app[bot]"
TMP = tempfile.TemporaryDirectory()
CHECKS, FAILED, TOKEN = 0, 0, "synthetic-token-of-the-test"


def check(name, got, expected):
    global CHECKS, FAILED
    CHECKS += 1
    if got != expected: FAILED += 1; print(f"FAIL {name}\n  expected {expected!r}\n  got      {got!r}")


class GitHub(http.server.ThreadingHTTPServer):
    """The PR's comments, (number, login, text) each, and what a request met: how(n, method, path) may give the answer of
    the nth request, or None for GitHub's own. keeps gives the text GitHub keeps of a comment; poster is the token's."""
    daemon_threads = True

    def __init__(self, how=lambda n, method, path: None, before=(), keeps=lambda text: text, poster=ME):
        super().__init__(("127.0.0.1", 0), Handler)
        self.comments, self.how, self.keeps, self.poster, self.seen, self.tokens = list(before), how, keeps, poster, [], set()
        self.next = max([i for i, *_ in self.comments], default=100) + 5
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.api = f"http://127.0.0.1:{self.server_address[1]}"

    def add(self, text, login=None):
        self.comments.append((self.next, login or self.poster, self.keeps(text))); self.next += 5; return self.comments[-1]


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_GET(self): self.answer(None)
    def do_POST(self): self.answer(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))

    def answer(self, body):
        g, at = self.server, urlsplit(self.path); shown = lambda i, who, text: {"id": i, "user": {"login": who}, "body": text}
        g.seen.append((self.command, self.path)); g.tokens.add(self.headers.get("Authorization"))
        said = g.how(len(g.seen), self.command, self.path)
        if said == "lost": g.add(body["body"]); self.close_connection = True; return   # posted, and the answer never comes
        if said == "dropped": self.close_connection = True; return                     # not posted, and no answer
        if said is None and at.path == "/repos/o/r/pulls/7": said = (200, {"number": 7})
        if said is None and at.path == "/repos/o/r/issues/7/comments":
            if body is not None: said = (201, shown(*g.add(body["body"])))
            else:
                q = parse_qs(at.query); size, page = int(q["per_page"][0]), int(q["page"][0])
                said = (200, [shown(*c) for c in g.comments[(page - 1) * size:page * size]])
        status, reply, *headers = said or (404, {"message": "Not Found"})
        data = reply if type(reply) is bytes else json.dumps(reply).encode()
        self.send_response(status)
        for name, value in headers: self.send_header(name, value)
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)


HEAD = "a" * 40
def pulled(repo="o/r", number=7, head=HEAD):
    """The part of GitHub's answer of a PR that is read, among what is not."""
    return {"id": 1, "number": number, "head": {"sha": head, "repo": {"full_name": "fork/r"}}, "base": {"sha": "b" * 40, "repo": {"full_name": repo}}}


N = 0
def files(run=None, text=None):
    """A run's file and the name of the one made beside it that says it was begun, in a folder of their own, with what
    GitHub answered of PR 7 at HEAD beside them (PULL, pulled())."""
    global N
    N += 1; folder = os.path.join(TMP.name, str(N)); os.mkdir(folder); path = os.path.join(folder, "run.json")
    with open(path, "w", encoding="utf-8") as f: f.write(text if text is not None else json.dumps(run))
    with open(os.path.join(folder, "pull.json"), "w", encoding="utf-8") as f: json.dump(pulled(), f)
    return path, os.path.realpath(path) + ".begun"


ID = "run-0001"
def state_of(paths): return os.path.dirname(os.path.realpath(paths[0]))
def hold(paths): return P.held(state_of(paths), "o/r", 7)
def go(g, paths, token=TOKEN, login=ME, more=(), pull=None, name=ID, state=None):
    """The program run on a run's file: what it printed, or how it ended. state: the folder of the PRs' files, the run's own
    when none is given."""
    out = io.StringIO()
    if token is None: os.environ.pop("GITHUB_TOKEN", None)
    else: os.environ["GITHUB_TOKEN"] = token
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            P.main(["--run", paths[0], "--id", name, "--pull", pull or os.path.join(os.path.dirname(os.path.realpath(paths[0])), "pull.json"),
                    "--as", login, "--state", state or state_of(paths), *more], g.api, "o/r")
        return json.loads(out.getvalue())
    except SystemExit as e: return str(e.code)
    except KeyboardInterrupt: return "interrupted"
    except Exception as e: return f"{type(e).__name__}: {e}"   # never how the program should end
    finally: os.environ.pop("GITHUB_TOKEN", None)


def read(path):
    with open(path, encoding="utf-8") as f: return f.read()


def posts(g): return sum(m == "POST" for m, _ in g.seen)
def texts(g): return [t for *_, t in g.comments]


THREE = ["um: ção\n\n", "two\n```\nx\n```", "three"]
RUN = {"record": {"pr": 7, "head": HEAD}, "comments": THREE}
def sha_of(run, name=ID): return P.read_run(run[0], name)[3]
def marked(n, of=THREE):
    """Comment n of a run as it goes to the PR."""
    return f"{P.mark(sha_of(run), n, len(of))}\n\n{of[n - 1]}"
def whole(): return [marked(n) for n in (1, 2, 3)]

g, run = GitHub(before=[(40, "x", "theirs")]), files(RUN)
check("the comments of a run go to the PR its record names, in order, each as it is and with its own line, and the numbers"
      " are printed", (go(g, run), texts(g)), ({"pr": 7, "comments": [45, 50, 55]}, ["theirs", *whole()]))
check("that line names the run and the comment, and GitHub shows nothing of it: it is the first one, so no block of code that"
      " a text leaves open has it", (P.mark("ab12", 2, 3), [t.split("\n\n")[0] for t in texts(g)[1:]]),
      ("<!-- api-review run ab12, comment 2 of 3 -->", [P.mark(sha_of(run), n, 3) for n in (1, 2, 3)]))
check("the token goes only in the header, and every request is made with it", g.tokens, {"Bearer " + TOKEN})
check("the file made before the first post says which run it is, and has no token", read(run[1]), f"o/r 7 {sha_of(run)}\n")
before = posts(g)
check("a run already published is not posted again: the same command gives the same numbers, with that file or without it",
      (go(g, run), os.remove(run[1]), go(g, run), posts(g) - before, os.path.exists(run[1])), ({"pr": 7, "comments": [45, 50, 55]}, None, {"pr": 7, "comments": [45, 50, 55]}, 0, False))

def at_post(k, said):
    """how: the kth POST is answered with said."""
    seen = []
    def how(n, method, path):
        if method == "POST": seen.append(n)
        return said if method == "POST" and len(seen) == k else None
    return how
NO_ANSWER = "POST /repos/o/r/issues/7/comments: no answer from GitHub (RemoteDisconnected)"
ALL = {"pr": 7, "comments": [105, 110, 115]}
BEGUN = "BEGUN: this run was begun and is not on the PR: for a person to see"
def part_of(*ids): return f"the PR has part of this run, or another text of it, for a person to see: {list(ids)}"
def again(g, run, **kw):
    """How the program ends with the same run once more, and how many comments it posts then."""
    n, said = posts(g), go(g, run, **kw)
    return (said.replace(run[1], "BEGUN") if type(said) is str else said), posts(g) - n
for k, left in ((1, [[BEGUN], [105]]), (2, [[105], [105, 110]])):
    for how, said in zip(("dropped", "lost"), left):
        g, run = GitHub(at_post(k, how)), files(RUN)
        said = part_of(*said) if said != [BEGUN] else BEGUN
        check(f"when the answer of comment {k} never comes, {how} by GitHub or on the way, nothing more is posted, then or ever, and a person is told",
              (go(g, run), posts(g), again(g, run), again(g, run)), (NO_ANSWER, k, (said, 0), (said, 0)))
g, run = GitHub(at_post(3, "lost")), files(RUN)
check("when it is the last one and it is on the PR, the run is whole, and the next time gives its numbers", (go(g, run), again(g, run)), (NO_ANSWER, (ALL, 0)))
g, run = GitHub(at_post(1, "dropped")), files(RUN); go(g, run); g.comments += [(i, ME, t) for i, t in zip((200, 205, 210), whole())]
check("so does one that is whole there later, however it came to be", again(g, run), ({"pr": 7, "comments": [200, 205, 210]}, 0))
g, run = GitHub(at_post(2, "dropped")), files(RUN); go(g, run); g.comments.clear(); os.remove(run[1]); os.remove(hold(run))
check("without its comments and those two files the run is posted whole", again(g, run), ({"pr": 7, "comments": [110, 115, 120]}, 3))
LIMIT = "POST /repos/o/r/issues/7/comments: GitHub answered 403 (You have exceeded a secondary rate limit)"
g, run = GitHub(at_post(2, (403, {"message": "You have exceeded a secondary rate limit"}))), files(RUN)
check("a refusal of GitHub ends the program with its status and message, and nothing more is posted",
      (go(g, run), posts(g), again(g, run)), (LIMIT, 2, (part_of(105), 0)))

g, run = GitHub(before=[(1, "other", "x")]), files(RUN)
g.comments += [*[(10 + n, "other", marked(n)) for n in (1, 2, 3)], *[(20 + n, ME, THREE[n - 1]) for n in (1, 2, 3)], (30, ME, P.mark("f" * 64, 1, 3))]
g.next = 105
check("no other comment is taken for one of the run: one of another account with its line, or one of this account with"
      " its text, or with the line of another run", go(g, run), ALL)

ENDS = ["one\r\ntwo", "10%\r20%\n", "three"]
g, run = GitHub(), files({**RUN, "comments": ENDS})
check("a text with carriage returns of its own is published with them", (go(g, run), go(g, run), texts(g)), (ALL, ALL, [marked(n, of=ENDS) for n in (1, 2, 3)]))
for name, keeps, of in (("a carriage return in place of a line feed", lambda t: t.replace("10%\r", "10%\n"), ENDS), ("one less", lambda t: t.replace("10%\r", "10%"), ENDS),
                        ("every line ended in another way", lambda t: t.replace("\n", "\r\n") if ", comment 2 " in t else t, THREE)):
    g, run = GitHub(keeps=keeps), files({**RUN, "comments": of})
    check(f"a text that GitHub keeps with its lines ended in another way is not the same: {name}", (go(g, run), posts(g), again(g, run)),
          (f"comment 2 is on the PR, and GitHub does not say it is of {ME} with its text: none after it was posted", 2, (part_of(105, 110), 0)))
def quote(run): return f"As the run says:\n\n> {marked(2)}"
for who in (ME, "x"):
    g, run = GitHub(), files(RUN); go(g, run); g.add(quote(run), who)
    check(f"a comment that quotes one of a run that is whole is not one of it: by {who}", (again(g, run), os.remove(run[1]), again(g, run)), ((ALL, 0), None, (ALL, 0)))
g, run = GitHub(), files(RUN); go(g, run); g.add(quote(run)); g.comments.pop(2)
check("nor does it make a run whole that is not: it is said with the rest", again(g, run), (part_of(105, 110, 120), 0))
g, run = GitHub(), files(RUN); g.add(quote(run))
check("and when only such a comment is there, the run is for a person too", again(g, run), (part_of(105), 0))
def changed(change, begun):
    """What comes of a published run whose comments on the PR change does something to."""
    g, run = GitHub(), files(RUN); go(g, run); change(g.comments)
    if not begun: os.remove(run[1])
    return again(g, run)
def text(c, new): c[1] = (110, ME, new(c[1][2]))
CHANGES = [("a letter of one", lambda c: text(c, lambda t: t.replace("two", "tw0")), (105, 110, 115)), ("a space", lambda c: text(c, lambda t: t.replace("two", "t wo")), (105, 110, 115)),
           ("a line", lambda c: text(c, lambda t: t.replace("two\n", "two")), (105, 110, 115)), ("how a line ends", lambda c: text(c, lambda t: t.replace("two\n", "two\r")), (105, 110, 115)), ("something after its text", lambda c: text(c, lambda t: t + "\nmore"), (105, 110, 115)), ("something before its line", lambda c: text(c, lambda t: "more\n" + t), (105, 110, 115)),
           ("one there twice", lambda c: c.append((120, ME, c[0][2])), (105, 110, 115, 120)), ("the first gone", lambda c: c.pop(0), (110, 115)), ("the last gone", lambda c: c.pop(), (105, 110)),
           ("the order", lambda c: c.append((120, *c.pop(0)[1:])), (110, 115, 120))]
for name, change, ids in CHANGES:
    check(f"a run that is there another way is for a person, and nothing is posted: {name}", [changed(change, b) for b in (True, False)], [(part_of(*ids), 0)] * 2)
check("and one with nothing left of it, once it was begun", changed(lambda c: c.clear(), True), (BEGUN, 0))
g, run = GitHub(keeps=lambda t: t.replace("um", "UM")), files(RUN)
check("a comment that GitHub keeps with another text ends the program before the next one",
      (go(g, run), posts(g), again(g, run)), (f"comment 1 is on the PR, and GitHub does not say it is of {ME} with its text: none after it was posted", 1, (part_of(105), 0)))
g, run = GitHub(keeps=lambda t: t.replace("two", "TWO")), files(RUN)
check("and so does the second one, which is said not to be followed by another", (go(g, run), posts(g)),
      (f"comment 2 is on the PR, and GitHub does not say it is of {ME} with its text: none after it was posted", 2))
g = GitHub(lambda n, m, path: g.comments.pop(1) and None if m == "GET" and posts(g) == 3 else None); run = files(RUN)
check("a comment taken off the PR while the program runs is said", go(g, run), "the run was posted, and is not whole on the PR, for a person to see: [105, 115]")
g, run = GitHub(poster="else"), files(RUN)
check("when the token is of another account than the one named, one comment is posted, and none after it",
      (go(g, run), posts(g), again(g, run)), (f"comment 1 is on the PR, and GitHub does not say it is of {ME} with its text: none after it was posted", 1, (BEGUN, 0)))

many = [(i, "x", f"c{i}") for i in range(1, 151)]
for n in (49, 50, 98, 100, 125):
    g, run = GitHub(before=many[:n]), files(RUN); ids = {"pr": 7, "comments": [n + 5, n + 10, n + 15]}
    check(f"the PR's comments are read page by page, to the last: {n} before", (go(g, run), texts(g)[n:], again(g, run)), (ids, whole(), (ids, 0)))
def pages(*ids): return GitHub(lambda n, m, path: (200, [{"id": i, "user": None, "body": "c"} for i in ids[int(path[-1]) - 1]]) if "comments" in path else None)
shifted = GitHub(before=many[:60]); run = files(RUN); go(shifted, run); os.remove(run[1])
def off(times):
    """how: while the PR's list is read, one comment of its first page is taken off before each of the first pages 2."""
    left = [times]
    def how(n, method, path):
        if method == "GET" and path.endswith("page=2") and left[0]: left[0] -= 1; shifted.comments.pop(0)
    return how
for before in (60, 49):   # with 48 before it, the run's own first two are the last of the first page: the third goes there
    del shifted.comments[:len(shifted.comments) - 3 - before + 1]; shifted.how = off(1)
    check(f"a comment taken off the PR between two pages does not hide one of the run, so it is not posted again: {before} before",
          again(shifted, run), ({"pr": 7, "comments": [65, 70, 75]}, 0))
shifted.comments[:] = many[:70]; shifted.how = off(9)
check("a list that changes in every reading ends the program, and nothing is posted", again(shifted, run),
      ("GET /repos/o/r/issues/7/comments: the comments were not the same in two readings in a row, of 5: start this again later", 0))
check("a page that GitHub gives again, whole or in part, is an error, so the reading ends",
      [(go(g := pages(range(1, 51), ids), files(RUN)), posts(g)) for ids in (range(1, 51), [50])],
      [("GET /repos/o/r/issues/7/comments?per_page=50&page=2: comments out of order, or given twice", 0)] * 2)

check("a number that is not a PR's gets no comment",
      (go(g := GitHub(lambda n, m, path: (404, {"message": "Not Found"}) if "/pulls/" in path else None), files(RUN)),
       posts(g)), ("GET /repos/o/r/pulls/7: GitHub answered 404 (Not Found)", 0))
other = GitHub()
g = GitHub(lambda n, m, path: (302, {}, ("Location", other.api + path)))
check("a redirect is never followed, so the token goes nowhere else",
      (go(g, files(RUN)), other.seen), ("GET /repos/o/r/pulls/7: GitHub answered 302", []))
check("not even when the place it names is not one, whatever kind it is",
      [go(GitHub(lambda n, m, path: (s, {}, ("Location", "http://[::1"))), files(RUN)) for s in (301, 302, 303, 307, 308)],
      [f"GET /repos/o/r/pulls/7: GitHub answered {s}" for s in (301, 302, 303, 307, 308)])
check("a reply that is not JSON is an error", go(GitHub(lambda n, m, path: (200, b"<html>")), files(RUN)),
      "GET /repos/o/r/pulls/7: status 200, with a reply that is not JSON")
P.REPLY_BYTES = 20
check("a reply longer than the program reads is an error",
      go(GitHub(lambda n, m, path: (200, b" " * 21)), files(RUN)),
      "GET /repos/o/r/pulls/7: GitHub's reply is longer than 20 bytes")
P.REPLY_BYTES = 64 << 20
check("a page of the longest comments, each character written in twelve bytes, fits in what is read of a reply",
      P.PAGE * (65_536 * 12 + 10_000) < P.REPLY_BYTES, True)
g, run, find, went, waited = GitHub(), files(RUN), socket.getaddrinfo, threading.Event(), []
def finds(*a, **kw):
    """The machine's own answer of where GitHub is, which comes too late, and is then that it is nowhere."""
    waited.append(went.wait(10)); raise OSError("nowhere")
P.WHOLE, socket.getaddrinfo, began = 0.05, finds, time.monotonic()
try: said = go(g, run), time.monotonic() - began < 5, list(waited), list(g.seen), os.path.exists(run[1])
finally: P.WHOLE, socket.getaddrinfo = WHOLE, find; went.set()
check("a request whose address is not found in time ends the program, however long the machine would look for it", said,
      ("GET /repos/o/r/pulls/7: no answer from GitHub (TimeoutError)", True, [], [], False))
run = files(RUN); stuck = """import socket, sys, time
sys.dont_write_bytecode = True; sys.path.insert(0, sys.argv.pop(1))
import publish as P
P.WHOLE, socket.getaddrinfo = 0.05, lambda *a, **kw: time.sleep(60)
P.main(sys.argv[1:], "http://127.0.0.1:9", "o/r")"""
try: ended = subprocess.run([sys.executable, "-I", "-c", stuck, os.path.dirname(P.__file__), "--run", run[0], "--id", ID, "--pull", os.path.join(os.path.dirname(run[0]), "pull.json"), "--as", ME, "--state", state_of(run)],
                            env={"GITHUB_TOKEN": TOKEN}, capture_output=True, text=True, timeout=20)
except subprocess.TimeoutExpired: ended = None
check("and its process, whatever the machine is still looking for", ended and (ended.returncode, ended.stderr), (1, "GET /repos/o/r/pulls/7: no answer from GitHub (TimeoutError)\n"))
check("the longest that a request takes is more than the wait for each part of it", 0 < P.SECONDS < WHOLE < 600, True)
def cut(status):
    """A GitHub whose replies end before all they say they bring."""
    g = GitHub(); real = g.RequestHandlerClass
    class Half(real):
        def answer(self, body):
            self.send_response(status); self.send_header("Content-Length", "100"); self.end_headers(); self.wfile.write(b"[]"); self.close_connection = True
    g.RequestHandlerClass = Half; return g
check("a reply that was cut is an error, though what came is whole JSON", [go(cut(s), files(RUN)) for s in (200, 500)],
      ["GET /repos/o/r/pulls/7: GitHub's reply was cut"] * 2)
check("a page of the comments that GitHub refuses is an error",
      go(GitHub(lambda n, m, path: (502, []) if "comments" in path else None), files(RUN)),
      "GET /repos/o/r/issues/7/comments?per_page=50&page=1: GitHub answered 502")
LISTS = [{}, [1], [{"id": "4"}], *[[{"id": 4, "body": x}] for x in (1, 0, False, [], {})], *[[{"id": 4, "user": x}] for x in ("a", "", 0, False, [])],
         [{"id": 4, "user": {"login": 123}}], [{"id": i, "body": "c"} for i in range(1, 52)]]   # the last: more than a page
check("a list of comments, or a comment's answer, of another shape is an error",
      [go(GitHub(lambda n, m, path: (200, x) if "comments" in path else None), files(RUN)) for x in LISTS]
      + [go(GitHub(at_post(1, (201, x))), files(RUN)) for x in ([], {"id": None}, {"id": 4, "body": 1}, {"id": 4, "user": ME})],
      ["GET /repos/o/r/issues/7/comments?per_page=50&page=1: GitHub's reply is not a list of at most 50 comments"] * len(LISTS)
      + [f"comment 1 is on the PR, and GitHub does not say it is of {ME} with its text: none after it was posted"] * 4)

def refusal(paths, **kw):
    g = GitHub(); said = str(go(g, paths, **kw)); return said.replace(paths[0], "RUN").replace(paths[1], "BEGUN"), g.seen
cut_run = json.dumps(RUN)
check("a file that is not a whole run is refused before anything is sent: cut, another JSON, no PR, no head, no comment, an empty"
      " one, one longer than GitHub takes",
      [refusal(files(text=cut_run[:-1])), refusal(files([1])), refusal(files({**RUN, "x": 1})), refusal(files({**RUN, "record": []})),
       refusal(files({**RUN, "record": {"pr": True}})), refusal(files({**RUN, "record": {"pr": 0}})),
       *[refusal(files({**RUN, "record": {"pr": 7, **h}})) for h in ({}, {"head": None}, {"head": "a" * 39}, {"head": "A" * 40}, {"head": HEAD + "\n"})],
       *[refusal(files({**RUN, "comments": c})) for c in ([], "x", ["a", 1], ["a", " \n"], ["x" * 65_337])]],
      [("RUN is not a run's JSON: it was cut, or is another file", [])]
      + [("RUN is not a run: it needs its record and its comments", [])] * 3
      + [("RUN: the run's record names no PR", [])] * 2 + [("RUN: the run's record names no head", [])] * 5
      + [("RUN: a run has at least one comment, each a text of at most 65336 characters", [])] * 5)
check("so is one with a second name, whose own RUN.json.begun would be another", (lambda run: (os.link(run[0], run[0] + "2"), refusal(run))[1])(files(RUN)),
      ("RUN has 2 names: a run is kept in one file, with one name", []))
run, pipe = files(RUN), os.path.join(TMP.name, "pipe"); os.mkfifo(pipe); inn, out = os.pipe()
os.write(out, cut_run.encode()); os.close(out)
check("and what is not a file: a pipe with a name, one without, a folder, or in place of GitHub's answer",
      [refusal((p, p + ".begun")) for p in (pipe, f"/dev/fd/{inn}", TMP.name)] + [refusal(run, pull=pipe)[0].replace(pipe, "RUN")] + [os.path.exists(pipe + ".begun")],
      [("RUN is not a file", [])] * 3 + ["RUN is not a file", False]); os.close(inn)
none, me, taken, real_open, real_close = os.path.join(TMP.name, "none"), threading.get_ident(), [], os.open, os.close
def opens(*a, **kw):   # what this thread opens and closes: those of the GitHubs here do as they like
    fd = real_open(*a, **kw)
    if threading.get_ident() == me: taken.append(("opened", fd))
    return fd
def closes(fd):
    real_close(fd)
    if threading.get_ident() == me: taken.append(("closed", fd))
os.open, os.close = opens, closes
try:
    for p in (TMP.name, pipe, none, run[0]):
        try: P.kept(p)
        except SystemExit: pass
finally: os.open, os.close = real_open, real_close
check("and nothing that was read, or refused, stays open", ([what for what, _ in taken], [fd for _, fd in taken[::2]]),
      (["opened", "closed"] * 3, [fd for _, fd in taken[1::2]]))
check("and a login that is none", [refusal(files(RUN), login=x) for x in ("", "a b", "app[bot]\n", "app[bot]x", "[bot]")],
      [("--as is the login of an account, or an App's NAME[bot]", [])] * 5)
check("a missing token, or one with a line end, is refused before anything is sent",
      [refusal(files(RUN), token=None), refusal(files(RUN), token="a\nb")], [("GITHUB_TOKEN is missing, or is not a token", [])] * 2)
check("the runs are of this repository's PRs, and no other one can be named", (P.REPO, P.main.__defaults__[-1], refusal(files(RUN), more=("--repo", "o/x"))),
      ("solrenning-llc/marktmorgen", P.REPO, ("2", [])))

check("the longest comment fits in what GitHub takes, with its line", 65_536 - P.COMMENT_MOST >= len("\n\n" + P.mark("f" * 64, 9999, 9999)), True)

def beside(said):
    """How the program ends with said, or the text it is, in place of GitHub's answer of the PR when the run was started."""
    run = files(RUN); path = os.path.join(os.path.dirname(run[0]), "other.json")
    with open(path, "w", encoding="utf-8") as f: f.write(said if type(said) is str else json.dumps(said))
    said, asked = refusal(run, pull=path); return said.replace(path, "PULL"), asked, os.path.exists(run[1])
OF = "PULL is of {}'s PR {} at {}, and the run of o/r's PR 7 at " + HEAD
check("a run goes only to the PR it was started for, as GitHub said it then: one of another repository, of another number or at"
      " another head is refused before anything is sent",
      [beside(x) for x in (pulled(repo="fork/r"), pulled(number=8), pulled(head="c" * 40))],
      [(OF.format(*x), [], False) for x in (("fork/r", 7, HEAD), ("o/r", 8, HEAD), ("o/r", 7, "c" * 40))])
check("so is a file that is not GitHub's answer of a PR",
      [beside(x) for x in ("{", [1], {}, {**pulled(), "base": "o/r"}, {"message": "Not Found"}, pulled(number=7.0))],
      [("PULL is not what GitHub answered of a PR: it is not JSON", [], False)]
      + [(OF.format(*x), [], False) for x in ((None,) * 3, (None,) * 3, (None, 7, HEAD), (None,) * 3, ("o/r", 7.0, HEAD))])
check("and a file that is not there, of either kind, is said, before anything is sent", (go(g := GitHub(), files(RUN), pull=none), go(g, (none, none), pull=none), g.seen),
      (*[f"{none} could not be read (No such file or directory)"] * 2, []))
g, run = GitHub(), files(RUN)
check("the head the run reviewed is not asked of the PR, which may not have it any more, after a forced push",
      (go(g, run), [urlsplit(path).path for m, path in g.seen if m == "GET"]), (ALL, ["/repos/o/r/pulls/7", *["/repos/o/r/issues/7/comments"] * 2]))
g, run, same = GitHub(), files(RUN), files(RUN)
check("two runs that wrote the same text are two, by their names: both are posted, and each is told apart after it",
      (sha_of(run) == sha_of(same), go(g, run), go(g, same, name="run-0002"), go(g, run), go(g, same, name="run-0002"), posts(g)),
      (True, ALL, two := {"pr": 7, "comments": [120, 125, 130]}, ALL, two, 6))
check("and the same run under another name, once it was begun, is for a person", again(g, run, name="run-0003"), (BEGUN, 0))
check("a name that is none is refused before anything is sent", [refusal(files(RUN), name=x) for x in ("", "a" * 7, "a" * 201, "run 0001", "run-0001\n")],
      [("--id is a run's name: 8 to 200 letters, digits, dots, hyphens or underscores", [])] * 5)
def others(ids, *between):
    return f"the run is on the PR, with other comments between its own, for a person to see: {ids}, and between them {list(between)}"
for who in ("x", ME):
    g = GitHub(lambda n, m, path: g.add("theirs", who) and None if m == "POST" and posts(g) == 3 else None); run = files(RUN)
    check(f"a comment written between two of the run, by {who}, is said, then and every time after", (go(g, run), again(g, run)),
          (others([105, 110, 120], 115), (others([105, 110, 120], 115), 0)))
g, run = GitHub(before=[(1, "x", "theirs")]), files(RUN); go(g, run); g.add("theirs", "x")
check("and one before the run, or after it, is not between", go(g, run), {"pr": 7, "comments": [6, 11, 16]})

g, run = GitHub(poster="Some-One"), files(RUN)
check("a login in other letters is the same account, for GitHub and here", (go(g, run, login="some-oNE"), go(g, run, login="SOME-one"), posts(g)), (ALL, ALL, 3))

g, run = GitHub(lambda n, m, path: (200, [{"id": 3, "body": None}, {"id": 4, "user": None}]) if m == "GET" and "comments" in path else None), files(RUN)
check("a comment with no text, or of an account that is gone, is read as one", go(g, run), "the run was posted, and is not whole on the PR, for a person to see: []")

g, run = GitHub(), files(RUN)
with open(run[1], "w") as f: f.write("notes")
check("a file that is there is never written over, whatever it is", (again(g, run), read(run[1])), ((BEGUN, 0), "notes"))
g, run = GitHub(at_post(1, "dropped")), files(RUN); go(g, run); os.remove(hold(run))
check("a run that was begun, once a person took the PR's file away, holds the PR no more when it is started again", (again(g, run), os.path.exists(hold(run))), ((BEGUN, 0), False))
def turned(run): return f"{state_of(run)}: another run is being published: start this one again after it"
for name, named in (("the same name", lambda path: path), ("another name of it, a link", lambda path: os.path.join(files(RUN)[0] + "-link")),
                    ("its name from the folder it is in", os.path.basename)):
    g, run, together, was = GitHub(), files(RUN), [], os.getcwd(); second = named(run[0])
    if second.endswith("-link"): os.symlink(run[0], second)
    def other(n, m, path):   # the same run, started again on another process, between the reading and the first post of this one
        if m == "GET" and "comments" in path and not together:
            together.append(None); together[0] = go(g, (second,), state=state_of(run))
            return 200, []   # what the PR had when it was read
    g.how = other; os.chdir(os.path.dirname(run[0]))
    try:
        check(f"two processes never both publish a run, the second given its file by {name}", (again(g, run)[0], together, texts(g)), (ALL, [turned(run)], whole()))
        g, half = GitHub(at_post(1, "dropped")), files(RUN); go(g, half); os.remove(hold(half)); other_name = named(half[0])
        if other_name.endswith("-link"): os.symlink(half[0], other_name)
        os.chdir(state_of(half))
        check(f"nor does one after the other, once the PR's file was taken away: one begun is so by {name}",
              (str(go(g, (other_name,), state=state_of(half))).replace(half[1], "BEGUN"), posts(g)), (BEGUN, 1))
    finally: os.chdir(was)

HELD = "HOLD: a run of this PR stopped halfway: start this one again once it is whole there, or a person took that file away"
def second(g, run, two, name="run-0002"):
    """How a second run ends, started with the first one's folder, and how many comments it posts."""
    n, said = posts(g), go(g, two, state=state_of(run), name=name)
    return (said.replace(hold(run), "HOLD") if type(said) is str else said), posts(g) - n
g, run, two, sent = GitHub(), files(RUN), files({**RUN, "comments": ["other"]}), []
def mixed(n, m, path):   # another run of the PR, started before each comment of this one
    if m == "POST" and len(sent) < 3: sent.append(None); sent[-1] = second(g, run, two)[0]
g.how = mixed
check("while a run is published, another one of its PR is not, and can be started again after it",
      (go(g, run), sent, os.path.exists(two[1]), texts(g) == whole(), second(g, run, two)),
      (ALL, [turned(run)] * 3, False, True, ({"pr": 7, "comments": [120]}, 1)))
check("and nothing holds the PR once each one is whole on it", [os.path.exists(hold(run)), os.path.exists(hold(two))], [False, False])
def late(k, how=None):
    """Two runs of a PR, the kth answer of the first one never coming, and that comment only made after the second one was
    started, how it was started, and what is on the PR in the end."""
    came = []
    def lose(n, m, path):
        if m == "POST" and posts(g) == k: came.append(marked(k)); return "dropped"
    g = GitHub(lose); run, two = files(RUN), files({**RUN, "comments": ["other"]})
    first, then = go(g, run), second(g, run, two); g.add(came[0]); after = second(g, run, two)
    os.unlink(hold(run)); freed = second(g, run, two)[1]   # a person saw what came of the first
    return first, then, after, freed, [t.split(", comment ")[0] for t in texts(g)] == [first_line(run)] * k + [first_line(two, "run-0002")]
def first_line(run, name=ID): return P.mark(sha_of(run, name), 1, 1).split(", comment ")[0]
check("a run whose answer never came holds its PR after its process ended, so what comes late is among no other run's, until a"
      " person takes the file away", [late(k) for k in (1, 2, 3)], [(NO_ANSWER, (HELD, 0), (HELD, 0), 1, True)] * 3)
def interrupted():
    """A run interrupted while its first comment is being sent: how it ends, and what comes of another one."""
    g = GitHub(lambda n, m, path: os.kill(os.getpid(), signal.SIGINT) or time.sleep(0.2) if m == "POST" and posts(g) == 1 else None)
    run, two = files(RUN), files({**RUN, "comments": ["other"]}); ended = go(g, run); return ended, second(g, run, two)
check("and so does one that is interrupted", interrupted(), ("interrupted", (HELD, 0)))
g, run = GitHub(at_post(3, "lost")), files(RUN); two = files({**RUN, "comments": ["other"]})
check("a run that is found whole later no longer holds it", (go(g, run), second(g, run, two), go(g, run), second(g, run, two)),
      (NO_ANSWER, (HELD, 0), ALL, ({"pr": 7, "comments": [120]}, 1)))
g, run = GitHub(at_post(1, (403, {"message": "no"}))), files(RUN); go(g, run)
class Eight(Handler):   # what this GitHub has of PR 7 is what it says of PR 8
    def answer(self, body): self.path = self.path.replace("/8", "/7"); super().answer(body)
def of_eight():
    """A run of PR 8 that is not on it yet, and the GitHub that has that PR."""
    run, g = files({"record": {"pr": 8, "head": HEAD}, "comments": ["other"]}), GitHub(); g.RequestHandlerClass = Eight
    with open(os.path.join(state_of(run), "pull.json"), "w") as f: json.dump(pulled(number=8), f)
    return run, g
eight, eighth = of_eight()
check("it holds that PR alone, each repository's own", (go(eighth, eight, state=state_of(run)), P.held("s", "a/b", 7), P.held("s", "a/c", 7), P.held("s", "a/b", 8)),
      ({"pr": 8, "comments": [105]}, "s/a--b--7.posting", "s/a--c--7.posting", "s/a--b--8.posting"))
g, run = GitHub(at_post(1, "dropped")), files(RUN); go(g, run); os.remove(run[1])
said = again(g, run)
check("a copy of a run that stopped halfway, which nothing says was begun, posts nothing either, and is not begun by it",
      (said[0].startswith(hold(run)), said[1], os.path.exists(hold(run)), os.path.exists(run[1])), (True, 0, True, False))
os.remove(hold(run))
check("once a person took both files away, it is posted", (again(g, run), os.path.exists(hold(run))), ((ALL, 3), False))
g, run = GitHub(), files(RUN)
with open(hold(run), "w") as f: f.write("")
check("a file that holds the PR is never written over, nor taken for the run's own, whatever it has",
      (go(g, run).replace(hold(run), "HOLD"), read(hold(run)), posts(g), os.path.exists(run[1])), (HELD, "", 0, False))
g, run = GitHub(), files(RUN); go(g, run)
with open(hold(run), "w") as f: f.write("another's")
check("and a whole run leaves another one's there", (go(g, run), read(hold(run))), (ALL, "another's"))
g, run = GitHub(at_post(3, "lost")), files(RUN); two = files({**RUN, "comments": ["other"]}); go(g, run); sent = []
def reading(n, m, path):   # both started again while the first one is being found whole, the second by another name of the folder
    if m == "GET" and not sent: sent.append(None); sent[0] = [go(g, two, state=link, name="run-0002"), go(g, run)]
link = state_of(run) + "-link"; os.symlink(state_of(run), link); g.how = reading
check("while a run is only read, no other goes on, by any name of the folder, so none takes away the file another one made",
      (os.path.exists(hold(run)), go(g, run), sent, os.path.exists(hold(run)), second(g, run, two)),
      (True, ALL, [[turned(run).replace(state_of(run), link), turned(run)]], False, ({"pr": 7, "comments": [120]}, 1)))
g, run, (eight, eighth), sent = GitHub(), files(RUN), of_eight(), []
def beside(n, m, path):
    if m == "POST" and len(sent) < 3: sent.append(go(eighth, eight, state=state_of(run)))
g.how = beside
check("nor does one of another PR, whose posts would come with no second between, and which is posted after it",
      (go(g, run), sent, posts(eighth), go(eighth, eight, state=state_of(run)), posts(eighth)), (ALL, [turned(run)] * 3, 0, {"pr": 8, "comments": [105]}, 1))
g, run, broken, sent = GitHub(), files(RUN), files(text="not JSON"), []
os.remove(os.path.join(state_of(broken), "pull.json"))
g.how = lambda n, m, path: sent.append(go(g, broken, state=state_of(run))) if m == "POST" and not sent else None
check("nothing of the other one is read before it is refused", (go(g, run), sent), (ALL, [turned(run)]))
def unheld(module, name, error):
    """How a run ends when module.name raises error, as it asks for its turn, and what was asked of GitHub."""
    g, run, real = GitHub(), files(RUN), getattr(module, name)
    def fake(at, *a, **k):
        if name == "flock" or at == state_of(run): raise error
        return real(at, *a, **k)
    setattr(module, name, fake)
    try: said = go(g, run)
    finally: setattr(module, name, real)
    return said.replace(state_of(run), "S"), g.seen
check("a folder that may not be read, or whose disk holds nothing for one process, is refused with why, and nothing is sent",
      [unheld(os, "open", PermissionError(13, "Permission denied")), unheld(P.fcntl, "flock", OSError(37, "No locks available"))],
      [("--state S cannot be held for one run at a time: PermissionError: Permission denied", []),
       ("--state S cannot be held for one run at a time: OSError: No locks available", [])])
g, run = GitHub(), files(RUN)
ended = subprocess.run([sys.executable, "-B", "-c", "import os, sys; sys.path.insert(0, sys.argv[1]); import publish as P\nwith P.turn(sys.argv[2]): os._exit(7)",
                        os.path.dirname(P.__file__), state_of(run)]).returncode
check("a process that ends in its turn, in whatever way, leaves it to the next", (ended, go(g, run)), (7, ALL))
g, run, kept = GitHub(at_post(3, "lost")), files(RUN), P.kept; go(g, run)
def taken_away(path):   # a person takes the PR's file away right after it was read
    said = kept(path)
    if path == hold(run): os.unlink(path)
    return said
P.kept = taken_away
try: check("the file taken away by a person as the run is found whole ends nothing", (os.path.exists(hold(run)), go(g, run)), (True, ALL))
finally: P.kept = kept
def failing(calls, act=None):
    """How a run ends when each call named (module, name, path or None for any, error) fails, with its names said short; what
    was posted; which of its two files are left; and how it ends started again, the errors gone. act(g, run) goes first."""
    g, run = GitHub(), files(RUN)
    if act: act(g, run)
    names, before, real = {"RUN": run[1], "PR": hold(run)}, posts(g), {}
    def fake(module, name, path, error):
        real[module, name] = kept = getattr(module, name, open)   # publish.py has no open of its own
        def call(at, *a, **k):
            if path is None or at == names[path]: raise error
            return kept(at, *a, **k)
        setattr(module, name, call)
    for call in calls: fake(*call)
    try: said = go(g, run)
    finally:
        for (module, name), kept in real.items():
            if module is P: del P.open
            else: setattr(module, name, kept)
    left = [n for n, path in names.items() if os.path.exists(path)]
    short = lambda said: said.replace(hold(run), "PR").replace(run[1], "RUN") if type(said) is str else said
    return short(said), posts(g) - before, left, short(go(g, run))
WAITS = BEGUN.replace("BEGUN", "RUN")
FULL, READ_ONLY, NOT_MINE = OSError(28, "No space left on device"), OSError(30, "Read-only file system"), PermissionError(13, "Permission denied")
check("when either file cannot be made, the run ends with why, with nothing posted and neither of them there, and is posted when it is started again",
      [failing([(P, "open", x, NOT_MINE)]) for x in ("RUN", "PR")],
      [(f"{x} could not be made: PermissionError: Permission denied", 0, [], ALL) for x in ("RUN", "PR")])
def full_at(k):
    """The disk is full at the kth file that is to be on it."""
    n, real = [], os.fsync
    def fsync(fd):
        n.append(fd)
        if len(n) == k: raise FULL
        real(fd)
    os.fsync = fsync
    try: return failing([])
    finally: os.fsync = real
check("nor is either left, half written, when the disk is full", [full_at(k) for k in (1, 2)],
      [(f"{x} could not be made: OSError: No space left on device", 0, [], ALL) for x in ("RUN", "PR")])
check("nor by an interruption", failing([(os, "fsync", None, KeyboardInterrupt())]), ("interrupted", 0, [], ALL))
check("one that cannot be taken away again is named, with nothing posted",
      [failing([(os, "fsync", None, FULL), (os, "unlink", None, READ_ONLY)]), failing([(P, "open", "PR", FULL), (os, "unlink", None, READ_ONLY)])],
      [("RUN could not be made: OSError: No space left on device; nothing was posted, and RUN is left there: OSError: Read-only file system", 0, ["RUN"], WAITS),
       ("PR could not be made: OSError: No space left on device; nothing was posted, and RUN is left there: OSError: Read-only file system", 0, ["RUN"], WAITS)])
check("one that a person has just taken away is not said to be left there",
      failing([(os, "fsync", None, FULL), (os, "unlink", None, FileNotFoundError(2, "No such file or directory"))])[0], "RUN could not be made: OSError: No space left on device")
check("a run that is whole on the PR says so when what holds the PR cannot be taken away, and the next time takes it",
      failing([(os, "unlink", "PR", NOT_MINE)]),
      ("the run is whole on the PR: [105, 110, 115]; PR, which holds the PR, could not be taken away: PermissionError: Permission denied", 3, ["RUN", "PR"], ALL))
check("a folder that is not there, or a file in its place, is refused before anything is sent",
      [(go(g := GitHub(), files(RUN), state=x), g.seen) for x in (none, run[0])],
      [(f"--state {x} is not a folder", []) for x in (none, run[0])])

order, real, real_all = [], os.fsync, os.sync
def fsync(n): order.append("disk"); real(n)
def sync(): order.append((read(run[1]), read(hold(run))) == (f"o/r 7 {sha_of(run)}\n",) * 2 and "named")
g, run = GitHub(lambda n, m, path: order.append(m)), files(RUN)
os.fsync, os.sync = fsync, sync
try: go(g, run)
finally: os.fsync, os.sync = real, real_all
check("that the run was begun, and holds the PR, is on the disk, under the names of both files, before the first post",
      order, ["GET", "GET", "disk", "disk", "named", "POST", "POST", "POST", "GET"])
slept = []
P.publish(["a", "b"], "s", "o/r", 7, ME, *(lambda run: (run[1], state_of(run)))(files(RUN)), P.github(TOKEN, GitHub().api), slept.append)
check("the program waits before each post, the first too, which may come right after another run's last", slept, [P.PAUSE] * 2)

TMP.cleanup()
print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
