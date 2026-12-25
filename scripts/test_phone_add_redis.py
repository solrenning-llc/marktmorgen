"""lib/phone-alerts.ts ADD_DEVICE_IF_LIVE as written, synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import time
import unittest
import uuid
from test_form_opportunity_redis import Redis

FIELD, REF, STATS = "field", "store:synthetic", "f" * 32


class PhoneAdd(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/phone-alerts.ts").read_text(encoding="utf-8")
        match = re.search(r"export const ADD_DEVICE_IF_LIVE = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:phone-add:" + uuid.uuid4().hex + ":"
        self.live, self.erasing, self.list = (prefix + name for name in ("live", "erasing", "list"))
        self.redis.command("SET", self.live, REF)

    def tearDown(self):
        try:
            self.redis.command("DEL", self.live, self.erasing, self.list)
        finally:
            self.redis.close()

    def add(self, read, text, stats=""):
        return self.redis.command("EVAL", self.script, 3, self.live, self.erasing, self.list, FIELD, stats, REF, read, text)

    def kept(self):
        return self.redis.command("GET", self.list)

    def test_a_live_store_keeps_its_list_with_no_expiry(self):
        self.assertEqual((self.add("", "one"), self.add("one", "two"), self.kept()), (1, 1, "two"))
        self.assertEqual(self.redis.command("TTL", self.list), -1)

    def test_a_list_changed_meanwhile_is_handed_back(self):
        self.assertEqual(self.add("one", "two"), [-1])
        self.redis.command("SET", self.list, "now")
        self.assertEqual((self.add("", "two"), self.add("one", "two"), self.kept()), ([-1, "now"], [-1, "now"], "now"))

    def test_a_store_erasing_moved_or_gone_gets_nothing(self):
        self.redis.command("HSET", self.erasing, FIELD, 1)
        self.assertEqual(self.add("", "one"), 0)
        self.redis.command("DEL", self.erasing)
        self.redis.command("SET", self.live, "store:another")
        self.assertEqual(self.add("", "one"), 0)
        self.redis.command("DEL", self.live)
        self.assertEqual((self.add("", "one"), self.kept()), (0, None))

    def test_a_store_from_before_ids_is_known_by_its_record(self):
        self.redis.command("SET", self.live, json.dumps({"statsId": STATS}))
        self.assertEqual((self.add("", "one", STATS), self.kept()), (1, "one"))
        for record, answer in ((json.dumps({"statsId": "0" * 32}), 0), ("{}", 0), ("not json", -2), ("7", -2)):
            self.redis.command("SET", self.live, record)
            self.assertEqual((self.add("one", "two", STATS), self.kept()), (answer, "one"), record)
        # A name cut in the middle of an emoji leaves half of it in the record; an escaped backslash before "u" is no escape.
        for number, name in enumerate(("Shop " + chr(92) + "ud83c", chr(92) * 2 + "ud83c", chr(92) * 3 + "uDF89 x")):
            self.redis.command("SET", self.live, '{"name":"' + name + '","statsId":"' + STATS + '"}')
            self.redis.command("SET", self.list, "one")
            self.assertEqual((self.add("one", "two", STATS), self.kept()), (1, "two"), name)
        self.redis.command("SET", self.list, "one")
        self.redis.command("DEL", self.live)
        self.assertEqual((self.add("one", "two", STATS), self.kept()), (0, "one"))

    def test_a_long_run_of_backslashes_takes_no_longer_than_other_words(self):
        # Redis answers nobody while a script runs: its time must grow with the text and no more.
        self.redis.command("SET", self.live, '{"bio":"' + chr(92) * 40_000 + '","statsId":"' + STATS + '"}')
        began = time.monotonic()
        self.assertEqual((self.add("", "one", STATS), self.kept()), (1, "one"))
        self.assertLess(time.monotonic() - began, 1.5)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(PhoneAdd))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
