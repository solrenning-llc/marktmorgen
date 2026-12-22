/**
 * The stand-in's HSET answers how many fields are new, as Redis does: 0 when every field was already there (issue #5918,
 * item 12). Before, it always answered 1, so a script that returns HSET's reply answered differently on the stand-in:
 * KEEP_OPEN_IF_LIVE (lib/paypal-payouts.ts) answered [1,0] for a batch already kept, where Redis answers [0,0]. With
 * REDIS_ARITY_SERVER naming a Redis 7 server binary, every case below also runs on a private real Redis, whose replies
 * must be the ones written here.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { MemoryRedis } from "@/lib/redis-memory";

const OPEN = readFileSync("lib/paypal-payouts.ts", "utf8").match(/const KEEP_OPEN_IF_LIVE = `([^`]*)`/)?.[1] ?? "";

/** The keys set before, a command, and Redis's reply as it is written on the wire. */
type Case = [setup: string[][], command: string[], reply: string];
const CASES: Case[] = [
  [[], ["HSET", "h", "f", "v"], ":1\r\n"],
  [[["HSET", "h", "f", "old"]], ["HSET", "h", "f", "new"], ":0\r\n"],
  [[["HSET", "h", "f", "old"]], ["HSET", "h", "f", "new", "g", "v", "i", "w"], ":2\r\n"],
  [[], ["HSET", "h", "f", "a", "f", "b"], ":1\r\n"],
  [[["SET", "live", "ref"], ["HSET", "open", "b", "old"], ["SADD", "stores", "sid"]], ["EVAL", OPEN, "4", "live", "erasing", "open", "stores", "f", "b", "v", "sid", "", "ref"], "*2\r\n:0\r\n:0\r\n"],
  [[["SET", "live", "ref"]], ["EVAL", OPEN, "4", "live", "erasing", "open", "stores", "f", "b", "v", "sid", "", "ref"], "*2\r\n:1\r\n:1\r\n"],
];

/** The reply as the stand-in gives it, written as Redis writes it: a whole number, or an array of them. */
const wire = (reply: unknown): string => (Array.isArray(reply) ? `*${reply.length}\r\n${reply.map(wire).join("")}` : `:${reply}\r\n`);

test("the KEEP_OPEN_IF_LIVE script is read from its file", () => assert.match(OPEN, /^-- marktmorgen:paypal-open-live:v3\n/));

for (const [setup, command] of CASES) {
  test(`stand-in: ${command[0] === "EVAL" ? "KEEP_OPEN_IF_LIVE" : command.join(" ")}${setup.length ? " after " + setup.map((c) => c.join(" ")).join("; ") : ""}`, () => {
    const store = new MemoryRedis();
    for (const one of setup) store.run(one);
    assert.equal(wire(store.run(command)), CASES.find((c) => c[1] === command)![2]);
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
    for (const [setup, command, reply] of CASES) {
      await send(["FLUSHALL"]);
      for (const one of setup) await send(one);
      assert.equal(await send(command), reply, command[0] === "EVAL" ? "KEEP_OPEN_IF_LIVE" : command.join(" "));
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
