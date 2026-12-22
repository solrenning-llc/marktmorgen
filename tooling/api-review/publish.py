#!/usr/bin/env python3
"""Publishes on its PR the comments of one run of review.py (AGENTS.md, rule RA (c)).

review.py writes a run to stdout as one JSON text, {"record": ..., "comments": [...]} (run_json), and publishes nothing.
This program reads that text from a file and posts its comments on the PR the record names, in order, each one as it is,
with one line before it, that a reader of the PR does not see: which comment of which run it is (mark).

    GITHUB_TOKEN=... python3 -I publish.py --run RUN.json --repo OWNER/NAME --as LOGIN

It is a program apart so the process that reviews needs no token of GitHub, and the one that publishes no key of the
API: whoever starts them gives each one only its own (python3 -I does not take the environment away).

It posts a run once, and never goes on with one that stopped halfway: GitHub may still make a comment whose answer never
came, so what is missing then is for a person to say. Before the first post it makes RUN.json.begun, beside the run's own
file (the file itself, when RUN.json is a link to it), where none was. While that is there, every command for that file
only reads the PR. When the whole run is on it, as LOGIN, the account the token is of, wrote it, in order and with each
text as it is, it gives the numbers, as it does after publishing; when not, it says so and posts nothing. The program
never takes RUN.json.begun away. A copy of RUN.json has none beside it, and is a run not begun: a run is kept in one file,
with one name (a second one, by a hard link, is refused).

One run at a time is published with one file of this program (alone), so the comments of two are never mixed; whoever
starts it starts the runs in their order.
"""
import argparse, contextlib, fcntl, hashlib, http.client, json, os, re, sys, time
import urllib.error, urllib.request

API = "https://api.github.com"
SECONDS = 30                 # the longest wait for GitHub to connect or to send more of a reply
REPLY_BYTES = 64 << 20       # the most of a reply that is read: a page of the longest comments fits, each character in 12 bytes
PAGE = 50                    # the comments of one page of the PR's list
READINGS = 5                 # how many times the PR's list is read, at the most, until it is the same twice in a row
PAUSE = 1.0                  # the seconds between two posts, as GitHub asks of a program that writes
LOCK = os.path.abspath(__file__)   # the file whose lock is held while a run is published: nothing is written in it
COMMENT_MOST = 65_536 - 200  # the most characters of a comment, of the 65,536 GitHub takes, with room for its line


def need(ok, said):
    if not ok: raise SystemExit(said)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is never followed, and the place it names not even read: the token would go there with the request."""
    def http_error_302(self, *a): return None
    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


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
    """(the PR, the head reviewed, the comments, the SHA-256 of the file) of a run review.py wrote; anything else is refused."""
    with open(path, "rb") as f: data, names = f.read(), os.fstat(f.fileno()).st_nlink
    need(names == 1, f"{path} has {names} names: a run is kept in one file, with one name")
    try: run = json.loads(data)
    except ValueError: raise SystemExit(f"{path} is not a run's JSON: it was cut, or is another file") from None
    need(type(run) is dict and set(run) == {"record", "comments"} and type(run["record"]) is dict,
         f"{path} is not a run: it needs its record and its comments")
    pr, head, comments = run["record"].get("pr"), run["record"].get("head"), run["comments"]
    need(type(pr) is int and pr > 0, f"{path}: the run's record names no PR")
    need(type(head) is str and re.fullmatch(r"[0-9a-f]{40}", head), f"{path}: the run's record names no head")
    need(type(comments) is list and comments and all(type(c) is str and c.strip() and len(c) <= COMMENT_MOST
                                                     for c in comments),
         f"{path}: a run has at least one comment, each a text of at most {COMMENT_MOST} characters")
    return pr, head, comments, hashlib.sha256(data).hexdigest()


def mark(sha, n, of):
    """The line that says which comment of which run (sha, of its file) a comment is: GitHub shows nothing of it."""
    return f"<!-- api-review run {sha}, comment {n} of {of} -->"


def comments_of(call, at):
    """[(number, author, text)] of every comment of the PR, the oldest first, as GitHub gives them. A comment taken off the
    PR between two pages moves another one to the page already read, where it is not seen: so a list that may have a second
    page is read again until it is the same twice in a row."""
    before = None
    for _ in range(READINGS):
        found = reading(call, at)
        if len(found) < PAGE or found == before: return found
        before = found
    raise SystemExit(f"GET {at}: the comments were not the same in two readings in a row, of {READINGS}: start this again later")


def reading(call, at):
    """The comments of the PR, read once, page by page."""
    found, page = [], 0
    while len(found) == PAGE * page:   # every page until now was full
        page += 1; path = f"{at}?per_page={PAGE}&page={page}"
        status, reply = call("GET", path)
        need(status == 200, refused("GET", path, status, reply))
        found += [comment_of(c) for c in reply] if type(reply) is list and len(reply) <= PAGE else [None]
        need(None not in found, f"GET {path}: GitHub's reply is not a list of at most {PAGE} comments")
        need(all(a[0] < b[0] for a, b in zip(found, found[1:])), f"GET {path}: comments out of order, or given twice")
    return found


def comment_of(said):
    """(number, author, text) of a comment as GitHub gives it, or None when it is not one. The author is in small letters,
    as every login is compared here (GitHub takes both for the same); a comment of an account that is gone has none."""
    if type(said) is not dict or type(said.get("id")) is not int: return None
    user, text = said.get("user"), said.get("body")
    who = None if user is None else user.get("login") if type(user) is dict else 0   # 0 is no login: refused below
    if not (who is None or type(who) is str) or not (text is None or type(text) is str): return None
    return said["id"], who and who.lower(), lines(text or "")


def lines(text):
    """The text with each line ended by a line feed alone, as every text is compared here, whatever GitHub does to it."""
    return text.replace("\r\n", "\n").replace("\r", "\n")


@contextlib.contextmanager
def alone():
    """While it lasts, no other process publishes with this file of the program; when one does, this one ends before it
    asks GitHub anything."""
    with open(LOCK, "rb") as f:
        try: fcntl.flock(f, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise SystemExit("another run is being published: start this one again after it") from None
        yield


def of_pr(call, repo, pr, head):
    """Whether head is a commit of the PR, so a run is never published on the PR of the same number of another repository.
    An issue of that number is not a PR, and is refused."""
    path = f"/repos/{repo}/pulls/{pr}"
    status, reply = call("GET", path)
    need(status == 200, refused("GET", path, status, reply))
    now = reply.get("head") if type(reply) is dict else None
    if type(now) is dict and now.get("sha") == head: return True
    for page in (1, 2, 3):   # GitHub gives at most 250 of them
        at = f"{path}/commits?per_page=100&page={page}"
        status, reply = call("GET", at)
        need(status == 200 and type(reply) is list, refused("GET", at, status, reply))
        if any(type(c) is dict and c.get("sha") == head for c in reply): return True
        if len(reply) < 100: break
    return False


@alone()
def publish(comments, sha, repo, pr, head, login, begun, call, sleep=time.sleep):
    """Posts the comments of a run of that head on the PR, as login, and returns the number of each, read there when all
    are done; of a run that is whole there already, posts none. begun is the name of the file made before the first post,
    always the same for the same run. See the program's own text."""
    at, first = f"/repos/{repo}/issues/{pr}/comments", mark(sha, 1, 1).split(",")[0]   # how every line of this run begins
    login = login.lower()
    # Its line goes first: after a text that ends inside a block of code, it would be read as part of the block, and seen.
    texts = [f"{mark(sha, n, len(comments))}\n\n{text}" for n, text in enumerate(comments, 1)]

    def there():
        """[the number of each comment of login's on the PR with a line of this run]; whether they are the run, whole"""
        found = [(i, body) for i, who, body in comments_of(call, at) if who == login and first in body]
        return [i for i, _ in found], [body for _, body in found] == [lines(text) for text in texts]

    need(of_pr(call, repo, pr, head), f"{head}, the head the run reviewed, is not a commit of {repo}'s PR {pr}")
    ids, whole = there()
    if whole: return ids
    need(not ids, f"the PR has part of this run, or another text of it, for a person to see: {ids}")
    try: file = open(begun, "x", encoding="utf-8")   # one process alone makes it, and never over another file
    except FileExistsError: raise SystemExit(f"{begun}: this run was begun and is not on the PR: for a person to see") from None
    with file: file.write(f"{repo} {pr} {sha}\n"); file.flush(); os.fsync(file.fileno())
    os.sync()   # its name too is on the disk before the first post
    for n, text in enumerate(texts, 1):
        if n > 1: sleep(PAUSE)
        status, reply = call("POST", at, {"body": text})
        need(status == 201, refused("POST", at, status, reply))
        need((comment_of(reply) or (None,))[1:] == (login, lines(text)),
             f"comment {n} is on the PR, and GitHub does not say it is of {login} with its text: none after it was posted")
    ids, whole = there()
    need(whole, f"the run was posted, and is not whole on the PR, for a person to see: {ids}")
    return ids


def main(argv, api=API):
    p = argparse.ArgumentParser(prog="publish.py", allow_abbrev=False, description="Publishes one run of review.py on its PR.")
    p.add_argument("--run", required=True, help="the file with the JSON review.py wrote")
    p.add_argument("--repo", required=True, help="OWNER/NAME")
    p.add_argument("--as", dest="login", required=True, help="the account the token is of (an App's is NAME[bot])")
    args = p.parse_args(argv)
    need(re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_-][A-Za-z0-9._-]*", args.repo), "--repo is OWNER/NAME")
    need(re.fullmatch(r"[A-Za-z0-9_-]+(\[bot\])?", args.login), "--as is the login of an account, or an App's NAME[bot]")
    call = github(os.environ.get("GITHUB_TOKEN"), api)
    pr, head, comments, sha = read_run(args.run)
    ids = publish(comments, sha, args.repo, pr, head, args.login, os.path.realpath(args.run) + ".begun", call)
    print(json.dumps({"pr": pr, "comments": ids}))


if __name__ == "__main__":
    main(sys.argv[1:])
