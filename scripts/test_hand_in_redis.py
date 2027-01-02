"""lib/assignment.ts HAND_IN_WRITE_IF as written, synthetic work on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

WINDOW = 900


class HandIn(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/assignment.ts").read_text(encoding="utf-8")
        match = re.search(r"export const HAND_IN_WRITE_IF = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:hand-in:" + uuid.uuid4().hex + ":"
        self.keys = [prefix + name for name in ("work", "files", "waiting", "all", "erased")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def write(self, read="", review="1"):
        return self.redis.command("EVAL", self.script, 5, *self.keys, read, "new", "a.pdf", 7, review, 100, "member", "print", WINDOW)

    def kept(self):
        work, files, waiting, everything, _ = self.keys
        return (self.redis.command("GET", work), self.redis.command("HGET", files, "a.pdf"),
                self.redis.command("ZSCORE", waiting, "member"), self.redis.command("ZSCORE", everything, "member"))

    def test_a_student_never_deleted(self):
        self.assertEqual((self.write(), self.kept()), (1, ("new", "7", "100", "100")))
        self.assertEqual((self.write("another"), self.write("new", "0"), self.kept()), (0, 1, ("new", "7", None, "100")))

    def test_a_deletion_counts_only_while_it_may_run(self):
        now = int(self.redis.command("TIME")[0])
        for ago, answer in ((0, -1), (WINDOW - 30, -1), (WINDOW + 30, 1)):
            self.redis.command("DEL", *self.keys)
            self.redis.command("HSET", self.keys[4], "print", now - ago)
            self.assertEqual(self.write(), answer, ago)
            self.assertEqual(self.kept(), ("new", "7", "100", "100") if answer == 1 else (None,) * 4)

    def test_a_print_that_does_not_read_writes_nothing(self):
        for print_ in ("", "soon", "-5", "1e3", "1.5"):
            self.redis.command("HSET", self.keys[4], "print", print_)
            self.assertEqual((self.write(), self.kept()), (-2, (None,) * 4), print_)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(HandIn))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
