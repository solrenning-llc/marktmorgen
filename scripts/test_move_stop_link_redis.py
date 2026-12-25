"""lib/checkout-recovery.ts MOVE_STOP_LINK_IF_NOTED as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class MoveStopLink(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/checkout-recovery.ts").read_text(encoding="utf-8")
        match = re.search(r"const MOVE_STOP_LINK_IF_NOTED = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:move-stop-link:" + uuid.uuid4().hex + ":"
        self.notes, self.link, self.prints = prefix + "notes", prefix + "link", prefix + "prints"

    def tearDown(self):
        try:
            self.redis.command("DEL", self.notes, self.link, self.prints)
        finally:
            self.redis.close()

    def write(self, grant):
        return self.redis.command("EVAL", self.script, 3, self.notes, self.link, self.prints, "noted", grant, 600, "print")

    def test_a_noted_link_is_written_and_renewed(self):
        self.redis.command("ZADD", self.notes, 0, "noted")
        self.assertEqual((self.write("first"), self.write("second")), (1, 1))
        self.assertEqual(self.redis.command("GET", self.link), "second")
        self.assertGreater(self.redis.command("TTL", self.link), 590)

    def test_a_link_whose_note_is_gone_is_never_written(self):
        self.assertEqual(self.write("first"), 0)
        self.redis.command("ZADD", self.notes, 5, "another")
        self.assertEqual(self.write("first"), 0)
        self.assertEqual(self.redis.command("EXISTS", self.link), 0)

    def test_nobody_deleted_from_the_store_is_given_a_link(self):
        self.redis.command("ZADD", self.notes, 0, "noted")
        self.redis.command("HSET", self.prints, "another", "1")
        self.assertEqual(self.write("first"), 1)
        self.redis.command("DEL", self.link)
        self.redis.command("HSET", self.prints, "print", "1")
        self.assertEqual(self.write("first"), 0)
        self.assertEqual(self.redis.command("EXISTS", self.link), 0)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(MoveStopLink))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
