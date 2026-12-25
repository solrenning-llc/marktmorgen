"""lib/sales-page-store.ts WRITE_PAGE_LIVE as written, synthetic keys on disposable loopback Redis: a page, the version
before it and its section uses are written together, only while its store is live (#5255)."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid

from test_form_opportunity_redis import Redis


class PageWrite(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/sales-page-store.ts").read_text(encoding="utf-8")
        match = re.search(r"export const WRITE_PAGE_LIVE = `(-- marktmorgen:page-write-live:v1\n[\s\S]*?)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:page-write:" + uuid.uuid4().hex
        self.keys = [prefix + name for name in (":live", ":erasing", ":page", ":versions", ":now", ":left")]
        self.live, self.erasing, self.page, self.versions, self.now, self.left = self.keys
        self.redis.command("SET", self.live, "ref")
        self.redis.command("SADD", self.left, "p1", "p2")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def save(self, page="new", entry="was", stats="", most=2, taking=1):
        return self.redis.command("EVAL", self.script, len(self.keys), *self.keys, "field", stats, "ref", page, entry, most, "p1", taking)

    def kept(self):
        return [
            self.redis.command("GET", self.page),
            self.redis.command("LRANGE", self.versions, 0, -1),
            self.redis.command("SMEMBERS", self.now),
            sorted(self.redis.command("SMEMBERS", self.left)),
        ]

    def test_a_live_store_gets_all_of_it(self):
        self.redis.command("RPUSH", self.versions, "b", "a")
        self.redis.command("EXPIRE", self.versions, 60)
        self.assertEqual(self.save(), 1)
        self.assertEqual(self.kept(), ["new", ["was", "b"], ["p1"], ["p2"]])
        self.assertEqual(self.redis.command("TTL", self.versions), -1)

    def test_an_empty_page_is_forgotten_and_no_version_kept(self):
        self.redis.command("SET", self.page, "old")
        self.assertEqual(self.save(page="", entry="", taking=0), 1)
        self.assertEqual(self.kept(), [None, [], [], ["p2"]])

    def test_a_store_gone_moved_or_being_erased_gets_nothing(self):
        nothing = [None, [], [], ["p1", "p2"]]
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual([self.save(), self.kept()], [0, nothing])
        self.redis.command("DEL", self.erasing)
        self.redis.command("SET", self.live, "another")
        self.assertEqual([self.save(), self.kept()], [0, nothing])
        self.redis.command("DEL", self.live)
        self.assertEqual([self.save(), self.save(stats="s1"), self.kept()], [0, 0, nothing])

    def test_a_store_from_before_ids_is_told_by_its_own_record(self):
        nothing = [None, [], [], ["p1", "p2"]]
        self.redis.command("SET", self.live, json.dumps({"statsId": "s2"}))
        self.assertEqual([self.save(stats="s1"), self.kept()], [0, nothing])
        for record in ("{", "7"):
            self.redis.command("SET", self.live, record)
            self.assertEqual([self.save(stats="s1"), self.kept()], [-1, nothing])
        self.redis.command("SET", self.live, json.dumps({"statsId": "s1"}))
        self.assertEqual(self.save(stats="s1"), 1)
        self.assertEqual(self.kept(), ["new", ["was"], ["p1"], ["p2"]])

    def test_its_bill(self):
        # Two reads of the fence, the page, its version's three, two uses: the EVAL beside them, 9 (writePageCommands(2)).
        calls = lambda: sum(int(n) for n in re.findall(r"cmdstat_(?:hget|get|set|del|lpush|ltrim|persist|sadd|srem|eval):calls=(\d+)", self.redis.command("INFO", "commandstats")))
        before = calls()
        self.save()
        self.assertEqual(calls() - before, 9)


def main():
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(PageWrite))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
