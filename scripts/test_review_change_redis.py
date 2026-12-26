"""lib/reviews.ts CHANGE_REVIEW and SUMMARY_IF_REVIEWS as written, synthetic keys on disposable loopback Redis."""
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis

ID, AT, MEMBER, LIFE = "0123456789abcdef", "1700000000000", "abcdef012345|0123456789abcdef", 691_200


def static(source, name):
    match = re.search(r"export const " + name + r" = `([^`]+)`;", source)
    if not match or "${" in match[1] or "\\" in match[1]:
        raise RuntimeError("Expected static Lua: " + name)
    return match[1]


class ReviewChange(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/reviews.ts").read_text(encoding="utf-8")
        cls.change_script, cls.summary_script = static(source, "CHANGE_REVIEW"), static(source, "SUMMARY_IF_REVIEWS")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:review-change:" + uuid.uuid4().hex + ":"
        self.keys = [prefix + name for name in ("rows", "shown", "all", "mark", "themes", "summaries")]
        self.rows, self.shown, self.all, self.mark, self.themes, self.summaries = self.keys

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def change(self, was, after, hidden="0", version="", since=AT):
        return self.redis.command("EVAL", self.change_script, 5, *self.keys[:5], ID, was, after, hidden, AT, MEMBER, version, LIFE, since)

    def places(self):
        return self.redis.command("ZSCORE", self.shown, ID), self.redis.command("ZSCORE", self.all, MEMBER)

    def test_a_deleted_review_stays_deleted(self):
        self.assertEqual(self.change("one", "two", version="v"), 0)
        self.assertEqual(self.redis.command("EXISTS", *self.keys), 0)

    def test_a_review_changed_meanwhile_is_not_written_over(self):
        self.redis.command("HSET", self.rows, ID, "newer")
        self.assertEqual((self.change("one", "two", "1", "v"), self.redis.command("HGET", self.rows, ID)), (0, "newer"))
        self.assertEqual(self.redis.command("EXISTS", *self.keys[1:]), 0)

    def test_an_answer_keeps_its_places_and_the_summary(self):
        self.redis.command("HSET", self.rows, ID, "one")
        self.redis.command("ZADD", self.themes, AT, "theme")
        self.assertEqual((self.change("one", "two"), self.redis.command("HGET", self.rows, ID), self.places()), (1, "two", (AT, AT)))
        self.assertEqual(self.redis.command("EXISTS", self.mark, self.themes), 1)

    def test_a_hidden_review_leaves_the_page_and_the_summary_that_read_it(self):
        self.redis.command("HSET", self.rows, ID, "one")
        self.redis.command("ZADD", self.shown, AT, ID)
        self.redis.command("ZADD", self.themes, AT, "theme")
        self.assertEqual((self.change("one", "two", "1", "v"), self.places()), (1, (None, AT)))
        self.assertEqual((self.redis.command("GET", self.mark), self.redis.command("EXISTS", self.themes)), ("v", 0))
        self.assertTrue(LIFE - 10 <= self.redis.command("TTL", self.mark) <= LIFE)

    def test_a_summary_made_before_the_review_stays_unless_every_theme_goes(self):
        self.redis.command("HSET", self.rows, ID, "one")
        self.redis.command("ZADD", self.themes, int(AT) - 1, "older")
        self.assertEqual((self.change("one", "two", "1", "v"), self.redis.command("ZCARD", self.themes)), (1, 1))
        self.assertEqual((self.change("two", "three", "1", "w", "-inf"), self.redis.command("ZCARD", self.themes)), (1, 0))

    def test_numbers_are_kept_only_for_a_product_with_reviews(self):
        def keep(text):
            return self.redis.command("EVAL", self.summary_script, 2, self.rows, self.summaries, "abcdef012345", text)
        self.assertEqual((keep("{}"), self.redis.command("EXISTS", self.summaries)), (0, 0))
        self.redis.command("HSET", self.rows, ID, "one")
        self.assertEqual((keep("{}"), keep("[]"), self.redis.command("HGET", self.summaries, "abcdef012345")), (1, 0, "[]"))


def main():
    result = unittest.TextTestRunner().run(unittest.defaultTestLoader.loadTestsFromTestCase(ReviewChange))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
