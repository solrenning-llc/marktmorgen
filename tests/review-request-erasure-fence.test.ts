/**
 * #4464 (Codex): a review request reads whether the buyer was deleted from the store, then writes a stop link with their
 * address and puts their email in the batch. A deletion that finished in between left the link behind and the email went.
 * The link is now written only while the address is not deleted, its erasure note first, and who was deleted is read once
 * more just before the batch goes. Synthetic store, order and providers; the in-memory Redis.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { grantUnlessErased } from "@/lib/order-data";
import { erasePerson } from "@/lib/person-erasure";
import { mintReviewLink } from "@/lib/review-proof";
import { sendReviewRequests } from "@/lib/review-requests";
import { ASK_DUE_KEY, askMember, scheduleReviewAsk } from "@/lib/review-ask";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductLink, setReviewAsk, setStripeAccount, setSubscription, storeForEmail, storeForHandle } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
const person = "review-person@example.test";
const reference = "cs_test_ReviewProof001";
async function setup() {
  redis.clear();
  const owner = "review-owner@example.test";
  const batches: { to: string | string[] }[][] = [];
  let productId = "";
  const now = Math.floor(Date.now() / 1000);
  const paidAt = now - 8 * 86400;
  process.env.STRIPE_SECRET_KEY = "sk_test_reviews_only_a_stand_in";
  // Existing allowlisted synthetic provider credential; never a live account.
  process.env.RESEND_API_KEY = "re_test_updates_only_a_stand_in";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "api.resend.com" && url.pathname === "/emails/batch") {
      const batch = JSON.parse(String(init?.body)); batches.push(batch);
      return Response.json({ data: batch.map((_: unknown, i: number) => ({ id: `synthetic_${i}` })) });
    }
    if (url.hostname !== "api.stripe.com") throw new Error("No real provider call allowed");
    if (url.pathname === `/v1/checkout/sessions/${reference}`) return Response.json({
      id: reference, object: "checkout.session", mode: "payment", status: "complete", payment_status: "paid",
      created: paidAt, amount_total: 2700, currency: "usd", customer_details: { email: person },
      metadata: { store: "reviewproof", product: productId },
      payment_intent: { id: "pi_ReviewProof001", status: "succeeded", latest_charge: { id: "ch_ReviewProof001", amount: 2700, amount_refunded: 0, disputed: false, refunded: false } },
    });
    return Response.json({ object: "list", data: [], has_more: false });
  }) as typeof fetch;
  await claimHandle(owner, "reviewproof", "Review Proof", "");
  await ensureStatsId(owner); await ensureListId(owner);
  await setStripeAccount(owner, "acct_1TestHarbor0001", true);
  await setSubscription(owner, { customerId: "cus_ReviewProof", subscriptionId: "sub_ReviewProof", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(owner, { fromName: "Review Proof", address: "1 Example St, Example City" });
  await setReviewAsk(owner, { days: 7 });
  const made = await addProduct(owner, "Review evidence", "", "27", null);
  assert.ok(made.ok); productId = made.product.id;
  await setProductLink(owner, productId, "https://example.com/review");
  const shop = (await storeForEmail(owner))!;
  assert.equal(await scheduleReviewAsk(shop, reference, paidAt), true);
  const member = askMember({ statsId: shop.statsId!, handle: shop.handle, reference, paidAt });
  const base = redis.pipeline.bind(redis);
  // MemoryRedis lacks ZADD XX. Match native Redis 7.4.2's existing-member
  // update here, without changing the worker or weakening the retry assertion.
  const original: typeof redis.pipeline = async commands => {
    if (!commands.some(c => c[0] === "ZADD" && c[1] === ASK_DUE_KEY && c[2] === "XX")) return base(commands);
    const replies: unknown[] = [];
    for (const c of commands) {
      if (c[0] === "ZADD" && c[1] === ASK_DUE_KEY && c[2] === "XX" && c.length === 5) {
        if (redis.run(["ZSCORE", ASK_DUE_KEY, c[4]]) !== null) redis.run(["ZADD", ASK_DUE_KEY, c[3], c[4]]);
        replies.push(0);
      } else replies.push(...await base([c]));
    }
    return replies;
  };
  redis.pipeline = original;
  return { shop, now, member, batches, original, base };
}

type Commands = (string | number)[][];
/** Every link with the buyer's address in it: the stop link and the link to write the review. */
const grants = () => redis.keys().filter((key) => key.startsWith("nl:rev:stop:") || key.startsWith("nl:rev:link:"));
const writesLink = (commands: Commands) => commands[0]?.[0] === "EVAL" && commands.some((c) => c.some((part) => String(part).startsWith("nl:rev:stop:")));
/** The last look is the only call that is one HMGET of the store's deleted people. */
const lastLook = (commands: Commands) => commands.length === 1 && commands[0][0] === "HMGET" && String(commands[0][1]).startsWith("nl:erased:");
const writesNote = (commands: Commands) => commands[0]?.[0] === "ZADD" && String(commands[0][3]).startsWith("nl:rev:stop:");

/** One run of the job, with the person deleted from the store `before` or after the first call that `when` names. */
async function race(when: (commands: Commands) => boolean, before: boolean, load: typeof storeForHandle = storeForHandle) {
  const oldFetch = globalThis.fetch;
  const r = await setup();
  let erased: { ok: boolean } | null = null;
  let looks = 0;
  try {
    redis.pipeline = (async (commands: Commands) => {
      if (lastLook(commands)) looks += 1;
      const now = !erased && when(commands);
      if (now) erased = { ok: false };
      if (now && before) erased = await erasePerson(r.shop, person, { kind: "person" });
      const replies = await r.original(commands);
      if (now && !before) erased = await erasePerson(r.shop, person, { kind: "person" });
      return replies;
    }) as typeof redis.pipeline;
    const result = await sendReviewRequests(load, Date.now() + 20000, r.now);
    redis.pipeline = r.original;
    const left = redis.run(["ZSCORE", ASK_DUE_KEY, r.member]);
    const month = Math.max(0, ...redis.keys().filter((key) => key.startsWith("nl:mail:used:")).map((key) => Number(redis.run(["GET", key]))));
    // A second run finds nothing to send either.
    await sendReviewRequests(storeForHandle, Date.now() + 20000, r.now + 86_400);
    return { erased: (erased as { ok: boolean } | null)?.ok, result, left, emails: r.batches.flat().length, grants: grants().length, month, looks };
  } finally {
    redis.pipeline = r.base;
    globalThis.fetch = oldFetch;
  }
}
const GONE = { erased: true, result: { sent: 0, dropped: 1, waiting: 0 }, left: null, emails: 0, grants: 0, month: 0, looks: 0 };

const writesReviewNote = (commands: Commands) => commands[0]?.[0] === "ZADD" && String(commands[0][3]).startsWith("nl:rev:link:");
const writesReviewLink = (commands: Commands) => commands[0]?.[0] === "EVAL" && commands.some((c) => c.some((part) => String(part).startsWith("nl:rev:link:")));
test("deleted around the review link's own note or write: that link, with the address in it, is not kept either", async () => {
  assert.deepEqual(await race(writesReviewNote, true), GONE);
  assert.deepEqual(await race(writesReviewNote, false), GONE);
  assert.deepEqual(await race(writesReviewLink, true), GONE);
  assert.deepEqual(await race(writesReviewLink, false), GONE);
});
test("deleted right before the stop link is written: no link, no email, and the order leaves the list", async () => {
  assert.deepEqual(await race(writesLink, true), GONE);
});
test("deleted between the link's note and the link", async () => {
  assert.deepEqual(await race(writesNote, false), GONE);
});
test("deleted after the link was written, while the batch is prepared: the link goes and no email is sent", async () => {
  assert.deepEqual(await race(writesLink, false), { ...GONE, looks: 1 });
});

test("the same for a store read before it had a list: who was deleted is asked on the list it has by then (#5167)", async () => {
  const beforeItsList = async (handle: string) => {
    const found = await storeForHandle(handle);
    return found && { ...found, listId: null };
  };
  assert.deepEqual(await race(writesLink, true, beforeItsList), GONE);
  assert.deepEqual(await race(writesLink, false, beforeItsList), { ...GONE, looks: 1 });
});

/** One run with the first call that `when` names answered by `reply`; then a healthy run. */
async function unknown(when: (commands: Commands) => boolean, reply: unknown) {
  const oldFetch = globalThis.fetch;
  const oldError = console.error;
  const r = await setup();
  console.error = () => {};
  let met = false;
  try {
    redis.pipeline = (async (commands: Commands) => {
      if (met || !when(commands)) return r.original(commands);
      met = true;
      return reply;
    }) as typeof redis.pipeline;
    const first = await sendReviewRequests(storeForHandle, Date.now() + 20000, r.now);
    redis.pipeline = r.original;
    const emails = r.batches.flat().length;
    const second = await sendReviewRequests(storeForHandle, Date.now() + 20000, r.now + 86_400);
    return { met, first: first.sent, emails, second: second.sent };
  } finally {
    console.error = oldError;
    redis.pipeline = r.base;
    globalThis.fetch = oldFetch;
  }
}
const ASKED_AGAIN = { met: true, first: 0, emails: 0, second: 1 };
test("an erasure note, a link or a last look not answered whole sends nothing now, and the next run sends once", async () => {
  for (const reply of [[], ["x", 0, 1], [1, 0]]) assert.deepEqual(await unknown(writesNote, reply), ASKED_AGAIN);
  for (const reply of [[], [null], [["OK"]]]) assert.deepEqual(await unknown(writesLink, reply), ASKED_AGAIN);
  for (const reply of [[], [null], [[]]]) assert.deepEqual(await unknown(lastLook, reply), ASKED_AGAIN);
});

test("(control) nobody deleted: one email, its stop link and its review link", async () => {
  const r = await race(() => false, true);
  assert.deepEqual([r.result, r.emails, r.grants, r.month], [{ sent: 1, dropped: 0, waiting: 0 }, 1, 2, 1]);
});

test("a store whose list has deleted nobody: its link is written", async () => {
  redis.clear();
  assert.equal(await grantUnlessErased({ statsId: "statsofnolist", listId: "listofnobody" }, person, ["SET", "nl:rev:stop:nolist", "{}", "EX", 60]), true);
  assert.equal(redis.run(["GET", "nl:rev:stop:nolist"]), "{}");
});

test("Redis lost from the last look to the end of the run: the order still waits, and the next day's run asks", async () => {
  const oldFetch = globalThis.fetch;
  const oldError = console.error;
  const r = await setup();
  console.error = () => {};
  try {
    let lost = false;
    redis.pipeline = (async (commands: Commands) => {
      if (lastLook(commands)) lost = true;
      if (lost) throw new Error("synthetic outage");
      return r.original(commands);
    }) as typeof redis.pipeline;
    await sendReviewRequests(storeForHandle, Date.now() + 20000, r.now).catch(() => null);
    assert.equal(lost, true);
    redis.pipeline = r.original;
    const claims = redis.keys().filter((key) => key.startsWith("nl:rev:ask:") && Number(redis.run(["TTL", key])) > 3_600);
    assert.deepEqual([r.batches.flat().length, claims], [0, []], "nothing went, and no claim outlives its hour");
    redis.advance(3_700_000);
    await sendReviewRequests(storeForHandle, Date.now() + 20000, r.now + 86_400);
    assert.equal(r.batches.flat().length, 1);
  } finally {
    console.error = oldError;
    redis.pipeline = r.base;
    globalThis.fetch = oldFetch;
  }
});

test("a review link asked for somebody deleted from the store is no link", async () => {
  const oldFetch = globalThis.fetch;
  const r = await setup();
  try {
    assert.match(String(await mintReviewLink(r.shop, reference, person)), /^[0-9a-f]{48}$/);
    assert.equal((await erasePerson(r.shop, person, { kind: "person" })).ok, true);
    assert.deepEqual([await mintReviewLink(r.shop, reference, person), grants()], [null, []]);
  } finally {
    redis.pipeline = r.base;
    globalThis.fetch = oldFetch;
  }
});

test("a review link whose write lands and then fails leaves no link behind", async () => {
  const oldFetch = globalThis.fetch;
  const r = await setup();
  let written = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await r.base(commands);
    if (commands[0]?.[0] !== "EVAL" || !String(commands[0][3]).startsWith("nl:rev:link:")) return replies;
    written = grants().length;
    throw new Error("Redis request timed out");
  }) as typeof redis.pipeline;
  try {
    await assert.rejects(mintReviewLink(r.shop, reference, person), /timed out/);
    assert.deepEqual([written, grants()], [1, []]);
  } finally {
    redis.pipeline = r.base;
    globalThis.fetch = oldFetch;
  }
});

test("one deleted in a batch whose order does not leave the list at once: the others' emails go, counted once", async () => {
  const oldFetch = globalThis.fetch;
  const oldError = console.error;
  const r = await setup();
  console.error = () => {};
  const second = `${reference.slice(0, -3)}002`;
  const stripe = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (!url.includes(`/v1/checkout/sessions/${second}`)) return stripe(input, init);
    const first = await (await stripe(url.replace(second, reference), init)).json() as Record<string, unknown>;
    return Response.json({ ...first, id: second, customer_details: { email: "other-buyer@example.test" }, payment_intent: { ...(first.payment_intent as object), id: "pi_ReviewProof002" } });
  }) as typeof fetch;
  try {
    assert.equal(await scheduleReviewAsk(r.shop, second, r.now - 8 * 86400), true);
    let looked = false;
    let lost = 0;
    redis.pipeline = (async (commands: Commands) => {
      if (looked && !lost && commands.some((c) => c[0] === "ZREM" && c[1] === ASK_DUE_KEY)) {
        lost += 1;
        throw new Error("synthetic: no answer");
      }
      if (lastLook(commands) && !looked) {
        await erasePerson(r.shop, person, { kind: "person" });
        looked = true;
      }
      return r.original(commands);
    }) as typeof redis.pipeline;
    const month = () => redis.keys().filter((key) => key.startsWith("nl:mail:used:")).map((key) => String(redis.run(["GET", key])));
    await sendReviewRequests(storeForHandle, Date.now() + 20000, r.now);
    redis.pipeline = r.original;
    assert.deepEqual([lost, r.batches.flat().map((email) => [email.to].flat()[0]), month()], [1, ["other-buyer@example.test"], ["1"]]);
    await sendReviewRequests(storeForHandle, Date.now() + 20000, r.now + 86_400);
    assert.deepEqual([r.batches.flat().length, month(), redis.run(["ZSCORE", ASK_DUE_KEY, r.member])], [1, ["1"], null]);
  } finally {
    console.error = oldError;
    redis.pipeline = r.base;
    globalThis.fetch = oldFetch;
  }
});
