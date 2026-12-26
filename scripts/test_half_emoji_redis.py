"""Records ending in half an emoji, read by the scripts that delete or keep them (lib/redis-whole-text.ts).

Synthetic keys on disposable loopback Redis. The scripts of lib/form-store.ts, lib/lesson-comments.ts and
lib/flow-versions.ts run as the site sends them: Redis's own cjson refuses half an emoji, which JSON.parse takes.
"""
import os
from pathlib import Path
import re
import time
import unittest
import uuid
from test_form_opportunity_redis import Redis

ROOT = Path(__file__).resolve().parents[1]
BS = chr(92)
# What JSON.stringify leaves of a text cut in an emoji's middle: its first half, or its second one; and three texts that are whole.
HALVES = ("warm " + BS + "ud83d", BS + "ude00 warm", BS * 3 + "uD83D")
NO_ADDRESS = ("@bostone on Instagram", "aaaaaa", "write to ana@example.com", "bo.stone", "bo@studio", "bo@studio.", "bo@.studio", "bo@a.b@c")
WHOLE = ("warm", BS * 2 + "ud83d", "caf" + BS + "u00e9", BS + "nud83d")
PARENT, REPLY, OTHER = "parent000001", "reply0000001", "other0000001"


def script(file, name):
    helper = re.search(r"export const WHOLE_TEXT_LUA = `([^`]+)`;", (ROOT / "lib/redis-whole-text.ts").read_text(encoding="utf-8"))
    match = re.search(r"const " + name + r" = `([^`]+)`;", (ROOT / file).read_text(encoding="utf-8"))
    if not helper or not match:
        raise RuntimeError("Expected Lua")
    lua = match[1].replace("${WHOLE_TEXT_LUA}", helper[1])
    if "${" in lua or BS in lua:
        raise RuntimeError("Expected static Lua")
    return lua


def comment(name, by, text, parent=None):
    return ('{"id":"' + name + '","l":"lesson1","b":"' + by + '","n":"Ana","t":"' + text + '","at":1'
            + (',"r":"' + parent + '"' if parent else "") + "}")


class HalfEmoji(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:half-emoji:" + uuid.uuid4().hex + ":"
        self.one, self.two, self.three, self.four, self.five = self.keys = [prefix + name for name in ("1", "2", "3", "4", "5")]

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def test_a_persons_form_answers_go_whatever_their_text(self):
        forget = script("lib/form-store.ts", "FORGET_FORM_PERSON")
        for text in HALVES + WHOLE:
            hers = '{"id":"r1","answers":{"mail":"Ana@example.com","why":"' + text + '"}}'
            other = '{"id":"r2","answers":{"mail":"bo@example.com","why":"' + text + '"}}'
            self.redis.command("DEL", self.one)
            self.redis.command("RPUSH", self.one, hers, other)
            self.assertEqual(self.redis.command("EVAL", forget, 1, self.one, "ana@example.com"), [1, hers, 1], text)
            self.assertEqual(self.redis.command("LRANGE", self.one, 0, -1), [other], text)

    def test_somebody_elses_form_answer_loses_only_the_persons_address(self):
        forget = script("lib/form-store.ts", "FORGET_FORM_PERSON")

        def row(name, mine, friend, said='"id":"r1",', tags="[]"):
            return ('{' + said + '"at":1,"answers":{"name01":"' + name + '","mine01":"' + mine + '","friend":"' + friend
                    + '","tags01":' + tags + ',"size01":3}}')
        for text in HALVES + WHOLE:
            hers, his = row(text, "ana@example.com", "Bo@example.com"), row(text, "bo@example.com", "")
            left = row(text, "ana@example.com", "")
            self.redis.command("DEL", self.one, self.two)
            self.redis.command("RPUSH", self.one, his, hers, hers)
            self.redis.command("RPUSH", self.two, his)
            got = self.redis.command("EVAL", forget, 2, self.two, self.one, "bo@example.com", "", "mine01")
            self.assertEqual(got, [1, his, 1, 2, hers, left, 2, hers, left, 2, his, 1], text)
            self.assertEqual(self.redis.command("LRANGE", self.one, 0, -1), [left, left], text)
            self.assertEqual(self.redis.command("LRANGE", self.two, 0, -1), [], text)
        # Whole when the form does not say, when the own question is blank or gives no address, and when the response has no id.
        hers = row("Ana", "ana@example.com", "bo@example.com")
        for kept, own in ((hers, ""), (row("Ana", "", "bo@example.com"), "mine01"), *((row("Bo", said, "bo@example.com"), "mine01") for said in NO_ADDRESS), (row("Ana", "ana@example.com", "bo@example.com", ""), "mine01")):
            self.redis.command("RPUSH", self.two, kept)
            self.assertEqual(self.redis.command("EVAL", forget, 1, self.two, "bo@example.com", own), [1, kept, 1])
        # Words that look like an answer stay; an address whose text cannot be taken out exactly takes the response with it.
        quoted = "a" + BS + '"b@example.com'
        self.redis.command("RPUSH", self.two, row("Ana", "ana@example.com", quoted))
        self.assertEqual(self.redis.command("EVAL", forget, 1, self.two, 'a"b@example.com', "mine01")[2], 1)
        self.assertEqual(self.redis.command("LRANGE", self.two, 0, -1), [])

    def test_words_where_an_address_goes_take_no_longer_than_other_words(self):
        for said in ("a@" + "." * 20_000 + "@", "a@" + "." * 20_000 + " b", "a" * 20_000):
            rows = ['{"id":"r%d","answers":{"mail":"bo@example.com","mine":"%s"}}' % (at, said) for at in range(4)]
            self.redis.command("DEL", self.one)
            self.redis.command("RPUSH", self.one, *rows)
            began = time.monotonic()
            self.redis.command("EVAL", script("lib/form-store.ts", "FORGET_FORM_PERSON"), 1, self.one, "bo@example.com", "mine")
            self.assertLess(time.monotonic() - began, 1.5)
            self.assertEqual(self.redis.command("LLEN", self.one), 0)

    def test_a_long_run_of_backslashes_takes_no_longer_than_other_words(self):
        # Redis answers nobody while a script runs: its time must grow with the text and no more.
        rows = ['{"id":"r%d","answers":{"mail":"bo@example.com","why":"%s"}}' % (at, BS * 20_000) for at in range(4)]
        self.redis.command("RPUSH", self.one, *rows)
        began = time.monotonic()
        self.assertEqual(self.redis.command("EVAL", script("lib/form-store.ts", "FORGET_FORM_PERSON"), 1, self.one, "ana@example.com"), [])
        self.assertLess(time.monotonic() - began, 1.5)

    def thread(self, text):
        # The comments, the newest, the answer counts, the names, the lesson's comments.
        self.redis.command("DEL", *self.keys)
        rows = {PARENT: comment(PARENT, "ana", text), REPLY: comment(REPLY, "bo", text, PARENT), OTHER: comment(OTHER, "bo", text)}
        for score, (name, raw) in enumerate(rows.items()):
            self.redis.command("HSET", self.one, name, raw)
            self.redis.command("ZADD", self.two, score, name)
            self.redis.command("ZADD", self.five, score, name)
        self.redis.command("HSET", self.three, PARENT, 1)
        self.redis.command("HSET", self.four, "ana", "Ana")
        return rows

    def left(self):
        return [sorted(self.redis.command("HKEYS", self.one)), self.redis.command("ZRANGE", self.two, 0, -1),
                self.redis.command("HGETALL", self.three), self.redis.command("ZRANGE", self.five, 0, -1)]

    def test_a_students_comments_and_the_answers_under_them_go_whatever_their_text(self):
        forget = script("lib/lesson-comments.ts", "FORGET_LESSON_COMMENTS")
        for text in HALVES + WHOLE:
            rows = self.thread(text)
            name, gone = self.redis.command("EVAL", forget, 5, *self.keys, "ana", "lesson1")
            self.assertEqual([name, sorted(gone)], ["Ana", sorted([rows[PARENT], rows[REPLY]])], text)
            self.assertEqual(self.left(), [[OTHER], [OTHER], [], [OTHER]], text)

    def test_comments_taken_out_take_the_answers_under_them(self):
        take = script("lib/lesson-comments.ts", "TAKE_LESSON_COMMENTS")
        for text in HALVES + WHOLE:
            rows = self.thread(text)
            gone = self.redis.command("EVAL", take, 4, self.one, self.two, self.three, self.five, "ids", PARENT)
            self.assertEqual(sorted(gone), sorted([rows[PARENT], rows[REPLY]]), text)
            self.assertEqual(self.left(), [[OTHER], [OTHER], [], [OTHER]], text)
            self.thread(text)
            self.redis.command("EVAL", take, 4, self.one, self.two, self.three, self.five, "ids", REPLY)
            self.assertEqual(self.left()[2], [PARENT, "0"], text)

    def test_the_creator_deletes_a_thread_whatever_its_text(self):
        delete = script("lib/lesson-comments.ts", "DELETE_THREAD")
        for text in HALVES + WHOLE:
            self.thread(text)
            count, freed = self.redis.command("EVAL", delete, 4, self.one, self.five, self.two, self.three, PARENT, "lesson1", 100, 64, 64)
            self.assertEqual([count, freed > 0], [2, True], text)
            self.assertEqual(self.left(), [[OTHER], [OTHER], [], [OTHER]], text)

    def test_a_comment_whose_text_was_cut_is_still_answered(self):
        add = script("lib/lesson-comments.ts", "ADD_LESSON_COMMENT")
        for text in HALVES + WHOLE:
            self.thread(text)
            answer = comment("reply0000002", "bo", "Yes", PARENT)
            self.assertEqual(self.redis.command("EVAL", add, 4, self.one, self.five, self.two, self.three, PARENT, "lesson1", "reply0000002", answer, 9, 50, 500, 500),
                             [1, 1, 1, 0, 2], text)

    def test_a_workflows_earlier_version_is_kept_whatever_another_ones_name(self):
        keep = script("lib/flow-versions.ts", "KEEP_FLOW_VERSION")
        for text in HALVES + WHOLE:
            self.redis.command("DEL", *self.keys)
            self.redis.command("SET", self.two, '[{"id":"other","name":"' + text + '"},{"id":"flow1","name":"Welcome"}]')
            self.assertEqual(self.redis.command("EVAL", keep, 3, self.one, self.two, self.three, 0, "", "version", 10, "flow1", "flow1"), 1, text)
            self.assertEqual([self.redis.command("LRANGE", self.one, 0, -1), self.redis.command("SMEMBERS", self.three)], [["version"], ["flow1"]], text)

    def test_what_is_no_record_is_still_left_alone(self):
        self.redis.command("RPUSH", self.one, "{", "7", BS + "ud83d")
        self.assertEqual(self.redis.command("EVAL", script("lib/form-store.ts", "FORGET_FORM_PERSON"), 1, self.one, "ana@example.com"), [])
        self.assertEqual(self.redis.command("LLEN", self.one), 3)


def main():
    result = unittest.TextTestRunner().run(unittest.TestLoader().loadTestsFromTestCase(HalfEmoji))
    if not result.wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
