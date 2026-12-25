"""lib/waitlist.ts WAITLIST_COUNT as written, synthetic places on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

# Each value a place may be kept as, and what lib/waitlist-rules.ts parseEntry and the view make of it.
PLACES = [
    (json.dumps({"t": "a", "ok": 1_790_000_000}), "confirmed"),
    (json.dumps({"t": "a", "ok": 1}), "confirmed"),
    (json.dumps({"t": "a", "ok": 0.5}), "confirmed"),
    (json.dumps({"t": "a", "ok": True}), "confirmed"),
    (json.dumps({"t": "a", "ok": "12"}), "confirmed"),
    (json.dumps({"t": "a", "ok": 0}), "waiting"),
    (json.dumps({"t": "a", "ok": False}), "waiting"),
    (json.dumps({"t": "a", "ok": None}), "waiting"),
    (json.dumps({"t": "a", "ok": "soon"}), "waiting"),
    (json.dumps({"t": "a", "ok": ""}), "waiting"),
    (json.dumps({"t": "a", "ok": {}}), "waiting"),
    (json.dumps({"t": "a"}), "waiting"),
    (json.dumps({"t": "", "at": 1}), "waiting"),
    (json.dumps({"t": "a", "ok": -1}), None),
    (json.dumps({"ok": 5}), None),
    (json.dumps({"t": 7, "ok": 5}), None),
    ("{cut", None),
    ("{}", None),
    ("[]", None),
    ("null", None),
    ("7", None),
    ('"text"', None),
    ("", None),
]


class WaitlistCount(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/waitlist.ts").read_text(encoding="utf-8")
        match = re.search(r"export const WAITLIST_COUNT = `([^`]+)`;", source)
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        self.key = "marktmorgen:integration:waitlist-count:" + uuid.uuid4().hex

    def tearDown(self):
        try:
            self.redis.command("DEL", self.key)
        finally:
            self.redis.close()

    def count(self):
        return self.redis.command("EVAL", self.script, 1, self.key)

    def test_no_list_is_nobody(self):
        self.assertEqual(self.count(), [0, 0])

    def test_each_value_is_counted_as_the_view_counted_it(self):
        for value, kind in PLACES:
            with self.subTest(value=value):
                self.redis.command("DEL", self.key)
                self.redis.command("HSET", self.key, "one@example.com", value)
                self.assertEqual(self.count(), [int(kind == "confirmed"), int(kind == "waiting")])

    def test_a_full_list_is_counted_whole(self):
        places = [(f"{n}@example.com", json.dumps({"t": "a", "ok": n % 3})) for n in range(10_000)]
        for start in range(0, len(places), 1_000):
            self.redis.command("HSET", self.key, *(part for place in places[start:start + 1_000] for part in place))
        self.assertEqual(self.count(), [6_666, 3_334])


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(WaitlistCount))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
