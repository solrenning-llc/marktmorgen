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
 * Scores (review of #5995): read as Redis reads them (string2d's strtod: C99 hexadecimal taken and rounded once, "0b10"
 * and "0o10" refused, and so is a number with a digit other than 0 that comes out as zero), every one of ZADD's before
 * the key's kind and before any member is written; +inf and -inf added are "resulting score is not a number (NaN)",
 * after NX and XX and before GT, LT and the write; and written in a reply as Redis writes them ("inf", "-inf", "1e+20",
 * "1.234e-5"), but for a rare last digit of Redis's Grisu2 (issue #6007). A score range's bound is read as
 * zslParseRange reads it, for ZCOUNT, ZRANGEBYSCORE, ZREVRANGEBYSCORE and ZREMRANGEBYSCORE, so the "inf" ZSCORE answers
 * is a bound. A seeded sample of words is read both ways by the stand-in and by Redis.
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
import { readFileSync } from "node:fs";
import { MemoryRedis } from "@/lib/redis-memory";

const WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value";
const OPTIONS = "ERR GT, LT, and/or NX options at the same time are not compatible";
const FLOAT = "ERR value is not a valid float";
const INCR_PAIR = "ERR INCR option supports a single increment-element pair";
const NX_XX = "ERR XX and NX options at the same time are not compatible";
const NAN = "ERR resulting score is not a number (NaN)";
const BOUND = "ERR min or max is not a float";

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
type Case = [start: Start, command: string[], reply: string | number | null | { error: string } | string[], after?: After];
/** A script that takes a member off only while its score is the one read (lib/submission-store.ts). */
const SLOT_TAKE = readFileSync("lib/submission-store.ts", "utf8").match(/const SUBMISSION_SLOT_TAKE = `([^`]*)`/)?.[1] ?? "";
const CASES: Case[] = [
  // Review of #6020, 1: an infinite score is the same number to a script as itself, and as no other.
  ["inf", ["EVAL", SLOT_TAKE, "1", "k", "b", "inf"], 1, []],
  ["inf", ["EVAL", SLOT_TAKE, "1", "k", "b", "-inf"], 0, [["b", "inf"]]],
  ["inf", ["EVAL", SLOT_TAKE, "1", "k", "b", "1"], 0, [["b", "inf"]]],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", "inf"], 0, [["b", "1"]]],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", "1.0"], 1, []],
  // Its conference, N3: a word that JavaScript reads and Lua does not is no number, however large it would be.
  ["inf", ["EVAL", SLOT_TAKE, "1", "k", "b", `0b${"1".repeat(1100)}`], 0, [["b", "inf"]]],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", "0b1"], 0, [["b", "1"]]],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", "0o1"], 0, [["b", "1"]]],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", ""], 0, [["b", "1"]]],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", "1_0"], 0, [["b", "1"]]],
  // And one that Lua reads and JavaScript does not is one.
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", "0x1p0"], 1, []],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", " \t1 \n"], 1, []],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", "1\0x"], 1, []],
  ["zset", ["EVAL", SLOT_TAKE, "1", "k", "b", "1 x"], 0, [["b", "1"]]],
  ["inf", ["EVAL", SLOT_TAKE, "1", "k", "b", "INFINITY"], 1, []],
  ["inf", ["EVAL", SLOT_TAKE, "1", "k", "b", " inf "], 1, []],
  ["inf", ["EVAL", SLOT_TAKE, "1", "k", "b", "1e400"], 1, []],
  // Review of #6020, 3: a bound is read up to its first NUL, a score to its end.
  ["zset", ["ZCOUNT", "k", "(1\0garbage", "+inf"], 0],
  ["zset", ["ZCOUNT", "k", "1\0garbage", "+inf"], 1],
  ["zset", ["ZRANGEBYSCORE", "k", "\0x", "1\0x"], ["b"]],
  ["zset", ["ZCOUNT", "k", "(\0x", "(1\0"], 0],
  ["zset", ["ZCOUNT", "k", "x\0", "+inf"], { error: BOUND }],
  ["zset", ["ZADD", "k", "1\0x", "m"], { error: FLOAT }],
  // Review of #6020, 4: a store of scores times weights keeps no minus zero, as no other write does.
  ["zset", ["ZUNIONSTORE", "k", "1", "k", "WEIGHTS", "-0"], 1, [["b", "0"]]],
  ["zset", ["ZINTERSTORE", "k", "1", "k", "WEIGHTS", "-0"], 1, [["b", "0"]]],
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
  ["zset", ["ZADD", "k", "LT", "INCR", "2", "b"], null],
  // A member not there yet has no score to be greater or less than: it is added, in its place by score.
  ["zset", ["ZADD", "k", "GT", "INCR", "-5", "new"], "-5", [["new", "-5"], ["b", "1"]]],
  ["zset", ["ZADD", "k", "LT", "INCR", "5", "new"], "5", [["b", "1"], ["new", "5"]]],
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
  // Review of #5995, A2 (Gemini 4 Neon's first conference): the hexadecimal rounded once, ties to even, subnormals included;
  // a zero mantissa is 0 whatever the exponent; a long mantissa is read whole.
  ...([
    ["0x2p-1075", "5e-324"], ["0x3p-1076", "5e-324"], ["0x1.8p-1074", "1e-323"], ["0x1.80000001p-1075", "5e-324"],
    ["0x0.0000000000001p-1022", "5e-324"], ["0x1.00000000000000p-1022", "2.2250738585072014e-308"], ["-0x1p-1074", "-5e-324"],
    ["0x1.00000000000008p0", "1"], ["0x1.00000000000018p0", "1.0000000000000004"], ["0x1.000000000000081p0", "1.0000000000000002"],
    ["0x1.fffffffffffffp1023", "1.7976931348623157e+308"], ["0x1.fffffffffffff7p1023", "1.7976931348623157e+308"],
    ["0x0p1024", "0"], ["0x0p-99999", "0"], ["0x0p-99999999999", "0"], ["0x.1p4", "1"], [`0x${"f".repeat(300)}p-1200`, "1"], [`-0x${"f".repeat(300)}p-2000`, "-1.499696813895631e-241"],
  ] as const).map(([amount, score]): Case => ["none", ["ZADD", "k", amount, "m"], 1, [["m", score]]]),
  ...["0x1p-1075", "0x1p-1076", "0x1.fffffffffffff8p1023", "0x1p99999", `0x${"f".repeat(300)}`, "0x1p-99999999999", "0x1p99999999999"].map((amount): Case => ["none", ["ZADD", "k", amount, "m"], { error: FLOAT }]),
  // Review of #5995, N2 of GPT-6.1 Terra: a score range's bound read as zslParseRange reads it (strtod after an optional
  // "("), so "inf" and "-inf", as ZSCORE answers them, are bounds; spaces before it and an empty rest are taken, and only
  // NaN and what strtod does not read to the end are refused, before the key's kind.
  ["inf", ["ZCOUNT", "k", "inf", "inf"], 1],
  ["inf", ["ZCOUNT", "k", "(inf", "+inf"], 0],
  ["inf", ["ZCOUNT", "k", "-Infinity", "INFINITY"], 1],
  ["inf", ["ZRANGEBYSCORE", "k", "inf", "+inf"], ["b"]],
  ["inf", ["ZREVRANGEBYSCORE", "k", "+inf", "inf"], ["b"]],
  ["inf", ["ZREMRANGEBYSCORE", "k", "inf", "inf"], 1, []],
  ["zset", ["ZCOUNT", "k", "", "1"], 1],
  ["zset", ["ZCOUNT", "k", "(", "1"], 1],
  ["zset", ["ZCOUNT", "k", " 1", "1"], 1],
  ["zset", ["ZCOUNT", "k", "( 1", "+inf"], 0],
  ["zset", ["ZCOUNT", "k", "0x1p0", "0x1p0"], 1],
  ["zset", ["ZCOUNT", "k", "1e-400", "1"], 1],
  ["zset", ["ZCOUNT", "k", "1e400", "+inf"], 0],
  ["zset", ["ZRANGEBYSCORE", "k", "(0", "0x2p-1"], ["b"]],
  ...["1 ", "  ", "nan", "0b1", "(nan", "1x"].flatMap((bound): Case[] => [
    ["zset", ["ZCOUNT", "k", bound, "+inf"], { error: BOUND }],
    ["zset", ["ZRANGEBYSCORE", "k", "-inf", bound], { error: BOUND }],
    ["zset", ["ZREVRANGEBYSCORE", "k", bound, "-inf"], { error: BOUND }],
    ["zset", ["ZREMRANGEBYSCORE", "k", bound, "+inf"], { error: BOUND }],
  ]),
  ["string", ["ZCOUNT", "k", "bad", "1"], { error: BOUND }],
  ["string", ["ZRANGEBYSCORE", "k", "bad", "1"], { error: BOUND }],
  ["string", ["ZREVRANGEBYSCORE", "k", "1", "bad"], { error: BOUND }],
  ["string", ["ZREMRANGEBYSCORE", "k", "bad", "1"], { error: BOUND }],
  ["string", ["ZCOUNT", "k", "0", "1"], { error: WRONGTYPE }],
  // 5: every score of ZADD read before the key's kind and before any member is written.
  ["none", ["ZADD", "k", "1", "a", "notfloat", "b"], { error: FLOAT }],
  ["zset", ["ZADD", "k", "2", "a", "notfloat", "c"], { error: FLOAT }],
  ["string", ["ZADD", "k", "1", "a", "notfloat", "b"], { error: FLOAT }],
  ["zset", ["ZADD", "k", "XX", "2", "b", "0b10", "c"], { error: FLOAT }],
  ["zset", ["ZADD", "k", "2", "a", "0x10", "c"], 2, [["b", "1"], ["a", "2"], ["c", "16"]]],
];
// Review of #5995, N4 of GPT-6.1 Terra: a bound left out, or one word too many, is refused before the key is looked at.
CASES.push(
  ...["ZCOUNT", "ZREMRANGEBYSCORE", "ZRANGEBYSCORE", "ZREVRANGEBYSCORE"].flatMap((name): Case[] =>
    (["zset", "string", "none"] as const).flatMap((start): Case[] =>
      [["k"], ["k", "-inf"], ...(name.includes("RANGEBY") && !name.includes("REM") ? [] : [["k", "0", "1", "2"]])].map((rest): Case => [
        start, [name, ...rest], { error: `ERR wrong number of arguments for '${name.toLowerCase()}' command` },
      ]))),
);
// N5: an exponent of many digits, zeros before it or not, is read at once.
const LONG = "9".repeat(10_000);
CASES.push(
  ["none", ["ZADD", "k", `0x1p-${LONG}`, "m"], { error: FLOAT }],
  ["none", ["ZADD", "k", `0x1p${LONG}`, "m"], { error: FLOAT }],
  ["none", ["ZADD", "k", `0x0p${LONG}`, "m"], 1, [["m", "0"]]],
  ["none", ["ZADD", "k", `0x1p+${"0".repeat(10_000)}4`, "m"], 1, [["m", "16"]]],
  ["none", ["ZADD", "k", `0x1p-${"0".repeat(10_000)}4`, "m"], 1, [["m", "0.0625"]]],
);
const label = ([start, command]: Case) =>
  `${command.map((word) => (word.length > 400 ? `${JSON.stringify(word.slice(0, 20))} and ${word.length - 20} more` : JSON.stringify(word))).join(" ")} on ${start === "none" ? "a missing key" : start === "string" ? "a string key" : `a sorted set with b at ${(HELD[start] as [string, string][])[0][1]}`}`;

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

test("stand-in: an exponent of ten million digits is read at once", () => {
  const started = performance.now();
  for (const sign of ["", "-"]) assert.deepEqual(standIn(new MemoryRedis(), ["ZADD", "k", `0x1p${sign}${"9".repeat(10_000_000)}`, "m"]), { error: FLOAT });
  assert.ok(performance.now() - started < 1000, `${performance.now() - started} ms`);
});

/** The two scripts that ask whether a pause's own time, written by tostring(), is the text ZSCORE answers (lib/plan-pause.ts). */
const pauseScript = (name: string) => readFileSync("lib/plan-pause.ts", "utf8").match(new RegExp(`const ${name} = \`([^\`]*)\``))?.[1] ?? "";
const [PAUSE_NOTICE, PAUSE_FORGET] = [pauseScript("PAUSE_WORKER_NOTICE"), pauseScript("PAUSE_WORKER_FORGET")];
/**
 * Conference of #6020, N5: a pause's time, the score it is listed at, and whether the two are the same text to a script.
 * On main an infinite one was, by the "Infinity" of both sides; and a time of more than 14 digits was the same too, which
 * tostring() cuts.
 */
const TIMES: [until: string, score: string, same: 0 | 1][] = [
  ["1800000000", "1800000000", 1], ["1800000000000", "1800000000000", 1], ["1800000000", "1800000001", 0],
  ["1e400", "inf", 1], ["1e400", "-inf", 0], ["1e400", "1e308", 0], ["1.5", "1.5", 1], ["1e20", "1e20", 1], ["1.25e20", "1.25e20", 1],
  ["99999999999999", "99999999999999", 1], ["100000000000000", "100000000000000", 0], ["123456789012345", "123456789012345", 0],
  ["12345678901234.5", "12345678901234", 1], ["12345678901235.5", "12345678901236", 1], ["12345678901234.5", "12345678901235", 0],
  ["12345678901234.501953125", "12345678901235", 1], ["9.99999999999999e20", "1e21", 1], ["100", "100", 1], ["1200.5", "1200.5", 1],
];
/** And those only the one that forgets reads: it asks nothing of a time but that it is a number. */
const TIMES_FORGOTTEN: typeof TIMES = [
  ["-1e400", "-inf", 1], ["0", "0", 1], ["-0", "0", 0], ["-1.5", "-1.5", 1], ["0.5", "0.5", 1], ["0.00012", "0.00012", 1], ["0.05", "0.05", 1], ["0.00001", "0.00001", 0], ["1e-12", "1e-12", 1], ["-1e-12", "-1e-12", 1], ["-1e20", "-1e20", 1],
];
/** Each time through a script, on a fresh key: its reply, then whether what it writes or takes away was. */
async function pauses(run: (command: string[]) => Promise<Reply> | Reply): Promise<Reply[][]> {
  const seen: Reply[][] = [];
  const pause = (until: string, told: number) => `{"subscription":"sub","customer":"cus","paymentMethod":"pm","tier":"store","from":1,"until":${until},"told":${told}}`;
  for (const [until, score] of TIMES) {
    await run(["SET", "pause", pause(until, 0)]);
    await run(["ZADD", "due", score, "ref"]);
    seen.push([await run(["EVAL", PAUSE_NOTICE, "2", "pause", "due", "ref", pause(until, 0), pause(until, 1), "1"]), await run(["GET", "pause"])]);
  }
  for (const [until, score] of [...TIMES, ...TIMES_FORGOTTEN]) {
    await run(["SET", "pause", pause(until, 0)]);
    await run(["ZADD", "due", score, "ref"]);
    seen.push([await run(["EVAL", PAUSE_FORGET, "2", "pause", "due", "ref", "known", pause(until, 0)]), await run(["EXISTS", "pause"]), await run(["ZCARD", "due"])]);
  }
  return seen;
}
const PAUSES_READ: Reply[][] = [
  ...TIMES.map(([until, , same]) => [same, `{"subscription":"sub","customer":"cus","paymentMethod":"pm","tier":"store","from":1,"until":${until},"told":${same}}`]),
  ...[...TIMES, ...TIMES_FORGOTTEN].map(([, , same]) => [same, 1 - same, 1 - same]),
];
test("stand-in: a pause's time is the score it is listed at only when a script's tostring() writes it so", async () => {
  const store = new MemoryRedis();
  assert.deepEqual(await pauses((command) => standIn(store, command)), PAUSES_READ);
});

/**
 * A store of several sets takes the smallest first, whatever the order they are named in. It tells where a sum is not a
 * number, which is 0: an infinity times 0, or one infinity and the other (found by comparing random commands with Redis 7.4).
 */
const STORES: [command: string[], score: string][] = [
  [["ZINTERSTORE", "out", "2", "large", "small", "WEIGHTS", "0", "-1"], "0"],
  [["ZINTERSTORE", "out", "2", "small", "large", "WEIGHTS", "-1", "0"], "0"],
  [["ZINTERSTORE", "out", "2", "large", "small", "WEIGHTS", "-1", "0"], "inf"],
  [["ZUNIONSTORE", "out", "2", "large", "small", "WEIGHTS", "0", "-1"], "inf"],
  [["ZUNIONSTORE", "out", "3", "largest", "large", "small", "WEIGHTS", "1", "1", "-1"], "7"],
  [["ZUNIONSTORE", "out", "3", "small", "large", "largest", "WEIGHTS", "-1", "1", "1"], "7"],
];
async function stores(run: (command: string[]) => Reply | Promise<Reply>): Promise<Reply[]> {
  await run(["ZADD", "small", "-inf", "b"]);
  await run(["ZADD", "large", "-inf", "b", "1", "c"]);
  await run(["ZADD", "largest", "7", "b", "1", "c", "2", "d"]);
  const seen: Reply[] = [];
  for (const [command] of STORES) {
    await run(command);
    seen.push(await run(["ZSCORE", "out", "b"]));
  }
  return seen;
}
test("stand-in: a store of several sets takes the smallest first", async () => {
  const store = new MemoryRedis();
  assert.deepEqual(await stores((command) => standIn(store, command)), STORES.map(([, score]) => score));
});

/**
 * ZSCAN writes the scores of a large set (over 128 members, or one over 64 bytes) in another way than ZSCORE and the
 * ranges do (review of #6077): each score, and what ZSCAN answers for it there.
 */
const SCANNED: [score: string, text: string][] = [
  ["0.0001220703125", "0.0001220703125"], ["0.1", "0.10000000000000001"], ["0.30000000000000004", "0.30000000000000004"], ["-2.5", "-2.5"], ["0", "0"],
  ["1e17", "1e+17"], ["1e20", "1e+20"], ["12345678901234567", "12345678901234568"], ["4611686018427387904", "4.6116860184273879e+18"],
  ["1e-5", "1.0000000000000001e-05"], ["1e300", "1.0000000000000001e+300"], ["8920023896426.938", "8920023896426.9375"], ["99999999999999999", "1e+17"], ["inf", "inf"], ["-inf", "-inf"],
];
const LONG_MEMBER = "m".repeat(65);
/** ZSCAN's text for a score in a set made large by one long member, then by its 129 members; and in two that are small. */
async function scanned(run: (command: string[]) => Promise<Reply> | Reply, score: string): Promise<Reply[]> {
  const many = (count: number) => Array.from({ length: count }, (_, i) => ["1", `n${i}`]).flat();
  const seen: Reply[] = [];
  for (const [member, others] of [[LONG_MEMBER, []], ["m", many(128)], [LONG_MEMBER.slice(1), []], ["m", many(127)]] as const) {
    await run(["DEL", "z"]);
    await run(["ZADD", "z", score, member, ...others]);
    const flat = ((await run(["ZSCAN", "z", "0", "COUNT", "1000"])) as Reply[])[1] as Reply[];
    seen.push(flat[flat.indexOf(member) + 1]);
  }
  return seen;
}
test("stand-in: ZSCAN writes a large set's scores as Redis does there, and a small one's as ZSCORE", async () => {
  const store = new MemoryRedis();
  for (const [score, text] of SCANNED) {
    const seen = await scanned((command) => standIn(store, command), score);
    assert.deepEqual(seen, [text, text, standIn(store, ["ZSCORE", "z", "m"]), standIn(store, ["ZSCORE", "z", "m"])], score);
  }
});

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

/**
 * Words for the sample, the same every run (a fixed seed): hexadecimal numbers of every length and exponent, around the
 * subnormals, the ties and the top of the range; decimal ones near the same edges; and a few with a space before them.
 */
const SAMPLE: string[] = (() => {
  let seed = 5995;
  const next = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(next() * list.length)];
  const hexDigits = (most: number) => Array.from({ length: Math.floor(next() * (most + 1)) }, () => pick([..."0123456789abcdefABCDEF"])).join("");
  const words: string[] = [];
  for (let i = 0; i < 1600; i += 1) {
    const whole = next() < 0.05 ? hexDigits(320) : hexDigits(18);
    const fraction = next() < 0.6 ? `.${hexDigits(18)}` : "";
    if (whole === "" && fraction.length < 2) continue;
    const power = next() < 0.85 ? `p${pick(["", "+", "-"])}${Math.floor(next() * 2300) - 1150}` : "";
    words.push(`${pick(["", "+", "-"])}${pick(["0x", "0X"])}${whole}${fraction}${power}`);
  }
  for (let i = 0; i < 300; i += 1) {
    // The last of 53 bits, a tie and just past it, at every height.
    const tail = pick(["8", "80000000001", "7ffffffff", "18", "28", "f8"]);
    words.push(`0x1.${hexDigits(12).padEnd(12, "0")}${tail}p${Math.floor(next() * 2200) - 1100}`);
  }
  for (let i = 0; i < 500; i += 1) {
    const digits = `${Math.floor(next() * 10)}.${Math.floor(next() * 1e15)}`;
    words.push(`${pick(["", "-", "+"])}${digits}e${pick(["", "+", "-"])}${pick([Math.floor(next() * 340), 300 + Math.floor(next() * 30), 320 + Math.floor(next() * 10)])}`);
  }
  words.push("1 ", " 1 ", "1 x", "1\0", "1\0x", "1 \0x", "\0", "0b1", "0o1", "0x", "0x ", "1_0", " inf ", "infinit", "+1", "--1", "1e400", "-1e400", "1e-400");
  words.push(" 1", "\t2", " 0x1p0", "  ", "", "(", "inf", "-INF", "Infinity", "nan", "-nan", "0b10", "0o7", "1e", "0x1p", "0x.p1");
  return words;
})();

test("every score a script of the stand-in compares as a number is read as Redis writes one (review of #6020, 1)", () => {
  const lines = readFileSync("lib/redis-memory.ts", "utf8").split("\n");
  const at = lines.flatMap((line, i) => (/(run|call)\(\["ZSCORE", /.test(line) ? [i] : []));
  assert.ok(at.length >= 20, `${at.length} readings`);
  const wrong = at.filter((i) => !lines[i].includes("sameNumber(") && /Number\([^()]*(\([^()]*\)[^()]*)*\) [!=]== Number\(/.test(lines.slice(i, i + 2).join("\n")));
  assert.deepEqual(wrong.map((i) => lines[i].trim()), []);
});

test("a very long number that is none is refused as fast as it is read (review of #6020, 2)", () => {
  const store = new MemoryRedis();
  const began = performance.now();
  for (const word of [`${"9".repeat(400_000)}x`, `${"9".repeat(400_000)}.${"9".repeat(400_000)}x`, `.${"9".repeat(400_000)}x`]) {
    assert.throws(() => store.run(["ZADD", "k", word, "m"]), { message: FLOAT });
  }
  assert.ok(performance.now() - began < 2_000, `${performance.now() - began} ms`);
});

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
    // A seeded sample of words, each read as a score (ZADD, then ZSCORE) and as a bound (ZCOUNT with it at each end, on
    // a set that holds the edges), by the stand-in and by Redis: the same answers (review of #5995, A2 and N2).
    const edges = ["-inf", "-1", "-5e-324", "0", "5e-324", "2.2250738585072014e-308", "1", "1.7976931348623157e308", "inf"];
    const pairs = edges.flatMap((score, at) => [score, `e${at}`]);
    const bounds = new MemoryRedis();
    bounds.run(["ZADD", "edges", ...pairs]);
    await send(["FLUSHALL"]);
    await send(["ZADD", "edges", ...pairs]);
    const grisu: string[] = [];
    for (const word of SAMPLE) {
      const store = new MemoryRedis();
      await send(["DEL", "s"]);
      const there = [await send(["ZADD", "s", word, "m"]), await send(["ZSCORE", "s", "m"]), await send(["ZCOUNT", "edges", word, "+inf"]), await send(["ZCOUNT", "edges", "-inf", `(${word}`])];
      const here = [standIn(store, ["ZADD", "s", word, "m"]), standIn(store, ["ZSCORE", "s", "m"]), standIn(bounds, ["ZCOUNT", "edges", word, "+inf"]), standIn(bounds, ["ZCOUNT", "edges", "-inf", `(${word}`])];
      // And as a script's tonumber() reads it: the place taken back is one whose score is the same number.
      for (const held of ["0", "1", "inf", "-inf", ...(typeof there[1] === "string" ? [there[1]] : [])]) {
        const taken = async (run: (command: string[]) => Promise<Reply> | Reply) => {
          await run(["ZADD", "t", held, "m"]);
          return [await run(["EVAL", SLOT_TAKE, "1", "t", "m", word]), await run(["ZSCORE", "t", "m"])];
        };
        const [byStandIn, byRedis] = [await taken((command) => standIn(store, command)), await taken(send)];
        assert.deepEqual([byStandIn[0], byStandIn[1] === null], [byRedis[0], byRedis[1] === null], `${JSON.stringify(word)} asked of a script, ${held} held`);
      }
      // The score is compared as the double it reads back as: Redis's fpconv_dtoa (Grisu2) can end on a digit one off the
      // shortest nearest one that the stand-in writes, for the same double (issue #6007); every other answer as written.
      const same = typeof here[1] === "string" && typeof there[1] === "string" && here[1] !== there[1] && Number(here[1]) === Number(there[1]);
      if (same) grisu.push(`${there[1]} / ${here[1]}`);
      assert.deepEqual(same ? [here[0], there[1], here[2], here[3]] : here, there, `${JSON.stringify(word)} as a score and as a bound`);
    }
    console.log(`# the sample: ${SAMPLE.length} words; ${grisu.length} scores written with another last digit by Redis: ${grisu.slice(0, 5).join("; ")}`);
    await send(["FLUSHALL"]);
    assert.deepEqual(await pauses(send), PAUSES_READ, "a pause's time and the score it is listed at");
    for (const [score, text] of SCANNED) assert.deepEqual((await scanned(send, score)).slice(0, 2), [text, text], `ZSCAN of a large set, ${score}`);
    for (const word of SAMPLE.filter((_, i) => i % 5 === 0)) {
      const store = new MemoryRedis();
      const both = [await scanned((command) => standIn(store, command), word), await scanned(send, word)].map((seen) => seen.slice(0, 2));
      assert.deepEqual(both[0], both[1], `ZSCAN of a large set, ${JSON.stringify(word)}`);
    }
    assert.deepEqual(await stores(send), STORES.map(([, score]) => score), "a store of several sets");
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
