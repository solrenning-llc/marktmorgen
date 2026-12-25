"""lib/assignment.ts OWED_GIVE_BACK as written, synthetic keys on disposable loopback Redis: the room of a replaced
file the daily sweep deleted comes back once, never below zero, and never to a store that closed."""
import concurrent.futures
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class TaskOwedGiveBack(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/assignment.ts").read_text(encoding="utf-8")
        match = re.search(r"export const OWED_GIVE_BACK = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1].replace("\\\\", "\\")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:task-owed:" + uuid.uuid4().hex + ":"
        self.owed, self.bytes = prefix + "owed", prefix + "bytes"

    def tearDown(self):
        try:
            self.redis.command("DEL", self.owed, self.bytes)
        finally:
            self.redis.close()

    def give(self, mark="1000|room", amount="1000", redis=None):
        return (redis or self.redis).command("EVAL", self.script, 2, self.owed, self.bytes, mark, amount)

    def test_given_back_once(self):
        self.redis.command("SET", self.bytes, 2000)
        self.redis.command("SET", self.owed, "1000|room", "EX", 600)
        self.assertEqual(self.give(), 1000)
        self.assertEqual(self.redis.command("EXISTS", self.owed), 0)
        self.assertEqual(self.give(), -1)
        self.assertEqual(self.redis.command("GET", self.bytes), "1000")

    def test_a_mark_that_changed_gives_nothing_and_stays(self):
        self.redis.command("SET", self.bytes, 2000)
        self.redis.command("SET", self.owed, "7|room")
        self.assertEqual(self.give(), -1)
        self.assertEqual(self.redis.command("GET", self.owed), "7|room")
        self.assertEqual(self.redis.command("GET", self.bytes), "2000")

    def test_never_below_zero(self):
        self.redis.command("SET", self.bytes, 300)
        self.redis.command("SET", self.owed, "1000|room")
        self.assertEqual(self.give(), 0)
        self.assertEqual(self.redis.command("GET", self.bytes), "0")

    def test_a_closed_store_has_no_counter_written_again(self):
        self.redis.command("SET", self.owed, "1000|room")
        self.assertEqual(self.give(), -2)
        self.assertEqual(self.redis.command("EXISTS", self.bytes), 0)
        self.assertEqual(self.redis.command("EXISTS", self.owed), 0)

    def test_sixteen_at_once_give_it_back_once(self):
        self.redis.command("SET", self.bytes, 5000)
        self.redis.command("SET", self.owed, "1000|room")

        def one(_):
            redis = Redis()
            try:
                return self.give(redis=redis)
            finally:
                redis.close()

        with concurrent.futures.ThreadPoolExecutor(max_workers=16) as pool:
            answers = sorted(pool.map(one, range(16)))
        self.assertEqual(answers, [-1] * 15 + [4000])
        self.assertEqual(self.redis.command("GET", self.bytes), "4000")


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(TaskOwedGiveBack))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
