"""lib/community-files.ts TAKE_PLACE, UNDO_PLACE and GIVE_PLACE as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

SECONDS = 3600


class PicturePlace(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/community-files.ts").read_text(encoding="utf-8")
        cls.scripts = {}
        for name in ("TAKE_PLACE", "UNDO_PLACE", "GIVE_PLACE"):
            match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
            if not match or "${" in match[1] or "\\" in match[1]:
                raise RuntimeError("Expected static Lua")
            cls.scripts[name] = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:picture-place:" + uuid.uuid4().hex + ":"
        self.count, self.one, self.two = (prefix + name for name in ("count", "one", "two"))

    def tearDown(self):
        try:
            self.redis.command("DEL", self.count, self.one, self.two)
        finally:
            self.redis.close()

    def run_script(self, name, mark, *args):
        return self.redis.command("EVAL", self.scripts[name], 2, self.count, mark, *args)

    def counted(self):
        return self.redis.command("GET", self.count)

    def test_a_take_counts_and_marks_itself_for_an_hour(self):
        self.assertEqual((self.run_script("TAKE_PLACE", self.one, 1, SECONDS), self.counted()), (1, "1"))
        self.assertTrue(0 < self.redis.command("TTL", self.one) <= SECONDS)
        self.assertEqual(self.redis.command("TTL", self.count), -1)

    def test_past_the_limit_nothing_is_left(self):
        self.run_script("TAKE_PLACE", self.one, 1, SECONDS)
        self.assertEqual((self.run_script("TAKE_PLACE", self.two, 1, SECONDS), self.counted(), self.redis.command("EXISTS", self.two)), (0, "1", 0))

    def test_only_a_take_that_landed_is_undone_and_once(self):
        self.run_script("TAKE_PLACE", self.one, 5, SECONDS)
        self.assertEqual((self.run_script("UNDO_PLACE", self.two, SECONDS), self.counted()), (0, "1"))
        self.assertEqual((self.run_script("UNDO_PLACE", self.one, SECONDS), self.counted()), (1, "0"))
        self.assertEqual((self.run_script("UNDO_PLACE", self.one, SECONDS), self.counted()), (0, "0"))

    def test_a_take_that_arrives_after_its_undo_counts_nothing(self):
        self.redis.command("SET", self.count, 1)
        self.assertEqual((self.run_script("UNDO_PLACE", self.one, SECONDS), self.counted()), (0, "1"))
        self.assertTrue(0 < self.redis.command("TTL", self.one) <= SECONDS)
        self.assertEqual((self.run_script("TAKE_PLACE", self.one, 5, SECONDS), self.counted()), (0, "1"))

    def test_an_undo_never_writes_the_count_of_an_erased_store(self):
        self.redis.command("SET", self.one, "1")
        self.assertEqual((self.run_script("UNDO_PLACE", self.one, SECONDS), self.counted()), (1, None))

    def test_a_place_goes_back_once_however_often_it_is_asked(self):
        self.redis.command("SET", self.count, 2)
        self.assertEqual((self.run_script("GIVE_PLACE", self.one, SECONDS), self.run_script("GIVE_PLACE", self.one, SECONDS), self.counted()), (1, 0, "1"))
        self.assertTrue(0 < self.redis.command("TTL", self.one) <= SECONDS)

    def test_a_place_given_back_never_writes_the_count_of_an_erased_store(self):
        self.assertEqual((self.run_script("GIVE_PLACE", self.one, SECONDS), self.counted()), (1, None))


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(PicturePlace))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
