"""Run POLL_VOTE_SWAP verbatim against dedicated, disposable loopback CI Redis.

No application credentials, provider requests or production configuration are read.
Run with MARKTMORGEN_REDIS_INTEGRATION=1 and a disposable Redis on port 16379.
"""
import os
from pathlib import Path
import re
import uuid
from test_form_opportunity_redis import Redis


def main():
    if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
        raise RuntimeError("Run only against dedicated CI Redis on loopback port 16379")
    root = Path(__file__).resolve().parents[1]
    source = (root / "lib/community-polls.ts").read_text(encoding="utf-8")
    found = re.search(r"export const POLL_VOTE_SWAP = `([^`]+)`;", source)
    if not found or "${" in found.group(1):
        raise RuntimeError("Expected a static application script POLL_VOTE_SWAP")
    swap = found.group(1)
    base = "marktmorgen:integration:poll:" + uuid.uuid4().hex
    keys = [base + suffix for suffix in (":votes", ":tally", ":trace")]
    redis = Redis()
    who, trace = "synthetic-member", "v:synthetic-post"

    def cast(expected, next_vote, move, ends, *deltas):
        return redis.command("EVAL", swap, 3, *keys, who, expected, next_vote, trace, move, ends, *deltas)

    def state():
        return [redis.command("HGETALL", keys[0]), redis.command("HGETALL", keys[1]), redis.command("SMEMBERS", keys[2])]

    try:
        assert redis.command("PING") == "PONG"
        # Zero is the close, never a tally field: deltas begin at ARGV[7].
        assert cast("", "1,12", 1, 0, 1, 1, 12, 1) == 1
        assert redis.command("HGET", keys[0], who) == "1,12"
        assert redis.command("HGET", keys[1], "1") == "1"
        assert redis.command("HGET", keys[1], "12") == "1"
        assert redis.command("HKEYS", keys[1]) == ["1", "12"]
        assert redis.command("SISMEMBER", keys[2], trace) == 1
        print("PASS: no close; multiple option/delta pairs begin at ARGV[7]")

        ahead = int(redis.command("TIME")[0]) + 3600
        assert cast("1,12", "2", 0, ahead, 1, -1, 12, -1, 2, 1) == 1
        assert redis.command("HGET", keys[0], who) == "2"
        assert [redis.command("HGET", keys[1], str(n)) for n in (1, 12, 2)] == ["0", "0", "1"]
        assert redis.command("HEXISTS", keys[1], ahead) == 0
        saved = state()
        assert cast("stale", "1", 0, ahead, 2, -1, 1, 1) == 0
        assert state() == saved
        print("PASS: future close allows a change; stale record writes nothing")

        past = int(redis.command("TIME")[0]) - 60
        assert cast("2", "1", 0, past, 2, -1, 1, 1) == 3
        assert state() == saved
        # Even a stale expected record answers closed first and writes nothing.
        assert cast("stale", "1", 0, past, 1, 1) == 3
        assert state() == saved
        print("PASS: past close refuses without changing vote, tally or trace")

        # Check the actual script in the very second read from Redis. If the
        # second turns between commands, retry instead of accepting a past-close
        # case as proof of equality. No script text or clock is substituted.
        for _ in range(20):
            redis.command("DEL", *keys)
            second = int(redis.command("TIME")[0])
            answer = cast("", "1", 1, second, 1, 1)
            after = int(redis.command("TIME")[0])
            if after != second:
                continue
            assert answer == 3, ("exact close", second, answer)
            assert state() == [[], [], []]
            break
        else:
            raise AssertionError("Could not observe an exact closing second")
        print("PASS: the exact closing second refuses with no keys created")

        assert cast("", "1", 1, 0, 1, 1) == 1
        assert cast("1", "", -1, 0, 1, -1) == 2
        assert redis.command("HGET", keys[0], who) is None
        assert redis.command("HGET", keys[1], "1") == "0"
        assert redis.command("SMEMBERS", keys[2]) == []
        print("PASS: take-back removes the trace and decrements only its option")
    finally:
        redis.command("DEL", *keys)
        redis.close()


if __name__ == "__main__":
    main()
