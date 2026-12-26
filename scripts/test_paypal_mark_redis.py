"""lib/paypal-sales.ts PAYPAL_MARK_IF_LIVE, PAYPAL_SETTLE, PAYPAL_LATER_IF_LIVE and PAYPAL_CANCEL_IF_LIVE as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


def written(name):
    source = (Path(__file__).resolve().parents[1] / "lib/paypal-sales.ts").read_text(encoding="utf-8")
    match = re.search(r"const " + name + r" = `([^`]+)`;", source)
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class PayPalMark(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.script = written("PAYPAL_MARK_IF_LIVE")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:paypal-mark:" + uuid.uuid4().hex + ":"
        self.live, self.erasing, self.marks = self.keys = [prefix + name for name in ("live", "erasing", "marks")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def mark(self, score, once=""):
        return self.redis.command("EVAL", self.script, 3, *self.keys, "field", score, "order", once, 600)

    def test_a_live_store_is_marked_and_the_set_expires(self):
        self.redis.command("SET", self.live, "ref-1")
        self.assertEqual(self.mark(5), [1, 1])
        self.assertGreater(self.redis.command("TTL", self.marks), 590)

    def test_a_refund_keeps_the_day_it_was_first_seen(self):
        self.redis.command("SET", self.live, "ref-1")
        self.assertEqual((self.mark(5, "NX"), self.mark(9, "NX")), ([1, 1], [0, 1]))
        self.assertEqual(self.redis.command("ZSCORE", self.marks, "order"), "5")
        self.assertEqual(self.mark(9), [0, 1])
        self.assertEqual(self.redis.command("ZSCORE", self.marks, "order"), "9")

    def test_an_erased_or_erasing_store_is_never_marked(self):
        self.assertEqual((self.mark(5), self.mark(5, "NX")), (-1, -1))
        self.redis.command("SET", self.live, "ref-1")
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual((self.mark(5), self.mark(5, "NX")), (-1, -1))
        self.assertEqual(self.redis.command("EXISTS", self.marks), 0)


class PayPalWritesAfterItsAnswer(unittest.TestCase):
    """#6079: what is written once PayPal answered about an order, only while the store is live."""

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:paypal-settle:" + uuid.uuid4().hex + ":"
        names = ("live", "erasing", "paid", "over", "watch", "own", "pending", "sales", "record", "mark", "queue")
        self.keys = {name: prefix + name for name in names}

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys.values())
        finally:
            self.redis.close()

    def run_script(self, name, keys, *args):
        return self.redis.command("EVAL", written(name), len(keys), *[self.keys[key] for key in keys], *args)

    def settle(self):
        keys = ("paid", "over", "watch", "own", "pending", "sales", "live", "erasing")
        return self.run_script("PAYPAL_SETTLE", keys, "text", 900, "ORDER1", 100, 200, 50, 800, "field")

    def later(self):
        return self.run_script("PAYPAL_LATER_IF_LIVE", ("live", "erasing", "record", "pending"), "field", "text", 9999999999, 100, "ORDER1")

    def cancel(self):
        return self.run_script("PAYPAL_CANCEL_IF_LIVE", ("live", "erasing", "mark", "queue"), "field", "text", 900, 300, "ORDER1")

    def test_a_deleted_or_going_store_gets_nothing(self):
        for going in (False, True):
            if going:
                self.redis.command("SET", self.keys["live"], "ref-1")
                self.redis.command("HSET", self.keys["erasing"], "field", "1")
            self.assertEqual((self.settle(), self.later(), self.cancel()), (-1, -1, -1))
            left = [name for name, key in self.keys.items() if name not in ("live", "erasing") and self.redis.command("EXISTS", key)]
            self.assertEqual(left, [])

    def test_a_live_store_is_written_once(self):
        self.redis.command("SET", self.keys["live"], "ref-1")
        self.assertEqual(self.later(), 1)
        self.assertEqual((self.redis.command("GET", self.keys["record"]), self.redis.command("ZSCORE", self.keys["pending"], "ORDER1")), ("text", "100"))
        self.assertGreater(self.redis.command("TTL", self.keys["record"]), 1000)
        self.assertEqual((self.settle(), self.settle()), (1, 0))
        scores = [self.redis.command("ZSCORE", self.keys[name], "ORDER1") for name in ("over", "watch", "sales", "pending")]
        self.assertEqual(scores, ["100", "200", "100", None])
        self.assertEqual(self.redis.command("SMEMBERS", self.keys["own"]), ["ORDER1"])
        self.assertEqual((self.cancel(), self.cancel()), ([1, 2], [0, 0]))
        self.assertEqual(self.redis.command("ZRANGE", self.keys["queue"], 0, -1), ["ORDER1", "c:ORDER1"])


def main():
    suite = unittest.TestSuite(unittest.defaultTestLoader.loadTestsFromTestCase(case) for case in (PayPalMark, PayPalWritesAfterItsAnswer))
    result = unittest.TextTestRunner().run(suite)
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
