"""How the script a visit reads its store with (lib/store.ts, STORE_FOR_HIT) takes a record's escapes.

Synthetic records on disposable loopback Redis. While a script runs Redis answers nobody, so its time must grow with the
record and no more, whatever words the store holds.
"""
import json
import os
from pathlib import Path
import re
import time
import unittest
import uuid
from test_form_opportunity_redis import Redis

BS = chr(92)


class HitEscapes(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/store.ts").read_text(encoding="utf-8")
        match = re.search(r"export const STORE_FOR_HIT = `([^`]+)`;", source)
        fields = re.search(r"export const HIT_TEXT_FIELDS = \[([^\]]+)\]", source)
        if not match or not fields or BS in match[1]:
            raise RuntimeError("Expected static Lua")
        script = match[1].replace("""${HIT_TEXT_FIELDS.join("', '")}""", "', '".join(json.loads(f"[{fields[1]}]")))
        script = script.replace("${MAX_STORE_LINKS}", "100").replace("${MAX_PRODUCTS}", "100")
        if "${" in script:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = script

    def setUp(self):
        self.redis = Redis()
        self.record = "marktmorgen:integration:hit-escapes:" + uuid.uuid4().hex

    def tearDown(self):
        try:
            self.redis.command("DEL", self.record)
        finally:
            self.redis.close()

    def name(self, kept):
        self.redis.command("SET", self.record, '{"handle":"shop","name":"' + kept + '"}')
        return json.loads(self.redis.command("EVAL", self.SCRIPT, 1, self.record, "", "", 320))["name"]

    def test_half_an_emoji_is_read_as_one_mark_and_nothing_else_changes(self):
        mark = chr(0xFFFD)
        for kept, read in (
            ("Shop " + BS + "ud83d", "Shop " + mark),
            (BS + "uDE00 x", mark + " x"),
            (BS * 3 + "ud83d", BS + mark),
            (BS + "ud83d" + BS + "udb40", mark * 2),
            (BS * 2 + "ud83d", BS + "ud83d"),
            (BS * 4 + "ud83d", BS * 2 + "ud83d"),
            (BS + "nud83d", chr(10) + "ud83d"),
            (BS + '"ud83d', '"ud83d'),
            ("caf" + BS + "u00e9 " + BS + "u0d8a", "caf" + chr(0xE9) + " " + chr(0x0D8A)),
            (BS + "ud7ff", chr(0xD7FF)),
        ):
            self.assertEqual(self.name(kept), read, kept)

    def test_a_long_run_of_backslashes_takes_no_longer_than_other_words(self):
        self.redis.command("SET", self.record, '{"handle":"shop","bio":"' + BS * 40_000 + '"}')
        began = time.monotonic()
        answer = json.loads(self.redis.command("EVAL", self.SCRIPT, 1, self.record, "", "", 320))
        self.assertEqual(answer["handle"], "shop")
        self.assertLess(time.monotonic() - began, 1.5)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(HitEscapes))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
