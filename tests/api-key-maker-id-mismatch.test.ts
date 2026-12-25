/** #5432: a damaged identity tuple must not prevent a teammate's keys being paused. Synthetic Redis only. */
import assert from "node:assert/strict";
import test from "node:test";
import { MAX_KEYS, listKeys, makeKey, rewriteMakers, type KeyMaker } from "@/lib/api-keys";
import { leftTeam, makerFor } from "@/lib/api-key-pause";
import { putMember } from "@/lib/team";
import { claimHandle, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";

async function made(sid: string, name: string, maker: KeyMaker) {
  const result = await makeKey(sid, name, Date.now(), false, "none", maker);
  if (!result.ok) throw new Error("Synthetic key creation failed");
  return result.made.id;
}

async function mismatch(sid: string, field: string, named: string) {
  const key = `nl:api:keys:${sid}`;
  const [raw] = await redis.pipeline([["HGET", key, field]]);
  assert.equal(typeof raw, "string");
  const damaged = JSON.stringify({ ...JSON.parse(raw as string), id: named });
  await redis.pipeline([["HSET", key, field, damaged]]);
  return damaged;
}

test("maker rewrites skip a mismatched field, including one naming another existing key", async () => {
  for (const alias of [false, true]) {
    redis.clear();
    const sid = "c".repeat(32);
    const maker: KeyMaker = { owner: false, by: "d".repeat(40), step: true };
    const odd = await made(sid, "Damaged", maker);
    const fine = await made(sid, "Matching", maker);
    const owner = await made(sid, "Owner", { owner: true, by: "", step: true });
    const damaged = await mismatch(sid, odd, alias ? fine : "bbbbbbbbbbbb");
    const next: KeyMaker = { owner: false, by: "", step: true, left: true };
    assert.deepEqual(await rewriteMakers(sid, (value) => value.by === maker.by ? next : null), [fine]);
    const [rows] = await redis.pipeline([["HMGET", `nl:api:keys:${sid}`, odd, fine, owner]]);
    assert.ok(Array.isArray(rows));
    assert.equal(rows[0], damaged, "the inconsistent record is not operated on by its embedded id");
    assert.deepEqual(JSON.parse(String(rows[1])).maker, next);
    assert.equal(JSON.parse(String(rows[2])).maker.owner, true);
  }
});

test("leftTeam still pauses a matching key when another key has an inconsistent identity", async () => {
  redis.clear();
  const owner = "owner-maker-mismatch@example.com";
  const teammate = "teammate-maker-mismatch@example.com";
  await claimHandle(owner, "makermismatch", "Synthetic", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setSubscription(owner, { customerId: "cus_MakerMismatch", subscriptionId: "sub_MakerMismatch", active: true, period: paidPeriod() });
  const store = (await storeForEmail(owner))!;
  await putMember(store, teammate, "admin");
  const maker = makerFor(store.sid, "admin", teammate, true);
  assert.ok(maker.by);
  const odd = await made(store.sid, "Damaged", maker);
  const fine = await made(store.sid, "Matching", maker);
  const damaged = await mismatch(store.sid, odd, "bbbbbbbbbbbb");
  const exit = await leftTeam(store, teammate);
  assert.deepEqual(exit.left, ["Matching"]);
  const [held, rewritten, unchanged] = await redis.pipeline([
    ["HGET", `nl:api:hold:${store.sid}`, fine],
    ["HGET", `nl:api:keys:${store.sid}`, fine],
    ["HGET", `nl:api:keys:${store.sid}`, odd],
  ]);
  assert.equal(held, "left");
  assert.equal(JSON.parse(String(rewritten)).maker.left, true);
  assert.equal(JSON.parse(String(rewritten)).maker.by, "");
  assert.equal(unchanged, damaged);
});

test("a record the studio cannot list never holds one of the places the creator sees", async () => {
  redis.clear();
  const sid = "e".repeat(32);
  const maker: KeyMaker = { owner: true, by: "", step: true };
  const ids: string[] = [];
  for (let i = 0; i < MAX_KEYS; i += 1) ids.push(await made(sid, `Key ${i}`, maker));
  assert.deepEqual(await makeKey(sid, "One more", Date.now(), false, "none", maker), { ok: false, reason: "full" }, "every place is a key the creator sees");
  const sent = redis.pipeline.bind(redis);
  let writes = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    writes += commands.filter(([name]) => name === "SET" || name === "HSET").length;
    return sent(commands);
  }) as typeof redis.pipeline;
  await makeKey(sid, "Still full", Date.now(), false, "none", maker);
  redis.pipeline = sent;
  assert.equal(writes, 0, "a full list is said before anything is written");
  await mismatch(sid, ids[0], "bbbbbbbbbbbb");
  await redis.pipeline([["HSET", `nl:api:keys:${sid}`, ids[1], "{"]]);
  assert.equal((await listKeys(sid)).length, MAX_KEYS - 2);
  const again = await makeKey(sid, "In their place", Date.now(), false, "none", maker);
  assert.equal(again.ok, true, "a place is free on the screen, so a key can be made");
  await made(sid, "The other place", maker);
  assert.equal((await listKeys(sid)).length, MAX_KEYS);
  assert.deepEqual(await makeKey(sid, "Too many", Date.now(), false, "none", maker), { ok: false, reason: "full" }, "the limit is still the limit");
  const real = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "HGETALL" ? ["not a list"] : real(commands))) as typeof redis.pipeline;
  const unread = await makeKey(sid, "Unread", Date.now(), false, "none", maker);
  redis.pipeline = real;
  assert.deepEqual(unread, { ok: false, reason: "unavailable" }, "a list that does not read is not a full one");
});
