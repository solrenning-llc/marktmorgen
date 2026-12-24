"""The scripts that write one affiliate's record only over the text read (lib/affiliates.ts), on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


def script(name):
    source = (Path(__file__).resolve().parents[1] / "lib/affiliates.ts").read_text(encoding="utf-8")
    match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class AffiliateSwap(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.SWAP = script("AFFILIATE_SWAP")
        cls.BOOK = script("AFFILIATE_SWAP_BOOK")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:affiliate-swap:" + uuid.uuid4().hex
        self.keys = [prefix + ":" + name for name in ("people", "sales", "leads", "payouts")]
        self.redis.command("HSET", self.keys[0], "one", "read", "two", "kept")
        self.redis.command("HSET", self.keys[1], "a", "1", "b", "1")
        self.redis.command("HSET", self.keys[3], "p", "1")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def held(self):
        return self.redis.command("HMGET", self.keys[0], "one", "two")

    def book(self, expected="read", counts=(2, 0, 1)):
        return self.redis.command("EVAL", self.BOOK, 4, *self.keys, "one", expected, "new", *counts)

    def test_swap_over_the_text_read_only(self):
        self.assertEqual(self.redis.command("EVAL", self.SWAP, 1, self.keys[0], "one", "another", "new"), 0)
        self.assertEqual(self.held(), ["read", "kept"])
        self.assertEqual(self.redis.command("EVAL", self.SWAP, 1, self.keys[0], "one", "read", "new"), 1)
        self.assertEqual(self.held(), ["new", "kept"])

    def test_written_while_the_book_is_as_read(self):
        self.assertEqual(self.book(), 1)
        self.assertEqual(self.held(), ["new", "kept"])

    def test_not_written_once_a_sale_a_lead_or_a_payment_came_or_went(self):
        for key, field in ((1, "c"), (2, "l"), (3, "q")):
            self.redis.command("HSET", self.keys[key], field, "1")
            self.assertEqual(self.book(), 2)
            self.redis.command("HDEL", self.keys[key], field)
        self.redis.command("HDEL", self.keys[3], "p")
        self.assertEqual(self.book(), 2)
        self.assertEqual(self.held(), ["read", "kept"])

    def test_not_written_over_another_text_nor_a_record_gone(self):
        self.assertEqual(self.book(expected="another"), 0)
        self.redis.command("HDEL", self.keys[0], "one")
        self.assertEqual(self.book(), 0)
        self.assertEqual(self.held(), [None, "kept"])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(AffiliateSwap)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
