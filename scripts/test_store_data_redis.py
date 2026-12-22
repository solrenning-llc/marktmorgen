"""Exercise the actual data room Lua (lib/store-data.ts, TAKE_DATA), and the receipt number script built on it
(lib/receipt-number.ts, RECEIPT_NUMBER), against disposable local CI Redis.
No application credentials or production host configuration are read.
"""
import concurrent.futures
import os
from pathlib import Path
import re
import uuid
from test_form_opportunity_redis import Redis as Plain


class Redis(Plain):
    """Every connection of this test. While pinger is set, another client sends a PING right after each INFO
    commandstats this connection sends is answered: a count taken outside a transaction takes it in, and one taken in
    MULTI/EXEC, which answers QUEUED there, does not (#5856 A1 of GPT-6.1 Terra)."""

    pinger = None

    def command(self, *args):
        reply = super().command(*args)
        if Redis.pinger is not None and [str(a).lower() for a in args[:2]] == ["info", "commandstats"]:
            assert Redis.pinger.command("PING") == "PONG"
        return reply


def script(path, name):
    source = Path(path).read_text(encoding="utf-8")
    match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
    if not match or "${" in match.group(1):
        raise RuntimeError("Expected static application script " + name)
    return match.group(1)


def receipt_script(root, take_data):
    """RECEIPT_NUMBER as lib/receipt-number.ts builds it: TAKE_DATA and the slot's name put in, nothing else."""
    source = (root / "lib/receipt-number.ts").read_text(encoding="utf-8")
    match = re.search(r"export const RECEIPT_NUMBER = `([^`]+)`;", source)
    slot = re.search(r'export const RECEIPT_SLOT = "([a-z]+)";', source)
    if not match or not slot or "\\" in match.group(1):
        raise RuntimeError("Expected application script RECEIPT_NUMBER")
    body = match.group(1).replace("${TAKE_DATA}", take_data).replace("${RECEIPT_SLOT}", slot.group(1))
    if "${" in body:
        raise RuntimeError("RECEIPT_NUMBER puts in something this test does not")
    return body


def receipt_ceiling(root):
    """RECEIPT_NUMBER_COMMANDS, read from the code it is written in."""
    own = re.search(r"export const RECEIPT_NUMBER_COMMANDS = (\d+) \+ DATA_EXPIRED_COMMANDS;", (root / "lib/receipt-number.ts").read_text(encoding="utf-8"))
    expired = re.search(r"export const DATA_EXPIRED_COMMANDS = (\d+);", (root / "lib/store-data.ts").read_text(encoding="utf-8"))
    if not own or not expired:
        raise RuntimeError("Expected RECEIPT_NUMBER_COMMANDS = n + DATA_EXPIRED_COMMANDS")
    return int(own.group(1)) + int(expired.group(1))


def main():
    if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
        raise RuntimeError("Run only against dedicated CI Redis on loopback port 16379")
    root = Path(__file__).resolve().parents[1]
    take_data = script(root / "lib/store-data.ts", "TAKE_DATA")
    room = "marktmorgen:integration:data:" + uuid.uuid4().hex
    numbers = "marktmorgen:integration:rcpt:n:" + uuid.uuid4().hex
    counter = "marktmorgen:integration:rcpt:seq:" + uuid.uuid4().hex
    redis = Redis()

    def take_command(limit, *triples, always=False, give=False, month="2026-10"):
        flat = [str(part) for triple in triples for part in triple]
        return ("EVAL", take_data, 1, room, limit, "2" if give else "1" if always else "0", month, *flat)

    def take(client, limit, *triples, **how):
        return client.command(*take_command(limit, *triples, **how))

    def measured(*command, between=None):
        """One command's reply and the commands Redis ran for it, its Lua calls included, from INFO commandstats.

        INFO commandstats counts every client's commands, and the CI service's health check sends a PING every 5
        seconds, which landed between two counts and failed a ceiling by one (#5832). MULTI/EXEC runs the two counts
        and the command with no other client between them. The first INFO ends after its own count, so exactly one
        of the two enters the difference and is taken off; an INFO the command itself runs stays counted (#5833 A1 of
        GPT-6.1 Terra and A4 of Gemini 4 Neon). It runs on a connection of its own, closed after it, so an error in it
        (a transaction left open, a reply left unread, an EXEC of unknown fate) never reaches the connection the test
        goes on with (#5833 A3 and A7 of Gemini 4 Neon, A6 and N3 of GPT-6.1 Terra). between, if given, gets that connection after the first count is queued, while another client could
        send (#5833 A2 of GPT-6.1 Terra and A5 of Gemini 4 Neon).
        """
        own = Redis()
        try:
            assert own.command("MULTI") == "OK"
            assert own.command("INFO", "commandstats") == "QUEUED"
            if between:
                between(own)
            for queued in (command, ("INFO", "commandstats")):
                assert own.command(*queued) == "QUEUED", queued
            before, reply, after = own.command("EXEC")
        finally:
            own.close()

        def count(stats):
            return {name: int(n) for name, n in re.findall(r"^cmdstat_([^:]+):calls=(\d+)", stats, re.M)}

        first, last = count(before), count(after)
        delta = {name: last.get(name, 0) - first.get(name, 0) for name in first.keys() | last.keys()}
        assert delta.get("info", 0) >= 1, delta
        delta["info"] -= 1
        assert all(n >= 0 for n in delta.values()), delta
        return reply, sum(delta.values())

    def total():
        return int(redis.command("HGET", room, "#") or 0)

    try:
        assert redis.command("PING") == "PONG"
        # The measurement itself (#5833): another client's PINGs during it are not counted, also one sent right after
        # each count is answered (#5856 A1 of GPT-6.1 Terra), a command's own INFO is, and an error inside it, before
        # EXEC or in it, is raised and leaves this connection as it was.
        other = Plain()
        Redis.pinger = other
        try:
            def pings(_own):
                for _ in range(3):
                    assert other.command("PING") == "PONG"

            assert measured("GET", room, between=pings) == (None, 1)
            assert measured("EVAL", "redis.call('INFO', 'commandstats') return 1", 0, between=pings) == (1, 2)
        finally:
            Redis.pinger = None
            other.close()

        def in_step():
            assert redis.command("SET", room, "x") == "OK" and redis.command("DEL", room) == 1

        try:
            measured("GET", room, between=lambda own: own.command("NOT-A-COMMAND"))
            raise AssertionError("an error before EXEC was not raised")
        except RuntimeError as error:
            assert "NOT-A-COMMAND" in str(error), error
        in_step()
        try:
            measured("EVAL", "return redis.error_reply('measured failure')", 0)
            raise AssertionError("an error inside EXEC was not raised")
        except RuntimeError as error:
            assert str(error) == "measured failure", error
        in_step()
        print("PASS: the measurement counts the command and its Lua calls, and an error in it leaves no trace")

        # A slot's own field counts 64 bytes while it is there.
        assert take(redis, 1_000, ("s", "p:one", 400)) == [1, 464]
        assert take(redis, 1_000, ("a", "p:one", 100)) == [1, 564]
        assert take(redis, 1_000, ("s", "p:two", 600)) == [0, 564]
        assert redis.command("HEXISTS", room, "p:two") == 0 and total() == 564
        print("PASS: a write is taken while it fits, and one past the room writes nothing")

        assert take(redis, 1_000, ("s", "p:one", 0)) == [1, 0]
        assert redis.command("HEXISTS", room, "p:one") == 0
        assert take(redis, 10, ("a", "p:gone", -500)) == [1, 0]
        assert redis.command("HEXISTS", room, "p:gone") == 0
        print("PASS: shrinking or deleting is always taken, and never below nothing")

        assert take(redis, 100, ("s", "o", 5_000), always=True) == [1, 5_064]
        assert take(redis, 100, ("a", "p:x", 1)) == [0, 5_064]
        assert take(redis, 100, ("a", "o", -64)) == [1, 5_000]
        print("PASS: what is taken always passes the room, and nothing else does after it")

        redis.command("DEL", room)
        # A give-back ("2") on a room that is not there writes nothing: one that lands after the store's erasure must
        # never recreate its key (Codex L, 20/11). On a live room it shrinks as before.
        assert take(redis, 10, ("a", "p:gone", -500), give=True) == [1, 0]
        assert take(redis, 10, ("s", "p:gone", 0), give=True) == [1, 0]
        assert redis.command("EXISTS", room) == 0
        assert take(redis, 1_000, ("s", "p:one", 400)) == [1, 464]
        assert take(redis, 1_000, ("a", "p:one", -100), give=True) == [1, 364]
        assert take(redis, 1_000, ("a", "p:one", -300), give=True) == [1, 0]
        assert redis.command("EXISTS", room) == 1 and total() == 0
        print("PASS: a give-back never recreates a room that is not there, and still shrinks a live one")

        redis.command("DEL", room)
        # Two changes: all or nothing.
        assert take(redis, 1_000, ("s", "a", 300), ("s", "b", 600)) == [0, 0]
        assert redis.command("HLEN", room) <= 1
        assert take(redis, 1_000, ("s", "a", 300), ("s", "b", 500)) == [1, 928]
        print("PASS: several slots at once are taken whole or not at all")

        redis.command("DEL", room)
        assert take(redis, 10_000, ("a", "~2026-11", 1_000), month="2026-10") == [1, 1_064]
        assert take(redis, 10_000, ("a", "~2026-12", 500), month="2026-10") == [1, 1_628]
        assert redis.command("HGET", room, "~") == "2026-11,2026-12"
        # December comes: November's records have expired by themselves and come off.
        assert take(redis, 10_000, ("a", "p:new", 10), month="2026-12") == [1, 1_628 - 1_064 + 74]
        assert redis.command("HEXISTS", room, "~2026-11") == 0
        assert redis.command("HGET", room, "~") == "2026-12"
        print("PASS: what expires by itself comes off the room once its month is over")

        redis.command("DEL", room)
        # A store idle for years: every month that is over comes off in one call, exactly, read with one HMGET and
        # removed with one HDEL, so one call's commands stay bounded however many there are (review of #3001).
        # Changed (rule 23): b518e114f took at most two a call and left the rest counted, the room fuller than it was.
        idle = ["2020-%02d" % m for m in range(1, 13)] + ["2021-01"]

        def billed(months):
            redis.command("DEL", room)
            redis.command("HSET", room, "#", str(len(months) * 164), "~", ",".join(months), *[part for m in months for part in ("~" + m, "100")])
            reply, used = measured(*take_command(100_000, ("a", "p:new", 10), month="2026-11"))
            assert reply == [1, 74], reply
            return used

        assert billed(idle[:1]) == billed(idle)
        assert redis.command("HEXISTS", room, "~") == 0
        assert [redis.command("HEXISTS", room, "~" + m) for m in idle] == [0] * len(idle)
        assert take(redis, 100_000, ("a", "p:new", 10), month="2026-11") == [1, 84]
        # A month listed twice is taken off once.
        redis.command("DEL", room)
        redis.command("HSET", room, "#", "328", "~", "2020-01,2020-01,2020-02", "~2020-01", "100", "~2020-02", "100")
        assert take(redis, 100_000, ("a", "p:new", 10), month="2026-11") == [1, 74]
        # Past DATA_MONTHS_CLEARED_MOST (512) the oldest 512 come off and the rest on the next call: it converges, exactly.
        many = ["%04d-%02d" % (1900 + i // 12, i % 12 + 1) for i in range(520)]
        redis.command("DEL", room)
        redis.command("HSET", room, "#", str(len(many) * 164), "~", ",".join(many), *[part for m in many for part in ("~" + m, "100")])
        assert take(redis, 10**9, ("a", "p:new", 10), month="2026-11") == [1, 8 * 164 + 74]
        assert redis.command("HGET", room, "~") == ",".join(many[512:])
        assert take(redis, 10**9, ("a", "p:new", 10), month="2026-11") == [1, 84]
        assert redis.command("HEXISTS", room, "~") == 0
        print("PASS: a long-idle room sheds every expired month in one call, in the same commands as one month")

        # One TAKE_DATA's commands, measured (Codex L on #4847): its slots are read with one HMGET and written with at
        # most one HSET and one HDEL for every DATA_SLOT_COMMAND_BATCH of them, never one or two a slot. Counted here
        # with INFO commandstats, EVAL included, against the ceilings lib/store-data.ts prices: poolTakeCommands for a
        # pool take or give-back (every slot set, or every slot to zero, no month list) and takeDataCommands for a room
        # take at its worst (slots set and removed at once, months that are over, a month's own slot).
        source = (root / "lib/store-data.ts").read_text(encoding="utf-8")
        found = re.search(r"export const DATA_SLOT_COMMAND_BATCH = (\d+);", source)
        expired = re.search(r"export const DATA_EXPIRED_COMMANDS = (\d+);", source)
        if not found or not expired:
            raise RuntimeError("Expected DATA_SLOT_COMMAND_BATCH and DATA_EXPIRED_COMMANDS in lib/store-data.ts")
        batch, expired = int(found.group(1)), int(expired.group(1))

        def chunks(n):
            return -(-n // batch)

        def spent(*triples, month="2026-11"):
            reply, used = measured(*take_command(10**9, *triples, always=True, month=month))
            assert reply[0] == 1, reply
            return used

        for n in (1, batch, batch + 1, 2 * batch):
            redis.command("DEL", room)
            assert spent(*[("s", "b:%d" % i, 100) for i in range(n)]) == 4 + 2 * chunks(n), n
            assert spent(*[("s", "b:%d" % i, 0) for i in range(n)]) <= 4 + 2 * chunks(n), n
            redis.command("DEL", room)
            redis.command("HSET", room, "#", str(n * 164 + 228), "~", "2026-09,2026-10,2027-01", "~2026-09", "50", "~2026-10", "50",
                          *[part for i in range(n) for part in ("p:%d" % i, "100")])
            worst = spent(*[("s", "p:%d" % i, 0 if i % 2 else 300) for i in range(n)], ("a", "~2027-02", 10))
            assert worst <= 1 + 4 + expired + 3 * chunks(n + 1), (n, worst)
        print("PASS: a take's slots cost one HMGET, and at most one HSET and one HDEL, a batch, as priced")

        redis.command("DEL", room)
        assert take(redis, 10_000, ("a", "~2026-09", 100), month="2026-10")[0] == -1
        assert take(redis, 10_000, ("s", "~2026-11", 100), month="2026-10")[0] == -1
        assert take(redis, 10_000, ("s", "#", 100))[0] == -1
        assert take(redis, 10_000, ("x", "p:a", 100))[0] == -1
        assert take(redis, 10_000, ("s", "p:a", "many"))[0] == -1
        assert take(redis, -1, ("s", "p:a", 1))[0] == -1
        assert take(redis, 10_000, ("s", "p:a", 1), month="October")[0] == -1
        assert redis.command("EXISTS", room) == 0
        print("PASS: a malformed change writes nothing at all")

        redis.command("HSET", room, "#", "x")
        assert take(redis, 10_000, ("s", "p:a", 1))[0] == -1
        print("PASS: an unreadable room takes nothing")

        redis.command("DEL", room)

        def one(index):
            client = Redis()
            try:
                return take(client, 64 * 10 + 10 * 100, ("s", "p:%d" % index, 100))[0]
            finally:
                client.close()

        with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
            results = list(pool.map(one, range(64)))
        assert sum(1 for r in results if r == 1) == 10 and all(r in (0, 1) for r in results)
        assert total() == 64 * 10 + 10 * 100
        print("PASS: concurrent writes never take more room than there is")

        # A receipt's number (lib/receipt-number.ts): the commands one numbering bills, counted with INFO commandstats,
        # never past RECEIPT_NUMBER_COMMANDS, the figure tests/kb22-receipt-number.test.ts prices inside the receipt's
        # studio requests (review of #3001, M1, comment 6697804893: 37 measured at 13 expired months against 16).
        receipt_number = receipt_script(root, take_data)
        ceiling = receipt_ceiling(root)

        def number_command(reference, limit=10**9):
            return ("EVAL", receipt_number, 3, room, numbers, counter, limit, "2026-11", reference, 352, 368)

        def number(reference, limit=10**9):
            return redis.command(*number_command(reference, limit))

        def billed(reference, limit=10**9):
            return measured(*number_command(reference, limit))

        most = 0
        for idle in (0, 1, 13, 40, 520):
            redis.command("DEL", room, numbers, counter)
            months = ["%04d-%02d" % (1900 + i // 12, i % 12 + 1) for i in range(idle)]
            if months:
                redis.command("HSET", room, "#", str(idle * 164), "~", ",".join(months), *[part for m in months for part in ("~" + m, "100")])
            for reference, want in (("cs_test_first", [3, 1]), ("cs_test_first", [2, 1]), ("cs_test_next", [3, 2])):
                reply, used = billed(reference)
                assert reply == want and used <= ceiling, (idle, reference, reply, used, ceiling)
                most = max(most, used)
            redis.command("HSET", room, "#", "999999999999", "~", ",".join(months) or "2026-12")
            reply, used = billed("cs_test_full", 10)
            assert reply == [0, 999999999999] and used <= ceiling, (idle, reply, used, ceiling)
        assert most == 13, most
        print("PASS: one receipt number bills at most RECEIPT_NUMBER_COMMANDS (%d; %d measured), however long the store sat idle" % (ceiling, most))

        # A count Redis cannot add to takes no room and gives no number (review of #3001, L1, comment 6704251804).
        for bad in ("abc", "1.5", "007", "-3", "999999999999", "9999999999999"):
            redis.command("DEL", room, numbers, counter)
            redis.command("SET", counter, bad)
            assert number("cs_test_bad") == [-1, 0] and number("cs_test_bad") == [-1, 0]
            assert redis.command("EXISTS", room) == 0 and redis.command("HEXISTS", numbers, "cs_test_bad") == 0
            assert redis.command("GET", counter) == bad
        redis.command("DEL", room, numbers, counter)
        redis.command("HSET", counter, "n", "1")
        try:
            number("cs_test_bad")
            raise AssertionError("a count of another type was read as a number")
        except RuntimeError as error:
            assert "WRONGTYPE" in str(error)
        assert redis.command("EXISTS", room) == 0
        redis.command("DEL", counter)
        redis.command("SET", counter, "7")
        assert number("cs_test_bad") == [3, 8]
        print("PASS: a receipt count that is not a whole number takes no room and gives no number")

        # TAKE_DATA_KEEP (#4238, triple audit LEVE 3): checked at the new size, kept at the larger count in the same step.
        source = (root / "lib/store-data.ts").read_text(encoding="utf-8")
        match = re.search(r"export const TAKE_DATA_KEEP = `([^`]+)`;", source)
        if not match:
            raise RuntimeError("Expected application script TAKE_DATA_KEEP")
        keep_script = match.group(1).replace("${TAKE_DATA}", take_data)
        if "${" in keep_script:
            raise RuntimeError("TAKE_DATA_KEEP puts in something this test does not")

        def keep(limit, slot, new, kept, *triples):
            flat = [str(part) for triple in triples for part in triple]
            return redis.command("EVAL", keep_script, 1, room, limit, "0", "2026-10", *flat, slot, new, kept)

        redis.command("DEL", room)
        assert take(redis, 10_000, ("s", "ab:x", 4_000), ("s", "p:x", 1_000)) == [1, 5_128]
        # At 5,128 of 5,150: the title grows by 50 while the description shrinks to 100. Checked at 100, taken; kept at 4,000.
        assert take(redis, 5_150, ("s", "ab:x", 4_000), ("s", "p:x", 1_050)) == [0, 5_128]
        assert keep(5_150, "ab:x", 100, 4_000, ("s", "ab:x", 100), ("s", "p:x", 1_050)) == [1, 5_178]
        assert redis.command("HGET", room, "ab:x") == "4000" and redis.command("HGET", room, "p:x") == "1050" and total() == 5_178
        print("PASS: a shorter description frees room for the same save's check and is still counted at its kept size")

        # Settled once written: the slot down to the new text, as the caller's noteData does.
        assert take(redis, 5_200, ("s", "ab:x", 100), always=True) == [1, 1_278]
        # Past the room even at the new size: nothing written, the slot and the total as they were.
        assert keep(1_200, "ab:x", 50, 100, ("s", "ab:x", 50), ("s", "p:x", 2_000)) == [0, 1_278]
        assert redis.command("HGET", room, "ab:x") == "100" and total() == 1_278
        # Down to nothing and kept: the field and its 64 bytes come back with the kept count.
        assert keep(10_000, "ab:x", 0, 100, ("s", "ab:x", 0)) == [1, 1_278]
        assert redis.command("HGET", room, "ab:x") == "100"
        # A keep that the take does not name, or a kept count below the new size, is refused before anything runs.
        assert keep(10_000, "ab:x", 10, 100, ("s", "ab:y", 10)) == [-1, 0]
        assert keep(10_000, "ab:x", 100, 10, ("s", "ab:x", 100)) == [-1, 0]
        assert keep(10_000, "#", 0, 10, ("s", "ab:x", 0)) == [-1, 0]
        assert redis.command("HGET", room, "ab:x") == "100" and total() == 1_278
        print("PASS: a keep past the room, unnamed, smaller than the new size or on the total itself writes nothing")
    finally:
        try:
            redis.command("DEL", room, numbers, counter)
        finally:
            redis.close()


if __name__ == "__main__":
    main()
