/**
 * The stand-in's INCR, DECR, INCRBY and DECRBY count as Redis counts (issue #5895, found by Gemini 4 Neon in the
 * review of #5890): exactly, in signed 64 bits, refusing a value or an amount that is not a plain whole number in
 * that range, and a total that would leave it, with the key as it was. Before, they counted in JavaScript numbers
 * (`Number(held) || 0`): a value Redis refuses became 1, and a total above 2^53 lost its last digits, so a test on
 * the stand-in could pass where Redis fails or counts differently.
 *
 * Every case is a starting value (null: no key), a command and Redis's reply: the new total, or the error. With
 * REDIS_ARITY_SERVER naming a Redis 7 server binary, as tests/redis-memory-arity.test.ts does, the same cases run on a
 * private one, and its replies must be the ones written here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { MemoryRedis } from "@/lib/redis-memory";

const NOT_INTEGER = "ERR value is not an integer or out of range";
const OVERFLOW = "ERR increment or decrement would overflow";
const MAX = "9223372036854775807";
const MIN = "-9223372036854775808";

/** A starting value: null for no key, a string for SET, or HASH for a key of another kind. */
const HASH = { hash: true } as const;
type Start = string | null | typeof HASH;
const isHash = (start: Start): start is typeof HASH => typeof start === "object" && start !== null;
type Case = [start: Start, command: string[], reply: string | { error: string }];
const arity = (name: string) => `ERR wrong number of arguments for '${name}' command`;
const cases: Case[] = [
  [null, ["INCR", "k"], "1"],
  [null, ["DECR", "k"], "-1"],
  [null, ["INCRBY", "k", "5"], "5"],
  [null, ["DECRBY", "k", "5"], "-5"],
  ["41", ["INCR", "k"], "42"],
  ["-1", ["INCR", "k"], "0"],
  ["0", ["INCRBY", "k", "-7"], "-7"],
  // Exact above 2^53, where a JavaScript number loses the last digit.
  ["9007199254740993", ["INCR", "k"], "9007199254740994"],
  ["9223372036854775806", ["INCR", "k"], MAX],
  [MIN, ["INCR", "k"], "-9223372036854775807"],
  ["1", ["INCRBY", "k", MIN], "-9223372036854775807"],
  // Values Redis does not read as a whole number.
  ...["-0", "+1", " 1", "1 ", "01", "1.0", "abc", "", "9223372036854775808"].flatMap((start): Case[] => [
    [start, ["INCR", "k"], { error: NOT_INTEGER }],
    [start, ["DECR", "k"], { error: NOT_INTEGER }],
  ]),
  // Amounts it does not read as one.
  ...["x", "1.5", "+2", "-0", "9223372036854775808"].map((by): Case => ["1", ["INCRBY", "k", by], { error: NOT_INTEGER }]),
  // Totals that would leave 64 bits.
  [MAX, ["INCR", "k"], { error: OVERFLOW }],
  [MIN, ["DECR", "k"], { error: OVERFLOW }],
  [MAX, ["INCRBY", "k", "1"], { error: OVERFLOW }],
  [MIN, ["DECRBY", "k", "1"], { error: OVERFLOW }],
  ["0", ["DECRBY", "k", MIN], { error: "ERR decrement would overflow" }],
  // In Redis's order: the amount, then the key's kind, then the value it holds (review of #5900, A3).
  [HASH, ["INCR", "k"], { error: "WRONGTYPE Operation against a key holding the wrong kind of value" }],
  [HASH, ["INCRBY", "k", "x"], { error: NOT_INTEGER }],
  [HASH, ["DECRBY", "k", MIN], { error: "ERR decrement would overflow" }],
  ["abc", ["DECRBY", "k", MIN], { error: "ERR decrement would overflow" }],
  ["abc", ["INCRBY", "k", "2"], { error: NOT_INTEGER }],
  // Exactly a key, or a key and an amount; nothing is counted otherwise (review of #5900).
  ["1", ["INCR", "k", "extra"], { error: arity("incr") }],
  ["1", ["DECR", "k", "extra"], { error: arity("decr") }],
  ["1", ["INCRBY", "k"], { error: arity("incrby") }],
  ["1", ["INCRBY", "k", "1", "2"], { error: arity("incrby") }],
  ["1", ["DECRBY", "k", "1", "2"], { error: arity("decrby") }],
];

const put = (store: MemoryRedis, start: Start) => {
  if (isHash(start)) store.run(["HSET", "k", "a", "1"]);
  else if (start !== null) store.run(["SET", "k", start]);
};
const kept = (store: MemoryRedis, start: Start) => (isHash(start) ? store.run(["HGETALL", "k"]) : store.run(["GET", "k"]));

const label = ([start, command]: Case) => `${isHash(start) ? "a hash" : JSON.stringify(start)} then ${command.join(" ")}`;

for (const one of cases) {
  test(`stand-in: ${label(one)}`, () => {
    const [start, command, reply] = one;
    const store = new MemoryRedis();
    put(store, start);
    const before = kept(store, start);
    if (typeof reply === "string") {
      assert.equal(store.run(command), Number(reply));
      assert.equal(store.run(["GET", "k"]), reply, "the total is kept exactly");
    } else {
      assert.throws(() => store.run(command), { message: reply.error });
      assert.deepEqual(kept(store, start), before, "a refused count leaves the key as it was");
    }
  });
}

test("stand-in: a key of another kind is refused, and kept", () => {
  const store = new MemoryRedis();
  store.run(["HSET", "k", "a", "1"]);
  for (const command of [["INCR", "k"], ["DECR", "k"], ["INCRBY", "k", "2"], ["DECRBY", "k", "2"]]) {
    assert.throws(() => store.run(command), { message: /^WRONGTYPE / });
  }
  assert.deepEqual(store.run(["HGETALL", "k"]), ["a", "1"]);
});

/** A pipeline whose count is refused: Redis still runs the EXPIRE after it (review of #5900, A1). */
const REFUSED_THEN_EXPIRE = [["SET", "k", "bad"], ["INCRBY", "k", "1"], ["EXPIRE", "k", "100", "NX"]];

test("stand-in: a refused count in a pipeline does not stop the commands after it, and the pipeline then throws it", async () => {
  const store = new MemoryRedis();
  await assert.rejects(store.pipeline(REFUSED_THEN_EXPIRE), { message: NOT_INTEGER });
  assert.equal(store.run(["TTL", "k"]), 100);
  assert.equal(store.run(["GET", "k"]), "bad");
});

test("stand-in: a script's count that is refused is still billed as a call (review of #5900, A2)", () => {
  const store = new MemoryRedis();
  store.run(["SET", "fence", "1", "EX", 100]);
  store.run(["SET", "agreed", "bad"]);
  const keys = ["list", "marks", "agreed", "left", "fence", "company"];
  // field, was (no row: the sha1 of nothing is ""), value, print (none), markWas, liftAsked, agreed, leftBy, lifetime
  const argv = ["row", "", "{}", "", "", "0", "1", "0", "100"];
  const before = store.scriptCalls;
  assert.throws(() => store.run(["EVAL", "-- marktmorgen:contact-fenced-write-if:v4\n", "6", ...keys, ...argv]), { message: NOT_INTEGER });
  // PTTL, HGET, HSET and the INCR that failed.
  assert.equal(store.scriptCalls - before, 4);
});

test("stand-in: a count keeps the key's expiry, as Redis does", () => {
  const store = new MemoryRedis();
  store.run(["SET", "k", "5", "EX", 100]);
  store.run(["INCR", "k"]);
  assert.equal(store.run(["TTL", "k"]), 100);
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
  const send = (command: string[]) =>
    new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let reply = "";
      socket.once("error", reject);
      socket.once("connect", () => socket.write(`*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")));
      socket.on("data", (chunk) => {
        reply += String(chunk);
        if (reply.endsWith("\r\n")) {
          socket.end();
          resolve(reply);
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
    for (const one of cases) {
      const [start, command, reply] = one;
      await send(["DEL", "k"]);
      if (isHash(start)) await send(["HSET", "k", "a", "1"]);
      else if (start !== null) await send(["SET", "k", start]);
      assert.equal(await send(command), typeof reply === "string" ? `:${reply}\r\n` : `-${reply.error}\r\n`, label(one));
    }
    // The pipeline: every command runs, the count is refused, the EXPIRE still applies.
    await send(["DEL", "k"]);
    const piped = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let reply = "";
      socket.once("error", reject);
      socket.once("connect", () => socket.write(REFUSED_THEN_EXPIRE.map((command) => `*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")).join("")));
      socket.on("data", (chunk) => {
        reply += String(chunk);
        if (reply.split("\r\n").length > REFUSED_THEN_EXPIRE.length) {
          socket.end();
          resolve(reply);
        }
      });
    });
    assert.equal(piped, `+OK\r\n-${NOT_INTEGER}\r\n:1\r\n`);
    assert.equal(await send(["TTL", "k"]), ":100\r\n");
    // The same with a command of the wrong arity: refused alone, and the command after it still runs
    // (tests/redis-memory-arity.test.ts holds the stand-in to this).
    await send(["DEL", "before", "bad", "after"]);
    const arityPipe = [["SET", "before", "kept"], ["HSET", "bad"], ["SET", "after", "applied"]];
    const pipedArity = await new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let reply = "";
      socket.once("error", reject);
      socket.once("connect", () => socket.write(arityPipe.map((command) => `*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")).join("")));
      socket.on("data", (chunk) => {
        reply += String(chunk);
        if (reply.split("\r\n").length > arityPipe.length) {
          socket.end();
          resolve(reply);
        }
      });
    });
    assert.equal(pipedArity, `+OK\r\n-ERR wrong number of arguments for 'hset' command\r\n+OK\r\n`);
    assert.equal(await send(["GET", "after"]), "$7\r\napplied\r\n");
    assert.equal(await send(["EXISTS", "bad"]), ":0\r\n");
    await send(["DEL", "k"]);
    await send(["HSET", "k", "a", "1"]);
    assert.match(await send(["INCR", "k"]), /^-WRONGTYPE /);
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
