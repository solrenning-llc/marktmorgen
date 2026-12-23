#!/usr/bin/env python3
"""Tries what a review needs on the reviewers' server, for install.sh, before the first one is paid for:
selftest.py CONFIG.json. It spends nothing at OpenRouter and writes nothing on GitHub: the prices of each reviewer's
model and the key, through the key's proxy; the App's token; and one test of each kind, run isolated as each reviewer's
user."""
import os, socket, sys, tempfile, urllib.error, urllib.request

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))   # python3 -I leaves it out
import review
from app_token import token
from publish import need
from runs import config, git

TESTS = ("tests/api-review-steps.test.ts",         # one that node runs
         "scripts/test_form_opportunity_redis.py",  # one with the system's Redis
         "tests/countdown-pause.test.ts")          # one with the browser


def key_taken(url=review.API_URL):
    """That the proxy adds a key OpenRouter takes: a call that asks for nothing is refused for that (400), and costs
    nothing; with no good key it is refused for the key (401)."""
    request = urllib.request.Request(url, data=b"{}", headers={"Content-Type": "application/json", "Authorization": "Bearer placeholder"})
    try:
        with urllib.request.urlopen(request, timeout=60) as reply: status = reply.status
    except urllib.error.HTTPError as e:
        with e: status = e.code
    need(status == 400, f"OpenRouter answered {status}, not 400, to an empty call through the key's proxy")


def host_line():
    """Whether a program can open the line to the machine's host (AF_VSOCK), which a test's own network does not close."""
    try: socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM).close(); return True
    except OSError: return False


def tests_run(c, repo_head):
    """Runs each test as each reviewer's runs it, from the repository, and says how it went."""
    for model, limits in c["reviewers"].items():
        t = limits["tests"]
        with tempfile.TemporaryDirectory(dir=c["work"]) as work:
            os.chmod(work, 0o711)   # the tests' user passes through to its run's folder
            runs = review.TestRuns(c["git"], {"head": repo_head, "base": repo_head}, work, t["packages"], t["uid"], t["gid"],
                                   len(TESTS), review.isolated_runner, review.redis_server(), t["browsers"])
            need(runs.redis, "there is no Redis of the CI's version")
            for path in TESTS:
                said = runs.run_test("head", path)
                steps = runs.records[-1]["steps"]
                need(all(s["code"] == 0 and not s["limit"] for s in steps), f"{path}, for {model}, failed:\n{said[-3000:]}")
                print(f"{model}: {path} passes, {runs.records[-1]['seconds']} s", flush=True)


def main(argv):
    need(len(argv) == 1, "selftest.py CONFIG.json")
    need(not host_line(), "a test could open the line to this machine's host (AF_VSOCK): restart the machine and run install.sh again")
    c = config(argv[0])
    for model, limits in c["reviewers"].items():
        review.prices_of(review.fetch_listing(model, ending_failures=[]), limits["provider"]["order"])
        print(f"{model}: its providers and their prices are as a review needs them", flush=True)
    key_taken()
    print("OpenRouter takes the key that the proxy adds", flush=True)
    print("asking for the App's token: if this stops, the App ID or the private key is not the App's, or the App is not installed"
          " on this repository", flush=True)
    _, login = token(c["app"], c["key"], c["repo"], {"pull_requests": "write", "checks": "read"})
    print(f"the App gives its token for this repository, and will write as {login}", flush=True)
    tests_run(c, git(c, "rev-parse", "refs/heads/main")[0])


if __name__ == "__main__":
    main(sys.argv[1:])
