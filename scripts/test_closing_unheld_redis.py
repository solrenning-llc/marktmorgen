"""The script that deletes what a closed store kept by its folder (lib/closed-store-data.ts), synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

FOLDER, OTHER = "a" * 32, "b" * 32


class ClosingUnheld(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/closed-store-data.ts").read_text(encoding="utf-8")
        match = re.search(r"const CLOSING_UNHELD = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:closing-unheld:" + uuid.uuid4().hex + ":"
        self.record, self.count, self.months = self.keys = [prefix + name for name in ("record", "count", "months")]
        self.redis.command("SET", self.count, 3)
        self.redis.command("SADD", self.months, FOLDER, OTHER)

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def held_by(self, record):
        self.redis.command("SET", self.record, record if isinstance(record, str) else json.dumps(record))

    def delete(self):
        return self.redis.command("EVAL", self.SCRIPT, 2, self.record, self.count, "folder", 1, FOLDER, 0, "DEL")

    def test_nobody_at_the_address_lets_it_go(self):
        self.assertEqual([self.delete(), self.redis.command("EXISTS", self.count)], [1, 0])
        self.assertEqual(self.redis.command("EVAL", self.SCRIPT, 2, self.record, self.months, "folder", 1, FOLDER, 0, "SREM", FOLDER), 1)
        self.assertEqual(self.redis.command("SMEMBERS", self.months), [OTHER])

    def test_a_store_with_that_folder_keeps_it(self):
        for record in ({"sid": "x"}, {"place": None}, {"place": {"files": FOLDER, "images": "c"}}):
            self.held_by(record)
            self.assertEqual([self.delete(), self.redis.command("EXISTS", self.count)], [0, 1], record)

    def test_a_store_with_folders_of_its_own_does_not(self):
        self.held_by({"place": {"files": OTHER, "images": "c"}})
        self.assertEqual([self.delete(), self.redis.command("EXISTS", self.count)], [1, 0])

    def test_a_record_that_does_not_read_changes_nothing(self):
        for record in ("{", '"text"', "7"):
            self.held_by(record)
            self.assertEqual([self.delete(), self.redis.command("EXISTS", self.count)], [-1, 1], record)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(ClosingUnheld)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
