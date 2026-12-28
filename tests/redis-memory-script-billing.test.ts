/**
 * The calls these scripts bill besides the EVAL (issue #5918, item 10), held to the calls a real Redis makes inside
 * them, read from its command statistics below, in the cases listed in RUNS (and, for item 22, in ORDER_RUNS). Upstash bills each call a script makes,
 * also one that fails, and none after the call that stops it. Before, the stand-in billed some calls together ahead of
 * them, so a script that stopped early billed calls that never ran (ERASED_WITHIN, KEEP_UNLESS_ERASED_LIVE,
 * KEEP_RECEIPT, KEEP_LINK_IF_LIVE, KEEP_OPEN_IF_LIVE, STOCK_BIND); and it refused a key of another kind before billing
 * the read of it that Redis runs, bills and refuses (INVITE_UNLESS_ERASED and the four studio-demo scripts). The
 * scripts are the product's own, read from their files.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { LIKE_PRESS } from "@/lib/community";
import { ORDER_WRITE, ORDER_WRITE_IF_NEW, ORDER_WRITE_IF_SAME, ORDER_WRITE_IF_STORE_LIVE, ORDER_WRITE_ONCE } from "@/lib/order-data";
import { MemoryRedis } from "@/lib/redis-memory";

const WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value";
const INTEGER = "ERR value is not an integer or out of range";
const script = (file: string, name: string) => {
  const found = readFileSync(file, "utf8").match(new RegExp(`const ${name} = \`([^\`]*)\``));
  assert.ok(found, `${name} in ${file}`);
  return found[1];
};
const WITHIN = script("lib/suppression.ts", "ERASED_WITHIN");
const COPY = script("lib/store-live-copy.ts", "KEEP_UNLESS_ERASED_LIVE");
const RECEIPT = script("lib/paypal-delivery.ts", "KEEP_RECEIPT");
const LINK = script("lib/paypal-payouts.ts", "KEEP_LINK_IF_LIVE");
const OPEN = script("lib/paypal-payouts.ts", "KEEP_OPEN_IF_LIVE");
const INVITE = script("lib/move-members.ts", "INVITE_UNLESS_ERASED");
const BIND = script("lib/stock.ts", "STOCK_BIND");
const DOOR = script("lib/studio-demo.ts", "STUDIO_DEMO_DOOR_SCRIPT");
const REFUSE = script("lib/studio-demo.ts", "STUDIO_DEMO_REFUSE_SCRIPT");
const SESSION_REFUSE = script("lib/studio-demo.ts", "STUDIO_DEMO_SESSION_REFUSE_SCRIPT");
const TAKE = script("lib/studio-demo.ts", "STUDIO_DEMO_TAKE_SCRIPT");
const GRANT = script("lib/imported-purchases.ts", "GRANT_UNLESS_ERASED");
const WHOLE = script("lib/traffic.ts", "TAKE_WHOLE");

/** Each script run as it is called: the keys set before, the EVAL, the calls Redis makes inside it, its reply or error, and a value it keeps (key, field, value). */
type Run = { name: string; setup: string[][]; eval: string[]; calls: number; reply: unknown; error?: string; stored?: [string, string, string] };
const within = ["EVAL", WITHIN, "1", "list", "p", "60"];
const copy = ["EVAL", COPY, "4", "live", "erasing", "copy", "erased", "f", "v", "60", "", "ref", "p1"];
const receipt = ["EVAL", RECEIPT, "3", "receipt", "erased", "notes", "v", "60", "p", "100", "5", "0", "60"];
const link = ["EVAL", LINK, "3", "live", "erasing", "link", "f", "v", "", "ref", "100"];
const open = ["EVAL", OPEN, "4", "live", "erasing", "open", "stores", "f", "b", "v", "sid", "", "ref"];
const grant = ["EVAL", GRANT, "3", "erased", "who", "t1", "brought", "p", "addr", "f", "v"];
const invite = ["EVAL", INVITE, "5", "erased", "invites", "due", "k4", "k5", "p", "f", "v", "s", "60", "", ""];
const bind = ["EVAL", BIND, "3", "k1", "live", "erasing", "1", "pend", "cs", "hold", "f", "", "ref"];
const door = ["EVAL", DOOR, "2", "day", "addr", "5", "1000", "10", "1", "60", "5", "af", "5", "9999999999", "rf", "5"];
const refuse = ["EVAL", REFUSE, "1", "k", "f", "5", "5", "9999999999"];
const sessionRefuse = ["EVAL", SESSION_REFUSE, "1", "k", "5"];
const take = ["EVAL", TAKE, "1", "k", "1", "5", "10", "100"];
const whole = (field = "f") => ["EVAL", WHOLE, "2", "window", "shares", "17", "100", "600", field, "50"];
const RUNS: Run[] = [
  { name: "TAKE_WHOLE, the first of a window and of a share", setup: [], eval: whole(), calls: 6, reply: 17 },
  { name: "TAKE_WHOLE, a window already counted", setup: [["SET", "window", "83"]], eval: whole(), calls: 5, reply: 100 },
  { name: "TAKE_WHOLE, no connection known", setup: [], eval: whole(""), calls: 3, reply: 17 },
  { name: "TAKE_WHOLE, no room in the window", setup: [["SET", "window", "84"]], eval: whole(), calls: 1, reply: -1 },
  { name: "TAKE_WHOLE, no room in the share", setup: [["HSET", "shares", "f", "34"]], eval: whole(), calls: 2, reply: -2, stored: ["shares", "f", "34"] },
  { name: "TAKE_WHOLE, a window that is not a number", setup: [["SET", "window", "a text"]], eval: whole(), calls: 1, reply: null, error: "take-whole: count" },
  { name: "TAKE_WHOLE, a window of 01, which INCRBY refuses", setup: [["SET", "window", "01"], ["HSET", "shares", "f", "3"]], eval: whole(), calls: 1, reply: null, error: "take-whole: count", stored: ["shares", "f", "3"] },
  { name: "TAKE_WHOLE, a share of 01, which HINCRBY refuses", setup: [["HSET", "shares", "f", "01"]], eval: whole(), calls: 2, reply: null, error: "take-whole: share", stored: ["shares", "f", "01"] },
  { name: "TAKE_WHOLE, a window below zero", setup: [["SET", "window", "-17"]], eval: whole(), calls: 5, reply: 0 },
  { name: "TAKE_WHOLE, a share that is not a number", setup: [["HSET", "shares", "f", ""]], eval: whole(), calls: 2, reply: null, error: "take-whole: share", stored: ["shares", "f", ""] },
  { name: "ERASED_WITHIN, no print", setup: [], eval: within, calls: 1, reply: 0 },
  { name: "ERASED_WITHIN, prints of another kind", setup: [["SET", "list", "x"]], eval: within, calls: 1, reply: null, error: WRONGTYPE },
  { name: "ERASED_WITHIN, a print, then the clock", setup: [["HSET", "list", "p", "1"]], eval: within, calls: 2, reply: 0 },
  { name: "KEEP_UNLESS_ERASED_LIVE, being erased", setup: [["HSET", "erasing", "f", "1"]], eval: copy, calls: 2, reply: [0] },
  { name: "KEEP_UNLESS_ERASED_LIVE, live", setup: [["SET", "live", "ref"]], eval: copy, calls: 4, reply: [] },
  { name: "KEEP_RECEIPT, notes of another kind", setup: [["SET", "notes", "x"]], eval: receipt, calls: 2, reply: null, error: WRONGTYPE },
  { name: "KEEP_RECEIPT, kept", setup: [], eval: receipt, calls: 6, reply: [1, "v"] },
  { name: "KEEP_LINK_IF_LIVE, being erased", setup: [["HSET", "erasing", "f", "1"]], eval: link, calls: 1, reply: 0 },
  { name: "KEEP_LINK_IF_LIVE, live", setup: [["SET", "live", "ref"]], eval: link, calls: 3, reply: 1 },
  { name: "KEEP_OPEN_IF_LIVE, being erased", setup: [["HSET", "erasing", "f", "1"]], eval: open, calls: 1, reply: -1 },
  { name: "KEEP_OPEN_IF_LIVE, open batches of another kind", setup: [["SET", "live", "ref"], ["SET", "open", "x"]], eval: open, calls: 3, reply: null, error: WRONGTYPE },
  { name: "KEEP_OPEN_IF_LIVE, live", setup: [["SET", "live", "ref"]], eval: open, calls: 4, reply: [1, 1] },
  // Issue #5918, item 12: HSET answers how many fields are new, so a batch already kept answers [0,0], as on Redis.
  { name: "KEEP_OPEN_IF_LIVE, the batch already kept", setup: [["SET", "live", "ref"], ["HSET", "open", "b", "old"], ["SADD", "stores", "sid"]], eval: open, calls: 4, reply: [0, 0] },
  { name: "INVITE_UNLESS_ERASED, erased prints of another kind", setup: [["SET", "erased", "x"]], eval: invite, calls: 1, reply: null, error: WRONGTYPE },
  { name: "INVITE_UNLESS_ERASED, invited", setup: [], eval: invite, calls: 4, reply: [1] },
  // Issue #5918, item 13: GRANT_UNLESS_ERASED refused erased prints of another kind with the stand-in's own TYPE, before
  // billing the HMGET that Redis runs, bills and refuses.
  { name: "GRANT_UNLESS_ERASED, erased prints of another kind", setup: [["SET", "erased", "x"]], eval: grant, calls: 1, reply: null, error: WRONGTYPE },
  { name: "GRANT_UNLESS_ERASED, granted", setup: [], eval: grant, calls: 3, reply: [1] },
  { name: "STOCK_BIND, a record of another kind", setup: [["SET", "live", "ref"], ["SET", "k1", "x"]], eval: bind, calls: 3, reply: null, error: WRONGTYPE },
  { name: "STOCK_BIND, bound", setup: [["SET", "live", "ref"], ["HSET", "k1", "pend", "1"]], eval: bind, calls: 4, reply: 1 },
  { name: "studio-demo door, the day of another kind", setup: [["SET", "day", "x"]], eval: door, calls: 1, reply: null, error: WRONGTYPE },
  { name: "studio-demo door, the addresses of another kind", setup: [["SET", "addr", "x"]], eval: door, calls: 2, reply: null, error: WRONGTYPE },
  { name: "studio-demo door, let in", setup: [], eval: door, calls: 8, reply: [1, 1, 10] },
  { name: "studio-demo door, the address's cap reached", setup: [["HSET", "addr", "af", "5"]], eval: door, calls: 5, reply: [-3, 0, 0] },
  { name: "studio-demo refuse, a key of another kind", setup: [["SET", "k", "x"]], eval: refuse, calls: 1, reply: null, error: WRONGTYPE },
  { name: "studio-demo refuse, counted", setup: [], eval: refuse, calls: 4, reply: 1 },
  { name: "studio-demo session refuse, a key of another kind", setup: [["SET", "k", "x"]], eval: sessionRefuse, calls: 1, reply: null, error: WRONGTYPE },
  { name: "studio-demo session refuse, counted", setup: [["HSET", "k", "expiresAt", "9999999999"]], eval: sessionRefuse, calls: 2, reply: 1 },
  { name: "studio-demo take, a key of another kind", setup: [["SET", "k", "x"]], eval: take, calls: 1, reply: null, error: WRONGTYPE },
  { name: "studio-demo take, taken", setup: [["HSET", "k", "actions", "0", "bytes", "0", "expiresAt", "9999999999"]], eval: take, calls: 3, reply: [1, 1, 5] },
  // #5931: a count of "01", which Redis's HINCRBY refuses, stops each script at its reads, and nothing is written. Before,
  // the scripts took it, and the counts written before that HINCRBY stayed: the day's grew and the address's never did.
  { name: "studio-demo take, actions of 01", setup: [["HSET", "k", "actions", "01", "bytes", "0", "expiresAt", "9999999999"]], eval: take, calls: 1, reply: [-1], stored: ["k", "actions", "01"] },
  { name: "studio-demo take, bytes of 01", setup: [["HSET", "k", "actions", "0", "bytes", "01", "expiresAt", "9999999999"]], eval: take, calls: 1, reply: [-1], stored: ["k", "actions", "0"] },
  { name: "studio-demo door, sessions of 01", setup: [["HSET", "day", "sessions", "01"]], eval: door, calls: 1, reply: [-1, 0, 0], stored: ["day", "sessions", "01"] },
  { name: "studio-demo door, the address's sessions of 01", setup: [["HSET", "day", "sessions", "3"], ["HSET", "addr", "af", "01"]], eval: door, calls: 2, reply: [-1, 0, 0], stored: ["day", "sessions", "3"] },
  { name: "studio-demo door, the address's refusals of 01 at its cap", setup: [["HSET", "addr", "af", "5", "refused", "3", "rf", "01"]], eval: door, calls: 2, reply: [-1, 0, 0], stored: ["addr", "refused", "3"] },
  { name: "studio-demo refuse, refusals of 01", setup: [["HSET", "k", "refused", "01"]], eval: refuse, calls: 1, reply: -1, stored: ["k", "refused", "01"] },
  { name: "studio-demo refuse, the address's refusals of 01", setup: [["HSET", "k", "refused", "3", "f", "01"]], eval: refuse, calls: 1, reply: -1, stored: ["k", "refused", "3"] },
  { name: "studio-demo refuse, refusals of 0 and an address's of 10 below its cap", setup: [["HSET", "k", "refused", "0", "f", "10"]], eval: refuse.map((a, i) => (i === 6 ? "11" : a)), calls: 4, reply: 1, stored: ["k", "f", "11"] },
  { name: "studio-demo session refuse, refusals of 01", setup: [["HSET", "k", "refused", "01", "expiresAt", "9999999999"]], eval: sessionRefuse, calls: 1, reply: -1, stored: ["k", "refused", "01"] },
  // Issue #5918, item 11 (A1 of the review of #5927): the writes get each argument as the Lua passes it, unparsed, so an
  // amount past 2^53 is counted whole and one the scripts read with tonumber but Redis does not ("010", "05", "+5", "5.0")
  // is refused by the HINCRBY that takes it.
  { name: "studio-demo door, sent of 9223372036854775807", setup: [], eval: door.map((a, i) => (i === 8 ? "9223372036854775807" : a)), calls: 8, reply: [1, 1, 10], stored: ["day", "sent", "9223372036854775807"] },
  { name: "studio-demo door, commands of 010", setup: [], eval: door.map((a, i) => (i === 7 ? "010" : a)), calls: 4, reply: null, error: INTEGER },
  { name: "studio-demo door, sent of 05", setup: [], eval: door.map((a, i) => (i === 8 ? "05" : a)), calls: 5, reply: null, error: INTEGER },
  { name: "studio-demo take, bytes of +5", setup: [["HSET", "k", "actions", "0", "bytes", "0", "expiresAt", "9999999999"]], eval: take.map((a, i) => (i === 5 ? "+5" : a)), calls: 3, reply: null, error: INTEGER },
  { name: "studio-demo take, bytes of 5.0", setup: [["HSET", "k", "actions", "0", "bytes", "0", "expiresAt", "9999999999"]], eval: take.map((a, i) => (i === 5 ? "5.0" : a)), calls: 3, reply: null, error: INTEGER },
];

// Issue #5918, item 22: ORDER_WRITE, the scripts that hold it and the like that gives a point with it billed none of
// their calls, or only the fence's two. Each case names the calls Redis makes, in the order it makes them.
/** An order write's keys and arguments: the room is KEYS[1], and each command names its key, k, l or m. */
const order = (body: string, commands: string[][], more: { keys?: string[]; before?: string[]; after?: string[] } = {}) => {
  const keys = ["room", "k", "l", "m", ...(more.keys ?? [])];
  const said = commands.flatMap(([name, key, ...rest]) => [name, String(keys.indexOf(key) + 1), String(rest.length), ...rest]);
  return ["EVAL", body, String(keys.length), ...keys, ...(more.before ?? []), String(commands.length), ...said, ...(more.after ?? [])];
};
const sha1 = (text: string) => createHash("sha1").update(text).digest("hex");
const refused = (error: string) => `\u0000order-write-error:${error}`;
const setnx = ["HSETNX", "k", "f", "v"];
const press = (token: string, expect: string, point: string) => order(LIKE_PRESS, [["ZINCRBY", "k", "1", "au"]], { keys: ["lock", "likes", "trace", "members"], after: ["au", token, "who", "ref", expect, point] });
const locked = ["SET", "lock", "tok"];
const author = ["HSET", "members", "au", JSON.stringify({ k: "au", e: "p", removed: false, muted: false })];
const ORDER_RUNS: (Run & { made: string })[] = [
  { name: "ORDER_WRITE, HSETNX makes the key and the field", setup: [], eval: order(ORDER_WRITE, [setnx]), made: "exists type hsetnx hexists hstrlen exists hget hget hset", calls: 9, reply: [208, 1] },
  { name: "ORDER_WRITE, HSETNX of a field that is there", setup: [["HSET", "k", "f", "old"]], eval: order(ORDER_WRITE, [setnx]), made: "exists type hexists hstrlen hsetnx hexists hstrlen", calls: 7, reply: [0, 0] },
  { name: "ORDER_WRITE, HSET of a field that is there, a new one, and the first again", setup: [["HSET", "k", "a", "1"]], eval: order(ORDER_WRITE, [["HSET", "k", "a", "1", "b", "2", "a", "3"]]), made: "exists type hexists hstrlen hexists hset hexists hstrlen hexists hstrlen hget hget hset", calls: 13, reply: [96, 1] },
  { name: "ORDER_WRITE, HINCRBY of a new field, then of the same", setup: [], eval: order(ORDER_WRITE, [["HINCRBY", "k", "f", "1"], ["HINCRBY", "k", "f", "1"]]), made: "exists type hincrby hexists hstrlen type hexists hstrlen hincrby hexists hstrlen exists hget hget hset", calls: 15, reply: [208, 1, 2] },
  { name: "ORDER_WRITE, SET of a key that is there and INCR of one that is not", setup: [["SET", "k", "x"]], eval: order(ORDER_WRITE, [["SET", "k", "longer"], ["INCR", "l"]]), made: "exists type type strlen set type strlen exists type type incr type strlen exists hget hget hset", calls: 17, reply: [144, "OK", 1] },
  { name: "ORDER_WRITE, SADD of a member that is there, a new one, and the same again", setup: [["SADD", "k", "a"]], eval: order(ORDER_WRITE, [["SADD", "k", "a", "b", "b"]]), made: "exists type sismember sismember sadd sismember hget hget hset", calls: 9, reply: [96, 1] },
  { name: "ORDER_WRITE, SADD makes the key, the member twice", setup: [], eval: order(ORDER_WRITE, [["SADD", "k", "a", "a"]]), made: "exists type sadd sismember exists hget hget hset", calls: 8, reply: [208, 1] },
  { name: "ORDER_WRITE, ZADD of a member that is there, twice", setup: [["ZADD", "k", "1", "a"]], eval: order(ORDER_WRITE, [["ZADD", "k", "2", "a", "3", "a"]]), made: "exists type zscore zadd", calls: 4, reply: [0, 0] },
  { name: "ORDER_WRITE, HINCRBY, ZINCRBY and SADD with too few words", setup: [["HSET", "k", "f", "1"], ["ZADD", "l", "1", "a"], ["SADD", "m", "a"]], eval: order(ORDER_WRITE, [["HINCRBY", "k"], ["ZINCRBY", "l", "1"], ["SADD", "m"]]), made: "exists type exists type exists type", calls: 6, reply: [0, ...Array(3).fill(refused("ERR Wrong number of args calling Redis command from script"))] },
  { name: "ORDER_WRITE, ZADD NX of a member that is there and of a new one", setup: [["ZADD", "k", "1", "a"]], eval: order(ORDER_WRITE, [["ZADD", "k", "NX", "2", "a", "3", "b"]]), made: "exists type zscore zscore zadd zscore hget hget hset", calls: 9, reply: [176, 1] },
  { name: "ORDER_WRITE, ZINCRBY makes the key", setup: [], eval: order(ORDER_WRITE, [["ZINCRBY", "k", "1", "a"]]), made: "exists type zincrby zscore exists hget hget hset", calls: 8, reply: [304, "1"] },
  { name: "ORDER_WRITE, a list, its time and its end", setup: [], eval: order(ORDER_WRITE, [["RPUSH", "k", "a", "b"], ["EXPIRE", "k", "60"], ["DEL", "k"]]), made: "exists type rpush type expire type del exists hget hget hset", calls: 11, reply: [176, 2, 1, 1] },
  { name: "ORDER_WRITE, a key of another kind", setup: [["SET", "k", "x"]], eval: order(ORDER_WRITE, [["HSET", "k", "f", "v"]]), made: "exists type hset", calls: 3, reply: [0, refused(WRONGTYPE)] },
  { name: "ORDER_WRITE, a room of another kind", setup: [["SET", "room", "x"]], eval: order(ORDER_WRITE, [setnx]), made: "exists type hsetnx hexists hstrlen exists hget", calls: 7, reply: null, error: WRONGTYPE },
  { name: "ORDER_WRITE, a command it does not run", setup: [], eval: order(ORDER_WRITE, [["GET", "k"]]), made: "", calls: 0, reply: [-1] },
  { name: "ORDER_WRITE_IF_NEW, the field there", setup: [["HSET", "k", "f", "old"]], eval: order(ORDER_WRITE_IF_NEW, [setnx, ["HSET", "l", "a", "1"]]), made: "type type type hexists", calls: 4, reply: [-2] },
  { name: "ORDER_WRITE_IF_NEW, a second key of another kind", setup: [["SET", "l", "x"]], eval: order(ORDER_WRITE_IF_NEW, [setnx, ["HSET", "l", "a", "1"]]), made: "type type type", calls: 3, reply: [-1] },
  { name: "ORDER_WRITE_IF_NEW, a room of another kind", setup: [["SET", "room", "x"]], eval: order(ORDER_WRITE_IF_NEW, [setnx]), made: "type", calls: 1, reply: [-1] },
  { name: "ORDER_WRITE_IF_NEW, written", setup: [], eval: order(ORDER_WRITE_IF_NEW, [setnx]), made: "type type hexists, then the nine", calls: 12, reply: [208, 1] },
  { name: "ORDER_WRITE_IF_SAME, the second field changed", setup: [["HSET", "m", "a", "1", "b", "2"]], eval: order(ORDER_WRITE_IF_SAME, [setnx], { before: ["2", "4", "a", sha1("1"), "4", "b", sha1("1")] }), made: "hget hget", calls: 2, reply: [-2] },
  { name: "ORDER_WRITE_IF_SAME, written", setup: [], eval: order(ORDER_WRITE_IF_SAME, [setnx], { before: ["1", "4", "a", ""] }), made: "hget, then the nine", calls: 10, reply: [208, 1] },
  { name: "ORDER_WRITE_ONCE, the mark there", setup: [["SET", "k", "old"]], eval: order(ORDER_WRITE_ONCE, [["SET", "k", "v", "NX"]]), made: "get", calls: 1, reply: [-2, "old"] },
  { name: "ORDER_WRITE_ONCE, written", setup: [], eval: order(ORDER_WRITE_ONCE, [["SET", "k", "v", "NX"]]), made: "get exists type type set type strlen exists hget hget hset", calls: 11, reply: [128, "OK"] },
  { name: "ORDER_WRITE_ONCE, a command refused, so the mark goes", setup: [["SET", "l", "x"]], eval: order(ORDER_WRITE_ONCE, [["SET", "k", "v", "NX"], ["SADD", "l", "a"]]), made: "get exists type type set type strlen exists type sadd exists hget hget hset del", calls: 15, reply: [128, "OK", refused(WRONGTYPE)] },
  { name: "ORDER_WRITE_IF_STORE_LIVE, no store", setup: [], eval: order(ORDER_WRITE_IF_STORE_LIVE, [setnx], { keys: ["live", "erasing"], after: ["f"] }), made: "exists", calls: 1, reply: [-3] },
  { name: "ORDER_WRITE_IF_STORE_LIVE, written", setup: [["SET", "live", "ref"]], eval: order(ORDER_WRITE_IF_STORE_LIVE, [setnx], { keys: ["live", "erasing"], after: ["f"] }), made: "exists hexists, then the nine", calls: 11, reply: [208, 1] },
  { name: "LIKE_PRESS, the lock another press's", setup: [locked], eval: press("mine", "0", "1"), made: "get", calls: 1, reply: [0] },
  { name: "LIKE_PRESS, the like changed", setup: [locked, ["SADD", "likes", "who"]], eval: press("tok", "0", "1"), made: "get sismember", calls: 2, reply: [2] },
  { name: "LIKE_PRESS, liked with no point", setup: [locked], eval: press("tok", "0", "0"), made: "get sismember sadd sadd", calls: 4, reply: [1, 1, 1, 0] },
  { name: "LIKE_PRESS, liked with a point", setup: [locked, author], eval: press("tok", "0", "1"), made: "get sismember hget, the eight of a ZINCRBY that makes its key, sadd sadd", calls: 13, reply: [1, 1, 1, 304] },
  { name: "LIKE_PRESS, liked with a point, a room of another kind", setup: [locked, author, ["SET", "room", "x"]], eval: press("tok", "0", "1"), made: "get sismember hget exists type zincrby zscore exists hget", calls: 9, reply: null, error: WRONGTYPE },
  { name: "LIKE_PRESS, taken back, one board to lower and one to repair", setup: [locked, ["SADD", "likes", "who"], ["ZADD", "k", "2", "au"], ["ZADD", "l", "-1", "au"]], eval: press("tok", "1", "1"), made: "get sismember zscore zscore zincrby zadd srem srem", calls: 8, reply: [1, 0, 0, 0] },
];
for (const { made, name, calls } of ORDER_RUNS) {
  const then = { "then the nine": 9, "the eight of a ZINCRBY that makes its key": 8 };
  const named = made.split(", ").reduce((sum, part) => sum + (then[part as keyof typeof then] ?? part.split(" ").filter(Boolean).length), 0);
  test(`${name}: the calls named are the calls counted`, () => assert.equal(named, calls));
}
RUNS.push(...ORDER_RUNS);

for (const one of RUNS) {
  test(`stand-in: ${one.name} bills ${one.calls} call(s) besides the EVAL`, () => {
    const store = new MemoryRedis();
    for (const command of one.setup) store.run(command);
    const before = store.scriptCalls;
    if (one.error) assert.throws(() => store.run(one.eval), { message: one.error });
    else assert.deepEqual(store.run(one.eval), one.reply);
    assert.equal(store.scriptCalls - before, one.calls);
    if (one.stored) assert.equal(store.run(["HGET", one.stored[0], one.stored[1]]), one.stored[2]);
  });
}

// The stand-in does not run the Lua, and the real Redis below runs only where there is one, so the check itself is read here.
test("the four studio-demo scripts take only a count with no zero before it (#5931)", () => {
  for (const [name, text] of Object.entries({ DOOR, REFUSE, SESSION_REFUSE, TAKE })) {
    assert.match(text, /if (not v\[i\] or )?not string\.match\((\S+), '\^%d\+\$'\) or string\.match\(\2, '\^0%d'\) or string\.len\(\2\) > 15 then return (-1|\{-1\}) end/, name);
  }
});

/** A reply of whole numbers as Redis sends it. */
const resp = (reply: unknown): string => (Array.isArray(reply) ? `*${reply.length}\r\n${reply.map(resp).join("")}` : `:${reply}\r\n`);

/** Where the reply that starts at `at` ends, or null while it is not all there (as tests/redis-memory-hincrby.test.ts reads). */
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

test("Redis 7 makes the calls written here inside each script", { skip: !process.env.REDIS_ARITY_SERVER }, async () => {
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
    for (const one of RUNS) {
      await send(["FLUSHALL"]);
      for (const command of one.setup) await send(command);
      await send(["CONFIG", "RESETSTAT"]);
      const reply = await send(one.eval);
      if (one.error) assert.ok(reply.startsWith(`-${one.error}`), `${one.name}: ${reply}`);
      else assert.ok(!reply.startsWith("-"), `${one.name}: ${reply}`);
      if (one.name.startsWith("studio-demo") && !one.error) assert.equal(reply, resp(one.reply), `${one.name}: the reply`);
      const stats = await send(["INFO", "commandstats"]);
      const calls = [...stats.matchAll(/cmdstat_(\w+):calls=(\d+)/g)].filter(([, name]) => !["eval", "config", "info"].includes(name)).reduce((sum, [, , n]) => sum + Number(n), 0);
      assert.equal(calls, one.calls, `${one.name}: calls inside the script`);
      if (one.stored) assert.equal(await send(["HGET", one.stored[0], one.stored[1]]), `$${one.stored[2].length}\r\n${one.stored[2]}\r\n`, `${one.name}: the value kept`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
