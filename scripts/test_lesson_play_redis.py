"""lib/lesson-play.ts PLAYING_IF as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class LessonPlay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/lesson-play.ts").read_text(encoding="utf-8")
        match = re.search(r"const PLAYING_IF = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        self.place = "marktmorgen:integration:lesson-play:" + uuid.uuid4().hex

    def tearDown(self):
        try:
            self.redis.command("DEL", self.place)
        finally:
            self.redis.close()

    def run_script(self, claim, token="", seconds=0):
        return self.redis.command("EVAL", self.script, 1, self.place, claim, token, seconds)

    def test_a_claim_is_replaced_by_its_token_for_its_seconds(self):
        self.redis.command("SET", self.place, "claim:a", "EX", 60)
        self.assertEqual((self.run_script("claim:a", "token", 900), self.redis.command("GET", self.place)), (1, "token"))
        self.assertTrue(890 <= self.redis.command("TTL", self.place) <= 900)

    def test_a_claim_is_let_go(self):
        self.redis.command("SET", self.place, "claim:a", "EX", 60)
        self.assertEqual((self.run_script("claim:a"), self.redis.command("EXISTS", self.place)), (1, 0))

    def test_another_press_keeps_its_place(self):
        self.redis.command("SET", self.place, "claim:b", "EX", 60)
        self.assertEqual((self.run_script("claim:a", "token", 900), self.run_script("claim:a")), (0, 0))
        self.assertEqual(self.redis.command("GET", self.place), "claim:b")

    def test_a_claim_that_ran_out_writes_nothing(self):
        self.assertEqual((self.run_script("claim:a", "token", 900), self.redis.command("EXISTS", self.place)), (0, 0))


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(LessonPlay))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
