/**
 * The stand-in's hash, list, set and sorted-set commands refuse a key of another kind with WRONGTYPE, as Redis does,
 * and leave that key as it was (review of #5907, A1, GPT-6.1 Terra). Before, they put a new collection in its place:
 * harmless while a pipeline stopped at its first error, but once a pipeline runs every command, as Redis does
 * (#5907), a later HGETALL on a string key deleted the string, where Redis keeps it.
 *
 * With REDIS_ARITY_SERVER naming a Redis 7 server binary, as tests/redis-memory-arity.test.ts does, every case also
 * runs on a private real Redis, whose replies must match. GETDEL and STRLEN are among them since issue #5918, item 1:
 * before, they answered null and 0 on a key of another kind.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { MemoryRedis } from "@/lib/redis-memory";

const WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value";

/** A key of each kind, and the commands of the other kinds that must refuse it. */
const KINDS: { make: string[]; read: string[]; refused: string[][] }[] = [
  { make: ["SET", "k", "important"], read: ["GET", "k"], refused: [["HGETALL", "k"], ["HGET", "k", "f"], ["HSET", "k", "f", "v"], ["LPUSH", "k", "a"], ["RPUSH", "k", "a"], ["LRANGE", "k", "0", "-1"], ["SADD", "k", "a"], ["SMEMBERS", "k"], ["ZADD", "k", "1", "a"], ["ZRANGE", "k", "0", "-1"]] },
  { make: ["HSET", "k", "f", "v"], read: ["HGETALL", "k"], refused: [["PFADD", "k", "x"], ["PFCOUNT", "k"], ["GET", "k"], ["GETDEL", "k"], ["STRLEN", "k"], ["LPUSH", "k", "a"], ["LRANGE", "k", "0", "-1"], ["SADD", "k", "a"], ["SMEMBERS", "k"], ["ZADD", "k", "1", "a"], ["ZRANGE", "k", "0", "-1"]] },
  { make: ["RPUSH", "k", "a"], read: ["LRANGE", "k", "0", "-1"], refused: [["PFADD", "k", "x"], ["PFCOUNT", "k"], ["GET", "k"], ["GETDEL", "k"], ["STRLEN", "k"], ["HGETALL", "k"], ["HSET", "k", "f", "v"], ["SADD", "k", "a"], ["SMEMBERS", "k"], ["ZADD", "k", "1", "a"], ["ZRANGE", "k", "0", "-1"]] },
  { make: ["SADD", "k", "a"], read: ["SMEMBERS", "k"], refused: [["PFADD", "k", "x"], ["PFCOUNT", "k"], ["GET", "k"], ["GETDEL", "k"], ["STRLEN", "k"], ["HGETALL", "k"], ["HSET", "k", "f", "v"], ["LPUSH", "k", "a"], ["LRANGE", "k", "0", "-1"], ["ZADD", "k", "1", "a"], ["ZRANGE", "k", "0", "-1"]] },
  { make: ["ZADD", "k", "1", "a"], read: ["ZRANGE", "k", "0", "-1"], refused: [["PFADD", "k", "x"], ["PFCOUNT", "k"], ["GET", "k"], ["GETDEL", "k"], ["STRLEN", "k"], ["HGETALL", "k"], ["HSET", "k", "f", "v"], ["LPUSH", "k", "a"], ["LRANGE", "k", "0", "-1"], ["SADD", "k", "a"], ["SMEMBERS", "k"]] },
  // A HyperLogLog is its own kind: Redis keeps it as a string, so every set, hash, list and sorted-set command refuses it
  // (review of #5916, A1; before, it was a Set here, and SMEMBERS, SADD, SUNION and the rest read and changed it).
  { make: ["PFADD", "k", "a", "b"], read: ["PFCOUNT", "k"], refused: [["SADD", "k", "c"], ["SMEMBERS", "k"], ["SREM", "k", "a"], ["SCARD", "k"], ["SISMEMBER", "k", "a"], ["SMISMEMBER", "k", "a"], ["SUNION", "k"], ["SSCAN", "k", "0"], ["SPOP", "k"], ["SRANDMEMBER", "k", "1"], ["HGETALL", "k"], ["HSET", "k", "f", "v"], ["LPUSH", "k", "a"], ["LRANGE", "k", "0", "-1"], ["ZADD", "k", "1", "a"], ["ZRANGE", "k", "0", "-1"]] },
];

for (const kind of KINDS) {
  for (const command of kind.refused) {
    test(`stand-in: ${command.join(" ")} on a key made by ${kind.make[0]} is refused, and the key is kept`, () => {
      const store = new MemoryRedis();
      store.run(kind.make);
      const before = store.run(kind.read);
      // The stand-in's GET answers a bare "WRONGTYPE" (tests/redis-get-type.test.ts holds it); the real reply is checked
      // word for word against Redis below.
      assert.throws(() => store.run(command), { message: /^WRONGTYPE/ });
      assert.deepEqual(store.run(kind.read), before);
    });
  }
}

/** The reviewer's case: a pipeline whose first read fails on a key of another kind goes on, and a later read of a key of
 * another kind fails too, without deleting it. */
// The last command marks that the pipeline went on past both errors (review of #5916, A5: before, nothing showed it).
const PIPELINE = [["GET", "stages"], ["HGETALL", "deal"], ["GET", "deal"], ["SET", "after", "applied"]];

test("stand-in: a pipeline whose reads fail on keys of another kind leaves both keys, and throws the first error", async () => {
  const store = new MemoryRedis();
  store.run(["HSET", "stages", "a", "1"]);
  store.run(["SET", "deal", "important"]);
  await assert.rejects(store.pipeline(PIPELINE), { message: /^WRONGTYPE/ });
  assert.equal(store.run(["GET", "deal"]), "important");
  assert.deepEqual(store.run(["HGETALL", "stages"]), ["a", "1"]);
  assert.equal(store.run(["GET", "after"]), "applied");
});

/** A plain set is a source ZUNIONSTORE and ZINTERSTORE take, each member scored 1; a hash is not (review of #5907, N4). */
const SET_AS_SOURCE: string[][] = [["ZADD", "z", "2", "a", "3", "b"], ["SADD", "s", "a", "c"], ["HSET", "h", "f", "v"]];

test("stand-in: a plain set is a source of ZUNIONSTORE and ZINTERSTORE, scored 1; a hash is refused", () => {
  const store = new MemoryRedis();
  for (const command of SET_AS_SOURCE) store.run(command);
  assert.equal(store.run(["ZUNIONSTORE", "u", "2", "z", "s"]), 3);
  assert.deepEqual(store.run(["ZRANGE", "u", "0", "-1", "WITHSCORES"]), ["c", "1", "a", "3", "b", "3"]);
  assert.equal(store.run(["ZINTERSTORE", "i", "2", "z", "s"]), 1);
  assert.deepEqual(store.run(["ZRANGE", "i", "0", "-1", "WITHSCORES"]), ["a", "3"]);
  assert.throws(() => store.run(["ZUNIONSTORE", "x", "2", "z", "h"]), { message: /^WRONGTYPE/ });
  assert.deepEqual(store.run(["HGETALL", "h"]), ["f", "v"]);
});

test("stand-in: a key whose time is up is gone before its kind is read, also when it is not the command's first key (review of #5907, N3)", () => {
  const store = new MemoryRedis();
  const at = Date.now();
  store.now = () => at;
  store.run(["PFADD", "hll", "a"]);
  store.run(["SET", "gone", "1", "EX", "1"]);
  store.run(["SET", "gone-list", "1", "EX", "1"]);
  // A HyperLogLog whose time is up, as the second key: its members are gone with it (review of #5916, A5).
  store.run(["PFADD", "gone-hll", "x", "y"]);
  store.run(["EXPIRE", "gone-hll", "1"]);
  store.advance(2_000);
  assert.equal(store.run(["PFCOUNT", "hll", "gone"]), 1);
  assert.equal(store.run(["PFCOUNT", "hll", "gone-hll"]), 1);
  assert.equal(store.run(["LPUSH", "gone-list", "a"]), 1);
});

test("stand-in: a HyperLogLog is not a source of ZUNIONSTORE, as Redis stores it as a string (review of #5907, N8)", () => {
  const store = new MemoryRedis();
  store.run(["ZADD", "z", "2", "a"]);
  store.run(["PFADD", "hll", "a", "b"]);
  assert.throws(() => store.run(["ZUNIONSTORE", "x", "2", "z", "hll"]), { message: /^WRONGTYPE/ });
  assert.equal(store.run(["PFCOUNT", "hll"]), 2);
});

test("stand-in: one instant per command, so a key live when the command starts does not run out half-way (review of #5907, N7)", () => {
  const store = new MemoryRedis();
  const at = Date.now();
  store.now = () => at;
  store.run(["HSET", "k", "f", "v"]);
  store.run(["EXPIRE", "k", "1"]);
  // The clock moves on between two reads of it: 0.5 s at the first read, 2 s at every one after.
  let reads = 0;
  store.now = () => (reads++ === 0 ? at + 500 : at + 2_000);
  store.run(["HSET", "k", "g", "w"]);
  store.now = () => at + 500;
  assert.deepEqual(store.run(["HGETALL", "k"]), ["f", "v", "g", "w"]);
  assert.equal(store.run(["TTL", "k"]), 1);
});

test("stand-in: one instant for a whole script, so a key read live is still there when the script writes it (review of #5916, A5)", () => {
  // lib/contacts.ts's fenced write reads the field (HGET) and then writes it (HSET) on the same hash. With the clock read
  // once per command, the HSET found the hash gone and made a new one with only the written field.
  const store = new MemoryRedis();
  const at = Date.now();
  store.now = () => at;
  store.run(["SET", "fence", "1"]);
  store.run(["HSET", "list", "f", "v"]);
  store.run(["EXPIRE", "list", "1"]);
  let reads = 0;
  store.now = () => (reads++ === 0 ? at + 500 : at + 2_000);
  const script = "-- marktmorgen:contact-fenced-write-if:v4\n";
  assert.equal(store.run(["EVAL", script, "6", "list", "marks", "agreed", "left", "fence", "company", "g", "", "w", "", "", "0", "0", "0", "0"]), 1);
  store.now = () => at + 500;
  assert.deepEqual(store.run(["HGETALL", "list"]), ["f", "v", "g", "w"]);
});

test("stand-in: EXPIREAT, PTTL and TTL read the command's one instant, not the clock again (review of #5916, A2)", () => {
  const store = new MemoryRedis();
  const at = 1_800_000_000_000;
  store.now = () => at;
  store.run(["SET", "k", "v"]);
  store.run(["SET", "t", "v", "EX", "1"]);
  // 0.5 s at the first read, 2 s at every one after: a second read inside the command would see the key's time up.
  let reads = 0;
  const twoReads = () => (reads++ === 0 ? at + 500 : at + 2_000);
  store.now = twoReads;
  assert.equal(store.run(["EXPIREAT", "k", String((at + 1_000) / 1000)]), 1);
  reads = 0;
  assert.equal(store.run(["PTTL", "t"]), 500);
  reads = 0;
  assert.equal(store.run(["TTL", "t"]), 1);
  store.now = () => at + 500;
  assert.equal(store.run(["EXISTS", "k"]), 1);
  assert.equal(store.run(["PTTL", "k"]), 500);
});

test("stand-in: a HyperLogLog is a string to Redis: TYPE, GET, INCR, PFADD on a string, and an empty PFADD (review of #5916, A1)", () => {
  const store = new MemoryRedis();
  assert.equal(store.run(["PFADD", "h", "a", "b"]), 1);
  assert.equal(store.run(["TYPE", "h"]), "string");
  assert.match(String(store.run(["GET", "h"])), /^HYLL/);
  assert.throws(() => store.run(["INCR", "h"]), { message: "ERR value is not an integer or out of range" });
  assert.equal(store.run(["PFCOUNT", "h"]), 2);
  store.run(["SET", "s", "hello"]);
  assert.throws(() => store.run(["PFADD", "s", "a"]), { message: "WRONGTYPE Key is not a valid HyperLogLog string value." });
  assert.throws(() => store.run(["PFCOUNT", "s"]), { message: "WRONGTYPE Key is not a valid HyperLogLog string value." });
  assert.equal(store.run(["GET", "s"]), "hello");
  // A new key answers 1 with nothing added, and is kept; a second empty PFADD answers 0.
  assert.equal(store.run(["PFADD", "e"]), 1);
  assert.equal(store.run(["EXISTS", "e"]), 1);
  assert.equal(store.run(["PFADD", "e"]), 0);
  assert.equal(store.run(["PFCOUNT", "missing"]), 0);
  assert.equal(store.run(["EXISTS", "missing"]), 0);
  // An empty HyperLogLog and one holding only "" read differently, so a write that compares the value it read sees the
  // change (review of #5916, N5: before, both read the same, and such a write went through).
  const empty = store.run(["GET", "e"]);
  assert.equal(store.run(["PFADD", "e", ""]), 1);
  assert.equal(store.run(["PFCOUNT", "e"]), 1);
  assert.notEqual(store.run(["GET", "e"]), empty);
  store.run(["PFADD", "two", "a\nb"]);
  store.run(["PFADD", "pair", "a", "b"]);
  assert.notEqual(store.run(["GET", "two"]), store.run(["GET", "pair"]));
});

test("stand-in: DUMP and RESTORE keep a HyperLogLog one, so the copy is refused where the original is (review of #5916, A1)", () => {
  const store = new MemoryRedis();
  store.run(["ZADD", "z", "2", "a"]);
  store.run(["PFADD", "h", "v1"]);
  const dumped = store.run(["DUMP", "h"]);
  store.run(["RESTORE", "copy", "0", String(dumped)]);
  assert.equal(store.run(["TYPE", "copy"]), "string");
  assert.equal(store.run(["PFCOUNT", "copy"]), 1);
  assert.throws(() => store.run(["ZUNIONSTORE", "x", "2", "z", "copy"]), { message: /^WRONGTYPE/ });
  assert.throws(() => store.run(["SMEMBERS", "copy"]), { message: /^WRONGTYPE/ });
  assert.equal(store.run(["EXISTS", "x"]), 0);
});

/** Where the reply that starts at `at` ends, or null while it is not all there (as tests/redis-memory-incr.test.ts reads). */
function replyEnd(buffer: Buffer, at: number): number | null {
  const line = buffer.indexOf("\r\n", at);
  if (line < 0) return null;
  if (buffer[at] === 0x2a) {
    // An array: its count, then each element.
    const count = Number(buffer.toString("latin1", at + 1, line));
    let next = line + 2;
    for (let n = 0; n < count; n += 1) {
      const end = replyEnd(buffer, next);
      if (end === null) return null;
      next = end;
    }
    return next;
  }
  if (buffer[at] !== 0x24) return line + 2;
  const size = Number(buffer.toString("latin1", at + 1, line));
  if (size < 0) return line + 2;
  return buffer.length >= line + 2 + size + 2 ? line + 2 + size + 2 : null;
}
function wholeReplies(buffer: Buffer, count: number): string | null {
  let at = 0;
  for (let n = 0; n < count; n += 1) {
    const end = replyEnd(buffer, at);
    if (end === null) return null;
    at = end;
  }
  return buffer.toString("utf8", 0, at);
}

test("Redis 7 refuses every case the same way, keeps the key, and runs the whole pipeline", { skip: !process.env.REDIS_ARITY_SERVER }, async () => {
  const binary = process.env.REDIS_ARITY_SERVER!;
  const version = spawnSync(binary, ["--version"], { encoding: "utf8" });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /Redis server v=7\./);
  const reservation = createServer();
  await new Promise<void>((resolve) => reservation.listen(0, "127.0.0.1", resolve));
  const address = reservation.address();
  assert.ok(address && typeof address !== "string");
  const port = address.port;
  await new Promise<void>((resolve, reject) => reservation.close((error) => (error ? reject(error) : resolve())));
  const child = spawn(binary, ["--bind", "127.0.0.1", "--port", String(port), "--save", "", "--appendonly", "no"], { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  const exchange = (commands: string[][]) =>
    new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let buffer = Buffer.alloc(0);
      socket.once("error", reject);
      socket.once("connect", () => socket.write(commands.map((command) => `*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")).join("")));
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const replies = wholeReplies(buffer, commands.length);
        if (replies !== null) {
          socket.end();
          resolve(replies);
        }
      });
    });
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Redis did not report readiness")), 5000);
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", () => {
        clearTimeout(timer);
        reject(Error("Redis exited before readiness"));
      });
      child.stdout.on("data", (chunk) => {
        if (/ready to accept connections/i.test(String(chunk))) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    for (const kind of KINDS) {
      for (const command of kind.refused) {
        await exchange([["DEL", "k"]]);
        await exchange([kind.make]);
        const before = await exchange([kind.read]);
        assert.equal(await exchange([command]), `-${WRONGTYPE}\r\n`, `${command.join(" ")} on ${kind.make[0]}`);
        assert.equal(await exchange([kind.read]), before, `the key made by ${kind.make[0]} is kept`);
      }
    }
    // A plain set as a source: the same totals and scores; a hash refused.
    await exchange([["DEL", "z", "s", "h", "u", "i", "x"]]);
    for (const command of SET_AS_SOURCE) await exchange([command]);
    assert.equal(await exchange([["ZUNIONSTORE", "u", "2", "z", "s"]]), ":3\r\n");
    assert.equal(await exchange([["ZRANGE", "u", "0", "-1", "WITHSCORES"]]), "*6\r\n$1\r\nc\r\n$1\r\n1\r\n$1\r\na\r\n$1\r\n3\r\n$1\r\nb\r\n$1\r\n3\r\n");
    assert.equal(await exchange([["ZINTERSTORE", "i", "2", "z", "s"]]), ":1\r\n");
    assert.equal(await exchange([["ZUNIONSTORE", "x", "2", "z", "h"]]), `-${WRONGTYPE}\r\n`);
    // A HyperLogLog is refused as a source.
    await exchange([["DEL", "hll"]]);
    await exchange([["PFADD", "hll", "a", "b"]]);
    assert.equal(await exchange([["ZUNIONSTORE", "x", "2", "z", "hll"]]), `-${WRONGTYPE}\r\n`);
    // A key whose time is up does not count against its kind.
    await exchange([["DEL", "hll", "gone"]]);
    await exchange([["PFADD", "hll", "a"]]);
    await exchange([["SET", "gone", "1", "PX", "50"]]);
    await exchange([["DEL", "gone-hll"]]);
    await exchange([["PFADD", "gone-hll", "x", "y"]]);
    await exchange([["PEXPIRE", "gone-hll", "50"]]);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await exchange([["PFCOUNT", "hll", "gone"]]), ":1\r\n");
    assert.equal(await exchange([["PFCOUNT", "hll", "gone-hll"]]), ":1\r\n");
    // A HyperLogLog is a string: TYPE, GET, INCR; PFADD and PFCOUNT on another string; an empty PFADD.
    await exchange([["DEL", "h", "s", "e", "missing"]]);
    assert.equal(await exchange([["PFADD", "h", "a", "b"]]), ":1\r\n");
    assert.equal(await exchange([["TYPE", "h"]]), "+string\r\n");
    assert.match(await exchange([["GET", "h"]]), /^\$\d+\r\nHYLL/);
    assert.equal(await exchange([["INCR", "h"]]), "-ERR value is not an integer or out of range\r\n");
    await exchange([["SET", "s", "hello"]]);
    assert.equal(await exchange([["PFADD", "s", "a"]]), "-WRONGTYPE Key is not a valid HyperLogLog string value.\r\n");
    assert.equal(await exchange([["PFCOUNT", "s"]]), "-WRONGTYPE Key is not a valid HyperLogLog string value.\r\n");
    assert.equal(await exchange([["PFADD", "e"]]), ":1\r\n");
    assert.equal(await exchange([["EXISTS", "e"]]), ":1\r\n");
    assert.equal(await exchange([["PFADD", "e"]]), ":0\r\n");
    assert.equal(await exchange([["PFCOUNT", "missing"]]), ":0\r\n");
    assert.equal(await exchange([["EXISTS", "missing"]]), ":0\r\n");
    const emptyRead = await exchange([["GET", "e"]]);
    assert.equal(await exchange([["PFADD", "e", ""]]), ":1\r\n");
    assert.equal(await exchange([["PFCOUNT", "e"]]), ":1\r\n");
    assert.notEqual(await exchange([["GET", "e"]]), emptyRead);
    // A restored copy of a HyperLogLog is still one: refused as a ZUNIONSTORE source and by SMEMBERS.
    await exchange([["DEL", "copy", "x"]]);
    // DUMP's bytes are binary, so the copy is made inside Redis, by a script, rather than read back as text here.
    assert.equal(await exchange([["EVAL", "return redis.call('RESTORE', KEYS[2], 0, redis.call('DUMP', KEYS[1]))", "2", "h", "copy"]]), "+OK\r\n");
    assert.equal(await exchange([["TYPE", "copy"]]), "+string\r\n");
    assert.equal(await exchange([["ZUNIONSTORE", "x", "2", "z", "copy"]]), `-${WRONGTYPE}\r\n`);
    assert.equal(await exchange([["SMEMBERS", "copy"]]), `-${WRONGTYPE}\r\n`);
    await exchange([["DEL", "stages", "deal"]]);
    await exchange([["HSET", "stages", "a", "1"]]);
    await exchange([["SET", "deal", "important"]]);
    await exchange([["DEL", "after"]]);
    assert.equal(await exchange(PIPELINE), `-${WRONGTYPE}\r\n-${WRONGTYPE}\r\n$9\r\nimportant\r\n+OK\r\n`);
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
