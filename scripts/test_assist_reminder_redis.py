"""The two scripts that keep a checkout reminder's yes (lib/assistant-reminder.ts), synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

REF, STATS = "store:ref", "s" * 32
YES = '{"e":"buyer@example.test"}'


class AssistReminder(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/assistant-reminder.ts").read_text(encoding="utf-8")
        cls.SCRIPTS = {}
        for name in ("KEEP_IF_STORE_LIVE", "REQUEUE_IF_STORE_LIVE"):
            match = re.search(r"const " + name + r" = `([^`]+)`;", source)
            if not match or "${" in match[1] or "\\" in match[1]:
                raise RuntimeError("Expected static Lua")
            cls.SCRIPTS[name] = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:assist-reminder:" + uuid.uuid4().hex + ":"
        self.live, self.erasing, self.yes, self.queue, self.who, self.people = self.keys = [
            prefix + name for name in ("live", "erasing", "yes", "queue", "who", "people")
        ]
        self.redis.command("SET", self.live, REF)

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def keep(self, stats=""):
        return self.redis.command(
            "EVAL", self.SCRIPTS["KEEP_IF_STORE_LIVE"], 6, *self.keys,
            "field", stats, REF, YES, 600, 1000, "member", "session", "print", 900,
        )

    def requeue(self, stats=""):
        return self.redis.command(
            "EVAL", self.SCRIPTS["REQUEUE_IF_STORE_LIVE"], 4, self.live, self.erasing, self.yes, self.queue,
            "field", stats, REF, '{"r":1}', 600, 2000, "again",
        )

    def left(self):
        return [
            self.redis.command("GET", self.yes),
            self.redis.command("ZRANGE", self.queue, 0, -1),
            self.redis.command("SMEMBERS", self.who),
        ]

    def deleted(self, seconds_ago):
        now = int(self.redis.command("TIME")[0])
        self.redis.command("HSET", self.people, "print", str(now - seconds_ago))

    def test_a_live_store_keeps_all_three_for_the_time_given(self):
        self.assertEqual([self.keep(), self.left()], [1, [YES, ["member"], ["session"]]])
        for key in (self.yes, self.who):
            self.assertTrue(590 < self.redis.command("TTL", key) <= 600)

    def test_a_store_gone_moved_or_erasing_keeps_nothing(self):
        def erasing():
            self.redis.command("SET", self.live, REF)
            self.redis.command("HSET", self.erasing, "field", "1")

        for change in (lambda: self.redis.command("DEL", self.live), lambda: self.redis.command("SET", self.live, "store:other"), erasing):
            change()
            self.assertEqual([self.keep(), self.requeue(), self.left()], [0, 0, [None, [], []]])

    def test_a_store_from_before_ids_is_told_by_its_record(self):
        self.redis.command("SET", self.live, json.dumps({"statsId": STATS}))
        self.assertEqual([self.keep(STATS), self.requeue(STATS)], [1, 1])
        for record, answer in ((json.dumps({"statsId": "other"}), 0), ("{", -1), ("7", -1)):
            self.redis.command("SET", self.live, record)
            self.assertEqual([self.keep(STATS), self.requeue(STATS)], [answer, answer], record)

    def test_a_buyer_deleted_a_moment_ago_is_not_kept(self):
        self.deleted(10)
        self.assertEqual([self.keep(), self.left()], [0, [None, [], []]])
        self.deleted(2_000)
        self.assertEqual(self.keep(), 1)
        self.redis.command("HSET", self.people, "print", "soon")
        self.assertEqual(self.keep(), -1)

    def test_a_yes_deleted_meanwhile_is_not_put_back(self):
        self.assertEqual([self.requeue(), self.left()], [0, [None, [], []]])
        self.keep()
        self.assertEqual([self.requeue(), self.left()], [1, ['{"r":1}', ["member", "again"], ["session"]]])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(AssistReminder)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
