"""lib/community-dm.ts DM_SEND_IF_MEMBERS as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class DmSend(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/community-dm.ts").read_text(encoding="utf-8")
        match = re.search(r"export const DM_SEND_IF_MEMBERS = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:dm-send:" + uuid.uuid4().hex + ":"
        self.members, self.chat, self.sent, self.got, self.read = self.keys = [prefix + name for name in ("members", "chat", "sent", "got", "read")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def send(self, at, *looked, mode="", keep=3):
        return self.redis.command("EVAL", self.script, 5, *self.keys, f"m{at}", -keep, at, "ana.bo", mode, "ana", *looked)

    def test_between_members_it_is_written_whole(self):
        self.redis.command("HSET", self.members, "ana", "{}", "bo", "{}")
        self.assertEqual([self.send(at, "ana", "bo") for at in (1, 2, 3, 4)], [0, 0, 0, 0])
        self.assertEqual(self.redis.command("LRANGE", self.chat, 0, -1), ["m2", "m3", "m4"])
        for key in (self.sent, self.got):
            self.assertEqual(self.redis.command("ZRANGE", key, 0, -1, "WITHSCORES"), ["ana.bo", "4"])
        self.assertEqual(self.redis.command("HGET", self.read, "ana"), "4")

    def test_a_request_keeps_its_place(self):
        self.redis.command("HSET", self.members, "ana", "{}", "bo", "{}")
        self.assertEqual([self.send(at, "ana", "bo", mode="NX") for at in (5, 9)], [0, 0])
        self.assertEqual(self.redis.command("ZSCORE", self.got, "ana.bo"), "5")
        self.assertEqual(self.redis.command("ZSCORE", self.sent, "ana.bo"), "9")

    def test_nothing_is_written_without_both_records(self):
        self.assertEqual(self.send(1, "ana", "bo"), 1)
        self.redis.command("HSET", self.members, "ana", "{}")
        self.assertEqual((self.send(1, "ana", "bo"), self.send(1, "bo")), (2, 1))
        self.assertEqual(self.redis.command("EXISTS", self.chat, self.sent, self.got, self.read), 0)
        self.assertEqual(self.send(1, "ana"), 0)


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(DmSend))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
