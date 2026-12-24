"""lib/customer-voice.ts VOICE_FORGET, VOICE_KEEP and VOICE_RELEASE as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

TOKEN = "11111111-2222-3333-4444-555555555555"
OTHER = "99999999-2222-3333-4444-555555555555"
MARK_A, MARK_B = "a" * 16, "b" * 16
MOST = 128


class VoiceLock(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/customer-voice.ts").read_text(encoding="utf-8")
        cls.scripts = {}
        for name in ("VOICE_FORGET", "VOICE_KEEP", "VOICE_RELEASE"):
            match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
            if not match or "${" in match[1]:
                raise RuntimeError("Expected static Lua")
            cls.scripts[name] = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:voice-lock:" + uuid.uuid4().hex + ":"
        self.lock, self.summary = prefix + "lock", prefix + "summary"

    def tearDown(self):
        try:
            self.redis.command("DEL", self.lock, self.summary)
        finally:
            self.redis.close()

    def take(self, value=TOKEN):
        self.redis.command("SET", self.lock, value, "EX", 120)

    def forget(self, *marks, most=MOST):
        return self.redis.command("EVAL", self.scripts["VOICE_FORGET"], 1, self.lock, *marks, most)

    def keep(self, *quoted, token=TOKEN):
        return self.redis.command("EVAL", self.scripts["VOICE_KEEP"], 2, self.lock, self.summary, token, "{}", 600, *quoted)

    def release(self, token=TOKEN):
        return self.redis.command("EVAL", self.scripts["VOICE_RELEASE"], 1, self.lock, token)

    def kept(self):
        return self.redis.command("GET", self.summary)

    def test_no_reading_is_marked_and_no_lock_is_made(self):
        self.assertEqual(self.forget(MARK_A), 0)
        self.assertEqual(self.redis.command("EXISTS", self.lock), 0)

    def test_a_mark_is_added_once_and_the_lock_still_ends_when_it_did(self):
        self.take()
        self.assertEqual(self.forget(MARK_A, MARK_A), 1)
        self.assertEqual(self.forget(MARK_A), 1)
        self.assertEqual(self.redis.command("GET", self.lock), f"{TOKEN}|{MARK_A}")
        self.assertTrue(0 < self.redis.command("TTL", self.lock) <= 120)

    def test_a_lock_with_no_room_is_let_go_never_cut(self):
        self.take()
        room = len(f"{TOKEN}|{MARK_A}")
        self.assertEqual(self.forget(MARK_A, most=room), 1)
        self.assertEqual(self.forget(MARK_B, most=room), 2)
        self.assertEqual(self.redis.command("EXISTS", self.lock), 0)
        self.assertEqual(self.keep(), 0)
        self.assertIsNone(self.kept())

    def test_an_unmarked_reading_is_kept_and_let_go(self):
        self.take()
        self.assertEqual(self.keep(MARK_A), 1)
        self.assertEqual(self.kept(), "{}")
        self.assertTrue(0 < self.redis.command("TTL", self.summary) <= 600)
        self.assertEqual(self.redis.command("EXISTS", self.lock), 0)

    def test_a_marked_reading_is_kept_only_when_it_quotes_no_marked_words(self):
        self.take()
        self.forget(MARK_A)
        self.assertEqual(self.keep(MARK_B, MARK_A), 0)
        self.assertIsNone(self.kept())
        self.assertEqual(self.redis.command("EXISTS", self.lock), 0)
        self.take()
        self.forget(MARK_A)
        self.assertEqual(self.keep(MARK_B), 1)
        self.assertEqual(self.kept(), "{}")

    def test_another_readings_lock_is_neither_written_under_nor_let_go(self):
        for held in (OTHER, f"{OTHER}|{MARK_A}", f"{TOKEN}x", f"x{TOKEN}|{MARK_A}"):
            with self.subTest(held=held):
                self.take(held)
                self.assertEqual(self.keep(), 0)
                self.assertIsNone(self.kept())
                self.assertEqual(self.release(), 0)
                self.assertEqual(self.redis.command("GET", self.lock), held)

    def test_a_reading_lets_go_of_its_lock_marked_or_not(self):
        self.take()
        self.assertEqual(self.release(), 1)
        self.take()
        self.forget(MARK_A)
        self.assertEqual(self.release(), 1)
        self.assertEqual(self.release(), 0)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(VoiceLock))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
