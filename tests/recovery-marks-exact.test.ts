/**
 * The checkout reminder's marks are read only in their exact shape (CX-123
 * rule 24/30, PF1). Before sending, lib/checkout-recovery.ts reads:
 *
 *   - the Store assistant's own mark for the checkout (EXISTS: 0 or 1);
 *   - the sent, stop and once-a-week marks (EXISTS: 0 or 1), the list
 *     contact (HGET: text or nothing) and the erasure check, as one pipeline
 *     of exactly five replies;
 *   - the two SET NX claims taken before sending ("OK" when taken, nothing
 *     when another pass holds them).
 *
 * Anything else (no reply, a cut-short pipeline, text where a number goes,
 * another number) is unknown, never "not stopped" or "taken": the reminder
 * is not sent, the checkout is not marked as sent, and UnknownReplyError
 * says why. The controls show the healthy answers still send and skip as
 * before. Synthetic records, the in-memory Redis and stand-in senders only.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { UnknownReplyError } from "@/lib/redis-reply";
import { remindAbandoned, remindAssisted } from "@/lib/checkout-recovery";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ownerKey, setProductLink, setRecovery, setStripeAccount, setSubscription, storeForEmail, storeRef } from "@/lib/store";
import { suppressCommand } from "@/lib/suppression";
import { forgetNoted, noteForErasure, notesKey } from "@/lib/erasure-index";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { STOP_LINK_FENCE_COMMANDS } from "./plan-cost-registry";

process.env.STRIPE_SECRET_KEY = "sk_test_recovery_marks_exact_only";
process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";

const sent: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") {
    if (url.pathname === "/emails/batch") {
      const batch = JSON.parse(String(init?.body)) as { to: string | string[] }[];
      for (const m of batch) sent.push([m.to].flat()[0]);
      return Response.json({ data: batch.map((_, i) => ({ id: `synthetic_${i}` })) });
    }
    const body = JSON.parse(String(init?.body)) as { to: string | string[] };
    sent.push([body.to].flat()[0]);
    return Response.json({ id: `email_${sent.length}` });
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

type Commands = (string | number)[][];
type Pipe = (commands: Commands) => Promise<unknown[]>;
/** Answers the pipelines `when` picks with `answer`, every other one as Redis would. */
async function intercept<T>(when: (commands: Commands) => boolean, answer: (commands: Commands, real: Pipe) => Promise<unknown[]>, run: () => Promise<T>): Promise<T> {
  const original = redis.pipeline;
  const real: Pipe = (commands) => original.call(redis, commands);
  redis.pipeline = (async (commands: Commands) => (when(commands) ? answer(commands, real) : real(commands))) as typeof redis.pipeline;
  try {
    return await run();
  } finally {
    redis.pipeline = original;
  }
}
/** The key a reminder's stop link is written under, "" when the call writes none: the script that reads the deletion print (keepUnlessErased, #4768) has it as its first key. */
const linkWritten = (commands: Commands): string => (commands.length === 1 && commands[0][0] === "EVAL" && String(commands[0][3]).startsWith("nl:recover:link:") ? String(commands[0][3]) : "");
/** The look at whether the store is still there, once the stop link is written. */
const isStoreLook = (commands: Commands) => commands.length === 1 && commands[0][0] === "GET" && String(commands[0][1]).startsWith("nl:store:id:");
const isLink = (commands: Commands) => linkWritten(commands) !== "";
const starts = (op: string, prefix: string) => (commands: Commands) => commands[0]?.[0] === op && String(commands[0][1]).startsWith(prefix);
const isAssisted = (commands: Commands) => commands.length === 1 && starts("EXISTS", "nl:assist:remind:")(commands);
const isMarks = (commands: Commands) => commands.length === 5 && starts("EXISTS", "nl:recover:sent:")(commands);
// Changed (rule 23, Codex N1 on #3929): the note and both claims are one script now (lib/checkout-recovery.ts
// RECOVERY_ADMIT: 1 admitted, 0 a claim held, 2 erased), so the claim checks below answer that script.
const isClaims = (commands: Commands) => commands.length === 1 && commands[0][0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:recovery-admit:");
/** The reply at `slot` replaced with `value` (the real command still runs). */
const slotAs = (slot: number, value: unknown) => async (commands: Commands, real: Pipe) => {
  const replies = await real(commands);
  return replies.map((reply, i) => (i === slot ? value : reply));
};

const OWNER = "recmarks@example.com";
let product = "";
async function shop() {
  if (!product) {
    await claimHandle(OWNER, "recmarkskiln", "Recmarks Kiln", "");
    await ensureStatsId(OWNER);
    await ensureListId(OWNER);
    await setStripeAccount(OWNER, "acct_1TestRecMarks01", true);
    await setSubscription(OWNER, { customerId: "cus_RecMarks0001", subscriptionId: "sub_RecMarks0001", active: true, period: paidPeriod() });
    await setRecovery(OWNER, { enabled: true, address: "9 Kiln Road, Portland, OR 97201", asks: true });
    const made = await addProduct(OWNER, "Glaze Recipes", "", "24", null);
    if (!made.ok) throw new Error("no product");
    await setProductLink(OWNER, made.product.id, `https://example.com/${made.product.id}`);
    product = made.product.id;
  }
  return (await storeForEmail(OWNER))!;
}
const left = (id: string, email: string) => {
  const now = Math.floor(Date.now() / 1000);
  return {
    id,
    object: "checkout.session",
    status: "expired",
    payment_status: "unpaid",
    created: now - 3700,
    expires_at: now - 100,
    consent: { promotions: "opt_in" },
    customer_details: { email },
    metadata: { store: "recmarkskiln", product },
  } as never;
};
let n = 0;
/** A fresh checkout and address, so no earlier mark is in the way. */
const fresh = () => {
  n += 1;
  const tag = String(n).padStart(4, "0");
  return { id: `cs_test_recmarks${tag}`, email: `buyer${tag}@example.com` };
};
const markOf = async (id: string) => (await redis.pipeline([["GET", `nl:recover:sent:${id}`]]))[0];

/** The reminder must reject as unknown, send nothing and leave the checkout unmarked as sent. */
async function refuses(when: (c: Commands) => boolean, answer: (c: Commands, real: Pipe) => Promise<unknown[]>, label: string, noList = false) {
  const kept = await shop();
  // A store with no contact list: the fourth read is then a one-key EXISTS, read as exactly 0 or 1.
  const store = noList ? { ...kept, listId: null } : kept;
  const { id, email } = fresh();
  const before = sent.length;
  await assert.rejects(intercept(when, answer, () => remindAbandoned(store, left(id, email))), UnknownReplyError, `${label}: must be unknown`);
  assert.deepEqual(sent.slice(before), [], `${label}: a reminder went out on an unknown reply`);
  assert.notEqual(await markOf(id), "sent", `${label}: the checkout was marked as sent`);
}

const ODD = [undefined, null, "maybe", "0", "1", "", 2, -1, 0.5, Number.NaN, true, false, [0], { 0: 0 }];

test("control: healthy marks send once, then the sent mark skips", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const before = sent.length;
  assert.equal(await remindAbandoned(store, left(id, email)), "sent");
  assert.deepEqual(sent.slice(before), [email]);
  assert.equal(await markOf(id), "sent");
  assert.equal(await remindAbandoned(store, left(id, email)), "skip");
  assert.equal(sent.length, before + 1);
});

test("control: the assistant's own mark, a stop and a taken claim each skip", async () => {
  const store = await shop();
  const a = fresh();
  await redis.pipeline([["SET", `nl:assist:remind:${a.id}`, "1"]]);
  assert.equal(await remindAbandoned(store, left(a.id, a.email)), "skip");
  const b = fresh();
  await redis.pipeline([["SET", `nl:recover:sent:${b.id}`, "sending"]]);
  assert.equal(await remindAbandoned(store, left(b.id, b.email)), "skip");
  // Another pass took a claim between the read and the admission: the script answers 0.
  const c = fresh();
  const before = sent.length;
  assert.equal(await intercept(isClaims, async () => [0], () => remindAbandoned(store, left(c.id, c.email))), "skip");
  assert.equal(sent.length, before);
});

test("the Store assistant's mark of any other shape is unknown, never 'not checked'", async () => {
  for (const value of ODD) await refuses(isAssisted, slotAs(0, value), `assisted EXISTS ${String(value)}`);
  await refuses(isAssisted, async () => [], "assisted EXISTS with no reply");
  await refuses(isAssisted, async () => [0, 0], "assisted EXISTS with two replies");
});

test("the sent, stop and once-a-week marks of any other shape are unknown, never 'not stopped'", async () => {
  for (const slot of [0, 1, 2]) {
    for (const value of ODD) await refuses(isMarks, slotAs(slot, value), `mark ${slot} ${String(value)}`);
  }
});

test("a cut-short or overlong marks pipeline is unknown", async () => {
  await refuses(isMarks, async (c, real) => (await real(c)).slice(0, 4), "four replies");
  await refuses(isMarks, async (c, real) => (await real(c)).slice(0, 3), "three replies");
  await refuses(isMarks, async () => [], "no replies");
  await refuses(isMarks, async (c, real) => [...(await real(c)), 0], "six replies");
  await refuses(isMarks, async () => null as never, "no list");
});

test("the list contact of another shape is unknown, never 'still on the list'", async () => {
  for (const value of [undefined, 0, 1, true, ["x"], { unsub: false }]) await refuses(isMarks, slotAs(3, value), `contact ${String(value)}`);
  // A contact text that is not a contact (not JSON, or JSON of another shape) is unknown too, never "has not left the list".
  for (const value of ["{", "not json", "[]", "null", "7"]) await refuses(isMarks, slotAs(3, value), `contact text ${value}`);
});

test("with no contact list, the fourth read (a one-key EXISTS) of any other shape is unknown (Codex Z on #2929)", async () => {
  for (const value of ODD) await refuses(isMarks, slotAs(3, value), `no-list EXISTS ${String(value)}`, true);
});

test("control: with no contact list, healthy marks send once", async () => {
  const kept = await shop();
  const store = { ...kept, listId: null };
  const { id, email } = fresh();
  const before = sent.length;
  await remindAbandoned(store, left(id, email));
  assert.deepEqual(sent.slice(before), [email]);
});

test("an unknown stop link write leaves no stop link behind, with the address in it (Claude 5's LOW on #2951)", async () => {
  // The write may have landed although its reply is unknown; every pass that tries again would leave one more link,
  // kept 400 days with the address in it, that is never sent and that erasure may not find.
  for (const [label, value] of [["QUEUED", "QUEUED"], ["nothing", null], ["a number", 1], ["a SET's OK", "OK"]] as const) {
    const store = await shop();
    const { id, email } = fresh();
    let key = "";
    await assert.rejects(
      intercept(isLink, async (commands, real) => {
        key = linkWritten(commands);
        const replies = await real(commands);
        replies[0] = value as never;
        return replies;
      }, () => remindAbandoned(store, left(id, email))),
      UnknownReplyError,
      `${label}: must be unknown`,
    );
    assert.ok(key, `${label}: the stop link was written`);
    assert.equal((await redis.pipeline([["GET", key]]))[0], null, `${label}: the stop link that was never sent is still there`);
  }
});

test("a stop link write that lands and then fails leaves no stop link behind (#5285 row #2929, LEVE 1)", async () => {
  // The write reached Redis but the connection broke before the reply: the call rejects instead of answering.
  // The link, with the address in it, must not stay 400 days, unsent and unknown to erasure.
  // Claude 5's two cases (6702209293): the whole write lands and the reply times out; or only the SET runs and a
  // later command in the same call answers with an error, which lib/redis.ts throws.
  const cases: [string, (commands: Commands, real: Pipe) => Promise<unknown[]>][] = [
    ["timeout", async (commands, real) => { await real(commands); throw new Error("Redis request timed out"); }],
    ["command error", async (commands, real) => { await real([commands[0]]); throw new Error("Redis error: OOM command not allowed"); }],
  ];
  for (const [label, answer] of cases) {
    const store = await shop();
    const { id, email } = fresh();
    let key = "";
    await assert.rejects(
      intercept(isLink, async (commands, real) => {
        key = linkWritten(commands);
        return answer(commands, real);
      }, () => remindAbandoned(store, left(id, email))),
      /^Error: Redis (request timed out|error: OOM)/,
      `${label}: the error goes on unchanged`,
    );
    assert.ok(key, `${label}: the stop link was written`);
    assert.equal((await redis.pipeline([["GET", key]]))[0], null, `${label}: the stop link that was never sent is still there`);
  }
});

test("control: a stop link written whole stays for the reminder it is sent in", async () => {
  const store = await shop();
  const { id, email } = fresh();
  let key = "";
  let looked = 0;
  await intercept(isLink, async (commands, real) => {
    key = linkWritten(commands);
    // The EVAL and what it runs, less the link's own SET.
    const before = redis.scriptCalls;
    const replies = await real(commands);
    looked = 1 + (redis.scriptCalls - before) - 1;
    return replies;
  }, () => intercept((c) => key !== "" && isStoreLook(c), async (c, real) => { looked += c.length; return real(c); }, () => remindAbandoned(store, left(id, email))));
  assert.equal(looked, STOP_LINK_FENCE_COMMANDS - 1, "its looks cost what is priced, less the store's record, read only where its id key is not there");
  assert.ok(key, "the stop link was written");
  assert.notEqual((await redis.pipeline([["GET", key]]))[0], null, "the sent reminder's stop link is kept");
});

test("an admission reply other than 1, 0 or 2 is unknown: nothing is sent", async () => {
  for (const value of [undefined, null, "OK", "1", "", 3, -1, -2, true, [1], { ok: true }]) {
    await refuses(isClaims, async () => [value], `admission ${String(value)}`);
    await refuses(isClaims, slotAs(0, value), `admission run, then ${String(value)}`);
  }
  await refuses(isClaims, async () => [], "no admission reply");
});

// Claude 5's LOW on #2929 @ 62904755: nothing taken here may hold back a week on an email that never went. Changed
// (rule 23, Codex N1 on #3929): both claims are one script now, so they are taken together or not at all.
test("an admission that ran but answered in another shape gives both claims back; the next pass sends it once", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const before = sent.length;
  await assert.rejects(intercept(isClaims, slotAs(0, "QUEUED"), () => remindAbandoned(store, left(id, email))), UnknownReplyError);
  assert.deepEqual(sent.slice(before), [], "nothing goes on an unknown admission");
  assert.equal(await markOf(id), null, "the sent claim taken here is given back, read back by this pass's own value");
  assert.equal(await remindAbandoned(store, left(id, email)), "sent", "the next pass sends it");
  assert.deepEqual(sent.slice(before), [email], "once");
});

test("an admission that did not run takes nothing back, and another checkout of the buyer still gets one", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const before = sent.length;
  await assert.rejects(intercept(isClaims, async () => ["QUEUED"], () => remindAbandoned(store, left(id, email))), UnknownReplyError);
  assert.deepEqual(sent.slice(before), [], "nothing goes on an unknown admission");
  const other = `${id}x`;
  assert.equal(await remindAbandoned(store, left(other, email)), "sent", "the buyer's other checkout of the same product is not held back a week");
  assert.deepEqual(sent.slice(before), [email], "once");
});

/**
 * The fifth reply, the erasure check (lib/suppression.ts, HEXISTS), is read
 * as exactly as the other four (CX-116 second money review of #2929, F1):
 * 1 is erased, 0 is not, anything else is unknown. Read through
 * `Number(reply) === 1`, a lost reply (nothing, QUEUED, no slot) said "not
 * erased" and sent a paid reminder to an address the creator erased, and
 * `[1]` said "erased" by luck. Here the address really is erased, so only
 * an exact reading may let anything through, and none does.
 */
test("the erasure check of any other shape is unknown, never 'not erased'", async () => {
  const store = await shop();
  const listId = store.listId as string;
  // Control: the address really erased, read whole, is skipped and nothing goes.
  const kept = fresh();
  await redis.pipeline([suppressCommand(listId, kept.email)]);
  const before = sent.length;
  assert.equal(await remindAbandoned(store, left(kept.id, kept.email)), "skip", "control: an erased address is skipped");
  assert.deepEqual(sent.slice(before), [], "control: nothing went to an erased address");
  for (const value of [null, "QUEUED", undefined, [1], ...ODD]) {
    const { id, email } = fresh();
    await redis.pipeline([suppressCommand(listId, email)]);
    const at = sent.length;
    await assert.rejects(
      intercept(isMarks, slotAs(4, value), () => remindAbandoned(store, left(id, email))),
      UnknownReplyError,
      `erasure check ${JSON.stringify(value) ?? "undefined"}: must be unknown`,
    );
    assert.deepEqual(sent.slice(at), [], `erasure check ${String(value)}: a reminder went to an erased address`);
    assert.notEqual(await markOf(id), "sent", `erasure check ${String(value)}: the checkout was marked as sent`);
  }
});

test("a deletion that finishes before the stop link is written leaves no link and sends nothing (#4768, Codex L)", async () => {
  // The reminder read the deletion print before it looked the purchase up; the deletion finishes after that read and
  // before the link's write: its print is down and the person's notes are already deleted.
  const store = await shop();
  const { id, email } = fresh();
  const before = sent.length;
  let key = "";
  const outcome = await intercept(isLink, async (commands, real) => {
    key = linkWritten(commands);
    await real([suppressCommand(store.listId!, email)]);
    await forgetNoted(store.statsId, email);
    return real(commands);
  }, () => remindAbandoned(store, left(id, email)).then((r) => r, () => "threw"));
  assert.ok(key, "the stop link's write was reached");
  assert.deepEqual(sent.slice(before), [], "no reminder went to the deleted address");
  assert.equal((await redis.pipeline([["GET", key]]))[0], null, "no stop link with the address is kept");
  assert.notEqual(await markOf(id), "sent", "the checkout is not marked as sent");
  assert.equal(outcome, "skip", "a deleted address is a skip, not an unknown");
});

test("a person deleted while the assistant's sentence is written gets no reminder, and no link is kept (#4768)", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const before = sent.length;
  let wrote = 0;
  const outcome = await remindAssisted(store, left(id, email), {
    email,
    why: "You asked for one reminder.",
    note: async () => {
      wrote += 1;
      await redis.pipeline([suppressCommand(store.listId!, email)]);
      await forgetNoted(store.statsId, email);
      return ["A neutral sentence."];
    },
  });
  assert.deepEqual([wrote, outcome, sent.slice(before)], [1, "skip", []]);
  assert.deepEqual(redis.keys().filter((key) => key.startsWith("nl:recover:link:") && String(redis.run(["GET", key])).includes(email)), []);
});

test("a store read before it had a list: its deleted people are still found (#4768)", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const before = sent.length;
  await redis.pipeline([suppressCommand(store.listId!, email)]);
  const outcome = await remindAbandoned({ ...store, listId: null }, left(id, email));
  assert.deepEqual([outcome, sent.slice(before)], ["skip", []]);
  assert.deepEqual(redis.keys().filter((key) => key.startsWith("nl:recover:link:") && String(redis.run(["GET", key])).includes(email)), []);
});

/** The store as a deletion leaves it, its id key and its record gone in one step (closeStoreRecord); run what it gives to have both back. */
async function gone(store: Awaited<ReturnType<typeof shop>>) {
  const keys = [`nl:store:id:${store.sid}`, await ownerKey(storeRef(store))];
  const held = keys.map((key) => redis.run(["GET", key]) as string);
  assert.ok(held.every(Boolean), "the store has its id key and its record");
  return { drop: () => redis.run(["DEL", ...keys]), back: () => keys.forEach((key, i) => redis.run(["SET", key, held[i]])) };
}
/** The look at the store's own record, once its id key is not there. */
const isRecordLook = (key: string) => (commands: Commands) => commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === key;

/** Every key a reminder leaves about its buyer. */
const traces = () => redis.keys().filter((key) => /^nl:(?:recover:(?:link|sent|once|carts|off)|erase:ix):/.test(key));

test("a store deleted while its reminder waited on Stripe or was written: no email, and nothing of the buyer stays", async () => {
  // Deleted before the last look, wherever the reminder was: at its marks, its admission, or its link.
  for (const [label, when] of [["marks", isMarks], ["admission", isClaims], ["link", isLink]] as const) {
    const store = await shop();
    const { id, email } = fresh();
    const before = sent.length;
    const kept = new Set(traces());
    const deleted = await gone(store);
    let met = false;
    const outcome = await intercept(when, async (commands, real) => { met = true; deleted.drop(); return real(commands); }, () => remindAbandoned(store, left(id, email)));
    deleted.back();
    assert.deepEqual([met, outcome, sent.slice(before), traces().filter((key) => !kept.has(key))], [true, "skip", [], []], label);
  }
});

test("the store deleted meanwhile: the notes that lead to the buyer's earlier links stay", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const earlier = "nl:recover:link:an-earlier-one";
  await redis.pipeline(noteForErasure(store.statsId!, email, earlier));
  const deleted = await gone(store);
  const outcome = await intercept(isLink, async (commands, real) => { deleted.drop(); return real(commands); }, () => remindAbandoned(store, left(id, email)));
  deleted.back();
  assert.deepEqual([outcome, redis.run(["ZRANGE", notesKey(store.statsId!, email), 0, -1])], ["skip", [earlier]]);
});

test("a store that moved to another address meanwhile still sends", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const idKey = `nl:store:id:${store.sid}`;
  const ref = redis.run(["GET", idKey]) as string;
  const outcome = await intercept(isLink, async (commands, real) => { redis.run(["SET", idKey, "moved@example.com"]); return real(commands); }, () => remindAbandoned(store, left(id, email)));
  redis.run(["SET", idKey, ref]);
  assert.equal(outcome, "sent");
});

test("whether the store is still there does not read: unknown, nothing sent, no link or claim left, the notes of earlier links kept, and the next pass sends", async () => {
  for (const answer of [async () => [], async () => [0], async () => [""], async () => [["x"]], async () => { throw new Error("Redis request timed out"); }] as (() => Promise<unknown[]>)[]) {
    const store = await shop();
    const { id, email } = fresh();
    const before = sent.length;
    const earlier = "nl:recover:link:an-earlier-one";
    await redis.pipeline(noteForErasure(store.statsId!, email, earlier));
    let key = "";
    let lost = false;
    await assert.rejects(intercept((c) => isLink(c) || (key !== "" && !lost && isStoreLook(c)), async (commands, real) => {
      if (isLink(commands)) { key = linkWritten(commands); return real(commands); }
      lost = true;
      return answer();
    }, () => remindAbandoned(store, left(id, email))));
    assert.deepEqual([lost, sent.slice(before), redis.run(["GET", key]), await markOf(id), redis.run(["ZRANGE", notesKey(store.statsId!, email), 0, -1])], [true, [], null, null, [earlier]]);
    assert.equal(await remindAbandoned(store, left(id, email)), "sent");
  }
});

test("a store whose id key was never written still sends: its own record says it is there, at the cost that is priced", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const idKey = `nl:store:id:${store.sid}`;
  const ref = redis.run(["GET", idKey]) as string;
  const record = await ownerKey(storeRef(store));
  redis.run(["DEL", idKey]);
  let linked = false;
  let looked = 0;
  const outcome = await intercept((c) => isLink(c) || (linked && (isStoreLook(c) || isRecordLook(record)(c))), async (commands, real) => {
    const before = redis.scriptCalls;
    const replies = await real(commands);
    // The EVAL and what it runs, less the link's own SET; then each look.
    looked += isLink(commands) ? redis.scriptCalls - before : commands.length;
    linked = true;
    return replies;
  }, () => remindAbandoned(store, left(id, email)));
  redis.run(["SET", idKey, ref]);
  assert.deepEqual([outcome, looked], ["sent", STOP_LINK_FENCE_COMMANDS]);
});

test("another store's record where this one's was: this one was deleted, so nothing is sent or kept", async () => {
  const store = await shop();
  const { id, email } = fresh();
  const before = sent.length;
  const kept = new Set(traces());
  const deleted = await gone(store);
  const record = await ownerKey(storeRef(store));
  const other = JSON.stringify({ ...JSON.parse(redis.run(["GET", record]) as string), sid: "f".repeat(store.sid.length) });
  const outcome = await intercept(isLink, async (commands, real) => { deleted.drop(); redis.run(["SET", record, other]); return real(commands); }, () => remindAbandoned(store, left(id, email)));
  deleted.back();
  assert.deepEqual([outcome, sent.slice(before), traces().filter((key) => !kept.has(key))], ["skip", [], []]);
});

test("the store's own record does not read: unknown, never deleted: nothing sent, no link, note or claim left, and the next pass sends", async () => {
  for (const answer of [async () => [], async () => [0], async () => ["{cut"], async () => { throw new Error("Redis request timed out"); }] as (() => Promise<unknown[]>)[]) {
    const store = await shop();
    const { id, email } = fresh();
    const before = sent.length;
    const kept = new Set(traces());
    const deleted = await gone(store);
    const record = await ownerKey(storeRef(store));
    let linked = false;
    await assert.rejects(intercept((c) => isLink(c) || (linked && isRecordLook(record)(c)), async (commands, real) => {
      if (!isLink(commands)) return answer();
      linked = true;
      redis.run(["DEL", `nl:store:id:${store.sid}`]);
      return real(commands);
    }, () => remindAbandoned(store, left(id, email))));
    deleted.back();
    // Its carts note stays with the claims let go: it only names marks that are not there.
    assert.deepEqual([sent.slice(before), traces().filter((key) => !kept.has(key) && !key.startsWith("nl:recover:carts:")), await markOf(id)], [[], [], null]);
    assert.equal(await remindAbandoned(store, left(id, email)), "sent");
  }
});
