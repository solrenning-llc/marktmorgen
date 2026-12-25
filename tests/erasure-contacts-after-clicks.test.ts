/**
 * A person's erasure keeps the list's row while lib/mail-clicks.ts could not
 * finish (lib/person-erasure.ts, `waits`): the row's token is the only way to
 * the key their links carried (nl:mail:mk:<key>, kept 400 days), so deleting
 * the row first would leave that key behind for good. The retry deletes both.
 *
 * The failure here is a read that throws, so this holds whatever shape checks
 * lib/mail-clicks.ts makes of its own replies.
 *
 * Synthetic data only; no provider is called.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { keyIndex, linkKeyOf, rememberLinkKeys } from "@/lib/mail-clicks";
import { agreedKey, bareContactPerson, forgetContactPerson, isMailable, leadsKey, orderRoom, readUnsubToken, tokenKey, tokensFor, unsubKey, upsertContact } from "@/lib/contacts";
import { listAsCsv } from "@/lib/free";
import { ERASERS, erasePerson } from "@/lib/person-erasure";
import { redisPipeline } from "@/lib/redis";
import { dataUsed } from "@/lib/store-data";
import { type Store, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";

type Commands = (string | number)[][];
const EMAIL = "reader@example.test";
const TOKEN = "a".repeat(40);

const original = redis.pipeline.bind(redis);
/** Throws for the pipelines `when` picks, `times` times. */
function failing(when: (commands: Commands) => boolean, times: number): () => number {
  let hit = 0;
  redis.pipeline = (async (commands: Commands) => {
    if (hit < times && when(commands)) {
      hit++;
      throw new Error("Redis request failed with status 503");
    }
    return original(commands);
  }) as typeof redis.pipeline;
  return () => hit;
}
const restore = () => {
  redis.pipeline = original as typeof redis.pipeline;
};

async function exists(key: string): Promise<boolean> {
  return (await redisPipeline([["EXISTS", key]]))[0] === 1;
}

test("the list's row is erased after the module that reads its token, and waits for it", () => {
  const at = (module: string) => ERASERS.findIndex((e) => e.module === module);
  assert.ok(at("lib/mail-clicks.ts") >= 0 && at("lib/contacts.ts") >= 0);
  assert.ok(at("lib/mail-clicks.ts") < at("lib/contacts.ts"), "a module can only wait for one that runs before it");
  assert.ok(ERASERS.find((e) => e.module === "lib/contacts.ts")?.waits?.includes("lib/mail-clicks.ts"));
  assert.equal(ERASERS.find((e) => e.module === "lib/mail-clicks.ts")?.waits, undefined);
});

test("the erasure stays incomplete when the link use could not be erased, keeps the row, and a retry deletes the link key", async () => {
  redis.clear();
  const oldFetch = globalThis.fetch;
  const oldLog = console.error;
  globalThis.fetch = async () => {
    throw new Error("No external provider allowed");
  };
  const owner = "erasure-after-owner@example.test";
  await claimHandle(owner, "erasureafter", "Erasure After", "");
  await ensureStoreId(owner);
  await ensureStatsId(owner);
  await ensureListId(owner);
  await setSubscription(owner, { customerId: "cus_ErasureAfter", subscriptionId: "sub_ErasureAfter", active: true, tier: "pro", period: paidPeriod() });
  const shop = (await storeForEmail(owner))!;
  const listId = shop.listId as string;
  await redisPipeline([
    ["HSET", leadsKey(listId), EMAIL, JSON.stringify({ agreed: true, agreedAt: "2026-11-01T00:00:00.000Z", source: "free", titles: ["Guide"], ids: ["guide1"], name: "Secret Name", tags: ["vip"], t: TOKEN, clicks: "2026-11-01T00:00:00.000Z" })],
    ["SET", agreedKey(listId), "2"],
    ["SET", unsubKey(listId), "4"],
    ["SET", tokenKey(TOKEN), `${listId}|${EMAIL}|erasureafter`],
  ]);
  await rememberLinkKeys(listId, [{ email: EMAIL, token: TOKEN }]);
  const linkKey = keyIndex(linkKeyOf(TOKEN));
  const contactRead = (commands: Commands) => commands.length === 1 && commands[0][0] === "HGET" && commands[0][1] === leadsKey(listId);
  // Only the first read of the contact's row (lib/mail-clicks.ts's) fails.
  const hits = failing(contactRead, 1);
  console.error = () => {};
  try {
    const result = await erasePerson(shop, EMAIL, { kind: "person" });
    assert.equal(hits(), 1);
    assert.equal(result.ok, false, "an erasure that may leave the link key is never said done");
    assert.ok(!result.ok && result.reason === "incomplete");
    assert.ok(result.failed.includes("lib/mail-clicks.ts"));
    assert.ok(result.waiting.includes("lib/contacts.ts"), "the list's row waits for the module that reads it");
    assert.equal(typeof (await redisPipeline([["HGET", leadsKey(listId), EMAIL]]))[0], "string", "the row, and so the token, is kept for the retry");
    assert.equal(await exists(linkKey), true);
    // Nothing but the token (#6023): no yes, so no list of those who agreed, no audience and no sequence holds them.
    const left = JSON.parse(String((await redisPipeline([["HGET", leadsKey(listId), EMAIL]]))[0])) as Record<string, unknown>;
    assert.equal(left.t, TOKEN);
    assert.deepEqual(Object.entries(left).filter(([name, value]) => name !== "t" && value !== false && String(value) !== ""), []);
    assert.equal((await listAsCsv(shop, true)).includes(EMAIL), false, "the export of those who agreed");
    assert.equal((await listAsCsv(shop, false)).includes("Secret Name"), false, "the whole list holds nothing about them");
    assert.equal(await isMailable(listId, EMAIL), false, "no sequence starts for them");
    assert.deepEqual(await redisPipeline([["GET", agreedKey(listId)], ["GET", unsubKey(listId)]]), ["1", "4"], "the counts: one fewer agreed, and those who left as they were");
    assert.equal(await exists(tokenKey(TOKEN)), true, "what the token's unsubscribe link opens stays with the token");
    // The part that failed, failing once more: the row is as it was left, and nobody else is uncounted.
    restore();
    failing(contactRead, 1);
    assert.equal((await erasePerson(shop, EMAIL, { kind: "person" })).ok, false);
    assert.deepEqual(await redisPipeline([["GET", agreedKey(listId)], ["HGET", leadsKey(listId), EMAIL]]), ["1", JSON.stringify(left)]);
    restore();
    const again = await erasePerson(shop, EMAIL, { kind: "person" });
    assert.equal(again.ok, true, "the same deletion finishes once the reads work");
    assert.deepEqual(await redisPipeline([["GET", agreedKey(listId)]]), ["1"], "and uncounts nobody else");
    assert.equal(await exists(linkKey), false, "the key their links carried is gone");
    assert.equal(await exists(tokenKey(TOKEN)), false, "and what their unsubscribe link opens, which holds their address");
    assert.equal((await redisPipeline([["HGET", leadsKey(listId), EMAIL]]))[0], null, "and so is the row");
  } finally {
    restore();
    globalThis.fetch = oldFetch;
    console.error = oldLog;
  }
});

/** A store whose list holds EMAIL as `row`, with the token's record, and one deletion of them whose clicks part fails. */
async function stoppedPartWay(name: string, row: string): Promise<{ shop: Store; listId: string }> {
  redis.clear();
  const owner = `${name}-owner@example.test`;
  await claimHandle(owner, name, "Erasure Part Way", "");
  await ensureStoreId(owner);
  await ensureStatsId(owner);
  await ensureListId(owner);
  await setSubscription(owner, { customerId: "cus_ErasurePart", subscriptionId: "sub_ErasurePart", active: true, tier: "pro", period: paidPeriod() });
  const shop = (await storeForEmail(owner))!;
  const listId = shop.listId as string;
  await redisPipeline([["HSET", leadsKey(listId), EMAIL, row], ["SET", tokenKey(TOKEN), `${listId}|${EMAIL}|${name}`]]);
  await rememberLinkKeys(listId, [{ email: EMAIL, token: TOKEN }]);
  failing((commands) => commands.length === 1 && commands[0][0] === "HGET" && commands[0][1] === leadsKey(listId), 1);
  assert.equal((await erasePerson(shop, EMAIL, { kind: "person" })).ok, false);
  restore();
  return { shop, listId };
}
const quietly = async (run: () => Promise<void>): Promise<void> => {
  const [oldFetch, oldLog] = [globalThis.fetch, console.error];
  globalThis.fetch = async () => {
    throw new Error("No external provider allowed");
  };
  console.error = () => {};
  try {
    await run();
  } finally {
    restore();
    globalThis.fetch = oldFetch;
    console.error = oldLog;
  }
};

test("somebody who says yes again before the deletion is finished can leave from the next email", () =>
  quietly(async () => {
    const { shop, listId } = await stoppedPartWay("erasureyes", JSON.stringify({ agreed: true, agreedAt: "2026-11-01T00:00:00.000Z", source: "free", titles: [], ids: [], t: TOKEN }));
    await upsertContact(listId, EMAIL, { agreed: true, explicit: true, source: "free" }, shop);
    assert.equal(await isMailable(listId, EMAIL), true, "control: their new yes counts");
    const token = (await tokensFor(listId, [EMAIL], shop.handle)).get(EMAIL);
    assert.ok(token);
    assert.equal((await readUnsubToken(token))?.email, EMAIL, "the link in the email opens");
  }));

for (const [where, room] of [["the list", (shop: Store) => shop], ["an order", (shop: Store) => orderRoom(shop)]] as const) {
  test(`the room of somebody put on the list by ${where} all comes back, also when they said yes again in between`, () =>
    quietly(async () => {
      const { shop, listId } = await stoppedPartWay("erasureroom", JSON.stringify({ agreed: false, t: TOKEN }));
      assert.equal((await erasePerson(shop, EMAIL, { kind: "person" })).ok, true);
      const used = async () => (await dataUsed(shop))?.used ?? 0;
      const yes = (title: string) => upsertContact(listId, EMAIL, { agreed: true, explicit: true, source: "free", title }, room(shop));
      const other = "other.reader@example.test";
      await upsertContact(listId, other, { agreed: true, explicit: true, source: "free", title: "x".repeat(900) }, room(shop));
      const before = await used();
      await yes("y".repeat(900));
      const full = await used();
      assert.ok(full > before, "control: their row takes room");
      await bareContactPerson(listId, EMAIL, shop);
      const bare = await used();
      assert.ok(bare < full, "what went gave its room back");
      await bareContactPerson(listId, EMAIL, shop);
      assert.equal(await used(), bare, "once");
      await yes("z".repeat(900));
      assert.ok((await used()) > bare, "their new yes is counted");
      await forgetContactPerson(listId, EMAIL, shop);
      const end = await used();
      // An order's writes are charged a little more than a deletion gives back (orderGrowth): each step's rounding at the most.
      assert.ok(end >= before && end - before <= (where === "the list" ? 0 : 700), `${end - before} left`);
    }));
}

test("somebody who had left, or whose address was taken off, is still known as such while the deletion waits", () =>
  quietly(async () => {
    for (const gone of ["complained", "bounced", undefined] as const) {
      const { listId } = await stoppedPartWay("erasuregone", JSON.stringify({ agreed: true, unsub: true, unsubAt: "2026-11-02T00:00:00.000Z", ...(gone ? { gone } : {}), titles: ["Guide"], t: TOKEN }));
      const left = JSON.parse(String((await redisPipeline([["HGET", leadsKey(listId), EMAIL]]))[0])) as Record<string, unknown>;
      assert.deepEqual([left.unsub, left.gone, left.agreed, left.unsubAt, left.titles], [true, gone, false, "", []]);
    }
  }));

test("a row that cannot be read is left as it is, and the deletion is never said finished", () =>
  quietly(async () => {
    const row = `{"agreed":true,"t":"${TOKEN}"`;
    const { shop, listId } = await stoppedPartWay("erasuretorn", row);
    assert.deepEqual(await redisPipeline([["HGET", leadsKey(listId), EMAIL]]), [row]);
    assert.equal((await erasePerson(shop, EMAIL, { kind: "person" })).ok, false);
  }));

test("control: with nothing failing, the row and the link key go in one erasure", async () => {
  redis.clear();
  const oldFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new Error("No external provider allowed");
  };
  const owner = "erasure-after-control@example.test";
  try {
    await claimHandle(owner, "erasureaftercontrol", "Erasure After Control", "");
    await ensureStoreId(owner);
    await ensureStatsId(owner);
    await ensureListId(owner);
    await setSubscription(owner, { customerId: "cus_ErasureAfterC", subscriptionId: "sub_ErasureAfterC", active: true, tier: "pro", period: paidPeriod() });
    const shop = (await storeForEmail(owner))!;
    const listId = shop.listId as string;
    await redisPipeline([["HSET", leadsKey(listId), EMAIL, JSON.stringify({ agreed: true, t: TOKEN, clicks: "2026-11-01T00:00:00.000Z" })]]);
    await rememberLinkKeys(listId, [{ email: EMAIL, token: TOKEN }]);
    const linkKey = keyIndex(linkKeyOf(TOKEN));
    const result = await erasePerson(shop, EMAIL, { kind: "person" });
    assert.equal(result.ok, true);
    assert.equal(await exists(linkKey), false);
    assert.equal((await redisPipeline([["HGET", leadsKey(listId), EMAIL]]))[0], null);
  } finally {
    globalThis.fetch = oldFetch;
  }
});

// Lead rows written by lib/free.ts before contacts gained an unsubscribe token.
for (const [i, fields] of [{}, {t:null}, {t:7}, {t:"broken"}].entries()) {
 test(`legacy Lead variant ${i} is fully erased and stays erased on retries`, async()=>{
  redis.clear();
  const owner=`legacy-erasure-${i}@example.test`;
  await claimHandle(owner,`legacyerase${i}`,"Legacy erasure","");
  await ensureStoreId(owner);await ensureStatsId(owner);await ensureListId(owner);
  await setSubscription(owner,{customerId:`cus_LegacyErase${i}`,subscriptionId:`sub_LegacyErase${i}`,active:true,tier:"pro",period:paidPeriod()});
  const shop=(await storeForEmail(owner))!;const listId=shop.listId as string;
  const legacy={agreed:false,agreedAt:"",firstAt:"2026-09-10T12:00:00.000Z",lastAt:"2026-09-10T12:00:00.000Z",titles:["Free guide"],...fields};
  const clicks=`nl:mail:clk:${listId}:${createHash("sha256").update(`nimbus-clk:${EMAIL}`).digest("hex").slice(0,32)}`;
  await redisPipeline([["HSET",leadsKey(listId),EMAIL,JSON.stringify(legacy)],["SADD",clicks,"s-0123456789abcdef-fedcba9876543210"]]);
  for(let attempt=1;attempt<=3;attempt++){
   const result=await erasePerson(shop,EMAIL,{kind:"person"});
   assert.equal(result.ok,true,`legacy row erasure attempt ${attempt} completes`);
   assert.equal((await redisPipeline([["HGET",leadsKey(listId),EMAIL]]))[0],null,"the old contact row is gone");
   assert.equal(await exists(clicks),false,"its known click set is gone");
  }
 });
}
