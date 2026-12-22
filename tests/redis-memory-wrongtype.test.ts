/**
 * The stand-in's hash, list, set and sorted-set commands refuse a key of another kind with WRONGTYPE, as Redis does,
 * and leave that key as it was (review of #5907, A1, GPT-6.1 Terra). Before, they put a new collection in its place:
 * harmless while a pipeline stopped at its first error, but once a pipeline runs every command, as Redis does
 * (#5907), a later HGETALL on a string key deleted the string, where Redis keeps it.
 *
 * With REDIS_ARITY_SERVER naming a Redis 7 server binary, as tests/redis-memory-arity.test.ts does, every case also
 * runs on a private real Redis, whose replies must match.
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
  { make: ["HSET", "k", "f", "v"], read: ["HGETALL", "k"], refused: [["GET", "k"], ["LPUSH", "k", "a"], ["LRANGE", "k", "0", "-1"], ["SADD", "k", "a"], ["SMEMBERS", "k"], ["ZADD", "k", "1", "a"], ["ZRANGE", "k", "0", "-1"]] },
  { make: ["RPUSH", "k", "a"], read: ["LRANGE", "k", "0", "-1"], refused: [["GET", "k"], ["HGETALL", "k"], ["HSET", "k", "f", "v"], ["SADD", "k", "a"], ["SMEMBERS", "k"], ["ZADD", "k", "1", "a"], ["ZRANGE", "k", "0", "-1"]] },
  { make: ["SADD", "k", "a"], read: ["SMEMBERS", "k"], refused: [["GET", "k"], ["HGETALL", "k"], ["HSET", "k", "f", "v"], ["LPUSH", "k", "a"], ["LRANGE", "k", "0", "-1"], ["ZADD", "k", "1", "a"], ["ZRANGE", "k", "0", "-1"]] },
  { make: ["ZADD", "k", "1", "a"], read: ["ZRANGE", "k", "0", "-1"], refused: [["GET", "k"], ["HGETALL", "k"], ["HSET", "k", "f", "v"], ["LPUSH", "k", "a"], ["LRANGE", "k", "0", "-1"], ["SADD", "k", "a"], ["SMEMBERS", "k"]] },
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
const PIPELINE = [["GET", "stages"], ["HGETALL", "deal"], ["GET", "deal"]];

test("stand-in: a pipeline whose reads fail on keys of another kind leaves both keys, and throws the first error", async () => {
  const store = new MemoryRedis();
  store.run(["HSET", "stages", "a", "1"]);
  store.run(["SET", "deal", "important"]);
  await assert.rejects(store.pipeline(PIPELINE), { message: /^WRONGTYPE/ });
  assert.equal(store.run(["GET", "deal"]), "important");
  assert.deepEqual(store.run(["HGETALL", "stages"]), ["a", "1"]);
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
  store.advance(2_000);
  assert.equal(store.run(["PFCOUNT", "hll", "gone"]), 1);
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
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(await exchange([["PFCOUNT", "hll", "gone"]]), ":1\r\n");
    await exchange([["DEL", "stages", "deal"]]);
    await exchange([["HSET", "stages", "a", "1"]]);
    await exchange([["SET", "deal", "important"]]);
    assert.equal(await exchange(PIPELINE), `-${WRONGTYPE}\r\n-${WRONGTYPE}\r\n$9\r\nimportant\r\n`);
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
