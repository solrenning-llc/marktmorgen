/**
 * The stand-in reads the time of EXPIRE, PEXPIRE and EXPIREAT as Redis 7 does: a plain whole number in signed 64 bits,
 * and anything else ("060", "09999999999", "", " 60", "60.0", "+60", "1e3") is refused with the key left as it was
 * (issue #5930). Before, it read the time with Number(), took them all, and deleted the key on "".
 *
 * As in Redis, the options are checked before the time (review of #5933, A1), and a script whose Lua converts its time
 * with tonumber() before EXPIRE hands on the number, so "060" there sets 60 seconds (A2: COUNT_ORDER and
 * KEEP_AFFILIATE_SETTLED). The stand-in runs on a clock that does not move, so a TTL is exact; on the real Redis, a TTL
 * read after the command may have lost a second or more, so it is held to a band (A3).
 *
 * With REDIS_ARITY_SERVER naming a Redis 7 server binary, every case also runs on a private real Redis, whose replies
 * must be the ones written here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { MemoryRedis } from "@/lib/redis-memory";

const script = (file: string, name: string) => readFileSync(file, "utf8").match(new RegExp(`const ${name} = \`([^\`]*)\``))?.[1] ?? "";
const COUNT_ORDER = script("lib/orders.ts", "COUNT_ORDER");
const SETTLED = script("lib/checkout-sweep.ts", "KEEP_AFFILIATE_SETTLED");

const REFUSED = "-ERR value is not an integer or out of range";
const UNSUPPORTED = "-ERR Unsupported option SOON";
const NX_AND = "-ERR NX and XX, GT or LT options at the same time are not compatible";
const GT_AND_LT = "-ERR GT and LT options at the same time are not compatible";

/**
 * Whether "k" is set before; the command; the start of Redis's reply as written on the wire (a script's error goes on
 * with the script's name); and then TTL of `ttlKey`: -1 for no end, -2 for gone, or the seconds left.
 */
type Case = { name: string; set: boolean; command: string[]; reply: string; ttlKey: string; ttl: number };
const CASES: Case[] = [];
for (const name of ["EXPIRE", "PEXPIRE", "EXPIREAT"]) {
  for (const time of ["060", "09999999999", "", " 60", "60.0", "+60", "1e3", "9223372036854775808"]) {
    CASES.push({ name: `${name} k ${JSON.stringify(time)}`, set: true, command: [name, "k", time], reply: REFUSED, ttlKey: "k", ttl: -1 });
  }
}
CASES.push({ name: "EXPIRE k 60", set: true, command: ["EXPIRE", "k", "60"], reply: ":1", ttlKey: "k", ttl: 60 });
CASES.push({ name: "EXPIRE k -1", set: true, command: ["EXPIRE", "k", "-1"], reply: ":1", ttlKey: "k", ttl: -2 });
CASES.push({ name: "PEXPIRE k 0", set: true, command: ["PEXPIRE", "k", "0"], reply: ":1", ttlKey: "k", ttl: -2 });
CASES.push({ name: "EXPIREAT k 1", set: true, command: ["EXPIREAT", "k", "1"], reply: ":1", ttlKey: "k", ttl: -2 });
CASES.push({ name: "EXPIREAT k 9999999999", set: true, command: ["EXPIREAT", "k", "9999999999"], reply: ":1", ttlKey: "k", ttl: Infinity });
// A1: an option Redis refuses is refused before the time is read, on a key there and on one that is not.
for (const set of [true, false]) {
  const where = set ? "" : ", no key";
  const ttl = set ? -1 : -2;
  CASES.push({ name: `EXPIRE k bad SOON${where}`, set, command: ["EXPIRE", "k", "bad", "SOON"], reply: UNSUPPORTED, ttlKey: "k", ttl });
  CASES.push({ name: `PEXPIRE k 060 SOON${where}`, set, command: ["PEXPIRE", "k", "060", "SOON"], reply: UNSUPPORTED, ttlKey: "k", ttl });
  CASES.push({ name: `EXPIREAT k bad NX GT${where}`, set, command: ["EXPIREAT", "k", "bad", "NX", "GT"], reply: NX_AND, ttlKey: "k", ttl });
  CASES.push({ name: `EXPIRE k 060 NX GT${where}`, set, command: ["EXPIRE", "k", "060", "NX", "GT"], reply: NX_AND, ttlKey: "k", ttl });
  CASES.push({ name: `EXPIRE k bad GT LT${where}`, set, command: ["EXPIRE", "k", "bad", "GT", "LT"], reply: GT_AND_LT, ttlKey: "k", ttl });
  CASES.push({ name: `EXPIRE k bad NX${where}`, set, command: ["EXPIRE", "k", "bad", "NX"], reply: REFUSED, ttlKey: "k", ttl });
}
// A2: the scripts convert their time with tonumber() before EXPIRE, so "060" is 60 seconds and "60.5" is refused.
CASES.push({ name: "COUNT_ORDER, keep of 060", set: false, command: ["EVAL", COUNT_ORDER, "2", "mark", "count", "60", "060", "1"], reply: ":1", ttlKey: "count", ttl: 60 });
CASES.push({ name: "COUNT_ORDER, keep of 60.5", set: false, command: ["EVAL", COUNT_ORDER, "2", "mark", "count", "60", "60.5", "1"], reply: REFUSED, ttlKey: "count", ttl: -1 });
CASES.push({ name: "KEEP_AFFILIATE_SETTLED, keep of 060", set: false, command: ["EVAL", SETTLED, "1", "settled", "1000", "060", "s1"], reply: ":1", ttlKey: "settled", ttl: 60 });
CASES.push({ name: "KEEP_AFFILIATE_SETTLED, keep of 60.5", set: false, command: ["EVAL", SETTLED, "1", "settled", "1000", "60.5", "s1"], reply: REFUSED, ttlKey: "settled", ttl: -1 });

/** What the stand-in answers, written as Redis writes it: a whole number, or the error. */
function standIn(store: MemoryRedis, command: string[]): string {
  try {
    return `:${store.run(command)}\r\n`;
  } catch (error) {
    return `-${(error as Error).message}\r\n`;
  }
}

/** A reply that starts as written: the line itself for a command, or the error with the script's name after it. */
const matches = (got: string, reply: string) => got === `${reply}\r\n` || (reply.startsWith("-") && got.startsWith(`${reply} script:`));

test("the scripts are read from their files", () => {
  assert.match(COUNT_ORDER, /^-- marktmorgen:orders-count:v1\n/);
  assert.match(SETTLED, /^-- marktmorgen:sweep-affiliate-settled:v1\n/);
});

for (const one of CASES) {
  test(`stand-in: ${one.name} answers as Redis 7, and TTL ${one.ttlKey} after it`, () => {
    const store = new MemoryRedis();
    const at = Date.now();
    store.now = () => at;
    if (one.set) store.run(["SET", "k", "v"]);
    assert.equal(standIn(store, one.command), `${one.reply}\r\n`);
    const ttl = Number(store.run(["TTL", one.ttlKey]));
    if (one.ttl === Infinity) assert.ok(ttl > 60);
    else assert.equal(ttl, one.ttl);
  });
}

/** Where the reply that starts at `at` ends, or null while it is not all there. */
function replyEnd(buffer: Buffer, at: number): number | null {
  const line = buffer.indexOf("\r\n", at);
  if (line < 0) return null;
  if (buffer[at] === 0x2a) {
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
      let buffer = Buffer.alloc(0);
      socket.once("error", reject);
      socket.once("connect", () => socket.write(`*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")));
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const end = replyEnd(buffer, 0);
        if (end !== null) {
          socket.end();
          resolve(buffer.toString("utf8", 0, end));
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
    for (const one of CASES) {
      await send(["FLUSHALL"]);
      if (one.set) await send(["SET", "k", "v"]);
      const got = await send(one.command);
      assert.ok(matches(got, one.reply), `${one.name}: ${got}`);
      const ttl = Number((await send(["TTL", one.ttlKey])).slice(1));
      if (one.ttl === Infinity) assert.ok(ttl > 60, `${one.name}, then TTL ${ttl}`);
      else if (one.ttl > 0) assert.ok(ttl <= one.ttl && ttl >= one.ttl - 5, `${one.name}, then TTL ${ttl}`);
      else assert.equal(ttl, one.ttl, `${one.name}, then TTL`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
