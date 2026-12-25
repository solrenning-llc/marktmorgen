"""lib/pdf-stamp.ts PROBLEM_NOTE as written, synthetic keys on disposable loopback Redis: a new note takes its time, one
already there keeps it, and the preview's "unreadable" is never written over."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class StampProblemNote(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"const PROBLEM_NOTE = `([^`]+)`;", (ROOT / "lib/pdf-stamp.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        self.key = "marktmorgen:integration:stamp-note:" + uuid.uuid4().hex

    def tearDown(self):
        try:
            self.redis.command("DEL", self.key)
        finally:
            self.redis.close()

    def note(self, value, seconds=600):
        return self.redis.command("EVAL", self.script, 1, self.key, value, seconds)

    def test_a_new_note_takes_its_time(self):
        self.assertEqual(self.note("storage"), 1)
        self.assertEqual(self.redis.command("GET", self.key), "storage")
        self.assertTrue(590 < self.redis.command("TTL", self.key) <= 600)

    def test_one_already_there_keeps_the_time_it_had(self):
        self.note("storage")
        self.redis.command("EXPIRE", self.key, 50)
        self.assertEqual(self.note("too_big"), 1)
        self.assertEqual(self.redis.command("GET", self.key), "too_big")
        self.assertTrue(40 < self.redis.command("TTL", self.key) <= 50)

    def test_unreadable_is_never_written_over(self):
        self.redis.command("SET", self.key, "unreadable", "EX", 50)
        self.assertEqual(self.note("storage"), 0)
        self.assertEqual(self.redis.command("GET", self.key), "unreadable")
        self.assertTrue(40 < self.redis.command("TTL", self.key) <= 50)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(StampProblemNote))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
