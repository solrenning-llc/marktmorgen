"""lib/assistant-reminder.ts KEEP_YES as written, synthetic keys on disposable loopback Redis: a buyer's yes to one
checkout reminder is written only while their note names that checkout and the store has no print of them, and the note
never ends before the yes."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class KeepYes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (ROOT / "lib/assistant-reminder.ts").read_text(encoding="utf-8")
        match = re.search(r"const KEEP_YES = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:assist-reminder:" + uuid.uuid4().hex
        self.keys = [prefix + name for name in (":yes", ":who", ":prints", ":queue")]
        self.yes, self.who, self.prints, self.queue = self.keys

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def keep(self):
        return self.redis.command("EVAL", self.script, 4, *self.keys, "the yes", 100, "print", "cs_one", 1800000000, "entry")

    def queued(self):
        return self.redis.command("ZRANGE", self.queue, 0, -1, "WITHSCORES")

    def ends(self, key):
        return self.redis.command("PEXPIRETIME", key)

    def test_noted_and_no_print(self):
        self.redis.command("SADD", self.who, "cs_one")
        self.redis.command("EXPIRE", self.who, 5)
        self.assertEqual(self.keep(), 1)
        self.assertEqual(self.redis.command("GET", self.yes), "the yes")
        self.assertGreaterEqual(self.ends(self.who), self.ends(self.yes))
        self.assertEqual(self.queued(), ["entry", "1800000000"])

    def test_a_print_refuses_it(self):
        self.redis.command("SADD", self.who, "cs_one")
        self.redis.command("SADD", self.who, "cs_two")
        self.redis.command("SET", self.yes, "an earlier yes")
        self.redis.command("HSET", self.prints, "print", 1)
        self.assertEqual(self.keep(), 0)
        self.assertEqual(self.redis.command("EXISTS", self.yes), 0)
        self.assertEqual(self.redis.command("SMEMBERS", self.who), ["cs_two"])
        self.assertEqual(self.queued(), [])

    def test_a_note_taken_refuses_it(self):
        self.redis.command("SADD", self.who, "cs_two")
        self.redis.command("EXPIRE", self.who, 5)
        before = self.ends(self.who)
        self.assertEqual(self.keep(), 0)
        self.assertEqual(self.redis.command("EXISTS", self.yes), 0)
        self.assertEqual(self.ends(self.who), before)
        self.redis.command("DEL", self.who)
        self.assertEqual(self.keep(), 0)
        self.assertEqual(self.redis.command("EXISTS", self.yes, self.who), 0)
        self.assertEqual(self.queued(), [])

    def test_refused_it_leaves_an_entry_that_another_put_there(self):
        self.redis.command("ZADD", self.queue, 1800000000, "entry")
        self.assertEqual(self.keep(), 0)
        self.redis.command("HSET", self.prints, "print", 1)
        self.assertEqual(self.keep(), 0)
        self.assertEqual(self.queued(), ["entry", "1800000000"])


def main():
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(KeepYes))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
