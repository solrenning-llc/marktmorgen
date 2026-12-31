"""Exercise the actual host claim Lua (lib/host-claims.ts) against disposable local CI Redis.

No application credentials or production host configuration are read.
"""
import concurrent.futures
import os
from pathlib import Path
import re
import uuid
from test_form_opportunity_redis import Redis

HOUR = 3_600_000
DAY = 24 * HOUR


def main():
    if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
        raise RuntimeError("Run only against dedicated CI Redis on loopback port 16379")
    root = Path(__file__).resolve().parents[1]
    source = (root / "lib/host-claims.ts").read_text(encoding="utf-8")
    scripts = []
    for name in ["CLAIM_HOST_TIMES", "CONFIRM_HOST_CLAIM"]:
        match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
        if not match or "${" in match.group(1):
            raise RuntimeError("Expected one static script " + name)
        scripts.append(match.group(1))
    script, confirming = scripts
    prefix = "marktmorgen:integration:host-claims:" + uuid.uuid4().hex + ":"
    keys = [prefix + name for name in ["a", "b", "c", "d", "e", "f", "g", "h"]]
    redis = Redis()
    now = 1_900_000_000_000
    day = (now, now + DAY)

    def claim(client, hosts, start, end, claim_id, hold=0, gap=0, cap=10, at=now, own=""):
        args = [at, start, end, claim_id, hold, "calls1:prod1", own]
        for _ in hosts:
            args += [gap, day[0], day[1], cap]
        reply = client.command("EVAL", script, len(hosts), *hosts, *args)
        return reply[0]

    def confirm(client, host, claim_id, value, keep):
        return client.command("EVAL", confirming, 1, host, claim_id, value, keep)

    def race(work, count=64):
        def one(index):
            client = Redis()
            try:
                return work(client, index)
            finally:
                client.close()
        with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
            return list(pool.map(one, range(count)))

    try:
        assert redis.command("PING") == "PONG"
        start = now + 2 * HOUR
        results = race(lambda client, i: claim(client, [keys[0]], start, start + HOUR, "k%024x" % i, hold=now + HOUR))
        assert results.count(1) == 1 and results.count(-1) == 63, results
        assert redis.command("HLEN", keys[0]) == 1
        print("PASS: 64 concurrent holds of one host's hour leave exactly one claim")

        assert claim(redis, [keys[1]], start, start + HOUR, "k" + "1" * 24) == 1
        assert claim(redis, [keys[1]], start + HOUR + 5 * 60_000, start + 2 * HOUR, "k" + "2" * 24, gap=10 * 60_000) == -1
        assert claim(redis, [keys[1]], start + HOUR + 5 * 60_000, start + 2 * HOUR, "k" + "2" * 24, gap=0) == 1
        print("PASS: a host's gap between calls is enforced atomically")

        assert claim(redis, [keys[2]], start, start + HOUR, "k" + "3" * 24) == 1
        before = redis.command("HGETALL", keys[3])
        assert claim(redis, [keys[3], keys[2]], start + 30 * 60_000, start + 90 * 60_000, "k" + "4" * 24) == -1
        assert redis.command("HGETALL", keys[3]) == before == []
        print("PASS: a collective claim takes every host's time or none")

        for i in range(2):
            assert claim(redis, [keys[4]], start + i * 2 * HOUR, start + i * 2 * HOUR + HOUR, "k%024x" % (100 + i), cap=2) == 1
        assert claim(redis, [keys[4]], start + 5 * HOUR, start + 6 * HOUR, "k%024x" % 102, cap=2) == -2
        assert redis.command("HLEN", keys[4]) == 2
        print("PASS: the host's daily cap refuses the next team call without writing")

        assert claim(redis, [keys[5]], start, start + HOUR, "k" + "5" * 24, hold=now + 60_000) == 1
        assert claim(redis, [keys[5]], start, start + HOUR, "k" + "6" * 24, at=now + 120_000) == 1
        assert redis.command("HKEYS", keys[5]) == ["k" + "6" * 24]
        assert claim(redis, [keys[5]], start + 30 * 60_000, start + 90 * 60_000, "k" + "6" * 24, at=now + 120_000) == 1
        assert redis.command("HGET", keys[5], "k" + "6" * 24).startswith(str(start + 30 * 60_000) + "|")
        assert 0 < redis.command("PTTL", keys[5]) <= start + 90 * 60_000 - now - 120_000 + 2 * DAY
        print("PASS: an expired hold gives its time back; a booking moves onto its own time; the list expires")

        # A move takes the new time under an id of its own, beside the claims that the booking has (lib/calls.ts moveClaimId).
        first, moved, other = ("k" + letter * 24 for letter in "def")
        redis.command("DEL", keys[5], keys[6])
        both = [keys[5], keys[6]]
        assert claim(redis, both, start, start + HOUR, first, cap=1) == 1
        half = (start + HOUR // 2, start + HOUR + HOUR // 2)
        assert claim(redis, both, *half, moved, hold=now + HOUR) == -1
        assert claim(redis, both, *half, moved, hold=now + HOUR, own=other) == -1
        assert claim(redis, both, start + 3 * HOUR, start + 4 * HOUR, moved, hold=now + HOUR, cap=1) == -2
        assert [redis.command("HLEN", key) for key in both] == [1, 1]
        assert claim(redis, both, *half, moved, hold=now + HOUR, gap=10 * 60_000, cap=1, own=other + "," + first) == 1
        for key in both:
            assert sorted(redis.command("HKEYS", key)) == [first, moved]
            assert redis.command("HGET", key, first).split("|")[2] == "0"
        assert claim(redis, [keys[6]], start + 3 * HOUR, start + 4 * HOUR, other) == 1
        assert claim(redis, both, start + 3 * HOUR, start + 4 * HOUR, "k" + "1" * 24, own=first + "," + moved) == -1
        assert redis.command("HLEN", keys[5]) == 2
        redis.command("DEL", *both)
        print("PASS: a booking's own claims never refuse its move nor count for the day, stay until let go, and another's still refuses it")

        # An entry with an empty name, or one named like two ids, is nobody's own: its time stays taken.
        for odd in ("", first + "," + other):
            redis.command("HSET", keys[5], odd, f"{start}|{start + HOUR}|0|calls1:prod1")
            for own in ("", first + "," + other, ",,"):
                assert claim(redis, [keys[5]], start, start + HOUR, moved, own=own) == -1, (odd, own)
            redis.command("DEL", keys[5])
        print("PASS: an entry with an empty name, or one named like two ids, keeps its time taken")

        assert claim(redis, [keys[3]], start + 4 * HOUR, start + 5 * HOUR, "k" + "a" * 24) == 1
        assert claim(redis, [keys[3]], start + 4 * HOUR, start + 5 * HOUR, "k" + "a" * 24, hold=now + 60_000) == 1
        assert redis.command("HGET", keys[3], "k" + "a" * 24).split("|")[2] == "0"
        print("PASS: a hold written over the same claim kept for good never downgrades it")

        pairs = [(keys[6], keys[7]), (keys[7], keys[6])]
        results = race(lambda client, i: claim(client, list(pairs[i % 2]), start, start + HOUR, "k%024x" % (500 + i)), 32)
        assert results.count(1) == 1, results
        assert redis.command("HLEN", keys[6]) == 1 and redis.command("HLEN", keys[7]) == 1
        assert redis.command("HKEYS", keys[6]) == redis.command("HKEYS", keys[7])
        print("PASS: racing collective claims over shared hosts never double-book either host")

        redis.command("DEL", keys[0])
        redis.command("SET", keys[0], "wrong-type")
        assert claim(redis, [keys[0]], start, start + HOUR, "k" + "7" * 24) == -3
        assert redis.command("GET", keys[0]) == "wrong-type"
        redis.command("HSET", keys[1], "corrupt", "not-a-claim")
        held = redis.command("HLEN", keys[1])
        assert claim(redis, [keys[1]], start + 10 * HOUR, start + 11 * HOUR, "k" + "8" * 24) == -3
        assert redis.command("HLEN", keys[1]) == held
        assert claim(redis, [keys[2]], start + HOUR, start, "k" + "9" * 24) == -3
        kept = redis.command("HGETALL", keys[2])
        for odd in [dict(at="soon"), dict(start="soon"), dict(end="soon"), dict(hold="soon"), dict(claim_id=""), dict(end=start)]:
            whole = dict(start=start, end=start + HOUR, claim_id="k" + "c" * 24)
            assert claim(redis, [keys[2]], **{**whole, **odd}) == -3, odd
        whole = [now, start, start + HOUR, "k" + "c" * 24, 0, "calls1:prod1", "", 0, day[0], day[1], 10]
        for args in [whole[:-1], whole[:6] + whole[7:]]:
            assert redis.command("EVAL", script, 1, keys[2], *args) == [-3, 0], args
        assert redis.command("EVAL", script, 0, *whole[:7]) == [-3, 0]
        assert redis.command("HGETALL", keys[2]) == kept
        print("PASS: malformed claims, wrong-type storage and an inverted time refuse without writes")

        # A paid claim kept for good (lib/host-claims.ts confirmClaim): many bookings of one host confirmed at once.
        for before in [None, 60_000, -1, 60 * DAY]:
            redis.command("DEL", keys[0])
            if before is not None:
                redis.command("HSET", keys[0], "old", f"{start}|{start + HOUR}|0|calls1:prod1")
                if before > 0:
                    redis.command("PEXPIRE", keys[0], before)
            results = race(lambda client, i: confirm(client, keys[0], "k%024x" % i, f"{start}|{start + HOUR}|0|calls1:prod{i}", (1 + i * 7 % 32) * DAY), 32)
            assert results == [1] * 32, results
            assert redis.command("HLEN", keys[0]) == (32 if before is None else 33)
            longest = max(32 * DAY, before or 0)
            assert longest - 60_000 < redis.command("PTTL", keys[0]) <= longest, before
        print("PASS: 32 paid claims kept at once last as long as the one that needs it longest, and never cut a longer list short")

        assert confirm(redis, keys[0], "k" + "b" * 24, "first", DAY) == 1
        assert confirm(redis, keys[0], "k" + "b" * 24, "paid", DAY) == 1
        assert redis.command("HGET", keys[0], "k" + "b" * 24) == "paid"
        assert redis.command("HLEN", keys[0]) == 34
        print("PASS: kept again, a paid claim is written over, once")

        for i in range(200):
            redis.command("HSET", keys[4], "old", "x")
            redis.command("PEXPIRE", keys[4], 1)
            assert confirm(redis, keys[4], "k" + "c" * 24, "paid", DAY) == 1
            assert redis.command("HGET", keys[4], "k" + "c" * 24) == "paid"
            assert redis.command("PTTL", keys[4]) > DAY - 60_000
            redis.command("DEL", keys[4])
        print("PASS: a paid claim kept on a list that ends at that moment is there, for as long as it needs")

        redis.command("DEL", keys[0])
        redis.command("SET", keys[0], "wrong-type")
        try:
            confirm(redis, keys[0], "k" + "d" * 24, "paid", DAY)
        except RuntimeError as error:
            assert "WRONGTYPE" in str(error), error
        else:
            raise AssertionError("a wrong-type key was taken for a kept claim")
        assert redis.command("GET", keys[0]) == "wrong-type" and redis.command("PTTL", keys[0]) == -1
        print("PASS: over a wrong-type key a paid claim is not taken for kept, and nothing is written")
    finally:
        assert all(key.startswith(prefix) for key in keys)
        redis.command("DEL", *keys)
        redis.close()


if __name__ == "__main__":
    main()
