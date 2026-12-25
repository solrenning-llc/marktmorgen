"""The two scripts that name a deleted person who bought again only while their print is the one read (issue #6018):
KEEP_COPY (lib/calendar-sync.ts) and BENEFIT_MARK (lib/tier-benefits.ts), the marks only while their store is live; and
FORGET_BENEFIT_PERSON, which deletes a person's marks and answers what it deleted. On disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


def script(path, name):
    source = (Path(__file__).resolve().parents[1] / path).read_text(encoding="utf-8")
    match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class BoughtAfterErasure(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.COPY = script("lib/calendar-sync.ts", "KEEP_COPY")
        cls.MARK = script("lib/tier-benefits.ts", "BENEFIT_MARK")
        cls.FORGET = script("lib/tier-benefits.ts", "FORGET_BENEFIT_PERSON")

    def setUp(self):
        self.redis = Redis()
        base = "marktmorgen:integration:bought-after-erasure:" + uuid.uuid4().hex
        self.settings, self.copy, self.erased, self.marks, self.who, self.live, self.erasing = (f"{base}:{n}" for n in ("cfg", "out", "erased", "marks", "who", "live", "erasing"))
        self.redis.command("SET", self.live, "ref")
        self.redis.command("SET", self.settings, "{}")
        self.redis.command("HSET", self.erased, "back", "100")

    def tearDown(self):
        try:
            self.redis.command("DEL", self.settings, self.copy, self.erased, self.marks, self.who, self.live, self.erasing)
        finally:
            self.redis.close()

    def keep(self, *named):
        prints = [n for n, _ in named]
        read = [v for _, v in named]
        return self.redis.command("EVAL", self.COPY, 3, self.settings, self.copy, self.erased, "file", 60, *prints, *read)

    def mark(self, print_, read, stats=""):
        return self.redis.command("EVAL", self.MARK, 5, self.marks, self.who, self.erased, self.live, self.erasing, print_, read, "person", "store", stats, "ref", "field", "given")

    def test_marks_are_written_only_while_the_store_is_live(self):
        for value in ("somebody else", None):
            self.redis.command("DEL", self.live)
            if value:
                self.redis.command("SET", self.live, value)
            self.assertEqual(self.mark("never", ""), -2)
        self.redis.command("SET", self.live, "ref")
        self.redis.command("HSET", self.erasing, "store", "1")
        self.assertEqual(self.mark("never", ""), -2)
        self.assertEqual(self.redis.command("EXISTS", self.marks, self.who), 0)

    def test_a_store_from_before_ids_is_known_by_its_own_statsid(self):
        for record, answer in (('{"statsId":"next"}', -2), ("[1]", -3), ("[]", -3), ('"mine"', -3), ("{oops", -3), ('  {"statsId":"mine"}', [1, 1])):
            self.redis.command("SET", self.live, record)
            self.assertEqual(self.mark("never", "", "mine"), answer, record)

    def test_a_persons_marks_are_deleted_and_answered_whole(self):
        self.mark("never", "")
        forget = lambda: self.redis.command("EVAL", self.FORGET, 2, self.marks, self.who, "person")
        self.assertEqual(forget(), [1, 1, ["field", "given"]])
        self.assertEqual(forget(), [0, 0, []])

    def test_a_copy_is_kept_while_each_print_is_the_one_read(self):
        self.assertEqual(self.keep(("never", ""), ("back", "100")), 1)
        self.assertEqual(self.redis.command("GET", self.copy), "file")
        self.assertGreater(self.redis.command("TTL", self.copy), 0)

    def test_a_copy_goes_when_anybody_it_names_was_deleted_since(self):
        for named, erased in (((("back", "100"),), ("back", "200")), ((("back", "100"), ("never", "")), ("never", "200")), ((("back", ""),), ("back", "100"))):
            self.redis.command("DEL", self.erased)
            self.redis.command("HSET", self.erased, "back", "100")
            self.redis.command("HSET", self.erased, *erased)
            self.redis.command("SET", self.copy, "old")
            self.assertEqual(self.keep(*named), 2)
            self.assertIsNone(self.redis.command("GET", self.copy))

    def test_a_copy_naming_nobody_and_one_of_a_store_whose_settings_are_gone(self):
        self.assertEqual(self.keep(), 1)
        self.redis.command("DEL", self.settings, self.copy)
        self.assertEqual(self.keep(("back", "100")), 0)
        self.assertEqual(self.redis.command("EXISTS", self.copy), 0)

    def test_a_mark_is_written_only_over_the_print_read(self):
        for print_, read in (("back", ""), ("back", "99")):
            self.assertEqual(self.mark(print_, read), -1)
        self.assertEqual(self.redis.command("EXISTS", self.marks, self.who), 0)
        self.assertEqual(self.mark("back", "100"), [1, 1])
        self.assertEqual(self.mark("never", ""), [0, 0])
        self.assertEqual(self.redis.command("HGET", self.marks, "field"), "given")
        self.assertEqual(self.redis.command("SMEMBERS", self.who), ["person"])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(BoughtAfterErasure)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
