"""The script that lets a closing store's domain go (lib/domains.ts), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class ClosingDomain(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/domains.ts").read_text(encoding="utf-8")
        match = re.search(r"const DROP_DOMAIN_IF_HELD = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:closing-domain:" + uuid.uuid4().hex + ":"
        self.lock, self.domain, self.left = self.keys = [prefix + name for name in ("lock", "domain", "left")]
        self.redis.command("SET", self.lock, "walk")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def drop(self, held, token="walk"):
        if held is not None:
            self.redis.command("SET", self.domain, held)
        done = self.redis.command("EVAL", self.SCRIPT, 3, self.lock, self.domain, self.left, token, "shop.example", "now", "before")
        return [done, self.redis.command("GET", self.domain), self.redis.command("ZRANGE", self.left, 0, -1, "WITHSCORES")]

    def test_its_own_goes_under_each_address_proved_or_not(self):
        for held in ("now", "?now", "before", "?before"):
            self.assertEqual(self.drop(held), [1, None, ["shop.example", "0"]])
            self.redis.command("DEL", self.left)

    def test_another_store_keeps_it(self):
        for held in ("other", "?other", "??now", "nowhere", "?", "", ".leaving"):
            self.assertEqual(self.drop(held), [1, held, []])

    def test_nobody_holds_it_any_more(self):
        self.assertEqual(self.drop(None), [1, None, ["shop.example", "0"]])

    def test_one_listed_and_tried_before_is_due_again(self):
        self.redis.command("ZADD", self.left, 1_800_000_000, "shop.example")
        self.assertEqual(self.drop("now"), [1, None, ["shop.example", "0"]])

    def test_the_lock_is_not_the_walks_any_more(self):
        self.assertEqual(self.drop("now", "another"), [0, "now", []])
        self.redis.command("DEL", self.lock)
        self.assertEqual(self.drop("now"), [0, "now", []])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(ClosingDomain)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
