"""A person's podcast feeds deleted only as they were read (lib/podcast-access.ts), on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


def script():
    source = (Path(__file__).resolve().parents[1] / "lib/podcast-access.ts").read_text(encoding="utf-8")
    match = re.search(r"export const FORGET_FEEDS = `([^`]+)`;", source)
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class ForgetFeeds(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.FORGET = script()

    def setUp(self):
        self.redis = Redis()
        self.prefix = "marktmorgen:integration:podcast-forget:" + uuid.uuid4().hex + ":"
        self.made = set()

    def tearDown(self):
        try:
            made = sorted(self.made)
            for at in range(0, len(made), 500):
                self.redis.command("DEL", *made[at:at + 500])
        finally:
            self.redis.close()

    def key(self, name):
        self.made.add(self.prefix + name)
        return self.prefix + name

    def forget(self, keys, held):
        return self.redis.command("EVAL", self.FORGET, len(keys), *keys, *held)

    def test_indexes_grants_and_answers_go_together(self):
        by, none, ok, grant = [self.key(name) for name in ("by", "none", "ok", "grant")]
        for key, value in ((by, "token"), (ok, "1"), (grant, "address")):
            self.redis.command("SET", key, value)
        self.assertEqual(self.forget([by, none, ok, grant], ["token", ""]), 3)
        self.assertEqual(self.redis.command("EXISTS", by, ok, grant), 0)

    def test_an_index_changed_or_made_since_the_read_deletes_nothing(self):
        by, grant = self.key("by"), self.key("grant")
        self.redis.command("SET", by, "new")
        self.redis.command("SET", grant, "address")
        for read in ("old", ""):
            self.assertEqual(self.forget([by, grant], [read]), -1)
            self.assertEqual(self.redis.command("EXISTS", by, grant), 2)

    def test_more_products_than_one_command_takes(self):
        # Past the 8,000 values one command takes from a script (Lua's own stack), so the parts are needed.
        count = 8_501
        by = [self.key(f"by:{i}") for i in range(count)]
        grants = [self.key(f"grant:{i}") for i in range(count)]
        for i, key in enumerate(by + grants):
            self.redis.command("SET", key, f"v{i}")
        held = [f"v{i}" for i in range(count)]
        self.assertEqual(self.forget(by + grants, held[:-1] + ["other"]), -1)
        self.assertEqual(self.forget(by + grants, held), 2 * count)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(ForgetFeeds)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
