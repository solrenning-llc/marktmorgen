/** What the daily sweep pays to give back a replaced file's room: the script's EVAL and each call inside it, and its bytes. Synthetic only. */
import assert from "node:assert/strict";
import test from "node:test";
import { OWED_GIVE_BACK, OWED_SECONDS } from "@/lib/assignment";
import * as costs from "./plan-cost-registry";
import { store as redis } from "./redis-stub";

test("the clamping give-back's measured calls fit inside the sweep price", async () => {
  redis.clear();
  const room = "a".repeat(64), owed = `nl:tasks:owed:${"b".repeat(40)}`, counter = `nl:tasks:bytes:${room}`;
  const mark = `1000|${room}`;
  await redis.pipeline([["SET", owed, mark], ["SET", counter, "1"]]);
  const before = redis.scriptCalls;
  const calls: string[] = [], original = redis.run.bind(redis);
  redis.run = command => { calls.push(String(command[0])); return original(command); };
  let result: unknown;
  try { result = await redis.pipeline([["EVAL", OWED_GIVE_BACK, 2, owed, counter, mark, "1000"]]); }
  finally { redis.run = original; }
  assert.deepEqual(result, [0]);
  assert.deepEqual(calls, ["EVAL", "GET", "DEL", "EXISTS", "DECRBY", "SET"]);
  assert.equal(redis.scriptCalls - before, calls.length - 1, "the model bills each call inside the script");
  // Fourteen is the sweep price before the owed-file feature; SET note + GET are outside this EVAL.
  assert.ok(costs.TASK_SWEEP_COMMANDS >= 14 + 2 + calls.length, `${costs.TASK_SWEEP_COMMANDS} priced; at least ${14 + 2 + calls.length} measured`);
});

test("the added transport allowance covers serialized inputs and replies, including the Lua", () => {
  const room = "a".repeat(64), owed = `nl:tasks:owed:${"b".repeat(40)}`, counter = `nl:tasks:bytes:${room}`;
  const amount = "9007199254740991", mark = `${amount}|${room}`;
  const messages = [
    [["SET", owed, mark, "EX", OWED_SECONDS]], [{ result: "OK" }],
    [["GET", owed]], [{ result: mark }],
    [["EVAL", OWED_GIVE_BACK, 2, owed, counter, mark, amount]], [{ result: -9007199254740991 }],
  ];
  const measured = messages.reduce((n, body) => n + Buffer.byteLength(JSON.stringify(body)), 0);
  const named: Record<string, unknown> = costs;
  const allowance = named.TASK_SWEEP_OWED_BYTES;
  assert.ok(typeof allowance === "number" && allowance >= measured, `serialized JSON ${measured} bytes; priced ${String(allowance)}`);
});
