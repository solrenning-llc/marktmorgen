"""lib/paypal-payouts.ts MARK_MANUAL_IF_LIVE as written, synthetic keys on disposable loopback Redis: a batch left for
the creator's own check is marked and counted once, in one step, only while its store is live."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class PayPalManualMark(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"export const MARK_MANUAL_IF_LIVE = `([^`]+)`;", (ROOT / "lib/paypal-payouts.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:paypal-manual:" + uuid.uuid4().hex
        self.keys = [prefix + name for name in (":live", ":erasing", ":open", ":month")]
        self.live, self.erasing, self.open, self.month = self.keys
        self.redis.command("SET", self.live, "ref")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def mark(self, stats=""):
        return self.redis.command("EVAL", self.script, 4, *self.keys, "field", "batch", '{"m":1}', stats, "ref", 1000)

    def counted(self):
        return self.redis.command("HGET", self.month, "manual")

    def test_marked_and_counted_once(self):
        self.redis.command("HSET", self.open, "batch", '{"at":5}')
        self.assertEqual(self.mark(), [0, 1])
        self.assertEqual((self.redis.command("HGET", self.open, "batch"), self.counted()), ('{"m":1}', "1"))
        self.assertTrue(990 < self.redis.command("TTL", self.month) <= 1000)
        self.assertEqual(self.mark(), [0, 0])
        self.assertEqual(self.counted(), "1")

    def test_an_entry_that_does_not_read_is_marked_like_any_other(self):
        self.redis.command("HSET", self.open, "batch", "{not json")
        self.assertEqual((self.mark(), self.counted()), ([0, 1], "1"))

    def test_a_store_gone_or_being_deleted_is_left_alone(self):
        self.redis.command("SET", self.live, "somebody else")
        self.assertEqual(self.mark(), -1)
        self.redis.command("SET", self.live, "ref")
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual(self.mark(), -1)
        self.assertEqual((self.redis.command("EXISTS", self.open), self.counted()), (0, None))

    def test_a_store_from_before_ids_is_known_by_its_own_statsid(self):
        self.redis.command("SET", self.live, '{"statsId":"mine"}')
        self.assertEqual(self.mark("mine"), [1, 1])
        self.redis.command("SET", self.live, '{"statsId":"next"}')
        self.assertEqual(self.mark("mine"), -1)
        self.redis.command("SET", self.live, "{not json")
        self.assertEqual(self.mark("mine"), -1)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(PayPalManualMark))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
