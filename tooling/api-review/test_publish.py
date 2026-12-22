#!/usr/bin/env python3
"""The tests of publish.py, against a GitHub of its own on this machine: nothing is sent anywhere else."""
import contextlib, fcntl, http.server, io, json, os, sys, tempfile, threading
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True   # nothing is left beside the program
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import publish as P

P.PAUSE = 0.0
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


N = 0
def files(run=None, text=None):
    """A run's file and the name of the one that says what was tried, in a folder of their own."""
    global N
    N += 1; folder = os.path.join(TMP.name, str(N)); os.mkdir(folder); path = os.path.join(folder, "run.json")
    with open(path, "w", encoding="utf-8") as f: f.write(text if text is not None else json.dumps(run))
    return path, os.path.join(folder, "tried")


def go(g, paths, token=TOKEN, repo="o/r", login=ME):
    """The program run on a run's file: what it printed, or how it ended."""
    out = io.StringIO()
    if token is None: os.environ.pop("GITHUB_TOKEN", None)
    else: os.environ["GITHUB_TOKEN"] = token
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            P.main(["--run", paths[0], "--repo", repo, "--as", login, "--tried", paths[1]], g.api)
        return json.loads(out.getvalue())
    except SystemExit as e: return str(e.code)
    except Exception as e: return f"{type(e).__name__}: {e}"   # never how the program should end
    finally: os.environ.pop("GITHUB_TOKEN", None)


def read(path):
    with open(path, encoding="utf-8") as f: return f.read()


def posts(g): return sum(m == "POST" for m, _ in g.seen)
def texts(g): return [t for *_, t in g.comments]


THREE = ["um: ção\n\n", "two\n```\nx\n```", "three"]
RUN = {"record": {"pr": 7, "head": "a" * 40}, "comments": THREE}
def marked(n, path=None, of=THREE):
    """Comment n of a run as it goes to the PR."""
    return f"{of[n - 1]}\n\n{P.mark(P.read_run(path or run[0])[2], n, len(of))}"
def whole(): return [marked(n) for n in (1, 2, 3)]
def later(paths, seconds=P.SETTLED):
    """Makes the last try of a run so many seconds older."""
    last = json.loads(read(paths[1])); last["at"] -= seconds
    with open(paths[1], "w") as f: json.dump(last, f)

g, run = GitHub(before=[(40, "x", "theirs")]), files(RUN)
check("the comments of a run go to the PR its record names, in order, each as it is and with its own line, and the numbers"
      " are printed", (go(g, run), texts(g)), ({"pr": 7, "comments": [45, 50, 55]}, ["theirs", *whole()]))
check("that line names the run and the comment, and GitHub shows nothing of it",
      P.mark("ab12", 2, 3), "<!-- api-review run ab12, comment 2 of 3 -->")
check("the token goes only in the header, and every request is made with it", g.tokens, {"Bearer " + TOKEN})
check("the token is not in the file of what was tried", TOKEN in read(run[1]), False)
before = posts(g)
check("a run already published is not posted again: the same command gives the same numbers, with that file or without it",
      (go(g, run), os.remove(run[1]), go(g, run), posts(g) - before), ({"pr": 7, "comments": [45, 50, 55]}, None, {"pr": 7, "comments": [45, 50, 55]}, 0))

def at_post(k, said):
    """how: the kth POST is answered with said."""
    seen = []
    def how(n, method, path):
        if method == "POST": seen.append(n)
        return said if method == "POST" and len(seen) == k else None
    return how
NO_ANSWER = "POST /repos/o/r/issues/7/comments: no answer from GitHub (RemoteDisconnected)"
ALL = {"pr": 7, "comments": [105, 110, 115]}
def soon(k, s="0"): return f"comment {k} had no answer {s} s ago: GitHub may still be at it, for 600 s"
for k in (1, 2, 3):
    g, run = GitHub(at_post(k, "lost")), files(RUN)
    check(f"when the answer of comment {k} never comes and the comment is on the PR, the next run knows it and posts only"
          " what is left", (go(g, run), go(g, run), texts(g), posts(g)), (NO_ANSWER, ALL, whole(), 3))
    g, run = GitHub(at_post(k, "dropped")), files(RUN)
    check(f"when comment {k} is not on the PR, it is posted again only once GitHub can no longer be at it",
          (go(g, run), go(g, run), later(run, P.SETTLED - 60), go(g, run), posts(g), later(run, 60), go(g, run), texts(g)),
          (NO_ANSWER, soon(k), None, soon(k, "540"), k, None, ALL, whole()))
g, run = GitHub(at_post(1, "dropped")), files(RUN); go(g, run); late = g.add(marked(1))
check("a comment that GitHub makes late, while the program waits, is known and not posted again",
      (go(g, run), texts(g)), ({"pr": 7, "comments": [105, 110, 115]}, whole()))
LIMIT = "POST /repos/o/r/issues/7/comments: GitHub answered 403 (You have exceeded a secondary rate limit)"
g, run = GitHub(at_post(2, (403, {"message": "You have exceeded a secondary rate limit"}))), files(RUN)
check("a refusal of GitHub ends the program with its status and message, and it goes on from there after the same time",
      (go(g, run), go(g, run), later(run), go(g, run), texts(g)), (LIMIT, soon(2), None, ALL, whole()))

for k, how in ((1, "dropped"), (2, "dropped")):
    g, run = GitHub(at_post(k, how)), files(RUN); said = go(g, run); at = g.next
    g.add(marked(k), "other"); g.add(THREE[k - 1]); g.add(marked(k) + "\nmore"); g.add(P.mark("f" * 64, k, 3)); later(run)
    check(f"no other comment is taken for comment {k}: one of another account with its line, or one of this account with"
          " its text, with something after its line, or of another run", (said, go(g, run)["comments"][k - 1], posts(g)), (NO_ANSWER, at + 20, 4))

g, run = GitHub(keeps=lambda t: t.replace("\n", "\r\n")), files(RUN)
check("a text whose lines GitHub ends in another way is the same", go(g, run), ALL)
ENDS = ["one\r\ntwo", "10%\r20%\n", "three"]
for keeps in (lambda t: t, lambda t: t.replace("\r\n", "\n").replace("\r", "\n")):
    g, run = GitHub(keeps=keeps), files({**RUN, "comments": ENDS})
    check("and so is one with a carriage return of its own, kept by GitHub or not",
          (go(g, run), go(g, run), texts(g)[1]), (ALL, ALL, keeps(marked(2, of=ENDS))))
for name, change in (("a letter", lambda t: t.replace("two", "tw0")), ("a space", lambda t: t.replace("two", "t wo")), ("a line", lambda t: t.replace("two\n", "two"))):
    g, run = GitHub(at_post(3, "dropped")), files(RUN); go(g, run); later(run)
    i, who, text = g.comments[1]; g.comments[1] = (i, who, change(text)); n = posts(g)
    check(f"a comment on the PR with another text, by {name}, ends the program before it posts anything more",
          (go(g, run), posts(g) - n), ("comment 2 is on the PR with another text (110)", 0))
g, run = GitHub(keeps=lambda t: t.replace("three", "thr33")), files(RUN)
check("and so when it is the last one that is kept so", go(g, run), "comment 3 is on the PR with another text (115)")
g, run = GitHub(at_post(3, "dropped")), files(RUN); go(g, run); later(run); g.add(marked(1)); n = posts(g)
check("a comment that is there twice ends it too", (go(g, run), posts(g) - n), ("comment 1 is on the PR more than once (105, 115)", 0))
g = GitHub(lambda n, m, path: g.comments.pop(1) and None if m == "GET" and posts(g) == 3 else None); run = files(RUN)
check("a comment taken off the PR while the program runs is said", go(g, run), "comment 2 is no longer on the PR")
g, run = GitHub(poster="else"), files(RUN)
WRONG = "the token is of else, not of app[bot]"
check("when the token is of another account than the one named, one comment is posted, and none after it",
      (go(g, run), go(g, run), later(run), go(g, run), posts(g)), (f"comment 1 was posted (105), but {WRONG}", WRONG, None, WRONG, 1))

many = [(i, "x", f"c{i}") for i in range(1, 151)]
g, run = GitHub(at_post(1, "lost"), before=many[:125]), files(RUN)
check("the PR's comments are read page by page, to the last", ([go(g, run), go(g, run)], texts(g)[125:]),
      ([NO_ANSWER, {"pr": 7, "comments": [130, 135, 140]}], whole()))
g, run = GitHub(before=many[:100]), files(RUN)
check("a full last page is followed by an empty one", go(g, run), {"pr": 7, "comments": [105, 110, 115]})
P.PAGES = 2
g, run = GitHub(before=many[:97]), files(RUN)
check("a run that fills the last page the program reads is published, and read again",
      (go(g, run), len(g.comments), go(g, run)), ({"pr": 7, "comments": [102, 107, 112]}, 100, {"pr": 7, "comments": [102, 107, 112]}))
check("one that would pass it, or a PR that already does, gets nothing",
      [(go(g := GitHub(before=many[:n]), files(RUN)), posts(g)) for n in (98, 101, 150)],
      [(f"the PR has {n} comments, and could not be read with 3 more", 0) for n in (98, 101)] + [("GET /repos/o/r/issues/7/comments: more than 100 comments", 0)])
P.PAGES = 200

check("a number that is not a PR's gets no comment",
      (go(g := GitHub(lambda n, m, path: (404, {"message": "Not Found"}) if "/pulls/" in path else None), files(RUN)),
       posts(g)), ("GET /repos/o/r/pulls/7: GitHub answered 404 (Not Found)", 0))
other = GitHub()
g = GitHub(lambda n, m, path: (302, {}, ("Location", other.api + path)))
check("a redirect is never followed, so the token goes nowhere else",
      (go(g, files(RUN)), other.seen), ("GET /repos/o/r/pulls/7: GitHub answered 302", []))
check("a reply that is not JSON is an error", go(GitHub(lambda n, m, path: (200, b"<html>")), files(RUN)),
      "GET /repos/o/r/pulls/7: status 200, with a reply that is not JSON")
P.REPLY_BYTES = 20
check("a reply longer than the program reads is an error",
      go(GitHub(lambda n, m, path: (200, b" " * 21)), files(RUN)),
      "GET /repos/o/r/pulls/7: GitHub's reply is longer than 20 bytes")
P.REPLY_BYTES = 64 << 20
check("a page of the longest comments, each character written in twelve bytes, fits in what is read of a reply",
      P.PAGE * (65_536 * 12 + 10_000) < P.REPLY_BYTES, True)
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
check("a list of comments, or a comment's answer, of another shape is an error",
      [go(GitHub(lambda n, m, path: (200, x) if "comments" in path else None), files(RUN)) for x in ({}, [1], [{"id": "4"}])]
      + [go(GitHub(at_post(1, (201, x))), files(RUN)) for x in ([], {"id": None})],
      ["GET /repos/o/r/issues/7/comments?per_page=50&page=1: GitHub's reply is not a list of comments"] * 3
      + ["POST /repos/o/r/issues/7/comments: GitHub's reply has no comment number"] * 2)

def refusal(paths, **kw):
    g = GitHub(); said = str(go(g, paths, **kw)); return said.replace(paths[0], "RUN").replace(paths[1], "TRIED"), g.seen
cut_run = json.dumps(RUN)
check("a file that is not a whole run is refused before anything is sent: cut, another JSON, no PR, no comment, an empty"
      " one, one longer than GitHub takes",
      [refusal(files(text=cut_run[:-1])), refusal(files([1])), refusal(files({**RUN, "x": 1})), refusal(files({**RUN, "record": []})),
       refusal(files({**RUN, "record": {"pr": True}})), refusal(files({**RUN, "record": {"pr": 0}})),
       *[refusal(files({**RUN, "comments": c})) for c in ([], "x", ["a", 1], ["a", " \n"], ["x" * 65_337])]],
      [("RUN is not a run's JSON: it was cut, or is another file", [])]
      + [("RUN is not a run: it needs its record and its comments", [])] * 3
      + [("RUN: the run's record names no PR", [])] * 2
      + [("RUN: a run has at least one comment, each a text of at most 65336 characters", [])] * 5)
check("a missing token, one with a line end, or a repository not named OWNER/NAME is refused before anything is sent",
      [refusal(files(RUN), token=None), refusal(files(RUN), token="a\nb"), refusal(files(RUN), repo="o/../x"),
       refusal(files(RUN), repo="o/r?x")],
      [("GITHUB_TOKEN is missing, or is not a token", [])] * 2 + [("--repo is OWNER/NAME", [])] * 2)

check("the longest comment fits in what GitHub takes, with its line", 65_536 - 65_336 >= len("\n\n" + P.mark("f" * 64, 9999, 9999)), True)

g, run = GitHub(lambda n, m, path: (200, [{"id": 3, "body": None}, {"id": 4, "user": None}]) if m == "GET" and "comments" in path else None), files(RUN)
check("a comment with no text, or of an account that is gone, is read as one", go(g, run), "comment 1 is no longer on the PR")

def tried(text):
    """How the program ends with a file of what was tried of this text, how many comments it posted, and whether the file
    stayed as it was."""
    run = files(RUN); g = GitHub(); own = {"run": P.read_run(run[0])[2], "repo": "o/r", "pr": 7, "comment": 0, "at": 0, "login": None}
    text = text if type(text) is str else json.dumps({**own, **text})
    with open(run[1], "w") as f: f.write(text)
    said = go(g, run)
    return (said if type(said) is dict else said.replace(run[1], "TRIED")), posts(g), read(run[1]) == text
check("the file of what was tried of another run, or another file given by mistake, is refused and stays as it was",
      [tried(x) for x in ({"run": "x"}, {"repo": "o/x"}, {"pr": 8}, {"more": 1}, "[]", "notes", "")],
      [("TRIED is not of this run", 0, True)] * 5 + [("TRIED is not a file of this program", 0, True)] * 2)
check("and the one of this run is not", tried({})[:2], (ALL, 3))
g, run = GitHub(), files(RUN)
with open(run[0], "rb") as held:
    fcntl.flock(held, fcntl.LOCK_EX)
    check("two processes never publish one run at the same time",
          (go(g, run).replace(run[0], "RUN"), g.seen), ("RUN: another process is publishing this run", []))
check("and the run is let go when the first one ends", go(g, run), ALL)

order, real, real_all = [], os.fsync, os.sync
def fsync(n): order.append("disk"); real(n)
def sync(): order.append(f"named {json.loads(read(run[1]))['comment']}")
g, run = GitHub(lambda n, m, path: order.append(m)), files(RUN)
os.fsync, os.sync = fsync, sync
try: go(g, run)
finally: os.fsync, os.sync = real, real_all
check("which comment is about to be posted is on the disk, under the file's name, before it is",
      order, ["GET", "GET", "disk", "named 1", "POST", "disk", "named 2", "POST", "disk", "named 3", "POST", "GET"])
slept = []
P.publish(["a", "b"], "s", "o/r", 7, ME, files(RUN)[1], P.github(TOKEN, GitHub().api), slept.append)
check("the program waits between two posts, and not after the last", slept, [P.PAUSE])

TMP.cleanup()
print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
