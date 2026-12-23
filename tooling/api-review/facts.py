#!/usr/bin/env python3
"""What next_step (steps.py) needs to know of a PR, read from what is kept of it: a run's record, as review.py wrote it
(run_record), and the author's answers, as the PR's comments hold them. It sends nothing and writes nothing.

An answer of the author (DC (h)) is one comment that answers every reviewer at once, whose first line is exactly

    Author's answer, round N, from the reviewed head <40 characters> to the head <40 characters>
"""
import re

FIRST_LINE = re.compile(r"Author's answer, round ([1-9]), from the reviewed head ([0-9a-f]{40}) to the head ([0-9a-f]{40})")
NEAR = re.compile(r"\W*author\W*s?\W+(answer|response|reply)\b", re.I)   # a first line that means to be that one
WRITERS = ("OWNER", "MEMBER", "COLLABORATOR")   # who works in the repository, as GitHub says it of a comment
FLAGGED = "flagged for possible"                # how the provider says that its filter refused a request (RA (f))


def run_facts(record, round=0, reviewed=None, owed=()):
    """One run as next_step takes it, from its record, its round, for a conference the head reviewed, and the tests of
    Redis that its PR owes (owed: redis_tests, serve.py), each of which it ran when redis is True. counts is what
    the record says of RA (c). A conference that has something INDEFINIDO may have left its Part B unfinished, which only
    its text says, so its counts is None: a person reads it. A complete review with CHANGES that names something it did
    not check does not count either, and its record does not say so: whoever answers it reads that. found is what its
    closing numbers say, a defect that already was in the base included; an answer without them may say anything, so it
    is taken as one with a finding."""
    if record["conference"] != (round > 0) or record["conference"] != (reviewed is not None):
        raise ValueError("the record is of the other kind of run")
    counts = not record["not_counted"]
    numbers = record["numbers"]
    if counts and record["conference"] and numbers["INDEFINIDOS"]: counts = None
    return {"who": record["model"], "round": round, "head": record["head"], "reviewed": reviewed,
            "tests": record["tests"] is not None, "ran": bool(record["tests"]), "counts": counts,
            "redis": bool(owed) and all(any(t["path"] == p and as_owed(t) for t in record["tests"] or ()) for p in owed),
            "verdict": record["verdict"], "refused": record["ended"] == "stopped" and FLAGGED in record["why"],
            "found": record["verdict"] == "CHANGES" or (any(numbers.values()) if numbers else record["answer"] is not None)}


def as_owed(test):
    """Whether a test of a run (TestRuns, review.py) is one of the head as it is, whole: no argument, no file written or
    copied into it, and no step that a limit stopped. Its exit code is the reviewer's to tell of, as of any other test."""
    return test["tree"] == "head" and not test["args"] and not test["files"] and bool(test["steps"]) \
        and not any(s["limit"] for s in test["steps"])


def answers(comments, author):
    """(the author's answers, None), from the PR's comments, in order, as GitHub gives them: each a dict with the head it
    answers (reviewed), the head it leaves (head), its comment's number (id) and its text; or (None, why a person looks):
    a first line that is almost that one, a round out of order, or an answer edited, which may not be the one a
    conference read. A comment of another account is never an answer, nor one of an account that does not work in the
    repository: anyone may write on a public PR."""
    found = []
    for c in comments:
        if (c["user"] or {}).get("login") != author or c["author_association"] not in WRITERS: continue
        text = c["body"] or ""
        line = text.lstrip().partition("\n")[0].rstrip()
        m = FIRST_LINE.fullmatch(line)
        if m is None:
            if NEAR.match(line): return None, f"comment {c['id']} begins almost as an answer of the author"
            continue
        if int(m[1]) != len(found) + 1: return None, f"comment {c['id']} is the answer of round {m[1]}, after {len(found)}"
        if c["updated_at"] != c["created_at"]: return None, f"comment {c['id']}, an answer of the author, was edited"
        found.append({"reviewed": m[2], "head": m[3], "id": c["id"], "text": text})
    return found, None
