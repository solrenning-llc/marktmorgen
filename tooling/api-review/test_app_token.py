#!/usr/bin/env python3
"""The tests of app_token.py, with a key made for them and a GitHub of their own on this machine: nothing is sent
anywhere else."""
import base64, contextlib, http.server, io, json, os, re, subprocess, sys, tempfile, threading, time

sys.dont_write_bytecode = True   # nothing is left beside the program
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import app_token as T

for name in [n for n in os.environ if n.lower().endswith("_proxy")]: del os.environ[name]   # the GitHub here is reached with no proxy
CHECKS, FAILED = 0, 0
TMP = tempfile.TemporaryDirectory()
KEY, PUBLIC = os.path.join(TMP.name, "key.pem"), os.path.join(TMP.name, "public.pem")
os.umask(0o077)
subprocess.run(["openssl", "genrsa", "-out", KEY, "2048"], check=True, capture_output=True)
subprocess.run(["openssl", "rsa", "-in", KEY, "-pubout", "-out", PUBLIC], check=True, capture_output=True)


def check(name, got, expected):
    global CHECKS, FAILED
    CHECKS += 1
    if got != expected: FAILED += 1; print(f"FAIL {name}\n  expected {expected!r}\n  got      {got!r}")


GIVEN = "synthetic-token-of-the-test"
ASKED = {"pull_requests": "write", "checks": "read"}
GOOD = {"token": GIVEN, "permissions": {**ASKED, "metadata": "read"}, "repositories": [{"full_name": "O/R"}]}


class GitHub(http.server.ThreadingHTTPServer):
    daemon_threads = True
    def __init__(self, found=(200, {"id": 9, "app_slug": "the-app"}), made=(201, GOOD)):
        super().__init__(("127.0.0.1", 0), Handler)
        self.said, self.seen, self.bearer = {"GET": found, "POST": made}, [], set()
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.api = f"http://127.0.0.1:{self.server_address[1]}"


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def answer(self):
        body = json.loads(self.rfile.read(int(self.headers.get("Content-Length") or 0)) or "null")
        self.server.seen.append((self.command, self.path, body)); self.server.bearer.add(self.headers["Authorization"])
        status, reply = self.server.said[self.command]; data = json.dumps(reply).encode()
        self.send_response(status); self.send_header("Content-Length", str(len(data))); self.end_headers(); self.wfile.write(data)
    do_GET = do_POST = answer


def go(g, *change, key=KEY):
    """What the program printed, or how it ended. With them, whatever else it wrote: only argparse writes to stderr, how the
    program is used and then what is wrong, and only a run that ends well writes to stdout."""
    argv = ["--app", "12", "--key", key, "--repo", "o/r", "--permission", "pull_requests=write", "--permission", "checks=read"]
    for old, new in change: argv = [new if a == old else a for a in argv]
    out, err = io.StringIO(), io.StringIO()
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try: T.main(argv, api=g.api)
        except SystemExit as e:
            args = type(e.code) is int   # argparse's, which says it on stderr; any other is the program's own
            usage, wrong = err.getvalue().rstrip("\n").rpartition("\n")[::2] if args else (err.getvalue(), e.code)
            clean = re.sub(r"\n +", " ", usage) == USAGE if args else not usage   # argparse breaks a long line, as COLUMNS says
            return wrong if clean and not out.getvalue() else (wrong, usage, out.getvalue())
    return (out.getvalue(), err.getvalue()) if err.getvalue() else out.getvalue()


# Written here, never read from the program: what it adds to its own usage is then seen too.
USAGE = "usage: app_token.py [-h] --app APP --key KEY --repo REPO --permission PERMISSION"


def part(text): return json.loads(base64.urlsafe_b64decode(text + "=" * (-len(text) % 4)))
def good(bearer):
    """Whether the App's public key confirms the signature, and what was signed."""
    said, _, mark = bearer.removeprefix("Bearer ").rpartition(".")
    sig = os.path.join(TMP.name, "sig")
    with open(sig, "wb") as f: f.write(base64.urlsafe_b64decode(mark + "=" * (-len(mark) % 4)))
    r = subprocess.run(["openssl", "dgst", "-sha256", "-verify", PUBLIC, "-signature", sig], input=said.encode(), capture_output=True)
    return r.returncode == 0 and "=" not in bearer, *map(part, said.split("."))


g, before = GitHub(), int(time.time())
SAID = json.dumps({"token": GIVEN, "login": "the-app[bot]"}) + "\n"
check("the token and the login of its comments, and nothing else, on stdout", go(g), SAID)
check("asked for the one repository, with only the permissions asked for", g.seen,
      [("GET", "/repos/o/r/installation", None), ("POST", "/app/installations/9/access_tokens", {"repositories": ["r"], "permissions": ASKED})])
bearer, = g.bearer
ok, head, claims = good(bearer)
check("signed by the App's key", (ok, head, claims["iss"]), (True, {"alg": "RS256", "typ": "JWT"}, "12"))
check("from a minute ago, for nine more", (0 <= claims["iat"] + 60 - before <= 30, claims["exp"] - claims["iat"]), (True, 600))

check("GitHub's refusals are said, with no token",
      [go(GitHub(found=(404, {"message": "Not Found"}))), go(GitHub(found=(200, {}))), go(GitHub(found=(403, {"id": 9}))), go(GitHub(made=(422, {"message": "no such permission"})))],
      ["GET /repos/o/r/installation: GitHub answered 404 (Not Found)", "GET /repos/o/r/installation: GitHub answered 200",
       "GET /repos/o/r/installation: GitHub answered 403",
       "POST /app/installations/9/access_tokens: GitHub answered 422 (no such permission)"])
def made(*change, **kw): return go(GitHub(made=(201, {**GOOD, **kw})), *change)
check("the repository's name as GitHub writes it, or not", go(GitHub(), ("o/r", "O/r")), SAID)
check("an App whose name GitHub does not say is refused", [go(GitHub(found=(200, {"id": 9, **s}))) for s in ({}, {"app_slug": None}, {"app_slug": ""}, {"app_slug": "a b"})],
      ["GitHub does not say the App's name"] * 4)
check("a token with other permissions is refused", [made(permissions=p) for p in ({**GOOD["permissions"], "contents": "write"}, {"checks": "read"}, None, ["checks"])],
      ["GitHub gave other permissions than the ones asked for"] * 4)
METADATA = ("checks=read", "metadata=read")
check("metadata=read, which comes with any other, may be asked for too, and is then to be given",
      [made(METADATA, permissions=p) for p in ({"pull_requests": "write", "metadata": "read"}, {"pull_requests": "write"}, {"pull_requests": "write", "metadata": "write"})],
      [SAID] + ["GitHub gave other permissions than the ones asked for"] * 2)
check("nor is it given for another one of its name", made(("checks=read", "metadata=write"), permissions={"pull_requests": "write", "metadata": "read"}),
      "GitHub gave other permissions than the ones asked for")
check("and what was asked for alone may be given alone", made(permissions=ASKED), SAID)
check("one for other repositories too", [made(repositories=r) for r in ([], None, 1, ["o/r"], [{"full_name": None}], [{"full_name": "o/r"}, {"full_name": "o/x"}], [{"full_name": "x/r"}])],
      ["GitHub gave a token for other repositories than the one asked for"] * 7)
check("a reply with no token, or one that would not go in a header", [made(token=t) for t in (None, "", "a\nb")], ["GitHub's reply has no token"] * 3)

g = GitHub()
def named(name, data=b"not a key", mode=0o600):
    path = os.path.join(TMP.name, name)
    with open(path, "wb") as f: f.write(data)
    os.chmod(path, mode); return path
check("a key that another user may read is refused", [go(g, key=named(f"open{m}", mode=m)) for m in (0o640, 0o604, 0o620)],
      ["the key is a file of this user's that no other one may read"] * 3)
me, os.geteuid = os.geteuid, lambda: os.getuid() + 1
check("or one of another user, who may read it", go(g), "the key is a file of this user's that no other one may read")
os.geteuid = me
check("no key, or a folder in its place", [go(g, key=os.path.join(TMP.name, "none")), go(g, key=TMP.name)],
      ["the key's file cannot be read (FileNotFoundError)", "the key is a file of this user's that no other one may read"])
check("a file that is not a key", go(g, key=named("text")), "openssl could not sign with the key")
check("a key not named from the root", go(g, key="key.pem"), "the key's file is named from the root")
path, os.environ["PATH"] = os.environ["PATH"], TMP.name
check("no openssl", go(g), "openssl did not run (FileNotFoundError)")
os.environ["PATH"] = path
check("the arguments are checked before anything is sent",
      [go(g, c) for c in (("12", "1/2"), ("o/r", "o/.."), ("o/r", "o"), ("checks=read", "checks=admin"), ("checks=read", "checks"), ("checks=read", "Checks=read"), ("checks=read", "pull_requests=read"))],
      ["--app is the App's ID", "--repo is OWNER/NAME", "--repo is OWNER/NAME"] + ["app_token.py: error: argument --permission: NAME=read or NAME=write"] * 3 + ["a permission is asked for once"])
check("none of these sent anything", g.seen, [])

TMP.cleanup()
print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
