#!/usr/bin/env python3
"""Publishes on its PR the comments of one run of review.py (AGENTS.md, rule RA (c)).

review.py writes a run to stdout as one JSON text, {"record": ..., "comments": [...]} (run_json), and publishes nothing.
This program reads that text from a file and posts its comments on the PR the record names, in order, each one as it is.
It is a program apart so the process that reviews never holds GitHub's token, and the one that publishes never holds the
API's key.

    GITHUB_TOKEN=... python3 -I publish.py --run RUN.json --repo OWNER/NAME --journal RUN.posted

A run is published once. The journal says, before each post, that it is about to be made and what the newest comment of
the PR was, and after it the comment's number; each line is on the disk before the next step. So the same command, after
any stop, goes on from the first comment not yet posted; and a comment whose answer never came is looked for among those
newer than the one the journal names before it is posted again. A comment is known by its text, white space aside: what
stands between this program and GitHub may add a blank line, but another character is a different comment. At the
end every comment is read back from the PR, and one that is missing, or has another text, ends the program with an error.
"""
import argparse, fcntl, hashlib, http.client, json, os, re, sys, time
import urllib.error, urllib.request

API = "https://api.github.com"
SECONDS = 30                 # the longest wait for GitHub to connect or to send more of a reply
REPLY_BYTES = 64 << 20       # the most of a reply that is read: 100 comments of 65,536 characters fit several times
PAGE = 100                   # the comments of one page of the PR's list, the most GitHub gives
PAGES = 100                  # the most pages of it that are read
PAUSE = 1.0                  # the seconds between two posts, as GitHub asks of a program that writes
LOOK_AGAIN = 10.0            # the seconds before a comment with no answer is looked for a second time
COMMENT_MOST = 65_536        # the most characters of a GitHub comment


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
            with reply: status, data = reply.status, reply.read(REPLY_BYTES + 1)
        except (OSError, http.client.HTTPException) as e:   # URLError and a timeout are OSErrors
            raise SystemExit(f"{method} {path}: no answer from GitHub ({type(e).__name__})") from None
        need(len(data) <= REPLY_BYTES, f"{method} {path}: GitHub's reply is longer than {REPLY_BYTES} bytes")
        try: return status, json.loads(data)
        except ValueError: raise SystemExit(f"{method} {path}: status {status}, with a reply that is not JSON") from None
    return call


def refused(method, path, status, reply):
    """What an unexpected status says, with GitHub's own message."""
    said = reply.get("message") if type(reply) is dict else None
    return f"{method} {path}: GitHub answered {status}" + (f" ({str(said)[:300]})" if said else "")


def body_of(comment):
    """The text of a comment as GitHub gives it; one with no text has none."""
    return comment["body"] if type(comment.get("body")) is str else ""


def same(a, b):
    """Whether two comments have the same characters in the same order, white space aside."""
    return "".join(a.split()) == "".join(b.split())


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


class Journal:
    """The journal of one run's publishing: a file of JSON lines, the first naming the run (its file's SHA-256, the
    repository and the PR), then, for each comment n, {"post": n, "after": the newest comment before it} and {"posted":
    n, "id": its number}. It is held by one process at a time. A last line a stop left without its end is taken off: a
    post is made only once its line is whole on the disk, so a line cut there is of a post never made, or of one made
    whose number is looked for again."""

    def __init__(self, path, run):
        self.file = open(os.open(path, os.O_RDWR | os.O_CREAT | os.O_CLOEXEC, 0o600), "r+b")
        try: self.read(path, run)
        except BaseException: self.file.close(); raise

    def __enter__(self): return self
    def __exit__(self, *_): self.file.close()

    def read(self, path, run):
        """Holds the file, reads what was posted, and writes the first line of a journal that has none."""
        try: fcntl.flock(self.file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise SystemExit(f"{path}: another process is publishing this run") from None
        data = self.file.read()
        self.ids, self.after = [], None
        whole = data[:data.rfind(b"\n") + 1]
        if not whole:
            need(self.line(run).startswith(data), f"{path} is not a journal")   # empty, or its first line was cut
            self.file.truncate(0); self.file.seek(0); self.write(run); self.name_on_disk(path); return
        try: lines = [json.loads(line) for line in whole.splitlines()]
        except ValueError: raise SystemExit(f"{path} is not a journal") from None
        need(lines[0] == run, f"{path} is the journal of another run")
        for line in lines[1:]:
            n = len(self.ids)
            if self.after is None and type(line) is dict and line.keys() == {"post", "after"} and line["post"] == n \
                    and type(line["after"]) is int:
                self.after = line["after"]
            elif self.after is not None and type(line) is dict and line.keys() == {"posted", "id"} and line["posted"] == n \
                    and type(line["id"]) is int:
                self.ids.append(line["id"]); self.after = None
            else: raise SystemExit(f"{path} is not a journal")
        self.file.truncate(len(whole)); self.file.seek(len(whole))   # only now, when it is known to be this run's

    @staticmethod
    def line(value): return json.dumps(value).encode() + b"\n"

    def write(self, value): self.file.write(self.line(value)); self.file.flush(); os.fsync(self.file.fileno())

    @staticmethod
    def name_on_disk(path):
        """Puts the name of a new journal on the disk too, so a machine that stops does not lose the whole file."""
        folder = os.open(os.path.dirname(os.path.abspath(path)), os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
        try: os.fsync(folder)
        finally: os.close(folder)

    def posting(self, after): self.write({"post": len(self.ids), "after": after}); self.after = after

    def posted(self, number): self.write({"posted": len(self.ids), "id": number}); self.ids.append(number); self.after = None


def comments_of(call, at):
    """[(number, text)] of every comment of the PR, the oldest first."""
    found = []
    for page in range(1, PAGES + 1):
        path = f"{at}?per_page={PAGE}&page={page}"
        status, reply = call("GET", path)
        need(status == 200, refused("GET", path, status, reply))
        need(type(reply) is list and all(type(c) is dict and type(c.get("id")) is int for c in reply),
             f"GET {path}: GitHub's reply is not a list of comments")
        found += [(c["id"], body_of(c)) for c in reply]
        if len(reply) < PAGE: return sorted(found)
    raise SystemExit(f"GET {at}: more than {PAGES * PAGE} comments")


def publish(comments, repo, pr, journal, call, sleep=time.sleep):
    """Posts what is left of comments on the PR, checks that every one is there with its text, and returns the number of
    each. See the program's own text."""
    at = f"/repos/{repo}/issues/{pr}/comments"
    if len(journal.ids) < len(comments):
        path = f"/repos/{repo}/pulls/{pr}"   # an issue of that number is not a PR, and its comments are not this run's place
        status, reply = call("GET", path)
        need(status == 200, refused("GET", path, status, reply))
    while len(journal.ids) < len(comments):
        n = len(journal.ids); text = comments[n]
        if journal.after is not None:   # its post was about to be made when a run of this program stopped
            for wait in (0, LOOK_AGAIN):
                if wait: sleep(wait)
                there = next((i for i, body in comments_of(call, at) if i > journal.after and same(body, text)), None)
                if there is not None: break
            if there is not None: journal.posted(there); continue
        else: journal.posting(journal.ids[-1] if n else max((i for i, _ in comments_of(call, at)), default=0))
        status, reply = call("POST", at, {"body": text})
        need(status == 201, refused("POST", at, status, reply))
        need(type(reply) is dict and type(reply.get("id")) is int, f"POST {at}: GitHub's reply has no comment number")
        journal.posted(reply["id"])
        need(same(body_of(reply), text), f"comment {n + 1} is on the PR with another text ({reply['id']})")
        if n + 1 < len(comments): sleep(PAUSE)
    there = dict(comments_of(call, at))
    for n, (number, text) in enumerate(zip(journal.ids, comments), 1):
        need(number in there, f"comment {n} is no longer on the PR ({number})")
        need(same(there[number], text), f"comment {n} is on the PR with another text ({number})")
    return journal.ids


def main(argv, api=API):
    p = argparse.ArgumentParser(prog="publish.py", allow_abbrev=False, description="Publishes one run of review.py on its PR.")
    p.add_argument("--run", required=True, help="the file with the JSON review.py wrote")
    p.add_argument("--repo", required=True, help="OWNER/NAME")
    p.add_argument("--journal", required=True, help="the file that says what was posted, of this run alone")
    args = p.parse_args(argv)
    need(re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_-][A-Za-z0-9._-]*", args.repo), "--repo is OWNER/NAME")
    call = github(os.environ.get("GITHUB_TOKEN"), api)
    pr, comments, sha = read_run(args.run)
    with Journal(args.journal, {"run": sha, "repo": args.repo, "pr": pr}) as journal:
        ids = publish(comments, args.repo, pr, journal, call)
    print(json.dumps({"pr": pr, "comments": ids}))


if __name__ == "__main__":
    main(sys.argv[1:])
