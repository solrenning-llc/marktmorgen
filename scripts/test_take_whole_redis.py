"""lib/traffic.ts TAKE_WHOLE as written, synthetic keys on disposable loopback Redis."""
import concurrent.futures
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class TakeWhole(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/traffic.ts").read_text(encoding="utf-8")
        match = re.search(r"export const TAKE_WHOLE = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:take-whole:" + uuid.uuid4().hex + ":"
        self.window, self.shares = prefix + "window", prefix + "shares"

    def tearDown(self):
        try:
            self.redis.command("DEL", self.window, self.shares)
        finally:
            self.redis.close()

    def take(self, units, limit=100, field="day:one", most=50, client=None):
        return (client or self.redis).command("EVAL", self.script, 2, self.window, self.shares, units, limit, 600, field, most)

    def held(self):
        return self.redis.command("GET", self.window), self.redis.command("HGET", self.shares, "day:one")

    def ends(self):
        return [self.redis.command("TTL", key) for key in (self.window, self.shares)]

    def test_taken_whole_in_both_with_an_end(self):
        self.assertEqual((self.take(17), self.held()), (17, ("17", "17")))
        self.assertTrue(all(0 < left <= 600 for left in self.ends()))
        self.redis.command("EXPIRE", self.window, 90)
        self.assertEqual((self.take(3), self.held()), (20, ("20", "20")))
        self.assertTrue(0 < self.ends()[0] <= 90, "a window already counted keeps the end it has")

    def test_no_room_in_the_window_writes_nothing(self):
        self.assertEqual((self.take(101), self.held(), self.ends()), (-1, (None, None), [-2, -2]))
        self.redis.command("SET", self.window, 84)
        self.assertEqual((self.take(17), self.held()), (-1, ("84", None)))
        self.assertEqual((self.take(16), self.held()), (100, ("100", "16")))

    def test_no_room_in_the_share_writes_nothing(self):
        self.redis.command("HSET", self.shares, "day:one", 34)
        self.assertEqual((self.take(17), self.held()), (-2, (None, "34")))
        self.assertEqual((self.take(17, field="day:two"), self.held()), (17, ("17", "34")))
        self.assertEqual((self.take(16), self.held()), (33, ("33", "50")))

    def test_an_unknown_connection_has_no_share(self):
        self.assertEqual((self.take(60, field=""), self.held(), self.redis.command("EXISTS", self.shares)), (60, ("60", None), 0))

    def test_a_count_that_is_not_one_stops_it(self):
        for window, share in (("a text", 1), (5, "a text"), ("1.5", 1), (5, ""), ("01", 1), (5, "01"), ("-0", 1), ("-" + "9" * 19, 1), (5, "-0")):
            self.redis.command("SET", self.window, window)
            self.redis.command("HSET", self.shares, "day:one", share)
            with self.assertRaises(RuntimeError):
                self.take(1)
            self.assertEqual(self.held(), (str(window), str(share)))

    def test_many_at_once_never_pass_the_figure(self):
        def one(number):
            client = Redis()
            try:
                return self.take(17, field="day:" + str(number), client=client)
            finally:
                client.close()
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            answers = list(pool.map(one, range(24)))
        self.assertEqual((sorted(a for a in answers if a > 0), answers.count(-1)), ([17, 34, 51, 68, 85], 19))
        self.assertEqual((self.redis.command("GET", self.window), self.redis.command("HLEN", self.shares)), ("85", 5))


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(TakeWhole))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
