"""The two scripts that keep a student's name and comment under a lesson (lib/lesson-comments.ts), synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

LESSON = "lessonone001"


class LessonComments(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/lesson-comments.ts").read_text(encoding="utf-8")
        for name in ("ADD_LESSON_COMMENT", "CLAIM_LESSON_NAME"):
            match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
            if not match or "${" in match[1] or "\\" in match[1]:
                raise RuntimeError("Expected static Lua")
            setattr(cls, name, match[1])

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:lesson-comments:" + uuid.uuid4().hex + ":"
        self.comments, self.lesson, self.all, self.replies, self.prints, self.names = self.keys = [
            prefix + name for name in ("comments", "lesson", "all", "replies", "prints", "names")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def add(self, comment, parent="", student=None, seconds=900, most_replies=2, recent=3, most_lesson=3):
        keys = self.keys[:5] if student else self.keys[:4]
        record = json.dumps({"id": comment, "l": LESSON, **({"r": parent} if parent else {})})
        return self.redis.command("EVAL", self.ADD_LESSON_COMMENT, len(keys), *keys, parent, LESSON, comment, record, 100,
                                  most_replies, recent, most_lesson, *([student, seconds] if student else []))

    def claim(self, name, seconds=900):
        return self.redis.command("EVAL", self.CLAIM_LESSON_NAME, 2, self.names, self.prints, "student", name, "print", seconds)

    def deleted(self, ago):
        self.redis.command("HSET", self.prints, "print", int(self.redis.command("TIME")[0]) - ago)

    def written(self):
        return self.redis.command("EXISTS", self.comments, self.lesson, self.all, self.replies)

    def test_a_comment_and_its_answers_with_a_print_and_without(self):
        self.assertEqual([self.add("root", student="print"), self.add("a1", "root", "print"), self.add("a2", "root")], [[1, 1, 1, 0, 0], [1, 1, 1, 0, 1], [1, 1, 1, 0, 2]])
        self.assertEqual([self.add("a3", "root", "print"), self.add("x", "gone", "print"), self.add("y", student="print")], [[2, 0, 0, 0, 0], [1, 0, 0, 0, 0], [4, 0, 0, 0, 0]])

    def test_somebody_just_deleted_writes_nothing(self):
        self.deleted(800)
        self.assertEqual((self.add("root", student="print"), self.claim("Dana")), ([5, 0, 0, 0, 0], -1))
        self.assertEqual((self.written(), self.redis.command("EXISTS", self.names)), (0, 0))

    def test_a_deletion_that_is_over_stops_nobody(self):
        self.deleted(1000)
        self.assertEqual((self.add("root", student="print"), self.claim("Dana"), self.claim("Diana")), ([1, 1, 1, 0, 0], 1, 0))
        self.assertEqual(self.redis.command("HGET", self.names, "student"), "Dana")

    def test_a_print_that_does_not_read_writes_nothing(self):
        for value in ("", "yesterday", "12.5", "-1"):
            self.redis.command("HSET", self.prints, "print", value)
            self.assertEqual((self.add("root", student="print"), self.claim("Dana")), ([3, 0, 0, 0, 0], -2), value)
        self.assertEqual((self.written(), self.redis.command("EXISTS", self.names)), (0, 0))


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(LessonComments)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
