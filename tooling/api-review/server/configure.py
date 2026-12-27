#!/usr/bin/env python3
"""Writes the configuration of serve.py, for install.sh: configure.py FOLDER APP_ID APP_KEY OWNER/NAME PR

The server reviews the PRs of whoever wrote PR, on this project's branches, from the first one opened after it was
installed; installed again, it goes on from the same one. Nothing here is secret: the keys are named by their files."""
import json, os, pwd, sys, urllib.request

BRANCHES = ["claude/"]
DAILY = 20.0            # dollars a day, all the runs: the next pair starts only when what it usually costs still fits. The
                        # limit of the key itself, at OpenRouter, is what a day never passes
OF = {                  # each reviewer: its provider, the most dollars of a run, what a dear run costs, and its tests' user
    # The most is a bound, not a cost: review.py ends a run when its cost and the most that two more calls could cost do not
    # fit in it (the next call, and the one that would tell the model to finish). Of the 733 runs of 15 to 23 December 2026,
    # the one that needed most room for its cost and one call needed 2.97 dollars with the first and 3.99 with the second,
    # so twice that and some room. With 4 dollars a run that had cost 15 cents was cut on 27 December 2026
    # the flex endpoint alone: it costs half, served 98% of the calls measured on 22 December 2026, and review.py waits
    # and asks again when it is busy; the provider's other endpoint has the same name, so review.py takes only one
    "openai/gpt-6.1-terra": (["openai/flex"], 10.0, 1.5, "review-terra"),
    "google/gemini-4-neon": (["google-ai-studio/flex"], 10.0, 2.5, "review-neon"),
}


def ask(path, api="https://api.github.com"):
    request = urllib.request.Request(api + path, headers={"Accept": "application/vnd.github+json", "User-Agent": "review-server"})
    with urllib.request.urlopen(request, timeout=60) as reply: return json.load(reply)


def configuration(root, app, key, repo, first, author, user=pwd.getpwnam):
    def reviewer(order, budget, usual, name):
        return {"provider": {"order": order, "allow_fallbacks": False, "data_collection": "deny"}, "effort": "high",
                "max_tokens": 64000, "budget": budget, "usual": usual, "max_turns": 45,
                "tests": {"most": 40, "uid": user(name).pw_uid, "gid": user(name).pw_gid,
                          "packages": os.path.join(root, "packages", "node_modules"), "browsers": os.path.join(root, "packages", "browsers")}}
    return {"repo": repo, "author": author, "branches": BRANCHES, "first": first, "state": os.path.join(root, "state"),
            "work": os.path.join(root, "work"), "git": os.path.join(root, "mirror.git"), "app": app, "key": key,
            "by": "o servidor dos revisores", "daily": DAILY, "reviewers": {m: reviewer(*r) for m, r in OF.items()}}


def main(root, app, key, repo, of):
    path = os.path.join(root, "config.json")
    try:
        with open(path, encoding="utf-8") as f: first = json.load(f)["first"]
    except FileNotFoundError:
        first = ask(f"/repos/{repo}/pulls?state=all&sort=created&direction=desc&per_page=1")[0]["number"] + 1
    author = ask(f"/repos/{repo}/pulls/{of}")["user"]["login"]
    with open(path + ".new", "w", encoding="utf-8") as f: json.dump(configuration(root, app, key, repo, first, author), f, indent=2)
    os.replace(path + ".new", path)
    print(f"the PRs of {author}, from #{first}, at most {DAILY:.0f} dollars a day")


if __name__ == "__main__":
    main(*sys.argv[1:])
