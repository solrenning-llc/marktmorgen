"""The scripts that keep a student's quiz try (lib/quiz.ts), course marks (lib/course-finish.ts), row (lib/learn.ts) lessons done or passed and pass (lib/suppression.ts), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


def static_script(path, name):
    match = re.search(r"export const " + name + r" = `([^`]+)`;", (Path(__file__).resolve().parents[1] / path).read_text(encoding="utf-8"))
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class CourseKept(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.QUIZ_TRY = static_script("lib/quiz.ts", "QUIZ_TRY")
        cls.CLAIM = static_script("lib/course-finish.ts", "CLAIM_COURSE_MOMENT")
        cls.ROW = static_script("lib/learn.ts", "KEEP_STUDENT_ROW")
        cls.ADD = static_script("lib/suppression.ts", "ADD_UNLESS_ERASED")
        cls.KEEP = static_script("lib/suppression.ts", "KEEP_UNLESS_JUST_ERASED")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:course-kept:" + uuid.uuid4().hex + ":"
        self.tries, self.last, self.passed, self.usage, self.prints, self.mark, self.students, self.lessons, self.record, self.index = self.keys = [
            prefix + name for name in ("tries", "last", "passed", "usage", "prints", "mark", "students", "lessons", "record", "index")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def send(self, seen=("", ""), counted=True, fenced=True, most=3, wins="1", allowance=2, seconds=900):
        keys = [self.tries, self.last, self.passed, *([self.usage] if counted else []), *([self.prints] if fenced else [])]
        return self.redis.command("EVAL", self.QUIZ_TRY, len(keys), *keys, *seen, most, "a try", "lesson", wins, allowance, 1000,
                                  *(["print", seconds] if fenced else []))

    def claim(self, seconds=900):
        return self.redis.command("EVAL", self.CLAIM, 2, self.mark, self.prints, 3600, "print", seconds)

    def row(self, read, new, fenced=True, seconds=900):
        keys = [self.students, *([self.prints] if fenced else [])]
        return self.redis.command("EVAL", self.ROW, len(keys), *keys, "who", read, new, *(["print", seconds] if fenced else []))

    def add(self, member="lesson", seconds=900):
        return self.redis.command("EVAL", self.ADD, 2, self.lessons, self.prints, member, "print", seconds)

    def keep(self, found=True, seconds=900):
        keys = [self.record, self.prints, *([self.index] if found else [])]
        return self.redis.command("EVAL", self.KEEP, len(keys), *keys, "a pass", 3600, "print", seconds, *(["its hash"] if found else []))

    def deleted(self, ago):
        self.redis.command("HSET", self.prints, "print", int(self.redis.command("TIME")[0]) - ago)

    def written(self):
        return self.redis.command("EXISTS", self.tries, self.last, self.passed, self.usage, self.mark, self.students, self.lessons, self.record, self.index)

    def test_a_row_is_written_only_over_the_one_read(self):
        for fenced in (True, False):
            self.redis.command("DEL", self.students)
            self.assertEqual((self.row("gone", "new", fenced), self.redis.command("EXISTS", self.students)), (0, 0))
            self.assertEqual((self.row("", "first", fenced), self.row("", "again", fenced), self.row("first", "second", fenced)), (1, 0, 1))
            self.assertEqual(self.redis.command("HGETALL", self.students), ["who", "second"])

    def test_a_lesson_is_added_once(self):
        self.assertEqual((self.add(), self.add(), self.add("other")), (1, 0, 1))
        self.assertEqual(sorted(self.redis.command("SMEMBERS", self.lessons)), ["lesson", "other"])

    def test_a_record_is_kept_with_what_finds_it(self):
        for found in (True, False):
            self.redis.command("DEL", self.record, self.index)
            self.assertEqual((self.keep(found), self.redis.command("GET", self.record)), (1, "a pass"))
            self.assertTrue(3500 < self.redis.command("TTL", self.record) <= 3600)
            self.assertEqual(self.redis.command("SMEMBERS", self.index), ["its hash"] if found else [])
            self.assertTrue(not found or 3500 < self.redis.command("TTL", self.index) <= 3600)

    def test_a_try_is_counted_the_same_with_a_print_to_ask_and_without(self):
        for counted in (True, False):
            for fenced in (True, False):
                self.redis.command("DEL", *self.keys)
                self.assertEqual(self.send(counted=counted, fenced=fenced), ["ok", 1])
                self.assertEqual(self.send(counted=counted, fenced=fenced), ["stale", 0])
                self.assertEqual(self.send(("1", "a try"), counted, fenced, most=1), ["no_tries", 1])
                self.assertEqual(self.redis.command("GET", self.usage), "1" if counted else None)
                self.assertEqual(self.redis.command("SMEMBERS", self.passed), ["lesson"])
        self.redis.command("SET", self.usage, 2)
        self.assertEqual(self.send(("1", "a try")), ["usage_limit", 1])

    def test_somebody_just_deleted_leaves_nothing(self):
        self.deleted(800)
        self.assertEqual((self.send(), self.send(counted=False), self.claim()), (["erased", 0], ["erased", 0], -1))
        self.assertEqual((self.row("", "new"), self.add()), (-1, -1))
        self.assertEqual((self.keep(), self.keep(found=False)), (-1, -1))
        self.assertEqual(self.written(), 0)

    def test_a_deletion_that_is_over_stops_nobody(self):
        self.deleted(1000)
        self.assertEqual((self.send(), self.claim(), self.claim()), (["ok", 1], "OK", None))
        self.assertEqual((self.row("", "new"), self.add(), self.keep()), (1, 1, 1))
        self.assertTrue(3500 < self.redis.command("TTL", self.mark) <= 3600)

    def test_a_print_that_does_not_read_leaves_nothing(self):
        for value in ("", "yesterday", "12.5", "-1"):
            self.redis.command("HSET", self.prints, "print", value)
            self.assertEqual((self.send(), self.claim()), (["unavailable", 0], -2), value)
            self.assertEqual((self.row("", "new"), self.add(), self.keep()), (-2, -2, -2), value)
        self.assertEqual(self.written(), 0)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(CourseKept)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
