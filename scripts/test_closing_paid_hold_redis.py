"""lib/closing-holds.ts PAID_HOLD as written, synthetic keys on disposable loopback Redis: a member's last payment is
written once, with its subscription added once to its address's list, both in one script."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class PaidHold(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"export const PAID_HOLD = `([^`]+)`;", (ROOT / "lib/closing-holds.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:closing-paid-hold:" + uuid.uuid4().hex
        self.paid, self.by = prefix + ":paid", prefix + ":by"

    def tearDown(self):
        try:
            self.redis.command("DEL", self.paid, self.by)
        finally:
            self.redis.close()

    def hold(self, sub, row, field="ada"):
        return self.redis.command("EVAL", self.script, 2, self.paid, self.by, sub, row, field)

    def test_the_first_reading_stays_and_the_list_names_each_subscription_once(self):
        self.assertEqual(self.hold("sub_1", "first"), 1)
        self.assertEqual(self.hold("sub_1", "second"), 0)
        self.assertEqual(self.hold("sub_12", "other"), 1)
        self.assertEqual(self.hold("sub_12", "again"), 0)
        self.assertEqual(self.redis.command("HMGET", self.paid, "sub_1", "sub_12"), ["first", "other"])
        self.assertEqual(self.redis.command("HGET", self.by, "ada"), "sub_1,sub_12")

    def test_a_row_written_before_the_list_is_named_by_the_next_hold(self):
        self.redis.command("HSET", self.paid, "sub_1", "first")
        self.assertEqual(self.hold("sub_1", "second"), 0)
        self.assertEqual(self.redis.command("HGET", self.paid, "sub_1"), "first")
        self.assertEqual(self.redis.command("HGET", self.by, "ada"), "sub_1")

    def test_a_payment_with_no_address_is_kept_and_named_nowhere(self):
        self.assertEqual(self.hold("sub_1", "first", ""), 1)
        self.assertEqual(self.redis.command("EXISTS", self.by), 0)

    def test_each_address_has_its_own_list(self):
        self.hold("sub_1", "first")
        self.hold("sub_2", "second", "bob")
        self.assertEqual(self.redis.command("HMGET", self.by, "ada", "bob"), ["sub_1", "sub_2"])


def main():
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(PaidHold))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
