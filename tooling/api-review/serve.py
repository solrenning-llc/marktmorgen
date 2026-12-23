#!/usr/bin/env python3
"""One pass of the reviewers' server: publishes the runs already made, finds the oldest PR that is owed a review by API
(next_step, steps.py), makes its runs with review.py and publishes them (publish.py). A timer starts it again.

    python3 -I serve.py CONFIG.json

What it knows of a PR is only what GitHub says of it and what is kept in the state's folder: what runs.py keeps of each
run n; n.run.begun, which publish.py makes before its first post; and n.done, once it is published. A pass that stops
anywhere is gone on with by the next one, and never makes a run twice.

It stops asking for runs, on every PR, while there is a run that says the machine or the key needs a person: one that
left nothing, or one the API refused for its key or its credit. It also asks for none that could pass the day's limit.
A PR on which a run was left half published (publish.py) gets no other. What waits for a person is said once in a comment
on its PR, and the author answers there, in a comment that is one of these lines alone:

    Run N counts      or      Run N does not count      or      Publish run N again

A run is published again no sooner than half an hour after it was last begun, so nothing of that time is still to come.
"""
import collections, datetime, fcntl, hashlib, os, re, signal, sys, time

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))   # python3 -I leaves it out
from app_token import token
from facts import WRITERS, answers, run_facts
from publish import API, github, need, publish, read_run, refused, turn
import publish as posting
from runs import base_of, changed, config, halting, keep, kept, make, named, plan, read, redis_tests, spent, write
from steps import next_step

CHECKS = 9                  # the "All checks (...)" of the CI (CV (a))
AGAIN_SECONDS = 1800        # what is waited, from when it was begun, before a run is published again (settled)
SAID = re.compile(r"Run ([1-9][0-9]*) (counts|does not count)")
AGAIN = re.compile(r"Publish run ([1-9][0-9]*) again")


# What GitHub says.

def get(call, path):
    status, reply = call("GET", path)
    need(status == 200, refused("GET", path, status, reply))
    return reply


def pages(call, path, name=None):
    """Every item of a list, page by page."""
    found = []
    for page in range(1, 101):
        reply = get(call, f"{path}{'&' if '?' in path else '?'}per_page=100&page={page}")
        items = reply if name is None else reply[name]
        found += items
        if len(items) < 100: return found
    raise SystemExit(f"GET {path}: more than 100 pages")


def ours(pr, c):
    """Whether the PR is one this server reviews: of the repository itself, never of a fork, by the author, on one of its
    branches, and not older than the first."""
    head = pr["head"]
    return ((head["repo"] or {}).get("full_name", "").lower() == c["repo"].lower() and pr["user"]["login"] == c["author"]
            and head["ref"].startswith(tuple(c["branches"])) and pr["number"] >= c["first"])


def ci(call, repo, head):
    """The CI at a head: green when its nine checks passed, and nothing else (CV (a))."""
    ends = [r["conclusion"] for r in pages(call, f"/repos/{repo}/commits/{head}/check-runs", "check_runs")
            if r["name"].startswith("All checks (")]
    return "green" if ends == ["success"] * CHECKS else "waiting"


def said(comments, author):
    """({run: whether it counts}, as the author last said it on the PR; {run: how many times the author asked for it to be
    published again})."""
    counts, again = {}, collections.Counter()
    for c in comments:
        text = (c["body"] or "").strip()
        if (c["user"] or {}).get("login") != author or c["author_association"] not in WRITERS: continue
        if m := SAID.fullmatch(text): counts[int(m[1])] = m[2] == "counts"
        if m := AGAIN.fullmatch(text): again[int(m[1])] += 1
    return counts, again


# What one PR is owed.

def facts(runs, word, owed):
    """The runs as next_step takes them, on a PR that owes these tests of Redis. A person's word on a run is about whether it counts; one that left nothing has
    no verdict, so it never counts."""
    found = []
    for r in runs:
        if r["record"] is None:
            f = {"who": r["who"], "round": r["round"], "head": r["head"], "reviewed": r["reviewed"], "tests": r["tests"],
                 "ran": False, "redis": False, "counts": False if r["n"] in word else None, "verdict": None, "refused": False, "found": False}
        else:
            f = run_facts(r["record"], r["round"], r["reviewed"], owed)
            if f["counts"] is not False and r["n"] in word: f["counts"] = word[r["n"]]
        found.append(f)
    return found


def earlier(runs, given, who):
    """What a reviewer wrote before on the PR, in order, as a conference is given it: a run that does not count with why."""
    found = []
    for r, f in zip(runs, given):
        if r["who"] != who or r["record"] is None or not (r["record"]["answer"] or "").strip(): continue
        x = {"kind": "conferencia" if r["round"] else "completa", "head": r["head"], "text": r["record"]["answer"]}
        if not f["counts"]: x["why"] = "; ".join(r["record"]["not_counted"]) or "algo ficou sem conferir"
        found.append(x)
    return found


def post(c, call, pr, at):
    """Publishes a run on the PR, and keeps that it was done: None, or why it is there in part, or may be, or another one is,
    which a person puts right. When GitHub could not be read, or this machine's disk could not be written, that ends the
    pass instead, and the next one tries again."""
    with turn(c["state"]):
        _, _, comments, sha = read_run(at + ".run", named(at))
        try: publish(comments, sha, c["repo"], pr, c["login"], os.path.realpath(at + ".run") + ".begun", c["state"], call)
        except SystemExit as e:
            if re.search(r"^GET | could not be (made|taken away): ", str(e.code)): raise
            return str(e.code)
    write(at + ".done", "")


def tell(c, call, pr, text):
    """Says something once in a comment of the PR. It is kept as said before it is sent, so one whose answer never came is
    not sent again; one GitHub refused is, by the next pass."""
    folder = os.path.join(c["state"], str(pr)); os.makedirs(folder, exist_ok=True)
    at = os.path.join(folder, f"told-{hashlib.sha256(text.encode()).hexdigest()[:16]}")
    if os.path.exists(at): return
    write(at, ""); path = f"/repos/{c['repo']}/issues/{pr}/comments"; time.sleep(posting.PAUSE)
    status, reply = call("POST", path, {"body": text})
    if status != 201: os.unlink(at); raise SystemExit(refused("POST", path, status, reply))


def free(c, pr, at, times):
    """Makes a run that stopped halfway one not begun, when the author asked for it (times) since it last was, and it was begun
    long enough ago: what it sent without an answer could still arrive until then. publish.py still posts nothing of it
    while any comment of it is on the PR."""
    begun = os.path.realpath(at + ".run") + ".begun"
    if not os.path.exists(begun) or times <= freed(at) or time.time() - os.stat(begun).st_mtime < AGAIN_SECONDS: return
    hold, line = posting.held(c["state"], c["repo"], pr), read(begun)
    if os.path.exists(hold) and read(hold) == line: os.unlink(hold)
    os.unlink(begun); write(at + ".freed", str(times))


def freed(at):
    """How many times the author had asked for the run when it was last made one not begun."""
    return int(read(at + ".freed")) if os.path.exists(at + ".freed") else 0


def publish_runs(c, call, runs, again):
    """Publishes every run kept that is not yet, in order (RA (c)). {PR: why a run of it stopped halfway}, and the author is
    told on that PR what to do; again(PR) is how many times each run of it was asked for again."""
    held = {}
    for pr, mine in runs.items():
        for r in mine:
            if r["record"] is None or os.path.exists(r["at"] + ".done"): continue
            if os.path.exists(r["at"] + ".run.begun"): free(c, pr, r["at"], again(pr)[r["n"]])
            why = post(c, call, pr, r["at"])
            if why is None: continue
            held[pr] = f"run {r['n']} was left half published"; asked = freed(r["at"])
            print(f"#{pr}: run {r['n']}: {why}", file=sys.stderr, flush=True)
            tell(c, call, pr, f"Reviews by API: this PR waits, because run {r['n']} ({r['who']}) was left half published on it{f' again (request {asked})' if asked else ''}. Once none"
                              f" of its comments is left here, the author answers with a comment that is only this line: Publish run {r['n']} again")
            break
    return held


def one_pass(c, call, day, make=make):
    """One pass: what it did, or what it waits for, as a line for each PR."""
    done = []
    for pr, mine in kept(c["state"]).items():   # what a pass that stopped left with no name
        for r in mine:
            if r["record"] is None: keep(c, r["at"])
    runs = kept(c["state"])
    words, asked, halted = {}, {}, False
    def comments(pr):
        found = pages(call, f"/repos/{c['repo']}/issues/{pr}/comments"); words[pr], asked[pr] = said(found, c["author"]); return found
    def again(pr): comments(pr); return asked[pr]
    held = publish_runs(c, call, runs, again)
    for pr, mine in runs.items():
        for r in mine:
            why = halting(r)
            if why is None: continue
            if pr not in words: comments(pr)
            if r["n"] in words[pr]: continue
            halted = True
            tell(c, call, pr, f"Reviews by API: every review waits. Run {r['n']} of this PR ({r['who']}) {why}. Once that is"
                              f" put right, the author answers with a comment that is only this line: Run {r['n']} does not count")
            done.append(f"#{pr}: halted: run {r['n']} {why}")
    for pr in sorted(pages(call, f"/repos/{c['repo']}/pulls?state=open&sort=created&direction=asc"), key=lambda p: p["number"]):
        if not ours(pr, c): continue
        number, head, mine = pr["number"], pr["head"]["sha"], runs.get(pr["number"], [])
        if number in held: done.append(f"#{number}: person: {held[number]}"); continue
        found = comments(number)
        given, why = answers(found, c["author"])
        if given is None: what, detail = "person", why
        else:
            owed = redis_tests(c, number, head)
            f = facts(mine, words[number], owed)
            what, detail = next_step({"open": pr["state"] == "open", "draft": pr["draft"], "base": pr["base"]["ref"],
                                      "head": head, "ci": ci(call, c["repo"], head), "redis": bool(owed)}, f,
                                     changed(c, number, given))
        if what == "run" and not halted:
            base, why = base_of(c, number, head)
            if base is None: what, detail = "person", why
            else:
                plans = [plan(c, pr, s, base, day, None if not s["round"] else
                              {"reviewed": s["reviewed"], "reviews": earlier(mine, f, s["who"]), "answer": given[-1]["text"]})
                         for s in detail]
                left = c["daily"] - spent([r for m in runs.values() for r in m], day)
                if sum(p["budget"] for p in plans) > left: what, detail = "wait", f"the day's limit: {left:.2f} dollars left"
                else:
                    make(c, number, plans, len(mine) + 1)
                    publish_runs(c, call, {number: kept(c["state"])[number]}, again)
                    return done + [f"#{number}: made {len(plans)} runs at {head}"]
        if what in ("person", "ended"): tell(c, call, number, f"Reviews by API at {head}: {what}: {detail}")
        done.append(f"#{number}: {what}: {detail}")
    return done


def main(argv, api=API):
    need(len(argv) == 1, "serve.py CONFIG.json")
    signal.signal(signal.SIGTERM, lambda *_: sys.exit("stopped"))   # so make ends its runs, which then write what they did
    c = config(argv[0])
    with open(os.path.join(c["state"], "lock"), "w") as lock:
        try: fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError: raise SystemExit("another pass is going on") from None
        day = datetime.datetime.now(datetime.timezone.utc).date().isoformat()   # the key's day ends at midnight UTC too
        given, c["login"] = token(c["app"], c["key"], c["repo"], {"pull_requests": "write", "checks": "read"}, api)
        call = github(given, api)
        for line in one_pass(c, call, day): print(line, flush=True)


if __name__ == "__main__":
    main(sys.argv[1:])
