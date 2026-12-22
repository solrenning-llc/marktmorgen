/**
 * The stand-in reads the time of EXPIRE, PEXPIRE and EXPIREAT as Redis 7 does: a plain whole number in signed 64 bits,
 * and anything else ("060", "09999999999", "", " 60", "60.0", "+60", "1e3") is refused with the key left as it was
 * (issue #5930). Before, it read the time with Number(), took them all, and deleted the key on "". With
 * REDIS_ARITY_SERVER naming a Redis 7 server binary, every case below also runs on a private real Redis, whose replies
 * must be the ones written here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { MemoryRedis } from "@/lib/redis-memory";

const REFUSED = "-ERR value is not an integer or out of range\r\n";

/** A command on a key "k" set before, Redis's reply as written on the wire, and then the reply of TTL k. */
type Case = [command: string[], reply: string, ttl: string];
const CASES: Case[] = [];
for (const name of ["EXPIRE", "PEXPIRE", "EXPIREAT"]) {
  for (const time of ["060", "09999999999", "", " 60", "60.0", "+60", "1e3", "9223372036854775808"]) CASES.push([[name, "k", time], REFUSED, ":-1\r\n"]);
}
CASES.push([["EXPIRE", "k", "60"], ":1\r\n", ":60\r\n"]);
CASES.push([["EXPIRE", "k", "-1"], ":1\r\n", ":-2\r\n"]);
CASES.push([["PEXPIRE", "k", "0"], ":1\r\n", ":-2\r\n"]);
CASES.push([["EXPIREAT", "k", "1"], ":1\r\n", ":-2\r\n"]);
CASES.push([["EXPIREAT", "k", "9999999999"], ":1\r\n", ""]);

const label = (command: string[]) => command.map((part) => JSON.stringify(part)).join(" ");

/** What the stand-in answers, written as Redis writes it: a whole number, or the error. */
function standIn(store: MemoryRedis, command: string[]): string {
  try {
    return `:${store.run(command)}\r\n`;
  } catch (error) {
    return `-${(error as Error).message}\r\n`;
  }
}

for (const [command, reply, ttl] of CASES) {
  test(`stand-in: ${label(command)} answers as Redis 7, and TTL after it`, () => {
    const store = new MemoryRedis();
    store.run(["SET", "k", "v"]);
    assert.equal(standIn(store, command), reply);
    if (ttl) assert.equal(standIn(store, ["TTL", "k"]), ttl);
    else assert.ok(Number(store.run(["TTL", "k"])) > 0);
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
    for (const [command, reply, ttl] of CASES) {
      await send(["FLUSHALL"]);
      await send(["SET", "k", "v"]);
      assert.equal(await send(command), reply, label(command));
      const after = await send(["TTL", "k"]);
      if (ttl) assert.equal(after, ttl, `${label(command)}, then TTL`);
      else assert.ok(Number(after.slice(1)) > 0, `${label(command)}, then TTL`);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
