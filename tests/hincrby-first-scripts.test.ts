/**
 * Three scripts wrote before an HINCRBY that Redis can refuse (issue #5921), and a script that stops on an error keeps
 * what it already wrote:
 * - FLY_SHARE_HOLD (lib/traffic.ts) wrote the hold's token, then added to a count Redis refused ("01", "x", or one at
 *   the largest 64-bit number): the token stayed, so FLY_SHARE_SETTLE found it and holdShare answered the hold held,
 *   and a copy went ahead on a share that never counted it;
 * - PATH_LEAD_COUNT (lib/path-lead.ts) wrote the note and the mark, then added to the lead count: refused, the lead
 *   was marked as counted and never counted;
 * - STOCK_SELL (lib/stock.ts) let go of the paid holds (HDEL), then added to the units sold: refused, the units were
 *   neither held nor counted, and could be sold again.
 * Now FLY_SHARE_HOLD adds to the count first, and takes it back when the token was already there; PATH_LEAD_COUNT reads
 * the count (in place of the TYPE that read the record's kind, the same number of calls) and STOCK_SELL reads the units
 * sold before writing anything, and both answer -1 with nothing written for a count their readers would not take or
 * HINCRBY would refuse: a whole number without a leading zero, of at most 15 digits for the lead count (lib/stats.ts
 * lifeCounts) and 16 for the units sold (lib/stock.ts readEntries).
 *
 * Every case is a starting state, a script run and the state it must leave: run on the stand-in (lib/redis-memory.ts)
 * and, with REDIS_ARITY_SERVER naming a Redis 7 server binary, on a private real one with the same scripts, read from
 * their files. A copy made on the fly is then checked through holdPublicRequests, as a buyer would reach it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { MemoryRedis } from "@/lib/redis-memory";

const NOT_HASH_INTEGER = "ERR hash value is not an integer";
const OVERFLOW = "ERR increment or decrement would overflow";
const MAX = "9223372036854775807";

const script = (file: string, name: string) => {
  const found = readFileSync(file, "utf8").match(new RegExp(`const ${name} = \`([^\`]*)\``));
  assert.ok(found, `${name} in ${file}`);
  return found[1];
};
const FLY_SHARE_HOLD = script("lib/traffic.ts", "FLY_SHARE_HOLD");
const PATH_LEAD_COUNT = script("lib/path-lead.ts", "PATH_LEAD_COUNT");
const STOCK_SELL = script("lib/stock.ts", "STOCK_SELL").replace("${MAX_CHECKS}", readFileSync("lib/stock.ts", "utf8").match(/const MAX_CHECKS = (\d+);/)![1]);

/** Each key's kind, contents and whether it expires, in one comparable text. */
type Run = (command: string[]) => Promise<unknown>;
async function dump(run: Run, keys: string[]): Promise<string> {
  const out: string[] = [];
  for (const key of keys) {
    const kind = String(await run(["TYPE", key]));
    if (kind === "none") continue;
    const ttl = Number(await run(["TTL", key]));
    const expiry = ttl > 0 ? "expires" : String(ttl);
    let body: unknown;
    if (kind === "hash") {
      const flat = (await run(["HGETALL", key])) as unknown;
      const list = Array.isArray(flat) ? (flat as string[]) : Object.entries((flat ?? {}) as Record<string, string>).flat();
      const pairs: string[] = [];
      for (let i = 0; i < list.length; i += 2) pairs.push(`${list[i]}=${list[i + 1]}`);
      body = pairs.sort().join(",");
    } else if (kind === "zset") body = (await run(["ZRANGE", key, "0", "-1", "WITHSCORES"])) as unknown;
    else body = await run(["GET", key]);
    out.push(`${key} ${kind} ${JSON.stringify(body)} ${expiry}`);
  }
  return out.join("; ");
}

type Case = { name: string; keys: string[]; setup: string[][]; eval: string[]; reply: number | { error: string }; after: string };
const share = ["EVAL", FLY_SHARE_HOLD, "1", "share", "count", "token", "3", "3600"];
const lead = ["EVAL", PATH_LEAD_COUNT, "4", "notes", "mark", "life", "erased", "100", "0", "60", "60", "leads", "print"];
const sell = ["EVAL", STOCK_SELL, "1", "stock", "cs_1"];
const LEAD_KEYS = ["notes", "mark", "life", "erased"];
const CASES: Case[] = [
  { name: "fly-share-hold: a new hold counts and keeps its token", keys: ["share"], setup: [], eval: share, reply: 3, after: 'share hash "count=3,token=3" expires' },
  ...(["01", "x"] as const).map((bad): Case => ({ name: `fly-share-hold: a count of "${bad}" is refused and writes no token`, keys: ["share"], setup: [["HSET", "share", "count", bad]], eval: share, reply: { error: NOT_HASH_INTEGER }, after: `share hash "count=${bad}" -1` })),
  { name: "fly-share-hold: a count at the largest 64-bit number overflows and writes no token", keys: ["share"], setup: [["HSET", "share", "count", MAX]], eval: share, reply: { error: OVERFLOW }, after: `share hash "count=${MAX}" -1` },
  { name: "fly-share-hold: a token already there answers -1 and takes the units back", keys: ["share"], setup: [["HSET", "share", "count", "5", "token", "~"]], eval: share, reply: -1, after: 'share hash "count=5,token=~" -1' },
  { name: "path-lead-count: a new lead writes its note and mark and counts", keys: LEAD_KEYS, setup: [], eval: lead, reply: 1, after: 'notes zset ["mark","100"] expires; mark string "1" expires; life hash "leads=1" -1' },
  ...(["01", "x", "1000000000000000", MAX] as const).map((bad): Case => ({ name: `path-lead-count: a count of "${bad}" answers -1 and writes no note or mark`, keys: LEAD_KEYS, setup: [["HSET", "life", "leads", bad]], eval: lead, reply: -1, after: `life hash "leads=${bad}" -1` })),
  { name: "path-lead-count: a count of 15 digits, the most its reader takes, still counts", keys: LEAD_KEYS, setup: [["HSET", "life", "leads", "999999999999998"]], eval: lead, reply: 999999999999999, after: 'notes zset ["mark","100"] expires; mark string "1" expires; life hash "leads=999999999999999" -1' },
  { name: "path-lead-count: a lead already counted answers 0 and counts nothing", keys: LEAD_KEYS, setup: [["SET", "mark", "1"], ["HSET", "life", "leads", "4"]], eval: lead, reply: 0, after: 'notes zset ["mark","100"] expires; mark string "1" -1; life hash "leads=4" -1' },
  { name: "stock-sell: a paid hold is let go and counted", keys: ["stock"], setup: [["HSET", "stock", "cs_1", "1", "#sold", "2"]], eval: sell, reply: 1, after: 'stock hash "#sold=3" -1' },
  ...(["01", "x", MAX] as const).map((bad): Case => ({ name: `stock-sell: units sold of "${bad}" answer -1 and the paid hold is kept`, keys: ["stock"], setup: [["HSET", "stock", "cs_1", "1", "#sold", bad]], eval: sell, reply: -1, after: `stock hash "#sold=${bad},cs_1=1" -1` })),
  { name: "stock-sell: nothing to count writes no units sold", keys: ["stock"], setup: [["HSET", "stock", "cs_2", "1"]], eval: sell, reply: 0, after: 'stock hash "cs_2=1" -1' },
];

for (const one of CASES) {
  test(`stand-in: ${one.name}`, async () => {
    const store = new MemoryRedis();
    for (const command of one.setup) store.run(command);
    if (typeof one.reply === "number") assert.equal(store.run(one.eval), one.reply);
    else assert.throws(() => store.run(one.eval), { message: one.reply.error });
    assert.equal(await dump(async (command) => store.run(command), one.keys), one.after);
  });
}

/** One RESP reply read into a value, and where it ends; null while it is not all there. */
function parse(buffer: Buffer, at: number): { value: unknown; end: number } | null {
  const line = buffer.indexOf("\r\n", at);
  if (line < 0) return null;
  const head = buffer.toString("utf8", at + 1, line);
  switch (buffer[at]) {
    case 0x2b: return { value: head, end: line + 2 };
    case 0x2d: return { value: { error: head }, end: line + 2 };
    case 0x3a: return { value: Number(head), end: line + 2 };
    case 0x24: {
      const size = Number(head);
      if (size < 0) return { value: null, end: line + 2 };
      if (buffer.length < line + 2 + size + 2) return null;
      return { value: buffer.toString("utf8", line + 2, line + 2 + size), end: line + 2 + size + 2 };
    }
    case 0x2a: {
      const items: unknown[] = [];
      let next = line + 2;
      for (let n = 0; n < Number(head); n += 1) {
        const item = parse(buffer, next);
        if (item === null) return null;
        items.push(item.value);
        next = item.end;
      }
      return { value: items, end: next };
    }
    default: throw new Error(`unexpected reply ${buffer.toString("utf8", at, line)}`);
  }
}

test("Redis 7 answers every case and leaves the same state", { skip: !process.env.REDIS_ARITY_SERVER }, async () => {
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
  const send: Run = (command) =>
    new Promise((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let buffer = Buffer.alloc(0);
      socket.once("error", reject);
      socket.once("connect", () => socket.write(`*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")));
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const reply = parse(buffer, 0);
        if (reply !== null) {
          socket.end();
          resolve(reply.value);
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
      for (const command of one.setup) await send(command);
      const reply = await send(one.eval);
      if (typeof one.reply === "number") assert.equal(reply, one.reply, one.name);
      else assert.ok(typeof reply === "object" && reply !== null && String((reply as { error: string }).error).includes(one.reply.error), `${one.name}: ${JSON.stringify(reply)}`);
      assert.equal(await dump(send, one.keys), one.after, one.name);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
