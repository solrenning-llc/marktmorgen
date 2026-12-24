"""lib/community-mail.ts HOLD_PLACE as written, synthetic keys on disposable loopback Redis."""
import concurrent.futures
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

MOST = 3


class AnnouncementHold(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/community-mail.ts").read_text(encoding="utf-8")
        match = re.search(r"export const HOLD_PLACE = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        self.held = "marktmorgen:integration:announcement-hold:" + uuid.uuid4().hex

    def tearDown(self):
        try:
            self.redis.command("DEL", self.held)
        finally:
            self.redis.close()

    def take(self, name, redis=None):
        return (redis or self.redis).command("EVAL", self.script, 1, self.held, name, MOST, 600)

    def test_places_are_given_up_to_the_most_and_one_held_is_kept(self):
        self.assertEqual([self.take(name) for name in ("a", "b", "c", "d")], [1, 1, 1, 0])
        self.assertEqual(self.take("a"), 1)
        self.assertEqual(self.redis.command("SCARD", self.held), MOST)
        self.assertTrue(0 < self.redis.command("TTL", self.held) <= 600)

    def test_a_place_given_back_is_taken_by_the_next(self):
        for name in ("a", "b", "c"):
            self.take(name)
        self.redis.command("SREM", self.held, "b")
        self.assertEqual([self.take("d"), self.take("e")], [1, 0])

    def test_sends_held_at_the_same_moment_never_pass_the_most(self):
        def one(name):
            redis = Redis()
            try:
                return self.take(name, redis)
            finally:
                redis.close()

        with concurrent.futures.ThreadPoolExecutor(max_workers=12) as pool:
            answers = list(pool.map(one, [f"send-{i}" for i in range(48)]))
        self.assertEqual(sum(answers), MOST)
        self.assertEqual(self.redis.command("SCARD", self.held), MOST)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(AnnouncementHold))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
