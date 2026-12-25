"""lib/api-keys.ts CREATE_KEY_IF_LIVE as written, synthetic keys on disposable loopback Redis: a key's two records are
written together, only while its store is live and has a place."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class CreateKey(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"export const CREATE_KEY_IF_LIVE = `([^`]+)`;", (ROOT / "lib/api-keys.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:api-key-create:" + uuid.uuid4().hex
        self.keys = [prefix + name for name in (":live", ":erasing", ":list", ":lookup")]
        self.live, self.erasing, self.list, self.lookup = self.keys
        self.redis.command("SET", self.live, "REF")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def make(self, key="k1", most=2):
        return self.redis.command("EVAL", self.script, 4, *self.keys, "ref", "field", most, key, "record", "link")

    def kept(self):
        return [self.redis.command("HLEN", self.list), self.redis.command("GET", self.lookup)]

    def test_a_live_store_gets_both_records(self):
        self.assertEqual(self.make(), ["OK", 1, 1])
        self.assertEqual(self.kept(), [1, "link"])
        self.assertEqual(self.redis.command("HGET", self.list, "k1"), "record")

    def test_a_store_gone_moved_or_being_erased_gets_neither(self):
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual(self.make(), [0, 0, -1])
        self.redis.command("DEL", self.erasing)
        self.redis.command("SET", self.live, "another")
        self.assertEqual(self.make(), [0, 0, -1])
        self.redis.command("DEL", self.live)
        self.assertEqual(self.make(), [0, 0, -1])
        self.assertEqual(self.kept(), [0, None])

    def test_a_full_list_is_written_nothing(self):
        self.redis.command("HSET", self.list, "a", "1", "b", "2")
        self.assertEqual(self.make(), [0, 0, 3])
        self.assertEqual(self.kept(), [2, None])


def main():
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(CreateKey))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
