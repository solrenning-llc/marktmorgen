"""lib/community-notify.ts FILE_NOTICES as written, synthetic keys on disposable loopback Redis: a notice is written
only for the creator and for a person whose member record is there and not taken out, in the same step."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class FileNotices(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"export const FILE_NOTICES = `([^`]+)`;", (ROOT / "lib/community-notify.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        self.prefix = "marktmorgen:integration:community-notice-file:" + uuid.uuid4().hex
        self.members = self.prefix + ":m"
        self.people = ["creator", "ana", "ben"]

    def tearDown(self):
        try:
            self.redis.command("DEL", self.members, *[self.list(who) for who in self.people])
        finally:
            self.redis.close()

    def list(self, who):
        return self.prefix + ":nt:" + who

    def member(self, who, **changes):
        self.redis.command("HSET", self.members, who, json.dumps({"k": who, "e": who + "@example.com", "removed": False, "muted": False, **changes}))

    def file(self, people, at=10, row="row", most=3):
        return self.redis.command("EVAL", self.script, 1 + len(people), self.members, *[self.list(who) for who in people], at, row, most, "creator", *people)

    def kept(self, who):
        return self.redis.command("ZRANGE", self.list(who), 0, -1)

    def test_the_creator_and_those_still_in(self):
        self.member("ana")
        self.member("ben", muted=True)
        self.assertEqual(self.file(["ben", "creator", "ana"]), [1, 1, 1])
        self.assertEqual([self.kept(who) for who in self.people], [["row"]] * 3)
        self.assertEqual(float(self.redis.command("ZSCORE", self.list("ana"), "row")), 10)

    def test_nobody_deleted_or_taken_out(self):
        self.member("ben", removed=True)
        self.assertEqual(self.file(["ana", "ben", "creator"]), [0, 0, 1])
        self.assertEqual([self.kept("ana"), self.kept("ben")], [[], []])

    def test_a_record_of_another_shape_is_not_still_in(self):
        for change in ({"k": "ben"}, {"e": None}, {"removed": None}, {"removed": 0}, {"muted": None}):
            self.member("ana", **change)
            self.assertEqual(self.file(["ana"]), [0], change)
        for raw in ("{", "1", "null", '"ana"', "[]"):
            self.redis.command("HSET", self.members, "ana", raw)
            self.assertEqual(self.file(["ana"]), [0], raw)
        self.assertEqual(self.kept("ana"), [])

    def test_a_list_keeps_its_newest(self):
        self.member("ana")
        for at in range(1, 6):
            self.assertEqual(self.file(["ana"], at, "n%d" % at), [1])
        self.assertEqual(self.kept("ana"), ["n3", "n4", "n5"])


def main():
    result = unittest.TextTestRunner(verbosity=2).run(unittest.defaultTestLoader.loadTestsFromTestCase(FileNotices))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
