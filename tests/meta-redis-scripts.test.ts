/**
 * The three Redis scripts of lib/meta-ads.ts, read from the file itself, answer the same on the stand-in
 * (lib/redis-memory.ts) as on Redis (CX-123 rules 24 and 30):
 *
 *   - WRITE_IF_CONNECTED writes only while the connection is exactly the one read;
 *   - CHOOSE_IF_CONNECTED writes the account chosen only while the connection is exactly the one read, and only
 *     with the daily pass's generation moved on in the same script (#5874);
 *   - FINISH_UNLESS_GONE keeps a new connection only while no deletion of that Meta user was confirmed since its
 *     consent flow began (forgetMetaUser's mark).
 *
 * Each refuses a call of the wrong shape (key or argument count, a number that is not one) with -1 before touching
 * anything, as lib/path-atomic.ts does, so a caller's slip is an unknown reply (UnknownReplyError), never a write
 * that Redis would make with an argument too many or that would fail half-way on an expiry Redis refuses.
 *
 * With REDIS_ARITY_SERVER naming a Redis 7 server binary, the same cases are run on a private one (a Unix socket in
 * the temporary directory, no TCP port) and must answer exactly as the stand-in does.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { MemoryRedis } from "@/lib/redis-memory";

const source = readFileSync("lib/meta-ads.ts", "utf8");
/** A script as lib/meta-ads.ts defines it; "" when it does not, which its own test below fails on. */
const script = (name: string): string => source.match(new RegExp(`const ${name} = \`([\\s\\S]*?)\`;`))?.[1] ?? "";
const W = script("WRITE_IF_CONNECTED");
const C = script("CHOOSE_IF_CONNECTED");
// lib/meta-ads.ts NEXT_GENERATION: the lines of C that count the generation on, put into F as they are.
const F = script("FINISH_UNLESS_GONE").replace("${NEXT_GENERATION}", C.slice(C.indexOf("local nextgen"), C.indexOf("local wrote")));

test("lib/meta-ads.ts defines all three scripts", () => {
  assert.match(W, /^-- marktmorgen:meta-if-connected:v1\n/);
  assert.doesNotMatch(F, /\$\{/);
  assert.match(F, /^-- marktmorgen:meta-finish:v3\n/);
  assert.match(C, /^-- marktmorgen:meta-choose:v1\n/);
});

type Arg = string | number;
type Case = { name: string; setup: Arg[][]; run: Arg[]; reply: number | "error"; after: Arg[][]; state: unknown[] };

const IF_SETUP: Arg[][] = [["SET", "c", "S"], ["SET", "r", "old"], ["SET", "l", "old"]];
// The connection, the key written, the key dropped, and whether the key written expires (-1 never, -2 gone).
const IF_STATE: Arg[][] = [["GET", "c"], ["GET", "r"], ["GET", "l"], ["TTL", "r"]];
const untouched = ["S", "old", "old", -1];
const ifCase = (name: string, run: Arg[], reply: number | "error", state: unknown[] = untouched): Case => ({ name, setup: IF_SETUP, run: ["EVAL", W, ...run], reply, after: IF_STATE, state });

// The store's id key holds its ref (lib/live-fence.ts): the store is live (#5010 row 117).
const FIN_SETUP: Arg[][] = [["SET", "read", "r"], ["SET", "live", "ref"], ["SET", "pass", "7"]];
// The connection, the read's record, the store in the connected stores, the store in the person's index, the generation.
const FIN_STATE: Arg[][] = [["GET", "conn"], ["EXISTS", "read"], ["SISMEMBER", "stores", "s1"], ["SISMEMBER", "user", "s1"], ["GET", "pass"]];
const FIN_KEYS = ["conn", "read", "stores", "user", "gone", "live", "erasing", "pass", "lines"];
// The store's fence: its erasing field, "" for a store with an id (a store from before ids passes its statsId), its ref; then
// "1" when the account read is another than before (the lines kept of it go), "0" when not.
const FENCE = ["fld", "", "ref", "0"];
const kept = [null, 1, 0, 0, "7"];
// The same, with each set read by its kind (TYPE), for a key that holds another kind of value.
const FIN_TYPED: Arg[][] = [["GET", "conn"], ["EXISTS", "read"], ["TYPE", "stores"], ["TYPE", "user"], ["GET", "pass"]];
// The same, with the lines kept of the account read before in the generation's place.
const FIN_LINES: Arg[][] = [...FIN_STATE.slice(0, 4), ["GET", "lines"]];
const finCase = (name: string, gone: string | null, run: Arg[], reply: number | "error", state: unknown[] = kept, more: Arg[][] = [], after: Arg[][] = FIN_STATE): Case => ({
  name,
  setup: [...(gone === null ? FIN_SETUP : [...FIN_SETUP, ["SET", "gone", gone]]), ...more],
  run: ["EVAL", F, ...run],
  reply,
  after,
  state,
});

// CHOOSE_IF_CONNECTED (#5874): the connection, the generation, a key dropped; the account chosen and the generation moved together.
const CH_SETUP: Arg[][] = [["SET", "c", "S"], ["SET", "g", "7"], ["SET", "r", "old"]];
const CH_STATE: Arg[][] = [["GET", "c"], ["GET", "g"], ["GET", "r"]];
const chUntouched = ["S", "7", "old"];
const chCase = (name: string, run: Arg[], reply: number | "error", state: unknown[] = chUntouched, setup: Arg[][] = CH_SETUP): Case => ({ name, setup, run: ["EVAL", C, ...run], reply, after: CH_STATE, state });

// Generations held against Redis's own INCR (the test with Redis 7 below): carries, borrows, the 64-bit ends and
// what INCR refuses (a leading zero, "-0", a sign it does not read, spaces, a fraction, an exponent, past 64 bits).
const GEN_VALUES = ["0", "1", "9", "99", "199", "-1", "-10", "-100", "-9223372036854775808", "-9223372036854775807", "9223372036854775806", "9223372036854775807", "-9223372036854775809", "9223372036854775808", "9007199254740992", "18446744073709551616", "00", "-0", "-01", "+1", " 1", "1 ", "", "1.0", "1e3", "abc", "-"];

const CASES: Case[] = [
  chCase("chooses: writes the connection, drops the keys named and moves the generation on", [3, "c", "g", "r", "S", "S2"], 1, ["S2", "8", null]),
  chCase("chooses nothing once the connection is another", [3, "c", "g", "r", "X", "S2"], 0),
  chCase("chooses with no generation yet: it starts at 1", [2, "c", "g", "S", "S2"], 1, ["S2", "1", "old"], [["SET", "c", "S"], ["SET", "r", "old"]]),
  chCase("a generation INCR would refuse is -1, nothing written", [3, "c", "g", "r", "S", "S2"], -1, ["S", "x", "old"], [["SET", "c", "S"], ["SET", "g", "x"], ["SET", "r", "old"]]),
  chCase("a generation with a leading zero is -1, nothing written", [3, "c", "g", "r", "S", "S2"], -1, ["S", "07", "old"], [["SET", "c", "S"], ["SET", "g", "07"], ["SET", "r", "old"]]),
  chCase("a generation of \"-0\" is -1, nothing written", [3, "c", "g", "r", "S", "S2"], -1, ["S", "-0", "old"], [["SET", "c", "S"], ["SET", "g", "-0"], ["SET", "r", "old"]]),
  chCase("a generation past 2^53 moves on exactly (GPT-6.1 Terra on #5877)", [2, "c", "g", "S", "S2"], 1, ["S2", "9007199254740993", "old"], [["SET", "c", "S"], ["SET", "g", "9007199254740992"], ["SET", "r", "old"]]),
  chCase("a generation of 16 digits and more still moves on", [2, "c", "g", "S", "S2"], 1, ["S2", "1000000000000000", "old"], [["SET", "c", "S"], ["SET", "g", "999999999999999"], ["SET", "r", "old"]]),
  chCase("the largest generation INCR can still move on moves on", [2, "c", "g", "S", "S2"], 1, ["S2", "9223372036854775807", "old"], [["SET", "c", "S"], ["SET", "g", "9223372036854775806"], ["SET", "r", "old"]]),
  chCase("the 64-bit largest, where INCR would overflow, is -1, nothing written", [3, "c", "g", "r", "S", "S2"], -1, ["S", "9223372036854775807", "old"], [["SET", "c", "S"], ["SET", "g", "9223372036854775807"], ["SET", "r", "old"]]),
  chCase("a generation past 64 bits is -1, nothing written", [3, "c", "g", "r", "S", "S2"], -1, ["S", "9223372036854775808", "old"], [["SET", "c", "S"], ["SET", "g", "9223372036854775808"], ["SET", "r", "old"]]),
  chCase("the 64-bit smallest moves on", [2, "c", "g", "S", "S2"], 1, ["S2", "-9223372036854775807", "old"], [["SET", "c", "S"], ["SET", "g", "-9223372036854775808"], ["SET", "r", "old"]]),
  chCase("below the 64-bit smallest is -1, nothing written", [3, "c", "g", "r", "S", "S2"], -1, ["S", "-9223372036854775809", "old"], [["SET", "c", "S"], ["SET", "g", "-9223372036854775809"], ["SET", "r", "old"]]),
  chCase("a generation of 20 digits is -1, nothing written", [3, "c", "g", "r", "S", "S2"], -1, ["S", "12345678901234567890", "old"], [["SET", "c", "S"], ["SET", "g", "12345678901234567890"], ["SET", "r", "old"]]),
  chCase("a negative generation moves on", [2, "c", "g", "S", "S2"], 1, ["S2", "-4", "old"], [["SET", "c", "S"], ["SET", "g", "-5"], ["SET", "r", "old"]]),
  // Read by its kind (TYPE): GET on a hash is itself an error.
  { ...chCase("a generation of another kind is -1 (read under pcall), nothing written", [3, "c", "g", "r", "S", "S2"], -1, ["S", "hash", "old"], [["SET", "c", "S"], ["HSET", "g", "f", "1"], ["SET", "r", "old"]]), after: [["GET", "c"], ["TYPE", "g"], ["GET", "r"]] },
  // The connection is touched only by the MSET that chooses: a generation INCR would refuse keeps its time to live
  // (GPT-6.1 Terra on #5890).
  { ...chCase("a generation INCR refuses leaves the connection's time to live", [3, "c", "g", "r", "S", "S2"], -1, ["S", "x", "ttl"], [["SET", "c", "S", "EX", 120], ["SET", "g", "x"], ["SET", "r", "old"]]), after: [["GET", "c"], ["GET", "g"], ["TTL", "c"]] },
  chCase("a connection no longer the one read is 0 before the generation is touched, even one INCR refuses", [3, "c", "g", "r", "X", "S2"], 0, ["S", "x", "old"], [["SET", "c", "S"], ["SET", "g", "x"], ["SET", "r", "old"]]),
  chCase("a single key is refused", [1, "c", "S", "S2"], -1),
  chCase("an argument too many is refused", [3, "c", "g", "r", "S", "S2", "extra"], -1),
  chCase("an argument too few is refused", [3, "c", "g", "r", "S"], -1),
  ifCase("writes with an expiry while the connection is the one read", [2, "c", "r", "S", "new", 60], 1, ["S", "new", "old", "ttl"]),
  ifCase("writes nothing once the connection is another", [2, "c", "r", "X", "new", 60], 0),
  ifCase("writes the connection itself and drops the keys named", [4, "c", "c", "r", "l", "S", "S2", 0], 1, ["S2", null, null, -2]),
  ifCase("\"0\" keeps it with no expiry", [2, "c", "r", "S", "new", 0], 1, ["S", "new", "old", -1]),
  ifCase("an expiry of -1 is refused before anything is written", [2, "c", "r", "S", "new", -1], -1),
  ifCase("an expiry that is not a whole number is refused", [2, "c", "r", "S", "new", "1.5"], -1),
  ifCase("an expiry that is not a number is refused", [2, "c", "r", "S", "new", "soon"], -1),
  ifCase("an empty expiry is refused", [2, "c", "r", "S", "new", ""], -1),
  ifCase("an expiry with a leading zero is refused", [2, "c", "r", "S", "new", "060"], -1),
  ifCase("an expiry longer than nine digits is refused", [2, "c", "r", "S", "new", "1000000000"], -1),
  ifCase("an argument too many is refused, not written", [2, "c", "r", "S", "new", 60, "extra"], -1),
  ifCase("an argument too few is refused", [2, "c", "r", "S", "new"], -1),
  ifCase("a single key is refused", [1, "c", "S", "new", 60], -1),
  ifCase("more keys than arguments is Redis's own error", [9, "c", "r", "S"], "error"),
  // Redis reads the key count as a whole number written the plain way (Claude 2 on #3322, Redis 7.0.15): a leading
  // zero, "-0" or a sign is its own error before the script runs, so the stand-in refuses them too.
  ifCase("a key count with a leading zero is Redis's own error", ["02", "c", "r", "S", "new", 60], "error"),
  ifCase("a key count of -0 is Redis's own error", ["-0", "c", "r", "S", "new", 60], "error"),
  ifCase("a key count with a plus sign is Redis's own error", ["+2", "c", "r", "S", "new", 60], "error"),
  finCase("keeps the connection when no deletion was confirmed", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 1, ["J", 0, 1, 1, "8"]),
  finCase("keeps it when the deletion is older than the flow", "1000", [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 1, ["J", 0, 1, 1, "8"]),
  finCase("keeps nothing when the deletion is at the flow's start", "1001", [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 0),
  finCase("keeps nothing when the deletion is after the flow's start", "2000", [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 0),
  finCase("keeps nothing when the mark does not read as a time", "soon", [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 0),
  finCase("a start of 0 is refused", null, [9, ...FIN_KEYS, "J", 0, "s1", ...FENCE], -1),
  finCase("a negative start is refused", null, [9, ...FIN_KEYS, "J", -5, "s1", ...FENCE], -1),
  finCase("a start that is not a whole number is refused", null, [9, ...FIN_KEYS, "J", "1.5", "s1", ...FENCE], -1),
  finCase("a start longer than sixteen digits is refused", null, [9, ...FIN_KEYS, "J", "12345678901234567", "s1", ...FENCE], -1),
  finCase("an empty store is refused", null, [9, ...FIN_KEYS, "J", 1001, "", ...FENCE], -1),
  finCase("a key too few is refused", null, [8, ...FIN_KEYS.slice(0, 8), "J", 1001, "s1", ...FENCE], -1),
  finCase("a key too many is refused", null, [10, ...FIN_KEYS, "more", "J", 1001, "s1", ...FENCE], -1),
  finCase("an argument too many is refused", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE, "extra"], -1),
  finCase("an argument too few is refused", null, [9, ...FIN_KEYS, "J", 1001, "s1", "fld", "", "ref"], -1),
  finCase("a key count with a leading zero is Redis's own error", null, ["09", ...FIN_KEYS, "J", 1001, "s1", ...FENCE], "error"),
  finCase("keeps it when both sets already hold another store", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 1, ["J", 0, 1, 1, "8"], [["SADD", "stores", "s0"], ["SADD", "user", "s0"]]),
  // The store's fence (#5010 row 117, Codex L-20261119-2124): an OAuth answer that comes back after the store's erasure
  // began, or after it is gone or moved, keeps nothing, before the Meta user's mark is even read.
  finCase("keeps nothing when the store's erasure has begun", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 2, [null, 1, 0, 0, "7"], [["HSET", "erasing", "fld", "1700000000000"]]),
  finCase("keeps nothing when the store is gone", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 2, [null, 1, 0, 0, "7"], [["DEL", "live"]]),
  finCase("keeps nothing when the store's id key moved to another ref", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 2, [null, 1, 0, 0, "7"], [["SET", "live", "other"]]),
  finCase("the store's fence comes before the Meta user's mark", "2000", [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 2, [null, 1, 0, 0, "7"], [["DEL", "live"]]),
  finCase("a store from before ids: kept while its record carries its statsId", null, [9, ...FIN_KEYS, "J", 1001, "s1", "fld", "st1", "owner@example.com", "0"], 1, ["J", 0, 1, 1, "8"], [["SET", "live", JSON.stringify({ statsId: "st1" })]]),
  finCase("a store from before ids: nothing when its record is another store's", null, [9, ...FIN_KEYS, "J", 1001, "s1", "fld", "st1", "owner@example.com", "0"], 2, [null, 1, 0, 0, "7"], [["SET", "live", JSON.stringify({ statsId: "st2" })]]),
  finCase("a store from before ids: a record that does not read is unknown", null, [9, ...FIN_KEYS, "J", 1001, "s1", "fld", "st1", "owner@example.com", "0"], -2, [null, 1, 0, 0, "7"], [["SET", "live", "{not json"]]),
  finCase("an empty erasing field is refused", null, [9, ...FIN_KEYS, "J", 1001, "s1", "", "", "ref", "0"], -1),
  finCase("an empty ref is refused", null, [9, ...FIN_KEYS, "J", 1001, "s1", "fld", "", "", "0"], -1),
  // The lines kept of an account no longer read go in the write that keeps the connection, and only then.
  finCase("another account: the old one's lines go with the write", null, [9, ...FIN_KEYS, "J", 1001, "s1", "fld", "", "ref", "1"], 1, ["J", 0, 1, 1, null], [["SET", "lines", "old"]], FIN_LINES),
  finCase("the same account: its lines stay", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 1, ["J", 0, 1, 1, "old"], [["SET", "lines", "old"]], FIN_LINES),
  finCase("another account, and nothing kept: its lines stay", "2000", [9, ...FIN_KEYS, "J", 1001, "s1", "fld", "", "ref", "1"], 0, [null, 1, 0, 0, "old"], [["SET", "lines", "old"]], FIN_LINES),
  finCase("whether the account changed is \"0\" or \"1\", or refused", null, [9, ...FIN_KEYS, "J", 1001, "s1", "fld", "", "ref", ""], -1),
  // The daily pass's generation moves on in the write that keeps the connection (#5883), counted as CHOOSE_IF_CONNECTED counts it.
  finCase("keeps it with no generation yet: it starts at 1", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 1, ["J", 0, 1, 1, "1"], [["DEL", "pass"]]),
  finCase("a generation INCR would refuse is -1, nothing written", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], -1, [null, 1, 0, 0, "x"], [["SET", "pass", "x"]]),
  finCase("the 64-bit largest, where INCR would overflow, is -1, nothing written", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], -1, [null, 1, 0, 0, "9223372036854775807"], [["SET", "pass", "9223372036854775807"]]),
  finCase("a generation of another kind is -1, nothing written", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], -1, [null, 1, "none", "none", "hash"], [["DEL", "pass"], ["HSET", "pass", "f", "1"]], [...FIN_TYPED.slice(0, 4), ["TYPE", "pass"]]),
  finCase("a refused flow never moves the generation", "2000", [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], 0),
  // A set key holding another kind of value (Claude 2 on #3322): Redis does not undo a script that stops half-way, so
  // the connection must not be written before a SADD that would fail; nothing is written, and the error is Redis's.
  // Read with TYPE, since SISMEMBER on such a key is an error itself.
  finCase("keeps nothing when the person's index holds another kind of value", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], "error", [null, 1, "none", "string", "7"], [["SET", "user", "x"]], FIN_TYPED),
  finCase("keeps nothing when the connected stores hold another kind of value", null, [9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE], "error", [null, 1, "string", "none", "7"], [["SET", "stores", "x"]], FIN_TYPED),
];

function onStandIn(c: Case): { reply: unknown; state: unknown[] } {
  const store = new MemoryRedis();
  for (const command of c.setup) store.run(command);
  let reply: unknown;
  try {
    reply = store.run(c.run);
  } catch {
    reply = "error";
  }
  const state = c.after.map((command) => store.run(command));
  return { reply, state: state.map((v, i) => (c.after[i][0] === "TTL" && typeof v === "number" && v > 0 ? "ttl" : v)) };
}

// What a choice is billed (GPT-6.1 Terra on #5890): Upstash counts each call inside a script. CHOOSE_IF_CONNECTED
// makes, for the connection, the generation and two keys dropped, five (GET, GET, MSET and two DEL), as many as the
// write it replaced (GET, SET and two DEL) and the separate INCR after it; one more would raise every account switch.
test("CHOOSE_IF_CONNECTED calls Redis no more than the write and the INCR it replaced", () => {
  assert.equal((C.match(/redis\.p?call\(/g) ?? []).length, 4, "four calls in the script: GET, GET, MSET, and DEL in its loop");
  assert.match(C, /local gen = redis\.pcall\("GET", KEYS\[2\]\)\nif type\(gen\) == "table" then return -1 end\n/);
  // One write for the account and the generation, applied whole or refused whole, and nothing undone afterwards
  // (GPT-6.1 Terra on #5890 and #5902): no INCR, no SET of its own, no DECR, no ACL check to lean on.
  assert.match(C, /local wrote = redis\.pcall\("MSET", KEYS\[1\], ARGV\[2\], KEYS\[2\], nextgen\)\nif type\(wrote\) == "table" and wrote\.err then return -1 end\n/);
  assert.doesNotMatch(C, /"INCR"|"SET"|"DECR"|acl_check_cmd/);
  assert.match(C, /for i = 3, #KEYS do redis\.call\("DEL", KEYS\[i\]\) end/);
  assert.ok(C.indexOf('redis.pcall("MSET"') < C.indexOf('redis.call("DEL"'), "the keys are dropped only after the choice is written");
  const store = new MemoryRedis();
  for (const command of [["SET", "c", "S"], ["SET", "g", "7"], ["SET", "r", "old"], ["SET", "l", "old"]]) store.run(command);
  const before = store.scriptCalls;
  assert.equal(store.run(["EVAL", C, 4, "c", "g", "r", "l", "S", "S2"]), 1);
  assert.equal(store.scriptCalls - before, 5, "the stand-in bills five calls, as Redis makes them");
});

test("FINISH_UNLESS_GONE calls Redis as many times as the script and the separate INCR it replaced", () => {
  const store = new MemoryRedis();
  for (const command of FIN_SETUP) store.run(command);
  const before = store.scriptCalls;
  assert.equal(store.run(["EVAL", F, 9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE]), 1);
  // HGET, GET and GET, two TYPE, then GET and MSET in place of SET and the INCR after it, DEL and two SADD.
  assert.equal(store.scriptCalls - before, 10);
  assert.equal((F.match(/redis\.p?call\(/g) ?? []).length, 11, "eleven in the script: one GET is of the other branch, TYPE is in a loop of two, and the last DEL is for another account");
  // Another account: the DEL of its lines, a command of its own after the script until now, is one more in it.
  const again = store.scriptCalls;
  assert.equal(store.run(["EVAL", F, 9, ...FIN_KEYS, "J2", 1001, "s1", "fld", "", "ref", "1"]), 1);
  assert.equal(store.scriptCalls - again, 11);
});

for (const c of CASES) {
  test(`stand-in: ${c.name}`, () => {
    const got = onStandIn(c);
    assert.equal(got.reply, c.reply);
    assert.deepEqual(got.state, c.state);
  });
}

/** One RESP reply off the front of `buffer`, with what is left; null while it is not all there. */
function parse(buffer: Buffer): { value: unknown; rest: Buffer } | null {
  const end = buffer.indexOf("\r\n");
  if (end < 0) return null;
  const kind = String.fromCharCode(buffer[0]);
  const line = buffer.subarray(1, end).toString("utf8");
  const rest = buffer.subarray(end + 2);
  if (kind === "+") return { value: line, rest };
  if (kind === "-") return { value: { error: line }, rest };
  if (kind === ":") return { value: Number(line), rest };
  if (kind === "$") {
    const size = Number(line);
    if (size < 0) return { value: null, rest };
    if (rest.length < size + 2) return null;
    return { value: rest.subarray(0, size).toString("utf8"), rest: rest.subarray(size + 2) };
  }
  if (kind === "*") {
    const count = Number(line);
    if (count < 0) return { value: null, rest };
    const items: unknown[] = [];
    let left = rest;
    for (let i = 0; i < count; i++) {
      const item = parse(left);
      if (!item) return null;
      items.push(item.value);
      left = item.rest;
    }
    return { value: items, rest: left };
  }
  throw new Error(`unknown RESP reply ${kind}`);
}

function client(socket: Socket): (command: Arg[]) => Promise<unknown> {
  let buffer: Buffer = Buffer.alloc(0);
  const waiting: ((value: unknown) => void)[] = [];
  socket.on("data", (chunk: Buffer) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (let next = parse(buffer); next && waiting.length; next = parse(buffer)) {
      buffer = next.rest;
      waiting.shift()!(next.value);
    }
  });
  return (command) =>
    new Promise((resolve) => {
      waiting.push(resolve);
      socket.write(`*${command.length}\r\n${command.map((value) => `$${Buffer.byteLength(String(value))}\r\n${String(value)}\r\n`).join("")}`);
    });
}

test("Redis 7 answers every case exactly as the stand-in does", { skip: !process.env.REDIS_ARITY_SERVER }, async () => {
  const binary = process.env.REDIS_ARITY_SERVER!;
  const version = spawnSync(binary, ["--version"], { encoding: "utf8" });
  assert.equal(version.status, 0);
  assert.match(version.stdout, /Redis server v=7\./);
  const dir = mkdtempSync(join(tmpdir(), "meta-redis-"));
  const path = join(dir, "redis.sock");
  const child = spawn(binary, ["--port", "0", "--unixsocket", path, "--unixsocketperm", "700", "--dir", dir, "--save", "", "--appendonly", "no"], { stdio: ["ignore", "pipe", "pipe"] });
  const closed = once(child, "close");
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(Error("Redis did not report readiness")), 5000);
      child.once("error", (error) => { clearTimeout(timer); reject(error); });
      child.once("exit", () => { clearTimeout(timer); reject(Error("Redis exited before readiness")); });
      child.stdout.on("data", (chunk) => { if (/ready to accept connections/i.test(String(chunk))) { clearTimeout(timer); resolve(); } });
    });
    const socket = createConnection({ path });
    await once(socket, "connect");
    const send = client(socket);
    try {
      for (const c of CASES) {
        assert.equal(await send(["FLUSHALL"]), "OK");
        for (const command of c.setup) await send(command);
        const raw = await send(c.run);
        const reply = raw && typeof raw === "object" && "error" in raw ? "error" : raw;
        const state: unknown[] = [];
        for (const command of c.after) {
          const v = await send(command);
          state.push(command[0] === "TTL" && typeof v === "number" && v > 0 ? "ttl" : v);
        }
        const standIn = onStandIn(c);
        assert.deepEqual({ reply, state }, { reply: c.reply, state: c.state }, `Redis: ${c.name} (${JSON.stringify(raw)})`);
        assert.deepEqual(standIn, { reply, state }, `stand-in and Redis: ${c.name}`);
      }
      // The script counts the generation on its own digits (#5902's replacement): for each value, it moves on exactly
      // where Redis's own INCR does, to the same number, and refuses, with nothing changed, exactly where INCR does.
      for (const value of GEN_VALUES) {
        assert.equal(await send(["FLUSHALL"]), "OK");
        assert.equal(await send(["SET", "n", value]), "OK");
        const incr = await send(["INCR", "n"]);
        const refused = incr !== null && typeof incr === "object" && "error" in incr;
        // Read back as text: the reply's integer goes through a JavaScript number here, exact only to 2^53.
        const moved = refused ? null : await send(["GET", "n"]);
        for (const command of [["SET", "c", "S"], ["SET", "g", value], ["SET", "r", "old"]]) await send(command);
        const choice = await send(["EVAL", C, 3, "c", "g", "r", "S", "S2"]);
        const state = [await send(["GET", "c"]), await send(["GET", "g"]), await send(["GET", "r"])];
        const expected = refused ? { choice: -1, state: ["S", value, "old"] } : { choice: 1, state: ["S2", moved, null] };
        assert.deepEqual({ choice, state }, expected, `the choice counts ${JSON.stringify(value)} as INCR does (${JSON.stringify(incr)})`);
        const standIn = onStandIn(chCase(`generation ${JSON.stringify(value)}`, [3, "c", "g", "r", "S", "S2"], expected.choice, expected.state, [["SET", "c", "S"], ["SET", "g", value], ["SET", "r", "old"]]));
        assert.deepEqual(standIn, { reply: expected.choice, state: expected.state }, `stand-in and Redis count ${JSON.stringify(value)} alike`);
      }
      // A write the credential may not make (GPT-6.1 Terra on #5890 and #5902, Gemini 4 Neon on #5902): run by a
      // user whose rights leave out MSET, the choice is -1 with the generation, the connection, its time to live and the
      // key dropped as they were, since the one write is refused whole before it runs.
      assert.equal(await send(["FLUSHALL"]), "OK");
      for (const command of CH_SETUP) await send(command);
      assert.equal(await send(["EXPIRE", "c", 120]), 1);
      assert.equal(await send(["ACL", "SETUSER", "nomset", "on", "nopass", "~*", "+@all", "-mset"]), "OK");
      const other = createConnection({ path });
      await once(other, "connect");
      try {
        const asNoMset = client(other);
        assert.equal(await asNoMset(["AUTH", "nomset", "any"]), "OK");
        assert.equal(await asNoMset(["EVAL", C, 3, "c", "g", "r", "S", "S2"]), -1, "a refused MSET is -1");
      } finally {
        other.end();
      }
      const after: unknown[] = [];
      for (const command of CH_STATE) after.push(await send(command));
      assert.deepEqual(after, chUntouched, "a refused MSET leaves the generation, the connection and the key dropped as they were");
      const ttl = await send(["TTL", "c"]);
      assert.ok(typeof ttl === "number" && ttl > 0 && ttl <= 120, `a SET refused leaves the connection's time to live (${JSON.stringify(ttl)})`);
      // An ACL that allows only some commands, INCR, SET and DECR among them and not MSET (GPT-6.1 Terra on #5902, whose
      // -@all +eval +get +incr left the generation moved by two refused choices): -1 twice, nothing moved.
      assert.equal(await send(["FLUSHALL"]), "OK");
      for (const command of CH_SETUP) await send(command);
      assert.equal(await send(["ACL", "SETUSER", "onlyincr", "on", "nopass", "~*", "-@all", "+eval", "+get", "+incr", "+set", "+decr", "+del", "+auth"]), "OK");
      const third = createConnection({ path });
      await once(third, "connect");
      try {
        const asOnlyIncr = client(third);
        assert.equal(await asOnlyIncr(["AUTH", "onlyincr", "any"]), "OK");
        assert.equal(await asOnlyIncr(["EVAL", C, 3, "c", "g", "r", "S", "S2"]), -1, "a choice whose MSET is refused is -1");
        assert.equal(await asOnlyIncr(["EVAL", C, 3, "c", "g", "r", "S", "S2"]), -1, "and again");
      } finally {
        third.end();
      }
      const afterOnly: unknown[] = [];
      for (const command of CH_STATE) afterOnly.push(await send(command));
      assert.deepEqual(afterOnly, chUntouched, "two refused choices leave the generation, the connection and the key dropped as they were");
      // A full memory (Gemini 4 Neon on #5890): with maxmemory below what is used and no eviction, Redis refuses the
      // script's first write, MSET, and the choice is -1 with nothing changed.
      assert.equal(await send(["FLUSHALL"]), "OK");
      for (const command of CH_SETUP) await send(command);
      assert.equal(await send(["CONFIG", "SET", "maxmemory-policy", "noeviction"]), "OK");
      assert.equal(await send(["CONFIG", "SET", "maxmemory", "1"]), "OK");
      let full: unknown;
      try {
        full = await send(["EVAL", C, 3, "c", "g", "r", "S", "S2"]);
      } finally {
        assert.equal(await send(["CONFIG", "SET", "maxmemory", "0"]), "OK");
      }
      assert.equal(full, -1, `a full memory is -1 (${JSON.stringify(full)})`);
      const afterFull: unknown[] = [];
      for (const command of CH_STATE) afterFull.push(await send(command));
      assert.deepEqual(afterFull, chUntouched, "a full memory leaves the generation, the connection and the key dropped as they were");
      // The same two refusals of the one write that keeps a new connection (#5883): -1, and nothing it touches changed.
      const finish = ["EVAL", F, 9, ...FIN_KEYS, "J", 1001, "s1", ...FENCE];
      const finUntouched = [null, 1, 0, 0, "7"];
      for (const how of ["an MSET not allowed", "a full memory"]) {
        assert.equal(await send(["FLUSHALL"]), "OK");
        for (const command of FIN_SETUP) await send(command);
        let refused: unknown;
        if (how === "a full memory") {
          assert.equal(await send(["CONFIG", "SET", "maxmemory", "1"]), "OK");
          try {
            refused = await send(finish);
          } finally {
            assert.equal(await send(["CONFIG", "SET", "maxmemory", "0"]), "OK");
          }
        } else {
          const fourth = createConnection({ path });
          await once(fourth, "connect");
          try {
            const asNoMset = client(fourth);
            assert.equal(await asNoMset(["AUTH", "nomset", "any"]), "OK");
            refused = await asNoMset(finish);
          } finally {
            fourth.end();
          }
        }
        assert.equal(refused, -1, `${how} is -1 (${JSON.stringify(refused)})`);
        const kept: unknown[] = [];
        for (const command of FIN_STATE) kept.push(await send(command));
        assert.deepEqual(kept, finUntouched, `${how} keeps no connection and leaves the last read and the generation`);
      }
    } finally {
      socket.end();
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
});
