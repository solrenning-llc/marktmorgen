/**
 * ZADD's options and ZINCRBY's amount are read before the key's kind, as Redis reads them (issue #5918, items 23 and
 * 24). On a string key, `ZADD k NX GT 1 m` answered WRONGTYPE where Redis refuses the options; `ZINCRBY k notfloat m`
 * answered WRONGTYPE where Redis refuses the amount, and on a missing key the stand-in counted an amount Redis does not
 * read as a float.
 *
 * ZADD's INCR (issue #5985): it was read as a score, and its number as a member. It now adds the one amount given to the
 * member's score and answers the new score, or nil when NX, XX, GT or LT kept it from being done, and refuses a second
 * pair, NX with XX and an amount that is not a float, all before the key's kind, as Redis does.
 *
 * Scores (review of #5995): read as Redis's strtod reads them (C99 hexadecimal taken, "0b10" and "0o10" refused, a
 * number that comes out as zero from digits that are not refused), every one of ZADD's before the key's kind and before
 * any member is written; +inf and -inf added are "resulting score is not a number (NaN)", after NX and XX and before
 * GT, LT and the write; and written in a reply as Redis writes them ("inf", "-inf", "1e+20", "1.234e-5").
 *
 * Every case reads the key after it, with every reading that writes a score (ZRANGE, ZREVRANGE, ZRANGEBYSCORE and
 * ZREVRANGEBYSCORE WITHSCORES, ZSCORE, ZMSCORE and ZSCAN): what a case writes, and that a refusal or a nil writes
 * nothing. With REDIS_ARITY_SERVER naming a Redis 7 server binary, every case and its reading also run on a private real
 * Redis, whose replies must be the ones written here.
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
const INCR_PAIR = "ERR INCR option supports a single increment-element pair";
const NX_XX = "ERR XX and NX options at the same time are not compatible";
const NAN = "ERR resulting score is not a number (NaN)";

/** What key "k" holds before: a string, nothing, or a sorted set with "b" at 1, at +inf or at 1e308. */
type Start = "string" | "none" | "zset" | "inf" | "big";
const SETUP: Record<Start, string[] | null> = {
  string: ["SET", "k", "v"],
  none: null,
  zset: ["ZADD", "k", "1", "b"],
  inf: ["ZADD", "k", "inf", "b"],
  big: ["ZADD", "k", "1e308", "b"],
};
/** The key after: the string kept, or the members with their scores as Redis writes them, in order. */
type After = "string" | [member: string, score: string][];
const HELD: Record<Start, After> = { string: "string", none: [], zset: [["b", "1"]], inf: [["b", "inf"]], big: [["b", "1e+308"]] };

/** The start; the command; its reply; and the key after, when the command writes (a refusal or a nil writes nothing). */
type Case = [start: Start, command: string[], reply: string | number | null | { error: string }, after?: After];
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
  ["none", ["ZINCRBY", "k", "1.5", "m"], "1.5", [["m", "1.5"]]],
  ["none", ["ZINCRBY", "k", "-2", "m"], "-2", [["m", "-2"]]],
  // Issue #5985: ZADD's INCR.
  ["zset", ["ZADD", "k", "INCR", "2", "b"], "3", [["b", "3"]]],
  ["zset", ["ZADD", "k", "INCR", "2", "new"], "2", [["b", "1"], ["new", "2"]]],
  ["none", ["ZADD", "k", "INCR", "1.5", "b"], "1.5", [["b", "1.5"]]],
  ["zset", ["ZADD", "k", "INCR", "2", "b", "3", "c"], { error: INCR_PAIR }],
  ["zset", ["ZADD", "k", "NX", "INCR", "2", "b"], null],
  ["zset", ["ZADD", "k", "XX", "INCR", "2", "new"], null],
  ["zset", ["ZADD", "k", "XX", "INCR", "2", "b"], "3", [["b", "3"]]],
  ["zset", ["ZADD", "k", "GT", "INCR", "-1", "b"], null],
  ["zset", ["ZADD", "k", "LT", "INCR", "-1", "b"], "0", [["b", "0"]]],
  ["zset", ["ZADD", "k", "INCR", "notfloat", "b"], { error: FLOAT }],
  ["string", ["ZADD", "k", "INCR", "2", "b", "3", "c"], { error: INCR_PAIR }],
  ["string", ["ZADD", "k", "INCR", "notfloat", "b"], { error: FLOAT }],
  ["string", ["ZADD", "k", "INCR", "2", "b"], { error: WRONGTYPE }],
  ["zset", ["ZADD", "k", "NX", "XX", "1", "b"], { error: NX_XX }],
  ["string", ["ZADD", "k", "NX", "XX", "1", "b"], { error: NX_XX }],
  // Review of #5995, 1: +inf and -inf added are NaN, refused after NX and XX and before GT, LT and the write.
  ["inf", ["ZADD", "k", "INCR", "-inf", "b"], { error: NAN }],
  ["inf", ["ZINCRBY", "k", "-inf", "b"], { error: NAN }],
  ["inf", ["ZADD", "k", "GT", "INCR", "-inf", "b"], { error: NAN }],
  ["inf", ["ZADD", "k", "LT", "INCR", "-inf", "b"], { error: NAN }],
  ["inf", ["ZADD", "k", "NX", "INCR", "-inf", "b"], null],
  ["inf", ["ZADD", "k", "XX", "INCR", "-inf", "other"], null],
  ["inf", ["ZINCRBY", "k", "1", "b"], "inf"],
  ["inf", ["ZADD", "k", "INCR", "-1", "b"], "inf"],
  // 3: a sum past what a double holds is +inf, written "inf".
  ["big", ["ZINCRBY", "k", "1e308", "b"], "inf", [["b", "inf"]]],
  ["big", ["ZADD", "k", "INCR", "-1e308", "b"], "0", [["b", "0"]]],
  ["big", ["ZADD", "k", "INCR", "1e308", "b"], "inf", [["b", "inf"]]],
  ["none", ["ZINCRBY", "k", "-inf", "m"], "-inf", [["m", "-inf"]]],
  // 2: the float, as strtod reads it.
  ...["0b10", "0o10", "1e-400", "1e-324", "0x", "0x.p1", "0x1p1024", "infinit"].flatMap((amount): Case[] => [
    ["none", ["ZINCRBY", "k", amount, "m"], { error: FLOAT }],
    ["zset", ["ZADD", "k", amount, "m"], { error: FLOAT }],
  ]),
  ...([
    ["0x10", "16"], ["+0x10", "16"], ["-0x10", "-16"], ["0x1p4", "16"], ["0x1.fp+3", "15.5"], ["0X.8", "0.5"], ["0x1p-1074", "5e-324"],
    ["5e-324", "5e-324"], ["2.5e-324", "5e-324"], ["0e-400", "0"], ["1.", "1"], [".5", "0.5"], ["+inf", "inf"], ["-Infinity", "-inf"],
    // 3: written as Redis writes them.
    ["1e20", "1e+20"], ["1e21", "1e+21"], ["123456789012345680000", "123456789012345680000"], ["1e-7", "1e-7"], ["0.000001", "0.000001"],
    ["1700000000", "1700000000"], ["1.5e9", "1500000000"], ["1e18", "1000000000000000000"], ["4611686018427387904", "4611686018427387904"],
    ["-4611686018427387904", "-4611686018427387904"], ["9223372036854775808", "9223372036854776000"], ["1e19", "1e+19"], ["1e-5", "0.00001"],
    ["1700000000.5", "1700000000.5"], ["0.00001234", "1.234e-5"], ["-0.00001234", "-1.234e-5"], ["1234.5678", "1234.5678"], ["1.7976931348623157e308", "1.7976931348623157e+308"],
  ] as const).flatMap(([amount, score]): Case[] => [
    ["none", ["ZINCRBY", "k", amount, "m"], score, [["m", score]]],
    ["none", ["ZADD", "k", amount, "m"], 1, [["m", score]]],
  ]),
  ["none", ["ZINCRBY", "k", "-0", "m"], "-0", [["m", "0"]]],
  ["none", ["ZADD", "k", "-0", "m"], 1, [["m", "0"]]],
  // Minus zero: a new member's INCR answers it as given, and the set keeps 0.
  ["none", ["ZADD", "k", "INCR", "-0", "m"], "-0", [["m", "0"]]],
  ["zset", ["ZINCRBY", "k", "-1", "b"], "0", [["b", "0"]]],
  // 5: every score of ZADD read before the key's kind and before any member is written.
  ["none", ["ZADD", "k", "1", "a", "notfloat", "b"], { error: FLOAT }],
  ["zset", ["ZADD", "k", "2", "a", "notfloat", "c"], { error: FLOAT }],
  ["string", ["ZADD", "k", "1", "a", "notfloat", "b"], { error: FLOAT }],
  ["zset", ["ZADD", "k", "XX", "2", "b", "0b10", "c"], { error: FLOAT }],
  ["zset", ["ZADD", "k", "2", "a", "0x10", "c"], 2, [["b", "1"], ["a", "2"], ["c", "16"]]],
];
const label = ([start, command]: Case) =>
  `${command.map((word) => JSON.stringify(word)).join(" ")} on ${start === "none" ? "a missing key" : start === "string" ? "a string key" : `a sorted set with b at ${(HELD[start] as [string, string][])[0][1]}`}`;

/** A reply, the same from the stand-in and from Redis's wire: text, a number, null, a list, or an error. */
type Reply = string | number | null | { error: string } | Reply[];

/**
 * The readings of the key after a case: a string's kind and value, or a sorted set's kind and every reading that writes
 * a score.
 */
const STRING_READINGS: string[][] = [["TYPE", "k"], ["GET", "k"]];
const READINGS: string[][] = [
  ["TYPE", "k"],
  ["ZRANGE", "k", "0", "-1", "WITHSCORES"],
  ["ZREVRANGE", "k", "0", "-1", "WITHSCORES"],
  ["ZRANGEBYSCORE", "k", "-inf", "+inf", "WITHSCORES"],
  ["ZREVRANGEBYSCORE", "k", "+inf", "-inf", "WITHSCORES"],
  ["ZSCORE", "k", "b"],
  ["ZMSCORE", "k", "b", "m"],
  ["ZSCAN", "k", "0"],
];
const readingsOf = (after: After) => (after === "string" ? STRING_READINGS : READINGS);
/** What each reading must answer for the key after. */
function expected(after: After): Reply[] {
  if (after === "string") return ["string", "v"];
  const flat = after.flat();
  const back = [...after].reverse().flat();
  const of = (member: string) => after.find(([name]) => name === member)?.[1] ?? null;
  return [after.length === 0 ? "none" : "zset", flat, back, flat, back, of("b"), [of("b"), of("m")], ["0", flat]];
}

const plain = (reply: unknown): Reply =>
  Array.isArray(reply) ? reply.map(plain) : reply === null || reply === undefined ? null : typeof reply === "number" ? reply : String(reply);
function standIn(store: MemoryRedis, command: string[]): Reply {
  try {
    return plain(store.run(command));
  } catch (error) {
    return { error: (error as Error).message };
  }
}

for (const one of CASES) {
  const [start, command, reply, after] = one;
  test(`stand-in: ${label(one)}`, () => {
    const store = new MemoryRedis();
    if (SETUP[start]) store.run(SETUP[start]!);
    assert.deepEqual(standIn(store, command), reply);
    const held = after ?? HELD[start];
    assert.deepEqual(readingsOf(held).map((reading) => standIn(store, reading)), expected(held), `${label(one)}, then the key`);
  });
}

/** One whole reply from the wire, or null while more is to come. */
function parse(buffer: string, at: number): [Reply, number] | null {
  const line = buffer.indexOf("\r\n", at);
  if (line < 0) return null;
  const head = buffer.slice(at + 1, line);
  const kind = buffer[at];
  if (kind === "+") return [head, line + 2];
  if (kind === "-") return [{ error: head }, line + 2];
  if (kind === ":") return [Number(head), line + 2];
  if (kind === "$") {
    const size = Number(head);
    if (size < 0) return [null, line + 2];
    if (buffer.length < line + 2 + size + 2) return null;
    return [buffer.slice(line + 2, line + 2 + size), line + 2 + size + 2];
  }
  if (kind === "*") {
    const count = Number(head);
    if (count < 0) return [null, line + 2];
    const items: Reply[] = [];
    let next = line + 2;
    for (let i = 0; i < count; i += 1) {
      const item = parse(buffer, next);
      if (item === null) return null;
      items.push(item[0]);
      next = item[1];
    }
    return [items, next];
  }
  throw new Error(`a reply that starts with ${JSON.stringify(kind)}`);
}

test("Redis 7 answers every case, and every reading after it, as written here", { skip: !process.env.REDIS_ARITY_SERVER }, async () => {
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
  // Every word here is ASCII, so the wire is read as latin1 text and its byte counts are its character counts.
  const send = (command: string[]) =>
    new Promise<Reply>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let buffer = "";
      socket.once("error", reject);
      socket.once("connect", () => socket.write(`*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")));
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("latin1");
        const whole = parse(buffer, 0);
        if (whole !== null) {
          socket.end();
          resolve(whole[0]);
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
      const [start, command, reply, after] = one;
      await send(["FLUSHALL"]);
      if (SETUP[start]) await send(SETUP[start]!);
      assert.deepEqual(await send(command), reply, label(one));
      const held = after ?? HELD[start];
      const readings: Reply[] = [];
      for (const reading of readingsOf(held)) readings.push(await send(reading));
      assert.deepEqual(readings, expected(held), `${label(one)}, then the key`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
