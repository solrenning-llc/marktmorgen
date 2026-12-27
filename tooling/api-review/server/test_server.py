#!/usr/bin/env python3
"""The tests of what installs the reviewers' server that need no server: its configuration, the check of its key, and
that its files name each other as they are. Nothing is sent anywhere else and nothing is installed. The installation as a
whole is tried by selftest.py, on the machine itself."""
import http.server, json, os, re, subprocess, sys, tempfile, threading, types

sys.dont_write_bytecode = True   # nothing is left beside the program
HERE = os.path.dirname(os.path.abspath(__file__)); UP = os.path.dirname(HERE)
sys.path[:0] = [HERE, UP]
import configure, runs, selftest, serve
import review

CHECKS, FAILED = 0, 0
def check(name, got, expected):
    global CHECKS, FAILED
    CHECKS += 1
    if got != expected: FAILED += 1; print(f"FAIL {name}\n  expected {expected!r}\n  got      {got!r}")
def ended(f, *a):
    """What f gave, or how it ended."""
    try: return f(*a)
    except SystemExit as e: return str(e.code)
def read(name):
    with open(os.path.join(HERE, name), encoding="utf-8") as f: return f.read()

TMP = tempfile.TemporaryDirectory(); ROOT = TMP.name
for name in ("state", "work", "mirror.git", "packages/node_modules", "packages/browsers"): os.makedirs(os.path.join(ROOT, name))
KEY = os.path.join(ROOT, "app.pem"); open(KEY, "w").close()
IDS = {"review-terra": 901, "review-neon": 902}
user = lambda name: types.SimpleNamespace(pw_uid=IDS[name], pw_gid=IDS[name] + 10)

c = configure.configuration(ROOT, "12", KEY, "o/r", 8, "author", user)
path = os.path.join(ROOT, "config.json")
with open(path, "w") as f: json.dump(c, f)
check("serve.py takes the configuration as it is", ended(serve.config, path), c)
check("each reviewer's tests run as a user of their own", {m: (r["tests"]["uid"], r["tests"]["gid"]) for m, r in c["reviewers"].items()},
      {"openai/gpt-6.1-terra": (901, 911), "google/gemini-4-neon": (902, 912)})
check("one provider for each, which answers nobody who keeps what is sent, and no other in its place",
      [r["provider"] for r in c["reviewers"].values()],
      [{"order": [p], "allow_fallbacks": False, "data_collection": "deny"} for p in ("openai/flex", "google-ai-studio/flex")])
check("what both reviews of a PR usually cost fits in the day's limit, asked for again with twice their own too", runs.MORE * sum(r["usual"] for r in c["reviewers"].values()) <= c["daily"], True)
check("a run has room for its cost and the most that two more calls could cost, as measured", [r["budget"] >= 2 * most for r, most in zip(c["reviewers"].values(), (2.97, 3.99))], [True, True])

def kept():
    with open(path) as f: return json.load(f)
asked = []
def ask(path):
    asked.append(path)
    return [{"number": 41}] if "?" in path else {"user": {"login": "the-author"}}
configure.ask, real = ask, configure.configuration
configure.configuration = lambda *a: real(*a, user)
os.remove(path); configure.main(ROOT, "12", KEY, "o/r", "5"); first = kept()
check("the first PR reviewed is the one after the newest, of who wrote the PR named", (first["first"], first["author"], asked),
      (42, "the-author", ["/repos/o/r/pulls?state=all&sort=created&direction=desc&per_page=1", "/repos/o/r/pulls/5"]))
asked.clear(); configure.main(ROOT, "13", KEY, "o/r", "5"); again = kept()
check("installed again, it goes on from the same PR", (again["first"], again["app"], asked), (42, "13", ["/repos/o/r/pulls/5"]))

class OpenRouter(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def do_POST(self):
        seen.append((self.path, self.rfile.read(int(self.headers["Content-Length"]))))
        self.send_response(self.server.status); self.send_header("Content-Length", "0"); self.end_headers()
def taken(status):
    s = http.server.HTTPServer(("127.0.0.1", 0), OpenRouter); s.status = status
    threading.Thread(target=s.serve_forever, daemon=True).start()
    try: return ended(selftest.key_taken, f"http://127.0.0.1:{s.server_address[1]}/x")
    finally: s.shutdown(); s.server_close()
seen = []
check("a key is good when a call that asks for nothing is refused for that alone", [taken(s) for s in (400, 401, 200, 503)],
      [None] + [f"OpenRouter answered {s}, not 400, to an empty call through the key's proxy" for s in (401, 200, 503)])
check("and that call asks for nothing", seen, [("/x", b"{}")] * 4)

install, update, conf, service = read("install.sh"), read("update.sh"), read("openrouter.conf"), read("review.service")
check("bash reads both programs", [subprocess.run(["bash", "-n", os.path.join(HERE, n)], capture_output=True).returncode for n in ("install.sh", "update.sh")], [0, 0])
named = set(re.findall(r"tooling/api-review/((?:server/)?[a-z_]+\.[a-z]+)", install + update + service))
check("each file they name is here", sorted(n for n in named if not os.path.exists(os.path.join(UP, n))), [])
check("the proxy lets through what review.py asks, and only that",
      re.findall(r"^    location (.*) \{", conf, re.M),
      ["= " + review.API_URL.removeprefix("https://openrouter.ai"), "~ ^/api/v1/models/[a-z0-9.-]+/[a-z0-9.:-]+/endpoints$", "/"])
check("the key is typed unseen, is written where only root reads it, and is never in what a program is started with",
      ("hidden \"OpenRouter's key" in install, 'read -rsp' in install, bool(re.search(r"^chmod 600 \$KEY_CONF \$APP_KEY", install, re.M)),
       re.findall(r"^(?!\s*(?:if|\[\[|hidden|chmod|\(umask)).*\$\{?key\b.*", install, re.M)),
      (True, True, True, ["  code=$(printf 'header = \"Authorization: Bearer %s\"\\n' \"$key\" | curl -sS -K - -o /dev/null -w '%{http_code}' https://openrouter.ai/api/v1/key)"]))
def lines_open(error):
    """selftest.host_line() on a machine that opens AF_VSOCK, or that answers with error."""
    class Line:
        def close(self): asked.append("closed")
    def opens(family, kind):
        asked.append((family, kind))
        if error: raise error
        return Line()
    asked, real = [], selftest.socket
    selftest.socket = types.SimpleNamespace(socket=opens, AF_VSOCK=40, SOCK_STREAM=1)
    try: return selftest.host_line(), asked
    finally: selftest.socket = real
check("no test can open the line to the machine's host: the system is told not to load it, and the last test looks first",
      (install.index("install vsock /bin/false\\n' > /etc/modprobe.d/") < install.index("selftest.py"), lines_open(None), lines_open(OSError(97, "no"))),
      (True, (True, [(40, 1), "closed"]), (False, [(40, 1)])))
trusted = re.search(r"SSL_CERT_FILE=(\S+)", service)[1]
check("the runs trust the proxy's certificate, which update.sh writes", (trusted, "mv ca.pem.new ca.pem" in update), ("/srv/review/ca.pem", True))

TMP.cleanup()
print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
