/**
 * ORDER_WRITE (lib/order-data.ts) runs each command under pcall and answers a refused one as ORDER_WRITE_ERROR and the
 * Redis error. On a key of another kind, the stand-in answered a bare "WRONGTYPE" of its own for HSET, HSETNX, HINCRBY
 * and SADD, before the command's arity and values were checked (issue #5918, item 6). Redis checks those first: a missing
 * argument is "ERR Wrong number of args calling Redis command from script", a bad HINCRBY amount is the integer error,
 * and only then comes the whole WRONGTYPE message. With REDIS_ARITY_SERVER naming a Redis 7 server binary, every case
 * also runs on a private real Redis, whose replies must be the ones written here.
 *
 * Only the command table's arity is refused in the script's words: HSET k f v orphan passes the table's -4 and is refused
 * by HSET itself, "ERR wrong number of arguments for 'hset' command"; ZADD refuses a bad shape as "ERR syntax error".
 * HSETNX with a wrong number of arguments is refused with nothing changed, on a missing key or a hash, in the script and
 * as a command of its own (the script refuses it by its table, before HSETNX's own check).
 *
 * The table the stand-in holds is checked against Redis's own COMMAND INFO, and the table and the stand-in's list each
 * against the list the script itself allows (lib/order-data.ts). An item of any of them that is not read fails the test.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { MemoryRedis } from "@/lib/redis-memory";

const ORDER_WRITE = readFileSync("lib/order-data.ts", "utf8").match(/const ORDER_WRITE = `([^`]*)`/)?.[1] ?? "";
const ERROR = "\u0000order-write-error:";
const ARITY = "ERR Wrong number of args calling Redis command from script";
const WRONGTYPE = "WRONGTYPE Operation against a key holding the wrong kind of value";
const INTEGER = "ERR value is not an integer or out of range";
const SYNTAX = "ERR syntax error";

/** What key "k" holds before the command: a string, nothing, or a hash with one field. */
type Start = "string" | "none" | "hash";
const STARTS: Record<Start, string[][]> = { string: [["SET", "k", "v"]], none: [], hash: [["HSET", "k", "f0", "v0"]] };
/** One command written by ORDER_WRITE on key "k", and the error it is answered with (nothing is written or charged). */
const CASES: [start: Start, command: string[], error: string][] = [
  ["string", ["HINCRBY", "2", "2", "f", "x"], INTEGER],
  ["string", ["HINCRBY", "2", "1", "f"], ARITY],
  ["string", ["HINCRBY", "2", "2", "f", "1"], WRONGTYPE],
  ["string", ["HSET", "2", "1", "f"], ARITY],
  ["string", ["HSET", "2", "2", "f", "v"], WRONGTYPE],
  ["string", ["HSETNX", "2", "1", "f"], ARITY],
  ["string", ["SADD", "2", "0"], ARITY],
  ["string", ["SADD", "2", "1", "m"], WRONGTYPE],
  // A1: HSETNX with no value, on a missing key and on a hash.
  ["none", ["HSETNX", "2", "1", "f"], ARITY],
  ["hash", ["HSETNX", "2", "1", "f"], ARITY],
  // A2: past the table's arity, the command's own words.
  ["none", ["HSET", "2", "3", "f", "v", "orphan"], "ERR wrong number of arguments for 'hset' command"],
  ["hash", ["HSET", "2", "3", "f", "v", "orphan"], "ERR wrong number of arguments for 'hset' command"],
  ["none", ["ZADD", "2", "3", "1", "m", "2"], SYNTAX],
  ["hash", ["ZADD", "2", "3", "1", "m", "2"], SYNTAX],
  ["hash", ["EXPIRE", "2", "3", "10", "NX", "GT"], "ERR NX and XX, GT or LT options at the same time are not compatible"],
  // The table's arity, for the other commands of the list.
  ["hash", ["HDEL", "2", "0"], ARITY],
  ["hash", ["ZINCRBY", "2", "1", "1"], ARITY],
  ["none", ["INCRBY", "2", "0"], ARITY],
  ["none", ["INCR", "2", "1", "extra"], ARITY],
];

const evalOf = (command: string[]) => ["EVAL", ORDER_WRITE, "2", "room", "k", "1", ...command];
const label = (start: Start, command: string[]) => `${command[0]} with ${command.length - 3} argument(s) after the key, on ${start === "none" ? "a missing key" : `a ${start} key`}`;

/** ORDER_WRITE's reply, {0, error}, as Redis writes it on the wire. */
const expected = (error: string) => `*2\r\n:0\r\n$${Buffer.byteLength(ERROR + error)}\r\n${ERROR}${error}\r\n`;

test("ORDER_WRITE is read from its file", () => assert.match(ORDER_WRITE, /^-- marktmorgen:order-write:v1\n/));

/** Key "k" as it stands, in one comparable text. */
const kept = (store: MemoryRedis) => {
  const kind = String(store.run(["TYPE", "k"]));
  return kind === "string" ? `string ${store.run(["GET", "k"])}` : kind === "hash" ? `hash ${JSON.stringify(store.run(["HGETALL", "k"]))}` : kind;
};
const KEPT: Record<Start, string> = { string: "string v", none: "none", hash: `hash ${JSON.stringify(["f0", "v0"])}` };

for (const [start, command, error] of CASES) {
  test(`stand-in: ORDER_WRITE, ${label(start, command)}, is answered "${error}", and the key is kept`, () => {
    const store = new MemoryRedis();
    for (const setup of STARTS[start]) store.run(setup);
    assert.deepEqual(store.run(evalOf(command)), [0, ERROR + error]);
    assert.equal(kept(store), KEPT[start]);
  });
}

/**
 * The names and what stands beside each in a list written in a source file, every item of it read: one that `item` does
 * not read whole, or a list that is not there once, fails here, so no command can stand in a list and be left out of
 * what is compared.
 */
function itemsOf(source: string, list: RegExp, item: RegExp): [string, string][] {
  const found = [...source.matchAll(new RegExp(list, "g"))];
  assert.equal(found.length, 1, `${list} is there once`);
  return found[0][1].split(",").map((text) => text.trim()).filter(Boolean).map((text) => {
    const read = item.exec(text);
    assert.ok(read, `an item of ${list} that is not read: ${text}`);
    return [read[1], read[2]];
  });
}
const STAND_IN = readFileSync("lib/redis-memory.ts", "utf8");
/** The arity table the stand-in refuses by, held against Redis's COMMAND INFO too. */
const TABLE = Object.fromEntries(itemsOf(STAND_IN, /const ORDER_WRITE_ARITY: Record<string, number> = \{([^}]*)\}/, /^([A-Z]+): (-?\d+)$/).map(([name, n]) => [name, Number(n)]));
/** The commands the script itself runs (lib/order-data.ts, ORDER_WRITE's `allowed`), and the stand-in's copy of that list. */
const SCRIPT_ALLOWED = itemsOf(ORDER_WRITE, /local allowed = \{([^}]*)\}/, /^([A-Z]+)=(1)$/).map(([name]) => name).sort();
const MIRROR_ALLOWED = itemsOf(STAND_IN, /const allowed = new Set\(\[([^\]]*)\]\)/, /^"([A-Z]+)()"$/).map(([name]) => name).sort();
test("the script's own list is read (lib/order-data.ts), and nothing is put in it after", () => {
  assert.ok(SCRIPT_ALLOWED.length > 0);
  assert.deepEqual(ORDER_WRITE.match(/\ballowed\b.?/g), ["allowed ", "allowed["], "the list is written once and read once");
});
test("the stand-in's arity table names exactly the commands the script runs", () => assert.deepEqual(Object.keys(TABLE).sort(), SCRIPT_ALLOWED));
test("the stand-in's list of the script's commands is the script's own", () => assert.deepEqual(MIRROR_ALLOWED, SCRIPT_ALLOWED));

/** HSETNX as a command of its own, with a wrong number of arguments: refused, nothing written. */
const HSETNX_WRONG: string[][] = [["HSETNX", "k", "f"], ["HSETNX", "k", "f", "v", "extra"]];
const HSETNX_ERROR = "ERR wrong number of arguments for 'hsetnx' command";
for (const start of ["none", "hash"] as const) {
  for (const command of HSETNX_WRONG) {
    test(`stand-in: ${command.join(" ")} on ${start === "none" ? "a missing key" : "a hash"}, run directly, is refused and writes nothing`, () => {
      const store = new MemoryRedis();
      for (const setup of STARTS[start]) store.run(setup);
      assert.throws(() => store.run(command), { message: HSETNX_ERROR });
      assert.equal(kept(store), KEPT[start]);
    });
  }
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
    for (const [start, command, error] of CASES) {
      await send(["FLUSHALL"]);
      for (const setup of STARTS[start]) await send(setup);
      assert.equal(await send(evalOf(command)), expected(error), label(start, command));
      const kind = await send(["TYPE", "k"]);
      const after = kind === "+string\r\n" ? await send(["GET", "k"]) : kind === "+hash\r\n" ? await send(["HGETALL", "k"]) : kind;
      const want = { string: "$1\r\nv\r\n", none: "+none\r\n", hash: "*2\r\n$2\r\nf0\r\n$2\r\nv0\r\n" }[start];
      assert.equal(after, want, `${label(start, command)}, then k`);
    }
    for (const start of ["none", "hash"] as const) {
      for (const command of HSETNX_WRONG) {
        await send(["FLUSHALL"]);
        for (const setup of STARTS[start]) await send(setup);
        assert.equal(await send(command), `-${HSETNX_ERROR}\r\n`, `${command.join(" ")} on ${start}`);
        const after = start === "hash" ? await send(["HGETALL", "k"]) : await send(["TYPE", "k"]);
        assert.equal(after, start === "hash" ? "*2\r\n$2\r\nf0\r\n$2\r\nv0\r\n" : "+none\r\n", `${command.join(" ")} on ${start}, then k`);
      }
    }
    for (const [name, arity] of Object.entries(TABLE)) {
      const info = await send(["COMMAND", "INFO", name]);
      assert.match(info, new RegExp(`^\\*1\\r\\n\\*\\d+\\r\\n\\$${name.length}\\r\\n${name.toLowerCase()}\\r\\n:${arity}\\r\\n`), `${name}'s arity`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
