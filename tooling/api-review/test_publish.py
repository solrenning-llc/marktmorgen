#!/usr/bin/env python3
"""The tests of publish.py, against a GitHub of its own on this machine: nothing is sent anywhere else."""
import contextlib, http.server, io, json, os, sys, tempfile, threading
from urllib.parse import parse_qs, urlsplit

sys.dont_write_bytecode = True   # nothing is left beside the program
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import publish as P

P.PAUSE, P.LOOK_AGAIN = 0.0, 0.01
TMP = tempfile.TemporaryDirectory()
CHECKS, FAILED, TOKEN = 0, 0, "synthetic-token-of-the-test"


def check(name, got, expected):
    global CHECKS, FAILED
    CHECKS += 1
    if got != expected: FAILED += 1; print(f"FAIL {name}\n  expected {expected!r}\n  got      {got!r}")


class GitHub(http.server.ThreadingHTTPServer):
    """The PR's comments, and what a request met: how(n, method, path) may give the answer of the nth request, or None
    for GitHub's own."""
    daemon_threads = True

    def __init__(self, how=lambda n, method, path: None, before=(), keeps=lambda text: text):
        super().__init__(("127.0.0.1", 0), Handler)
        self.comments, self.how, self.keeps, self.seen, self.tokens = list(before), how, keeps, [], set()
        self.next = max([i for i, _ in self.comments], default=100) + 5
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.api = f"http://127.0.0.1:{self.server_address[1]}"

    def add(self, text): self.comments.append((self.next, self.keeps(text))); self.next += 5; return self.comments[-1]


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass

    def do_GET(self): self.answer(None)
    def do_POST(self): self.answer(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))

    def answer(self, body):
        g, at = self.server, urlsplit(self.path)
        g.seen.append((self.command, self.path)); g.tokens.add(self.headers.get("Authorization"))
        said = g.how(len(g.seen), self.command, self.path)
        if said == "lost": g.add(body["body"]); self.close_connection = True; return   # posted, and the answer never comes
        if said == "dropped": self.close_connection = True; return                     # not posted, and no answer
        if said is None and at.path == "/repos/o/r/pulls/7": said = (200, {"number": 7})
        if said is None and at.path == "/repos/o/r/issues/7/comments":
            if body is not None: i, text = g.add(body["body"]); said = (201, {"id": i, "body": text})
            else:
                q = parse_qs(at.query); size, page = int(q["per_page"][0]), int(q["page"][0])
                said = (200, [{"id": i, "body": t} for i, t in g.comments[(page - 1) * size:page * size]])
        status, reply, *headers = said or (404, {"message": "Not Found"})
        data = reply if type(reply) is bytes else json.dumps(reply).encode()
        self.send_response(status)
        for name, value in headers: self.send_header(name, value)
        self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)


N = 0
def files(run=None, text=None):
    """A run's file and the name of its journal, in a folder of their own."""
    global N
    N += 1; folder = os.path.join(TMP.name, str(N)); os.mkdir(folder); path = os.path.join(folder, "run.json")
    with open(path, "w", encoding="utf-8") as f: f.write(text if text is not None else json.dumps(run))
    return path, os.path.join(folder, "posted")


def go(g, paths, token=TOKEN, repo="o/r"):
    """The program run on a run's file: what it printed, or how it ended."""
    out = io.StringIO()
    if token is None: os.environ.pop("GITHUB_TOKEN", None)
    else: os.environ["GITHUB_TOKEN"] = token
    try:
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()):
            P.main(["--run", paths[0], "--repo", repo, "--journal", paths[1]], g.api)
        return json.loads(out.getvalue())
    except SystemExit as e: return str(e.code)
    except Exception as e: return f"{type(e).__name__}: {e}"   # never how the program should end
    finally: os.environ.pop("GITHUB_TOKEN", None)


def read(path):
    with open(path, encoding="utf-8") as f: return f.read()


def posts(g): return sum(m == "POST" for m, _ in g.seen)
def texts(g): return [t for _, t in g.comments]


THREE = ["um: ção\n\n", "two\n```\nx\n```", "three"]
RUN = {"record": {"pr": 7, "head": "a" * 40}, "comments": THREE}

g, run = GitHub(before=[(40, "theirs")]), files(RUN)
check("the comments of a run go to the PR its record names, in order, each as it is, and the numbers are printed",
      (go(g, run), texts(g)), ({"pr": 7, "comments": [45, 50, 55]}, ["theirs", *THREE]))
check("the token goes only in the header, and every request is made with it", g.tokens, {"Bearer " + TOKEN})
check("the token is not in the journal", TOKEN in read(run[1]), False)
before = posts(g)
check("a run already published is not posted again: the same command gives the same numbers",
      (go(g, run), posts(g) - before, texts(g)), ({"pr": 7, "comments": [45, 50, 55]}, 0, ["theirs", *THREE]))

def stopped(how, times=1, **kw):
    """A run whose publishing stops once as how says, then runs again: how each time ended, and the PR's comments."""
    g, run = GitHub(how, **kw), files(RUN)
    return [go(g, run) for _ in range(times + 1)], texts(g)
def at_post(k, said):
    """how: the kth POST is answered with said."""
    seen = []
    def how(n, method, path):
        if method == "POST": seen.append(n)
        return said if method == "POST" and len(seen) == k else None
    return how
NO_ANSWER = "POST /repos/o/r/issues/7/comments: no answer from GitHub (RemoteDisconnected)"
for k in (1, 2, 3):
    check(f"when the answer of comment {k} never comes and the comment is on the PR, the next run finds it and does not"
          " post it again", stopped(at_post(k, "lost")),
          ([NO_ANSWER, {"pr": 7, "comments": [105, 110, 115]}], THREE))
    check(f"when comment {k} never reached the PR, the next run posts it, once", stopped(at_post(k, "dropped")),
          ([NO_ANSWER, {"pr": 7, "comments": [105, 110, 115]}], THREE))
check("a comment of the same text that was on the PR before is not taken for the one whose answer never came",
      stopped(at_post(1, "dropped"), before=[(40, THREE[0])]),
      ([NO_ANSWER, {"pr": 7, "comments": [45, 50, 55]}], [THREE[0], *THREE]))

class Late(GitHub):
    """A PR whose first comment, its answer lost, is in the list only from the second look on."""
    def __init__(self):
        self.looks = 0; super().__init__(self.late)
    def late(self, n, method, path):
        if method == "POST" and posts(self) == 1: return "dropped"
        if method == "GET" and "comments" in path and posts(self) == 1:
            self.looks += 1
            if self.looks == 2: self.add(THREE[0])
g, run = Late(), files(RUN)
check("a comment whose answer never came is looked for a second time before it is posted again",
      ([go(g, run), go(g, run)], texts(g), posts(g)), ([NO_ANSWER, {"pr": 7, "comments": [105, 110, 115]}], THREE, 3))

LIMIT = "POST /repos/o/r/issues/7/comments: GitHub answered 403 (You have exceeded a secondary rate limit)"
check("a refusal of GitHub ends the program with its status and message, and the next run goes on from there",
      stopped(at_post(2, (403, {"message": "You have exceeded a secondary rate limit"}))),
      ([LIMIT, {"pr": 7, "comments": [105, 110, 115]}], THREE))

many = [(i, f"c{i}") for i in range(1, 251)]
g, run = GitHub(at_post(1, "lost"), before=many), files(RUN)
check("the PR's comments are read page by page, to the last", ([go(g, run), go(g, run)], texts(g)[250:]),
      ([NO_ANSWER, {"pr": 7, "comments": [255, 260, 265]}], THREE))
g, run = GitHub(before=many[:200]), files(RUN)
check("a full last page is followed by an empty one", go(g, run), {"pr": 7, "comments": [205, 210, 215]})
P.PAGES = 2
check("a PR with more comments than the program reads ends it, with nothing posted",
      (go(g := GitHub(before=many), files(RUN)), posts(g)),
      ("GET /repos/o/r/issues/7/comments: more than 200 comments", 0))
P.PAGES = 100

g, run = GitHub(keeps=lambda t: t.replace("\n", "\n\n") + "\n"), files(RUN)
check("a comment kept with other white space is the same comment", go(g, run), {"pr": 7, "comments": [105, 110, 115]})
g, run = GitHub(keeps=lambda t: t.replace("two", "tw0")), files(RUN)
check("a comment kept with another character ends the program there, and the next run says so too, posting none twice",
      [(go(g, run), posts(g)), (go(g, run), posts(g))], [("comment 2 is on the PR with another text (110)", n) for n in (2, 3)])
g, run = GitHub(), files(RUN); go(g, run); gone = g.comments.pop(1)
check("a comment no longer on the PR is said", go(g, run), "comment 2 is no longer on the PR (110)")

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
check("a page of the comments that GitHub refuses is an error",
      go(GitHub(lambda n, m, path: (502, []) if "comments" in path else None), files(RUN)),
      "GET /repos/o/r/issues/7/comments?per_page=100&page=1: GitHub answered 502")
check("a list of comments, or a comment's answer, of another shape is an error",
      [go(GitHub(lambda n, m, path: (200, x) if "comments" in path else None), files(RUN)) for x in ({}, [1], [{"id": "4"}])]
      + [go(GitHub(at_post(1, (201, x))), files(RUN)) for x in ([], {"id": None})],
      ["GET /repos/o/r/issues/7/comments?per_page=100&page=1: GitHub's reply is not a list of comments"] * 3
      + ["POST /repos/o/r/issues/7/comments: GitHub's reply has no comment number"] * 2)

def refusal(paths, **kw):
    g = GitHub(); said = str(go(g, paths, **kw)); return said.replace(paths[0], "RUN").replace(paths[1], "JOURNAL"), g.seen
whole = json.dumps(RUN)
check("a file that is not a whole run is refused before anything is sent: cut, another JSON, no PR, no comment, an empty"
      " one, one longer than GitHub takes",
      [refusal(files(text=whole[:-1])), refusal(files([1])), refusal(files({**RUN, "x": 1})),
       refusal(files({**RUN, "record": {"pr": True}})), refusal(files({**RUN, "record": {"pr": 0}})),
       *[refusal(files({**RUN, "comments": c})) for c in ([], "x", ["a", 1], ["a", " \n"], ["x" * 65_537])]],
      [("RUN is not a run's JSON: it was cut, or is another file", [])]
      + [("RUN is not a run: it needs its record and its comments", [])] * 2
      + [("RUN: the run's record names no PR", [])] * 2
      + [("RUN: a run has at least one comment, each a text of at most 65536 characters", [])] * 5)
check("a missing token, one with a line end, or a repository not named OWNER/NAME is refused before anything is sent",
      [refusal(files(RUN), token=None), refusal(files(RUN), token="a\nb"), refusal(files(RUN), repo="o/../x"),
       refusal(files(RUN), repo="o/r?x")],
      [("GITHUB_TOKEN is missing, or is not a token", [])] * 2 + [("--repo is OWNER/NAME", [])] * 2)

def journal(text):
    """How the program ends with a journal of this text, run twice when it does not refuse it, and how many comments it
    posted."""
    run = files(RUN); g = GitHub(before=[(105, THREE[0])])
    head = json.dumps({"run": P.read_run(run[0])[2], "repo": "o/r", "pr": 7}) + "\n"
    with open(run[1], "w") as f: f.write(text.replace("HEAD", head))
    said = go(g, run)
    if type(said) is dict and go(g, run) != said: return "the second time is another", posts(g)
    return (said if type(said) is dict else said.replace(run[1], "JOURNAL")), posts(g)
FIRST = '{"post": 0, "after": 90}\n{"posted": 0, "id": 105}\n'
check("a journal goes on from its last whole line: one whose last line was cut is read without it",
      [journal("HEAD"), journal("HEAD" + FIRST), journal("HEAD" + FIRST[:-8]), journal('HEAD{"post": 0, "af')],
      [({"pr": 7, "comments": [110, 115, 120]}, 3), ({"pr": 7, "comments": [105, 110, 115]}, 2),
       ({"pr": 7, "comments": [105, 110, 115]}, 2), ({"pr": 7, "comments": [110, 115, 120]}, 3)])
def not_ours(text):
    """What is left of a file that is no journal of this run, given as the journal, and how the program ended."""
    run = files(RUN)
    with open(run[1], "w") as f: f.write(text)
    return str(go(GitHub(), run)).replace(run[1], "JOURNAL"), read(run[1]) == text
check("a file given as the journal by mistake is refused and stays as it was, with a last line with no end too; a"
      " journal whose first line was cut is begun again",
      [not_ours("notes"), not_ours("notes\nmore"), not_ours('{"run": "x"}\nmore'), journal('{"run": "')],
      [("JOURNAL is not a journal", True)] * 2 + [("JOURNAL is the journal of another run", True),
       ({"pr": 7, "comments": [110, 115, 120]}, 3)])
g, run = GitHub(lambda n, m, path: (200, [{"id": 3, "body": None}, {"id": 4}]) if m == "GET" and "comments" in path else None), files(RUN)
check("a comment with no text is read as one", go(g, run), "comment 1 is no longer on the PR (105)")
check("the journal of another run, or a file that is no journal, is refused, with nothing posted",
      [journal('{"run": "x", "repo": "o/r", "pr": 7}\n'), journal("text\n"),
       *[journal("HEAD" + x + "\n") for x in ("[]", '{"posted": 0, "id": 1}', '{"post": 1, "after": 1}',
                                             '{"post": 0, "after": null}', '{"post": 0, "after": 1}\n{"post": 0, "after": 1}',
                                             '{"post": 0, "after": 1}\n{"posted": 0, "id": "1"}')]],
      [("JOURNAL is the journal of another run", 0)] + [("JOURNAL is not a journal", 0)] * 7)
g, run = GitHub(), files(RUN); held = P.Journal(run[1], {"run": "x"})
check("two processes never publish one run at the same time",
      (go(g, run).replace(run[1], "JOURNAL"), g.seen), ("JOURNAL: another process is publishing this run", []))
held.file.close()
with open(run[1], "w") as f: f.write("text\n")
try: P.Journal(run[1], {"run": "x"})
except SystemExit as e:
    os.truncate(run[1], 0)   # e still holds the call that was refused
    with P.Journal(run[1], {"run": "x"}): check("a journal that is refused is let go at once", read(run[1]), '{"run": "x"}\n')

order, real, real_all = [], os.fsync, os.sync
def fsync(n): order.append("disk"); real(n)
g, run = GitHub(lambda n, m, path: order.append(m)), files(RUN)
os.fsync, os.sync = fsync, lambda: order.append("disk")
try: go(g, run)
finally: os.fsync, os.sync = real, real_all
check("each line of the journal is on the disk before the next step: the run's, with the file's name, then one before and"
      " one after each post", order, ["disk", "disk", "GET", "GET", "disk", "POST", "disk", "disk", "POST", "disk", "disk", "POST", "disk", "GET"])
slept = []
with P.Journal(files(RUN)[1], {}) as j: P.publish(["a", "b"], "o/r", 7, j, P.github(TOKEN, GitHub().api), slept.append)
check("the program waits between two posts, and not after the last", slept, [P.PAUSE])

TMP.cleanup()
print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
