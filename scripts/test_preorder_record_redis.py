"""lib/preorders.ts PREORDER_RECORD as written, synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class PreorderRecord(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/preorders.ts").read_text(encoding="utf-8")
        match = re.search(r"export const PREORDER_RECORD = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1].replace("\\\\", "\\")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:preorder-record:" + uuid.uuid4().hex + ":"
        self.keys = [prefix + name for name in ("entries", "who", "products")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def record(self, checkout, buyer="buyer-hash", product="p1"):
        entry = json.dumps({"checkout": checkout, "to": buyer})
        return entry, self.redis.command("EVAL", self.script, 3, *self.keys, buyer, checkout, entry, product, 600)

    def test_a_new_pre_order_is_kept_with_its_line_and_its_product(self):
        entry, answer = self.record("cs_1")
        self.assertEqual(answer, [1, entry])
        self.assertEqual(self.redis.command("HGET", self.keys[1], "buyer-hash"), "cs_1")
        self.assertEqual(self.redis.command("SMEMBERS", self.keys[2]), ["p1"])
        for key in self.keys:
            self.assertTrue(590 < self.redis.command("TTL", key) <= 600)

    def test_a_second_one_of_the_same_buyer_is_a_line_more(self):
        self.record("cs_1")
        self.record("cs_2")
        self.record("cs_3", "other-hash")
        self.assertEqual(self.redis.command("HGET", self.keys[1], "buyer-hash"), "cs_1\ncs_2")
        self.assertEqual(self.redis.command("HGET", self.keys[1], "other-hash"), "cs_3")

    def test_the_same_checkout_again_changes_nothing_and_renews_the_expiry(self):
        entry, _ = self.record("cs_1")
        self.redis.command("EXPIRE", self.keys[1], 5)
        answer = self.redis.command("EVAL", self.script, 3, *self.keys, "buyer-hash", "cs_1", "{}", "p1", 600)
        self.assertEqual(answer, [0, entry])
        self.assertEqual(self.redis.command("HGET", self.keys[1], "buyer-hash"), "cs_1")
        self.assertGreater(self.redis.command("TTL", self.keys[1]), 590)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(PreorderRecord))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
