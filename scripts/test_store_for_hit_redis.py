"""The script a visit reads its store with (lib/store.ts, STORE_FOR_HIT), synthetic records on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

FILES, IMAGES = "a" * 32, "b" * 24


class StoreForHit(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/store.ts").read_text(encoding="utf-8")
        match = re.search(r"export const STORE_FOR_HIT = `([^`]+)`;", source)
        fields = re.search(r"export const HIT_TEXT_FIELDS = \[([^\]]+)\]", source)
        if not match or not fields or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        script = match[1].replace("""${HIT_TEXT_FIELDS.join("', '")}""", "', '".join(json.loads(f"[{fields[1]}]")))
        script = script.replace("${MAX_STORE_LINKS}", "100").replace("${MAX_PRODUCTS}", "100")
        if "${" in script:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = script

    def setUp(self):
        self.redis = Redis()
        self.record = "marktmorgen:integration:store-for-hit:" + uuid.uuid4().hex

    def tearDown(self):
        try:
            self.redis.command("DEL", self.record)
        finally:
            self.redis.close()

    def read(self, record):
        self.redis.command("SET", self.record, json.dumps(record))
        return json.loads(self.redis.command("EVAL", self.SCRIPT, 1, self.record, "l1", "p1", 320))

    def test_a_store_that_names_no_folders(self):
        answer = self.read({"handle": "shop", "bio": "never sent", "links": [{"id": "l1", "title": "Site", "url": "https://example.com/"}]})
        self.assertEqual([answer["handle"], answer["linkKnown"], answer["productKnown"]], ["shop", True, False])
        self.assertEqual([key in answer for key in ("place", "bio", "links")], [False, False, False])

    def test_the_folders_a_store_names(self):
        self.assertEqual(self.read({"place": {"files": FILES, "images": IMAGES, "more": "x"}})["place"], {"files": FILES, "images": IMAGES})

    def test_folders_in_another_shape_are_answered_so_the_store_does_not_read(self):
        for place in (None, "x", 7, [], {}, {"files": FILES + "a", "images": 7}, {"files": "z" * 32, "images": ""}):
            self.assertEqual(self.read({"place": place})["place"], {"files": "", "images": ""}, place)

    def test_no_record_and_one_that_does_not_read(self):
        self.assertIsNone(self.redis.command("EVAL", self.SCRIPT, 1, self.record, "", "", 320))
        self.redis.command("SET", self.record, "{")
        self.assertEqual(self.redis.command("EVAL", self.SCRIPT, 1, self.record, "", "", 320), "")


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(StoreForHit)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
