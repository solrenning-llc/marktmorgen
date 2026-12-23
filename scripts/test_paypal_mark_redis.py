"""lib/paypal-sales.ts PAYPAL_MARK_IF_LIVE as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class PayPalMark(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/paypal-sales.ts").read_text(encoding="utf-8")
        match = re.search(r"const PAYPAL_MARK_IF_LIVE = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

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


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(PayPalMark))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
