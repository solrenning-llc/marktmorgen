"""The script that keeps a free copy's emailed link (lib/free.ts), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class FreeClaim(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/free.ts").read_text(encoding="utf-8")
        match = re.search(r"export const KEEP_CLAIM = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:free-claim:" + uuid.uuid4().hex + ":"
        self.claim, self.prints, self.live, self.erasing, self.notes = self.keys = [prefix + name for name in ("claim", "prints", "live", "erasing", "notes")]
        self.redis.command("SET", self.live, "ref")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def now(self):
        return int(self.redis.command("TIME")[0])

    def keep(self, notes=True, ref="ref", stats=""):
        keys = self.keys if notes else self.keys[:4]
        return self.redis.command("EVAL", self.SCRIPT, len(keys), *keys, "claim", 604800, 900, "print", ref, "field", stats, 5000, 1000, 34646400)

    def held(self):
        return [self.redis.command("GET", self.claim), self.redis.command("ZRANGE", self.notes, 0, -1)]

    def test_nobody_deleted(self):
        self.redis.command("ZADD", self.notes, 1000, "too old", 1001, "kept")
        self.assertEqual(self.keep(), 1)
        self.assertEqual(self.held(), ["claim", ["kept", self.claim]])
        self.assertEqual([self.redis.command("TTL", self.claim), self.redis.command("TTL", self.notes)], [604800, 34646400])
        self.assertEqual(self.redis.command("ZSCORE", self.notes, self.claim), "5000")

    def test_a_store_that_keeps_no_notes(self):
        self.assertEqual(self.keep(notes=False), 1)
        self.assertEqual(self.held(), ["claim", []])

    def test_deleted_during_the_request(self):
        for ago in (0, 890):
            self.redis.command("HSET", self.prints, "print", self.now() - ago)
            self.assertEqual([self.keep(), self.held()], [-1, [None, []]])

    def test_deleted_long_before(self):
        self.redis.command("HSET", self.prints, "print", self.now() - 960, "another", self.now())
        self.assertEqual([self.keep(), self.held()], [1, ["claim", [self.claim]]])

    def test_a_print_that_is_not_a_time(self):
        for value in ("yesterday", "", "-1", "1.5"):
            self.redis.command("HSET", self.prints, "print", value)
            self.assertEqual([self.keep(), self.held()], [-2, [None, []]])

    def test_a_store_gone_moved_or_being_erased(self):
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual([self.keep(), self.held()], [-1, [None, []]])
        self.redis.command("DEL", self.erasing)
        self.assertEqual([self.keep(ref="another"), self.held()], [-1, [None, []]])
        self.redis.command("DEL", self.live)
        self.assertEqual([self.keep(), self.held()], [-1, [None, []]])

    def test_a_store_from_before_ids(self):
        self.redis.command("SET", self.live, '{"statsId":"theirs"}')
        self.assertEqual([self.keep(ref="", stats="another"), self.held()], [-1, [None, []]])
        self.redis.command("SET", self.live, "{")
        self.assertEqual([self.keep(ref="", stats="theirs"), self.held()], [-2, [None, []]])
        self.redis.command("SET", self.live, '{"statsId":"theirs"}')
        self.assertEqual(self.keep(ref="", stats="theirs"), 1)
        self.assertEqual(self.keep(ref=""), 1)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(FreeClaim)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
