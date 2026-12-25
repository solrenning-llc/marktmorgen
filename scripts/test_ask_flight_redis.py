"""lib/checkout-ask.ts ASK_TAKE, ASK_DONE, ASK_AGAIN and ASK_FORGET as written, synthetic asks on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


def scripts():
    source = (ROOT / "lib/checkout-ask.ts").read_text(encoding="utf-8")
    batch = re.search(r"export const ASK_ERASE_BATCH = (\d+);", (ROOT / "lib/erasure-rules.ts").read_text(encoding="utf-8"))
    if not batch:
        raise RuntimeError("Expected the erasure's batch")
    found = {}
    for name in ("ASK_TAKE", "ASK_DONE", "ASK_AGAIN", "ASK_FORGET"):
        match = re.search(r"const " + name + r" = `([^`]+)`;", source)
        if not match:
            raise RuntimeError("Expected " + name)
        script = match[1].replace("${ASK_ERASE_BATCH}", batch[1]).replace("\\\\", "\\")
        if "${" in script:
            raise RuntimeError("Expected static Lua")
        found[name] = script
    return found, int(batch[1])


class AskFlight(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.scripts, cls.batch = scripts()

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:ask-flight:" + uuid.uuid4().hex + ":"
        self.queue, self.index, self.done = self.keys = [prefix + name for name in ("queue", "index", "done")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def ask(self, n=0, email="buyer@example.com"):
        return json.dumps(["store-1", "a-store", f"product-{n}", email, 100 + n], separators=(",", ":"))

    def flight(self, member):
        return self.index + "\n" + member

    def queued(self, *members):
        for member in members:
            self.redis.command("ZADD", self.queue, 10, member)
            self.redis.command("ZADD", self.index, 10, member)

    def held(self, key):
        return sorted(self.redis.command("ZRANGEBYSCORE", key, "-inf", "+inf"))

    def take(self, member):
        return self.redis.command("EVAL", self.scripts["ASK_TAKE"], 2, self.queue, self.done, member, 50, self.flight(member))

    def test_one_run_takes_an_ask_and_records_it_as_in_flight(self):
        member = self.ask()
        self.queued(member)
        self.assertEqual(self.take(member), 1)
        self.assertEqual([self.held(key) for key in self.keys], [[], [member], [self.flight(member)]])
        self.assertEqual(self.redis.command("ZSCORE", self.done, self.flight(member)), "50")

    def test_a_run_that_finds_it_taken_records_nothing(self):
        self.assertEqual(self.take(self.ask()), 0)
        self.assertEqual(self.redis.command("EXISTS", self.done), 0)

    def test_finishing_clears_both_and_may_be_done_again(self):
        member, other = self.ask(), self.ask(1)
        self.queued(member, other)
        self.take(member)
        for _ in range(2):
            self.assertEqual(self.redis.command("EVAL", self.scripts["ASK_DONE"], 2, self.index, self.done, member, self.flight(member)), 1)
            self.assertEqual([self.held(key) for key in self.keys], [[other], [other], []])

    def again(self, member, new):
        return self.redis.command("EVAL", self.scripts["ASK_AGAIN"], 3, self.queue, self.index, self.done, member, 90, new, self.flight(member))

    def test_a_retry_goes_back_in_the_queue_and_is_no_longer_in_flight(self):
        member, new = self.ask(), self.ask(2)
        self.queued(member)
        self.take(member)
        self.assertEqual(self.again(member, new), 1)
        self.assertEqual([self.held(key) for key in self.keys], [[new], [new], []])
        self.assertEqual(self.redis.command("ZSCORE", self.queue, new), "90")

    def test_a_retry_after_the_person_was_erased_writes_nothing(self):
        member = self.ask()
        self.queued(member)
        self.take(member)
        self.assertEqual(self.forget(), [0, 1])
        self.assertEqual(self.again(member, self.ask(2)), -1)
        self.assertEqual(self.redis.command("EXISTS", *self.keys), 0)

    def forget(self, email="buyer@example.com", most=5_000):
        return self.redis.command("EVAL", self.scripts["ASK_FORGET"], 3, self.queue, self.index, self.done, "store-1", email, most)

    def test_an_erasure_past_one_batch_leaves_no_ask_of_the_person_and_every_one_of_others(self):
        members = [self.ask(n) for n in range(self.batch * 2 + 3)]
        self.queued(*members)
        for member in members[::2]:
            self.take(member)
        theirs = self.ask(7, "other@example.com")
        self.redis.command("ZADD", self.queue, 10, theirs)
        self.redis.command("ZADD", self.done, 50, "another-index\n" + theirs)
        self.assertEqual(self.forget(), [len(members[1::2]), len(members)])
        self.assertEqual([self.held(key) for key in self.keys], [[theirs], [], ["another-index\n" + theirs]])

    def test_an_index_that_does_not_read_is_left_whole(self):
        member = self.ask()
        self.queued(member, self.ask(1, "other@example.com"))
        self.take(member)
        before = [self.held(key) for key in self.keys]
        self.assertEqual(self.forget(), [-1, -1])
        self.assertEqual([self.held(key) for key in self.keys], before)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(AskFlight))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
