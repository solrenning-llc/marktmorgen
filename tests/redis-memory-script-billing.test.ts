/**
 * The calls these scripts bill besides the EVAL (issue #5918, item 10), held to the calls a real Redis makes inside
 * them, read from its command statistics below, in the cases listed in RUNS. Upstash bills each call a script makes,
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
const RUNS: Run[] = [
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
