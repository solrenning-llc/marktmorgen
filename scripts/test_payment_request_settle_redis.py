"""lib/payment-request-store.ts SETTLE_IF_NONE_OPEN as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class PaymentRequestSettle(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/payment-request-store.ts").read_text(encoding="utf-8")
        match = re.search(r"export const SETTLE_IF_NONE_OPEN = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:payreq-settle:" + uuid.uuid4().hex + ":"
        self.open, self.stores = prefix + "open", prefix + "stores"
        self.redis.command("SADD", self.stores, "a", "b")

    def tearDown(self):
        try:
            self.redis.command("DEL", self.open, self.stores)
        finally:
            self.redis.close()

    def settle(self, store="a"):
        return self.redis.command("EVAL", self.script, 2, self.open, self.stores, store)

    def listed(self):
        return sorted(self.redis.command("SMEMBERS", self.stores))

    def test_a_store_with_no_open_request_leaves_alone(self):
        self.assertEqual((self.settle(), self.listed(), self.settle(), self.listed()), (1, ["b"], 0, ["b"]))

    def test_one_open_request_keeps_the_store(self):
        self.redis.command("ZADD", self.open, 1, "request")
        self.assertEqual((self.settle(), self.listed()), (0, ["a", "b"]))
        self.redis.command("ZREM", self.open, "request")
        self.assertEqual((self.settle(), self.listed()), (1, ["b"]))


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(PaymentRequestSettle))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
