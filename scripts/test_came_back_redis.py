"""The scripts that keep a student's hand-in (lib/assignment.ts) and a member's place at an event (lib/community-events.ts) unless they were just deleted, synthetic keys on disposable loopback Redis."""
import os
import unittest
import uuid
from test_course_kept_redis import static_script
from test_form_opportunity_redis import Redis


class CameBack(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        cls.HAND_IN = static_script("lib/assignment.ts", "HAND_IN_WRITE_IF")
        cls.RSVP = static_script("lib/community-events.ts", "KEEP_RSVP_IF_NOT_ERASED")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:came-back:" + uuid.uuid4().hex + ":"
        self.work, self.files, self.waiting, self.all, self.places, self.prints = self.keys = [
            prefix + name for name in ("work", "files", "waiting", "all", "places", "prints")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def hand_in(self, read="", new="the work", seconds=900, review="1"):
        return self.redis.command("EVAL", self.HAND_IN, 5, self.work, self.files, self.waiting, self.all, self.prints,
                                  read, new, "file.pdf", 1000, review, 5, "lesson|who", "print", seconds)

    def come(self, member="who", seconds=900):
        return self.redis.command("EVAL", self.RSVP, 2, self.places, self.prints, member, "print", "mark", seconds)

    def deleted(self, ago):
        self.redis.command("HSET", self.prints, "print", int(self.redis.command("TIME")[0]) - ago)

    def written(self):
        return self.redis.command("EXISTS", self.work, self.files, self.waiting, self.all, self.places)

    def test_nobody_deleted(self):
        self.assertEqual(self.hand_in(), 1)
        self.assertEqual(self.redis.command("GET", self.work), "the work")
        self.assertEqual(self.redis.command("ZSCORE", self.waiting, "lesson|who"), "5")
        self.assertEqual(self.hand_in(), 0)
        self.assertEqual(self.hand_in(read="the work", new="again", review=""), 1)
        self.assertEqual(self.redis.command("ZCARD", self.waiting), 0)
        self.assertEqual(self.come(), [1, 1])
        self.assertEqual(self.come(), [0, 1])
        self.assertEqual(self.come("other"), [1, 2])

    def test_somebody_just_deleted_leaves_nothing(self):
        for ago in (0, 600):
            self.deleted(ago)
            self.assertEqual((self.hand_in(), self.come()), (-1, [-1, 0]))
        self.deleted(930)
        self.assertEqual((self.hand_in(seconds=960), self.come(seconds=960)), (-1, [-1, 0]))
        self.assertEqual(self.written(), 0)

    def test_a_deletion_that_is_over_stops_nobody(self):
        self.deleted(1000)
        self.assertEqual((self.hand_in(), self.come()), (1, [1, 1]))

    def test_a_print_that_does_not_read_leaves_nothing(self):
        for held in ("yesterday", "", "-5", "1.5"):
            self.redis.command("HSET", self.prints, "print", held)
            self.assertEqual((self.hand_in(), self.come()), (-2, [-2, 0]))
        self.assertEqual(self.written(), 0)


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(CameBack)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
