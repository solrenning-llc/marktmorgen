"""lib/community-member-write.ts MEMBER_WRITE as written, synthetic keys on disposable loopback Redis: what a member says
is written only while the record of everybody it needs is there, in the same step, and nothing is written otherwise."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class MemberWrite(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"export const MEMBER_WRITE = `([^`]+)`;", (ROOT / "lib/community-member-write.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:community-member-write:" + uuid.uuid4().hex
        self.members, self.chat, self.room, self.days = [prefix + end for end in (":m", ":dm", ":ch", ":in")]
        self.redis.command("HSET", self.members, "ana", "{}", "ben", "{}")

    def tearDown(self):
        try:
            self.redis.command("DEL", self.members, self.chat, self.room, self.days)
        finally:
            self.redis.close()

    def write(self, people, *calls, keys=None):
        named = keys or [self.members, self.chat, self.room, self.days]
        words = [str(len(people)), *people]
        for name, place, *rest in calls:
            words += [name, str(place), str(len(rest)), *[str(word) for word in rest]]
        return self.redis.command("EVAL", self.script, len(named), *named, *words)

    def test_every_command_while_all_are_there(self):
        calls = [("RPUSH", 2, "one"), ("RPUSH", 2, "two"), ("LTRIM", 2, -1, -1), ("ZADD", 3, 1, "a"), ("ZADD", 3, "NX", 9, "a"), ("ZREMRANGEBYRANK", 3, 0, -2),
                 ("HSETNX", 4, "ana", "1"), ("HSET", 4, "ana", "2"), ("EXPIREAT", 4, 4102444800)]
        self.assertEqual(self.write(["ana", "ben"], *calls), [1, 1, 2, "OK", 1, 0, 0, 1, 0, 1])
        self.assertEqual(self.redis.command("LRANGE", self.chat, 0, -1), ["two"])
        self.assertEqual(float(self.redis.command("ZSCORE", self.room, "a")), 1)
        self.assertEqual(self.redis.command("HGET", self.days, "ana"), "2")
        self.assertGreater(self.redis.command("TTL", self.days), 0)

    def test_what_a_no_takes_away(self):
        self.write(["ana"], ("RPUSH", 2, "one"), ("ZADD", 3, 1, "a"))
        self.assertEqual(self.write(["ana"], ("ZREM", 3, "a"), ("DEL", 2)), [1, 1, 1])
        self.assertEqual(self.write(["ana"], ("DEL", 2)), [1, 0])
        self.assertEqual(self.redis.command("EXISTS", self.chat), 0)
        self.assertEqual(self.redis.command("EXISTS", self.room), 0)

    def test_nothing_once_one_is_gone(self):
        self.redis.command("HDEL", self.members, "ben")
        for people in (["ben"], ["ana", "ben"], ["ben", "ana"]):
            self.assertEqual(self.write(people, ("RPUSH", 2, "one"), ("HSET", 4, "ana", "1")), [0], people)
        self.assertEqual(self.redis.command("EXISTS", self.chat), 0)
        self.assertEqual(self.redis.command("EXISTS", self.days), 0)

    def test_nobody_needed(self):
        self.assertEqual(self.write([], ("RPUSH", 2, "one")), [1, 1])

    def test_a_call_it_does_not_take_writes_nothing(self):
        good = ("RPUSH", 2, "one")
        for calls in ([good, ("SET", 2, "x")], [good, ("ZREM", 3)], [good, ("RPUSH", 9, "x")], [good, ("RPUSH", 1, "x")], [good, ("RPUSH", 2)], []):
            self.assertEqual(self.write(["ana"], *calls), [-1], calls)
        self.assertEqual(self.write(["ana", "ben", "cat"], good), [-1])
        for words in (["1", "ana", "RPUSH", "2", "2", "one"], ["x", "RPUSH", "2", "1", "one"], ["-1", "RPUSH", "2", "1", "one"], ["1", "ana", "RPUSH", "2", "x", "one"]):
            self.assertEqual(self.redis.command("EVAL", self.script, 2, self.members, self.chat, *words), [-1], words)
        self.assertEqual(self.redis.command("EXISTS", self.chat), 0)


def main():
    result = unittest.TextTestRunner(verbosity=1).run(unittest.defaultTestLoader.loadTestsFromTestCase(MemberWrite))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
