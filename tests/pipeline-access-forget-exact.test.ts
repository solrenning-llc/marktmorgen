/**
 * #4799 (Codex V): taking a teammate off a store deletes the record of which sales pipelines they could open, kept
 * under their address. The deletion's answer was not read, so one that said nothing about it ended the removal as done.
 * Now only a text or null and a count of 0 or 1 is an answer; another is asked again once under the team's lock, and
 * if that says nothing either, the removal is said not to be finished. Synthetic store and Redis.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { claimHandle, ensureStatsId, ensureStoreId, storeForEmail, type Store } from "@/lib/store";
import { KeysNotSwept, moveMemberships, putMember, removeMember } from "@/lib/team";
import { writePipelineAccess } from "@/lib/pipeline-access";
import { store as redis } from "./redis-stub";

const real = redis.pipeline.bind(redis);
const OWNER = "forget-access-owner@example.test";
const MATE = "forget-access-mate@example.test";

/** A store with a restricted teammate; the next `bad` deletions of the record are answered by `alter`, applied or not. */
async function setup(bad: number, applied: boolean, alter: (replies: unknown[]) => unknown): Promise<{ store: Store; asked: () => number; left: () => unknown }> {
  redis.clear();
  redis.pipeline = real;
  await claimHandle(OWNER, "forgetaccess", "Synthetic shop", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  const store = (await storeForEmail(OWNER))!;
  assert.equal(await putMember(store, MATE, "support"), true);
  await writePipelineAccess(store.statsId!, MATE, { sales0: "none" }, store);
  let asked = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.length !== 2 || commands[1][0] !== "HDEL" || !String(commands[1][1]).startsWith("nl:crm:pacc:")) return real(commands);
    asked += 1;
    if (asked > bad) return real(commands);
    return alter(applied ? await real(commands) : ["{}", 0]);
  }) as typeof redis.pipeline;
  return { store, asked: () => asked, left: () => redis.run(["HGET", `nl:crm:pacc:${store.statsId}`, MATE]) };
}

const SHAPES: [string, (replies: unknown[]) => unknown][] = [
  ["no reply", () => []],
  ["not a list", () => null],
  ["a deletion missing", (r) => [r[0], undefined]],
  ["a deletion as text", (r) => [r[0], "1"]],
  ["a deletion of two", (r) => [r[0], 2]],
  ["a record that is not text", (r) => [7, r[1]]],
  ["one reply too many", (r) => [...r, 1]],
];
for (const [label, alter] of SHAPES) {
  test(`${label}, each time: the removal is not finished`, async () => {
    const { store, asked } = await setup(99, false, alter);
    try {
      await assert.rejects(() => removeMember(store, MATE), KeysNotSwept);
      assert.equal(asked(), 2);
    } finally {
      redis.pipeline = real;
    }
  });
}

test("one unknown answer is asked again, and the record is gone", async () => {
  for (const applied of [false, true]) {
    const { store, asked, left } = await setup(1, applied, () => []);
    assert.equal(await removeMember(store, MATE), true);
    assert.deepEqual([asked(), left()], [2, null]);
    redis.pipeline = real;
  }
});

test("a teammate who moves to another address: asked again once for the old one, which is gone", async () => {
  const AFTER = "forget-access-moved@example.test";
  const { store, asked, left } = await setup(1, false, () => []);
  await moveMemberships(MATE, AFTER);
  assert.deepEqual([asked(), left(), redis.run(["HGET", `nl:crm:pacc:${store.statsId}`, AFTER]) !== null], [2, null, true]);
  redis.pipeline = real;
});

test("(control) read exactly, once, with or without a record", async () => {
  const { store, asked, left } = await setup(0, false, () => []);
  assert.equal(await removeMember(store, MATE), true);
  assert.deepEqual([asked(), left()], [1, null]);
  redis.pipeline = real;
  assert.equal(await putMember(store, MATE, "support"), true);
  assert.equal(await removeMember(store, MATE), true);
});
