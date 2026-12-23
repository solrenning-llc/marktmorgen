/**
 * The Redis script of lib/meet-connect.ts, read from the file itself, answers the same on the stand-in
 * (lib/redis-memory.ts) as on Redis (CX-123 rules 24 and 30): KEEP_UNLESS_GONE keeps a store's new meeting
 * connection, indexed first, only while the renewal lock is the writer's and no deletion of that account was
 * confirmed since its consent flow began (forgetUser's mark), and only while the store itself is live and not being
 * erased (#5229).
 *
 * It refuses a call of the wrong shape (key or argument count, a cutoff that is not a time, an empty token,
 * connection or store) with -1 before touching anything, so a caller's slip is an unknown reply
 * (UnknownReplyError), never a connection kept. An index of another type is Redis's own error, with no connection
 * kept outside it.
 *
 * With REDIS_ARITY_SERVER naming a Redis 7 server binary, the same cases are run on a private one (a Unix socket in
 * the temporary directory, no TCP port) and must answer exactly as the stand-in does. The harness is the one of
 * tests/meta-redis-scripts.test.ts (#3322).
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

const source = readFileSync("lib/meet-connect.ts", "utf8");
/** The script as lib/meet-connect.ts defines it; "" when it does not, which its own test below fails on. */
const K = source.match(/const KEEP_UNLESS_GONE = `([\s\S]*?)`;/)?.[1] ?? "";

/** forgetUser's mark that never goes down (MARK_GONE, Claude 3's LEVE on #5368); "" when it is not defined. */
const G = source.match(/const MARK_GONE = `([\s\S]*?)`;/)?.[1] ?? "";

/** The record's and the store list's fenced writes (#5230); "" when they are not defined. */
const R = readFileSync("lib/meet-records.ts", "utf8").match(/const MEET_RECORD_IF_LIVE = `([\s\S]*?)`;/)?.[1] ?? "";
const L = readFileSync("lib/meet-links.ts", "utf8").match(/const MEET_STORE_IF_LIVE = `([\s\S]*?)`;/)?.[1] ?? "";

test("the record's and the list's scripts are defined", () => {
  assert.match(R, /^-- marktmorgen:meet-record-live:v1\n/);
  assert.match(L, /^-- marktmorgen:meet-store-live:v1\n/);
});

test("lib/meet-connect.ts defines the script", () => {
  assert.match(K, /^-- marktmorgen:meet-keep:v2\n/);
});

test("lib/meet-connect.ts defines the mark's script", () => {
  assert.match(G, /^-- marktmorgen:meet-gone:v1\n/);
});

type Arg = string | number;
/** A reply, "error" for any error of Redis's, or the error's exact text where the text is what the case holds. */
type Reply = number | "error" | { error: string };
type Case = { name: string; setup: Arg[][]; run: Arg[]; reply: Reply; after: Arg[][]; state: unknown[] };

const KEYS = ["lock", "conn", "idx", "gone", "live", "erasing"];
// The store with an id: its field in the erasing hash, no statsId to compare, and the ref its id key holds.
const STORE: Arg[] = ["field", "", "ref"];
// The connection, the index's type (a set only once the store was added to it), and the lock (never touched by the script).
const STATE: Arg[][] = [["GET", "conn"], ["TYPE", "idx"], ["GET", "lock"]];
const nothing = [null, "none", "T"];
const kept = ["J", "set", "T"];
const keep = (name: string, setup: Arg[][], run: Arg[], reply: Reply, state: unknown[] = nothing): Case => ({
  name,
  setup: [["SET", "lock", "T"], ["SET", "live", "ref"], ...setup],
  run: ["EVAL", K, ...run],
  reply,
  after: STATE,
  state,
});
const call = (cutoff: Arg = 1001, store: Arg = "s1", token: Arg = "T", connection: Arg = "J", fence: Arg[] = STORE): Arg[] => [6, ...KEYS, token, connection, cutoff, store, ...fence];

const OUT_OF_RANGE = "ERR value is not an integer or out of range";
const TOO_MANY = "ERR Number of keys can't be greater than number of args";

const CASES: Case[] = [
  keep("keeps and indexes the connection while the lock is ours and no deletion was confirmed", [], call(), 1, kept),
  keep("keeps nothing once the lock is another's", [["SET", "lock", "X"]], call(), 0, [null, "none", "X"]),
  keep("keeps nothing once the lock is gone", [["DEL", "lock"]], call(), 0, [null, "none", null]),
  keep("keeps it when the deletion is older than the flow", [["SET", "gone", "1000"]], call(), 1, kept),
  keep("keeps nothing when the deletion is at the flow's start", [["SET", "gone", "1001"]], call(), 2),
  keep("keeps nothing when the deletion is after the flow's start", [["SET", "gone", "2000"]], call(), 2),
  keep("keeps nothing when the mark does not read as a time", [["SET", "gone", "soon"]], call(), 2),
  keep("keeps nothing when the mark is empty", [["SET", "gone", ""]], call(), 2),
  keep("keeps nothing when the mark is longer than sixteen digits", [["SET", "gone", "12345678901234567"]], call(), 2),
  keep("an index of another type is Redis's error, with no connection kept outside it", [["SET", "idx", "text"]], call(), "error", [null, "string", "T"]),
  keep("a cutoff of 0 is refused", [], call(0), -1),
  keep("a negative cutoff is refused", [], call(-5), -1),
  keep("a cutoff that is not a whole number is refused", [], call("1.5"), -1),
  keep("a cutoff with a leading zero is refused", [], call("01001"), -1),
  keep("a cutoff longer than sixteen digits is refused", [], call("12345678901234567"), -1),
  keep("an empty store is refused", [], call(1001, ""), -1),
  keep("an empty token is refused", [], call(1001, "s1", ""), -1),
  keep("an empty connection is refused", [], call(1001, "s1", "T", ""), -1),
  keep("a key too few is refused", [], [5, ...KEYS.slice(0, 5), "T", "J", 1001, "s1", ...STORE], -1),
  keep("a key too many is refused", [], [7, ...KEYS, "more", "T", "J", 1001, "s1", ...STORE], -1),
  keep("an argument too many is refused", [], [...call(), "extra"], -1),
  keep("an argument too few is refused", [], call().slice(0, -1), -1),
  keep("a key count with a leading zero is Redis's own error", [], ["06", ...KEYS, "T", "J", 1001, "s1"], { error: OUT_OF_RANGE }),
  keep("a negative key count is Redis's own error", [], [-1, ...KEYS, "T", "J", 1001, "s1"], { error: "ERR Number of keys can't be negative" }),
  keep("more keys than arguments is Redis's own error", [], [9, ...KEYS, "T"], { error: TOO_MANY }),
  // A count past 64 bits is not read as a number at all (Codex X6 on #3333, LOW): Redis answers out of range, not
  // more keys than arguments, however many digits it has. The largest count within 64 bits is still read.
  keep("a twenty-digit key count is out of range, as Redis says", [], ["99999999999999999999", ...KEYS, "T", "J", 1001, "s1"], { error: OUT_OF_RANGE }),
  keep("a key count one past 64 bits is out of range", [], ["9223372036854775808", ...KEYS, "T", "J", 1001, "s1"], { error: OUT_OF_RANGE }),
  keep("a negative key count one past 64 bits is out of range", [], ["-9223372036854775809", ...KEYS, "T", "J", 1001, "s1"], { error: OUT_OF_RANGE }),
  keep("the largest key count within 64 bits is more keys than arguments", [], ["9223372036854775807", ...KEYS, "T", "J", 1001, "s1"], { error: TOO_MANY }),
  // The store's own fence (lib/live-fence.ts), read in the same step (#5229).
  keep("keeps nothing for a store being erased", [["HSET", "erasing", "field", "1"]], call(), 3),
  keep("keeps it while only another store is being erased", [["HSET", "erasing", "other", "1"]], call(), 1, kept),
  keep("keeps nothing once the store's id key is gone", [["DEL", "live"]], call(), 3),
  keep("keeps nothing once the id key holds another ref", [["SET", "live", "moved"]], call(), 3),
  keep("a lost lock is said before the store", [["SET", "lock", "X"], ["DEL", "live"]], call(), 0, [null, "none", "X"]),
  keep("a store from before ids is kept while its record carries its statsId", [["SET", "live", '{"statsId":"s1"}']], call(1001, "s1", "T", "J", ["field", "s1", "ref"]), 1, kept),
  keep("keeps nothing once that record is the owner's next store", [["SET", "live", '{"statsId":"s2"}']], call(1001, "s1", "T", "J", ["field", "s1", "ref"]), 3),
  keep("keeps nothing once that record is gone", [["DEL", "live"]], call(1001, "s1", "T", "J", ["field", "s1", "ref"]), 3),
  keep("a record that does not parse is unknown", [["SET", "live", "{"]], call(1001, "s1", "T", "J", ["field", "s1", "ref"]), -2),
  keep("a record that is not an object is unknown", [["SET", "live", "7"]], call(1001, "s1", "T", "J", ["field", "s1", "ref"]), -2),
  keep("an empty erasing field is refused", [], call(1001, "s1", "T", "J", ["", "", "ref"]), -1),
  keep("an empty ref is refused", [], call(1001, "s1", "T", "J", ["field", "", ""]), -1),
];

// MARK_GONE: the mark's value and whether it expires, after the call.
const MARK_STATE: Arg[][] = [["GET", "gone"], ["TTL", "gone"]];
const mark = (name: string, setup: Arg[][], run: Arg[], reply: Reply, state: unknown[]): Case => ({ name, setup, run: ["EVAL", G, ...run], reply, after: MARK_STATE, state });
const marking = (at: Arg = 1500, seconds: Arg = 86400): Arg[] => [1, "gone", at, seconds];
CASES.push(
  mark("marks an account with no mark yet", [], marking(), 1, ["1500", "ttl"]),
  mark("raises an older mark", [["SET", "gone", "1000"]], marking(), 1, ["1500", "ttl"]),
  mark("never lowers a newer mark, and renews its expiry", [["SET", "gone", "2000"]], marking(), 2, ["2000", "ttl"]),
  mark("keeps a mark at the same time", [["SET", "gone", "1500"]], marking(), 2, ["1500", "ttl"]),
  mark("keeps a mark that does not read as a time (gone for every flow)", [["SET", "gone", "soon"]], marking(), 2, ["soon", "ttl"]),
  mark("keeps a mark longer than sixteen digits", [["SET", "gone", "12345678901234567"]], marking(), 2, ["12345678901234567", "ttl"]),
  mark("a time of 0 is refused", [], marking(0), -1, [null, -2]),
  mark("a time with a leading zero is refused", [], marking("01500"), -1, [null, -2]),
  mark("a time longer than sixteen digits is refused", [], marking("12345678901234567"), -1, [null, -2]),
  mark("an expiry that is not a whole number is refused", [["SET", "gone", "1000"]], marking(1500, "1.5"), -1, ["1000", -1]),
  mark("a key too many is refused", [], [2, "gone", "more", 1500, 86400], -1, [null, -2]),
  mark("an argument too few is refused", [], [1, "gone", 1500], -1, [null, -2]),
  mark("a twenty-digit key count is Redis's own error", [], ["99999999999999999999", "gone", 1500, 86400], { error: OUT_OF_RANGE }, [null, -2]),
);

// The two writes fenced on the store alone, by the same rule: each case runs for a store with an id and for one from
// before ids, over an older record and place, and says whether the new ones are written.
const LISTED: Arg[][] = [["ZADD", "queue", 5, "scope"], ["SET", "record", "old"], ["ZADD", "stores", 5, "member"]];
const RECORD_STATE: Arg[][] = [["GET", "record"], ["TTL", "record"], ["ZSCORE", "queue", "scope"]];
const RECORD_KEPT = ["old", -1, "5"];
const fenced = (name: string, setup: Arg[][], who: Arg[], reply: 1 | 0 | -1): void => {
  for (const [due, place] of [[9, "9"], ["", null]] as const) {
    CASES.push({
      name: `record, ${due === "" ? "nothing due" : "due"}: ${name}`, setup: [...LISTED, ...setup],
      run: ["EVAL", R, 4, "record", "queue", "live", "erasing", ...who, "new", 600, "scope", due], reply,
      after: RECORD_STATE, state: reply === 1 ? ["new", "ttl", place] : RECORD_KEPT,
    });
  }
  for (const [score, place] of [[9, "9"], [3, "5"]] as const) {
    CASES.push({
      name: `list, ${score > 5 ? "later" : "earlier"}: ${name}`, setup: [...LISTED, ...setup],
      run: ["EVAL", L, 3, "stores", "live", "erasing", ...who, score, "member"], reply,
      after: [["ZSCORE", "stores", "member"]], state: [reply === 1 ? place : "5"],
    });
  }
};
const LEGACY: Arg[] = ["field", "s1", "ref"];
fenced("a live store", [["SET", "live", "ref"]], STORE, 1);
fenced("a store being erased", [["SET", "live", "ref"], ["HSET", "erasing", "field", "1"]], STORE, 0);
fenced("only another store being erased", [["SET", "live", "ref"], ["HSET", "erasing", "other", "1"]], STORE, 1);
fenced("no id key", [], STORE, 0);
fenced("an id key with another ref", [["SET", "live", "moved"]], STORE, 0);
fenced("a record with its statsId", [["SET", "live", '{"statsId":"s1"}']], LEGACY, 1);
fenced("the owner's next store", [["SET", "live", '{"statsId":"s2"}']], LEGACY, 0);
fenced("no owner's record", [], LEGACY, 0);
fenced("an owner's record that does not parse", [["SET", "live", "{"]], LEGACY, -1);
fenced("an owner's record that is not an object", [["SET", "live", "7"]], LEGACY, -1);

function onStandIn(c: Case): { reply: unknown; state: unknown[] } {
  const store = new MemoryRedis();
  for (const command of c.setup) store.run(command);
  let reply: unknown;
  try {
    reply = store.run(c.run);
  } catch (error) {
    reply = typeof c.reply === "object" ? { error: (error as Error).message } : "error";
  }
  const state = c.after.map((command) => store.run(command));
  return { reply, state: state.map((v, i) => (c.after[i][0] === "TTL" && typeof v === "number" && v > 0 ? "ttl" : v)) };
}

for (const c of CASES) {
  test(`stand-in: ${c.name}`, () => {
    const got = onStandIn(c);
    assert.deepEqual(got.reply, c.reply);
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
  const dir = mkdtempSync(join(tmpdir(), "meet-redis-"));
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
        const reply = raw && typeof raw === "object" && "error" in raw ? (typeof c.reply === "object" ? { error: (raw as { error: string }).error } : "error") : raw;
        const state: unknown[] = [];
        for (const command of c.after) {
          const v = await send(command);
          state.push(command[0] === "TTL" && typeof v === "number" && v > 0 ? "ttl" : v);
        }
        const standIn = onStandIn(c);
        assert.deepEqual({ reply, state }, { reply: c.reply, state: c.state }, `Redis: ${c.name} (${JSON.stringify(raw)})`);
        assert.deepEqual(standIn, { reply, state }, `stand-in and Redis: ${c.name}`);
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
