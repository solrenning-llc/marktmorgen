#!/usr/bin/env python3
"""The tests of steps.py: a PR's facts and the step they give. Nothing is sent and nothing is written."""
import copy, os, sys

sys.dont_write_bytecode = True   # nothing is left beside the program
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import steps

CHECKS, FAILED = 0, 0
T, G = steps.REVIEWERS
A, B, C, D = (x * 40 for x in "abcd")   # the heads of a PR, in order


def check(name, got, expected):
    global CHECKS, FAILED
    CHECKS += 1
    if got != expected: FAILED += 1; print(f"FAIL {name}\n  expected {expected!r}\n  got      {got!r}")


def pr(head=A, **kw): return {"number": 7, "open": True, "draft": False, "base": "main", "head": head, "ci": "green", **kw}
def run(who, head=A, reviewed=None, verdict="READY", n=1, **kw):
    return {"who": who, "round": 0 if reviewed is None else n, "head": head, "reviewed": reviewed, "tests": True,
            "counts": True, "verdict": verdict, "refused": False, "found": verdict == "CHANGES", **kw}
def answer(reviewed, head): return {"reviewed": reviewed, "head": head}
def ask(who, head=A, reviewed=None, tests=True, more=False, n=1):
    return {"who": who, "round": 0 if reviewed is None else n, "head": head, "reviewed": reviewed,
            "tests": tests, "more": more}
def lost(who, **kw): return run(who, **{"counts": False, "verdict": None, "found": False, **kw})
def refused(who, **kw): return lost(who, refused=True, **kw)
def step(p, runs=(), answers=()):
    """The step, and that the facts were left as they were."""
    facts = [p, list(runs), list(answers)]; before = copy.deepcopy(facts)
    got = steps.next_step(*facts)
    return got if facts == before else "the facts were changed"
CH = "CHANGES"

check("a new PR gets the complete review of each reviewer, with tests, once its CI is green", step(pr()), ("run", [ask(T), ask(G)]))
check("not before: the CI still runs, or failed", [step(pr(ci=c)) for c in ("waiting", "red")], [("wait", "the CI, green at the head")] * 2)
check("a PR that is closed, a draft, or not to main gets none", [step(pr(**k)) for k in ({"open": False}, {"draft": True}, {"base": "x"})],
      [("wait", "an open PR to main that is not a draft")] * 3)
check("only the review still due is asked for", step(pr(), [run(T)]), ("run", [ask(G)]))
check("two READY complete reviews at the head are ready", step(pr(), [run(T), run(G)]), ("ready", A))
check("one CHANGES waits for the author's answer, also when the head already moved",
      [step(pr(h), [run(T), run(G, verdict=CH)]) for h in (A, B)], [("wait", f"the author's answer to each complete review at {A}")] * 2)

one = [run(T), run(G, verdict=CH)]
check("the answer gets the conference of both reviewers, from the head reviewed to the new one",
      step(pr(B), one, [answer(A, B)]), ("run", [ask(T, B, A), ask(G, B, A)]))
check("an answer that changed no file gets them at the same head", step(pr(A), one, [answer(A, A)]), ("run", [ask(T, A, A), ask(G, A, A)]))
two = one + [run(T, B, A), run(G, B, A)]
check("two READY conferences at the head are ready", step(pr(B), two, [answer(A, B)]), ("ready", B))
two = one + [run(T, B, A, CH), run(G, B, A)]
check("CHANGES in the first round waits for the second answer", step(pr(B), two, [answer(A, B)]), ("wait", f"the author's answer to each first conference at {B}"))
check("which gets the second conferences, from the head of the first", step(pr(C), two, [answer(A, B), answer(B, C)]),
      ("run", [ask(T, C, B, n=2), ask(G, C, B, n=2)]))
check("a second answer that changed no file gets them too, though the first conferences were at the same heads",
      step(pr(A), one + [run(T, A, A, CH), run(G, A, A)], [answer(A, A)] * 2), ("run", [ask(T, A, A, n=2), ask(G, A, A, n=2)]))
three = two + [run(T, C, B, n=2), run(G, C, B, CH, n=2)]
check("CHANGES in the second round ends the PR's corrections", step(pr(C), three, [answer(A, B), answer(B, C)]),
      ("ended", f"the second round ended with CHANGES at {C} (DC (i))"))
check("READY in it is ready", step(pr(C), two + [run(T, C, B, n=2), run(G, C, B, n=2)], [answer(A, B), answer(B, C)]), ("ready", C))
check("a third answer is for a person", step(pr(D), three, [answer(A, B), answer(B, C), answer(C, D)])[0], "person")

check("a run that does not count is asked for again with higher limits, once, and then a person decides",
      [step(pr(), [run(T), *[lost(G)] * n]) for n in (1, 2)],
      [("run", [ask(G, more=True)]),
       ("person", f"the complete review at {A} does not count, and is not asked for again: {G}: two runs of it do not count")])
check("a refused run is asked for once without tests, and after another refusal a person decides",
      [step(pr(), [run(G), refused(T)]), step(pr(), [run(G), refused(T), refused(T, tests=False)])],
      [("run", [ask(T, tests=False)]),
       ("person", f"the complete review at {A} does not count, and is not asked for again: {T}: the provider refused it without tests too")])
check("a run lost after a refusal is asked for again without tests",
      step(pr(), [run(G), refused(T), lost(T, tests=False)]), ("run", [ask(T, tests=False, more=True)]))
check("a review without tests counts beside one with them, and two without them do not",
      [step(pr(), [run(T, tests=False), run(G, tests=g)]) for g in (True, False)], [("ready", A), ("person", f"no complete review at {A} ran the tests")])
check("a conference that does not count is asked for again with the same head reviewed",
      step(pr(B), one + [run(T, B, A), lost(G, head=B, reviewed=A)], [answer(A, B)]), ("run", [ask(G, B, A, more=True)]))
check("a complete review that does not count, at a head since left, is asked for at the new one, as a first run",
      step(pr(B), [lost(T), lost(G)]), ("run", [ask(T, B), ask(G, B)]))
check("the head moved with one complete review done and the other due: a person",
      step(pr(B), [run(T)]), ("person", f"the head is {B}, with the complete review of {G} at {A} still due"))
check("the head moved with a conference due: a person", step(pr(C), one + [run(T, B, A)], [answer(A, B)]),
      ("person", f"the head is {C}, with the first conference of {G} at {B} still due"))
check("the head moved after READY, with no answer: a person, for the focal review",
      step(pr(B), [run(T), run(G)]), ("person", f"the reviews are READY at {A}, and the head is {B}: a focal review (DC (e))"))
check("the author answered before every review of the round was done: a person",
      [step(pr(B), [run(T, verdict=CH)], [answer(A, B)]), step(pr(C), one + [run(T, B, A, CH)], [answer(A, B), answer(B, C)])],
      [("person", f"the author answered with the {k} of {G} at {h} still due") for k, h in (("complete review", A), ("first conference", B))])
check("an answer to another head: a person", step(pr(C), one, [answer(B, C)]), ("person", f"answer 1 is to the head {B}, and the reviews are of {A}"))

found = lost(G, found=True)
check("a finding of a run that does not count holds the PR until a conference of its reviewer that counts",
      [step(pr(), [run(T), found, run(G)])[0], step(pr(B), [run(T, verdict=CH), found, run(G), run(T, B, A), run(G, B, A)], [answer(A, B)]),
       step(pr(B), [run(T, verdict=CH), run(G), run(T, B, A), lost(G, head=B, reviewed=A, found=True), run(G, B, A)], [answer(A, B)])],
      ["person", ("ready", B), ("ready", B)])
check("the conference of the other reviewer does not settle it",
      steps.unsettled([found, run(T, B, A), lost(G, head=B, reviewed=A)]), 1)
check("nor does one before it; and a finding of a run that counts is not among them, as its verdict holds the PR",
      [steps.unsettled([run(G, B, A), found]), steps.unsettled([run(G, verdict=CH)])], [1, 0])
check("a reviewer that is not one of the two: a person", step(pr(), [run("x/other")]),
      ("person", "a run of a reviewer that is not one of the two: x/other"))
check("a run whose text says whether it counts: a person", step(pr(B), one + [run(T, B, A), run(G, B, A, CH, counts=None)], [answer(A, B)]),
      ("person", f"whether it counts is read in its text: first conference of {G} at {B}"))
def shape(r):
    try: steps.next_step(pr(), [r], []); return "taken"
    except ValueError as e: return str(e).split(":")[0]
check("a run of another shape is an error, never read as a run",
      [shape(r) for r in ({"who": T}, {**run(T), "x": 1}, {**run(T), "round": 3}, {**run(T, B, A), "round": 3}, {**run(T), "round": 1}, {**run(T), "reviewed": A})],
      ["a run of another shape"] * 6)

print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
