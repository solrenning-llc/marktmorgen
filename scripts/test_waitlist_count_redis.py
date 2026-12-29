"""lib/waitlist.ts WAITLIST_COUNT and WAITLIST_LAUNCH_END as written, synthetic places on disposable loopback Redis."""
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


def script(name):
    source = (Path(__file__).resolve().parents[1] / "lib/waitlist.ts").read_text(encoding="utf-8")
    match = re.search(rf"export const {name} = `([^`]+)`;", source)
    if not match or "${" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class WaitlistCount(unittest.TestCase):
    connect = Redis

    @classmethod
    def setUpClass(cls):
        cls.script = script("WAITLIST_COUNT")

    def setUp(self):
        self.redis = type(self).connect()
        self.key = "marktmorgen:integration:waitlist-count:" + uuid.uuid4().hex

    def tearDown(self):
        try:
            self.redis.command("DEL", self.key)
        finally:
            self.redis.close()

    def count(self, *more):
        return self.redis.command("EVAL", self.script, 1 + len(more), self.key, *more)

    def test_no_list_is_nobody(self):
        self.assertEqual(self.count(), [0, 0])

    def test_each_value_is_counted_as_the_view_counted_it(self):
        for value, kind in PLACES:
            with self.subTest(value=value):
                self.redis.command("DEL", self.key)
                self.redis.command("HSET", self.key, "one@example.com", value)
                self.assertEqual(self.count(), [int(kind == "confirmed"), int(kind == "waiting")])

    def test_several_lists_are_counted_apart_in_their_order(self):
        others = [f"{self.key}:{n}" for n in range(4)]
        try:
            self.redis.command("HSET", self.key, "a@example.com", json.dumps({"t": "a", "ok": 5}))
            self.redis.command("HSET", others[1], "a@example.com", json.dumps({"t": "a", "ok": 0}), "b@example.com", json.dumps({"t": "a", "ok": 0}))
            self.redis.command("HSET", others[3], "a@example.com", json.dumps({"t": "a", "ok": 5}), "b@example.com", "{cut", "c@example.com", json.dumps({"t": "a", "ok": 0}))
            self.assertEqual(self.count(*others), [1, 0, 0, 0, 0, 2, 0, 0, 1, 1])
        finally:
            self.redis.command("DEL", *others)

    def test_a_full_list_is_counted_whole(self):
        places = [(f"{n}@example.com", json.dumps({"t": "a", "ok": n % 3})) for n in range(10_000)]
        for start in range(0, len(places), 1_000):
            self.redis.command("HSET", self.key, *(part for place in places[start:start + 1_000] for part in place))
        self.assertEqual(self.count(), [6_666, 3_334])


class WaitlistLaunchEnd(unittest.TestCase):
    connect = Redis

    @classmethod
    def setUpClass(cls):
        cls.script = script("WAITLIST_LAUNCH_END")

    def setUp(self):
        self.redis = type(self).connect()
        prefix = "marktmorgen:integration:waitlist-launch-end:" + uuid.uuid4().hex
        self.job, self.send, self.jobs = self.keys = [f"{prefix}:{name}" for name in ("job", "send", "jobs")]
        self.redis.command("RPUSH", self.send, "one@example.com")
        self.redis.command("SADD", self.jobs, "a", "b")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def end(self, was):
        return self.redis.command("EVAL", self.script, 3, *self.keys, was, '{"finished":1}', 7_776_000, "a")

    def left(self):
        return [self.redis.command("GET", self.job), self.redis.command("EXISTS", self.send), sorted(self.redis.command("SMEMBERS", self.jobs))]

    def test_the_record_as_it_was_read_is_ended_whole(self):
        # A note in letters that are not ASCII and with quotes, compared byte for byte.
        was = json.dumps({"note": 'Ol\u00e1 "\U0001f600" \\', "finished": 0}, ensure_ascii=False)
        self.redis.command("SET", self.job, was, "EX", 60)
        self.assertEqual(self.end(was), 1)
        self.assertEqual(self.left(), ['{"finished":1}', 0, ["b"]])
        self.assertLessEqual(abs(self.redis.command("TTL", self.job) - 7_776_000), 5)

    def test_another_record_keeps_its_send_list_and_its_place(self):
        self.redis.command("SET", self.job, "new", "EX", 60)
        for was in ("was", ""):
            self.assertEqual(self.end(was), 0)
            self.assertEqual(self.left(), ["new", 1, ["a", "b"]])
        self.assertLessEqual(self.redis.command("TTL", self.job), 60)

    def test_no_record_is_not_made_again(self):
        for was in ("was", ""):
            self.assertEqual(self.end(was), 1)
            self.assertEqual(self.left(), [None, 0, ["b"]])

    def test_a_refused_write_changes_nothing(self):
        self.redis.command("SET", self.job, "was", "EX", 60)
        limit = self.redis.command("CONFIG", "GET", "maxmemory")[1]
        self.redis.command("CONFIG", "SET", "maxmemory", "1")
        try:
            with self.assertRaises(RuntimeError):
                self.end("was")
        finally:
            self.redis.command("CONFIG", "SET", "maxmemory", limit)
        self.assertEqual(self.left(), ["was", 1, ["a", "b"]])


def main(connect=None):
    """`connect` opens a connection to the disposable Redis that a caller already runs; alone, CI's own on its fixed port."""
    if connect is None and os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
        raise RuntimeError("Dedicated disposable loopback Redis required")
    suite = unittest.TestSuite()
    for case in (WaitlistCount, WaitlistLaunchEnd):
        case.connect = staticmethod(connect or Redis)
        suite.addTests(unittest.defaultTestLoader.loadTestsFromTestCase(case))
    result = unittest.TextTestRunner().run(suite)
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
