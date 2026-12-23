#!/usr/bin/env python3
"""Publishes on its PR the comments of one run of review.py (AGENTS.md, rule RA (c)).

review.py writes a run to stdout as one JSON text, {"record": ..., "comments": [...]} (run_json), and publishes nothing.
This program reads that text from a file and posts its comments on the PR the record names, in order, each one as it is,
with one line before it, that a reader of the PR does not see: which comment of which run it is (mark).

    GITHUB_TOKEN=... python3 -I publish.py --run RUN.json --id ID --pull PULL.json --as LOGIN --state FOLDER

ID is the name whoever started the run gave it: another one for each run, and the same every time this program is started for
it. Two runs may write the same text, as two that failed the same way before the API answered do: ID tells them apart.
PULL.json is what GitHub's API answered of the PR when the run was started (GET /repos/OWNER/REPO/pulls/NUMBER), kept by
whoever started it. The run goes to that PR only when it is one of this repository (REPO), of the number the record says and
at the head the record says (belongs): the number alone could be another PR's, or one of another repository. It is of that
moment and is not asked of GitHub again: the PR may have a new head by now, and even not have the reviewed one any more.

It is a program apart so the process that reviews needs no token of GitHub, and the one that publishes no key of the
API: whoever starts them gives each one only its own (python3 -I does not take the environment away).

It posts a run once, and never goes on with one that stopped halfway: GitHub may still make a comment whose answer never
came, so what is missing then is for a person to say. Before the first post it makes RUN.json.begun, beside the run's own
file (the file itself, when RUN.json is a link to it), where none was. While that is there, every command for that file
only reads the PR. When the whole run is on it, as LOGIN, the account the token is of, wrote it, in order, with each
text as it is, to the last character, and no other comment between them, it gives the numbers, as it does after publishing;
when not, it says so and posts nothing. The program takes RUN.json.begun away only when it posted nothing: because another
run holds the PR (below), or because either file could not be made whole on the disk. A copy of RUN.json has none beside it, and is a run not begun: a run is kept in one file, with one
name (a second one, by a hard link, is refused, and so is a pipe).

One run is published at a time, whatever its PR (turn): while one is, this program refuses another before it reads or
makes anything of it, and it can be started again after. The machine lets the turn go when the process ends, however it
does.

The comments of two runs are never mixed on a PR. FOLDER, the same one for every run and every copy of this program, which
must be able to read it (what turn holds) and to write in it, has a
file for each PR with a run not known to be whole there (held), made before the run's first post and taken away once the
whole run is read on the PR. While it is there no other run is posted on that PR, nor a copy of the same one, however the
one that made it ended: a post whose answer never came may still reach the PR after it. Of a run that stopped halfway, a
person takes the file away, once nothing of the run can still come, and RUN.json.begun too when the run is to be posted
after all. Whoever starts this program starts the runs in their order, on one machine.
"""
import argparse, contextlib, fcntl, hashlib, http.client, json, os, queue, re, stat, sys, threading, time
import urllib.error, urllib.request

API = "https://api.github.com"
REPO = "solrenning-llc/marktmorgen"
SECONDS = 30                 # the longest wait for GitHub to connect or to send more of a reply
WHOLE = 120                  # the longest a request takes in all: finding GitHub's address, which SECONDS does not count, and its whole reply
REPLY_BYTES = 64 << 20       # the most of a reply that is read: a page of the longest comments fits, each character in 12 bytes
PAGE = 50                    # the comments of one page of the PR's list
READINGS = 5                 # how many times the PR's list is read, at the most, until it is the same twice in a row
PAUSE = 1.0                  # the seconds before each post, so between any two, of one run or of two (turn): GitHub asks it of a program that writes
COMMENT_MOST = 65_536 - 200  # the most characters of a comment, of the 65,536 GitHub takes, with room for its line


def need(ok, said):
    if not ok: raise SystemExit(said)


class NoRedirect(urllib.request.HTTPRedirectHandler):
    """A redirect is never followed, and the place it names not even read: the token would go there with the request."""
    def http_error_302(self, *a): return None
    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


def within(seconds, work):
    """What work() gives, or raises; a TimeoutError when it takes longer. It is left running then, and ends with the
    program: nothing else ends a wait for the machine's own answer of where GitHub is."""
    out = queue.SimpleQueue()
    def run():
        try: out.put((work(), None))
        except BaseException as e: out.put((None, e))
    threading.Thread(target=run, daemon=True).start()
    try: got, e = out.get(timeout=seconds)
    except queue.Empty: raise TimeoutError from None
    if e is not None: raise e
    return got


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
        def ask():
            try: reply = opener.open(request, timeout=SECONDS)
            except urllib.error.HTTPError as e: reply = e
            with reply: return reply.status, reply.read(REPLY_BYTES + 1), reply.length
        try: status, data, missing = within(WHOLE, ask)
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


def kept(path):
    """(what the file at path has, how many names it has); what is not a file, as a pipe, is refused, and not waited for."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
        try:
            said = os.fstat(fd)
            need(stat.S_ISREG(said.st_mode), f"{path} is not a file")
            with open(fd, "rb", closefd=False) as f: return f.read(), said.st_nlink
        finally: os.close(fd)
    except OSError as e: raise SystemExit(f"{path} could not be read ({e.strerror})") from None


def read_run(path, name):
    """(the PR, the head, the comments, the SHA-256 of its name and its file) of a run review.py wrote; anything else is refused."""
    data, names = kept(path)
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
    return pr, head, comments, hashlib.sha256(name.encode() + b"\n" + data).hexdigest()


def belongs(path, repo, pr, head):
    """Ends the program unless the file at path is GitHub's own answer of PR pr of repo, at that head."""
    try: pull = json.loads(kept(path)[0])
    except ValueError: raise SystemExit(f"{path} is not what GitHub answered of a PR: it is not JSON") from None
    def at(*names):
        found = pull
        for name in names: found = found.get(name) if type(found) is dict else None
        return found
    said, wanted = [at("base", "repo", "full_name"), at("number"), at("head", "sha")], [repo, pr, head]
    need([type(x) for x in said] == [str, int, str] and said == wanted,
         f"{path} is of {said[0]}'s PR {said[1]} at {said[2]}, and the run of {repo}'s PR {pr} at {head}")


def mark(sha, n, of):
    """The line that says which comment of which run (sha, read_run's) a comment is: GitHub shows nothing of it."""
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
    return said["id"], who and who.lower(), text or ""


def held(state, repo, pr):
    """The name of the file in the folder state that says which run of the PR is not known to be whole there."""
    return os.path.join(state, f"{repo.replace('/', '--')}--{pr}.posting")


@contextlib.contextmanager
def turn(state):
    """The one run being published on this machine, of all those with this folder state, by any of its names: with no other
    between what it reads of the PR and of the files, and what it does. Refused, not waited for, while another one is; and
    so is a folder that this process may not read, or whose disk cannot hold it for one process, as nothing would keep two
    apart."""
    alone = lambda e: SystemExit(f"--state {state} cannot be held for one run at a time: {type(e).__name__}: {e.strerror}")
    try: fd = os.open(state, os.O_RDONLY | os.O_DIRECTORY | os.O_CLOEXEC)
    except OSError as e: raise alone(e) from None
    try:
        try: fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise SystemExit(f"{state}: another run is being published: start this one again after it") from None
        except OSError as e: raise alone(e) from None
        yield
    finally: os.close(fd)


def unmade(path, e): return f"{path} could not be made: {type(e).__name__}: {e.strerror}"


@contextlib.contextmanager
def undone(path):
    """Takes the file at path, just made, away when what is done here does not end well, as no post was made yet: left, it
    would hold back a run that nothing of may be on the PR. An error of the disk ends the program with a text that says so."""
    try: yield
    except BaseException as e:
        said = unmade(path, e) if isinstance(e, OSError) else e.code if isinstance(e, SystemExit) else None
        try: os.unlink(path)
        except FileNotFoundError: pass
        except OSError as left: said = f"{said or type(e).__name__}; nothing was posted, and {path} is left there: {type(left).__name__}: {left.strerror}"
        if said is None: raise
        raise SystemExit(said) from None


def once(path, text):
    """Makes the file at path, with text, and says whether it did: one process alone makes it, and never over another file.
    One that could not be made whole is not left there, and ends the program."""
    try: file = open(path, "x", encoding="utf-8")
    except FileExistsError: return False
    except OSError as e: raise SystemExit(unmade(path, e)) from None
    with undone(path), file: file.write(text); file.flush(); os.fsync(file.fileno())
    return True


def publish(comments, sha, repo, pr, login, begun, state, call, sleep=time.sleep):
    """Posts the comments of a run on the PR, as login, and returns the number of each, read there when all are done; of a
    run that is whole there already, posts none. begun is the name of the file made before the first post, always the same
    for the same run, and state the folder of held, whose turn the caller has. See the program's own text."""
    hold, line = held(state, repo, pr), f"{repo} {pr} {sha}\n"
    def mine():
        """Whether the PR is held for this run."""
        try: return kept(hold)[0] == line.encode()
        except SystemExit: return False
    def done(ids):
        if mine():
            try: os.unlink(hold)
            except FileNotFoundError: pass   # a person may have just taken it away
            except OSError as e:
                raise SystemExit(f"the run is whole on the PR: {ids}; {hold}, which holds the PR, could not be taken away:"
                                 f" {type(e).__name__}: {e.strerror}") from None
        return ids
    at, first = f"/repos/{repo}/issues/{pr}/comments", mark(sha, 1, 1).split(",")[0]   # how every line of this run begins
    login = login.lower()
    # Its line goes first: after a text that ends inside a block of code, it would be read as part of the block, and seen.
    texts = [f"{mark(sha, n, len(comments))}\n\n{text}" for n, text in enumerate(comments, 1)]

    def there():
        """[the number of each comment of login's on the PR with a line of this run]; whether they are the run, whole. A
        comment that only quotes such a line, further down, is not one of a run that is whole, and counts with those of one
        that is not. One that is whole with other comments between its own, whoever wrote them, ends the program: a run's
        record is read right after its review, and no comment can be moved."""
        every = comments_of(call, at)
        having = [n for n, (_, who, body) in enumerate(every) if who == login and first in body]
        own = [n for n in having if every[n][2].startswith(first)]
        whole = [every[n][2] for n in own] == texts
        found = own if whole else having
        ids = [every[n][0] for n in found]
        between = [every[n][0] for n in range(found[0], found[-1]) if n not in found] if whole else []
        need(not between, f"the run is on the PR, with other comments between its own, for a person to see: {ids}, and between them {between}")
        return ids, whole

    path = f"/repos/{repo}/pulls/{pr}"   # an issue of that number is not a PR, and is refused
    status, reply = call("GET", path)
    need(status == 200, refused("GET", path, status, reply))
    ids, whole = there()
    if whole: return done(ids)
    need(not ids, f"the PR has part of this run, or another text of it, for a person to see: {ids}")
    need(once(begun, line), f"{begun}: this run was begun and is not on the PR: for a person to see")   # one process alone goes on
    with undone(begun):
        need(once(hold, line), f"{hold}: a run of this PR stopped halfway: start this one again once it is whole there, or a"
                               " person took that file away")
    os.sync()   # the names of both are on the disk too before the first post
    for n, text in enumerate(texts, 1):
        sleep(PAUSE)   # the first one too: another run may have ended just now
        status, reply = call("POST", at, {"body": text})
        need(status == 201, refused("POST", at, status, reply))
        need((comment_of(reply) or (None,))[1:] == (login, text),
             f"comment {n} is on the PR, and GitHub does not say it is of {login} with its text: none after it was posted")
    ids, whole = there()
    need(whole, f"the run was posted, and is not whole on the PR, for a person to see: {ids}")
    return done(ids)


def main(argv, api=API, repo=REPO):
    p = argparse.ArgumentParser(prog="publish.py", allow_abbrev=False, description="Publishes one run of review.py on its PR.")
    p.add_argument("--run", required=True, help="the file with the JSON review.py wrote")
    p.add_argument("--id", required=True, help="the name of the run, which no other run has")
    p.add_argument("--pull", required=True, help="the file with what GitHub answered of the PR when the run was started")
    p.add_argument("--as", dest="login", required=True, help="the account the token is of (an App's is NAME[bot])")
    p.add_argument("--state", required=True, help="the folder, the same for every run, with a file for each PR a run is being posted on")
    args = p.parse_args(argv)
    need(re.fullmatch(r"[A-Za-z0-9_-]+(\[bot\])?", args.login), "--as is the login of an account, or an App's NAME[bot]")
    need(re.fullmatch(r"[A-Za-z0-9._-]{8,200}", args.id), "--id is a run's name: 8 to 200 letters, digits, dots, hyphens or underscores")
    need(os.path.isdir(args.state), f"--state {args.state} is not a folder")
    call = github(os.environ.get("GITHUB_TOKEN"), api)
    with turn(args.state):
        pr, head, comments, sha = read_run(args.run, args.id)
        belongs(args.pull, repo, pr, head)
        ids = publish(comments, sha, repo, pr, args.login, os.path.realpath(args.run) + ".begun", args.state, call)
    print(json.dumps({"pr": pr, "comments": ids}))


if __name__ == "__main__":
    main(sys.argv[1:])
