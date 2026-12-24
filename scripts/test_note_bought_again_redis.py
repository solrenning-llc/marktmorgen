"""A paid order's note that its buyer bought a course again, and its mark (lib/learn.ts), on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


def script():
    source = (Path(__file__).resolve().parents[1] / "lib/learn.ts").read_text(encoding="utf-8")
    match = re.search(r"export const NOTE_BOUGHT_AGAIN = `([^`]+)`;", source)
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class NoteBoughtAgain(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.NOTE = script()

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:note-bought-again:" + uuid.uuid4().hex
        self.mark, self.kept, self.one, self.two = self.keys = [prefix + ":" + name for name in ("mark", "kept", "one", "two")]
        self.redis.command("SET", self.kept, "answer")
        self.redis.command("SADD", self.one, "somebody")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def note(self):
        return self.redis.command("EVAL", self.NOTE, 4, *self.keys, "student", 600)

    def test_the_note_the_kept_answer_and_the_mark_together(self):
        self.assertEqual(self.note(), 1)
        self.assertEqual(sorted(self.redis.command("SMEMBERS", self.one)), ["somebody", "student"])
        self.assertEqual(self.redis.command("SMEMBERS", self.two), ["student"])
        self.assertEqual(self.redis.command("EXISTS", self.kept), 0)
        self.assertEqual(self.redis.command("GET", self.mark), "noted")
        self.assertTrue(0 < self.redis.command("TTL", self.mark) <= 600)

    def test_a_note_that_could_not_be_written_leaves_no_mark(self):
        self.redis.command("SET", self.two, "not a set")
        with self.assertRaises(Exception):
            self.note()
        self.assertEqual(self.redis.command("EXISTS", self.mark), 0)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(NoteBoughtAgain)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
