"""The script that keeps a copy only when nobody it names was deleted (lib/store-live-copy.ts KEEP_UNLESS_ERASED_LIVE), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class ReadingCopy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/store-live-copy.ts").read_text(encoding="utf-8")
        match = re.search(r"export const KEEP_UNLESS_ERASED_LIVE = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:reading-copy:" + uuid.uuid4().hex + ":"
        self.live, self.erasing, self.copy, self.prints = self.keys = [prefix + name for name in ("live", "erasing", "copy", "prints")]
        self.redis.command("SET", self.live, "owner@example.test")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def keep(self, names, text="new"):
        return self.redis.command("EVAL", self.script, 4, *self.keys, "field", text, 3600, "", "owner@example.test", *names)

    def kept(self):
        return self.redis.command("GET", self.copy)

    def test_nobody_deleted_is_kept_with_its_time(self):
        self.redis.command("HSET", self.prints, "somebody-else", 1)
        self.assertEqual(self.keep(["ana", "ben"]), [])
        self.assertEqual(self.kept(), "new")
        self.assertGreater(self.redis.command("TTL", self.copy), 3590)

    def test_anybody_deleted_is_told_by_place_and_the_copy_goes(self):
        self.redis.command("SET", self.copy, "old")
        self.redis.command("HSET", self.prints, "ben", 1, "dee", 2)
        self.assertEqual(self.keep(["ana", "ben", "cy", "dee"]), [2, 4])
        self.assertIsNone(self.kept())

    def test_somebody_named_in_spite_of_one_deletion_is_not_kept_past_another(self):
        self.redis.command("HSET", self.prints, "ben", 100)
        self.assertEqual(self.keep(["ana", "ben=100"]), [])
        self.assertEqual(self.kept(), "new")
        for known in ("ben=99", "ben=1000", "ben=", "ben"):
            self.redis.command("SET", self.copy, "old")
            self.assertEqual(self.keep(["ana", known]), [2])
            self.assertIsNone(self.kept())
        self.redis.command("HDEL", self.prints, "ben")
        self.assertEqual(self.keep(["ana", "ben=100"]), [])
        self.assertEqual(self.kept(), "new")

    def test_a_store_gone_moved_or_being_erased_keeps_no_copy(self):
        for change in (("DEL", self.live), ("SET", self.live, "another@example.test"), ("HSET", self.erasing, "field", 1)):
            self.redis.command("SET", self.live, "owner@example.test")
            self.redis.command("SET", self.copy, "old")
            self.redis.command(*change)
            self.assertEqual(self.keep(["ana"]), [0])
            self.assertIsNone(self.kept())

    def test_more_names_than_one_call_can_pass(self):
        names = [f"buyer-{n}" for n in range(1, 20_002)]
        self.assertEqual(self.keep(names), [])
        self.assertEqual(self.kept(), "new")
        places = [1, 1000, 1001, 8001, 20_000, 20_001]
        for place in places:
            self.redis.command("HSET", self.prints, f"buyer-{place}", 1)
        self.assertEqual(self.keep(names), places)
        self.assertIsNone(self.kept())


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(ReadingCopy)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
