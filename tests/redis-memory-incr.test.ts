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

type Case = [start: string | null, command: string[], reply: string | { error: string }];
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
];

const label = ([start, command]: Case) => `${JSON.stringify(start)} then ${command.join(" ")}`;

for (const one of cases) {
  test(`stand-in: ${label(one)}`, () => {
    const [start, command, reply] = one;
    const store = new MemoryRedis();
    if (start !== null) store.run(["SET", "k", start]);
    if (typeof reply === "string") {
      assert.equal(store.run(command), Number(reply));
      assert.equal(store.run(["GET", "k"]), reply, "the total is kept exactly");
    } else {
      assert.throws(() => store.run(command), { message: reply.error });
      assert.equal(store.run(["GET", "k"]), start, "a refused count leaves the key as it was");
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
      if (start !== null) await send(["SET", "k", start]);
      assert.equal(await send(command), typeof reply === "string" ? `:${reply}\r\n` : `-${reply.error}\r\n`, label(one));
    }
    await send(["DEL", "k"]);
    await send(["HSET", "k", "a", "1"]);
    assert.match(await send(["INCR", "k"]), /^-WRONGTYPE /);
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
