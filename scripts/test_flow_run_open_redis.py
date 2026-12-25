"""The scripts that open a workflow's run and count its waits (lib/flow-runs.ts), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import time
import unittest
import uuid
from test_form_opportunity_redis import Redis


class FlowRunOpen(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/flow-runs.ts").read_text(encoding="utf-8")
        match = re.search(r"export const FLOW_RUN_OPEN = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:flow-run-open:" + uuid.uuid4().hex + ":"
        self.run_key, self.log, self.index, self.claim, self.marks, self.flows = self.keys = [
            prefix + name for name in ("run", "log", "index", "claim", "marks", "flows")]
        self.redis.command("SET", self.flows, '[{"id":"other","active":false,"steps":[]},{"id":"flow1","active":true,"steps":[{"id":"s"}]}]')
        self.redis.command("SET", self.claim, "pending")
        self.redis.command("HSET", self.run_key, "open", "an older run")
        self.redis.command("RPUSH", self.log, "older")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def open(self):
        return self.redis.command("EVAL", self.SCRIPT, len(self.keys), *self.keys, "pending", "print", 1700000000, 900, "a@example.com", "gen1", "started", 1000, "person", "flow1")

    def state(self):
        return [self.redis.command("HGET", self.run_key, "email"), self.redis.command("LRANGE", self.log, 0, -1),
                self.redis.command("ZSCORE", self.index, "person"), self.redis.command("GET", self.claim)]

    def mark(self, ago):
        now = int(self.redis.command("TIME")[0])
        self.redis.command("HSET", self.marks, "print", str(now - ago) if isinstance(ago, int) else ago)

    def test_a_claimed_start_opens_a_fresh_run(self):
        self.assertEqual([self.open(), self.state()], [1, ["a@example.com", ["started"], "1700000000", "pending"]])
        record = self.redis.command("HGETALL", self.run_key)
        self.assertEqual(dict(zip(record[::2], record[1::2])), {
            "email": "a@example.com", "status": "running", "step": "0", "note": "", "startedAt": "1700000000", "updatedAt": "1700000000", "gen": "gen1"})
        for key in (self.run_key, self.log):
            self.assertTrue(900 < self.redis.command("TTL", key) <= 1000)

    def test_a_start_no_longer_claimed_writes_nothing(self):
        for held in (None, "1"):
            self.redis.command(*(("SET", self.claim, held) if held else ("DEL", self.claim)))
            self.assertEqual([self.open(), self.state()], [0, [None, ["older"], None, held]])

    def test_a_person_deleted_lately_is_refused_and_the_claim_let_go(self):
        for ago in (0, 890, -60, "soon", ""):
            self.redis.command("SET", self.claim, "pending")
            self.mark(ago)
            self.assertEqual([self.open(), self.state()], [0, [None, ["older"], None, None]], ago)

    def test_a_workflow_that_is_not_on_in_the_list_opens_nothing(self):
        for held in (None, "[]", "[7,null]", "{}", '[{"id":"flow1","active":false}]', '[{"id":"flow1"}]',
                     '[{"id":"flow1","active":"true"}]', '[{"id":"flow2","active":true}]'):
            self.redis.command("SET", self.claim, "pending")
            self.redis.command(*(("DEL", self.flows) if held is None else ("SET", self.flows, held)))
            self.assertEqual([self.open(), self.state()], [0, [None, ["older"], None, None]], held)

    def test_a_list_that_does_not_read_is_not_known_and_changes_nothing(self):
        for held in ("", "{", "null", "7"):
            self.redis.command("SET", self.flows, held)
            self.assertEqual([self.open(), self.state()], [-1, [None, ["older"], None, "pending"]], held)

    def test_a_name_cut_in_the_middle_of_an_emoji_does_not_stop_the_workflows(self):
        for name in ("Kept " + chr(92) + "ud83c", chr(92) * 2 + "ud83c", "caf" + chr(92) + "u00e9", chr(92) * 3 + "uDF89 x"):
            self.redis.command("SET", self.claim, "pending")
            self.redis.command("SET", self.flows, '[{"id":"other","name":"' + name + '","active":true},{"id":"flow1","active":true}]')
            self.assertEqual(self.open(), 1, name)

    def test_a_long_run_of_backslashes_takes_no_longer_than_other_words(self):
        # Redis answers nobody while a script runs: its time must grow with the text and no more.
        self.redis.command("SET", self.claim, "pending")
        self.redis.command("SET", self.flows, '[{"id":"other","name":"' + chr(92) * 40_000 + '","active":true},{"id":"flow1","active":true}]')
        began = time.monotonic()
        self.assertEqual(self.open(), 1)
        self.assertLess(time.monotonic() - began, 1.5)

    def test_a_deletion_long_over_does_not_refuse(self):
        self.mark(960)
        self.assertEqual(self.open(), 1)


class FlowWait(unittest.TestCase):
    """WAIT_IF_RUN: a run's waits, and since when its step has waited and been looked at switched off."""

    @classmethod
    def setUpClass(cls):
        source = (Path(__file__).resolve().parents[1] / "lib/flow-runs.ts").read_text(encoding="utf-8")
        match = re.search(r"export const WAIT_IF_RUN = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.SCRIPT = match[1]
        park = re.search(r"export const PARK_IF_RUN = `([^`]+)`;", source)
        if not park or "${" in park[1]:
            raise RuntimeError("Expected static Lua")
        cls.PARK = park[1]

    def setUp(self):
        self.redis = Redis()
        self.run_key = "marktmorgen:integration:flow-wait:" + uuid.uuid4().hex
        self.redis.command("HSET", self.run_key, "gen", "g1")

    def tearDown(self):
        try:
            self.redis.command("DEL", self.run_key)
        finally:
            self.redis.close()

    def wait(self, step, now, off=False, gen="g1"):
        counted, other = ("offLooks", "waits") if off else ("waits", "offLooks")
        return self.redis.command("EVAL", self.SCRIPT, 1, self.run_key, step, now, gen, counted, other)

    def test_a_run_gone_or_another_run_counts_nothing(self):
        self.assertEqual(self.wait(0, 100, gen="g2"), [-1])
        self.assertEqual(self.redis.command("HLEN", self.run_key), 1)
        self.redis.command("DEL", self.run_key)
        self.assertEqual(self.wait(0, 100, off=True), [-1])
        self.assertEqual(self.redis.command("EXISTS", self.run_key), 0)

    def test_a_step_keeps_its_first_wait_and_its_first_switched_off_look(self):
        self.assertEqual(self.wait(0, 100), [1, "", 100, 0])
        self.assertEqual(self.wait(0, 300, off=True), [1, "1", 100, 300])
        self.assertEqual(self.wait(0, 400, off=True), [2, "1", 100, 300])

    def test_another_step_and_a_second_switch_off_start_their_own(self):
        self.wait(0, 100, off=True)
        self.assertEqual(self.wait(1, 200, off=True), [2, "", 200, 200])
        self.assertEqual(self.wait(1, 300), [1, "2", 200, 0])
        self.assertIsNone(self.redis.command("HGET", self.run_key, "offAt"))
        self.assertEqual(self.wait(1, 400, off=True), [3, "1", 200, 400])

    def test_a_park_for_amazon_room_lets_both_clocks_go(self):
        self.wait(0, 100, off=True)
        self.assertEqual(self.redis.command("EVAL", self.PARK, 1, self.run_key, 0, 200, "g2"), [-1])
        self.assertEqual(self.redis.command("HMGET", self.run_key, "waitAt", "offAt"), ["0:100", "0:100"])
        self.assertEqual(self.redis.command("EVAL", self.PARK, 1, self.run_key, 0, 200, "g1"), [1, 200])
        self.assertEqual(self.redis.command("HMGET", self.run_key, "waitAt", "offAt"), [None, None])
        self.assertEqual(self.redis.command("EVAL", self.PARK, 1, self.run_key, 0, 300, "g1"), [2, 200])
        self.assertEqual(self.wait(0, 400, off=True), [2, "", 400, 400])

    def test_a_kept_second_that_does_not_read_starts_again(self):
        for odd in ("0:0", "0:x", "0", ""):
            with self.subTest(odd=odd):
                self.redis.command("HSET", self.run_key, "offAt", odd, "waitAt", odd)
                self.assertEqual(self.wait(0, 500, off=True)[2:], [500, 500])


def main():
    suite = unittest.TestSuite(unittest.defaultTestLoader.loadTestsFromTestCase(case) for case in (FlowRunOpen, FlowWait))
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
