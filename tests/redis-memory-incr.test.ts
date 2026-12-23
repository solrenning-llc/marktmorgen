/**
 * The stand-in's INCR, DECR, INCRBY and DECRBY count as Redis counts (issue #5895, found by Gemini 4 Neon in the
 * review of #5890): exactly, in signed 64 bits, refusing a value or an amount that is not a plain whole number in
 * that range, and a total that would leave it, with the key as it was. Before, they counted in JavaScript numbers
 * (`Number(held) || 0`): a value Redis refuses became 1, and a total above 2^53 lost its last digits, so a test on
 * the stand-in could pass where Redis fails or counts differently.
 *
 * Every case is a starting value (null: no key), a command and Redis's reply: the new total, or the error. With
 * REDIS_ARITY_SERVER naming a Redis 7 server binary, as tests/redis-memory-arity.test.ts does, the same cases run on a
 * private one, and its replies must be the ones written here.
 */
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { MemoryRedis } from "@/lib/redis-memory";

const NOT_INTEGER = "ERR value is not an integer or out of range";
const OVERFLOW = "ERR increment or decrement would overflow";
const MAX = "9223372036854775807";
const MIN = "-9223372036854775808";

/** A starting value: null for no key, a string for SET, or HASH for a key of another kind. */
const HASH = { hash: true } as const;
type Start = string | null | typeof HASH;
const isHash = (start: Start): start is typeof HASH => typeof start === "object" && start !== null;
type Case = [start: Start, command: string[], reply: string | { error: string }];
const arity = (name: string) => `ERR wrong number of arguments for '${name}' command`;
const cases: Case[] = [
  [null, ["INCR", "k"], "1"],
  [null, ["DECR", "k"], "-1"],
  [null, ["INCRBY", "k", "5"], "5"],
  [null, ["DECRBY", "k", "5"], "-5"],
  ["41", ["INCR", "k"], "42"],
  ["-1", ["INCR", "k"], "0"],
  ["0", ["INCRBY", "k", "-7"], "-7"],
  // Exact above 2^53, where a JavaScript number loses the last digit.
  ["9007199254740993", ["INCR", "k"], "9007199254740994"],
  ["9223372036854775806", ["INCR", "k"], MAX],
  [MIN, ["INCR", "k"], "-9223372036854775807"],
  ["1", ["INCRBY", "k", MIN], "-9223372036854775807"],
  // Values Redis does not read as a whole number.
  ...["-0", "+1", " 1", "1 ", "01", "1.0", "abc", "", "9223372036854775808"].flatMap((start): Case[] => [
    [start, ["INCR", "k"], { error: NOT_INTEGER }],
    [start, ["DECR", "k"], { error: NOT_INTEGER }],
  ]),
  // Amounts it does not read as one.
  ...["x", "1.5", "+2", "-0", "9223372036854775808"].map((by): Case => ["1", ["INCRBY", "k", by], { error: NOT_INTEGER }]),
  // Totals that would leave 64 bits.
  [MAX, ["INCR", "k"], { error: OVERFLOW }],
  [MIN, ["DECR", "k"], { error: OVERFLOW }],
  [MAX, ["INCRBY", "k", "1"], { error: OVERFLOW }],
  [MIN, ["DECRBY", "k", "1"], { error: OVERFLOW }],
  ["0", ["DECRBY", "k", MIN], { error: "ERR decrement would overflow" }],
  // In Redis's order: the amount, then the key's kind, then the value it holds (review of #5900, A3).
  [HASH, ["INCR", "k"], { error: "WRONGTYPE Operation against a key holding the wrong kind of value" }],
  [HASH, ["INCRBY", "k", "x"], { error: NOT_INTEGER }],
  [HASH, ["DECRBY", "k", MIN], { error: "ERR decrement would overflow" }],
  ["abc", ["DECRBY", "k", MIN], { error: "ERR decrement would overflow" }],
  ["abc", ["INCRBY", "k", "2"], { error: NOT_INTEGER }],
  // Exactly a key, or a key and an amount; nothing is counted otherwise (review of #5900).
  ["1", ["INCR", "k", "extra"], { error: arity("incr") }],
  ["1", ["DECR", "k", "extra"], { error: arity("decr") }],
  ["1", ["INCRBY", "k"], { error: arity("incrby") }],
  ["1", ["INCRBY", "k", "1", "2"], { error: arity("incrby") }],
  ["1", ["DECRBY", "k", "1", "2"], { error: arity("decrby") }],
];

const put = (store: MemoryRedis, start: Start) => {
  if (isHash(start)) store.run(["HSET", "k", "a", "1"]);
  else if (start !== null) store.run(["SET", "k", start]);
};
const kept = (store: MemoryRedis, start: Start) => (isHash(start) ? store.run(["HGETALL", "k"]) : store.run(["GET", "k"]));

/**
 * Where the reply that starts at `at` ends, or null while it is not all there: a status, an error or an integer runs
 * to its CRLF; a bulk string to its header's CRLF and then its stated number of bytes and a CRLF ($-1 is null and
 * ends at its header). The test reads every reply this way, so a reply TCP delivers in pieces is never cut short
 * (review of #5900, N4).
 */
function replyEnd(buffer: Buffer, at: number): number | null {
  const line = buffer.indexOf("\r\n", at);
  if (line < 0) return null;
  if (buffer[at] !== 0x24) return line + 2;
  const size = Number(buffer.toString("latin1", at + 1, line));
  if (size < 0) return line + 2;
  return buffer.length >= line + 2 + size + 2 ? line + 2 + size + 2 : null;
}
/** The first `count` whole replies in `buffer`, as text, or null while they are not all there. */
function wholeReplies(buffer: Buffer, count: number): string | null {
  let at = 0;
  for (let n = 0; n < count; n += 1) {
    const end = replyEnd(buffer, at);
    if (end === null) return null;
    at = end;
  }
  return buffer.toString("utf8", 0, at);
}

test("the reply reader waits for a whole bulk reply, and for every reply of a pipeline, however TCP cuts them", () => {
  const read = (pieces: string[], count: number) => {
    let buffer = Buffer.alloc(0);
    const seen: (string | null)[] = [];
    for (const piece of pieces) {
      buffer = Buffer.concat([buffer, Buffer.from(piece)]);
      seen.push(wholeReplies(buffer, count));
    }
    return seen;
  };
  assert.deepEqual(read(["$7\r\n", "applied\r\n"], 1), [null, "$7\r\napplied\r\n"]);
  assert.deepEqual(read(["$7\r\napp", "lied\r", "\n"], 1), [null, null, "$7\r\napplied\r\n"]);
  assert.deepEqual(read(["$-1\r\n"], 1), ["$-1\r\n"]);
  assert.deepEqual(read(["+OK\r\n-ERR x\r\n", ":1\r\n"], 3), [null, "+OK\r\n-ERR x\r\n:1\r\n"]);
  assert.deepEqual(read([":10", "0\r\n"], 1), [null, ":100\r\n"]);
});

const label = ([start, command]: Case) => `${isHash(start) ? "a hash" : JSON.stringify(start)} then ${command.join(" ")}`;

for (const one of cases) {
  test(`stand-in: ${label(one)}`, () => {
    const [start, command, reply] = one;
    const store = new MemoryRedis();
    put(store, start);
    const before = kept(store, start);
    if (typeof reply === "string") {
      assert.equal(store.run(command), Number(reply));
      assert.equal(store.run(["GET", "k"]), reply, "the total is kept exactly");
    } else {
      assert.throws(() => store.run(command), { message: reply.error });
      assert.deepEqual(kept(store, start), before, "a refused count leaves the key as it was");
    }
  });
}

test("stand-in: a key of another kind is refused, and kept", () => {
  const store = new MemoryRedis();
  store.run(["HSET", "k", "a", "1"]);
  for (const command of [["INCR", "k"], ["DECR", "k"], ["INCRBY", "k", "2"], ["DECRBY", "k", "2"]]) {
    assert.throws(() => store.run(command), { message: /^WRONGTYPE / });
  }
  assert.deepEqual(store.run(["HGETALL", "k"]), ["a", "1"]);
});

/** A pipeline whose count is refused: Redis still runs the EXPIRE after it (review of #5900, A1). */
// A long expiry, so the key cannot run out while the test runs, however slow (review of #5900, A6 and N7).
const LONG = 100_000;
const REFUSED_THEN_EXPIRE = [["SET", "k", "bad"], ["INCRBY", "k", "1"], ["EXPIRE", "k", String(LONG), "NX"]];

/** A stand-in whose clock does not move, so a TTL it reads is exact however long the test takes (review of #5900, N3). */
const stillStore = () => {
  const store = new MemoryRedis();
  const at = Date.now();
  store.now = () => at;
  return store;
};

test("stand-in: a refused count in a pipeline does not stop the commands after it, and the pipeline then throws it", async () => {
  const store = stillStore();
  await assert.rejects(store.pipeline(REFUSED_THEN_EXPIRE), { message: NOT_INTEGER });
  assert.equal(store.run(["TTL", "k"]), LONG);
  assert.equal(store.run(["GET", "k"]), "bad");
});

test("stand-in: a script's count that is refused is still billed as a call (review of #5900, A2)", () => {
  const store = new MemoryRedis();
  store.run(["SET", "fence", "1", "EX", 100]);
  store.run(["SET", "agreed", "bad"]);
  const keys = ["list", "marks", "agreed", "left", "fence", "company"];
  // field, was (no row: the sha1 of nothing is ""), value, print (none), markWas, liftAsked, agreed, leftBy, lifetime
  const argv = ["row", "", "{}", "", "", "0", "1", "0", "100"];
  const before = store.scriptCalls;
  assert.throws(() => store.run(["EVAL", "-- marktmorgen:contact-fenced-write-if:v7\n", "6", ...keys, ...argv]), { message: NOT_INTEGER });
  // PEXPIRETIME, HGET, HSET and the INCR that failed.
  assert.equal(store.scriptCalls - before, 4);
});

test("stand-in: the fenced write's HGET of the marks and its calls to the index are counted before they run, so a refused one is billed (review of #5916, A3)", () => {
  const store = stillStore();
  store.run(["SET", "fence", "1"]);
  // The marks are a string: HGET is refused after PEXPIRETIME and the first HGET.
  store.run(["SET", "marks", "not a hash"]);
  const keys = ["list", "marks", "agreed", "left", "fence", "company"];
  let before = store.scriptCalls;
  assert.throws(() => store.run(["EVAL", "-- marktmorgen:contact-fenced-write-if:v7\n", "6", ...keys, "row", "", "{}", "print", "", "0", "0", "0", "100"]), { message: /^WRONGTYPE/ });
  // PEXPIRETIME, HGET of the row, and the HGET of the marks that failed.
  assert.equal(store.scriptCalls - before, 3);
  // The stores index is a string: the SREM that asks, before the row, is refused after PEXPIRETIME and HGET.
  store.run(["DEL", "marks"]);
  store.run(["SET", "index", "not a set"]);
  before = store.scriptCalls;
  assert.equal(store.run(["EVAL", "-- marktmorgen:contact-fenced-write-if:v7\n", "7", ...keys, "index", "row2", "", "{}", "", "", "0", "0", "0", "100", "store", "1900000000"]), 3);
  // PEXPIRETIME, HGET and the SREM that failed; nothing after it runs, so the row is not written (#5911).
  assert.equal(store.scriptCalls - before, 3);
  assert.equal(store.run(["HGET", "list", "row2"]), null);
  // The row itself refused, as for a Redis user who may not write that key: PEXPIRETIME, HGET, the SREM that asks,
  // when the set ends, SADD, its end, the HSET that failed, and the SREM of the store the script had just added. A store
  // already there, in a set that never ends, is left: no SREM, and no end given before the row nor put back.
  store.run(["DEL", "index"]);
  const run = store.run.bind(store);
  store.run = ((command: (string | number)[]) => {
    if (command[0] === "HSET") throw new Error("NOPERM");
    return run(command);
  }) as typeof store.run;
  for (const [there, calls] of [[0, 8], [1, 6]]) {
    before = store.scriptCalls;
    assert.equal(run(["EVAL", "-- marktmorgen:contact-fenced-write-if:v7\n", "7", ...keys, "index", "row2", "", "{}", "", "", "0", "0", "0", "100", "store", "1900000000"]), 3);
    assert.equal(store.scriptCalls - before, calls);
    assert.equal(run(["SISMEMBER", "index", "store"]), there);
    run(["SADD", "index", "store"]);
  }
  // And a set that lets nothing be taken out gets nothing added, in either script: the SREM that asks is the last call.
  run(["SREM", "index", "store"]);
  store.run = ((command: (string | number)[]) => {
    if (command[0] === "HSET" || command[0] === "SREM") throw new Error("NOPERM");
    return run(command);
  }) as typeof store.run;
  const unfenced = ["6", "list", "marks", "agreed", "left", "company", "index", "row2", "", "{}", "", "", "0", "0", "0", "store", "1900000000"];
  // Each script reads the row once, as its Lua does: an injection that counts or refuses a read sees no other.
  for (const [script, rest] of [["contact-fenced-write-if:v7", ["7", ...keys, "index", "once", "", "{}", "", "", "0", "0", "0", "100", "store", "1900000000"]], ["contact-write-if:v5", ["6", "list", "marks", "agreed", "left", "company", "index", "twice", "", "{}", "", "", "0", "0", "0", "store", "1900000000"]]] as const) {
    let reads = 0;
    const refusing = store.run;
    store.run = ((command: (string | number)[]) => {
      if (command[0] === "HGET" && command[1] === "list") reads += 1;
      return run(command);
    }) as typeof store.run;
    assert.equal(run(["EVAL", `-- marktmorgen:${script}\n`, ...rest]), 1);
    store.run = refusing;
    assert.equal(reads, 1);
    run(["SREM", "index", "store"]);
  }
  for (const [script, rest, calls] of [["contact-fenced-write-if:v7", ["7", ...keys, "index", "row2", "", "{}", "", "", "0", "0", "0", "100", "store", "1900000000"], 3], ["contact-write-if:v5", unfenced, 2]] as const) {
    before = store.scriptCalls;
    assert.equal(run(["EVAL", `-- marktmorgen:${script}\n`, ...rest]), 3);
    assert.equal(store.scriptCalls - before, calls);
    assert.equal(run(["SISMEMBER", "index", "store"]), 0);
  }
});

test("stand-in: the fenced write is refused by a fence that is gone, and lifts no mark behind one that never ends", () => {
  const store = stillStore();
  const mark = "-1000"; // Before any time at all, so only the check that the fence ends refuses it.
  store.run(["HSET", "marks", "print", mark]);
  const write = (print: string, lift: string) => store.run(["EVAL", "-- marktmorgen:contact-fenced-write-if:v7\n", "6", "list", "marks", "agreed", "left", "fence", "company",
    "row", "", "{}", print, print === "" ? "" : createHash("sha1").update(mark).digest("hex"), lift, "0", "0", "100"]);
  assert.equal(write("", "0"), 2);
  store.run(["SET", "fence", "1"]);
  assert.equal(write("print", "1"), 2);
  assert.deepEqual([store.run(["HGET", "list", "row"]), store.run(["HGET", "marks", "print"])], [null, mark]);
  assert.equal(write("", "0"), 1);
});

test("stand-in: a count keeps the key's expiry, as Redis does", () => {
  const store = stillStore();
  store.run(["SET", "k", "5", "EX", 100]);
  store.run(["INCR", "k"]);
  assert.equal(store.run(["TTL", "k"]), 100);
});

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
  // Writes the commands in one go, as a pipeline when there are several, and reads one whole reply for each.
  const exchange = (commands: string[][]) =>
    new Promise<string>((resolve, reject) => {
      const socket = createConnection({ host: "127.0.0.1", port });
      let buffer = Buffer.alloc(0);
      socket.once("error", reject);
      socket.once("connect", () => socket.write(commands.map((command) => `*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")).join("")));
      socket.on("data", (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk]);
        const replies = wholeReplies(buffer, commands.length);
        if (replies !== null) {
          socket.end();
          resolve(replies);
        }
      });
    });
  const send = (command: string[]) => exchange([command]);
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
    for (const one of cases) {
      const [start, command, reply] = one;
      await send(["DEL", "k"]);
      if (isHash(start)) await send(["HSET", "k", "a", "1"]);
      else if (start !== null) await send(["SET", "k", start]);
      assert.equal(await send(command), typeof reply === "string" ? `:${reply}\r\n` : `-${reply.error}\r\n`, label(one));
    }
    // The pipeline: every command runs, the count is refused, the EXPIRE still applies.
    await send(["DEL", "k"]);
    const sent = Date.now();
    assert.equal(await exchange(REFUSED_THEN_EXPIRE), `+OK\r\n-${NOT_INTEGER}\r\n:1\r\n`);
    // A real clock runs: the TTL is the long expiry less the whole seconds since the EXPIRE was sent, at most, and
    // never -1 (no expiry) or -2 (no key), however long the test took (review of #5900, N3, A6 and N7).
    const ttl = Number((await send(["TTL", "k"])).slice(1, -2));
    const passed = Math.ceil((Date.now() - sent) / 1000);
    assert.ok(ttl > 0 && ttl <= LONG && ttl >= LONG - passed, `TTL ${ttl} after ${passed} s`);
    // The same with a command of the wrong arity: refused alone, and the command after it still runs
    // (tests/redis-memory-arity.test.ts holds the stand-in to this).
    await send(["DEL", "before", "bad", "after"]);
    const arityPipe = [["SET", "before", "kept"], ["HSET", "bad"], ["SET", "after", "applied"]];
    assert.equal(await exchange(arityPipe), `+OK\r\n-ERR wrong number of arguments for 'hset' command\r\n+OK\r\n`);
    assert.equal(await send(["GET", "after"]), "$7\r\napplied\r\n");
    assert.equal(await send(["EXISTS", "bad"]), ":0\r\n");
    await send(["DEL", "k"]);
    await send(["HSET", "k", "a", "1"]);
    assert.match(await send(["INCR", "k"]), /^-WRONGTYPE /);
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
