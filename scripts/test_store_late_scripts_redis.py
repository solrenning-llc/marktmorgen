"""The store's fence inside payreq-save:v2 (lib/payment-request-store.ts, SAVE) and calendar-config-swap:v2
(lib/calendar-sync.ts, CALENDAR_CONFIG_SWAP), as written, with synthetic keys on disposable loopback Redis.
receipt-number:v2 is run by scripts/test_store_data_redis.py, which also runs this file.
"""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


def fence_lua(root=ROOT):
    match = re.search(r"export const STORE_LIVE_LUA = `([^`]+)`;", (root / "lib/live-fence.ts").read_text(encoding="utf-8"))
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static STORE_LIVE_LUA")
    return match[1]


def calendar_script():
    source = (ROOT / "lib/calendar-sync.ts").read_text(encoding="utf-8")
    match = re.search(r"export const CALENDAR_CONFIG_SWAP = `([^`]+)`;", source)
    body = match[1].replace("${STORE_LIVE_LUA}", fence_lua()) if match else "${"
    if "${" in body or "\\" in body:
        raise RuntimeError("Expected CALENDAR_CONFIG_SWAP with only the fence put in")
    return body


def request_script():
    source = (ROOT / "lib/payment-request-store.ts").read_text(encoding="utf-8")
    match = re.search(r"^const SAVE =\n(.*?);\n", source, re.S | re.M)
    if not match:
        raise RuntimeError("Expected SAVE")
    lines = []
    for line in match[1].split("\n"):
        part = re.fullmatch(r"  (?:'([^'\\]*)(\\n)?'|`(\$\{STORE_LIVE_LUA\})\\n`)(?: \+)?", line)
        if not part:
            raise RuntimeError("Expected SAVE in single-quoted lines and the fence: " + line)
        lines.append(fence_lua() if part[3] else part[1])
    return "\n".join(lines)


class StoreLateScripts(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.calendar = calendar_script()
        cls.request = request_script()

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:late-scripts:" + uuid.uuid4().hex + ":"
        names = ("live", "erasing", "config", "lock", "record", "open", "due", "address", "before")
        self.keys = [prefix + name for name in names]
        self.live, self.erasing, self.config, self.lock, self.record, self.open, self.due, self.address, self.before = self.keys
        self.redis.command("SET", self.lock, "token")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def first(self, stats_id="", ref="ref-1"):
        return self.redis.command("EVAL", self.calendar, 3, self.config, self.live, self.erasing, "0", "", "first", "field", stats_id, ref)

    def new(self, stats_id="", ref="ref-1", token="token"):
        return self.redis.command(
            "EVAL", self.request, 6, self.lock, self.record, self.open, self.due, self.live, self.erasing,
            token, "new", "{}", 600, "id", "", "member", "", "field", stats_id, ref,
        )

    def edit(self, open_at="5", due_at="7"):
        return self.redis.command(
            "EVAL", self.request, 4, self.lock, self.record, self.open, self.due,
            "token", "edit", "{\"edited\":1}", 600, "id", open_at, "member", due_at,
        )

    def both(self, calendar, request, **store):
        self.assertEqual((self.first(**store), self.new(**store)), (calendar, request))

    def nothing_written(self):
        self.assertEqual(self.redis.command("EXISTS", self.config, self.record, self.open, self.due), 0)

    def test_a_live_store_gets_its_first_calendar_and_its_request(self):
        self.redis.command("SET", self.live, "ref-1")
        self.both(1, 1)
        self.assertEqual(self.redis.command("GET", self.config), "first")
        self.assertEqual(self.redis.command("TTL", self.config), -1)
        self.assertGreater(self.redis.command("TTL", self.record), 590)

    def test_an_erased_erasing_or_moved_store_gets_neither(self):
        self.both(-1, 3)
        self.redis.command("SET", self.live, "ref-2")
        self.both(-1, 3)
        self.redis.command("SET", self.live, "ref-1")
        self.redis.command("HSET", self.erasing, "field", "1")
        self.both(-1, 3)
        self.nothing_written()

    def test_a_store_from_before_ids_is_told_by_its_record(self):
        self.both(-1, 3, stats_id="stats-1")
        for raw in (json.dumps({"statsId": "stats-2"}), "{not json", "7", "[]"):
            self.redis.command("SET", self.live, raw)
            self.both(-1, 3, stats_id="stats-1")
        self.nothing_written()
        self.redis.command("SET", self.live, json.dumps({"statsId": "stats-1"}))
        self.both(1, 1, stats_id="stats-1")

    def test_settings_already_there_are_changed_only_over_what_was_read(self):
        self.redis.command("SET", self.live, "ref-1")
        self.redis.command("SET", self.config, "kept")
        self.assertEqual(self.first(), 0)
        swap = lambda expected: self.redis.command("EVAL", self.calendar, 1, self.config, "1", expected, "next")
        self.assertEqual((swap("other"), self.redis.command("GET", self.config)), (0, "kept"))
        self.assertEqual((swap("kept"), self.redis.command("GET", self.config)), (1, "next"))

    def test_a_new_address_and_its_settings_are_one_step_for_a_live_store_only(self):
        def swap(mode, expected, *more):
            keys = (self.config, self.live, self.erasing, self.address, *more)
            return self.redis.command("EVAL", self.calendar, len(keys), *keys, mode, expected, "next", "field", "", "ref-1", "stats-1")

        def held():
            return tuple(self.redis.command("GET", key) for key in (self.config, self.address, self.before))

        self.assertEqual((swap("0", ""), held()), (-1, (None, None, None)))
        self.redis.command("SET", self.config, "kept")
        self.redis.command("SET", self.before, "stats-1")
        self.assertEqual((swap("1", "kept", self.before), held()), (-1, ("kept", None, "stats-1")))
        self.redis.command("SET", self.live, "ref-1")
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual((swap("1", "kept", self.before), held()), (-1, ("kept", None, "stats-1")))
        self.redis.command("DEL", self.erasing)
        self.assertEqual((swap("1", "other", self.before), held()), (0, ("kept", None, "stats-1")))
        self.assertEqual((swap("1", "kept", self.before), held()), (1, ("next", "stats-1", None)))
        self.redis.command("DEL", self.config, self.address)
        self.assertEqual((swap("0", ""), held()), (1, ("next", "stats-1", None)))

    def test_first_settings_with_no_store_named_are_never_written(self):
        self.assertEqual(self.redis.command("EVAL", self.calendar, 1, self.config, "0", "", "first"), -1)
        self.nothing_written()

    def test_a_request_keeps_its_lock_and_its_modes(self):
        self.redis.command("SET", self.live, "ref-1")
        self.assertEqual((self.new(token="another"), self.edit()), (0, 2))
        self.nothing_written()
        self.assertEqual((self.new(), self.new()), (1, 2))
        self.redis.command("DEL", self.live)
        self.assertEqual(self.edit(), 1)
        self.assertEqual((self.redis.command("ZSCORE", self.open, "id"), self.redis.command("ZSCORE", self.due, "member")), ("5", "7"))
        self.assertEqual((self.edit("", ""), self.redis.command("EXISTS", self.open, self.due)), (1, 0))


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(StoreLateScripts))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
