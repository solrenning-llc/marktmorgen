"""lib/phone-alerts.ts PHONE_UNLIST_AND_FORGET as written, synthetic keys on disposable loopback Redis: a removed
teammate's devices leave the store's list and their states go in the same step, or nothing is written at all."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]


class PhoneUnlistAndForget(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        match = re.search(r"export const PHONE_UNLIST_AND_FORGET = `([^`]+)`;", (ROOT / "lib/phone-alerts.ts").read_text(encoding="utf-8"))
        if not match or "${" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:phone-forget:" + uuid.uuid4().hex
        self.list, self.states = prefix + ":list", prefix + ":states"
        self.redis.command("SET", self.list, "both listed")
        self.redis.command("HSET", self.states, "theirs1", "on", "theirs2", "on", "other", "on")

    def tearDown(self):
        try:
            self.redis.command("DEL", self.list, self.states)
        finally:
            self.redis.close()

    def forget(self, read, *ids):
        return self.redis.command("EVAL", self.script, 2, self.list, self.states, read, "one listed", *ids)

    def test_the_devices_leave_the_list_and_their_states_go_in_one_step(self):
        self.assertEqual(self.forget("both listed", "theirs1", "theirs2"), 2)
        self.assertEqual(self.redis.command("GET", self.list), "one listed")
        self.assertEqual(self.redis.command("HKEYS", self.states), ["other"])

    def test_a_list_changed_since_it_was_read_is_left_as_it_is(self):
        self.redis.command("SET", self.list, "a third added")
        self.assertEqual(self.forget("both listed", "theirs1"), -1)
        self.assertEqual(self.redis.command("GET", self.list), "a third added")
        self.assertEqual(self.redis.command("HLEN", self.states), 3)

    def test_a_list_that_is_gone_is_not_made_again(self):
        self.redis.command("DEL", self.list)
        self.assertEqual(self.forget("both listed", "theirs1"), -1)
        self.assertEqual(self.redis.command("EXISTS", self.list), 0)

    def test_states_of_another_kind_stop_it_before_anything_is_written(self):
        self.redis.command("DEL", self.states)
        self.redis.command("SET", self.states, "not a hash")
        self.assertEqual(self.forget("both listed", "theirs1"), -2)
        self.assertEqual(self.redis.command("GET", self.list), "both listed")

    def test_no_states_kept_yet_is_not_an_error(self):
        self.redis.command("DEL", self.states)
        self.assertEqual(self.forget("both listed", "theirs1"), 0)
        self.assertEqual(self.redis.command("GET", self.list), "one listed")


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(PhoneUnlistAndForget))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
