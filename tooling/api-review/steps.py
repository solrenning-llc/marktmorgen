#!/usr/bin/env python3
"""What the outside review by API owes a PR next (AGENTS.md, rules RA and DC): next_step decides it from what was
already done, and does nothing itself: no request, no file, no clock. The same facts always give the same step.

It decides only the plain course of a PR, and gives every other case to a person, saying why. One reviewer at a time (DC (m)):
- the first one's complete review, and after each answer of the author, its conference (DC (e));
- once it left nothing open at the head, the second one's complete review there, and after each answer to that, the first
  one's conference, and the second one's where the first one's is READY, from the last head the second one reviewed;
- an answer that changed no file gets only the conference of who left something open at that head;
- at most two answers before the second one's complete review, and two after it (DC (i) and (m));
- a run that does not count asked for again, once at that head (RA (c)); and one the provider refused asked for once
  there without tests where the other reviewer made or owes the same one with tests, which is what lets it count. Where
  the other one does not, the PR ends there (DC (m), item 4). In a PR that changes a script of Redis that a
  scripts/test_*_redis.py reads, a run without tests does not count, so one refused is not asked for again; and there
  what was tried at the heads since left counts too, so a run is asked for again once in all, and one refused at any of
  them is for a person (RA (f)).
A PR whose first complete review was refused so follows DC without (m): the two reviewers at once, in both rounds. So does
one opened in the place of a PR that ended for a refused run, which the facts have to say (at_once).
A person reads a finding of a complete review of the first one that does not count before the second one is asked at that
head. Where the last of them end in READY, a person still decides when a run that does not count, of any round, left a finding,
whose situation has to be read, or when a review that counts, of any round, ran no test. At each head reviewed one of them
has to run them, save where every test there is to run is a browser one that a CI job proves (RA (e)), which these facts do
not say. In a PR that changes such a script of Redis both have to, in every round, each of the tests that read it: a
run said to count that did not is for a person at once, whatever its verdict and whatever came after it.
"done" says that no other run is owed, never that the PR is ready. Whoever queues it reads the reviews first (DC (j)), for
what these facts do not say: that each finding has its situation, written by its reviewer; which tests each one ran, and
the proof of RED (RA (e)); the CI job that ran a browser test that the diff touches (RA (e)); and what RA (f), DC and FQ
(1) ask of some PRs (a workflow, what decides which tests the CI runs, the cost PRs' four jobs).
"""
import re

REVIEWERS = ("openai/gpt-6.1-terra", "google/gemini-4-neon")   # the two RA (e) and (f) count, with tests, in the order of DC (m)
ROUNDS = 2                                                      # DC (i), before the second reviewer's complete review and after it
NAMES = ("complete review", "first conference", "second conference", "third conference", "fourth conference")   # what a run of each round is
RUN_KEYS = {"who", "round", "head", "reviewed", "tests", "ran", "redis", "counts", "verdict", "refused", "found"}
READ = "a script of Redis that a scripts/test_*_redis.py reads"   # what a PR changes for redis to be True (RA (f))
COMMIT = re.compile(r"[0-9a-f]{40}")


def a_commit(x): return type(x) is str and COMMIT.fullmatch(x) is not None


def well_made(r):
    """Whether r is a run as next_step takes it, with nothing in it that contradicts the rest."""
    return (type(r) is dict and set(r) == RUN_KEYS and type(r["who"]) is str and a_commit(r["head"])
            and (r["reviewed"] is None or a_commit(r["reviewed"])) and r["verdict"] in ("READY", "CHANGES", "CONFERIR", None)
            and type(r["round"]) is int and 0 <= r["round"] <= 2 * ROUNDS and (r["round"] == 0) == (r["reviewed"] is None)
            and all(type(r[k]) is bool for k in ("tests", "ran", "redis", "refused", "found")) and (r["tests"] or not r["ran"])
            and (r["counts"] is None or type(r["counts"]) is bool)
            and (not r["counts"] or not r["refused"] and r["verdict"] in ("READY", "CHANGES"))
            and (r["found"] or not r["counts"] or r["verdict"] == "READY"))


def answer_made(a):
    """Whether a is an answer as next_step takes it: two commits, and whether any file is different between them, which two
    different commits may not have either (an empty commit, a change taken back)."""
    return (type(a) is dict and set(a) == {"reviewed", "head", "changed"} and type(a["changed"]) is bool
            and a_commit(a["reviewed"]) and a_commit(a["head"]) and not (a["changed"] and a["reviewed"] == a["head"]))


def leaves(r):
    """Whether a run that counts leaves something open for the author: CHANGES, or, in a complete review, a defect that
    already was in the base, which has no situation yet. In a conference, DC (f) and (g) have each one's
    situation written, and READY is given with none open; that it was written is read before the queue (DC (j))."""
    return r["verdict"] != "READY" or r["round"] == 0 and r["found"]


def next_step(pr, runs, answers):
    """(what, detail) for one PR. pr: its number, whether it is open and a draft, its base branch, its head, its CI at
    that head ("green" or "waiting"), and whether its whole diff, from the base, changes a script of Redis that a
    scripts/test_*_redis.py reads, itself or by a file it runs, such as a journey of tests/security/ (redis: True, when
    in doubt too, as RA (f) counts it; False when none of them reads it, and then a refused run is made again without
    tests where the other reviewer made or owes the same one with them), and whether it takes the place of a PR that ended
    for a refused run (at_once: DC (m), item 4). runs: every run made for it, in order, each with
    its reviewer (who), its round (0 for a complete review, n for the conference of the author's answer n, counted in the
    whole PR), its head, the head reviewed (None in a complete review), whether it
    could run tests, whether it ran any, whether it ran every scripts/test_*_redis.py that RA (f) asks of a PR with redis
    True, each as it asks (redis: False when one is missing, or that is not known; in another PR either will do, and
    neither is looked at), whether it counts (RA (c), and (f); None when a person has to say), its verdict, whether the
    provider refused it, and whether its text has a finding, one that already was in the base included.
    answers: each answer of the author (DC (h)), in order: the head it answers (reviewed), the head it leaves (head), and
    whether any file is different between the two (changed).

    what is "run", with the runs to make now, each {who, round, head, reviewed, tests, more}, where more asks for higher
    limits than the run before; "wait", with what it waits for; "done", with the head, when no other run is owed;
    "ended", when the second round of a stage did not end in READY, or, in a PR that changes no such script of Redis, a run
    was refused that cannot count without tests, so the PR gets no other correction and its author does what DC (i) says; or
    "person", with why a person decides."""
    for r in runs:
        if not well_made(r): raise ValueError(f"a run of another shape: {r}")
    for a in answers:
        if not answer_made(a): raise ValueError(f"an answer of another shape: {a}")
    if not pr["open"] or pr["draft"] or pr["base"] != "main":
        return "wait", "an open PR to main that is not a draft"
    if type(pr.get("redis")) is not bool: raise ValueError(f"whether the PR changes {READ} is not said")
    if type(pr.get("at_once")) is not bool: raise ValueError("whether the PR takes the place of one that ended for a refused run is not said")
    strange = sorted({r["who"] for r in runs} - set(REVIEWERS))
    if strange: return "person", f"a run of a reviewer that is not one of the two: {', '.join(strange)}"
    named = lambda rs: "; ".join(f"{NAMES[r['round']]} of {r['who']} at {r['head']}" for r in rs)
    unread = [r for r in runs if r["counts"] is None]
    if unread: return "person", f"whether it counts is read in its text: {named(unread)}"

    # The heads of the PR: the first one that a run that counts is of (before that, the PR's own), then the one that each
    # answer leaves.
    heads = [next((r["head"] for r in runs if r["counts"]), pr["head"])]
    for n, a in enumerate(answers, 1):
        if a["reviewed"] != heads[-1]: return "person", f"answer {n} is to the head {a['reviewed']}, and the reviews are of {heads[-1]}"
        if not a["changed"] and a["head"] != a["reviewed"]:
            return "person", f"answer {n} changed no file and leaves another commit, {a['head']}, which no review is of"
        heads.append(a["head"])

    first, second = REVIEWERS
    kept = {(r["who"], r["round"], r["head"], r["reviewed"]): r for r in runs if r["counts"]}
    refused = lambda *key: any(r["refused"] for r in runs if (r["who"], r["round"], r["head"], r["reviewed"]) == key)
    at_once = pr["at_once"] or not pr["redis"] and any(r["refused"] and (r["who"], r["round"]) == (first, 0) for r in runs)

    # What each reviewer's run at each head is: (who, round, head, reviewed). The second one's is a complete review until it
    # has one, and then a conference from the last head it reviewed. An answer that changes no file is for the conference of
    # who left something open at that head, and what the other one did there goes on standing (DC (e)). whole is after which
    # answer the second one's complete review is: at a head with more than one, the last whose conference of the first
    # reviewer was made before it.
    made_at = {(r["who"], r["round"], r["head"], r["reviewed"]): i for i, r in enumerate(runs) if r["counts"]}
    slots, seen, whole = [], None, None
    for n, h in enumerate(heads):
        mine = (first, n, h, heads[n - 1] if n else None)
        its = (second, 0, h, None) if seen is None else (second, n, h, seen)
        if n and h == heads[n - 1]:
            was, it_was = slots[-1]
            if was in kept and not leaves(kept[was]): mine = was
            if it_was in kept and not leaves(kept[it_was]): its = it_was
        slots.append((mine, its))
        if its not in kept: continue
        if seen is None and made_at.get((first, n + 1, h, h), len(runs)) < made_at[its]: continue
        if seen is None: whole = n
        seen = h
    before = whole if whole is not None else len(answers)
    if before > ROUNDS or whole is not None and len(answers) - whole > ROUNDS:
        return "person", (f"{len(answers)} answers of the author, {before} of them before the complete review of {second},"
                          f" and DC (m) has at most {ROUNDS} before it and {ROUNDS} after")

    # A run that counts is one of those, and is never made again. Only a complete review that does not count may be of a
    # head since left: it is asked for at the new one (RA (c)).
    places = {x for pair in slots for x in pair}
    astray = [r for r in runs if (r["counts"] or r["round"]) and (r["who"], r["round"], r["head"], r["reviewed"]) not in places]
    if astray: return "person", f"not of the PR's reviews and answers: {named(astray)}"
    same = lambda i: [r for r in runs[:i] if (r["who"], r["round"]) == (runs[i]["who"], runs[i]["round"])]
    twice = [r for i, r in enumerate(runs) if any(e["counts"] for e in same(i))]
    if twice: return "person", f"made again though it counted: {named(twice)}"
    blind = [r for r in runs if pr["redis"] and r["counts"] and not (r["ran"] and r["redis"])]
    if blind:
        return "person", (f"in a PR that changes {READ}, one that did not run each of those tests, or of which it is not known,"
                          f" does not count (RA (f)): {named(blind)}")
    bare = [r for i, r in enumerate(runs) if r["counts"] and not r["tests"]
            and not any(e["refused"] and e["tests"] and (e["head"], e["reviewed"]) == (r["head"], r["reviewed"]) for e in same(i))]
    if bare: return "person", f"without tests, and none with them was refused (RA (f)): {named(bare)}"
    loose = [r for r in runs if not r["counts"] and r["found"]]   # their findings stand, though they do not count (RA (c))

    for n, (mine, its) in enumerate(slots):
        last, head = n == len(slots) - 1, heads[n]
        twins = mine[1:] == its[1:]   # the same run of the two reviewers: one with tests lets the other count without them
        done = kept.get(mine), kept.get(its)
        tried_here = any(r["ran"] for r in kept.values() if r["head"] == heads[n])   # whether any review that counts ran a test at it
        def other(x):   # whether the other reviewer has, or owes here, the same run with tests, so x counts without them
            same = kept.get((second if x[0] == first else first, *x[1:]))
            return twins or same is not None and same["ran"]
        turn = at_once or done[0] is not None and not leaves(done[0]) or twins and not pr["redis"] and refused(*mine)
        due = [x for x, r in zip((mine, its), done) if r is None and (x is mine or turn)]
        if due:   # two of them are the same run, so one name says both
            name = NAMES[due[0][1]]; still = f"the {name} of {', '.join(x[0] for x in due)} at {head} still due"
            if not last: return "person", f"the author answered with {still}"
            if head != pr["head"]: return "person", f"the head is {pr['head']}, with {still}"
            if pr["ci"] != "green": return "wait", "the CI, green at the head"
            # Of a complete review of the first one that does not count, a finding that no conference of its has decided
            # since is still for it to decide, before the second one is called (DC (m), item 1).
            if n == 0 and mine not in due and not at_once and any(r["who"] == first for r in loose):
                return "person", (f"before the {name} of {second}, a finding of a run that does not count needs its situation"
                                  f" read: {named([r for r in loose if r['who'] == first])}")
            # Only what was tried at this head: a refusal, or two runs lost, at one since left says nothing of the run owed here.
            # But in a PR that changes a script that these tests read, what was tried at the heads since left counts too (RA (f)).
            tried = [[r for r in runs if (r["who"], r["round"]) == x[:2] and (pr["redis"] or (r["head"], r["reviewed"]) == x[2:])]
                     for x in due]
            plans = [again(rs, pr["redis"]) for rs in tried]
            stuck = [f"{x[0]}: {why}" for x, (tests, why) in zip(due, plans) if tests is None]
            if stuck:
                where = " and ".join(dict.fromkeys(r["head"] for rs in tried for r in rs))
                return "person", f"the {name} at {where} does not count, and is not asked for again: " + "; ".join(stuck)
            alone = [x[0] for x, (tests, _) in zip(due, plans) if not tests and not other(x)]
            if alone:   # refused at this head: again() asks for no tests for nothing else
                return "ended", (f"the provider refused the {name} of {alone[0]} at {head}, which does not count without tests:"
                                 " the other reviewer has not the same one with them (DC (m), item 4)")
            if not any(tests for tests, _ in plans) and not tried_here:
                return "person", f"no review at {head} can run the tests, and whether one has to is read (RA (e) and (f))"
            return "run", [{"who": x[0], "round": x[1], "head": head, "reviewed": x[3], "tests": tests,
                            "more": any(not r["refused"] for r in runs if (r["who"], r["round"]) == x[:2])} for x, (tests, _) in zip(due, plans)]
        made = [r for r in done if r]
        lone = [r for x, r in zip((mine, its), done) if r and not r["tests"] and not other(x)]
        if lone: return "person", f"without tests, and the other reviewer has not the same one with them (RA (f)): {named(lone)}"
        if len(made) == 2 and not tried_here:
            return "person", f"no review at {head} ran a test, and whether one had to is read (RA (e) and (f))"
        if not last: continue
        if any(leaves(r) for r in made):
            if n - (0 if whole is None else whole) == ROUNDS: return "ended", f"the second round ended with CHANGES at {head} (DC (i) and (m))"
            return "wait", f"the author's answer to the reviews at {head}"
        if head != pr["head"]:
            return "person", f"the reviews are READY at {head}, and the head is {pr['head']}: a focal review (DC (e))"
        if loose:
            return "person", f"READY, and a finding of a run that does not count needs its situation read: {named(loose)}"
        idle = [r for r in runs if r["counts"] and not r["ran"]]
        if idle: return "person", f"READY, and whether the tests that were run are enough is read (RA (e) and (f)): {named(idle)} ran none"
        return "done", head


def again(tried, redis):
    """(tests, None) for the next run of a review tried has none of that counts, or (None, why not): the first, with
    tests; after a refusal, without them, and after a refusal of that too, none; and after a run that does not count for
    another reason, once more (RA (c) and (f)). redis: in a PR that changes one that these tests read (READ), a run without
    tests does not count, so a refusal is the last."""
    refused = [r for r in tried if r["refused"]]
    if redis and refused: return None, "the provider refused it, and without tests it does not count here (RA (f))"
    if any(not r["tests"] for r in refused): return None, "the provider refused it without tests too"
    if len(tried) - len(refused) >= 2: return None, "two runs of it do not count"
    return not refused, None
