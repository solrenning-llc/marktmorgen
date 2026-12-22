#!/usr/bin/env python3
"""What the outside review by API owes a PR next (AGENTS.md, rules RA and DC): next_step decides it from what was
already done, and does nothing itself: no request, no file, no clock. The same facts always give the same step.

It decides only the plain course of a PR, and gives every other case to a person, saying why:
- the complete review of each reviewer, at one head (RA (c), DC (e));
- after each answer of the author, the conference of each reviewer (DC (e)), in at most two rounds (DC (i));
- a run that does not count asked for again, once, and a run the provider refused asked for once without tests (RA (c)
  and (f)).
"ready" says that the reviews are done, not that the PR may be queued: DC (j), FQ (1) and what RA (f) and DC ask of some
PRs (a workflow, what decides which tests the CI runs, the cost PRs' four jobs) are for whoever queues it.
"""

REVIEWERS = ("openai/gpt-6.1-terra", "google/gemini-4-neon")   # the two RA (e) and (f) count, with tests
ROUNDS = 2                                                      # DC (i)
NAMES = ("complete review", "first conference", "second conference")   # what a run of each round is
RUN_KEYS = {"who", "round", "head", "reviewed", "tests", "counts", "verdict", "refused", "found"}


def next_step(pr, runs, answers):
    """(what, detail) for one PR. pr: its number, whether it is open and a draft, its base branch, its head, and its CI at
    that head ("green", "red" or "waiting"). runs: every run made for it, in order, each with its reviewer (who), its round
    (0 for a complete review, 1 or 2 for the conference of the author's first or second answer), its head, the head
    reviewed (None in a complete review), whether it could run tests, whether it counts (RA (c); None when a person has to
    say), its verdict, whether the provider refused it, and whether its text has a finding.
    answers: each answer of the author (DC (h)), in order: the head it answers (reviewed) and the head it leaves (head).

    what is "run", with the runs to make now, each {who, round, head, reviewed, tests, more}, where more asks for higher
    limits than the run before; "wait", with what it waits for; "ready", with the head; "ended", when the second round
    did not end in READY, so the PR gets no other correction and its author does what DC (i) says; or "person", with why a
    person decides."""
    for r in runs:
        if set(r) != RUN_KEYS or r["round"] not in range(ROUNDS + 1) or (r["round"] == 0) != (r["reviewed"] is None):
            raise ValueError(f"a run of another shape: {r}")
    if not pr["open"] or pr["draft"] or pr["base"] != "main":
        return "wait", "an open PR to main that is not a draft"
    strange = sorted({r["who"] for r in runs} - set(REVIEWERS))
    if strange: return "person", f"a run of a reviewer that is not one of the two: {', '.join(strange)}"
    unread = [f"{NAMES[r['round']]} of {r['who']} at {r['head']}" for r in runs if r["counts"] is None]
    if unread: return "person", f"whether it counts is read in its text: {'; '.join(unread)}"
    if len(answers) > ROUNDS: return "person", f"{len(answers)} answers of the author, and DC (i) has at most {ROUNDS}"

    # The stages of the PR: the complete reviews, at the head of the first one that counts (before that, at the PR's own),
    # then the conferences of each answer, from the head it answers to the head it leaves.
    first = next((r["head"] for r in runs if r["round"] == 0 and r["counts"]), pr["head"])
    stages, at = [(first, None)], first
    for n, a in enumerate(answers, 1):
        if a["reviewed"] != at: return "person", f"answer {n} is to the head {a['reviewed']}, and the reviews are of {at}"
        stages.append((a["head"], at)); at = a["head"]

    for n, (head, reviewed) in enumerate(stages):
        last, name = n == len(stages) - 1, NAMES[n]
        here = {w: [r for r in runs if (r["who"], r["round"], r["head"], r["reviewed"]) == (w, n, head, reviewed)]
                for w in REVIEWERS}
        done = {w: next((r for r in here[w] if r["counts"]), None) for w in REVIEWERS}
        due = [w for w in REVIEWERS if done[w] is None]
        if due:
            if not last: return "person", f"the author answered with the {name} of {', '.join(due)} at {head} still due"
            if head != pr["head"]:
                return "person", f"the head is {pr['head']}, with the {name} of {', '.join(due)} at {head} still due"
            if pr["ci"] != "green": return "wait", "the CI, green at the head"
            plans = [again(here[w]) for w in due]
            stuck = [f"{w}: {why}" for w, (tests, why) in zip(due, plans) if tests is None]
            if stuck: return "person", f"the {name} at {head} does not count, and is not asked for again: " + "; ".join(stuck)
            return "run", [{"who": w, "round": n, "head": head, "reviewed": reviewed, "tests": tests,
                            "more": any(not r["refused"] for r in here[w])} for w, (tests, _) in zip(due, plans)]
        if not any(r["tests"] for r in done.values()):   # RA (f): one without tests counts beside one with them
            return "person", f"no {name} at {head} ran the tests"
        if not last: continue
        if all(r["verdict"] == "READY" for r in done.values()):
            if head != pr["head"]:
                return "person", f"the reviews are READY at {head}, and the head is {pr['head']}: a focal review (DC (e))"
            open_ = unsettled(runs)
            if open_: return "person", f"READY, with findings of a run that does not count and has no conference after it: {open_}"
            return "ready", head
        if n == ROUNDS: return "ended", f"the second round ended with CHANGES at {head} (DC (i))"
        return "wait", f"the author's answer to each {name} at {head}"


def again(tried):
    """(tests, None) for the next run of a review tried has none of that counts, or (None, why not): the first, with
    tests; after a refusal, without them, and after a refusal of that too, none; and after a run that does not count for
    another reason, once more (RA (c) and (f))."""
    refused = [r for r in tried if r["refused"]]
    if any(not r["tests"] for r in refused): return None, "the provider refused it without tests too"
    if len(tried) - len(refused) >= 2: return None, "two runs of it do not count"
    return not refused, None


def unsettled(runs):
    """How many runs that do not count have a finding that no later conference of the same reviewer, one that counts, gave a
    situation to (DC (b), RA (c): their findings still stand)."""
    return sum(not r["counts"] and r["found"] and not any(l["who"] == r["who"] and l["round"] > 0 and l["counts"]
                                                         for l in runs[i + 1:]) for i, r in enumerate(runs))
