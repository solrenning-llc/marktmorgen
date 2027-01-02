"""lib/community-chat.ts CHAT_SAY_IF_MEMBER as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class ChatSay(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/community-chat.ts").read_text(encoding="utf-8")
        match = re.search(r"export const CHAT_SAY_IF_MEMBER = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:chat-say:" + uuid.uuid4().hex + ":"
        self.members, self.room = prefix + "members", prefix + "room"

    def tearDown(self):
        try:
            self.redis.command("DEL", self.members, self.room)
        finally:
            self.redis.close()

    def say(self, number, keeps=500):
        return self.redis.command("EVAL", self.script, 2, self.members, self.room, "ana", number, f"m{number}", -(keeps + 1))

    def test_a_member_is_heard(self):
        self.redis.command("HSET", self.members, "ana", "{}")
        self.assertEqual(self.say(7), [1, 0])
        self.assertEqual(self.redis.command("ZRANGE", self.room, 0, -1, "WITHSCORES"), ["m7", "7"])

    def test_nothing_is_written_without_the_record(self):
        self.assertEqual(self.say(1), -1)
        self.redis.command("HSET", self.members, "bo", "{}")
        self.assertEqual(self.say(2), -1)
        self.assertEqual(self.redis.command("EXISTS", self.room), 0)

    def test_the_room_keeps_its_newest(self):
        self.redis.command("HSET", self.members, "ana", "{}")
        self.assertEqual([self.say(n, 2) for n in (1, 2, 3, 4)], [[1, 0], [1, 0], [1, 1], [1, 1]])
        self.assertEqual(self.redis.command("ZRANGE", self.room, 0, -1), ["m3", "m4"])


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(ChatSay))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
