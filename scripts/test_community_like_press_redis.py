"""lib/community.ts LIKE_PRESS as written, synthetic keys on disposable loopback Redis: a member's like is added only
while their record is there, in the same step (#6056), with its trace entry and the author's point, or not at all."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


def text(path, name):
    match = re.search(r"export const " + name + r" = `([^`]+)`;", (ROOT / path).read_text(encoding="utf-8"))
    if not match:
        raise RuntimeError("Expected " + name)
    return match[1]


class LikePress(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        write = text("lib/order-data.ts", "ORDER_WRITE")
        # Put together in lib/community.ts exactly this way: ORDER_WRITE below its first line.
        hole = '${ORDER_WRITE.slice(ORDER_WRITE.indexOf("\\n") + 1)}'
        press = text("lib/community.ts", "LIKE_PRESS")
        if press.count(hole) != 1 or "${" in write:
            raise RuntimeError("Expected ORDER_WRITE inside LIKE_PRESS, once")
        cls.script = press.replace(hole, write.split("\n", 1)[1])

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:community-like-press:" + uuid.uuid4().hex
        self.room, self.total, self.today, self.lock, self.likes, self.trace, self.members = self.keys = [
            prefix + end for end in (":room", ":total", ":today", ":lock", ":likes", ":trace", ":m")
        ]
        self.redis.command("SET", self.lock, "tok")
        self.member("ben")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def member(self, who):
        self.redis.command("HSET", self.members, who, json.dumps({"k": who, "e": who + "@example.com", "removed": False, "muted": False}))

    def press(self, held, recorded, token="tok", author="ben"):
        point = ["ZINCRBY", 2, 2, 1, "ben", "ZINCRBY", 3, 2, 1, "ben"]
        return self.redis.command("EVAL", self.script, len(self.keys), *self.keys, 2, *point, author, token, "ana", "l:p1", held, 1 if author else 0, recorded)

    def kept(self):
        return [self.redis.command("SMEMBERS", self.likes), self.redis.command("SMEMBERS", self.trace), self.redis.command("ZSCORE", self.total, "ben")]

    def test_a_member_likes_and_takes_it_back(self):
        self.member("ana")
        self.assertEqual(self.press(0, 1)[:3], [1, 1, 1])
        self.assertEqual([self.kept()[0], self.kept()[1], float(self.kept()[2])], [["ana"], ["l:p1"], 1])
        self.assertEqual(self.press(1, 1), [1, 0, 1, 0])
        self.assertEqual(self.kept()[:2], [[], []])

    def test_nothing_is_kept_for_a_member_whose_record_is_gone(self):
        self.assertEqual(self.press(0, 1), [3])
        self.assertEqual(self.kept(), [[], [], None])
        self.assertEqual(self.redis.command("EXISTS", self.room), 0)

    def test_a_like_is_taken_back_with_no_record(self):
        self.redis.command("SADD", self.likes, "ana")
        self.redis.command("SADD", self.trace, "l:p1")
        self.assertEqual(self.press(1, 1, author=""), [1, 0, 1, 0])
        self.assertEqual(self.kept()[:2], [[], []])

    def test_the_creator_and_somebody_let_in_with_no_record(self):
        self.assertEqual(self.press(0, 0, author=""), [1, 1, 1, 0])
        self.assertEqual(self.kept()[:2], [["ana"], ["l:p1"]])

    def test_the_lock_and_the_like_as_read_come_first(self):
        self.assertEqual(self.press(0, 1, token="other"), [0])
        self.assertEqual(self.press(1, 1), [2])


def main():
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(LikePress))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
