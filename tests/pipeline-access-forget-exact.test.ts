/**
 * #4799 (Codex V): taking a teammate off a store deletes the record of which sales pipelines they could open, kept
 * under their address. The deletion's answer was not read, so one that said nothing about it ended the removal as done.
 * Now only a text or null and a count of 0 or 1 is an answer; another is asked again once under the team's lock, and
 * if that says nothing either, the removal is said not to be finished. Synthetic store and Redis.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { claimHandle, ensureStatsId, ensureStoreId, storeForEmail, type Store } from "@/lib/store";
import { KeysNotSwept, dropMemberships, forgetMovedAccess, moveMemberships, putMember, readLog, readTeam, removeMember } from "@/lib/team";
import { makeKey } from "@/lib/api-keys";
import type { Role } from "@/lib/team-roles";
import { writePipelineAccess } from "@/lib/pipeline-access";
import { NextRequest } from "next/server";
import { POST as teamRoute } from "@/app/api/store/team/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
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

test("moved with the old one's record twice not known gone: the clean-up deletes it, and nobody is said to have left", async () => {
  const AFTER = "forget-access-moved@example.test";
  for (const [bad, gone] of [[2, true], [99, false]] as const) {
    const { store, asked, left } = await setup(bad, false, () => []);
    // A key from before keys kept who made them, the owner's own: what taking somebody off the team pauses.
    assert.equal((await makeKey(store.sid!, "Owner's old key")).ok, true);
    const held = () => redis.run(["HGETALL", `nl:api:hold:${store.sid}`]);
    const before = held();
    const unswept = new Map<string, Role>();
    const kept = new Set<string>();
    assert.deepEqual(await moveMemberships(MATE, AFTER, unswept, kept), []);
    assert.deepEqual([asked(), left() !== null, [...unswept], [...kept]], [2, true, [], [store.sid]]);
    await forgetMovedAccess(MATE, kept);
    assert.deepEqual([asked(), left() === null], [gone ? 3 : 4, gone]);
    assert.deepEqual([held(), (await readTeam(store.sid!)).members.map((m) => m.email)], [before, [AFTER]]);
    redis.pipeline = real;
  }
});

test("somebody on the team at that address again: the record there is left, so they can open less, never more", async () => {
  const { store, asked, left } = await setup(2, false, () => []);
  const kept = new Set<string>();
  await moveMemberships(MATE, "forget-access-moved@example.test", new Map(), kept);
  assert.equal(await putMember(store, MATE, "support"), true);
  await forgetMovedAccess(MATE, kept);
  assert.deepEqual([asked(), left() !== null], [2, true]);
  redis.pipeline = real;
});

test("the move itself repeats that deletion, beside the clean-up of the places not carried", () => {
  const route = readFileSync("app/api/auth/move/route.ts", "utf8");
  assert.match(route, /moveMemberships\(from, to, unswept, kept\)/);
  assert.match(route, /await forgetMovedAccess\(from, kept\);/);
});

test("only the record left: never told as API keys that may still work", async () => {
  process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
  const screen = readFileSync("components/team-manager.tsx", "utf8");
  const { store } = await setup(2, false, () => []);
  const press = async () => {
    const response = await teamRoute(new NextRequest(`https://marktmorgen.com/api/store/team?store=${store.sid}`, {
      method: "POST",
      headers: { "content-type": "application/json", host: "marktmorgen.com", origin: "https://marktmorgen.com", cookie: `${SESSION_COOKIE}=${await openSession(OWNER)}` },
      body: JSON.stringify({ action: "remove", email: MATE }),
    }));
    return { status: response.status, ...((await response.json()) as { ok: boolean; error?: string; message?: string }) };
  };
  const first = await press();
  assert.deepEqual([first.status, first.error, /API keys/.test(first.message ?? "API keys")], [503, "repeat_rest", false]);
  assert.ok(screen.includes(`repeat_rest: "${first.message}"`));
  assert.equal((await press()).ok, true);
  redis.pipeline = real;
});

test("a move to an address already on the team, with only the record left: cleaned up as one, and no key is said to work", async () => {
  const AFTER = "forget-access-already@example.test";
  for (const bad of [2, 99]) {
    const { store, left } = await setup(bad, false, () => []);
    assert.equal(await putMember(store, AFTER, "admin"), true);
    const unswept = new Map<string, Role>();
    const kept = new Set<string>();
    assert.deepEqual(await moveMemberships(MATE, AFTER, unswept, kept), []);
    assert.deepEqual([[...unswept], [...kept], left() !== null], [[], [store.sid], true]);
    await forgetMovedAccess(MATE, kept);
    assert.equal(left() === null, bad === 2);
    redis.pipeline = real;
  }
  // The place itself could not be carried: the clean-up takes it off, and the same failure is not told as keys either.
  const { store } = await setup(99, false, () => []);
  const dropped = await dropMemberships(MATE);
  assert.deepEqual([dropped.unswept, (await readTeam(store.sid!)).members.length], [[], 0]);
  assert.equal(JSON.stringify(await readLog(store.sid!)).includes("may still work"), false);
  redis.pipeline = real;
});

test("a teammate who leaves by themselves: what did not finish is tried once more, and they are off either way", async () => {
  process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
  for (const [bad, gone] of [[2, true], [99, false]] as const) {
    const { store, left } = await setup(bad, false, () => []);
    const answer = await teamRoute(new NextRequest(`https://marktmorgen.com/api/store/team?store=${store.sid}`, {
      method: "POST",
      headers: { "content-type": "application/json", host: "marktmorgen.com", origin: "https://marktmorgen.com", cookie: `${SESSION_COOKIE}=${await openSession(MATE)}` },
      body: JSON.stringify({ action: "leave" }),
    }));
    assert.deepEqual([answer.status, left() === null], [200, gone]);
    redis.pipeline = real;
    assert.equal(await removeMember(store, MATE), false);
  }
});

test("(control) read exactly, once, with or without a record", async () => {
  const { store, asked, left } = await setup(0, false, () => []);
  assert.equal(await removeMember(store, MATE), true);
  assert.deepEqual([asked(), left()], [1, null]);
  redis.pipeline = real;
  assert.equal(await putMember(store, MATE, "support"), true);
  assert.equal(await removeMember(store, MATE), true);
});
