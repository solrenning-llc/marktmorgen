"""lib/calendar-sync.ts KEEP_COPY as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class CalendarCopy(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/calendar-sync.ts").read_text(encoding="utf-8")
        match = re.search(r"export const KEEP_COPY = `([^`]+)`;", source)
        if not match or "${" in match[1] or "\\" in match[1]:
            raise RuntimeError("Expected static Lua")
        cls.script = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:calendar-copy:" + uuid.uuid4().hex + ":"
        self.settings, self.copy, self.erased = prefix + "settings", prefix + "copy", prefix + "erased"
        self.redis.command("SET", self.settings, "{}")
        self.redis.command("SET", self.copy, "old")

    def tearDown(self):
        try:
            self.redis.command("DEL", self.settings, self.copy, self.erased)
        finally:
            self.redis.close()

    def keep(self, *people):
        prints, seconds = [one[0] for one in people], [one[1] for one in people]
        answer = self.redis.command("EVAL", self.script, 3, self.settings, self.copy, self.erased, "new", 600, *prints, *seconds)
        return answer, self.redis.command("GET", self.copy)

    def test_kept_with_an_end_when_nobody_was_deleted(self):
        self.assertEqual(self.keep(), (1, "new"))
        self.assertEqual(self.keep(("a", 0), ("b", 50)), (1, "new"))
        self.assertTrue(0 < self.redis.command("TTL", self.copy) <= 600)

    def test_a_deletion_before_the_booking_does_not_stop_it(self):
        self.redis.command("HSET", self.erased, "b", 49)
        self.assertEqual(self.keep(("a", 0), ("b", 50)), (1, "new"))

    def test_any_other_deletion_takes_the_copy_away(self):
        for at, opened in ((50, 50), (51, 50), (49, 0), ("soon", 50), ("", 50), ("-1", 50), ("1.5", 50), ("0x1", 50)):
            self.redis.command("SET", self.copy, "old")
            self.redis.command("HSET", self.erased, "b", at)
            self.assertEqual(self.keep(("a", 99), ("b", opened), ("c", 99)), (2, None), (at, opened))

    def test_as_many_people_as_a_feed_may_name(self):
        people = [("p" + str(number), 50) for number in range(1_000)]
        self.redis.command("HSET", self.erased, "p999", 49)
        self.assertEqual(self.keep(*people), (1, "new"))
        self.redis.command("HSET", self.erased, "p999", 50)
        self.assertEqual(self.keep(*people), (2, None))

    def test_settings_gone_writes_nothing(self):
        self.redis.command("DEL", self.settings)
        self.assertEqual(self.keep(("a", 50)), (0, "old"))


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(CalendarCopy))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
