"""The script that keeps a form's answers (lib/form-store.ts KEEP_FORM_RESPONSE), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

FORM = "lateform01"


class FormKeep(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/form-store.ts").read_text(encoding="utf-8")
        match = re.search(r"export const KEEP_FORM_RESPONSE = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:form-keep:" + uuid.uuid4().hex + ":"
        self.answers, self.forms, self.prints = self.keys = [prefix + name for name in ("answers", "forms", "prints")]
        self.redis.command("HSET", self.forms, FORM, "{}")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def keep(self, answer, *prints, form=FORM, most=3, seconds=900):
        keys = self.keys if prints else self.keys[:2]
        return self.redis.command("EVAL", self.script, len(keys), *keys, answer, most, form, seconds, *prints)

    def kept(self):
        return self.redis.command("LRANGE", self.answers, 0, -1)

    def now(self):
        return int(self.redis.command("TIME")[0])

    def test_newest_first_and_the_oldest_let_go(self):
        self.assertEqual([self.keep(f"answer-{n}", "ana") for n in range(4)], [[], [], [], ["answer-0"]])
        self.assertEqual(self.keep("answer-4", most=1), ["answer-1", "answer-2", "answer-3"])
        self.assertEqual(self.kept(), ["answer-4"])

    def test_a_form_that_is_gone_keeps_nothing(self):
        self.redis.command("HDEL", self.forms, FORM)
        self.redis.command("HSET", self.forms, "otherform1", "{}")
        self.assertEqual((self.keep("late"), self.keep("late", "ana")), (-1, -1))
        self.assertEqual(self.redis.command("EXISTS", self.answers), 0)

    def test_anybody_named_deleted_lately_keeps_nothing(self):
        self.redis.command("HSET", self.prints, "ana", self.now() - 800, "old", self.now() - 1000)
        self.assertEqual([self.keep("late", *prints) for prints in (("ana",), ("ben", "ana"), ("old", "ana"))], [-2, -2, -2])
        self.assertEqual(self.redis.command("EXISTS", self.answers), 0)
        self.assertEqual((self.keep("a", "ben"), self.keep("b", "old"), self.keep("c", "ana", seconds=700)), ([], [], []))
        self.assertEqual(self.kept(), ["c", "b", "a"])

    def test_a_print_that_does_not_read_keeps_nothing(self):
        for value in ("", "yesterday", "12.5", "-1"):
            self.redis.command("HSET", self.prints, "ana", value)
            self.assertEqual(self.keep("late", "ben", "ana"), -3, value)
        self.assertEqual(self.redis.command("EXISTS", self.answers), 0)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(FormKeep)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
