"""The two scripts of a payout file (lib/affiliate-payouts.ts): kept, and written down whole or not at all, on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

SOURCE = (Path(__file__).resolve().parents[1] / "lib/affiliate-payouts.ts").read_text(encoding="utf-8")


def lua(name):
    match = re.search(r"const " + name + r" = `([^`]+)`;", SOURCE)
    if not match or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


def script(name):
    text = lua(name).replace("${PAY_FILE_GUARD}", lua("PAY_FILE_GUARD"))
    if "${" in text:
        raise RuntimeError("Expected only the guard inside the Lua")
    return text


class PayFile(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.KEEP = script("KEEP_PAY_FILE")
        cls.WRITE = script("WRITE_PAY_FILE")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:pay-file:" + uuid.uuid4().hex
        self.live, self.erasing, self.files, self.lock, self.people, self.payouts = self.keys = [
            prefix + ":" + name for name in ("live", "erasing", "files", "lock", "people", "payouts")
        ]
        self.redis.command("SET", self.live, "the-ref")
        self.redis.command("SET", self.lock, "mine")
        self.redis.command("HSET", self.files, "f1", "text", "f2", "other", "f3", "apart")
        self.redis.command("HSET", self.people, "ana", "{}", "bea", "{}")
        self.redis.command("HSET", self.payouts, "p0", "before")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def keep(self, *drop, stats="", ref="the-ref"):
        return self.redis.command("EVAL", self.KEEP, 4, *self.keys[:4], "field", stats, ref, "mine", "new", "lines", 1000, *drop)

    def write(self, lines=(("ana", "p1", "one"), ("bea", "p2", "two")), text="text", count=1, drop=("f1", "f2"), stats=""):
        flat = [part for line in lines for part in line]
        return self.redis.command("EVAL", self.WRITE, 6, *self.keys, "field", stats, "the-ref", "mine", "f1", text, count, len(drop), *drop, *flat)

    def held(self):
        return sorted(self.redis.command("HKEYS", self.files)), sorted(self.redis.command("HKEYS", self.payouts))

    def test_kept_with_its_expiry_and_the_others_let_go(self):
        self.assertEqual(self.keep("f1", "f2"), 1)
        self.assertEqual(self.held()[0], ["f3", "new"])
        self.assertEqual(self.redis.command("HGET", self.files, "new"), "lines")
        self.assertIn(self.redis.command("TTL", self.files), (999, 1000))

    def test_written_whole_and_let_go(self):
        self.assertEqual(self.write(), [1])
        self.assertEqual(self.held(), (["f3"], ["p0", "p1", "p2"]))
        self.assertEqual(self.redis.command("HMGET", self.payouts, "p1", "p2"), ["one", "two"])
        self.assertEqual(self.write(count=3), 3)
        self.assertEqual(self.held(), (["f3"], ["p0", "p1", "p2"]))

    def test_a_line_whose_affiliate_is_gone_is_named_and_not_written(self):
        self.redis.command("HDEL", self.people, "ana")
        self.assertEqual(self.write(), [1, 1])
        self.assertEqual(self.held(), (["f3"], ["p0", "p2"]))
        self.redis.command("HDEL", self.people, "bea")
        self.redis.command("HSET", self.files, "f1", "text")
        self.assertEqual(self.write(count=2), [1, 1, 2])
        self.assertEqual(self.held(), (["f3"], ["p0", "p2"]))

    def test_past_a_thousand_lines(self):
        people = [f"a{n}" for n in range(2100)]
        for start in range(0, 2100, 500):
            self.redis.command("HSET", self.people, *[part for one in people[start:start + 500] for part in (one, "{}")])
        self.redis.command("HDEL", self.people, "a1500")
        self.assertEqual(self.write(lines=[(one, "p" + one, "x" + one) for one in people]), [1, 1501])
        self.assertEqual(self.redis.command("HLEN", self.payouts), 2100)
        self.assertEqual(self.redis.command("HMGET", self.payouts, "pa0", "pa1499", "pa1500", "pa1501", "pa2099"), ["xa0", "xa1499", None, "xa1501", "xa2099"])

    def refused(self, answer):
        before = self.held()
        self.assertEqual(self.write(), answer)
        self.assertEqual(self.keep("f2"), answer)
        self.assertEqual(self.held(), before)

    def test_nothing_without_the_lock(self):
        self.redis.command("SET", self.lock, "theirs")
        self.refused(2)
        self.redis.command("DEL", self.lock)
        self.refused(2)

    def test_nothing_once_the_store_is_gone_moved_or_being_erased(self):
        self.redis.command("HSET", self.erasing, "field", "1")
        self.refused(0)
        self.redis.command("DEL", self.erasing)
        self.redis.command("SET", self.live, "another-ref")
        self.refused(0)
        self.redis.command("DEL", self.live)
        self.refused(0)

    def test_a_store_from_before_ids_is_told_by_its_statistics_id(self):
        self.redis.command("SET", self.live, json.dumps({"statsId": "s2"}))
        self.assertEqual([self.write(stats="s1"), self.keep(stats="s1")], [0, 0])
        self.redis.command("SET", self.live, "not a record")
        self.assertEqual([self.write(stats="s1"), self.keep(stats="s1")], [-1, -1])
        self.assertEqual(self.held(), (["f1", "f2", "f3"], ["p0"]))
        self.redis.command("SET", self.live, json.dumps({"statsId": "s1"}))
        self.assertEqual([self.keep(stats="s1"), self.write(stats="s1")], [1, [1]])

    def test_nothing_over_another_text_or_another_count(self):
        before = self.held()
        self.assertEqual([self.write(text="else"), self.write(count=0), self.write(count=2)], [3, 3, 3])
        self.redis.command("HDEL", self.files, "f1")
        self.assertEqual(self.write(), 3)
        self.assertEqual(self.held()[1], before[1])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(PayFile)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
