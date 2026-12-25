"""lib/host-calendar.ts HOST_CONFIG_IF_STORE_LIVE as written, synthetic keys on disposable loopback Redis."""
import hashlib
import json
import os
from pathlib import Path
import re
import threading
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

    def write(self, kind="source", stats_id="", ref="ref-1", reading="", seen="old"):
        digest = hashlib.sha1(seen.encode()).hexdigest() if seen else ""
        return self.redis.command("EVAL", self.script, 5, *self.keys, "field", stats_id, ref, "new", kind, reading, 600, digest)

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
                self.redis.command("SET", self.config, "old")
                self.redis.command("SET", self.good, "old-reading")
                self.redis.command("SET", self.failed, "old-failure")
                self.assertEqual(self.write(kind, reading="a-reading"), 1)
                self.assertEqual(self.kept(), expected)
        self.assertTrue(0 < self.redis.command("TTL", self.good) <= 600)

    def test_a_change_made_from_an_older_reading_writes_nothing(self):
        self.redis.command("SET", self.live, "ref-1")
        for kind in ("source", "choices", "remove", "ics"):
            for seen in ("older", ""):
                self.assertEqual(self.write(kind, reading="a-reading", seen=seen), -2)
        self.untouched()
        self.redis.command("DEL", self.config)
        self.assertEqual(self.write(seen="old"), -2)
        self.assertIsNone(self.redis.command("GET", self.config))
        self.assertEqual(self.write(seen=""), 1)
        self.assertEqual(self.redis.command("GET", self.config), "new")

    def test_of_many_changes_made_from_one_reading_one_is_written(self):
        self.redis.command("SET", self.live, "ref-1")
        start = threading.Barrier(48)
        answers = []

        def change():
            client = Redis()
            try:
                start.wait()
                answers.append(client.command("EVAL", self.script, 5, *self.keys, "field", "", "ref-1", "new", "source", "", 600, hashlib.sha1(b"old").hexdigest()))
            finally:
                client.close()

        threads = [threading.Thread(target=change) for _ in range(48)]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual(sorted(answers), [-2] * 47 + [1])

    def test_a_gone_erasing_or_moved_store_writes_nothing(self):
        self.assertEqual(self.write("ics", reading="a-reading"), 0)
        self.redis.command("SET", self.live, "ref-2")
        self.assertEqual(self.write("source"), 0)
        self.redis.command("SET", self.live, "ref-1")
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual(self.write("choices"), 0)
        self.untouched()

    def test_taking_away_needs_no_store_but_never_puts_anything_back(self):
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual(self.write("remove", seen="older"), -2)
        self.untouched()
        self.assertEqual(self.write("remove"), 1)
        self.assertEqual(self.kept(), ["new", None, None])
        self.redis.command("DEL", self.config)
        self.assertEqual(self.write("remove"), -2)
        self.assertIsNone(self.redis.command("GET", self.config))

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
