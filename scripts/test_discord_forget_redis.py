"""lib/discord-store.ts FORGET_IF_SAME as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ANA, BO = "300000000000000031", "300000000000000032"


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
            self.redis.command("HSET", self.people, ANA, row)
        if link is not None:
            self.redis.command("SET", self.link, link)
        answer = self.redis.command("EVAL", self.script, 3, self.people, self.line, self.link, ANA, "as read", "store|ana")
        return [answer, self.redis.command("HGET", self.people, ANA), self.redis.command("ZSCORE", self.line, "store|ana"), self.redis.command("GET", self.link)]

    def test_all_of_it_goes_while_the_row_is_the_one_read(self):
        self.assertEqual(self.forget("as read", ANA), [1, None, None, None])

    def test_another_accounts_link_stays(self):
        self.assertEqual(self.forget("as read", BO), [1, None, None, BO])

    def test_one_whose_link_is_gone_is_forgotten_all_the_same(self):
        self.assertEqual(self.forget("as read", None), [1, None, None, None])

    def test_nothing_goes_with_another_row_or_none(self):
        self.assertEqual(self.forget(None, ANA), [0, None, "5", ANA])
        self.assertEqual(self.forget("written since", ANA), [0, "written since", "5", ANA])

    def test_nothing_goes_while_the_link_is_no_discord_id(self):
        for link in ("not-a-discord-id", "", "3000000000000000", "300000000000000031x", "3" * 21):
            self.assertEqual(self.forget("as read", link), [2, "as read", "5", link])

    def test_one_stopped_by_a_refusal_is_still_found_by_the_line(self):
        self.redis.command("HSET", self.people, ANA, "as read")
        self.redis.command("HSET", self.link, "a", "b")
        with self.assertRaises(RuntimeError):
            self.forget(None, None)
        self.assertEqual([self.redis.command("HGET", self.people, ANA), self.redis.command("ZSCORE", self.line, "store|ana")], ["as read", "5"])


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(DiscordForget))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
