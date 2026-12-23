"""The script that keeps a copy only when nobody it names was deleted (lib/suppression.ts KEEP_UNLESS_ERASED), synthetic keys on disposable loopback Redis."""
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
        source = (Path(__file__).resolve().parents[1] / "lib/suppression.ts").read_text(encoding="utf-8")
        match = re.search(r"export const KEEP_UNLESS_ERASED = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:reading-copy:" + uuid.uuid4().hex + ":"
        self.copy, self.prints = self.keys = [prefix + name for name in ("copy", "prints")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def keep(self, names, text="new"):
        return self.redis.command("EVAL", self.script, 2, *self.keys, text, 3600, *names)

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
