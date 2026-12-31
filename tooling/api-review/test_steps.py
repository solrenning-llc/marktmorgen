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


def pr(head=A, **kw): return {"number": 7, "open": True, "draft": False, "base": "main", "head": head, "ci": "green", "redis": False, "at_once": False, **kw}
def run(who, head=A, reviewed=None, verdict="READY", n=1, **kw):
    return {"who": who, "round": 0 if reviewed is None else n, "head": head, "reviewed": reviewed, "tests": True,
            "ran": kw.get("tests", True), "redis": kw.get("ran", kw.get("tests", True)), "counts": True, "verdict": verdict, "refused": False, "found": verdict == "CHANGES", **kw}
def answer(reviewed, head, changed=None): return {"reviewed": reviewed, "head": head, "changed": reviewed != head if changed is None else changed}
def ask(who, head=A, reviewed=None, tests=True, more=False, n=1):
    return {"who": who, "round": 0 if reviewed is None else n, "head": head, "reviewed": reviewed,
            "tests": tests, "more": more}
def lost(who, *a, **kw): return run(who, *a, **{"ran": False, "counts": False, "verdict": None, "found": False, **kw})
def refused(who, *a, **kw): return lost(who, *a, refused=True, **kw)
def step(p, runs=(), answers=()):
    """The step, and that the facts were left as they were."""
    facts = [p, list(runs), list(answers)]; before = copy.deepcopy(facts)
    got = steps.next_step(*facts)
    return got if facts == before else "the facts were changed"
CH = "CHANGES"

check("a new PR gets the complete review of the first reviewer alone, with tests, once its CI is green", step(pr()), ("run", [ask(T)]))
check("not before: the CI still runs, or failed", [step(pr(ci=c)) for c in ("waiting", "red")], [("wait", "the CI, green at the head")] * 2)
check("a PR that is closed, a draft, or not to main gets none", [step(pr(**k)) for k in ({"open": False}, {"draft": True}, {"base": "x"})],
      [("wait", "an open PR to main that is not a draft")] * 3)
check("the second one's is asked for once the first one's has nothing open", step(pr(), [run(T)]), ("run", [ask(G)]))
check("two READY complete reviews at the head: no other run is owed", step(pr(), [run(T), run(G)]), ("done", A))
check("one CHANGES waits for the author's answer, also when the head already moved",
      [step(pr(h), [run(T), run(G, verdict=CH)]) for h in (A, B)], [("wait", f"the author's answer to the reviews at {A}")] * 2)

one = [run(T), run(G, verdict=CH)]
check("the answer gets the conference of the first reviewer, from the head reviewed to the new one, and the other one's only when that is READY",
      [step(pr(B), one + rs, [answer(A, B)]) for rs in ([], [run(T, B, A)], [run(T, B, A, CH)])],
      [("run", [ask(T, B, A)]), ("run", [ask(G, B, A)]), ("wait", f"the author's answer to the reviews at {B}")])
check("an answer that changed no file gets the conference of who left something open at that head, and of nobody else (DC (e))",
      [step(pr(A), rs, [answer(A, A)]) for rs in (one, one + [run(G, A, A)], one + [run(T, A, A), run(G, A, A)])]
      + [step(pr(B), one + [run(T, B, A), run(G, B, A, CH)], [answer(A, B), answer(B, B)])],
      [("run", [ask(G, A, A)]), ("done", A), ("person", f"not of the PR's reviews and answers: first conference of {T} at {A}"), ("run", [ask(G, B, B, n=2)])])
check("one that left another commit with the same files is for a person",
      [step(pr(B), one, [answer(A, B, False)]), step(pr(C), one + [run(T, B, A), run(G, B, A, CH)], [answer(A, B), answer(B, C, False)])],
      [("person", f"answer {n} changed no file and leaves another commit, {x}, which no review is of") for n, x in ((1, B), (2, C))])
said = [run(T, found=True), run(T, A, A, found=True)]
check("a defect that the first reviewer says was in the base has its situation written by it, and only then is the other one called, at the same head",
      [step(pr(), said[:1]), step(pr(), said[:1], [answer(A, A)]), step(pr(), said, [answer(A, A)]), step(pr(), said + [run(G)], [answer(A, A)])],
      [("wait", f"the author's answer to the reviews at {A}"), ("run", [ask(T, A, A)]), ("run", [ask(G)]), ("done", A)])
check("and one that the other one says so has it written by that one alone",
      [step(pr(), [run(T), run(G, found=True)] + rs, [answer(A, A)]) for rs in ([], [run(G, A, A, found=True)])], [("run", [ask(G, A, A)]), ("done", A)])
check("each by its own when both have one, the first reviewer's first, in a PR whose reviewers were called at once",
      [step(pr(at_once=True), [run(T, found=True), run(G, found=True)] + rs, [answer(A, A)]) for rs in ([], [run(T, A, A)], [run(T, A, A), run(G, A, A)])],
      [("run", [ask(T, A, A), ask(G, A, A)])] + [("run", [ask(G, A, A)]), ("done", A)])
check("and by one alone when only it has one, wherever the other one's review counts already",
      [step(pr(at_once=True), [run(T, found=True), run(G)] + rs, [answer(A, A)]) for rs in ([], [run(T, A, A)])], [("run", [ask(T, A, A)]), ("done", A)])
later = said + [run(G, verdict=CH), run(T, B, A, n=2), run(G, B, A, CH, n=2)]
check("an answer that the first reviewer had before the other one was called is not one of the two rounds after it",
      [step(pr(C), later + rs, [answer(A, A), answer(A, B), answer(B, C)]) for rs in ([], [run(T, C, B, n=3), run(G, C, B, CH, n=3)])],
      [("run", [ask(T, C, B, n=3)]), ("ended", f"the second round ended with CHANGES at {C} (DC (i) and (m))")])
bare = run(G, tests=False)
check("refused there, the other one's is made without tests, since the first one's of that head has them; and it counts, as after any refusal, in the answers after it too",
      [step(pr(), said + [refused(G)], [answer(A, A)]), step(pr(), said + [refused(G), bare], [answer(A, A)]),
       step(pr(B), said + [refused(G), {**bare, "verdict": CH, "found": True}], [answer(A, A), answer(A, B)])],
      [("run", [ask(G, tests=False)]), ("person", f"READY, and whether the tests that were run are enough is read (RA (e) and (f)): complete review of {G} at {A} ran none"),
       ("run", [ask(T, B, A, n=2)])])
check("also when the conference in between ran none", step(pr(), [said[0], run(T, A, A, ran=False), refused(G)], [answer(A, A)]), ("run", [ask(G, tests=False)]))
check("not when the first one's ran none", [step(pr(), [run(T, found=True, ran=False), run(T, A, A)] + rs, [answer(A, A)]) for rs in ([refused(G)], [refused(G), bare])],
      [("ended", f"the provider refused the complete review of {G} at {A}, which does not count without tests: the other reviewer has not the same one with them (DC (m), item 4)"),
       ("person", f"without tests, and the other reviewer has not the same one with them (RA (f)): complete review of {G} at {A}")])
before = [run(T, verdict=CH), run(G, verdict=CH)]   # both at once, as before (m)
check("an answer to both that changed no file gets both conferences, and is one of the two rounds of the second stage",
      [step(pr(A), before + rs, [answer(A, A)]) for rs in ([], [run(T, A, A)], [run(T, A, A), run(G, A, A)])]
      + [step(pr(A), before + [refused(T, A, A), refused(G, A, A)], [answer(A, A)])]
      + [step(pr(C), before + [run(T, A, A), run(G, A, A, CH), run(T, C, A, n=2), run(G, C, A, CH, n=2)], [answer(A, A), answer(A, C)])],
      [("run", [ask(T, A, A)]), ("run", [ask(G, A, A)]), ("done", A), ("person", f"no review at {A} can run the tests, and whether one has to is read (RA (e) and (f))"),
       ("ended", f"the second round ended with CHANGES at {C} (DC (i) and (m))")])
check("nor is it called while what the first one said again is open", step(pr(), [run(T, verdict=CH), run(T, A, A, CH)], [answer(A, A)]), ("wait", f"the author's answer to the reviews at {A}"))
old = [run(T, found=True), run(G)]
check("READY with a defect that was in the base waits for the answer, and then for the situation of it",
      [step(pr(), old), step(pr(B), old, [answer(A, B)]), step(pr(B), old + [run(T, B, A), run(G, B, A)], [answer(A, B)])],
      [("wait", f"the author's answer to the reviews at {A}"), ("run", [ask(T, B, A)]), ("done", B)])
two = one + [run(T, B, A), run(G, B, A)]
check("nor after two READY conferences at the head", step(pr(B), two, [answer(A, B)]), ("done", B))
check("and so when one of them has a finding in its text, which has its situation there",
      step(pr(B), one + [run(T, B, A, found=True), run(G, B, A, found=True)], [answer(A, B)]), ("done", B))
two = one + [run(T, B, A, CH), run(G, B, A)]
check("CHANGES in the first round waits for the second answer", step(pr(B), two, [answer(A, B)]), ("wait", f"the author's answer to the reviews at {B}"))
check("which gets the second conferences, from the head of the first", step(pr(C), two, [answer(A, B), answer(B, C)]),
      ("run", [ask(T, C, B, n=2)]))
three = two + [run(T, C, B, n=2), run(G, C, B, CH, n=2)]
check("CHANGES in the second round ends the PR's corrections", step(pr(C), three, [answer(A, B), answer(B, C)]),
      ("ended", f"the second round ended with CHANGES at {C} (DC (i) and (m))"))
check("after READY in it no other run is owed, with a finding that has its situation or with none",
      [step(pr(C), two + [run(T, C, B, n=2, found=f), run(G, C, B, n=2)], [answer(A, B), answer(B, C)]) for f in (False, True)], [("done", C)] * 2)
check("a third answer is for a person", step(pr(D), three, [answer(A, B), answer(B, C), answer(C, D)])[0], "person")

check("a run that does not count is asked for again with higher limits, once, and then a person decides",
      [step(pr(), [run(T), *[lost(G)] * n]) for n in (1, 2)],
      [("run", [ask(G, more=True)]),
       ("person", f"the complete review at {A} does not count, and is not asked for again: {G}: two runs of it do not count")])
check("a refused run is asked for once without tests, and after another refusal a person decides",
      [step(pr(), [run(G), refused(T)]), step(pr(), [run(G), refused(T), refused(T, tests=False)])],
      [("run", [ask(T, tests=False)]),
       ("person", f"the complete review at {A} does not count, and is not asked for again: {T}: the provider refused it without tests too")])
ONLY = "the provider refused it, and without tests it does not count here (RA (f))"
READ = "a script of Redis that a scripts/test_*_redis.py reads"
check(f"in a PR that changes {READ} a refused run is not asked for again: a person decides, in a review and in a conference,"
      " also when a run made since does not count for another reason;"
      " one lost for another reason is asked for again with tests, once; and two that ran the tests are enough",
      [step(pr(redis=True), [run(G), refused(T)]),
       step(pr(B, redis=True), [run(T, verdict=CH), run(G)] + [refused(T, B, A), run(G, B, A)], [answer(A, B)]),
       step(pr(redis=True), [run(G), refused(T), lost(T)]),
       step(pr(redis=True), [run(G), lost(T)]), step(pr(redis=True), [run(G), lost(T), lost(T)]),
       step(pr(redis=True), [run(T), run(G)])],
      [("person", f"the complete review at {A} does not count, and is not asked for again: {T}: {ONLY}"),
       ("person", f"the first conference at {B} does not count, and is not asked for again: {T}: {ONLY}"),
       ("person", f"the complete review at {A} does not count, and is not asked for again: {T}: {ONLY}"),
       ("run", [ask(T, more=True)]),
       ("person", f"the complete review at {A} does not count, and is not asked for again: {T}: two runs of it do not count"), ("done", A)])
LESS = f"in a PR that changes {READ}, one that did not run each of those tests, or of which it is not known, does not count (RA (f)): "
check("there, a review said to count that ran no test, or not every one of those of Redis, is for a person, whatever its verdict,"
      " also when the author answered it; in another PR those are not looked at",
      [step(pr(redis=True), [refused(T), run(T, tests=False, verdict=CH), run(G)]), step(pr(redis=True), [run(T), run(G, ran=False)]),
       step(pr(B, redis=True), [run(T, verdict=CH), run(G, ran=False)], [answer(A, B)]), step(pr(redis=True), [run(T), run(G, redis=False)]),
       step(pr(redis=True), [run(T), run(G, ran=False, redis=True)]), step(pr(), [run(T), run(G, redis=False)])],
      [("person", LESS + f"complete review of {w} at {A}") for w in (T, G, G, G, G)] + [("done", A)])
check("so there a run with no test may say either of them",
      [step(pr(), [run(T, ran=False, redis=said), run(G, ran=False, redis=said)])[0] for said in (True, False)], ["person"] * 2)
check("and one that does not count for that is asked for again with tests, once",
      [step(pr(redis=True), [run(T), run(G, redis=False, counts=False)] + more) for more in ([], [run(G)], [run(G, redis=False, counts=False)])],
      [("run", [ask(G, more=True)]), ("done", A),
       ("person", f"the complete review at {A} does not count, and is not asked for again: {G}: two runs of it do not count")])
check("the module says so where it says who has to run the tests",
      "In a PR that changes such a script of Redis both have to, in every round, each of the tests that read it" in " ".join(steps.__doc__.split()), True)
check("there, a complete review refused at a head since left is not asked for at the new one: a person decides, for either reviewer (RA (f))",
      [step(pr(B, redis=True), [refused(T)]), step(pr(B, redis=True), [run(T, verdict=CH), refused(G), run(T, B, A)], [answer(A, B)])],
      [("person", f"the complete review at {A} does not count, and is not asked for again: {w}: {ONLY}") for w in (T, G)])
TWO = lambda w, *hs: ("person", f"the complete review at {' and '.join(hs)} does not count, and is not asked for again: {w}: two runs of it do not count")
check("and one that does not count at a head since left is asked for at the new one once, and not a third time there or at a newer one",
      [step(pr(B, redis=True), [lost(T)]), step(pr(B, redis=True), [lost(T), lost(T, B)]), step(pr(C, redis=True), [lost(T), lost(T, B)]),
       step(pr(B, redis=True), [run(T, verdict=CH), lost(G), run(T, B, A)], [answer(A, B)]),
       step(pr(B, redis=True), [run(T, verdict=CH), lost(G), run(T, B, A), lost(G, B)], [answer(A, B)]),
       step(pr(B, redis=True), [lost(T), refused(T, B)]), step(pr(B, redis=True), [lost(T), run(T, B, verdict=CH)])],
      [("run", [ask(T, B, more=True)]), TWO(T, A, B), TWO(T, A, B), ("run", [ask(G, B, more=True)]), TWO(G, A, B),
       ("person", f"the complete review at {A} and {B} does not count, and is not asked for again: {T}: {ONLY}"), ("wait", f"the author's answer to the reviews at {B}")])
check("there, one owed at a head since left is for a person, not asked for again at the new one, in a review and in a conference",
      [step(pr(B, redis=True), [run(G), lost(T)]),
       step(pr(C, redis=True), [run(T, verdict=CH), run(G), run(G, B, A), lost(T, B, A)], [answer(A, B)])],
      [("person", f"the head is {B}, with the complete review of {T} at {A} still due"),
       ("person", f"the head is {C}, with the first conference of {T} at {B} still due")])
check("and whoever calls next_step reads there which scripts these are, and what is done with one that none of these tests reads",
      [words in " ".join(steps.next_step.__doc__.split()) for words in (f"changes {READ}, itself or by a file it runs, such as a journey of tests/security/ (redis: True, when in doubt too,",
       "False when none of them reads it, and then a refused run is made again without tests where the other reviewer made or owes the same one with them)",
       "whether it ran every scripts/test_*_redis.py that RA (f) asks of a PR with redis True, each as it asks (redis: False when one is missing, or that is not known;")], [True] * 3)
def unsaid(p):
    """next_step of a PR of which nothing says whether it changes one of those scripts."""
    try: return step(p, [])
    except ValueError as e: return str(e)
new = [run(T), run(G, verdict=CH)]
check("one opened in the place of a PR that ended for a refused run has the two reviewers at once, in every round, so that a refused one can count",
      [step(pr(at_once=True)), step(pr(at_once=True), [run(T, verdict=CH)]), step(pr(B, at_once=True), new, [answer(A, B)]), step(pr(B, at_once=True), new + [refused(T, B, A)], [answer(A, B)]),
       step(pr(B, at_once=True), new + [refused(T, B, A), run(T, B, A, tests=False), run(G, B, A)], [answer(A, B)])[1][:4]],
      [("run", [ask(T), ask(G)]), ("run", [ask(G)]), ("run", [ask(T, B, A), ask(G, B, A)]), ("run", [ask(T, B, A, tests=False), ask(G, B, A)]), "READ"])
check("whether it is one has to be said", [unsaid(pr(at_once=None)), unsaid({k: v for k, v in pr().items() if k != "at_once"})],
      ["whether the PR takes the place of one that ended for a refused run is not said"] * 2)
check("a first review alone with CHANGES waits for the answer, though it ran no test, and a person decides once nothing else is owed",
      [step(pr(), [run(T, verdict=CH, ran=False)]), step(pr(B), [run(T, verdict=CH, ran=False)], [answer(A, B)]),
       step(pr(B), [run(T, verdict=CH, ran=False), run(T, B, A), run(G, B)], [answer(A, B)])[0]],
      [("wait", f"the author's answer to the reviews at {A}"), ("run", [ask(T, B, A)]), "person"])
check("but it is asked once a conference of the first one's was READY since, and again when the finding was its own",
      [step(pr(B), [run(T, verdict=CH), lost(T, B, A, found=True), run(T, B, A)], [answer(A, B)]), step(pr(), [run(T), lost(G, found=True)])],
      [("run", [ask(G, B)]), ("run", [ask(G, more=True)])])
said = lost(T, found=True)
check("the second reviewer is not asked while a finding of a complete review of the first one that does not count has no situation",
      [step(pr(), [said]), step(pr(), [said, run(T)]), step(pr(ci="waiting"), [said, run(T)]), step(pr(at_once=True), [said, run(T)])],
      [("run", [ask(T, more=True)]), ("person", f"before the complete review of {G}, a finding of a run that does not count needs its situation read: complete review of {T} at {A}"),
       ("wait", "the CI, green at the head"), ("run", [ask(G)])])
check("a PR of which that is not said is refused, with nothing in its place or without the word for it",
      [unsaid(pr(redis=None)), unsaid({k: v for k, v in pr().items() if k != "redis"})], [f"whether the PR changes {READ} is not said"] * 2)
check("a run lost after a refusal is asked for again without tests",
      step(pr(), [run(G), refused(T), lost(T, tests=False)]), ("run", [ask(T, tests=False, more=True)]))
bare = [refused(T), run(T, tests=False)]
ENOUGH = "READY, and whether the tests that were run are enough is read (RA (e) and (f)): "
check("a review without tests, after the provider refused it with them, is read beside the tests of the other: a person, when both are READY",
      step(pr(), bare + [run(G)]), ("person", ENOUGH + f"complete review of {T} at {A} ran none"))
check("and what it found waits for the author like any other finding, after which each conference is asked for with tests",
      [step(pr(), [refused(T), run(T, tests=False, verdict=CH), run(G)]), step(pr(B), [refused(T), run(T, tests=False, verdict=CH), run(G)], [answer(A, B)])],
      [("wait", f"the author's answer to the reviews at {A}"), ("run", [ask(T, B, A), ask(G, B, A)])])
check("so is one that could run them and ran none", step(pr(), [run(T, ran=False), run(G)]), ("person", ENOUGH + f"complete review of {T} at {A} ran none"))
idle = [run(T, ran=False, verdict=CH), run(G)]
early = one + [run(T, B, A, CH, ran=False), run(G, B, A)]
check("and so is one of an earlier round, since a conference tests only the correction (DC (e)), once the last round is READY and not before",
      [step(pr(), idle), step(pr(B), idle + [run(T, B, A), run(G, B, A)], [answer(A, B)]), step(pr(B), early, [answer(A, B)]),
       step(pr(C), early + [run(T, C, B, n=2), run(G, C, B, n=2)], [answer(A, B), answer(B, C)])],
      [("wait", f"the author's answer to the reviews at {A}"), ("person", ENOUGH + f"complete review of {T} at {A} ran none"),
       ("wait", f"the author's answer to the reviews at {B}"), ("person", ENOUGH + f"first conference of {T} at {B} ran none")])
none = lambda *a, **kw: [run(T, *a, ran=False, **kw), run(G, *a, ran=False)]
none2 = [run(T, C, B, CH, n=2, ran=False), run(G, C, B, n=2, ran=False)]
check("a round in which neither ran a test is for a person at once, whatever it says and whatever came after it",
      [step(pr(), none()), step(pr(), none(verdict=CH)), step(pr(), [refused(T), run(T, tests=False, verdict=CH), run(G, ran=False)]),
       *[step(pr(B), none(verdict=CH) + rs, [answer(A, B)]) for rs in ([], [run(T, B, A), run(G, B, A)])],
       step(pr(B), one + none(B, A, verdict=CH), [answer(A, B)]), step(pr(C), two + none2, [answer(A, B), answer(B, C)])],
      [("person", f"no review at {h} ran a test, and whether one had to is read (RA (e) and (f))") for h in [A] * 5 + [B, C]])
check("one without tests that none with them was refused before is for a person: of another reviewer, of another round, of a head since left, not refused, or refused without them too",
      [step(pr(), rs) for rs in ([run(T, tests=False), run(G)], [lost(T), run(T, tests=False), run(G)], [refused(G), run(T, tests=False), run(G, tests=False)],
       [refused(T, tests=False), run(T, tests=False), run(G)])]
      + [step(pr(B), bare + [run(G, verdict=CH), run(T, B, A, tests=False), run(G, B, A)], [answer(A, B)]), step(pr(B), [refused(T), run(T, B, tests=False), run(G, B)])],
      [("person", f"without tests, and none with them was refused (RA (f)): {k} of {T} at {h}")
       for k, h in [("complete review", A)] * 4 + [("first conference", B), ("complete review", B)]])
check("when no reviewer can run the tests any more, none is paid for a run without them",
      [step(pr(), rs) for rs in ([refused(T), refused(G)], bare + [refused(G)], [run(T, ran=False), refused(G)])]
      + [step(pr(B), one + [refused(T, B, A), refused(G, B, A)], [answer(A, B)])],
      [("person", f"no review at {h} can run the tests, and whether one has to is read (RA (e) and (f))") for h in [A] * 3 + [B]])
check("a conference that does not count is asked for again with the same head reviewed",
      step(pr(B), one + [run(T, B, A), lost(G, head=B, reviewed=A)], [answer(A, B)]), ("run", [ask(G, B, A, more=True)]))
check("a complete review that does not count, at a head since left, is asked for at the new one, with tests, and only what is tried there counts for it",
      [step(pr(B), rs) for rs in ([lost(T), lost(G)], [refused(T)], [refused(T), refused(T, tests=False)], [lost(T), lost(T)], [lost(T), lost(T, B)],
       [refused(T), refused(T, B)], [lost(T), lost(T, B), lost(T, B)])],
      [("run", [ask(T, B, more=True)]), ("run", [ask(T, B), ask(G, B)]), ("run", [ask(T, B), ask(G, B)]), ("run", [ask(T, B, more=True)]),
       ("run", [ask(T, B, more=True)]), ("run", [ask(T, B, tests=False), ask(G, B)]),
       ("person", f"the complete review at {B} does not count, and is not asked for again: {T}: two runs of it do not count")])
check("a run that counted and was made again is for a person, whatever they say",
      [step(pr(), [run(T), run(G), run(G, verdict=v)]) for v in ("READY", CH)], [("person", f"made again though it counted: complete review of {G} at {A}")] * 2)
check("also when the one made again does not count, or was refused, and whether the other reviewer's is made or not",
      [step(pr(), rs) for rs in ([run(T), run(G), lost(G)], [run(G), refused(G)], [run(G), lost(G)], [run(G, tests=False), refused(G)])]
      + [step(pr(), [run(T), run(G), lost(G, B)]), step(pr(B), one + [run(T, B, A), run(G, B, A), lost(G, B, A)], [answer(A, B)])],
      [("person", f"made again though it counted: complete review of {G} at {A}")] * 4 + [("person", f"made again though it counted: {k} of {G} at {B}") for k in ("complete review", "first conference")])
check("so is one that is not of the PR's reviews and answers: a conference with no answer, whether it counts or not, or a complete review of another head",
      [step(pr(), [run(T), run(G), x]) for x in (run(G, B, A, CH), lost(G, B, A))] + [step(pr(), [run(T), run(G, B, verdict=CH)])]
      + [step(pr(B), one + [x], [answer(A, B)]) for x in (run(G, B, C), run(G, B, A, n=2))],
      [("person", f"not of the PR's reviews and answers: {k} of {G} at {B}")
       for k in ["first conference"] * 2 + ["complete review", "first conference", "second conference"]])
check("the head moved with one complete review done and the other due: a person",
      step(pr(B), [run(T)]), ("person", f"the head is {B}, with the complete review of {G} at {A} still due"))
check("the head moved with a conference due: a person", step(pr(C), one + [run(T, B, A)], [answer(A, B)]),
      ("person", f"the head is {C}, with the first conference of {G} at {B} still due"))
check("the head moved after READY, with no answer: a person, for the focal review",
      step(pr(B), [run(T), run(G)]), ("person", f"the reviews are READY at {A}, and the head is {B}: a focal review (DC (e))"))
check("the author answered before every review of the round was done: a person",
      [step(pr(B), [run(T)], [answer(A, B)]), step(pr(C), one + [run(T, B, A)], [answer(A, B), answer(B, C)])],
      [("person", f"the author answered with the {k} of {G} at {h} still due") for k, h in (("complete review", A), ("first conference", B))])
check("an answer to another head: a person", step(pr(C), one, [answer(B, C)]), ("person", f"answer 1 is to the head {B}, and the reviews are of {A}"))

found = lost(G, found=True)
NEEDS = "READY, and a finding of a run that does not count needs its situation read: "
check("a finding of a run that does not count stands: a person reads what became of it once the last round is READY",
      [step(pr(), [run(T), found, run(G)]), step(pr(B), [run(T, verdict=CH), found, run(G), run(T, B, A), run(G, B, A)], [answer(A, B)]),
       step(pr(B), [run(T, verdict=CH), run(G), run(T, B, A), lost(G, B, A, found=True), run(G, B, A)], [answer(A, B)])],
      [("person", NEEDS + f"complete review of {G} at {A}")] * 2 + [("person", NEEDS + f"first conference of {G} at {B}")])
check("one of the second round changes nothing before it: its conference is asked for again",
      step(pr(C), two + [lost(T, C, B, found=True, n=2), run(G, C, B, n=2)], [answer(A, B), answer(B, C)]), ("run", [ask(T, C, B, n=2, more=True)]))
check("a reviewer that is not one of the two: a person", step(pr(), [run("x/other")]),
      ("person", "a run of a reviewer that is not one of the two: x/other"))
check("a run whose text says whether it counts: a person", step(pr(B), one + [run(T, B, A), run(G, B, A, CH, counts=None)], [answer(A, B)]),
      ("person", f"whether it counts is read in its text: first conference of {G} at {B}"))
# One reviewer at a time (DC (m)). The heads of a PR that takes all four answers, and an answer to each.
E = "e" * 40; H = [A, B, C, D, E]
answers = lambda n: [answer(H[i], H[i + 1]) for i in range(n)]
def tc(n, verdict="READY", **kw): return run(T, H[n], H[n - 1], verdict, n, **kw) if n else run(T, verdict=verdict, **kw)
def gc(n, since, verdict="READY", **kw): return run(G, H[n], H[since], verdict, n, **kw)
def at(n, rs, **kw): return step(pr(H[n], **kw), rs, answers(n))
WAIT = lambda n: ("wait", f"the author's answer to the reviews at {H[n]}")
END = lambda n: ("ended", f"the second round ended with CHANGES at {H[n]} (DC (i) and (m))")
GONE = lambda who, n, name: ("ended", f"the provider refused the {name} of {who} at {H[n]}, which does not count without tests:"
                             " the other reviewer has not the same one with them (DC (m), item 4)")
s0, s1, s2 = [tc(0, CH)], [tc(0, CH), tc(1, CH)], [tc(0, CH), tc(1, CH), tc(2)]
check("the first of the two is the one DC (m) names first", (T, G), ("openai/gpt-6.1-terra", "google/gemini-4-neon"))
check("first stage: the author answers the first reviewer alone, twice at the most, and the second one is not asked meanwhile",
      [at(0, s0), at(1, s0), at(1, s1), at(2, s1), at(2, s1 + [tc(2, CH)])],
      [WAIT(0), ("run", [ask(T, B, A)]), WAIT(1), ("run", [ask(T, C, B, n=2)]), END(2)])
check("the second one's complete review is of the head where the first one has nothing open",
      [at(0, [tc(0)]), at(1, s0 + [tc(1)]), at(2, s2)], [("run", [ask(G, h)]) for h in (A, B, C)])
check("and READY there, no other run is owed", [at(n, rs + [run(G, H[n])]) for n, rs in ((1, s0 + [tc(1)]), (2, s2))], [("done", B), ("done", C)])
g2 = s2 + [run(G, C, verdict=CH)]
check("second stage: two answers more, the first reviewer's conference before the other one's, which is from the last head that one reviewed",
      [at(2, g2), at(3, g2), at(3, g2 + [tc(3)]), at(3, g2 + [tc(3), gc(3, 2)]), at(3, g2 + [tc(3, CH)]), at(4, g2 + [tc(3, CH)]),
       at(4, g2 + [tc(3, CH), tc(4)]), at(4, g2 + [tc(3), gc(3, 2, CH), tc(4)])],
      [WAIT(2), ("run", [ask(T, D, C, n=3)]), ("run", [ask(G, D, C, n=3)]), ("done", D), WAIT(3), ("run", [ask(T, E, D, n=4)]),
       ("run", [ask(G, E, C, n=4)]), ("run", [ask(G, E, D, n=4)])])
check("whose second round is the last, whichever of the two leaves something open, and READY in it is enough",
      [at(4, g2 + [tc(3, CH), tc(4, CH)]), at(4, g2 + [tc(3, CH), tc(4), gc(4, 2, CH)]), at(4, g2 + [tc(3, CH), tc(4), gc(4, 2)])], [END(4), END(4), ("done", E)])
MANY = lambda n, k: ("person", f"{n} answers of the author, {k} of them before the complete review of {G}, and DC (m) has at most 2 before it and 2 after")
check("more answers than those are for a person, before the second one's complete review and after it",
      [at(3, s1 + [tc(2, CH), tc(3)]), at(3, s1 + [tc(2, CH), tc(3), run(G, D)]), at(3, [tc(0), run(G, verdict=CH), tc(1, CH), tc(2, CH)])], [MANY(3, 3), MANY(3, 3), MANY(3, 0)])
check("a PR that had both complete reviews, or both conferences, before DC (m) goes on in the second stage, with its answers counted there",
      [at(1, [tc(0, CH), run(G)]), at(1, [tc(0, CH), run(G, verdict=CH), tc(1, CH), gc(1, 0)]),
       at(2, [tc(0, CH), run(G, verdict=CH), tc(1, CH), gc(1, 0), tc(2)]), at(2, [tc(0, CH), run(G, verdict=CH), tc(1, CH), gc(1, 0), tc(2, CH)])],
      [("run", [ask(T, B, A)]), WAIT(1), ("run", [ask(G, C, B, n=2)]), END(2)])
check("a conference of the second one from another head than the last it reviewed is not of the PR's reviews",
      at(4, g2 + [tc(3, CH), tc(4), gc(4, 3)]), ("person", f"not of the PR's reviews and answers: fourth conference of {G} at {E}"))
check("an answer given with the second one's review still due is for a person",
      [at(2, s0 + [tc(1)]), at(4, g2 + [tc(3)])], [("person", f"the author answered with the {k} of {G} at {h} still due") for k, h in (("complete review", B), ("third conference", D))])

both = [refused(T), run(T, tests=False, verdict=CH), run(G)]
check("the first complete review refused: the other one is asked for at once, with tests, and the PR goes on with both at once",
      [at(0, [refused(T)]), at(0, [refused(T), run(T, tests=False, verdict=CH)]), at(1, both), at(1, both + [tc(1, CH)]), at(2, both + [tc(1, CH), gc(1, 0)]),
       at(2, both + [tc(1), gc(1, 0, CH), tc(2, CH), gc(2, 1)])],
      [("run", [ask(T, tests=False), ask(G)]), ("run", [ask(G)]), ("run", [ask(T, B, A), ask(G, B, A)]), ("run", [ask(G, B, A)]),
       ("run", [ask(T, C, B, n=2), ask(G, C, B, n=2)]), END(2)])
k0 = [tc(0), run(G, verdict=CH)]
no = lambda who, n, since: refused(who, H[n], H[since], n=n)
check("another one refused is made without tests where the other reviewer made the same one with them, or owes it, which is then not waited for",
      [at(0, [tc(0), refused(G)]), at(1, k0 + [tc(1), no(G, 1, 0)]), at(1, k0 + [no(T, 1, 0)]), at(1, k0 + [no(T, 1, 0), tc(1, CH, tests=False)]),
       at(1, k0 + [no(T, 1, 0), tc(1, CH, tests=False), gc(1, 0)]), at(2, k0 + [no(T, 1, 0), tc(1, CH, tests=False), gc(1, 0)])],
      [("run", [ask(G, tests=False)]), ("run", [ask(G, B, A, tests=False)]), ("run", [ask(T, B, A, tests=False), ask(G, B, A)]), ("run", [ask(G, B, A)]),
       WAIT(1), ("run", [ask(T, C, B, n=2)])])
check("and where the other one neither made it nor owes it, the PR ends there",
      [at(1, s0 + [no(T, 1, 0)]), at(1, s0 + [tc(1), refused(G, B)]), at(2, k0 + [tc(1, CH), no(T, 2, 1)]), at(2, k0 + [tc(1, CH), tc(2), no(G, 2, 0)])],
      [GONE(T, 1, "first conference"), GONE(G, 1, "complete review"), GONE(T, 2, "second conference"), GONE(G, 2, "second conference")])
check("but not for one refused at a head since left, in a PR from before DC (m): it is asked for at the new one, with tests, and ends there only if refused there",
      [at(1, [tc(0, CH), refused(G), tc(1)]), at(1, [tc(0, CH), refused(G), tc(1), refused(G, B)]), at(1, [tc(0, CH), refused(G), tc(1), run(G, B)])],
      [("run", [ask(G, B)]), GONE(G, 1, "complete review"), ("done", B)])
check("one made without tests all the same is for a person",
      [at(1, s0 + [tc(1), refused(G, B), run(G, B, tests=False)]), at(1, s0 + [no(T, 1, 0), tc(1, CH, tests=False)])],
      [("person", f"without tests, and the other reviewer has not the same one with them (RA (f)): {k} at {B}") for k in (f"complete review of {G}", f"first conference of {T}")])
check("in a PR that changes such a script of Redis a refusal calls nobody and ends nothing: a person decides",
      [at(0, [refused(T)], redis=True), at(1, s0 + [no(T, 1, 0)], redis=True), at(1, k0 + [no(T, 1, 0)], redis=True)],
      [("person", f"the {k} at {h} does not count, and is not asked for again: {T}: {ONLY}") for k, h in (("complete review", A), ("first conference", B), ("first conference", B))])
check("and once a person had it made again with tests, the other one waits for its READY as ever",
      [at(0, [refused(T), tc(0, CH)], redis=True), at(1, k0 + [no(T, 1, 0), tc(1, CH)], redis=True)], [WAIT(0), WAIT(1)])
check("one that does not count for another reason is asked for again alone, whatever the stage",
      [at(1, s0 + [lost(T, B, A)]), at(1, s0 + [tc(1), lost(G, B)]), at(3, g2 + [lost(T, D, C, n=3)])],
      [("run", [ask(T, B, A, more=True)]), ("run", [ask(G, B, more=True)]), ("run", [ask(T, D, C, more=True, n=3)])])

def shape(r):
    try: steps.next_step(pr(), [r], []); return "taken"
    except ValueError as e: return str(e).split(":")[0]
check("a run of another shape, or with something that contradicts the rest, is an error, never read as a run",
      [shape(r) for r in ({"who": T}, {**run(T), "x": 1}, set(run(T)), {**run(T, B, A), "round": 5}, {**run(T, B, A), "round": -1}, {**run(T, B, A), "round": True},
       {**run(T), "round": False}, {**run(T), "round": 1}, {**run(T), "reviewed": A}, *({**run(T), k: 1} for k in ("tests", "ran", "redis", "refused", "found")), {k: v for k, v in run(T).items() if k != "redis"},
       run(T, counts="false"), run(T, counts=1), run(T, tests=False, ran=True), run(T, refused=True), run(T, verdict="CONFERIR", found=True), run(T, verdict=None, found=True),
       run(T, verdict=CH, found=False), lost(T, refused=1))],
      ["a run of another shape"] * 23)
check("a run cut with nothing found, whose verdict is CHANGES for that, is asked for again, or read by a person",
      [step(pr(), [run(T), lost(G, verdict=CH)]), step(pr(), [run(T), lost(G, verdict=CH, counts=None)])],
      [("run", [ask(G, more=True)]), ("person", f"whether it counts is read in its text: complete review of {G} at {A}")])
check("and one that a person has to read is not", shape(run(T, counts=None, verdict="CONFERIR")), "taken")

def answer_shape(a):
    try: steps.next_step(pr(B), one, [a])
    except ValueError as e: return str(e).partition(":")[0]
    return "taken"
check("an answer of another shape, or one that says files changed between a head and itself, is refused",
      [answer_shape(a) for a in (answer(A, B, 1), answer(A, A, True), {"reviewed": A, "head": B}, {**answer(A, B), "id": 3}, ("reviewed", "head", "changed"), answer(A, B))],
      ["an answer of another shape"] * 5 + ["taken"])
BAD = (None, 123, [], b"a" * 40, "", "a" * 39, "a" * 41, "A" * 40, A + "\n")   # none is a commit
check("so is a run or an answer whose heads are not commits, and a run whose reviewer is not a name or whose verdict is no verdict",
      [shape(run(T, h)) for h in BAD] + [shape(run(T, B, h)) for h in BAD[1:]] + [shape({**run(w), "who": w}) for w in (None, 123, [])]
      + [shape(lost(T, verdict=v)) for v in (123, "", "ready", [])] + [answer_shape(answer(h, B)) for h in BAD] + [answer_shape(answer(A, h)) for h in BAD],
      ["a run of another shape"] * 24 + ["an answer of another shape"] * 18)

print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
