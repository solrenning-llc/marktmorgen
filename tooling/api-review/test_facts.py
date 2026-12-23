#!/usr/bin/env python3
"""The tests of facts.py: a run's record and a PR's comments, and what next_step gets of them."""
import os, sys

sys.dont_write_bytecode = True   # nothing is left beside the program
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import facts, steps

CHECKS, FAILED = 0, 0
A, B, C = (x * 40 for x in "abc")
T = steps.REVIEWERS[0]


def check(name, got, expected):
    global CHECKS, FAILED
    CHECKS += 1
    if got != expected: FAILED += 1; print(f"FAIL {name}\n  expected {expected!r}\n  got      {got!r}")


def record(**kw):
    return {"model": T, "head": A, "conference": False, "tests": [{}], "not_counted": [], "verdict": "READY", "answer": "x",
            "numbers": full(0, 0), "ended": "natural", "why": None, **kw}
def fact(**kw):
    return {"who": T, "round": 0, "head": A, "reviewed": None, "tests": True, "ran": True, "redis": False, "counts": True, "verdict": "READY",
            "refused": False, "found": False, **kw}
def full(findings, before): return {"ACHADOS": findings, "PREEXISTENTES": before}
def numbers(n, opened=1): return {"ABERTOS": opened, "INDEFINIDOS": n, "NOVOS": 0, "FORA": 0}

check("a complete review that counts", facts.run_facts(record()), fact())
check("and next_step takes its facts", steps.next_step({"number": 1, "open": True, "draft": False, "base": "main", "head": A, "ci": "green", "redis": False},
      [facts.run_facts(record(model=m)) for m in steps.REVIEWERS], []), ("done", A))
check("CHANGES has a finding", facts.run_facts(record(verdict="CHANGES", numbers=full(2, 0))), fact(verdict="CHANGES", found=True))
check("so has READY with a defect that already was in the base", facts.run_facts(record(numbers=full(0, 1))), fact(found=True))
check("one that only read the code, and one that could run tests and ran none", [facts.run_facts(record(tests=t)) for t in (None, [])],
      [fact(tests=False, ran=False), fact(ran=False)])
check("a run that does not count, by its record", facts.run_facts(record(verdict="CONFERIR", not_counted=["x"])),
      fact(verdict="CONFERIR", counts=False))
stopped = {"ended": "stopped", "verdict": None, "not_counted": ["parada"], "answer": None, "numbers": None}
check("a run with no answer found nothing, and an answer without its closing lines may have",
      [facts.run_facts(record(**{**stopped, "why": "x", "answer": a}))["found"] for a in (None, "half of it")], [False, True])
check("CHANGES out of form has a finding, whatever its numbers say", facts.run_facts(record(verdict="CHANGES", not_counted=["x"]))["found"], True)
check("the provider's refusal, and another 403, which is not one",
      [facts.run_facts(record(**stopped, why=f'Permanent: API error in the stream: {{"code": 403, "message": "{m}"}}'))["refused"]
       for m in ("This content was flagged for possible cybersecurity risk.", "Key limit exceeded (daily limit).")], [True, False])
check("the words of a refusal in a run that was not stopped are not one",
      facts.run_facts(record(why="flagged for possible"))["refused"], False)
conf = {"conference": True, "verdict": "CHANGES", "head": B}
check("a conference counts, with its round and the head reviewed", facts.run_facts(record(**conf, numbers=numbers(0)), 2, A),
      fact(round=2, head=B, reviewed=A, verdict="CHANGES", found=True))
check("a READY one found nothing", facts.run_facts(record(**{**conf, "verdict": "READY"}, numbers=numbers(0, 0)), 1, A),
      fact(round=1, head=B, reviewed=A))
check("one with something INDEFINIDO: its text says whether it counts", facts.run_facts(record(**conf, numbers=numbers(1)), 1, A)["counts"], None)
check("unless its record already says that it does not", facts.run_facts(record(**conf, numbers=numbers(1), not_counted=["x"]), 1, A)["counts"], False)
def test(path="scripts/test_x_redis.py", tree="head", args=(), files=(), steps=({"step": "s", "code": 0, "limit": None},)):
    return {"path": path, "tree": tree, "args": list(args), "files": list(files), "steps": list(steps)}
X, Y = "scripts/test_x_redis.py", "scripts/test_y_redis.py"
def redis(tests, owed=(X,)): return facts.run_facts(record(tests=tests), owed=owed)["redis"]
check("a run that ran each test of Redis that its PR owes, among others and though one failed",
      [redis([test("tests/a.test.ts"), test()]), redis([test(Y, steps=[{"step": "s", "code": 1, "limit": None}]), test()], (X, Y))], [True, True])
check("one that left one out, that owes none, or that ran none or could not", [redis([test()], (X, Y)), redis([test()], ()), redis([]), redis(None)], [False] * 4)
STEP = {"step": "s", "code": None, "limit": None}
check("one of another copy, with an argument, with a file put in it, stopped by a limit in any step, or that never started is not that test",
      [redis([t]) for t in (test(tree="base"), test(args=["a"]), test(files=[{"path": "x"}]), test(steps=[{**STEP, "limit": "time"}, STEP]), test(steps=[STEP, {**STEP, "limit": "time"}]), test(steps=()))], [False] * 6)
check("but it may be run again as it is", redis([test(files=[{"path": "x"}]), test()]), True)
check("and next_step takes it, in a PR that changes such a script",
      [steps.next_step({"open": True, "draft": False, "base": "main", "head": A, "ci": "green", "redis": True},
       [facts.run_facts(record(model=m, tests=t), owed=(X,)) for m in steps.REVIEWERS], [])[0] for t in ([test()], [test(Y)])], ["done", "person"])
def other(*a):
    try: facts.run_facts(*a); return "taken"
    except ValueError as e: return str(e)
check("a record of the other kind of run is an error", [other(record(), 1), other(record(), 0, A), other(record(**conf), 0), other(record(**conf), 1), other(record(**conf), 0, A)],
      ["the record is of the other kind of run"] * 5)

ME = "author"
def line(n, a, b): return f"Author's answer, round {n}, from the reviewed head {a} to the head {b}"
def comment(body, id=1, login=ME, role="OWNER", edited=False):
    return {"id": id, "user": {"login": login}, "author_association": role, "body": body, "created_at": "1", "updated_at": "2" if edited else "1"}
def read(*comments): return facts.answers(comments, ME)
one, two = line(1, A, B) + "\n\nA1: fixed.", line(2, B, C) + " \r\nA2: fixed."
check("the answers, in order, whole, among other comments",
      read(comment("fila #1"), comment(one, 2), comment(None, 3), comment(two, 4), comment(f"READY\n{line(3, A, B)}", 5)),
      ([{"reviewed": A, "head": B, "id": 2, "text": one}, {"reviewed": B, "head": C, "id": 4, "text": two}], None))
check("none", read(), ([], None))
check("never one of another account, or of one that does not work in the repository",
      read(comment(one, login="x"), comment(one, role="CONTRIBUTOR"), comment(one, role="NONE"), comment("Author's answer", login="x")), ([], None))
check("each account that works in it", [len(read(comment(one, role=r))[0]) for r in ("OWNER", "MEMBER", "COLLABORATOR")], [1] * 3)
almost = (one.replace(", round", " round"), one.replace("answer", "response"), "**" + one, one.replace("Author's", "Author’s"),
          one.replace(B, B[:10]), line(1, A, B) + ".", "Author's reply (DC (h), round 1 of 2)")
check("a first line that is almost one: a person", [read(comment(b)) for b in almost], [(None, "comment 1 begins almost as an answer of the author")] * len(almost))
check("a text about the author's answer is not one", read(comment(f"READY: the author's answer holds\n{one}")), ([], None))
check("a round twice, or skipped: a person", [read(comment(one), comment(one, 2)), read(comment(two))],
      [(None, "comment 2 is the answer of round 1, after 1"), (None, "comment 1 is the answer of round 2, after 0")])
check("an answer that was edited: a person", read(comment(one, edited=True)), (None, "comment 1, an answer of the author, was edited"))
check("another comment that was edited changes nothing", read(comment("fila", edited=True)), ([], None))

print(f"{FAILED} of {CHECKS} checks failing." if FAILED else f"{CHECKS} checks, all passing.")
sys.exit(1 if FAILED else 0)
