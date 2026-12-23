"""The script that writes a creator's note about a buyer (lib/buyer-profile.ts), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class PersonNote(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/buyer-profile.ts").read_text(encoding="utf-8")
        match = re.search(r"export const ADD_PERSON_NOTE = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:person-note:" + uuid.uuid4().hex + ":"
        self.notes, self.who, self.mark = self.keys = [prefix + name for name in ("notes", "who", "mark")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def add(self, note):
        return self.redis.command("EVAL", self.SCRIPT, 3, *self.keys, note, "words", 1000, "person")

    def test_a_note_is_kept_with_its_person_and_its_time(self):
        self.assertEqual([self.add("one"), self.add("two")], [[1, 1, 1, 1], [1, 1, 0, 1]])
        self.assertEqual([self.redis.command("HGET", self.notes, "two"), self.redis.command("SMEMBERS", self.who)], ["words", ["person"]])
        for key in (self.notes, self.who):
            self.assertTrue(900 < self.redis.command("TTL", key) <= 1000)

    def test_nothing_is_written_about_somebody_deleted_until_they_come_back(self):
        self.redis.command("SET", self.mark, "1")
        self.assertEqual([self.add("one"), self.redis.command("EXISTS", self.notes, self.who)], [2, 0])
        self.redis.command("DEL", self.mark)
        self.assertEqual(self.add("one"), [1, 1, 1, 1])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(PersonNote)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
