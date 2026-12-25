"""lib/creator-research-room.ts KEEP_RESEARCH_ANSWER as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class ResearchAnswer(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/creator-research-room.ts").read_text(encoding="utf-8")
        match = re.search(r"export const KEEP_RESEARCH_ANSWER = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1].replace("\\\\", "\\")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:research-answer:" + uuid.uuid4().hex + ":"
        self.keys = [prefix + name for name in ("answers", "address-mark", "account-mark")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def answer(self, account="", most=10, today=0, reserve=4):
        row = '{"reservedFor":"' + account + '"}' if account else "plain"
        return self.redis.command("EVAL", self.script, 3, *self.keys, most, row, today, 1, 5, reserve, account, "plain")

    def held(self):
        return self.redis.command("LRANGE", self.keys[0], 0, -1)

    def test_an_answer_is_kept_while_no_deletion_is_under_way(self):
        self.assertEqual(self.answer(), 1)
        self.assertEqual(self.answer("a1"), 2)
        self.assertEqual(self.held(), ['{"reservedFor":"a1"}', "plain"])

    def test_either_mark_keeps_nothing_until_it_lifts(self):
        for mark in self.keys[1:]:
            with self.subTest(mark=mark):
                self.redis.command("DEL", self.keys[0])
                self.redis.command("SET", mark, "1", "EX", 60)
                for account in ("", "a1"):
                    self.assertEqual(self.answer(account), -1)
                self.assertEqual(self.redis.command("EXISTS", self.keys[0]), 0)
                self.redis.command("DEL", mark)
                self.assertEqual(self.answer("a1"), 1)

    def test_the_other_refusals_are_as_before(self):
        self.assertEqual(self.answer("a1"), 1)
        self.assertEqual(self.answer("a1"), "already")
        self.assertEqual(self.answer(today=9), "busy:5")
        self.assertEqual(self.answer(most=1, reserve=0), 0)
        self.assertEqual(len(self.held()), 1)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(ResearchAnswer))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
