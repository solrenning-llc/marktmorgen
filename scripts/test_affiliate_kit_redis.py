"""lib/affiliate-kit.ts KIT_COUNTS as written, synthetic keys on disposable loopback Redis: a kit's three counters are
taken and given back together, only while its store is live, and never made again by a return."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class AffiliateKitCounts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"export const KIT_COUNTS = `([^`]+)`;", (ROOT / "lib/affiliate-kit.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:affiliate-kit:" + uuid.uuid4().hex
        self.keys = [prefix + name for name in (":live", ":erasing", ":day", ":window", ":jobs")]
        self.live, self.erasing, self.day, self.window, self.jobs = self.keys
        self.redis.command("SET", self.live, "ref")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def counts(self, op, stats=""):
        return self.redis.command("EVAL", self.script, 5, *self.keys, "field", op, 100, 200, stats, "ref")

    def kept(self):
        return self.redis.command("MGET", self.day, self.window, self.jobs)

    def test_taken_together_each_with_its_time_and_given_back_together(self):
        self.assertEqual(self.counts("take"), [1, 1, 1, 1])
        self.redis.command("INCR", self.jobs)
        self.assertEqual(self.counts("take"), [1, 2, 2, 3])
        self.assertTrue(90 < self.redis.command("TTL", self.day) <= 100 < self.redis.command("TTL", self.window) <= 200)
        self.assertEqual(self.counts("back"), [1])
        self.assertEqual(self.kept(), ["1", "1", "2"])

    def test_a_return_never_makes_a_counter_that_lapsed(self):
        self.counts("take")
        self.redis.command("DEL", self.window)
        self.assertEqual(self.counts("back"), [2])
        self.assertEqual(self.kept(), ["1", None, "1"])

    def test_a_store_gone_or_being_deleted_is_counted_nothing(self):
        self.redis.command("SET", self.live, "somebody else")
        self.assertEqual(self.counts("take"), [0])
        self.redis.command("SET", self.live, "ref")
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual((self.counts("take"), self.counts("back")), ([0], [0]))
        self.assertEqual(self.kept(), [None, None, None])

    def test_a_store_from_before_ids_is_known_by_its_own_statsid(self):
        self.redis.command("SET", self.live, '{"statsId":"mine"}')
        self.assertEqual(self.counts("take", "mine"), [1, 1, 1, 1])
        self.redis.command("SET", self.live, '{"statsId":"next"}')
        self.assertEqual(self.counts("take", "mine"), [0])
        self.redis.command("SET", self.live, "{not json")
        self.assertEqual(self.counts("take", "mine"), [-1])


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(AffiliateKitCounts))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
