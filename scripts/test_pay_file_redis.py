"""The two scripts of a payout file (lib/affiliate-payouts.ts): kept, and written down whole or not at all, on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

SOURCE = (Path(__file__).resolve().parents[1] / "lib/affiliate-payouts.ts").read_text(encoding="utf-8")


ROOM = (Path(__file__).resolve().parents[1] / "lib/store-data.ts").read_text(encoding="utf-8")


def lua(name, source=SOURCE):
    match = re.search(r"const " + name + r" = `([^`]+)`;", source)
    if not match or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


def script(name):
    text = lua(name).replace("${PAY_FILE_GUARD}", lua("PAY_FILE_GUARD")).replace("${TAKE_DATA}", lua("TAKE_DATA", ROOM))
    if "${" in text:
        raise RuntimeError("Expected only the guard and the data room inside the Lua")
    return text


def person(one):
    return json.dumps({"id": one, "email": one + "@example.com", "code": one})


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
        self.live, self.erasing, self.files, self.lock, self.people, self.payouts, self.room = self.keys = [
            prefix + ":" + name for name in ("live", "erasing", "files", "lock", "people", "payouts", "room")
        ]
        self.redis.command("SET", self.live, "the-ref")
        self.redis.command("SET", self.lock, "mine")
        self.redis.command("HSET", self.files, "f1", "text", "f2", "other", "f3", "apart")
        self.redis.command("HSET", self.people, "ana", person("ana"), "bea", person("bea"))
        self.redis.command("HSET", self.room, "#", 100, "aff:payouts", 100)
        self.redis.command("HSET", self.payouts, "p0", "before")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def keep(self, *drop, stats="", ref="the-ref"):
        return self.redis.command("EVAL", self.KEEP, 4, *self.keys[:4], "field", stats, ref, "mine", "new", "lines", 1000, *drop)

    def write(self, lines=(("ana", "p1", "one"), ("bea", "p2", "two")), text="text", count=1, drop=("f1", "f2"), stats="", limit=1000, size=64):
        flat = [part for line in lines for part in line]
        return self.redis.command("EVAL", self.WRITE, 7, *self.keys, "field", stats, "the-ref", "mine", "f1", text, count, limit, "2026-12", "aff:payouts", size, len(drop), *drop, *flat)

    def held(self):
        return sorted(self.redis.command("HKEYS", self.files)), sorted(self.redis.command("HKEYS", self.payouts))

    def taken(self):
        return self.redis.command("HMGET", self.room, "#", "aff:payouts")

    def test_kept_with_its_expiry_and_the_others_let_go(self):
        self.assertEqual(self.keep("f1", "f2"), 1)
        self.assertEqual(self.held()[0], ["f3", "new"])
        self.assertEqual(self.redis.command("HGET", self.files, "new"), "lines")
        self.assertIn(self.redis.command("TTL", self.files), (999, 1000))

    def test_written_whole_and_let_go(self):
        self.assertEqual(self.write(), [1, 164])
        self.assertEqual(self.taken(), ["164", "164"])
        self.assertEqual(self.held(), (["f3"], ["p0", "p1", "p2"]))
        self.assertEqual(self.redis.command("HMGET", self.payouts, "p1", "p2"), ["one", "two"])
        self.assertEqual(self.write(count=3), 3)
        self.assertEqual(self.held(), (["f3"], ["p0", "p1", "p2"]))

    def test_nothing_while_an_affiliate_does_not_read(self):
        before = self.held()
        for record in (None, "{", "[]", "7", person("bea"), json.dumps({"id": "ana", "code": "x"}), json.dumps({"id": "ana", "email": "x"})):
            self.redis.command("HDEL", self.people, "ana")
            if record is not None:
                self.redis.command("HSET", self.people, "ana", record)
            self.assertEqual(self.write(), 4)
            self.assertEqual((self.held(), self.taken()), (before, ["100", "100"]))

    def test_nothing_when_the_room_is_full_or_does_not_read(self):
        before = self.held()
        self.assertEqual(self.write(limit=163), [0, 100])
        self.assertEqual((self.held(), self.taken()), (before, ["100", "100"]))
        self.assertEqual(self.write(limit=164), [1, 164])
        self.redis.command("HSET", self.files, "f1", "text")
        self.redis.command("HSET", self.room, "#", "many")
        self.assertEqual(self.write(count=3), [-1, 0])

    def test_past_a_thousand_lines(self):
        people = [f"a{n}" for n in range(2100)]
        for start in range(0, 2100, 500):
            self.redis.command("HSET", self.people, *[part for one in people[start:start + 500] for part in (one, person(one))])
        lines = [(one, "p" + one, "x" + one) for one in people]
        self.redis.command("HDEL", self.people, "a1500")
        self.assertEqual(self.write(lines=lines), 4)
        self.assertEqual(self.redis.command("HLEN", self.payouts), 1)
        self.redis.command("HSET", self.people, "a1500", person("a1500"))
        self.assertEqual(self.write(lines=lines), [1, 164])
        self.assertEqual(self.redis.command("HLEN", self.payouts), 2101)
        self.assertEqual(self.redis.command("HMGET", self.payouts, "pa0", "pa999", "pa1000", "pa1500", "pa2099"), ["xa0", "xa999", "xa1000", "xa1500", "xa2099"])

    def refused(self, answer):
        before = self.held()
        self.assertEqual(self.write(), answer)
        self.assertEqual(self.keep("f2"), answer)
        self.assertEqual((self.held(), self.taken()), (before, ["100", "100"]))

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
        self.assertEqual([self.keep(stats="s1"), self.write(stats="s1")], [1, [1, 164]])

    def test_nothing_over_another_text_or_another_count(self):
        before = self.held()
        self.assertEqual([self.write(text="else"), self.write(count=0), self.write(count=2)], [3, 3, 3])
        self.assertEqual(self.taken(), ["100", "100"])
        self.redis.command("HDEL", self.files, "f1")
        self.assertEqual(self.write(), 3)
        self.assertEqual(self.held()[1], before[1])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(PayFile)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
