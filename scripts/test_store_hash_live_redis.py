"""lib/live-fence.ts HASH_IF_STORE_LIVE as written, synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class StoreHashLive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/live-fence.ts").read_text(encoding="utf-8")
        match = re.search(r"export const HASH_IF_STORE_LIVE = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:hash-live:" + uuid.uuid4().hex + ":"
        self.live, self.erasing, self.hash = self.keys = [prefix + name for name in ("live", "erasing", "hash")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def write(self, *writes, stats_id="", ref="ref-1"):
        return self.redis.command("EVAL", self.script, 3, *self.keys, "field", stats_id, ref, 600, *writes)

    def nothing_written(self):
        self.assertEqual(self.redis.command("EXISTS", self.hash), 0)

    def test_a_live_store_gets_every_write_and_the_expiry(self):
        self.redis.command("SET", self.live, "ref-1")
        self.assertEqual(self.write("HINCRBY", "2026-10-20", 1, "HSET", "last", "{}"), [1, 1, 1])
        self.assertEqual(self.write("HINCRBY", "2026-10-20", 1, "HSET", "last", "{}"), [2, 0, 1])
        self.assertGreater(self.redis.command("TTL", self.hash), 590)

    def test_a_field_kept_once_is_never_written_again(self):
        self.redis.command("SET", self.live, "ref-1")
        self.assertEqual(self.write("HSETNX", "op", "first"), [1, 1])
        self.assertEqual(self.write("HSETNX", "op", "second"), [0, 1])
        self.assertEqual(self.redis.command("HGET", self.hash, "op"), "first")

    def test_an_erased_erasing_or_moved_store_gets_nothing(self):
        self.assertEqual(self.write("HSET", "a", "1"), 0)
        self.redis.command("SET", self.live, "ref-2")
        self.assertEqual(self.write("HSET", "a", "1"), 0)
        self.redis.command("SET", self.live, "ref-1")
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual(self.write("HSET", "a", "1"), 0)
        self.nothing_written()

    def test_a_store_from_before_ids_is_told_by_its_record(self):
        self.assertEqual(self.write("HSET", "a", "1", stats_id="stats-1"), 0)
        self.redis.command("SET", self.live, json.dumps({"statsId": "stats-2"}))
        self.assertEqual(self.write("HSET", "a", "1", stats_id="stats-1"), 0)
        self.redis.command("SET", self.live, "{not json")
        self.assertEqual(self.write("HSET", "a", "1", stats_id="stats-1"), -1)
        self.nothing_written()
        self.redis.command("SET", self.live, json.dumps({"statsId": "stats-1"}))
        self.assertEqual(self.write("HSET", "a", "1", stats_id="stats-1"), [1, 1])

    def test_another_command_or_a_write_cut_short_writes_nothing(self):
        self.redis.command("SET", self.live, "ref-1")
        self.assertEqual(self.write("HSET", "a", "1", "HDEL", "b", "1"), -1)
        self.assertEqual(self.write("HSET", "a", "1", "HSET", "b"), -1)
        self.assertEqual(self.write(), -1)
        self.nothing_written()


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(StoreHashLive))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
