"""lib/host-calendar.ts HOST_CONFIG_IF_STORE_LIVE as written, synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class HostConfigLive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/host-calendar.ts").read_text(encoding="utf-8")
        match = re.search(r"const HOST_CONFIG_IF_STORE_LIVE = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:host-config:" + uuid.uuid4().hex + ":"
        self.live, self.erasing, self.config, self.good, self.failed = self.keys = [
            prefix + name for name in ("live", "erasing", "config", "good", "failed")
        ]
        self.redis.command("SET", self.config, "old")
        self.redis.command("SET", self.good, "old-reading")
        self.redis.command("SET", self.failed, "old-failure")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def write(self, kind="source", stats_id="", ref="ref-1", reading=""):
        return self.redis.command("EVAL", self.script, 5, *self.keys, "field", stats_id, ref, "new", kind, reading, 600)

    def kept(self):
        return [self.redis.command("GET", key) for key in (self.config, self.good, self.failed)]

    def untouched(self):
        self.assertEqual(self.kept(), ["old", "old-reading", "old-failure"])

    def test_each_kind_writes_the_settings_and_only_what_is_its_own(self):
        for kind, expected in (
            ("source", ["new", "old-reading", "old-failure"]),
            ("choices", ["new", None, "old-failure"]),
            ("remove", ["new", None, None]),
            ("ics", ["new", "a-reading", None]),
        ):
            with self.subTest(kind=kind):
                self.redis.command("SET", self.live, "ref-1")
                self.redis.command("SET", self.good, "old-reading")
                self.redis.command("SET", self.failed, "old-failure")
                self.assertEqual(self.write(kind, reading="a-reading"), 1)
                self.assertEqual(self.kept(), expected)
        self.assertTrue(0 < self.redis.command("TTL", self.good) <= 600)

    def test_a_gone_erasing_or_moved_store_writes_nothing(self):
        self.assertEqual(self.write("ics", reading="a-reading"), 0)
        self.redis.command("SET", self.live, "ref-2")
        self.assertEqual(self.write("remove"), 0)
        self.redis.command("SET", self.live, "ref-1")
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual(self.write("choices"), 0)
        self.untouched()

    def test_a_store_from_before_ids_is_told_by_its_record(self):
        self.assertEqual(self.write(stats_id="stats-1"), 0)
        self.redis.command("SET", self.live, json.dumps({"statsId": "stats-2"}))
        self.assertEqual(self.write(stats_id="stats-1"), 0)
        for odd in ("{not json", "7"):
            self.redis.command("SET", self.live, odd)
            self.assertEqual(self.write(stats_id="stats-1"), -1)
        self.untouched()
        self.redis.command("SET", self.live, json.dumps({"statsId": "stats-1"}))
        self.assertEqual(self.write(stats_id="stats-1"), 1)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(HostConfigLive))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
