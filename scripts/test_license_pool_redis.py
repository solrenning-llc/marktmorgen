"""lib/licence-keys.ts POOL_PUSH as written, synthetic keys on disposable loopback Redis."""
import concurrent.futures
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class LicensePool(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/licence-keys.ts").read_text(encoding="utf-8")
        match = re.search(r"export const POOL_PUSH = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:license-pool:" + uuid.uuid4().hex + ":"
        self.had, self.pool = prefix + "all", prefix + "pool"

    def tearDown(self):
        try:
            self.redis.command("DEL", self.had, self.pool)
        finally:
            self.redis.close()

    def push(self, bound, *keys, client=None):
        return (client or self.redis).command("EVAL", self.script, 2, self.had, self.pool, bound, *keys)

    def held(self):
        return self.redis.command("LRANGE", self.pool, 0, -1), sorted(self.redis.command("SMEMBERS", self.had))

    def test_each_key_is_in_both_in_order(self):
        self.assertEqual((self.push(9, "c", "a", "b"), self.held()), ([1, 1, 1], (["c", "a", "b"], ["a", "b", "c"])))
        self.assertEqual((self.push(9, "a", "d", "d"), self.held()), ([0, 1, 0], (["c", "a", "b", "d"], ["a", "b", "c", "d"])))

    def test_what_has_no_room_is_in_neither(self):
        self.assertEqual((self.push(2, "a", "b", "c", "a"), self.held()), ([1, 1, -1, 0], (["a", "b"], ["a", "b"])))
        self.assertEqual((self.push(1, "d", "b"), self.held()), ([-1, 0], (["a", "b"], ["a", "b"])))

    def test_a_key_given_out_never_comes_back(self):
        self.push(9, "a")
        self.redis.command("LPOP", self.pool)
        self.assertEqual((self.push(9, "a"), self.held()), ([0], ([], ["a"])))

    def test_a_key_of_another_kind_changes_nothing(self):
        for had, pool in (("SET", None), (None, "SET")):
            self.redis.command("DEL", self.had, self.pool)
            self.redis.command("SET", self.had if had else self.pool, "text")
            with self.assertRaises(RuntimeError):
                self.push(9, "a")
            self.assertEqual(self.redis.command("EXISTS", self.pool if had else self.had), 0)

    def test_a_whole_batch(self):
        keys = ["k" + str(number) for number in range(1_000)]
        self.assertEqual(self.push(5_000, *keys), [1] * 1_000)
        self.assertEqual(self.push(5_000, *keys), [0] * 1_000)

    def test_many_at_once_never_pass_the_bound(self):
        def one(number):
            client = Redis()
            try:
                return self.push(20, *["t" + str(number) + "-" + str(i) for i in range(5)], client=client)
            finally:
                client.close()
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
            answers = [answer for one_upload in pool.map(one, range(8)) for answer in one_upload]
        self.assertEqual((answers.count(1), answers.count(-1)), (20, 20))
        self.assertEqual((self.redis.command("LLEN", self.pool), self.redis.command("SCARD", self.had)), (20, 20))


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(LicensePool))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
