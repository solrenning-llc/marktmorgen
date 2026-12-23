"""The script that deletes a closed store's host's calendar (lib/closed-store-data.ts), synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class HostCalendarLast(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/closed-store-data.ts").read_text(encoding="utf-8")
        match = re.search(r"export const HOST_CALENDAR_LAST = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:host-calendar:" + uuid.uuid4().hex + ":"
        self.calendar = [prefix + name for name in ("cfg", "good", "err", "lock")]
        self.index, self.account, self.first, self.team = self.read = [prefix + name for name in ("index", "account", "first", "team")]
        for key in self.calendar[:3]:
            self.redis.command("SET", key, "kept")
        self.redis.command("SADD", self.index, "a", "b")
        self.redis.command("SET", self.team, "a team")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.calendar, *self.read)
        finally:
            self.redis.close()

    def last(self):
        keys = self.calendar + self.read
        return self.redis.command("EVAL", self.SCRIPT, len(keys), *keys, 2, json.dumps([["a", "b"], []]), "", "a team")

    def left(self):
        return self.redis.command("EXISTS", *self.calendar)

    def test_nothing_changed_deletes_the_calendar(self):
        self.assertEqual([self.last(), self.left(), self.last()], [3, 0, 0])

    def test_an_id_that_left_a_set_changes_nothing(self):
        self.redis.command("SREM", self.index, "b")
        self.assertEqual([self.last(), self.left()], [3, 0])

    def test_any_change_that_may_be_another_store_keeps_it(self):
        for change, back in (
            (("SADD", self.index, "c"), ("SREM", self.index, "c")),
            (("SADD", self.account, "a"), ("SREM", self.account, "a")),
            (("SET", self.first, "a store"), ("DEL", self.first)),
            (("SET", self.team, "another team"), ("SET", self.team, "a team")),
            (("DEL", self.team), ("SET", self.team, "a team")),
        ):
            self.redis.command(*change)
            self.assertEqual([self.last(), self.left()], [-1, 3], change)
            self.redis.command(*back)
        self.assertEqual(self.last(), 3)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(HostCalendarLast)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
