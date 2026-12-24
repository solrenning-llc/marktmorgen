"""The scripts that change one hash field only while it holds the value read (lib/redis-reply.ts), on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


def script(name):
    source = (Path(__file__).resolve().parents[1] / "lib/redis-reply.ts").read_text(encoding="utf-8")
    match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class HashFieldIfEqual(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.SET = script("HSET_IF_EQUAL")
        cls.DROP = script("HDEL_IF_EQUAL")

    def setUp(self):
        self.redis = Redis()
        self.key = "marktmorgen:integration:hash-field-if-equal:" + uuid.uuid4().hex
        self.redis.command("HSET", self.key, "field", "read", "other", "kept")

    def tearDown(self):
        try:
            self.redis.command("DEL", self.key)
        finally:
            self.redis.close()

    def held(self):
        return [self.redis.command("HGET", self.key, name) for name in ("field", "other")]

    def test_set_over_the_value_read(self):
        self.assertEqual(self.redis.command("EVAL", self.SET, 1, self.key, "field", "read", "new"), 1)
        self.assertEqual(self.held(), ["new", "kept"])

    def test_set_leaves_a_value_changed_since(self):
        self.redis.command("HSET", self.key, "field", "changed")
        self.assertEqual(self.redis.command("EVAL", self.SET, 1, self.key, "field", "read", "new"), 0)
        self.assertEqual(self.held(), ["changed", "kept"])

    def test_set_never_brings_back_a_field_or_a_key_that_is_gone(self):
        self.redis.command("HDEL", self.key, "field")
        for value in ("read", ""):
            self.assertEqual(self.redis.command("EVAL", self.SET, 1, self.key, "field", value, "new"), 0)
        self.assertEqual(self.held(), [None, "kept"])
        self.redis.command("DEL", self.key)
        self.assertEqual(self.redis.command("EVAL", self.SET, 1, self.key, "field", "read", "new"), 0)
        self.assertEqual(self.redis.command("EXISTS", self.key), 0)

    def test_drop_only_the_value_read(self):
        self.assertEqual(self.redis.command("EVAL", self.DROP, 1, self.key, "field", "another"), 0)
        self.assertEqual(self.held(), ["read", "kept"])
        self.assertEqual(self.redis.command("EVAL", self.DROP, 1, self.key, "field", "read"), 1)
        self.assertEqual(self.held(), [None, "kept"])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(HashFieldIfEqual)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
