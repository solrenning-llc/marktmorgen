"""lib/redis-take.ts HASH_SWAP_ZREM_IF as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class MoveKept(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/redis-take.ts").read_text(encoding="utf-8")
        match = re.search(r"export const HASH_SWAP_ZREM_IF = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:move-kept:" + uuid.uuid4().hex + ":"
        self.invites, self.due = self.keys = [prefix + name for name in ("invites", "due")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def mark(self):
        return self.redis.command("EVAL", self.script, 2, *self.keys, "f1", "read", "kept", "s1|f1")

    def test_as_read_it_is_marked_and_leaves_the_line(self):
        self.redis.command("HSET", self.invites, "f1", "read", "f2", "other")
        self.redis.command("ZADD", self.due, 1, "s1|f1", 2, "s1|f2")
        self.assertEqual(self.mark(), 1)
        self.assertEqual(self.redis.command("HMGET", self.invites, "f1", "f2"), ["kept", "other"])
        self.assertEqual(self.redis.command("ZRANGE", self.due, 0, -1), ["s1|f2"])
        self.assertEqual(self.mark(), 0)

    def test_a_newer_one_keeps_its_place(self):
        self.redis.command("HSET", self.invites, "f1", "newer")
        self.redis.command("ZADD", self.due, 1, "s1|f1")
        self.assertEqual(self.mark(), 0)
        self.assertEqual(self.redis.command("HGET", self.invites, "f1"), "newer")
        self.assertEqual(self.redis.command("ZRANGE", self.due, 0, -1), ["s1|f1"])

    def test_a_deleted_one_stays_deleted(self):
        self.assertEqual(self.mark(), 0)
        self.assertEqual(self.redis.command("EXISTS", *self.keys), 0)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(MoveKept))
    if not result.wasSuccessful():
        raise SystemExit(1)
    print("PASS: a moved member's invitation is marked kept only as read, its reminder with it")


if __name__ == "__main__":
    main()
