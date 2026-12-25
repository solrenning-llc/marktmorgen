"""lib/watch.ts WATCH_WRITE_IF_LIVE as written, synthetic keys on disposable loopback Redis: a video meter's reading is
kept whole while its store is live, and not at all once the store is gone or being deleted."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class WatchWriteIfLive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"export const WATCH_WRITE_IF_LIVE = `([^`]+)`;", (ROOT / "lib/watch.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:watch-write:" + uuid.uuid4().hex
        self.keys = [prefix + name for name in (":live", ":erasing", ":last", ":seconds")]
        self.live, self.erasing, self.last, self.seconds = self.keys
        self.redis.command("SET", self.live, "ref")
        self.redis.command("HSET", self.last, "old", "60")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def write(self, match="ref", stats=""):
        gone = ["old"] + ["gone%d" % n for n in range(999)]
        return self.redis.command(
            "EVAL", self.script, 4, *self.keys, match, "field", stats,
            "HSET", 3, 2, "video", 1234567890123456, "HDEL", 3, len(gone), *gone,
            "INCRBY", 4, 1, 600, "EXPIRE", 4, 1, 1000)

    def nothing_written(self):
        self.assertEqual(self.redis.command("HGETALL", self.last), ["old", "60"])
        self.assertEqual(self.redis.command("EXISTS", self.seconds), 0)

    def test_a_live_store_keeps_the_whole_reading(self):
        self.assertEqual(self.write(), 1)
        self.assertEqual(self.redis.command("HGETALL", self.last), ["video", "1234567890123456"])
        self.assertEqual(self.redis.command("GET", self.seconds), "600")
        self.assertTrue(990 < self.redis.command("TTL", self.seconds) <= 1000)

    def test_another_store_under_the_same_id_keeps_nothing(self):
        self.redis.command("SET", self.live, "somebody else")
        self.assertEqual(self.write(), 0)
        self.nothing_written()

    def test_a_store_being_deleted_keeps_nothing(self):
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual(self.write(), 0)
        self.nothing_written()

    def test_a_store_from_before_ids_is_live_while_its_record_is_there(self):
        for held, answer in (('{"statsId":"another"}', 0), ("{", -1), ("7", -1)):
            self.redis.command("SET", self.live, held)
            self.assertEqual(self.write("", "theirs"), answer)
            self.nothing_written()
        self.redis.command("SET", self.live, '{"statsId":"theirs"}')
        self.assertEqual(self.write("", "theirs"), 1)
        self.redis.command("DEL", self.last, self.seconds)
        self.redis.command("HSET", self.last, "old", "60")
        self.assertEqual(self.write(""), 1)
        self.redis.command("DEL", *self.keys)
        self.redis.command("HSET", self.last, "old", "60")
        self.assertEqual(self.write(""), 0)
        self.nothing_written()


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(WatchWriteIfLive))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
