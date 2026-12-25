"""lib/paypal-sales.ts PAYPAL_WATCH_FIRST and PAYPAL_LET_GO_DECLINED as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import threading
import unittest
import uuid
from test_form_opportunity_redis import Redis

TRIES = 3


def scripts():
    source = (Path(__file__).resolve().parents[1] / "lib/paypal-sales.ts").read_text(encoding="utf-8")
    found = []
    for name in ("PAYPAL_WATCH_FIRST", "PAYPAL_LET_GO_DECLINED"):
        match = re.search(r"const " + name + r" = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        found.append(match[1])
    return found


class PayPalCapture(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.watch_script, cls.let_go_script = scripts()

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:paypal-capture:" + uuid.uuid4().hex + ":"
        self.tries, self.pending, self.record = self.keys = [prefix + name for name in ("tries", "pending", "record")]
        self.declined = prefix + "declined"
        self.until = int(self.redis.command("TIME")[0]) + 3600
        self.redis.command("SET", self.record, "opened", "EX", 60)

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys, self.declined)
        finally:
            self.redis.close()

    def watch(self, redis=None, score=100):
        return (redis or self.redis).command("EVAL", self.watch_script, 3, *self.keys, self.until, TRIES, score, "order")

    def let_go(self):
        return self.redis.command("EVAL", self.let_go_script, 3, self.tries, self.pending, self.declined, "order", TRIES, self.until)

    def test_an_admitted_try_renews_the_record_and_is_watched(self):
        self.assertEqual(self.watch(), ["added", 1])
        self.assertEqual(self.redis.command("ZSCORE", self.pending, "order"), "100")
        for key in (self.tries, self.record):
            self.assertGreater(self.redis.command("TTL", key), 3000)
        self.assertEqual(self.watch(score=200), ["there", 2])
        self.assertEqual(self.redis.command("ZSCORE", self.pending, "order"), "200")

    def test_a_try_past_the_bound_writes_only_its_count(self):
        self.redis.command("SET", self.tries, TRIES)
        self.assertEqual(self.watch(), ["spent", TRIES + 1])
        self.assertIsNone(self.redis.command("ZSCORE", self.pending, "order"))
        self.assertLessEqual(self.redis.command("TTL", self.record), 60)

    def test_a_record_that_ended_is_never_watched(self):
        self.redis.command("DEL", self.record)
        self.assertEqual(self.watch(), ["gone", 1])
        self.assertEqual(self.redis.command("EXISTS", self.pending), 0)
        self.assertEqual(self.redis.command("EXISTS", self.record), 0)

    def test_the_order_is_let_go_of_only_once_every_admitted_try_is_declined(self):
        self.watch()
        self.assertEqual(self.let_go(), 1)
        self.assertGreater(self.redis.command("TTL", self.declined), 3000)
        self.assertEqual(self.watch(), ["added", 2])
        self.assertEqual(self.watch(), ["there", 3])
        self.assertEqual(self.watch(), ["spent", 4])
        self.assertEqual(self.let_go(), 0)
        self.assertEqual(self.redis.command("ZSCORE", self.pending, "order"), "100")
        self.assertEqual(self.let_go(), 1, "a refused try is not one that may be taking the payment")

    def test_a_count_that_does_not_read_lets_go_of_nothing(self):
        self.redis.command("ZADD", self.pending, 100, "order")
        self.assertEqual(self.let_go(), 0)
        self.redis.command("SET", self.tries, "not-a-number")
        self.assertEqual(self.let_go(), 0)
        self.assertEqual(self.redis.command("ZSCORE", self.pending, "order"), "100")

    def test_a_try_counted_beside_a_declined_one_is_always_left_watched(self):
        others = Redis()
        try:
            for _ in range(60):
                self.redis.command("DEL", self.tries, self.pending, self.declined)
                self.redis.command("SET", self.record, "opened", "EX", 60)
                self.assertEqual(self.watch(), ["added", 1])
                gate = threading.Barrier(2)
                seen = {}

                def second():
                    gate.wait()
                    seen["second"] = self.watch(others, 200)

                worker = threading.Thread(target=second)
                worker.start()
                gate.wait()
                self.let_go()
                worker.join()
                self.assertEqual(seen["second"][1], 2)
                self.assertEqual(self.redis.command("ZSCORE", self.pending, "order"), "200")
        finally:
            others.close()


def main():
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(PayPalCapture))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
