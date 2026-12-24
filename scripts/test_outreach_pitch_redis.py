"""The scripts that write and stop a pitch (lib/outreach.ts), synthetic keys on disposable loopback Redis."""
import json
import os
from pathlib import Path
import re
import unittest
import uuid
from test_form_opportunity_redis import Redis


class OutreachPitch(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if os.environ.get("MARKTMORGEN_REDIS_INTEGRATION") != "1":
            raise RuntimeError("Dedicated disposable loopback Redis required")
        source = (Path(__file__).resolve().parents[1] / "lib/outreach.ts").read_text(encoding="utf-8")
        cls.SCRIPTS = {}
        for name in ("PITCH_START_IF_LIVE", "PITCH_STOP_IF_READ", "PITCH_DROP_IF_READ", "STOP_IF_STORE_LIVE"):
            match = re.search(rf"export const {name} = `([^`]+)`;", source)
            if not match or "${" in match[1] or "\\" in match[1]:
                raise RuntimeError("Expected static Lua")
            cls.SCRIPTS[name] = match[1]

    def setUp(self):
        self.redis = Redis()
        prefix = "marktmorgen:integration:outreach-pitch:" + uuid.uuid4().hex + ":"
        self.live, self.erasing, self.pitches, self.day, self.link, self.old, self.stops, self.everyone = self.keys = [
            prefix + name for name in ("live", "erasing", "pitches", "day", "link", "old", "stops", "everyone")]
        self.redis.command("SET", self.live, "ref")
        self.redis.command("HSET", self.pitches, "before", "older")
        self.redis.command("SET", self.old, "open")

    def tearDown(self):
        try:
            self.redis.command("DEL", *self.keys)
        finally:
            self.redis.close()

    def start(self, stats_id="", drop=("before", "older", "nobody", "read")):
        keys = [self.live, self.erasing, self.stops, self.everyone, self.pitches, self.day, self.link, self.old]
        return self.redis.command("EVAL", self.SCRIPTS["PITCH_START_IF_LIVE"], len(keys), *keys, "field", stats_id, "ref", "new", "words", "where", 1000, "example.com", "www.example.org", *drop)

    def written(self):
        return [self.redis.command(*c) for c in (("HGET", self.pitches, "new"), ("HGET", self.pitches, "before"), ("GET", self.day), ("GET", self.link), ("GET", self.old))]

    def test_a_live_store_keeps_its_pitch_and_only_what_was_there_is_counted_as_removed(self):
        self.assertEqual([self.start(), self.written()], [2, ["words", None, "1", "where", None]])
        self.assertTrue(900 < self.redis.command("TTL", self.day) <= 1000)
        self.assertEqual(self.redis.command("TTL", self.link), -1)
        self.assertEqual([self.start(drop=()), self.redis.command("GET", self.day)], [1, "2"])

    def test_nothing_is_written_for_a_store_gone_erasing_or_moved(self):
        untouched = [None, "older", None, None, "open"]
        self.redis.command("HSET", self.erasing, "field", "1")
        self.assertEqual([self.start(), self.written()], [0, untouched])
        self.redis.command("DEL", self.erasing)
        for held in ("another ref", None):
            self.redis.command(*(("SET", self.live, held) if held else ("DEL", self.live)))
            self.assertEqual([self.start(), self.written()], [0, untouched])

    def test_a_store_from_before_ids_is_told_by_its_own_record(self):
        for held, answer in ((None, 0), ("not a record", -1), ("7", -1), (json.dumps({"statsId": "other"}), 0), (json.dumps({"statsId": "mine"}), 2)):
            self.redis.command(*(("SET", self.live, held) if held else ("DEL", self.live)))
            self.assertEqual(self.start("mine"), answer)

    def test_nothing_is_written_to_a_business_that_asked_to_stop_nor_over_a_pitch_that_changed(self):
        untouched = [None, "older", None, None, "open"]
        for stops in (self.stops, self.everyone):
            for domain in ("example.com", "www.example.org"):
                self.redis.command("SADD", stops, domain)
                self.assertEqual([self.start(), self.written()], ["stopped", untouched])
                self.redis.command("DEL", stops)
        self.redis.command("SADD", self.stops, "another.example")
        self.assertEqual([self.start(drop=("nobody", "read", "before", "read")), self.written()], ["changed", untouched])
        self.assertEqual(self.start(), 2)

    def drop(self, before, *link):
        return self.redis.command("EVAL", self.SCRIPTS["PITCH_DROP_IF_READ"], 1 + len(link), self.pitches, *link, "before", before)

    def test_a_draft_goes_with_its_stop_link_only_as_it_was_read(self):
        self.assertEqual([self.drop("changed", self.old), self.redis.command("HGET", self.pitches, "before"), self.redis.command("GET", self.old)], [0, "older", "open"])
        self.assertEqual([self.drop("older", self.old), self.redis.command("EXISTS", self.pitches, self.old)], [1, 0])
        self.redis.command("HSET", self.pitches, "before", "older")
        self.assertEqual([self.drop("older"), self.drop("older"), self.redis.command("EXISTS", self.pitches)], [1, 0, 0])

    def close(self):
        return self.redis.command("EVAL", self.SCRIPTS["STOP_IF_STORE_LIVE"], 2, self.live, self.stops, "example.com")

    def test_a_stop_is_kept_for_the_store_only_while_the_store_is_there(self):
        self.assertEqual([self.close(), self.close(), self.redis.command("SMEMBERS", self.stops)], [1, 1, ["example.com"]])
        self.redis.command("DEL", self.live, self.stops)
        self.assertEqual([self.close(), self.redis.command("EXISTS", self.stops)], [0, 0])

    def stop(self, before):
        return self.redis.command("EVAL", self.SCRIPTS["PITCH_STOP_IF_READ"], 2, self.pitches, self.stops, "before", before, "stopped", "example.com")

    def test_a_stop_closes_the_business_with_its_pitch_or_not_at_all(self):
        self.assertEqual([self.stop("changed"), self.redis.command("EXISTS", self.stops)], [0, 0])
        self.assertEqual([self.stop("older"), self.redis.command("HGET", self.pitches, "before"), self.redis.command("SMEMBERS", self.stops)], [1, "stopped", ["example.com"]])
        self.redis.command("DEL", self.pitches, self.stops)
        self.assertEqual([self.stop("older"), self.redis.command("EXISTS", self.pitches, self.stops)], [0, 0])


def main():
    suite = unittest.defaultTestLoader.loadTestsFromTestCase(OutreachPitch)
    if not unittest.TextTestRunner(verbosity=2).run(suite).wasSuccessful():
        raise SystemExit(1)


if __name__ == "__main__":
    main()
