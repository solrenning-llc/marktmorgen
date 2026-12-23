/**
 * ZADD's options and ZINCRBY's amount are read before the key's kind, as Redis reads them (issue #5918, items 23 and
 * 24). On a string key, `ZADD k NX GT 1 m` answered WRONGTYPE where Redis refuses the options; `ZINCRBY k notfloat m`
 * answered WRONGTYPE where Redis refuses the amount, and on a missing key the stand-in counted an amount Redis does not
 * read as a float. Every case leaves the key as it was. With REDIS_ARITY_SERVER naming a Redis 7 server binary, every
 * case also runs on a private real Redis, whose replies must be the ones written here.
 *
 * ZADD's INCR (issue #5985): it was read as a score, and its number as a member. It now adds the one amount given to the
 * member's score and answers the new score, or nil when NX, XX, GT or LT kept it from being done, and refuses a second
 * pair, NX with XX and an amount that is not a float, all before the key's kind, as Redis does.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { MemoryRedis } from "@/lib/redis-memory";

const WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value";
const OPTIONS = "ERR GT, LT, and/or NX options at the same time are not compatible";
const FLOAT = "ERR value is not a valid float";

/** What key "k" holds before: a string, nothing, or a sorted set with "b" at 1. */
type Start = "string" | "none" | "zset";
type Case = [start: Start, command: string[], reply: string | null | { error: string }];
const INCR_PAIR = "ERR INCR option supports a single increment-element pair";
const NX_XX = "ERR XX and NX options at the same time are not compatible";
const CASES: Case[] = [
  // Item 23: ZADD's options, then the key.
  ["string", ["ZADD", "k", "NX", "GT", "1", "m"], { error: OPTIONS }],
  ["string", ["ZADD", "k", "GT", "LT", "1", "m"], { error: OPTIONS }],
  ["none", ["ZADD", "k", "NX", "LT", "1", "m"], { error: OPTIONS }],
  ["string", ["ZADD", "k", "1", "m"], { error: WRONGTYPE }],
  // Item 24: ZINCRBY's amount, then the key.
  ...["notfloat", "nan", " 1", "1 ", "", "1e400"].flatMap((amount): Case[] => [
    ["string", ["ZINCRBY", "k", amount, "m"], { error: FLOAT }],
    ["none", ["ZINCRBY", "k", amount, "m"], { error: FLOAT }],
  ]),
  ["string", ["ZINCRBY", "k", "1", "m"], { error: WRONGTYPE }],
  ["none", ["ZINCRBY", "k", "1.5", "m"], "1.5"],
  ["none", ["ZINCRBY", "k", "-2", "m"], "-2"],
  // Issue #5985: ZADD's INCR.
  ["zset", ["ZADD", "k", "INCR", "2", "b"], "3"],
  ["zset", ["ZADD", "k", "INCR", "2", "new"], "2"],
  ["none", ["ZADD", "k", "INCR", "1.5", "b"], "1.5"],
  ["zset", ["ZADD", "k", "INCR", "2", "b", "3", "c"], { error: INCR_PAIR }],
  ["zset", ["ZADD", "k", "NX", "INCR", "2", "b"], null],
  ["zset", ["ZADD", "k", "XX", "INCR", "2", "new"], null],
  ["zset", ["ZADD", "k", "XX", "INCR", "2", "b"], "3"],
  ["zset", ["ZADD", "k", "GT", "INCR", "-1", "b"], null],
  ["zset", ["ZADD", "k", "LT", "INCR", "-1", "b"], "0"],
  ["zset", ["ZADD", "k", "INCR", "notfloat", "b"], { error: FLOAT }],
  ["string", ["ZADD", "k", "INCR", "2", "b", "3", "c"], { error: INCR_PAIR }],
  ["string", ["ZADD", "k", "INCR", "notfloat", "b"], { error: FLOAT }],
  ["string", ["ZADD", "k", "INCR", "2", "b"], { error: WRONGTYPE }],
  ["zset", ["ZADD", "k", "NX", "XX", "1", "b"], { error: NX_XX }],
  ["string", ["ZADD", "k", "NX", "XX", "1", "b"], { error: NX_XX }],
];
const label = ([start, command]: Case) => `${command.map((word) => JSON.stringify(word)).join(" ")} on ${start === "none" ? "a missing key" : start === "zset" ? "a sorted set" : "a string key"}`;
const KIND: Record<Start, string> = { string: "string", none: "none", zset: "zset" };

for (const one of CASES) {
  const [start, command, reply] = one;
  test(`stand-in: ${label(one)}`, () => {
    const store = new MemoryRedis();
    if (start === "string") store.run(["SET", "k", "v"]);
    if (start === "zset") store.run(["ZADD", "k", "1", "b"]);
    if (reply === null || typeof reply === "string") assert.equal(store.run(command), reply);
    else {
      assert.throws(() => store.run(command), { message: reply.error });
      // Nothing written: the string kept, the set as it was, or no key made.
      assert.equal(store.run(["TYPE", "k"]), KIND[start]);
      if (start === "string") assert.equal(store.run(["GET", "k"]), "v");
      if (start === "zset") assert.deepEqual(store.run(["ZRANGE", "k", "0", "-1", "WITHSCORES"]), ["b", "1"]);
    }
  });
}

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
  // Every reply here is a status, an error, an integer or one bulk string.
  const send = (command: string[]) =>
    new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let buffer = "";
      socket.once("error", reject);
      socket.once("connect", () => socket.write(`*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")));
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        const lines = buffer.split("\r\n");
        const want = lines[0].startsWith("$") && lines[0] !== "$-1" ? 2 : 1;
        if (lines.length > want) {
          socket.end();
          resolve(lines.slice(0, want).join("\r\n"));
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
      child.stdout.on("data", (chunk) => {
        if (/ready to accept connections/i.test(String(chunk))) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    for (const one of CASES) {
      const [start, command, reply] = one;
      await send(["FLUSHALL"]);
      if (start === "string") await send(["SET", "k", "v"]);
      if (start === "zset") await send(["ZADD", "k", "1", "b"]);
      assert.equal(await send(command), reply === null ? "$-1" : typeof reply === "string" ? `$${reply.length}\r\n${reply}` : `-${reply.error}`, label(one));
      if (reply !== null && typeof reply !== "string") assert.equal(await send(["TYPE", "k"]), `+${KIND[start]}`, `${label(one)}, then TYPE k`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
