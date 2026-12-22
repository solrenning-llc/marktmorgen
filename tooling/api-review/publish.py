#!/usr/bin/env python3
"""Publishes on its PR the comments of one run of review.py (AGENTS.md, rule RA (c)).

review.py writes a run to stdout as one JSON text, {"record": ..., "comments": [...]} (run_json), and publishes nothing.
This program reads that text from a file and posts its comments on the PR the record names, in order, each one as it is,
with one line more, that a reader of the PR does not see: which comment of which run it is (mark).

    GITHUB_TOKEN=... python3 -I publish.py --run RUN.json --repo OWNER/NAME --as LOGIN --tried RUN.tried

It is a program apart so the process that reviews needs no token of GitHub, and the one that publishes no key of the
API: whoever starts them gives each one only its own (python3 -I does not take the environment away).

The same command, after any stop, posts what is not on the PR yet. What is there is known by its line and by its author,
LOGIN, the account the token is of, so no comment of another account, and no other of LOGIN's, is taken for one of the
run. One of the run with another text, or there twice, ends the program before it posts anything more. A post whose
answer never came may still be made by GitHub, so RUN.tried says, on the disk before each post, which comment is about to
be posted and when, and that one is posted again only SETTLED seconds later, if it is not on the PR by then.
"""
import argparse, fcntl, hashlib, http.client, json, os, re, sys, time
import urllib.error, urllib.request

API = "https://api.github.com"
SECONDS = 30                 # the longest wait for GitHub to connect or to send more of a reply
REPLY_BYTES = 64 << 20       # the most of a reply that is read: a page of the longest comments fits, each character in 12 bytes
PAGE = 50                    # the comments of one page of the PR's list
PAGES = 200                  # the most pages of it that may have comments
PAUSE = 1.0                  # the seconds between two posts, as GitHub asks of a program that writes
SETTLED = 600                # the seconds after which a post with no answer is over: GitHub ends a request at 10 (its REST
                             # guide, "Timeouts", read on 22 December 2026)
COMMENT_MOST = 65_536 - 200  # the most characters of a comment, of the 65,536 GitHub takes, with room for its line


def need(ok, said):
    if not ok: raise SystemExit(said)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is never followed: the token would go with the request to the place it names."""
    def redirect_request(self, *a, **k): return None


def github(token, api=API):
    """call(method, path, body=None) -> (status, the reply's JSON), with the token in the request's header only. A
    status is given as it comes, a redirect too; a reply that does not come, or is not JSON, raises SystemExit."""
    need(type(token) is str and re.fullmatch(r"[!-~]+", token), "GITHUB_TOKEN is missing, or is not a token")
    opener = urllib.request.build_opener(NoRedirect)

    def call(method, path, body=None):
        request = urllib.request.Request(api + path, method=method, headers={
            "Accept": "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "api-review-publish", "Content-Type": "application/json"},
            data=None if body is None else json.dumps(body).encode())
        request.add_unredirected_header("Authorization", "Bearer " + token)
        try:
            try: reply = opener.open(request, timeout=SECONDS)
            except urllib.error.HTTPError as e: reply = e
            with reply: status, data, missing = reply.status, reply.read(REPLY_BYTES + 1), reply.length
        except (OSError, http.client.HTTPException) as e:   # URLError and a timeout are OSErrors
            raise SystemExit(f"{method} {path}: no answer from GitHub ({type(e).__name__})") from None
        need(len(data) <= REPLY_BYTES, f"{method} {path}: GitHub's reply is longer than {REPLY_BYTES} bytes")
        need(not missing, f"{method} {path}: GitHub's reply was cut")   # read(most) does not say so
        try: return status, json.loads(data)
        except ValueError: raise SystemExit(f"{method} {path}: status {status}, with a reply that is not JSON") from None
    return call


def refused(method, path, status, reply):
    """What an unexpected status says, with GitHub's own message."""
    said = reply.get("message") if type(reply) is dict else None
    return f"{method} {path}: GitHub answered {status}" + (f" ({str(said)[:300]})" if said else "")


def read_run(path):
    """(the PR, the comments, the SHA-256 of the file) of a run review.py wrote; anything else is refused."""
    with open(path, "rb") as f: data = f.read()
    try: run = json.loads(data)
    except ValueError: raise SystemExit(f"{path} is not a run's JSON: it was cut, or is another file") from None
    need(type(run) is dict and set(run) == {"record", "comments"} and type(run["record"]) is dict,
         f"{path} is not a run: it needs its record and its comments")
    pr, comments = run["record"].get("pr"), run["comments"]
    need(type(pr) is int and pr > 0, f"{path}: the run's record names no PR")
    need(type(comments) is list and comments and all(type(c) is str and c.strip() and len(c) <= COMMENT_MOST
                                                     for c in comments),
         f"{path}: a run has at least one comment, each a text of at most {COMMENT_MOST} characters")
    return pr, comments, hashlib.sha256(data).hexdigest()


def mark(sha, n, of):
    """The line that says which comment of which run (sha, of its file) a comment is: GitHub shows nothing of it."""
    return f"<!-- api-review run {sha}, comment {n} of {of} -->"


def comments_of(call, at):
    """[(number, author, text)] of every comment of the PR, the oldest first, each line of the text ended by a line
    feed alone, whatever ends it there; a comment of the run is compared so too."""
    found = []
    for page in range(1, PAGES + 2):
        path = f"{at}?per_page={PAGE}&page={page}"
        status, reply = call("GET", path)
        need(status == 200, refused("GET", path, status, reply))
        need(type(reply) is list and all(type(c) is dict and type(c.get("id")) is int for c in reply),
             f"GET {path}: GitHub's reply is not a list of comments")
        found += [(c["id"], login_of(c), body_of(c)) for c in reply]
        if len(reply) < PAGE: return found
    raise SystemExit(f"GET {at}: more than {PAGE * PAGES} comments")


def login_of(comment): return (comment.get("user") or {}).get("login")
def body_of(comment): return lines(comment.get("body") or "")
def lines(text): return text.replace("\r\n", "\n").replace("\r", "\n")


class Tried:
    """The last post that was about to be made of a run (its file's SHA-256, the repository and the PR), in a file:
    comment, its number, or 0; at, when; and login, the account GitHub said wrote it when it was not the one expected."""

    def __init__(self, path, run):
        self.path, self.last = path, {**run, "comment": 0, "at": 0, "login": None}
        try:
            with open(path, encoding="utf-8") as f: last = json.load(f)
        except FileNotFoundError: return
        except ValueError: raise SystemExit(f"{path} is not a file of this program") from None
        need(type(last) is dict and last.keys() == self.last.keys() and all(last[k] == run[k] for k in run),
             f"{path} is not of this run")
        self.last = last

    def write(self, **new):
        """Puts it on the disk, whole, before anything else is done."""
        self.last.update(new)
        with open(self.path + ".new", "w", encoding="utf-8") as f: json.dump(self.last, f); f.flush(); os.fsync(f.fileno())
        os.replace(self.path + ".new", self.path); os.sync()


def publish(comments, sha, repo, pr, login, tried, call, sleep=time.sleep, clock=time.time):
    """Posts what is left of the comments of a run on the PR, as login, checks that every one is there with its text, and
    returns the number of each. tried is the name of its file. See the program's own text."""
    at, tried = f"/repos/{repo}/issues/{pr}/comments", Tried(tried, {"run": sha, "repo": repo, "pr": pr})
    marks = [mark(sha, n, len(comments)) for n in range(1, len(comments) + 1)]
    texts = [f"{text}\n\n{m}" for text, m in zip(comments, marks)]

    def there():
        """(the number of each comment of the run on the PR, None for one that is not; how many comments the PR has)"""
        found, ids = comments_of(call, at), []
        for n, (text, m) in enumerate(zip(texts, marks), 1):
            ours = [(i, body) for i, who, body in found if who == login and body.endswith(m)]
            need(len(ours) < 2, f"comment {n} is on the PR more than once ({', '.join(str(i) for i, _ in ours)})")
            need(not ours or ours[0][1] == lines(text), f"comment {n} is on the PR with another text ({ours and ours[0][0]})")
            ids.append(ours[0][0] if ours else None)
        return ids, len(found)

    need(tried.last["login"] is None, f"the token is of {tried.last['login']}, not of {login}")
    path = f"/repos/{repo}/pulls/{pr}"   # an issue of that number is not a PR, and its comments are not this run's place
    status, reply = call("GET", path)
    need(status == 200, refused("GET", path, status, reply))
    ids, many = there()
    left = [n for n, i in enumerate(ids, 1) if i is None]
    need(many + len(left) <= PAGE * PAGES, f"the PR has {many} comments, and could not be read with {len(left)} more")
    ago = clock() - tried.last["at"]
    need(tried.last["comment"] not in left or ago >= SETTLED,
         f"comment {tried.last['comment']} had no answer {ago:.0f} s ago: GitHub may still be at it, for {SETTLED} s")
    for n in left:
        if n != left[0]: sleep(PAUSE)
        tried.write(comment=n, at=clock())
        status, reply = call("POST", at, {"body": texts[n - 1]})
        need(status == 201, refused("POST", at, status, reply))
        need(type(reply) is dict and type(reply.get("id")) is int, f"POST {at}: GitHub's reply has no comment number")
        if login_of(reply) != login:   # so the next run would not know it for its own, and would post it again
            tried.write(login=str(login_of(reply)))
            raise SystemExit(f"comment {n} was posted ({reply['id']}), but the token is of {login_of(reply)}, not of {login}")
    if left: ids, _ = there()
    need(None not in ids, f"comment {None in ids and ids.index(None) + 1} is no longer on the PR")
    return ids


def main(argv, api=API):
    p = argparse.ArgumentParser(prog="publish.py", allow_abbrev=False, description="Publishes one run of review.py on its PR.")
    p.add_argument("--run", required=True, help="the file with the JSON review.py wrote")
    p.add_argument("--repo", required=True, help="OWNER/NAME")
    p.add_argument("--as", dest="login", required=True, help="the account the token is of (an App's is NAME[bot])")
    p.add_argument("--tried", required=True, help="the file, of this run alone, that says which post was last tried")
    args = p.parse_args(argv)
    need(re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_-][A-Za-z0-9._-]*", args.repo), "--repo is OWNER/NAME")
    call = github(os.environ.get("GITHUB_TOKEN"), api)
    pr, comments, sha = read_run(args.run)
    with open(args.run, "rb") as held:   # one process publishes a run at a time
        try: fcntl.flock(held, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise SystemExit(f"{args.run}: another process is publishing this run") from None
        ids = publish(comments, sha, args.repo, pr, args.login, args.tried, call)
    print(json.dumps({"pr": pr, "comments": ids}))


if __name__ == "__main__":
    main(sys.argv[1:])
