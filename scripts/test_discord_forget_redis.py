"""lib/discord-store.ts FORGET_IF_SAME as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class DiscordForget(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/discord-store.ts").read_text(encoding="utf-8")
        match = re.search(r"export const FORGET_IF_SAME = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:discord-forget:" + uuid.uuid4().hex + ":"
        self.people, self.line, self.link = prefix + "people", prefix + "line", prefix + "link"
        self.redis.command("ZADD", self.line, 5, "store|ana")

    def tearDown(self):
        try:
            self.redis.command("DEL", self.people, self.line, self.link)
        finally:
            self.redis.close()

    def forget(self, row, link):
        if row is not None:
            self.redis.command("HSET", self.people, "ana", row)
        if link is not None:
            self.redis.command("SET", self.link, link)
        answer = self.redis.command("EVAL", self.script, 3, self.people, self.line, self.link, "ana", "as read", "store|ana")
        return [answer, self.redis.command("HGET", self.people, "ana"), self.redis.command("ZSCORE", self.line, "store|ana"), self.redis.command("GET", self.link)]

    def test_all_of_it_goes_while_the_row_is_the_one_read(self):
        self.assertEqual(self.forget("as read", "ana"), [1, None, None, None])

    def test_another_accounts_link_stays(self):
        self.assertEqual(self.forget("as read", "bo"), [1, None, None, "bo"])

    def test_nothing_goes_with_another_row_or_none(self):
        self.assertEqual(self.forget(None, "ana"), [0, None, "5", "ana"])
        self.assertEqual(self.forget("written since", "ana"), [0, "written since", "5", "ana"])


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(DiscordForget))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
