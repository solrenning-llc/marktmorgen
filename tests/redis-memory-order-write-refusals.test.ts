/**
 * ORDER_WRITE (lib/order-data.ts) runs each command under pcall and answers a refused one as ORDER_WRITE_ERROR and the
 * Redis error. On a key of another kind, the stand-in answered a bare "WRONGTYPE" of its own for HSET, HSETNX, HINCRBY
 * and SADD, before the command's arity and values were checked (issue #5918, item 6). Redis checks those first: a missing
 * argument is "ERR Wrong number of args calling Redis command from script", a bad HINCRBY amount is the integer error,
 * and only then comes the whole WRONGTYPE message. With REDIS_ARITY_SERVER naming a Redis 7 server binary, every case
 * also runs on a private real Redis, whose replies must be the ones written here.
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

/** One command written by ORDER_WRITE on a string key "k", and the error it is answered with (nothing is charged). */
const CASES: [command: string[], error: string][] = [
  [["HINCRBY", "2", "2", "f", "x"], INTEGER],
  [["HINCRBY", "2", "1", "f"], ARITY],
  [["HINCRBY", "2", "2", "f", "1"], WRONGTYPE],
  [["HSET", "2", "1", "f"], ARITY],
  [["HSET", "2", "2", "f", "v"], WRONGTYPE],
  [["HSETNX", "2", "1", "f"], ARITY],
  [["SADD", "2", "0"], ARITY],
  [["SADD", "2", "1", "m"], WRONGTYPE],
];

const evalOf = (command: string[]) => ["EVAL", ORDER_WRITE, "2", "room", "k", "1", ...command];
const label = (command: string[]) => `${command[0]} with ${command.length - 3} argument(s) after the key`;

/** ORDER_WRITE's reply, {0, error}, as Redis writes it on the wire. */
const expected = (error: string) => `*2\r\n:0\r\n$${Buffer.byteLength(ERROR + error)}\r\n${ERROR}${error}\r\n`;

test("ORDER_WRITE is read from its file", () => assert.match(ORDER_WRITE, /^-- marktmorgen:order-write:v1\n/));

for (const [command, error] of CASES) {
  test(`stand-in: ORDER_WRITE, ${label(command)} on a string key, is answered "${error}", and the key is kept`, () => {
    const store = new MemoryRedis();
    store.run(["SET", "k", "v"]);
    assert.deepEqual(store.run(evalOf(command)), [0, ERROR + error]);
    assert.equal(store.run(["GET", "k"]), "v");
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
    for (const [command, error] of CASES) {
      await send(["FLUSHALL"]);
      await send(["SET", "k", "v"]);
      assert.equal(await send(evalOf(command)), expected(error), label(command));
      assert.equal(await send(["GET", "k"]), "$1\r\nv\r\n", `${label(command)}, then GET k`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
