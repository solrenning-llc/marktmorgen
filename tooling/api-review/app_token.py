#!/usr/bin/env python3
"""Asks GitHub for a token of the reviewers' GitHub App, for one repository and only the permissions asked for, and
writes {"token": it, "login": the account its comments are of} to stdout, for the program that starts publish.py. The
token ends by itself, an hour after it is made.

    python3 -I app_token.py --app APP_ID --key /FOLDER/KEY.pem --repo OWNER/NAME --permission pull_requests=write

The App's private key is the owner's. This program never reads it: openssl does, from the file --key names, which is this
user's and no other one may read, and signs the one text that proves to GitHub who asks. No message has the key or a token.
"""
import argparse, base64, json, os, re, stat, subprocess, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # python3 -I leaves it out
from publish import API, github, need, refused

LEVELS = ("read", "write")


def signed(app, key, now):
    """The text that proves to GitHub that the App asks (a JWT, RS256): good for nine minutes, of the ten GitHub takes,
    and from one minute ago, since the two clocks may differ."""
    def text(data): return base64.urlsafe_b64encode(data).rstrip(b"=")
    said = b".".join(text(json.dumps(part, separators=(",", ":")).encode())
                     for part in ({"alg": "RS256", "typ": "JWT"}, {"iat": now - 60, "exp": now + 540, "iss": app}))
    try: r = subprocess.run(["openssl", "dgst", "-sha256", "-sign", key], input=said, capture_output=True, timeout=30)
    except (OSError, subprocess.TimeoutExpired) as e: raise SystemExit(f"openssl did not run ({type(e).__name__})") from None
    need(r.returncode == 0 and r.stdout, "openssl could not sign with the key")
    return (said + b"." + text(r.stdout)).decode()


def token(app, key, repo, permissions, api=API, now=None):
    """(a token of the App for repo alone, with permissions alone; the login of what is written with it)."""
    need(os.path.isabs(key), "the key's file is named from the root")   # so openssl takes the name for a file
    try: file = os.stat(key)
    except OSError as e: raise SystemExit(f"the key's file cannot be read ({type(e).__name__})") from None
    need(stat.S_ISREG(file.st_mode) and not file.st_mode & 0o077 and file.st_uid == os.geteuid(),
         "the key is a file of this user's that no other one may read")
    call = github(signed(app, key, int(time.time()) if now is None else now), api)
    path = f"/repos/{repo}/installation"
    status, reply = call("GET", path)
    need(status == 200 and type(reply) is dict and type(reply.get("id")) is int, refused("GET", path, status, reply))
    need(type(reply.get("app_slug")) is str and re.fullmatch(r"[a-z0-9-]+", reply["app_slug"]), "GitHub does not say the App's name")
    login = reply["app_slug"] + "[bot]"
    path = f"/app/installations/{reply['id']}/access_tokens"
    status, reply = call("POST", path, {"repositories": [repo.split("/")[1]], "permissions": permissions})
    need(status == 201 and type(reply) is dict, refused("POST", path, status, reply))
    # metadata=read comes with every permission of a repository
    given, repos = reply.get("permissions"), reply.get("repositories")
    need(type(given) is dict and {k: v for k, v in given.items() if (k, v) != ("metadata", "read")} == permissions,
         "GitHub gave other permissions than the ones asked for")
    need(type(repos) is list and [str(r.get("full_name")).lower() if type(r) is dict else None for r in repos] == [repo.lower()],
         "GitHub gave a token for other repositories than the one asked for")
    need(type(reply.get("token")) is str and re.fullmatch(r"[!-~]+", reply["token"]), "GitHub's reply has no token")
    return reply["token"], login


def permission(text):
    name, _, level = text.partition("=")
    if not re.fullmatch(r"[a-z_]+", name) or level not in LEVELS: raise argparse.ArgumentTypeError("NAME=read or NAME=write")
    return name, level


def main(argv, api=API):
    p = argparse.ArgumentParser(prog="app_token.py", allow_abbrev=False, description="A token of the reviewers' GitHub App.")
    p.add_argument("--app", required=True, help="the App's ID, or its client ID")
    p.add_argument("--key", required=True, help="the file with the App's private key, named from the root")
    p.add_argument("--repo", required=True, help="OWNER/NAME")
    p.add_argument("--permission", required=True, action="append", type=permission, help="NAME=read or NAME=write, once for each")
    args = p.parse_args(argv)
    need(re.fullmatch(r"[A-Za-z0-9.]+", args.app), "--app is the App's ID")
    need(re.fullmatch(r"[A-Za-z0-9-]+/[A-Za-z0-9_-][A-Za-z0-9._-]*", args.repo), "--repo is OWNER/NAME")
    need(len(dict(args.permission)) == len(args.permission), "a permission is asked for once")
    print(json.dumps(dict(zip(("token", "login"), token(args.app, args.key, args.repo, dict(args.permission), api)))))


if __name__ == "__main__":
    main(sys.argv[1:])
