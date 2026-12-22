/**
 * The stand-in's HINCRBY counts as Redis counts (issue #5903, found by Gemini 4 Neon in the review of #5900): exactly,
 * in signed 64 bits, refusing an amount or a field value that is not a plain whole number in that range, and a total
 * that would leave it, with the hash as it was. Before, it counted in JavaScript numbers
 * (`(Number(held) || 0) + Number(amount)`): a value Redis refuses became 0, an amount it refuses was added anyway, a
 * total above 2^53 lost its last digits and a total past 64 bits was kept, so a test on the stand-in could pass where
 * Redis fails or counts differently.
 *
 * Every case is a starting state (null: no key; a string: the field's value; STRING: a key of another kind), a command
 * and Redis's reply: the new total, or the error. With REDIS_ARITY_SERVER naming a Redis 7 server binary, as
 * tests/redis-memory-incr.test.ts does, the same cases run on a private one, and its replies must be the ones written
 * here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { MemoryRedis } from "@/lib/redis-memory";

const NOT_INTEGER = "ERR value is not an integer or out of range";
const NOT_HASH_INTEGER = "ERR hash value is not an integer";
const OVERFLOW = "ERR increment or decrement would overflow";
const WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value";
const MAX = "9223372036854775807";
const MIN = "-9223372036854775808";

/** A starting state: null for no key, a string for the field's value (HSET k f value), or STRING for a string key. */
const STRING = { string: true } as const;
type Start = string | null | typeof STRING;
const isString = (start: Start): start is typeof STRING => typeof start === "object" && start !== null;
type Case = [start: Start, command: string[], reply: string | { error: string }];
const cases: Case[] = [
  [null, ["HINCRBY", "k", "f", "5"], "5"],
  [null, ["HINCRBY", "k", "f", "-5"], "-5"],
  ["41", ["HINCRBY", "k", "f", "1"], "42"],
  ["0", ["HINCRBY", "k", "f", "-7"], "-7"],
  // Exact above 2^53, where a JavaScript number loses the last digit.
  ["9007199254740993", ["HINCRBY", "k", "f", "2"], "9007199254740995"],
  ["9223372036854775806", ["HINCRBY", "k", "f", "1"], MAX],
  [null, ["HINCRBY", "k", "f", MIN], MIN],
  ["1", ["HINCRBY", "k", "f", MIN], "-9223372036854775807"],
  // Field values Redis does not read as a whole number.
  ...["-0", "+5", " 5", "5 ", "05", "1.0", "abc", "", "9223372036854775808"].map((start): Case => [start, ["HINCRBY", "k", "f", "1"], { error: NOT_HASH_INTEGER }]),
  // Amounts it does not read as one.
  ...["x", "1.5", "+1", "-0", "01", "", "9223372036854775808"].map((by): Case => ["1", ["HINCRBY", "k", "f", by], { error: NOT_INTEGER }]),
  // Totals that would leave 64 bits.
  [MAX, ["HINCRBY", "k", "f", "1"], { error: OVERFLOW }],
  [MIN, ["HINCRBY", "k", "f", "-1"], { error: OVERFLOW }],
  // In Redis's order: the amount, then the key's kind, then the field's value.
  [STRING, ["HINCRBY", "k", "f", "1"], { error: WRONGTYPE }],
  [STRING, ["HINCRBY", "k", "f", "abc"], { error: NOT_INTEGER }],
  ["abc", ["HINCRBY", "k", "f", "x"], { error: NOT_INTEGER }],
  // Exactly a key, a field and an amount; nothing is counted otherwise.
  ["1", ["HINCRBY", "k", "f"], { error: "ERR wrong number of arguments for 'hincrby' command" }],
  ["1", ["HINCRBY", "k", "f", "1", "2"], { error: "ERR wrong number of arguments for 'hincrby' command" }],
];

const put = (store: MemoryRedis, start: Start) => {
  if (isString(start)) store.run(["SET", "k", "important"]);
  else if (start !== null) store.run(["HSET", "k", "f", start]);
};
const kept = (store: MemoryRedis, start: Start) => (isString(start) ? store.run(["GET", "k"]) : store.run(["HGETALL", "k"]));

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

const label = ([start, command]: Case) => `${isString(start) ? "a string key" : JSON.stringify(start)} then ${command.join(" ")}`;

for (const one of cases) {
  test(`stand-in: ${label(one)}`, () => {
    const [start, command, reply] = one;
    const store = new MemoryRedis();
    put(store, start);
    const before = kept(store, start);
    if (typeof reply === "string") {
      assert.equal(store.run(command), Number(reply));
      assert.equal(store.run(["HGET", "k", "f"]), reply, "the total is kept exactly");
    } else {
      assert.throws(() => store.run(command), { message: reply.error });
      assert.deepEqual(kept(store, start), before, "a refused count leaves the key as it was");
    }
  });
}

test("stand-in: a refused count on a missing key leaves no key", () => {
  const store = new MemoryRedis();
  assert.throws(() => store.run(["HINCRBY", "k", "f", "x"]), { message: NOT_INTEGER });
  assert.equal(store.run(["EXISTS", "k"]), 0);
});

test("stand-in: a refused count in a pipeline does not stop the command after it", async () => {
  const store = new MemoryRedis();
  await assert.rejects(store.pipeline([["HSET", "k", "f", "abc"], ["HINCRBY", "k", "f", "1"], ["HSET", "k", "g", "after"]]), { message: NOT_HASH_INTEGER });
  assert.deepEqual(store.run(["HGETALL", "k"]), ["f", "abc", "g", "after"]);
});

/**
 * The calls FLOW_QUEUED, FLY_SHARE_HOLD, PATH_LEAD_COUNT and STOCK_SELL bill besides the EVAL, held to the calls a real
 * Redis makes inside them (read from its command statistics below), in the cases listed in RUNS: on success, when the
 * script stops early, when a key is of another kind, and when the HINCRBY is refused. Upstash bills a call that fails,
 * and a call after the one that stops the script never runs. Before (review of #5919, A1), FLOW_QUEUED billed its
 * HINCRBY after it ran, so a refused one went unbilled; FLY_SHARE_HOLD billed its HINCRBY and its EXPIRE together before
 * them, so a refused HINCRBY billed an EXPIRE that never runs. Before (issue #5918, items 8 and 9), PATH_LEAD_COUNT
 * billed its two TYPEs together, so a record of another kind billed a TYPE that never ran; STOCK_SELL refused a record
 * of another kind before billing the HDEL that Redis runs and refuses. The scripts are the product's own, read from
 * their files.
 */
const script = (file: string, name: string) => {
  const found = readFileSync(file, "utf8").match(new RegExp(`const ${name} = \`([^\`]*)\``));
  assert.ok(found, `${name} in ${file}`);
  return found[1];
};
const FLOW_QUEUED = script("lib/flows.ts", "FLOW_QUEUED");
const FLY_SHARE_HOLD = script("lib/traffic.ts", "FLY_SHARE_HOLD");
const PATH_LEAD_COUNT = script("lib/path-lead.ts", "PATH_LEAD_COUNT");
// STOCK_SELL's checkouts limit is MAX_CHECKS in lib/stock.ts, read from the same file.
const STOCK_SELL = script("lib/stock.ts", "STOCK_SELL").replace("${MAX_CHECKS}", readFileSync("lib/stock.ts", "utf8").match(/const MAX_CHECKS = (\d+);/)![1]);
/** Each script run as it is called: its commands, the calls Redis makes inside it, and its reply or error. */
type Run = { name: string; setup: string[][]; eval: string[]; calls: number; reply: number | { error: string } };
const RUNS: Run[] = [
  // FLOW_QUEUED: GET, SET, ZADD and the HINCRBY of the count.
  { name: "flow-queued, counted", setup: [["SET", "claim", "pending"]], eval: ["EVAL", FLOW_QUEUED, "3", "queue", "stats", "claim", "100", "60", "pending", "member"], calls: 4, reply: 1 },
  { name: "flow-queued, a count Redis refuses", setup: [["SET", "claim", "pending"], ["HSET", "stats", "started", "01"]], eval: ["EVAL", FLOW_QUEUED, "3", "queue", "stats", "claim", "100", "60", "pending", "member"], calls: 4, reply: { error: NOT_HASH_INTEGER } },
  { name: "flow-queued, nothing to queue", setup: [], eval: ["EVAL", FLOW_QUEUED, "3", "queue", "stats", "claim", "100", "60", "pending", "member"], calls: 1, reply: 0 },
  // FLY_SHARE_HOLD (v2, issue #5921): HINCRBY, then HSETNX, then EXPIRE; a refused HINCRBY ends the script first; a token
  // already there takes the units back with one more HINCRBY.
  { name: "fly-share-hold, held", setup: [], eval: ["EVAL", FLY_SHARE_HOLD, "1", "share", "count", "token", "3", "3600"], calls: 3, reply: 3 },
  { name: "fly-share-hold, a count Redis refuses", setup: [["HSET", "share", "count", "01"]], eval: ["EVAL", FLY_SHARE_HOLD, "1", "share", "count", "token", "3", "3600"], calls: 1, reply: { error: NOT_HASH_INTEGER } },
  { name: "fly-share-hold, an overflow", setup: [["HSET", "share", "count", MAX]], eval: ["EVAL", FLY_SHARE_HOLD, "1", "share", "count", "token", "3", "3600"], calls: 1, reply: { error: OVERFLOW } },
  { name: "fly-share-hold, a token already there", setup: [["HSET", "share", "token", "3"]], eval: ["EVAL", FLY_SHARE_HOLD, "1", "share", "count", "token", "3", "3600"], calls: 3, reply: -1 },
  // PATH_LEAD_COUNT (v3, issue #5921): HEXISTS, HGET of the count, TYPE, ZADD, ZREMRANGEBYSCORE, EXPIRE, SET, then the
  // HINCRBY; each stop ends it, and a count the HINCRBY would refuse stops it at the HGET.
  ...((lead: string[]): Run[] => [
    { name: "path-lead-count, counted", setup: [], eval: lead, calls: 8, reply: 1 },
    { name: "path-lead-count, a count the HINCRBY would refuse", setup: [["HSET", "life", "leads", "01"]], eval: lead, calls: 2, reply: -1 },
    { name: "path-lead-count, a count at the largest 64-bit number", setup: [["HSET", "life", "leads", MAX]], eval: lead, calls: 2, reply: -1 },
    { name: "path-lead-count, an address deleted", setup: [["HSET", "erased", "print", "1"]], eval: lead, calls: 1, reply: -2 },
    { name: "path-lead-count, a record of another kind", setup: [["SET", "life", "x"]], eval: lead, calls: 2, reply: -1 },
    { name: "path-lead-count, notes of another kind", setup: [["SET", "notes", "x"]], eval: lead, calls: 3, reply: -1 },
    { name: "path-lead-count, already counted", setup: [["SET", "mark", "1"]], eval: lead, calls: 7, reply: 0 },
  ])(["EVAL", PATH_LEAD_COUNT, "4", "notes", "mark", "life", "erased", "100", "0", "60", "60", "leads", "print"]),
  // STOCK_SELL (v3, issue #5921): HGET of the sales, HDEL, then the HINCRBY of the sales when something was taken; a
  // count the HINCRBY would refuse stops it at the HGET.
  { name: "stock-sell, counted", setup: [["HSET", "stock", "cs_1", "1"]], eval: ["EVAL", STOCK_SELL, "1", "stock", "cs_1"], calls: 3, reply: 1 },
  { name: "stock-sell, a count the HINCRBY would refuse", setup: [["HSET", "stock", "cs_1", "1", "#sold", "01"]], eval: ["EVAL", STOCK_SELL, "1", "stock", "cs_1"], calls: 1, reply: -1 },
  { name: "stock-sell, a count at the largest 64-bit number", setup: [["HSET", "stock", "cs_1", "1", "#sold", MAX]], eval: ["EVAL", STOCK_SELL, "1", "stock", "cs_1"], calls: 1, reply: -1 },
  { name: "stock-sell, nothing to count", setup: [["HSET", "stock", "cs_2", "1"]], eval: ["EVAL", STOCK_SELL, "1", "stock", "cs_1"], calls: 2, reply: 0 },
  { name: "stock-sell, a record of another kind", setup: [["SET", "stock", "x"]], eval: ["EVAL", STOCK_SELL, "1", "stock", "cs_1"], calls: 1, reply: { error: WRONGTYPE } },
];

for (const one of RUNS) {
  test(`stand-in: ${one.name} bills ${one.calls} call(s) besides the EVAL`, () => {
    const store = new MemoryRedis();
    for (const command of one.setup) store.run(command);
    const before = store.scriptCalls;
    if (typeof one.reply === "number") assert.equal(store.run(one.eval), one.reply);
    else assert.throws(() => store.run(one.eval), { message: one.reply.error });
    assert.equal(store.scriptCalls - before, one.calls);
  });
}

test("stand-in: a refused HINCRBY in fly-share-hold writes nothing, neither the token nor the expiry (issue #5921)", () => {
  const store = new MemoryRedis();
  store.run(["HSET", "share", "count", "01"]);
  assert.throws(() => store.run(["EVAL", FLY_SHARE_HOLD, "1", "share", "count", "token", "3", "3600"]), { message: NOT_HASH_INTEGER });
  assert.equal(store.run(["TTL", "share"]), -1);
  assert.equal(store.run(["HGET", "share", "token"]), null);
});

test("Redis 7 answers every case as written here", { skip: !process.env.REDIS_ARITY_SERVER }, async () => {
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
  const send = (command: string[]) => exchange([command]);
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
    for (const one of cases) {
      const [start, command, reply] = one;
      await send(["DEL", "k"]);
      if (isString(start)) await send(["SET", "k", "important"]);
      else if (start !== null) await send(["HSET", "k", "f", start]);
      assert.equal(await send(command), typeof reply === "string" ? `:${reply}\r\n` : `-${reply.error}\r\n`, label(one));
      if (typeof reply === "string") assert.equal(await send(["HGET", "k", "f"]), `$${reply.length}\r\n${reply}\r\n`, label(one));
    }
    await send(["DEL", "k"]);
    assert.equal(await send(["HINCRBY", "k", "f", "x"]), `-${NOT_INTEGER}\r\n`);
    assert.equal(await send(["EXISTS", "k"]), ":0\r\n");
    assert.equal(await exchange([["HSET", "k", "f", "abc"], ["HINCRBY", "k", "f", "1"], ["HSET", "k", "g", "after"]]), `:1\r\n-${NOT_HASH_INTEGER}\r\n:1\r\n`);
    // The scripts: the calls Redis made inside each, read from its command statistics (every command but the EVAL),
    // and its reply or error, as the stand-in counts and answers them.
    for (const one of RUNS) {
      await send(["FLUSHALL"]);
      for (const command of one.setup) await send(command);
      await send(["CONFIG", "RESETSTAT"]);
      const reply = await send(one.eval);
      assert.ok(typeof one.reply === "number" ? reply === `:${one.reply}\r\n` : reply.startsWith("-") && reply.includes(one.reply.error), `${one.name}: ${reply}`);
      const stats = await send(["INFO", "commandstats"]);
      const calls = [...stats.matchAll(/cmdstat_(\w+):calls=(\d+)/g)].filter(([, name]) => !["eval", "config", "info"].includes(name)).reduce((sum, [, , n]) => sum + Number(n), 0);
      assert.equal(calls, one.calls, `${one.name}: calls inside the script`);
    }
    await send(["FLUSHALL"]);
    await send(["HSET", "share", "count", "01"]);
    await send(["EVAL", FLY_SHARE_HOLD, "1", "share", "count", "token", "3", "3600"]);
    assert.equal(await send(["TTL", "share"]), ":-1\r\n");
    assert.equal(await send(["HEXISTS", "share", "token"]), ":0\r\n");
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
