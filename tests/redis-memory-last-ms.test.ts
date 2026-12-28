/**
 * The last millisecond of a key (#6022). Redis 7.4 takes a key as gone only once the time is past its end
 * (src/db.c keyIsExpiredWithDictIndex: `return now > when;`), so the key still answers in the millisecond it ends. The
 * in-memory Redis dropped it in that millisecond. A command that sets an end already reached deletes at once in both
 * (checkAlreadyExpired: `when <= commandTimeSnapshot()`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRedis } from "@/lib/redis-memory";

const AT = 1_800_000_000_000;
const world = () => {
  const redis = new MemoryRedis();
  redis.now = () => AT;
  redis.run(["SET", "k", "v", "EX", 5]);
  return redis;
};

test("a key answers in the millisecond it ends, and is gone in the next", () => {
  const redis = world();
  redis.advance(5_000);
  assert.deepEqual([redis.run(["GET", "k"]), redis.run(["PTTL", "k"]), redis.run(["EXISTS", "k"])], ["v", 0, 1]);
  redis.advance(1);
  assert.deepEqual([redis.run(["GET", "k"]), redis.run(["PTTL", "k"]), redis.run(["EXISTS", "k"])], [null, -2, 0]);
});

test("an end already reached when it is set deletes at once", () => {
  for (const command of [["PEXPIRE", "k", 0], ["EXPIREAT", "k", AT / 1000], ["EXPIRE", "k", 0]]) {
    const redis = world();
    redis.run(command);
    assert.equal(redis.run(["EXISTS", "k"]), 0, String(command));
  }
});

test("a copy restored with an end already reached is not kept, and one a millisecond later is", () => {
  const redis = world();
  const copy = redis.run(["DUMP", "k"]) as string;
  assert.equal(redis.run(["RESTORE", "c", AT, copy, "ABSTTL"]), "OK");
  assert.equal(redis.run(["EXISTS", "c"]), 0);
  assert.equal(redis.run(["RESTORE", "k", AT, copy, "REPLACE", "ABSTTL"]), "OK");
  assert.equal(redis.run(["EXISTS", "k"]), 0, "what it replaced is gone too");
  assert.equal(redis.run(["RESTORE", "c", AT + 1, copy, "ABSTTL"]), "OK");
  assert.deepEqual([redis.run(["GET", "c"]), redis.run(["PTTL", "c"])], ["v", 1]);
});
