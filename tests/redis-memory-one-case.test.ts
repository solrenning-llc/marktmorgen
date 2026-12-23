/**
 * Each command the stand-in (lib/redis-memory.ts) runs has one `case` in its command switch (issue #5918, item 2). A
 * second `case "LPOP"` sat below the first and was never reached: it said LPOP took no count check and answered nil,
 * while the first one, which runs, refuses a count. A reader, or a fix made to the wrong one, could take it for the
 * one that runs. The second is gone, and this test fails on any command named twice.
 *
 * LPOP, as the one case runs it, is held to a real Redis 7 when REDIS_ARITY_SERVER names a Redis 7 server binary:
 * the first item comes off, an emptied list is gone, and a missing key answers nil.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import { createConnection, createServer } from "node:net";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { MemoryRedis } from "@/lib/redis-memory";

/** The labels of the command switch: the `case "NAME":` lines at its own depth, between `switch (name) {` and its end. */
function caseLabels(): string[] {
  const source = readFileSync("lib/redis-memory.ts", "utf8");
  const start = source.indexOf("    switch (name) {\n");
  assert.ok(start >= 0, "the command switch is found");
  const end = source.indexOf("\n    }\n", start);
  return [...source.slice(start, end).matchAll(/^ {6}case "([A-Z]+)":/gm)].map(([, name]) => name);
}

test("the command switch is read: it names many commands", () => assert.ok(caseLabels().length > 50));
test("no command has two cases in the stand-in's command switch", () => {
  const labels = caseLabels();
  assert.deepEqual(labels.filter((name, at) => labels.indexOf(name) !== at), []);
});

/** LPOP's cases: the list before, the reply, and the list after (null: the key is gone). */
const CASES: [before: string[] | null, reply: string | null, after: string[] | null][] = [
  [["a", "b"], "a", ["b"]],
  [["a"], "a", null],
  [null, null, null],
];

for (const [before, reply, after] of CASES) {
  test(`stand-in: LPOP on ${before ? `[${before.join(", ")}]` : "a missing key"} answers ${reply ?? "nil"}`, () => {
    const store = new MemoryRedis();
    if (before) store.run(["RPUSH", "k", ...before]);
    assert.equal(store.run(["LPOP", "k"]), reply);
    assert.deepEqual(store.run(["EXISTS", "k"]) === 1 ? store.run(["LRANGE", "k", "0", "-1"]) : null, after);
  });
}

test("Redis 7 answers LPOP as written here", { skip: !process.env.REDIS_ARITY_SERVER }, async () => {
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
      let buffer = "";
      socket.once("error", reject);
      socket.once("connect", () => socket.write(`*${command.length}\r\n` + command.map((text) => `$${Buffer.byteLength(text)}\r\n${text}\r\n`).join("")));
      socket.on("data", (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        // Every reply here is one line, or a bulk string of one line, or an array of such bulk strings.
        const lines = buffer.split("\r\n");
        const head = lines[0];
        const want = head.startsWith("*") ? 1 + 2 * Math.max(0, Number(head.slice(1))) : head.startsWith("$") && head !== "$-1" ? 2 : 1;
        if (lines.length > want) {
          socket.end();
          resolve(lines.slice(0, want).join("\r\n"));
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
      child.stdout.on("data", (chunk) => {
        if (/ready to accept connections/i.test(String(chunk))) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
    for (const [before, reply, after] of CASES) {
      await send(["FLUSHALL"]);
      if (before) await send(["RPUSH", "k", ...before]);
      assert.equal(await send(["LPOP", "k"]), reply === null ? "$-1" : `$${reply.length}\r\n${reply}`);
      const list = (await send(["LRANGE", "k", "0", "-1"])).split("\r\n").filter((_, at) => at > 0 && at % 2 === 0);
      assert.deepEqual((await send(["EXISTS", "k"])) === ":1" ? list : null, after);
    }
  } finally {
    child.kill("SIGTERM");
    await closed;
  }
});
