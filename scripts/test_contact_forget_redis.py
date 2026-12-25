"""The script that takes a contact off a store's list, or leaves only their token on it (lib/contacts.ts), synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


def static_script(path, name):
    match = re.search(r"export const " + name + r" = `([^`]+)`;", path.read_text(encoding="utf-8"))
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua")
    return match[1]


class ContactForget(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.FORGET = static_script(Path(__file__).resolve().parents[1] / "lib/contacts.ts", "CONTACT_FORGET")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:contact-forget:" + uuid.uuid4().hex + ":"
        self.rows, self.agreed, self.left = self.keys = [prefix + name for name in ("rows", "agreed", "left")]
        self.redis.command("HSET", self.rows, "ana", "read", "eva", "other")
        self.redis.command("SET", self.agreed, 2)
        self.redis.command("SET", self.left, 1)

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def forget(self, seen, agreed="1", left="0", *bare):
        return self.redis.command("EVAL", self.FORGET, 3, *self.keys, "ana", seen, agreed, left, *bare)

    def state(self):
        return (self.redis.command("HGET", self.rows, "ana"), self.redis.command("HGET", self.rows, "eva"),
                self.redis.command("GET", self.agreed), self.redis.command("GET", self.left))

    def test_the_row_goes_with_its_counts_once(self):
        self.assertEqual((self.forget("read"), self.forget("read")), (1, 0))
        self.assertEqual(self.state(), (None, "other", "1", "1"))

    def test_the_row_is_left_with_what_is_given_and_its_counts_go_once(self):
        self.assertEqual((self.forget("read", "1", "1", "bare"), self.forget("read", "1", "1", "bare")), (1, 0))
        self.assertEqual(self.state(), ("bare", "other", "1", "0"))
        self.assertEqual((self.forget("bare", "0", "0"), self.state()), (1, (None, "other", "1", "0")))

    def test_a_row_that_changed_is_left_alone(self):
        for bare in ((), ("bare",)):
            self.assertEqual((self.forget("before", "1", "1", *bare), self.state()), (0, ("read", "other", "2", "1")))

    def test_a_count_never_goes_below_nothing(self):
        self.redis.command("SET", self.agreed, 0)
        self.redis.command("DEL", self.left)
        self.assertEqual((self.forget("read", "1", "1", "bare"), self.state()), (1, ("bare", "other", "0", None)))


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(ContactForget)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
