"""The script that opens a workflow's run (lib/flow-runs.ts), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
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
        for held in (None, "", "{", "null", "7", "[]", "[7,null]", "{}", '[{"id":"flow1","active":false}]', '[{"id":"flow1"}]',
                     '[{"id":"flow1","active":"true"}]', '[{"id":"flow2","active":true}]'):
            self.redis.command("SET", self.claim, "pending")
            self.redis.command(*(("DEL", self.flows) if held is None else ("SET", self.flows, held)))
            self.assertEqual([self.open(), self.state()], [0, [None, ["older"], None, None]], held)

    def test_a_deletion_long_over_does_not_refuse(self):
        self.mark(960)
        self.assertEqual(self.open(), 1)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(FlowRunOpen)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
