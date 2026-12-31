/**
 * The last millisecond of a key (#6022). Redis 7.4 takes a key as gone only once the time is past its end
 * (src/db.c keyIsExpiredWithDictIndex: `return now > when;`), so the key still answers in the millisecond it ends. The
 * in-memory Redis dropped it in that millisecond. A command that sets an end already reached deletes at once in both
 * (checkAlreadyExpired: `when <= commandTimeSnapshot()`).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { MemoryRedis } from "@/lib/redis-memory";
import { STUDIO_DEMO_SEED_SCRIPT } from "@/lib/studio-demo";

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

// Measured on Redis 7.4.12: in one script, SET with PXAT now is still there after it, and PEXPIREAT now is not.
test("the studio demo's own script ends its record by EXPIREAT and its values by SET with EXAT", () => {
  for (const [end, record, value] of [[AT / 1000, 0, 1], [AT / 1000 - 1, 0, 0], [AT / 1000 + 1, 1, 1]]) {
    const redis = world();
    assert.equal(redis.run(["EVAL", STUDIO_DEMO_SEED_SCRIPT, 2, "s", "d", end, "2027-01-15", AT, AT + 1000, 5, "draft"]), 1);
    assert.deepEqual([redis.run(["EXISTS", "s"]), redis.run(["EXISTS", "d"])], [record, value], String(end));
  }
});

test("the studio demo's own script counts every command it runs, the one that is refused too", () => {
  const seed = (...ends: (string | number)[]) => {
    const redis = world();
    const before = redis.scriptCalls;
    const run = () => redis.run(["EVAL", STUDIO_DEMO_SEED_SCRIPT, 3, "s", "d", "e", ...ends, "2027-01-15", AT, AT + 1000, 5, "draft", "more"]);
    let said: unknown;
    try { said = run(); } catch { said = "refused"; }
    return [said, redis.scriptCalls - before, redis.run(["EXISTS", "s"]), redis.run(["EXISTS", "d"])];
  };
  // EXISTS, HSET, EXPIREAT and one SET for each value.
  assert.deepEqual(seed(AT / 1000 + 1), [1, 5, 1, 1]);
  // An end that EXPIREAT refuses: EXISTS, HSET and the EXPIREAT itself; what the HSET wrote stays, as in Redis.
  assert.deepEqual(seed("1800000000.0"), ["refused", 3, 1, 0]);
  // A record already there: EXISTS alone.
  const redis = world();
  redis.run(["SET", "s", "1"]);
  const before = redis.scriptCalls;
  assert.deepEqual([redis.run(["EVAL", STUDIO_DEMO_SEED_SCRIPT, 2, "s", "d", AT / 1000 + 1, "2027-01-15", AT, AT + 1000, 5, "draft"]), redis.scriptCalls - before], [0, 1]);
});
