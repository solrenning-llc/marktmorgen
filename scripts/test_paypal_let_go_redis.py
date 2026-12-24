"""Exercise the actual script that lets go of an unpaid PayPal order (lib/paypal-places.ts) against disposable local CI Redis.
No application credentials or production host configuration are read.
"""
import concurrent.futures
import os
from pathlib import Path
import re
import threading
import uuid
from test_form_opportunity_redis import Redis

AT = "1700000000"


def script():
    source = (Path(__file__).resolve().parents[1] / "lib/paypal-places.ts").read_text(encoding="utf-8")
    match = re.search(r"export const LET_GO = `([^`]+)`;", source)
    if not match or "${" in match.group(1):
        raise RuntimeError("Expected static application script LET_GO")
    return match.group(1)


def main():
    if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
        raise SystemExit("Set MARKTMORGEN_REDIS_INTEGRATION=1 for a disposable local Redis on 127.0.0.1:16379")
    lua, prefix = script(), "synthetic-paypal-places-" + uuid.uuid4().hex
    places, opened, pending, paid, shut = keys = [prefix + name for name in (":places", ":o", ":pending", ":paid", ":shut")]
    redis = Redis()

    def fresh():
        redis.command("DEL", *keys)
        redis.command("ZADD", places, AT, "one", AT, "other")
        redis.command("SET", opened, "{}")

    def let_go(client=redis, order="one"):
        return client.command("EVAL", lua, 5, *keys, order, 600)

    def standing():
        return [redis.command("ZSCORE", places, "one") is not None, redis.command("EXISTS", opened), redis.command("EXISTS", shut)]

    try:
        fresh()
        assert let_go() == AT and standing() == [False, 0, 1]
        assert redis.command("GET", shut) == "1" and 0 < redis.command("TTL", shut) <= 600
        assert redis.command("ZCARD", places) == 1
        assert let_go() == 0
        print("PASS: an unpaid order is let go of once, with its place and its record, and the others stay")

        fresh()
        redis.command("ZADD", pending, AT, "one")
        assert let_go() == 0 and standing() == [True, 1, 0]
        fresh()
        redis.command("SET", paid, "{}")
        assert let_go() == 0 and standing() == [True, 1, 0]
        fresh()
        assert let_go(order="unknown") == 0 and standing() == [True, 1, 0]
        print("PASS: one PayPal may hold a payment for, one paid and one without a place change nothing")

        # The buyer's return (watchFirst, lib/paypal-sales.ts): in pending first, then its record renewed, in two commands.
        both = 0
        for _ in range(60):
            fresh()
            start = threading.Barrier(2)

            def buyer():
                client = Redis()
                try:
                    start.wait()
                    client.command("ZADD", pending, AT, "one")
                    return client.command("EXPIRE", opened, 600)
                finally:
                    client.close()

            def full_store():
                client = Redis()
                try:
                    start.wait()
                    return let_go(client)
                finally:
                    client.close()

            with concurrent.futures.ThreadPoolExecutor(2) as pool:
                back, gone = pool.submit(buyer), pool.submit(full_store)
                pays, given = back.result() == 1, gone.result() != 0
            both += pays and given
            assert pays or given
        assert both == 0
        print("PASS: a buyer coming back at that moment either pays or finds the order let go of, never both")
    finally:
        redis.command("DEL", *keys)
        redis.close()


if __name__ == "__main__":
    main()
