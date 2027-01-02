/**
 * The stand-in reads the time of EXPIRE, PEXPIRE, EXPIREAT and PEXPIREAT as Redis 7 does: a plain whole number in signed 64 bits,
 * and anything else ("060", "09999999999", "", " 60", "60.0", "+60", "1e3") is refused with the key left as it was
 * (issue #5930). Before, it read the time with Number(), took them all, and deleted the key on "".
 *
 * As in Redis, the options are checked before the time (review of #5933, A1), and an option given twice is taken (N2 of
 * Gemini). COUNT_ORDER and KEEP_AFFILIATE_SETTLED read their numbers with tonumber() and hand the command the number,
 * so "060" there is 60 (A2). The stand-in reads those numbers only as the plain decimal digits lib/ sends, and refuses
 * any other text loudly, before the script writes anything: it does not imitate Lua's other readings.
 *
 * No case compared with the real server depends on how soon a key is read, but the two of AT_THE_END, each one script,
 * for which the server's clock stands still: a time in the others is a day or more, and the end
 * is read with PEXPIRETIME, held between the server's own TIME just before the command and just after it (A3). The few
 * whose reading changes sooner (TTL_ROUNDED), three of them with a time under two seconds, run the command, PEXPIRETIME
 * and that reading in one script, for which the server's clock stands still. The stand-in runs on a still clock, so its
 * end is exact.
 *
 * With REDIS_ARITY_SERVER naming a Redis 7 server binary, every compared case also runs on a private real Redis, whose
 * replies must be the ones written here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { CONTACT_FENCED_WRITE_IF } from "@/lib/contacts";
import { MemoryRedis } from "@/lib/redis-memory";

const script = (file: string, name: string) => readFileSync(file, "utf8").match(new RegExp(`const ${name} = \`([^\`]*)\``))?.[1] ?? "";
const COUNT_ORDER = script("lib/orders.ts", "COUNT_ORDER");
const SETTLED = script("lib/checkout-sweep.ts", "KEEP_AFFILIATE_SETTLED");

const REFUSED = "-ERR value is not an integer or out of range";
const UNSUPPORTED = "-ERR Unsupported option SOON";
const NX_AND = "-ERR NX and XX, GT or LT options at the same time are not compatible";
const GT_AND_LT = "-ERR GT and LT options at the same time are not compatible";
const INVALID = (name: string) => `-ERR invalid expire time in '${name.toLowerCase()}' command`;
const MAX = "9223372036854775807";
const MIN = "-9223372036854775808";
const DAY = 86_400_000;

/**
 * When a key ends after the command: none, gone, `in` ms from the command's instant, or `at` ms since the epoch, in
 * signed 64 bits, compared exactly (review of #5993, item 3: a Number past 2^53 hid an end one millisecond off).
 */
type End = "none" | "gone" | { in: number } | { at: bigint };

/**
 * Whether "k" is set before; the command; Redis's reply as written on the wire; the key whose end is then read, and that
 * end; and a read whose reply must follow, to show what a script wrote.
 */
type Case = { name: string; set: boolean; before?: string[]; command: string[]; reply: string; endKey: string; end: End; read?: [command: string[], reply: string] };
const CASES: Case[] = [];
for (const name of ["EXPIRE", "PEXPIRE", "EXPIREAT", "PEXPIREAT"]) {
  for (const time of ["060", "09999999999", "", " 60", "60.0", "+60", "1e3", "9223372036854775808"]) {
    CASES.push({ name: `${name} k ${JSON.stringify(time)}`, set: true, command: [name, "k", time], reply: REFUSED, endKey: "k", end: "none" });
  }
}
CASES.push({ name: "EXPIRE k 86400", set: true, command: ["EXPIRE", "k", "86400"], reply: ":1", endKey: "k", end: { in: DAY } });
CASES.push({ name: "PEXPIRE k 86400000", set: true, command: ["PEXPIRE", "k", "86400000"], reply: ":1", endKey: "k", end: { in: DAY } });
CASES.push({ name: "EXPIREAT k 9999999999", set: true, command: ["EXPIREAT", "k", "9999999999"], reply: ":1", endKey: "k", end: { at: BigInt("9999999999000") } });
CASES.push({ name: "EXPIRE k -1", set: true, command: ["EXPIRE", "k", "-1"], reply: ":1", endKey: "k", end: "gone" });
CASES.push({ name: "PEXPIRE k 0", set: true, command: ["PEXPIRE", "k", "0"], reply: ":1", endKey: "k", end: "gone" });
CASES.push({ name: "EXPIREAT k 1", set: true, command: ["EXPIREAT", "k", "1"], reply: ":1", endKey: "k", end: "gone" });
// Issue #5918, item 25: PEXPIREAT, the end in ms since the epoch, which the stand-in did not run.
CASES.push({ name: "PEXPIREAT k 9999999999000", set: true, command: ["PEXPIREAT", "k", "9999999999000"], reply: ":1", endKey: "k", end: { at: BigInt("9999999999000") } });
CASES.push({ name: "PEXPIREAT k 1", set: true, command: ["PEXPIREAT", "k", "1"], reply: ":1", endKey: "k", end: "gone" });
CASES.push({ name: "PEXPIREAT k 9999999999000 XX", set: true, command: ["PEXPIREAT", "k", "9999999999000", "XX"], reply: ":0", endKey: "k", end: "none" });
CASES.push({ name: "PEXPIREAT k 9999999999000, no key", set: false, command: ["PEXPIREAT", "k", "9999999999000"], reply: ":0", endKey: "k", end: "gone" });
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
  CASES.push({ name: `EXPIRE k bad NX NX${where}`, set, command: ["EXPIRE", "k", "bad", "NX", "NX"], reply: REFUSED, endKey: "k", end });
}
// Issue #5934: an end past 64 bits of milliseconds is "invalid expire time", checked before the key is looked at, so on
// a key that is not there too. PEXPIREAT adds and multiplies nothing, so it takes the whole range.
for (const set of [true, false]) {
  const where = set ? "" : ", no key";
  const end = set ? "none" : "gone";
  for (const [name, time] of [["EXPIRE", MAX], ["EXPIRE", MIN], ["EXPIRE", "9223372036854775"], ["PEXPIRE", MAX], ["EXPIREAT", MAX], ["EXPIREAT", MIN]] as const) {
    CASES.push({ name: `${name} k ${time}${where}`, set, command: [name, "k", time], reply: INVALID(name), endKey: "k", end });
  }
  CASES.push({ name: `EXPIRE k ${MAX} NX GT${where}: the options first`, set, command: ["EXPIRE", "k", MAX, "NX", "GT"], reply: NX_AND, endKey: "k", end });
}
CASES.push({ name: `PEXPIRE k ${MIN}: a time past, the key gone`, set: true, command: ["PEXPIRE", "k", MIN], reply: ":1", endKey: "k", end: "gone" });
CASES.push({ name: `PEXPIREAT k ${MAX}: the whole range`, set: true, command: ["PEXPIREAT", "k", MAX], reply: ":1", endKey: "k", end: { at: BigInt(MAX) } });
CASES.push({ name: "EXPIREAT k 9223372036854775: the most seconds a thousand times holds", set: true, command: ["EXPIREAT", "k", "9223372036854775"], reply: ":1", endKey: "k", end: { at: BigInt("9223372036854775000") } });
// Issue #5934: only the first option Redis does not know is named.
for (const name of ["EXPIRE", "PEXPIRE", "EXPIREAT", "PEXPIREAT"]) {
  CASES.push({ name: `${name} k 60 NX SOON`, set: true, command: [name, "k", "60", "NX", "SOON"], reply: UNSUPPORTED, endKey: "k", end: "none" });
  CASES.push({ name: `${name} k 60 SOON NX LATER`, set: true, command: [name, "k", "60", "SOON", "NX", "LATER"], reply: UNSUPPORTED, endKey: "k", end: "none" });
}
// Issue #5934: SET's times, read before NX and XX as Redis reads them; 0 or less, or an end past 64 bits, is "invalid
// expire time", and a time that is not a plain whole number the integer error.
const SET_INVALID = INVALID("SET");
for (const [unit, time, reply] of [["EX", "0", SET_INVALID], ["EX", "-1", SET_INVALID], ["EX", MAX, SET_INVALID], ["EXAT", MAX, SET_INVALID], ["PX", "0", SET_INVALID], ["PX", MAX, SET_INVALID], ["PX", "060", REFUSED], ["EX", "60.0", REFUSED], ["PXAT", "-5", SET_INVALID]] as const) {
  CASES.push({ name: `SET k w ${unit} ${time}`, set: true, command: ["SET", "k", "w", unit, time], reply, endKey: "k", end: "none" });
}
CASES.push({ name: "SET k w NX EX 0: the time before NX", set: true, command: ["SET", "k", "w", "NX", "EX", "0"], reply: SET_INVALID, endKey: "k", end: "none" });
CASES.push({ name: "SET k w EX 86400", set: true, command: ["SET", "k", "w", "EX", "86400"], reply: "+OK", endKey: "k", end: { in: DAY } });
CASES.push({ name: "SET k w PX 86400000", set: true, command: ["SET", "k", "w", "PX", "86400000"], reply: "+OK", endKey: "k", end: { in: DAY } });
CASES.push({ name: "SET k w EXAT 9999999999", set: true, command: ["SET", "k", "w", "EXAT", "9999999999"], reply: "+OK", endKey: "k", end: { at: BigInt("9999999999000") } });
CASES.push({ name: "SET k w PXAT 9999999999000", set: true, command: ["SET", "k", "w", "PXAT", "9999999999000"], reply: "+OK", endKey: "k", end: { at: BigInt("9999999999000") } });
CASES.push({ name: `SET k w PXAT ${MAX}: the whole range`, set: true, command: ["SET", "k", "w", "PXAT", MAX], reply: "+OK", endKey: "k", end: { at: BigInt(MAX) } });
// Review of #5993, item 1: SET's options read one by one, in order, as Redis reads them. The same unit given again keeps
// its last time, and only that one is checked; anything else out of place is a syntax error, found before the time.
const SYNTAX = "-ERR syntax error";
CASES.push({ name: "SET k w EX 10 EX 86400: the last time", set: true, command: ["SET", "k", "w", "EX", "10", "EX", "86400"], reply: "+OK", endKey: "k", end: { in: DAY } });
CASES.push({ name: "SET k w EX 0 EX 86400: only the last time is checked", set: true, command: ["SET", "k", "w", "EX", "0", "EX", "86400"], reply: "+OK", endKey: "k", end: { in: DAY } });
CASES.push({ name: "SET k w EX 86400 EX 0", set: true, command: ["SET", "k", "w", "EX", "86400", "EX", "0"], reply: SET_INVALID, endKey: "k", end: "none" });
for (const options of [["EX", "10", "PX", "20"], ["KEEPTTL", "EX", "5"], ["EX", "5", "KEEPTTL"], ["NX", "XX"], ["XX", "NX"], ["EX"], ["EX", "10", "EX"], ["SOON"], ["SOON", "EX", "0"], ["EX", "0", "SOON"], ["SOON", "5"], ["NX", "XX", "EX", "0"]]) {
  CASES.push({ name: `SET k w ${options.join(" ")}`, set: true, command: ["SET", "k", "w", ...options], reply: SYNTAX, endKey: "k", end: "none" });
}
CASES.push({ name: "SET k w XX, no key", set: false, command: ["SET", "k", "w", "XX"], reply: "$-1", endKey: "k", end: "gone" });
CASES.push({ name: "SET k w NX NX", set: true, command: ["SET", "k", "w", "NX", "NX"], reply: "$-1", endKey: "k", end: "none", read: [["GET", "k"], "$1\r\nv\r\n"] });
// KEEPTTL leaves the key's end as it was (issue #5998: it was taken away).
CASES.push({ name: "SET k w XX KEEPTTL, after PEXPIREAT", set: true, before: ["PEXPIREAT", "k", "9999999999000"], command: ["SET", "k", "w", "XX", "KEEPTTL"], reply: "+OK", endKey: "k", end: { at: BigInt("9999999999000") }, read: [["GET", "k"], "$1\r\nw\r\n"] });
CASES.push({ name: "SET k w KEEPTTL KEEPTTL, after PEXPIREAT", set: true, before: ["PEXPIREAT", "k", "9999999999000"], command: ["SET", "k", "w", "KEEPTTL", "KEEPTTL"], reply: "+OK", endKey: "k", end: { at: BigInt("9999999999000") } });
CASES.push({ name: "SET k w, after PEXPIREAT: the end goes", set: true, before: ["PEXPIREAT", "k", "9999999999000"], command: ["SET", "k", "w"], reply: "+OK", endKey: "k", end: "none" });
// Review of #5993, item 2: an EXAT or PXAT already past answers OK, and the key is over. DEL counts nothing then, also
// when it names the key after another (issue #5998, item 2: it looked only at its first key's end). The end read is the
// other key's, since reading k's would take k away first.
CASES.push({ name: "SET k w PXAT 1: gone", set: true, command: ["SET", "k", "w", "PXAT", "1"], reply: "+OK", endKey: "other", end: "gone", read: [["DEL", "other", "k"], ":0\r\n"] });
CASES.push({ name: "SET k w EXAT 1: gone", set: true, command: ["SET", "k", "w", "EXAT", "1"], reply: "+OK", endKey: "other", end: "gone", read: [["DEL", "other", "k"], ":0\r\n"] });
CASES.push({ name: "SET k w NX PXAT 1, no key: gone", set: false, command: ["SET", "k", "w", "NX", "PXAT", "1"], reply: "+OK", endKey: "other", end: "gone", read: [["DEL", "other", "k"], ":0\r\n"] });
CASES.push({ name: "SET k w XX EXAT 1: gone", set: true, command: ["SET", "k", "w", "XX", "EXAT", "1"], reply: "+OK", endKey: "other", end: "gone", read: [["DEL", "other", "k"], ":0\r\n"] });
// Review of #5993, item 3: ends past 2^53 kept and compared in signed 64 bits; the command's reply is a number (N2), so
// the exact end is read with exactExpireTime.
const BELOW = (BigInt(MAX) - BigInt(1)).toString();
CASES.push({ name: `PEXPIREAT k ${BELOW} LT, after ${MAX}`, set: true, before: ["PEXPIREAT", "k", MAX], command: ["PEXPIREAT", "k", BELOW, "LT"], reply: ":1", endKey: "k", end: { at: BigInt(BELOW) } });
CASES.push({ name: `PEXPIREAT k ${MAX} GT, after ${BELOW}`, set: true, before: ["PEXPIREAT", "k", BELOW], command: ["PEXPIREAT", "k", MAX, "GT"], reply: ":1", endKey: "k", end: { at: BigInt(MAX) } });
CASES.push({ name: `PEXPIREAT k ${MAX} LT, after ${BELOW}`, set: true, before: ["PEXPIREAT", "k", BELOW], command: ["PEXPIREAT", "k", MAX, "LT"], reply: ":0", endKey: "k", end: { at: BigInt(BELOW) } });
CASES.push({ name: `SET k w XX PXAT ${BELOW}`, set: true, command: ["SET", "k", "w", "XX", "PXAT", BELOW], reply: "+OK", endKey: "k", end: { at: BigInt(BELOW) } });

// Review of #6006, item 1: TTL is the time left in whole seconds rounded to the nearest, half up ((ttl + 500) / 1000), as
// Redis 7.4 answers; it was rounded up. The real server answers all of one case at one time (AT_ONCE), so no pause between
// the command and TTL moves the answer or lets the key end (review of #6006, N3).
const TTL_ROUNDED: Case[] = [];
TTL_ROUNDED.push({ name: "PEXPIRE k 1200, then TTL 1", set: true, command: ["PEXPIRE", "k", "1200"], reply: ":1", endKey: "k", end: { in: 1200 }, read: [["TTL", "k"], ":1\r\n"] });
TTL_ROUNDED.push({ name: "PEXPIRE k 1800, then TTL 2", set: true, command: ["PEXPIRE", "k", "1800"], reply: ":1", endKey: "k", end: { in: 1800 }, read: [["TTL", "k"], ":2\r\n"] });
TTL_ROUNDED.push({ name: "PEXPIRE k 300, then TTL 0", set: true, command: ["PEXPIRE", "k", "300"], reply: ":1", endKey: "k", end: { in: 300 }, read: [["TTL", "k"], ":0\r\n"] });
TTL_ROUNDED.push({ name: "SET k w PX 86400400, then TTL 86400", set: true, command: ["SET", "k", "w", "PX", "86400400"], reply: "+OK", endKey: "k", end: { in: 86_400_400 }, read: [["TTL", "k"], ":86400\r\n"] });
CASES.push(...TTL_ROUNDED);

// N2 of Gemini: an option given twice is taken, as given once.
CASES.push({ name: "EXPIRE k 86400 NX NX", set: true, command: ["EXPIRE", "k", "86400", "NX", "NX"], reply: ":1", endKey: "k", end: { in: DAY } });
CASES.push({ name: "EXPIRE k 86400 XX XX", set: true, command: ["EXPIRE", "k", "86400", "XX", "XX"], reply: ":0", endKey: "k", end: "none" });
CASES.push({ name: "EXPIRE k 86400 GT GT", set: true, command: ["EXPIRE", "k", "86400", "GT", "GT"], reply: ":0", endKey: "k", end: "none" });
CASES.push({ name: "EXPIRE k 86400 LT LT", set: true, command: ["EXPIRE", "k", "86400", "LT", "LT"], reply: ":1", endKey: "k", end: { in: DAY } });

// A2: the scripts hand EXPIRE the number tonumber() read, so "086400" is 86400 seconds, as on Redis.
const ONE = "$1\r\n1\r\n";
const NONE = "$-1\r\n";
const counted = (name: string, argv: string[], reply: string, endKey: string, end: End, count: string) =>
  CASES.push({ name: `COUNT_ORDER, ${name}`, set: false, command: ["EVAL", COUNT_ORDER, "2", "mark", "count", ...argv], reply, endKey, end, read: [["GET", "count"], count] });
counted("keep of 086400", ["86400", "086400", "1"], ":1", "count", { in: DAY }, ONE);
counted("mark of 086400", ["086400", "86400", "1"], ":1", "mark", { in: DAY }, ONE);
counted("mark of 0, a refusal", ["0", "86400", "1"], ":-1", "mark", "gone", NONE);
counted("n of 2, a refusal", ["86400", "86400", "2"], ":-1", "mark", "gone", NONE);
const settled = (name: string, argv: string[], reply: string, end: End, marks: string) =>
  CASES.push({ name: `KEEP_AFFILIATE_SETTLED, ${name}`, set: false, command: ["EVAL", SETTLED, "1", "settled", ...argv], reply, endKey: "settled", end, read: [["ZRANGE", "settled", "0", "-1", "WITHSCORES"], marks] });
settled("keep of 086400", ["1000", "086400", "s1"], ":1", { in: DAY }, "*2\r\n$2\r\ns1\r\n$4\r\n1000\r\n");
settled("at of 01000", ["01000", "86400", "s1"], ":1", { in: DAY }, "*2\r\n$2\r\ns1\r\n$4\r\n1000\r\n");

/** What the stand-in answers, written as Redis writes it on the wire. */
function wire(reply: unknown): string {
  if (reply === null || reply === undefined) return "$-1\r\n";
  if (typeof reply === "number") return `:${reply}\r\n`;
  if (Array.isArray(reply)) return `*${reply.length}\r\n${reply.map(wire).join("")}`;
  // SET answers a status reply; the stand-in returns it as the string "OK".
  if (reply === "OK") return "+OK\r\n";
  return `$${Buffer.byteLength(String(reply))}\r\n${String(reply)}\r\n`;
}
function standIn(store: MemoryRedis, command: string[]): string {
  try {
    return wire(store.run(command));
  } catch (error) {
    return `-${(error as Error).message}\r\n`;
  }
}

/** A reply as written: the line itself for a command, or the error with the script's name after it. */
const matches = (got: string, reply: string) => got === `${reply}\r\n` || (reply.startsWith("-") && got.startsWith(`${reply} script:`));

/** The PEXPIRETIME a key must have: -1 for none, -2 for gone, or an end in ms since the epoch, from the instants given. */
const endOf = (end: End, from: number, to: number): [bigint, bigint] =>
  end === "none" ? [BigInt(-1), BigInt(-1)] : end === "gone" ? [BigInt(-2), BigInt(-2)] : "at" in end ? [end.at, end.at] : [BigInt(from + end.in), BigInt(to + end.in)];

/** A store on a clock that does not move. */
const stillStore = () => {
  const store = new MemoryRedis();
  const at = Date.now();
  store.now = () => at;
  return { store, at };
};

test("the scripts are read from their files", () => {
  assert.match(COUNT_ORDER, /^-- marktmorgen:orders-count:v1\n/);
  assert.match(SETTLED, /^-- marktmorgen:sweep-affiliate-settled:v1\n/);
});

for (const one of CASES) {
  test(`stand-in: ${one.name} answers as Redis 7, and ${one.endKey} ends as there`, () => {
    const { store, at } = stillStore();
    if (one.set) store.run(["SET", "k", "v"]);
    if (one.before) store.run(one.before);
    assert.equal(standIn(store, one.command), `${one.reply}\r\n`);
    // The end exactly, as Redis keeps it (review of #5993, item 3), read apart from the reply, which is a number, as
    // callers receive it (N2).
    assert.equal(store.exactExpireTime(one.endKey), endOf(one.end, at, at)[0]);
    if (one.read) assert.equal(standIn(store, one.read[0]), one.read[1]);
  });
}

// SET's GET is read as an option, not refused as an unknown one, and the value written; its reply (Redis answers the old
// value, the stand-in OK) is issue #5998, so it is not compared with Redis here.
test("stand-in: SET k w GET EX 86400 is read in order and writes w, its end a day on", () => {
  const { store, at } = stillStore();
  store.run(["SET", "k", "v"]);
  store.run(["SET", "k", "w", "GET", "EX", "86400"]);
  assert.equal(store.run(["GET", "k"]), "w");
  assert.equal(store.run(["PEXPIRETIME", "k"]), at + DAY);
});

// An end past 2^53 is answered as callers receive it, a number, by PTTL, TTL and PEXPIRETIME, so a reply goes through JSON
// (the REST API's answer) and through a script mirror's arithmetic. On main these replies were already numbers: this test
// keeps this PR from going back to the bigint an earlier head of #5993 answered (review of #5993, N2; review of #6006,
// item 3). It is not a proof of a defect on main.
test(`stand-in: PTTL, TTL and PEXPIRETIME of an end at ${MAX} are numbers, and go through JSON`, async () => {
  const { store } = stillStore();
  store.run(["SET", "k", "v"]);
  store.run(["PEXPIREAT", "k", MAX]);
  const replies = await store.pipeline([["PTTL", "k"], ["TTL", "k"], ["PEXPIRETIME", "k"]]);
  assert.deepEqual(replies.map((reply) => typeof reply), ["number", "number", "number"]);
  assert.doesNotThrow(() => JSON.stringify(replies));
  assert.equal(replies[2], Number(MAX));
  assert.equal(store.exactExpireTime("k"), BigInt(MAX));
});

// Review of #6006, item 1, on the still clock: exactly where the half second falls.
test("stand-in: TTL rounds the time left to the nearest second, half up", () => {
  for (const [ms, seconds] of [[1, 0], [499, 0], [500, 1], [1499, 1], [1500, 2], [86_400_499, 86_400]] as const) {
    const { store } = stillStore();
    store.run(["SET", "k", "v"]);
    store.run(["PEXPIRE", "k", String(ms)]);
    assert.equal(store.run(["TTL", "k"]), seconds, `PEXPIRE k ${ms}, then TTL`);
  }
});

// Review of #6006, item 2: whether a key is still there is decided on its exact end, not on the end rounded to a number,
// so on a clock at 2^53 a key that ends one millisecond later is still there.
test("stand-in: a key that ends at 2^53 + 1 is there when the clock is at 2^53", () => {
  const store = new MemoryRedis();
  store.now = () => 9_007_199_254_740_992;
  store.run(["SET", "k", "v"]);
  assert.equal(store.run(["PEXPIREAT", "k", "9007199254740993"]), 1);
  assert.equal(store.run(["GET", "k"]), "v");
  assert.equal(store.run(["PTTL", "k"]), 1);
  assert.equal(store.run(["SET", "s", "w", "PXAT", "9007199254740993"]), "OK");
  assert.equal(store.run(["GET", "s"]), "w");
});

// Was RED (GPT-6.1 Terra on #6045): a key that ends in this very millisecond is there to the end of it, as in Redis (the
// real server says so below, in one script), so DEL counts it, here as its second key; no longer a millisecond on, nor
// one that ended before (issue #5998, item 2).
test("stand-in: DEL counts a second key that ends in this very millisecond, and none whose end is past", () => {
  const now = 1_800_000_000_000;
  for (const [unit, time, kept] of [["PXAT", now, 1], ["PXAT", now - 1, 0], ["EXAT", now / 1000, 1], ["EXAT", now / 1000 - 1, 0]] as const) {
    const store = new MemoryRedis();
    store.now = () => now;
    assert.equal(store.run(["SET", "k", "v", unit, String(time)]), "OK");
    assert.equal(store.run(["DEL", "other", "k"]), kept, `${unit} ${time}`);
    store.run(["SET", "k", "v", unit, String(time)]);
    store.now = () => now + 1;
    assert.equal(store.run(["DEL", "other", "k"]), 0, `${unit} ${time}, a millisecond on`);
    assert.equal(store.run(["EXISTS", "k"]), 0, `${unit} ${time}, after the DEL`);
  }
});

// Was RED (GPT-6.1 Terra on #6121): a read, SET NX and DEL as the first key find such a key too. The real server says
// the same below, in one script.
test("stand-in: a key that SET ends in this very millisecond is read, refuses NX and is counted by DEL", () => {
  const now = 1_800_000_000_000;
  for (const [unit, time] of [["PXAT", now], ["EXAT", now / 1000]] as const) {
    const store = new MemoryRedis();
    store.now = () => now;
    store.run(["SET", "k", "v", unit, String(time)]);
    assert.deepEqual([store.run(["GET", "k"]), store.run(["SET", "k", "w", "NX"]), store.run(["GET", "k"]), store.run(["DEL", "k"])], ["v", null, "v", 1], unit);
    store.run(["SET", "k", "v", unit, String(time)]);
    store.now = () => now + 1;
    assert.deepEqual([store.run(["GET", "k"]), store.run(["SET", "k", "w", "NX"])], [null, "OK"], `${unit}, a millisecond on`);
  }
});

// The fence of lib/contacts.ts CONTACT_FENCED_WRITE_IF read with PTTL past 2^53: the mirror's `lifetime - left` is
// number arithmetic, as Lua's, so a mark is lifted and the row written.
test(`stand-in: CONTACT_FENCED_WRITE_IF lifts a mark under a fence that ends at ${MAX}`, () => {
  const { store } = stillStore();
  store.run(["SET", "fence", "1"]);
  store.run(["PEXPIREAT", "fence", MAX]);
  store.run(["HSET", "marks", "print", "1"]);
  const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");
  const keys = ["list", "marks", "agreed", "left", "fence", "companyMark"];
  const argv = ["field", "", "row", "print", sha1("1"), "1", "0", "0", "86400000"];
  assert.equal(store.run(["EVAL", CONTACT_FENCED_WRITE_IF, "6", ...keys, ...argv]), 1);
  assert.equal(store.run(["HGET", "list", "field"]), "row");
  assert.equal(store.run(["HGET", "marks", "print"]), null);
});

// On the stand-in's still clock only: a short time ends exactly where it should.
test("stand-in: PEXPIRE k 1500 ends 1500 ms after the command, on a still clock", () => {
  const { store, at } = stillStore();
  store.run(["SET", "k", "v"]);
  assert.equal(store.run(["PEXPIRE", "k", "1500"]), 1);
  assert.equal(store.run(["PEXPIRETIME", "k"]), at + 1500);
});

// The forms Redis's Lua also reads but lib/ never sends are refused loudly, before the script writes anything.
const ODD = ["", " 60", "60 ", "+60", "-60", "60.5", "1e3", "0x3c", "inf", "nan", "60\u0000"];
for (const odd of ODD) {
  test(`stand-in: COUNT_ORDER refuses a number written ${JSON.stringify(odd)}, and writes nothing`, () => {
    for (const at of [0, 1, 2]) {
      const { store } = stillStore();
      const argv = ["86400", "86400", "1"];
      argv[at] = odd;
      assert.throws(() => store.run(["EVAL", COUNT_ORDER, "2", "mark", "count", ...argv]), { message: /^MemoryRedis reads COUNT_ORDER's numbers only as plain decimal digits/ });
      assert.equal(store.run(["EXISTS", "mark"]), 0);
      assert.equal(store.run(["EXISTS", "count"]), 0);
    }
  });
  test(`stand-in: KEEP_AFFILIATE_SETTLED refuses a number written ${JSON.stringify(odd)}, and writes nothing`, () => {
    for (const at of [0, 1]) {
      const { store } = stillStore();
      const argv = ["1000", "86400"];
      argv[at] = odd;
      assert.throws(() => store.run(["EVAL", SETTLED, "1", "settled", ...argv, "s1"]), { message: /^MemoryRedis reads KEEP_AFFILIATE_SETTLED's numbers only as plain decimal digits/ });
      assert.equal(store.run(["EXISTS", "settled"]), 0);
    }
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

test("Redis 7 answers every compared case as written here", { skip: !process.env.REDIS_ARITY_SERVER }, async () => {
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
    /** Runs ARGV, then PEXPIRETIME k and TTL k, all at one time: a script's clock is the one it started at. */
    const AT_ONCE = "local got = redis.call(unpack(ARGV)) return {got, redis.call('PEXPIRETIME', KEYS[1]), redis.call('TTL', KEYS[1])}";
    for (const one of TTL_ROUNDED) {
      await send(["FLUSHALL"]);
      await send(["SET", "k", "v"]);
      const before = await serverMs();
      const [, got, end, ttl] = (await send(["EVAL", AT_ONCE, "1", "k", ...one.command])).split("\r\n");
      const [low, high] = endOf(one.end, before, await serverMs());
      assert.equal(got, one.reply, one.name);
      assert.ok(BigInt(end.slice(1)) >= low && BigInt(end.slice(1)) <= high, `${one.name}, then PEXPIRETIME k: ${end}, not in [${low}, ${high}]`);
      assert.equal(`${ttl}\r\n`, one.read?.[1], one.name);
    }
    // The end at the server's own millisecond, read inside the script, whose clock does not move while it runs.
    const AT_THE_END = "local t = redis.call('TIME') local at = string.format('%.0f', t[1] * 1000 + math.floor(t[2] / 1000) + ARGV[1]) redis.call('SET', KEYS[1], 'v', 'PXAT', at) return redis.call('EXISTS', KEYS[1])";
    assert.equal(await send(["EVAL", AT_THE_END, "1", "k", "0"]), ":1\r\n", "SET k v PXAT now, then EXISTS k");
    assert.equal(await send(["EVAL", AT_THE_END, "1", "k", "-1"]), ":0\r\n", "SET k v PXAT now - 1, then EXISTS k");
    const AGAIN = AT_THE_END.replace("return redis.call('EXISTS', KEYS[1])", "return {redis.call('GET', KEYS[1]), redis.call('SET', KEYS[1], 'w', 'NX'), redis.call('DEL', KEYS[1])}");
    assert.equal(await send(["EVAL", AGAIN, "1", "k", "0"]), "*3\r\n$1\r\nv\r\n$-1\r\n:1\r\n", "SET k v PXAT now, then GET, SET NX and DEL");
    for (const one of CASES.filter((each) => !TTL_ROUNDED.includes(each))) {
      await send(["FLUSHALL"]);
      if (one.set) await send(["SET", "k", "v"]);
      if (one.before) await send(one.before);
      const before = await serverMs();
      const got = await send(one.command);
      const after = await serverMs();
      assert.ok(matches(got, one.reply), `${one.name}: ${got}`);
      const end = BigInt((await send(["PEXPIRETIME", one.endKey])).slice(1, -2));
      const [low, high] = endOf(one.end, before, after);
      assert.ok(end >= low && end <= high, `${one.name}, then PEXPIRETIME ${one.endKey}: ${end}, not in [${low}, ${high}]`);
      if (one.read) assert.equal(await send(one.read[0]), one.read[1], `${one.name}, then ${one.read[0].join(" ")}`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
