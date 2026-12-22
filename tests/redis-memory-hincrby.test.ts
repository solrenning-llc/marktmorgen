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
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
