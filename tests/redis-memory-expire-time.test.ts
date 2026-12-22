/**
 * The stand-in reads the time of EXPIRE, PEXPIRE and EXPIREAT as Redis 7 does: a plain whole number in signed 64 bits,
 * and anything else ("060", "09999999999", "", " 60", "60.0", "+60", "1e3") is refused with the key left as it was
 * (issue #5930). Before, it read the time with Number(), took them all, and deleted the key on "".
 *
 * As in Redis, the options are checked before the time (review of #5933, A1), and an option given twice is taken
 * (conference 1, N2). A script whose Lua converts its time with tonumber() hands its command the number Lua read,
 * written as Redis writes it (A2): COUNT_ORDER and KEEP_AFFILIATE_SETTLED. tonumber() reads as Lua 5.1 does, so "",
 * "   ", "0b111100" and "0o74" are nil and the script fails where Redis's does, after the same writes, while "0x1p+6" is
 * 64 (conference 1, N7, N1 and N8).
 *
 * The end a command gives a key is read with PEXPIRETIME, never with a TTL that a slow machine can shorten (A3): the
 * stand-in runs on a still clock, so the end is exact; on the real Redis, it must fall between the server's own TIME
 * read just before the command and just after it, with no tolerance added.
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
const NIL_KEEP = "-ERR user_script:10: attempt to perform arithmetic on local 'keep' (a nil value)";
const SCRIPT_ARITY = "-ERR Wrong number of args calling Redis command from script";
const RANGE_NOT_FLOAT = "-ERR min or max is not a float";

/** When a key ends after the command: none, gone, `in` ms from the command's instant, or `at` ms since the epoch. */
type End = "none" | "gone" | { in: number } | { at: number };

/**
 * Whether "k" is set before; the command; the start of Redis's reply as written on the wire (a script's error goes on
 * with the script's name); the key whose end is then read, and that end; and a read whose reply, on the wire, must
 * follow, to show what the command wrote before it stopped.
 */
type Case = { name: string; set: boolean; command: string[]; reply: string; endKey: string; end: End; read?: [command: string[], reply: string] };
const CASES: Case[] = [];
for (const name of ["EXPIRE", "PEXPIRE", "EXPIREAT"]) {
  for (const time of ["060", "09999999999", "", " 60", "60.0", "+60", "1e3", "9223372036854775808"]) {
    CASES.push({ name: `${name} k ${JSON.stringify(time)}`, set: true, command: [name, "k", time], reply: REFUSED, endKey: "k", end: "none" });
  }
}
CASES.push({ name: "EXPIRE k 60", set: true, command: ["EXPIRE", "k", "60"], reply: ":1", endKey: "k", end: { in: 60_000 } });
CASES.push({ name: "PEXPIRE k 1500", set: true, command: ["PEXPIRE", "k", "1500"], reply: ":1", endKey: "k", end: { in: 1_500 } });
CASES.push({ name: "EXPIRE k -1", set: true, command: ["EXPIRE", "k", "-1"], reply: ":1", endKey: "k", end: "gone" });
CASES.push({ name: "PEXPIRE k 0", set: true, command: ["PEXPIRE", "k", "0"], reply: ":1", endKey: "k", end: "gone" });
CASES.push({ name: "EXPIREAT k 1", set: true, command: ["EXPIREAT", "k", "1"], reply: ":1", endKey: "k", end: "gone" });
CASES.push({ name: "EXPIREAT k 9999999999", set: true, command: ["EXPIREAT", "k", "9999999999"], reply: ":1", endKey: "k", end: { at: 9_999_999_999_000 } });
// A1: an option Redis refuses is refused before the time is read, on a key there and on one that is not.
for (const set of [true, false]) {
  const where = set ? "" : ", no key";
  const end = set ? "none" : "gone";
  CASES.push({ name: `EXPIRE k bad SOON${where}`, set, command: ["EXPIRE", "k", "bad", "SOON"], reply: UNSUPPORTED, endKey: "k", end });
  CASES.push({ name: `PEXPIRE k 060 SOON${where}`, set, command: ["PEXPIRE", "k", "060", "SOON"], reply: UNSUPPORTED, endKey: "k", end });
  CASES.push({ name: `EXPIREAT k bad NX GT${where}`, set, command: ["EXPIREAT", "k", "bad", "NX", "GT"], reply: NX_AND, endKey: "k", end });
  CASES.push({ name: `EXPIRE k 060 NX GT${where}`, set, command: ["EXPIRE", "k", "060", "NX", "GT"], reply: NX_AND, endKey: "k", end });
  CASES.push({ name: `EXPIRE k bad GT LT${where}`, set, command: ["EXPIRE", "k", "bad", "GT", "LT"], reply: GT_AND_LT, endKey: "k", end });
  CASES.push({ name: `EXPIRE k bad NX${where}`, set, command: ["EXPIRE", "k", "bad", "NX"], reply: REFUSED, endKey: "k", end });
}
// N2: an option given twice is taken, as given once.
CASES.push({ name: "EXPIRE k 60 NX NX", set: true, command: ["EXPIRE", "k", "60", "NX", "NX"], reply: ":1", endKey: "k", end: { in: 60_000 } });
CASES.push({ name: "EXPIRE k 60 XX XX", set: true, command: ["EXPIRE", "k", "60", "XX", "XX"], reply: ":0", endKey: "k", end: "none" });
CASES.push({ name: "EXPIRE k 60 GT GT", set: true, command: ["EXPIRE", "k", "60", "GT", "GT"], reply: ":0", endKey: "k", end: "none" });
CASES.push({ name: "EXPIRE k 60 LT LT", set: true, command: ["EXPIRE", "k", "60", "LT", "LT"], reply: ":1", endKey: "k", end: { in: 60_000 } });

// A2 and its conference: KEEP_AFFILIATE_SETTLED, its keep (KEYS[1] "settled", at 1000, one session "s1").
const MARKED = "*2\r\n$2\r\ns1\r\n$4\r\n1000\r\n";
const EMPTY = "*0\r\n";
const zrange: string[] = ["ZRANGE", "settled", "0", "-1", "WITHSCORES"];
const settled = (keep: string, reply: string, end: End, marks: string) =>
  CASES.push({ name: `KEEP_AFFILIATE_SETTLED, keep of ${JSON.stringify(keep)}`, set: false, command: ["EVAL", SETTLED, "1", "settled", "1000", keep, "s1"], reply, endKey: "settled", end, read: [zrange, marks] });
for (const keep of ["060", "+60", " 60 ", "\t60", "60\u0000x", "0x3c"]) settled(keep, ":1", { in: 60_000 }, MARKED);
settled("0x1p+6", ":1", { in: 64_000 }, MARKED);
settled("1e2", ":1", { in: 100_000 }, MARKED);
for (const keep of ["", "   ", "0b111100", "0o74", "1_0", "--5", "0x", "0xg"]) settled(keep, NIL_KEEP, "none", MARKED);
// Redis writes a number as "%.17g": 1e17 is "1e+17", -0 is "-0", inf is "inf", and EXPIRE refuses each.
for (const keep of ["60.5", "-0", "inf", "1e17"]) settled(keep, REFUSED, "none", MARKED);
settled("-inf", REFUSED, "gone", EMPTY);
for (const keep of ["nan", "-nan"]) settled(keep, RANGE_NOT_FLOAT, "none", MARKED);
// Its at: a time tonumber() reads as nil leaves no score in the ZADD, which Redis then refuses. (Two sessions, or a NaN,
// give ZADD a score that is not a float; the stand-in's ZADD takes one, which is not this script's, issue #5934.)
const settledAt = (at: string, ids: string[], reply: string, end: End, marks: string) =>
  CASES.push({ name: `KEEP_AFFILIATE_SETTLED, at of ${JSON.stringify(at)} and ${ids.length} session(s)`, set: false, command: ["EVAL", SETTLED, "1", "settled", at, "60", ...ids], reply, endKey: "settled", end, read: [zrange, marks] });
settledAt("", ["s1"], SCRIPT_ARITY, "gone", EMPTY);
settledAt("0x10", ["s1"], ":1", { in: 60_000 }, "*2\r\n$2\r\ns1\r\n$2\r\n16\r\n");

// COUNT_ORDER (KEYS "mark" and "count"; ARGV the mark's seconds, the count's keep, and 0 or 1).
const counted = (name: string, argv: string[], reply: string, endKey: string, end: End, count: string) =>
  CASES.push({ name: `COUNT_ORDER, ${name}`, set: false, command: ["EVAL", COUNT_ORDER, "2", "mark", "count", ...argv], reply, endKey, end, read: [["GET", "count"], count] });
const ONE = "$1\r\n1\r\n";
const NONE = "$-1\r\n";
counted("keep of 060", ["60", "060", "1"], ":1", "count", { in: 60_000 }, ONE);
counted("all three in hexadecimal", ["0x3c", "0x3c", "0x1"], ":1", "count", { in: 60_000 }, ONE);
counted("white space around each", [" 60", "60 ", "1 "], ":1", "count", { in: 60_000 }, ONE);
counted("n of 1.0", ["60", "60", "1.0"], ":1", "count", { in: 60_000 }, ONE);
counted("mark of 0x1p+6", ["0x1p+6", "60", "1"], ":1", "mark", { in: 64_000 }, ONE);
counted("mark of 1e2, n of 0", ["1e2", "60", "0"], ":0", "mark", { in: 100_000 }, NONE);
counted("keep of 60.5", ["60", "60.5", "1"], REFUSED, "count", "none", ONE);
counted("keep of nan", ["60", "nan", "1"], REFUSED, "count", "none", ONE);
counted("keep of inf", ["60", "inf", "1"], REFUSED, "count", "none", ONE);
for (const [name, argv] of [["mark of 0b111100", ["0b111100", "60", "1"]], ["keep of 0b111100", ["60", "0b111100", "1"]], ["n of 0b1", ["60", "60", "0b1"]], ["mark of nothing", ["", "60", "1"]], ["n of nothing", ["60", "60", ""]], ["keep of 0o74", ["60", "0o74", "1"]]] as const) {
  counted(name, [...argv], ":-1", "mark", "gone", NONE);
}

/** What the stand-in answers, written as Redis writes it on the wire. */
function wire(reply: unknown): string {
  if (reply === null || reply === undefined) return "$-1\r\n";
  if (typeof reply === "number") return `:${reply}\r\n`;
  if (Array.isArray(reply)) return `*${reply.length}\r\n${reply.map(wire).join("")}`;
  return `$${Buffer.byteLength(String(reply))}\r\n${String(reply)}\r\n`;
}
function standIn(store: MemoryRedis, command: string[]): string {
  try {
    return wire(store.run(command));
  } catch (error) {
    return `-${(error as Error).message}\r\n`;
  }
}

/** A reply that starts as written: the line itself for a command, or the error with the script's name after it. */
const matches = (got: string, reply: string) => got === `${reply}\r\n` || (reply.startsWith("-") && got.startsWith(`${reply} script:`));

/** The PEXPIRETIME a key must have: -1 for none, -2 for gone, or an end in ms since the epoch, from the instant(s) given. */
const endOf = (end: End, from: number, to: number): [number, number] =>
  end === "none" ? [-1, -1] : end === "gone" ? [-2, -2] : "at" in end ? [end.at, end.at] : [from + end.in, to + end.in];

test("the scripts are read from their files", () => {
  assert.match(COUNT_ORDER, /^-- marktmorgen:orders-count:v1\n/);
  assert.match(SETTLED, /^-- marktmorgen:sweep-affiliate-settled:v1\n/);
});

for (const one of CASES) {
  test(`stand-in: ${one.name} answers as Redis 7, and ${one.endKey} ends as there`, () => {
    const store = new MemoryRedis();
    const at = Date.now();
    store.now = () => at;
    if (one.set) store.run(["SET", "k", "v"]);
    assert.equal(standIn(store, one.command), `${one.reply}\r\n`);
    assert.equal(store.run(["PEXPIRETIME", one.endKey]), endOf(one.end, at, at)[0]);
    if (one.read) assert.equal(standIn(store, one.read[0]), one.read[1]);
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
  /** The server's own clock, in ms, from TIME. */
  const serverMs = async () => {
    const [seconds, micros] = (await send(["TIME"])).split("\r\n").filter((line) => /^\d+$/.test(line));
    return Number(seconds) * 1000 + Math.floor(Number(micros) / 1000);
  };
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
      const before = await serverMs();
      const got = await send(one.command);
      const after = await serverMs();
      assert.ok(matches(got, one.reply), `${one.name}: ${got}`);
      const end = Number((await send(["PEXPIRETIME", one.endKey])).slice(1, -2));
      const [low, high] = endOf(one.end, before, after);
      assert.ok(end >= low && end <= high, `${one.name}, then PEXPIRETIME ${one.endKey}: ${end}, not in [${low}, ${high}]`);
      if (one.read) assert.equal(await send(one.read[0]), one.read[1], `${one.name}, then ${one.read[0].join(" ")}`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
