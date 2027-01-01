/**
 * A closing refund stays inside what each payment paid toward its invoice (#4451, Codex X8, money, store closing).
 *
 * A $100 invoice was paid $10 by charge A ($80, which also paid another invoice) and $90 by charge B. $50 of unused
 * time is owed. The refund asked A for all $50, so $40 of it was money of the other invoice. And what A had given back
 * for the other invoice was taken off what this member is owed. Now each charge is asked for no more than its part of
 * this invoice (invoice_payment.amount_paid), only what was given back of that part is taken off, and when the two
 * cannot be told apart nothing is sent. The harness stands in for Stripe; real MemoryRedis, synthetic figures.
 */
import { giveBackUnused, unusedRows } from "@/lib/closing-refunds";
import { REFUNDS_PER_REQUEST } from "@/lib/closing-buyers-rules";
import { paidKey, workKey } from "@/lib/closing-holds";
import { claimHandle, storeFolder, storeForEmail, type Store } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const DAY = Date.UTC(2026, 10, 6);
const DAY_SECONDS = DAY / 1000;
const SUB = "sub_closeshare1";
const INVOICE = "in_closeshare1";
const OTHER = "in_closeshareother";
const A = "pi_closesharea1";
const B = "pi_closeshareb1";

/** `mark`: the metadata field that names its invoice, a closing refund's unless said. */
type Refund = { pi: string; amount: number; inv: string | null; status: string; mark?: string };
/** `share`: what it paid toward this invoice; a list is one row of the invoice for each. */
type Charge = { amount: number; share?: unknown; dispute?: { amount: number; status: string } };
let charges = new Map<string, Charge>();
let made: Refund[] = [];
let posts: [string, number][] = [];
let chargeReads = 0;
/** Whether the charge's own figure counts a refund still pending; a refund is read right either way. */
let pendingCounted = true;
/** One more row on every list of refunds. */
let extraRow: Record<string, unknown> | null = null;
/** A refund the creator makes at Stripe right after the first of ours. */
let meanwhile: Refund | null = null;
/** What Stripe says of a refund as it is made: one paid out by bank transfer waits there. */
let answered = "succeeded";
/** A dispute the bank opens just as our refund is asked for: Stripe refuses it, and every later read says so. */
let opened: Charge["dispute"] | null = null;
/** All of it given back for the other invoice just as our refund is asked for. */
let drained = false;
/** What the store's Stripe balance holds, and whether Stripe refuses a refund for want of it. */
let balance = 100_000;
let poor = false;
/** More of the invoice's list of payments: whether it says there is more, and one more row. */
let more: unknown = false;
let odd: Record<string, unknown> | null = null;
/** The currency of the charges. */
let currency = "usd";
/** Set while the refunds are being made, for a database that fails only then. */
let looking = false;
const refunded = (pi: string) => made.filter((r) => r.pi === pi && r.status !== "failed" && (pendingCounted || r.status !== "pending")).reduce((sum, r) => sum + r.amount, 0);

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/balance") return Response.json({ object: "balance", available: [{ amount: balance, currency: "usd" }] });
  if (path === `/invoices/${INVOICE}`) return Response.json({ id: INVOICE, object: "invoice", payment_intent: null });
  if (path === "/invoice_payments") {
    const rows = [...charges].flatMap(([pi, c]) => (Array.isArray(c.share) ? c.share : ["share" in c ? c.share : undefined]).map((share) => ({ pi, share })));
    const data = rows.map(({ pi, share }, i) => ({ id: `inpay_closeshare${i}`, object: "invoice_payment", invoice: INVOICE, status: "paid", ...(share === undefined ? {} : { amount_paid: share }), payment: { type: "payment_intent", payment_intent: pi } })) as Record<string, unknown>[];
    if (odd) data.push({ id: "inpay_closeshareodd", object: "invoice_payment", invoice: INVOICE, ...odd });
    return Response.json({ object: "list", has_more: more, data });
  }
  if (path.startsWith("/payment_intents/")) {
    const id = decodeURIComponent(path.slice("/payment_intents/".length));
    const c = charges.get(id)!;
    chargeReads += 1;
    return Response.json({ id, object: "payment_intent", latest_charge: { id: `ch_${id.slice(3)}`, payment_intent: id, amount: c.amount, currency, amount_refunded: refunded(id), disputed: Boolean(c.dispute), balance_transaction: null } });
  }
  if (path === "/disputes") {
    const id = url.searchParams.get("charge");
    const c = [...charges].find(([pi]) => `ch_${pi.slice(3)}` === id)?.[1];
    return Response.json({ object: "list", has_more: false, data: c?.dispute ? [{ id: "dp_closeshare1", object: "dispute", charge: id, currency: "usd", ...c.dispute }] : [] });
  }
  if (path === "/refunds" && init?.method === "POST") {
    const body = new URLSearchParams(String(init.body));
    const pi = String(body.get("payment_intent"));
    const amount = Number(body.get("amount"));
    posts.push([pi, amount]);
    if (poor) return Response.json({ error: { type: "invalid_request_error", code: "balance_insufficient", message: "Insufficient funds" } }, { status: 400 });
    if (opened) {
      charges.get(pi)!.dispute = opened;
      opened = null;
      return Response.json({ error: { type: "invalid_request_error", code: "charge_disputed", message: "disputed" } }, { status: 400 });
    }
    if (drained) {
      drained = false;
      made.push({ pi, amount: charges.get(pi)!.amount - refunded(pi), inv: OTHER, status: "succeeded" });
      return Response.json({ error: { type: "invalid_request_error", code: "charge_already_refunded", message: "already refunded" } }, { status: 400 });
    }
    if (amount > charges.get(pi)!.amount - refunded(pi)) return Response.json({ error: { type: "invalid_request_error", code: "charge_exceeds_refundable", message: "too much" } }, { status: 400 });
    made.push({ pi, amount, inv: String(body.get("metadata[closing_refund]")), status: answered });
    if (meanwhile) made.push(meanwhile);
    meanwhile = null;
    return Response.json({ id: `re_closeshare${made.length}`, object: "refund", amount, currency: "usd", payment_intent: pi, status: answered, metadata: { closing_refund: body.get("metadata[closing_refund]") } });
  }
  if (path === "/refunds") {
    const pi = url.searchParams.get("payment_intent");
    const data = made.flatMap((r, i) => (r.pi === pi ? [{ id: `re_closeshare${i + 1}`, object: "refund", amount: r.amount, currency: "usd", payment_intent: r.pi, status: r.status, metadata: r.inv ? { [r.mark ?? "closing_refund"]: r.inv } : {} }] : []) as Record<string, unknown>[]);
    if (extraRow) data.push({ ...extraRow, payment_intent: pi });
    return Response.json({ object: "list", has_more: false, data });
  }
  return Response.json({ error: { message: "unexpected synthetic request" } }, { status: 404 });
}) as typeof fetch;

let shops = 0;
/** One closing store with one member, owed half of `tot`, and what its refunds came to. */
async function closing(setup: { charges: [string, Charge][]; made?: Refund[]; tot?: number; proven?: string; final?: boolean; calls?: number; rcalls?: number; beside?: boolean; more?: unknown; odd?: Record<string, unknown>; cur?: string; unkept?: boolean }) {
  redis.clear();
  charges = new Map(setup.charges);
  made = setup.made ?? [];
  posts = [];
  chargeReads = 0;
  more = "more" in setup ? setup.more : false;
  odd = setup.odd ?? null;
  currency = setup.cur ?? "usd";
  shops += 1;
  const tot = setup.tot ?? 10_000;
  const email = `closeshare-${shops}@example.com`;
  await claimHandle(email, `closeshare${shops}`, "Shared charge fixture", "");
  const shop = { ...(await storeForEmail(email))!, stripeAccountId: "acct_closeshare1" } as Store;
  const folder = await storeFolder(email);
  await redis.pipeline([
    ["HSET", paidKey(folder), SUB, JSON.stringify({ inv: INVOICE, ...(setup.proven ? { pi: setup.proven, one: 1 } : {}), amt: tot, ...(setup.unkept ? {} : { tot }), cur: "usd", ps: DAY_SECONDS - 15 * 86_400, pe: DAY_SECONDS + 15 * 86_400, e: "member@example.com" })],
    // Another member, of the same invoice's figures, after the first.
    ...(setup.beside ? [["HSET", paidKey(folder), `${SUB}b`, JSON.stringify({ inv: INVOICE, pi: setup.proven, one: 1, amt: tot, tot, cur: "usd", ps: DAY_SECONDS - 15 * 86_400, pe: DAY_SECONDS + 15 * 86_400, e: "beside@example.com" })]] : []),
    ["HSET", workKey(folder), "calls", setup.calls ?? 60, "rcalls", setup.rcalls ?? 60],
  ]);
  looking = true;
  const out = await giveBackUnused(shop, DAY, { final: setup.final === true });
  looking = false;
  if (typeof out === "string") throw new Error(out);
  // The version before this one kept neither: the cases still run on it, and fail by what they say.
  out.partly ??= [];
  out.wait ??= 0;
  const saved = JSON.parse(String((await redis.pipeline([["HGET", paidKey(folder), SUB]]))[0])) as { r?: string; back?: number; want?: number };
  return { out, saved, shop, folder, waiting: (await unusedRows(shop, DAY)).length };
}
const refund = (pi: string, amount: number, inv: string | null, status = "succeeded"): Refund => ({ pi, amount, inv, status });

async function main() {
  process.env.STRIPE_SECRET_KEY = "sk_test_closing_share_synthetic";
  const quiet = console.error;
  console.error = () => {};

  part("A paid $10 of this invoice out of $80, B $90");
  let run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]] });
  is("each charge is asked for no more than its part of this invoice", posts, [[A, 1000], [B, 4000]]);
  is("the member has the whole $50 back", [run.saved.r, run.saved.back], ["done", 5000]);

  run = await closing({ charges: [[A, { amount: 8000, share: [400, 600] }], [B, { amount: 9000, share: 9000 }]] });
  is("a payment listed twice for this invoice paid the sum of its parts", posts, [[A, 1000], [B, 4000]]);
  run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 3000, share: 3000 }]] });
  is("with no part left to give through, it stops without reading Stripe again, and the rest is owed", [posts, chargeReads, run.saved.r ?? null, [run.out.wait, ...run.out.partly.map((p) => p.amount)]], [[[A, 1000], [B, 3000]], 4, null, [1, 4000]]);

  part("What was given back for the other invoice is not this member's");
  run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]], made: [refund(A, 3500, OTHER)] });
  is("the $35 is not taken off the $50", [posts, run.saved.r, run.saved.back], [[[A, 1000], [B, 4000]], "done", 5000]);
  run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]], made: [refund(A, 1000, INVOICE), refund(A, 7000, OTHER)] });
  is("ours under this invoice is, and A is never asked again", [posts, run.saved.back], [[[B, 4000]], 5000]);

  run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]], made: [refund(A, 400, INVOICE)] });
  is("one refund of ours a payment: A gave part of its $10, so the rest comes from B", [posts, run.saved.back], [[[B, 4600]], 5000]);

  part("A refund that names no invoice");
  const unnamed = { charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]] as [string, Charge][], made: [refund(A, 500, null)] };
  run = await closing({ ...unnamed, made: [...unnamed.made] });
  is("before the closing day nothing is sent and the member stays to be reconciled", [posts, run.saved.r ?? null, [run.out.wait, ...run.out.partly.map((p) => p.amount)], run.waiting], [[], null, [1], 1]);
  run = await closing({ ...unnamed, made: [...unnamed.made], final: true });
  is("on it, the $45 owed either way is sent and the member is told of the $5 in doubt, so the closing can end", [posts, run.saved.r, run.saved.want, run.out.unmade.map((u) => u.amount), run.waiting], [[[A, 500], [B, 4000]], "over", 500, [500], 0]);
  run = await closing({ charges: [unnamed.charges[1], unnamed.charges[0]], made: [...unnamed.made], final: true });
  is("the first payment gives all that is certain, and nothing is read again for the rest", [posts, chargeReads, run.saved.want], [[[B, 4500]], 2, 500]);
  meanwhile = refund(A, 300, null);
  run = await closing({ charges: [[B, { amount: 9000, share: 1000 }], [A, { amount: 8000, share: 7000 }]] });
  is("one made at Stripe between two of ours: the rest waits, and what was sent is said", [posts, run.saved.r ?? null, [run.out.wait, ...run.out.partly.map((p) => p.amount)]], [[[B, 1000]], null, [1, 1000]]);
  run = await closing({ charges: unnamed.charges, made: [refund(A, 8000, null)] });
  is("a charge given back whole gave this invoice's part back too", [posts, run.saved.back], [[[B, 4000]], 4000]);
  run = await closing({ charges: unnamed.charges, made: [refund(A, 400, INVOICE), refund(A, 300, null)] });
  is("beside one of ours it is still not known", [posts, run.saved.r ?? null, [run.out.wait, ...run.out.partly.map((p) => p.amount)]], [[], null, [1]]);
  run = await closing({ charges: unnamed.charges, made: [refund(B, 5000, INVOICE), refund(A, 500, null)] });
  is("and it holds nobody up once the member has all they are owed", [posts, run.saved.r, run.saved.back], [[], "done", 5000]);
  run = await closing({ charges: unnamed.charges, made: [refund(A, 500, null, "failed")] });
  is("one that failed gave nothing back", posts, [[A, 1000], [B, 4000]]);

  part("A dispute on the shared charge");
  run = await closing({ charges: [[A, { amount: 8000, share: 1000, dispute: { amount: 8000, status: "lost" } }], [B, { amount: 9000, share: 9000 }]] });
  is("one for the whole charge took this invoice's $10, and only that", [posts, run.saved.back], [[[B, 4000]], 4000]);
  run = await closing({ charges: [[A, { amount: 8000, share: 1000, dispute: { amount: 8000, status: "won" } }], [B, { amount: 9000, share: 9000 }]] });
  is("one the creator won took nothing, and Stripe refuses a refund there, so B gives it all", [posts, run.saved.back], [[[B, 5000]], 5000]);
  run = await closing({ charges: [[A, { amount: 8000, share: 1000, dispute: { amount: 2000, status: "lost" } }], [B, { amount: 9000, share: 9000 }]] });
  is("one for a part of it is not known to be either's", [posts, run.saved.r ?? null, [run.out.wait, ...run.out.partly.map((p) => p.amount)]], [[], null, [1]]);

  part("An invoice paid by one payment that also paid another");
  for (const proven of ["", A]) {
    run = await closing({ tot: 2000, proven, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 6000, OTHER)] });
    is(`${proven ? "proven when held" : "read again"}: the other invoice's $60 is not taken off its $10`, [posts, run.saved.r], [[[A, 1000]], "done"]);
    run = await closing({ tot: 2000, proven, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 300, null)] });
    is("a refund that names neither is not guessed", [posts, run.saved.r ?? null, [run.out.wait, ...run.out.partly.map((p) => p.amount)]], [[], null, [1]]);
  }
  run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 300, null)] });
  is("and on the closing day the $7 owed either way is sent and the member is told of the $3", [posts, run.saved.r, run.saved.want, run.out.unmade.map((u) => u.amount), run.waiting], [[[A, 700]], "over", 300, [300], 0]);
  run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 1200, null)] });
  is("with nothing owed either way, nothing is sent and the member is told of it all", [posts, run.saved.r, run.saved.want], [[], "over", 1000]);
  run = await closing({ final: true, charges: [[A, { amount: 8000, share: 5000 }], [B, { amount: 5000, share: 5000 }]], made: [refund(B, 5000, INVOICE, "pending"), refund(A, 300, null)], tot: 12_000 });
  is("beside one of ours still pending, which may yet fail, the member is told of both it and the rest in doubt", [posts, run.saved.r, run.saved.want], [[[A, 700]], "over", 5300]);

  part("Stripe answers that ours waits there");
  answered = "pending";
  run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]] });
  is("the whole of it: counted as waiting, and not a second time among those sent in part", [posts, run.saved.r, run.out.pending, run.out.partly.map((p) => [p.amount, p.pending])], [[[A, 1000], [B, 4000]], "pending", 1, [[0, false]]]);
  run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 3000, share: 3000 }]] });
  is("a part of it, with the rest still owed: said as waiting there, since nothing else counts it", [posts, run.saved.r ?? null, run.out.pending, run.out.partly.map((p) => [p.amount, p.pending])], [[[A, 1000], [B, 3000]], null, 0, [[0, true]]]);
  answered = "succeeded";

  part("The refund was made, and what it came to could not be written down");
  for (const [word, amounts] of [["succeeded", [[5000, false]]], ["pending", [[0, true]]]] as const) {
    answered = word;
    const real = redis.pipeline;
    redis.pipeline = (async (commands: Parameters<typeof real>[0]) => {
      if (posts.length && commands[0]?.[0] === "HSET" && String(commands[0][3]).includes(INVOICE)) throw new Error("the database did not answer");
      return real.call(redis, commands);
    }) as typeof redis.pipeline;
    const quiet = console.error;
    console.error = () => {};
    run = await closing({ proven: A, charges: [[A, { amount: 10_000, share: 10_000 }]] });
    console.error = quiet;
    redis.pipeline = real;
    is(`${word}: the creator is told of it, and the member stays to be reconciled`, [posts, run.saved.r ?? null, run.out.failed, run.out.done.length, run.out.pending, run.out.partly.map((p) => [p.amount, p.pending])], [[[A, 5000]], null, 1, 0, 0, amounts]);
  }
  for (const [what, setup, left] of [
    ["with another member still to come", { proven: A, beside: true, charges: [[A, { amount: 10_000, share: 10_000 }]] }, 1],
    ["with calls left to give back", { charges: [[A, { amount: 10_000, share: 5000 }], [B, { amount: 9000, share: 5000 }]] }, 0],
  ] as [string, Parameters<typeof closing>[0], number][]) {
    answered = "succeeded";
    const real = redis.pipeline;
    redis.pipeline = (async (commands: Parameters<typeof real>[0]) => {
      if (posts.length && ["HSET", "HINCRBY"].includes(String(commands[0]?.[0]))) throw new Error("the database did not answer");
      return real.call(redis, commands);
    }) as typeof redis.pipeline;
    const quiet = console.error;
    console.error = () => {};
    const said = await closing(setup).catch((error: unknown) => String(error));
    console.error = quiet;
    redis.pipeline = real;
    is(`the database down for good, ${what}: what was sent is still said`, typeof said === "string" ? said : [posts, said.out.partly.map((p) => [p.amount, p.pending]), said.out.failed, said.out.left], [[[A, 5000]], [[5000, false]], 1, left]);
  }
  answered = "succeeded";

  part("The closing day stopped after it sent the certain part, before it said the rest");
  for (const status of ["succeeded", "pending"]) {
    run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 700, INVOICE, status), refund(A, 300, null)] });
    const told = status === "pending" ? 1000 : 300;
    is(`ours ${status}: nothing is sent again, and the member is told of the $3${status === "pending" ? ", and of the $7 that may yet fail" : ""}`, [posts, run.saved.r, run.saved.want, run.out.unmade.map((u) => u.amount), run.waiting], [[], "over", told, [told], 0]);
  }
  is("before the closing day the member stays to be reconciled", await closing({ tot: 2000, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 700, INVOICE), refund(A, 300, null)] }).then((early) => [posts, early.saved.r ?? null, [early.out.wait, ...early.out.partly.map((p) => p.amount)]]), [[], null, [1]]);
  run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 1000, INVOICE)] });
  is("control: given whole, it is done", [posts, run.saved.r, run.saved.back, run.out.unmade.length], [[], "done", 1000, 0]);

  part("Was RED (read before review): a dispute on the invoice's only payment, which also paid another");
  for (const proven of ["", A]) {
    const how = proven ? "proven when held" : "read again";
    for (const [status, what, owes] of [["won", "won by the creator", 1000], ["lost", "lost, for $5 of the $80", 1000]] as const) {
      const dispute = { amount: 500, status };
      run = await closing({ tot: 2000, proven, charges: [[A, { amount: 8000, share: 2000, dispute }]] });
      is(`${how}, ${what}: Stripe refuses a refund, so the member waits for the closing day`, [posts, run.saved.r ?? null, run.out.disputed, [run.out.wait, ...run.out.partly.map((p) => p.amount)], run.waiting], [[], null, 0, [1], 1]);
      run = await closing({ tot: 2000, proven, final: true, charges: [[A, { amount: 8000, share: 2000, dispute }]] });
      is(`${how}, ${what}: on it the member is told, never settled as disputed`, [posts, run.saved.r, run.saved.want, run.out.unmade.map((u) => u.amount), run.out.disputed], [[], "over", owes, [owes], 0]);
    }
    run = await closing({ tot: 2000, proven, charges: [[A, { amount: 8000, share: 2000, dispute: { amount: 8000, status: "lost" } }]] });
    is(`${how}, lost for all of it: the member had their part by it`, [posts, run.saved.r, run.out.disputed], [[], "disputed", 1]);
    opened = { amount: 8000, status: "needs_response" };
    run = await closing({ tot: 2000, proven, charges: [[A, { amount: 8000, share: 2000 }]] });
    is(`${how}, opened just as the refund is asked for: tried again on fresh figures, never settled as disputed`, [posts, run.saved.r ?? null, run.out.disputed, run.out.failed, run.waiting], [[[A, 1000]], null, 0, 1, 1]);
    run = await closing({ tot: 2000, proven, calls: proven ? 4 : 6, charges: [[A, { amount: 8000, share: 2000, dispute: { amount: 500, status: "lost" } }]] });
    is(`${how}: past the closing's calls it waits for the closing day, since Stripe refuses the creator's own refund too`, [posts, run.out.over, run.out.wait, run.waiting], [[], 0, 1, 1]);
    run = await closing({ tot: 2000, proven, final: true, calls: 2, charges: [[A, { amount: 8000, share: 2000, dispute: { amount: 8000, status: "lost" } }]] });
    is(`${how}: on the closing day, the calls set aside for it are used`, [run.saved.r, run.out.unmade.length], ["disputed", 0]);
    run = await closing({ tot: 2000, proven, final: true, calls: 0, rcalls: proven ? 4 : 6, charges: [[A, { amount: 8000, share: 2000, dispute: { amount: 8000, status: "lost" } }]] });
    is(`${how}: and past those too, the member is told`, [run.saved.r, run.out.unmade.length], ["over", 1]);
  }
  run = await closing({ tot: 2000, charges: [[A, { amount: 2000, share: 2000, dispute: { amount: 500, status: "lost" } }]] });
  is("control: a disputed payment of this invoice alone is settled as before", [posts, run.saved.r], [[], "disputed"]);
  opened = { amount: 2000, status: "needs_response" };
  run = await closing({ tot: 2000, charges: [[A, { amount: 2000, share: 2000 }]] });
  is("and one opened as its refund is asked for", [posts, run.saved.r, run.out.failed], [[[A, 1000]], "disputed", 0]);

  part("Too little left in the payments, and one of ours is still on its way");
  for (const final of [false, true]) {
    run = await closing({ final, charges: [[A, { amount: 8000, share: 6000 }], [B, { amount: 4000, share: 4000 }]], made: [refund(A, 7500, OTHER), refund(B, 4000, INVOICE, "pending")] });
    is(final ? "on the closing day the member is told of the $5 and of the $40 on its way, which may yet fail" : "before it the member stays to be reconciled", [posts, run.saved.r ?? null, run.saved.want ?? null, run.out.unmade.map((u) => u.amount), run.out.pending], final ? [[[A, 500]], "over", 4500, [4500], 0] : [[[A, 500]], null, null, [], 0]);
  }
  run = await closing({ final: true, charges: [[A, { amount: 8000, share: 6000 }], [B, { amount: 4000, share: 4000 }]], made: [refund(B, 4000, INVOICE, "pending")] });
  is("control: with nothing short, it waits as pending", [posts, run.saved.r, run.saved.back, run.out.unmade.length], [[[A, 1000]], "pending", 5000, 0]);

  is("and the $10 that went through now is said, the member counted once at Stripe", [run.out.pending, run.out.partly.map((p) => [p.amount, p.pending])], [1, [[1000, false]]]);
  const both: [string, Charge][] = [[A, { amount: 4000, share: 4000 }], [B, { amount: 6000, share: 6000 }]];
  run = await closing({ charges: both, made: [refund(A, 4000, INVOICE)] });
  is("a press that sends the last $10 says $10; what the one before it sent was said then", [run.saved.r, run.saved.back, run.out.done.map((d) => d.amount), run.out.partly], ["done", 5000, [1000], []]);
  run = await closing({ charges: both, made: [refund(A, 4000, INVOICE), refund(B, 1000, INVOICE)] });
  is("one that finds it all given back says all of it", [posts, run.out.done.map((d) => d.amount)], [[], [5000]]);

  part("Was RED (read before review): a canceled plan's late refund names its own invoice too");
  run = await closing({ tot: 2000, charges: [[A, { amount: 8000, share: 2000 }]], made: [{ ...refund(A, 1000, OTHER), mark: "plan_late_refund" }] });
  is("it is the other invoice's, and the member has their $10 back", [posts, run.saved.r], [[[A, 1000]], "done"]);

  part("The other invoice's refund still pending is the other invoice's all the same");
  for (const counted of [true, false]) {
    pendingCounted = counted;
    const how = counted ? "counted by the charge" : "not counted yet";
    run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 1000, OTHER, "pending")] });
    is(`${how}: the member has their $10 back`, [posts, run.saved.r, run.out.unmade.length], [[[A, 1000]], "done", 0]);
    run = await closing({ final: true, charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]], made: [refund(A, 3500, OTHER, "pending")] });
    is(`${how}, an invoice paid in two payments: the $50 goes back`, [posts, run.saved.r], [[[A, 1000], [B, 4000]], "done"]);
    run = await closing({ tot: 2000, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 1000, OTHER, "pending"), refund(A, 300, null, "pending")] });
    is(`${how}, beside one that names no invoice: not guessed`, [posts, run.saved.r ?? null, [run.out.wait, ...run.out.partly.map((p) => p.amount)]], [[], null, [1]]);
    run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]], made: [refund(A, 1000, OTHER, "pending"), refund(A, 300, null, "pending")] });
    is(`${how}, the same in two payments`, [posts, run.saved.r ?? null, [run.out.wait, ...run.out.partly.map((p) => p.amount)]], [[], null, [1]]);
  }
  pendingCounted = true;

  part("The other invoice was given more than its part: too little left for this one's");
  for (const final of [false, true]) {
    run = await closing({ tot: 2000, final, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 7500, OTHER)] });
    is(final ? "on the closing day the member is told, and the closing can end" : "nothing Stripe would refuse is asked", [posts, run.saved.r ?? null, run.out.unmade.map((u) => u.amount), run.waiting], final ? [[[A, 500]], "over", [500], 0] : [[], null, [], 1]);
  }
  run = await closing({ final: true, charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]], made: [refund(A, 7500, OTHER)] });
  is("in two payments, A gives what it has left and B the rest", [posts, run.saved.r], [[[A, 500], [B, 4500]], "done"]);
  run = await closing({ tot: 2000, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 7000, OTHER)] });
  is("just enough left is enough", [posts, run.saved.r], [[[A, 1000]], "done"]);
  pendingCounted = false;
  run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 7500, OTHER, "pending")] });
  is("the same while the charge does not count it yet", [posts, run.saved.r], [[[A, 500]], "over"]);
  run = await closing({ final: true, charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]], made: [refund(A, 7500, OTHER, "pending")] });
  is("and in two payments", [posts, run.saved.r], [[[A, 500], [B, 4500]], "done"]);
  pendingCounted = true;
  run = await closing({ final: true, charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]], made: [refund(A, 400, INVOICE), refund(A, 6800, null)] });
  is("ours is counted as ours only: B gives the $40 owed either way, and the member is told of the $6", [posts, run.saved.r, run.saved.want], [[[B, 4000]], "over", 600]);

  part("Was RED (GPT-6.1 Terra): what was written down says the payment took more for this invoice than Stripe does");
  for (const final of [false, true]) {
    run = await closing({ final, charges: [[A, { amount: 8000, share: 1000 }]], made: [refund(A, 3000, OTHER)] });
    is(final ? "on the closing day it gives this invoice's $10, and the member is told of the $40" : "nothing is sent before the closing day", [posts, run.saved.r ?? null, run.saved.want ?? null, run.out.wait], final ? [[[A, 1000]], "over", 4000, 0] : [[], null, null, 1]);
  }
  run = await closing({ final: true, charges: [[A, { amount: 8000, share: 1000 }]], made: [refund(A, 300, null)] });
  is("with $3 of it in doubt, the $7 that is this invoice's either way", [posts, run.saved.want], [[[A, 700]], 4300]);

  part("Was RED (GPT-6.1 Terra): the other invoice is given the whole payment just as ours is asked for");
  for (const proven of ["", A]) {
    drained = true;
    run = await closing({ tot: 2000, proven, final: true, charges: [[A, { amount: 8000, share: 2000 }]] });
    is("the member is not settled as owed nothing: tried again", [drained, run.saved.r ?? null, run.out.failed, run.waiting], [false, null, 1, 1]);
    const again = await giveBackUnused(run.shop, DAY, { final: true });
    is("and then told of their $10", typeof again === "string" ? again : [again.unmade.map((u) => u.amount), again.none], [[1000], 0]);
  }
  drained = true;
  run = await closing({ tot: 8000, final: true, charges: [[A, { amount: 8000, share: 8000 }]] });
  is("control: a payment of this invoice alone, all of it given back: nothing is left to give", [run.saved.r, run.out.none], ["none", 1]);

  part("Was RED (GPT-6.1 Terra): the $7 went out on the closing day and waits at Stripe, where it may yet fail");
  answered = "pending";
  run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 300, null)] });
  is("one payment: the member is told of up to the whole $10", [posts, run.saved.r, run.saved.want, run.out.unmade.map((u) => u.amount)], [[[A, 700]], "over", 1000, [1000]]);
  run = await closing({ final: true, charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 3000, share: 3000 }]] });
  is("two payments: the $40 on its way and the $10 that neither could give", [posts, run.saved.r, run.saved.want], [[[A, 1000], [B, 3000]], "over", 5000]);
  balance = 1500;
  run = await closing({ final: true, charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]] });
  is("and when the balance does not cover the second", [posts, run.saved.r, run.saved.want, run.out.short.map((u) => u.amount)], [[[A, 1000]], "short", 5000, [5000]]);
  run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]] });
  is("before the closing day the creator reads what is not sent yet, and no more", run.out.short.map((u) => u.amount), [4000]);
  balance = 100_000;
  answered = "succeeded";

  part("Was RED (GPT-6.1 Terra): members who wait for the closing day never keep the others from being reached");
  {
    run = await closing({ tot: 2000, calls: 5000, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 300, null)] });
    const [raw] = await redis.pipeline([["HGET", paidKey(run.folder), SUB]]);
    const { w, ...fresh } = JSON.parse(String(raw)) as Record<string, unknown>;
    is("one that waits is written down as asked", typeof w, "number");
    const other = (i: number) => `${SUB}n${String(i).padStart(3, "0")}`;
    await redis.pipeline(Array.from({ length: REFUNDS_PER_REQUEST + 1 }, (_, i) => ["HSET", paidKey(run.folder), other(i), JSON.stringify(fresh)]));
    const press = async () => {
      const first = (await unusedRows(run.shop, DAY)).slice(0, REFUNDS_PER_REQUEST).map((r) => r.sub);
      const out = await giveBackUnused(run.shop, DAY);
      if (typeof out === "string") throw new Error(out);
      return { first, wait: out.wait, left: out.left };
    };
    const one = await press();
    is("the first page is all of members not asked yet, and one asked before is said to wait", [one.first.includes(SUB), one.wait, one.left], [false, REFUNDS_PER_REQUEST + 1, 1]);
    const two = await press();
    is("the next one begins with the member past it, then the one asked longest ago", two.first.slice(0, 2), [other(REFUNDS_PER_REQUEST), SUB]);
    is("and all of them are said to wait, with nobody left to press for", [two.wait, two.left], [REFUNDS_PER_REQUEST + 2, 0]);
    is("none is settled", (await unusedRows(run.shop, DAY)).length, REFUNDS_PER_REQUEST + 2);
    // On the closing day nobody waits any more: a page of refunds that Stripe is still processing, of longer periods,
    // comes after one not made yet, whenever that one was asked.
    const put = (sub: string, more: Record<string, unknown>) => redis.pipeline([["HSET", paidKey(run.folder), sub, JSON.stringify({ ...fresh, ...more })]]);
    for (let i = 0; i <= REFUNDS_PER_REQUEST; i += 1) await put(other(i), { r: "pending" });
    await put(SUB, { pe: (fresh.pe as number) - 86_400, w: Date.now() + 60_000 });
    await giveBackUnused(run.shop, DAY, { final: true });
    const [last] = await redis.pipeline([["HGET", paidKey(run.folder), SUB]]);
    is("the closing day's pass reaches it first", (JSON.parse(String(last)) as { r?: string }).r, "over");
  }

  part("A refund on a shared payment that does not read");
  extraRow = { id: "re_closeshareodd", object: "refund", amount: 300, currency: "usd", status: "brand_new_state", metadata: {} };
  run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]] });
  is("nothing is sent, and the member is tried again, on the closing day too", [posts, run.saved.r ?? null, run.out.failed], [[], null, 1]);
  run = await closing({ charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]] });
  is("nor in two payments", [posts, run.saved.r ?? null, run.out.failed], [[], null, 1]);
  run = await closing({ tot: 2000, charges: [[A, { amount: 2000, share: 2000 }]] });
  is("on a payment of this invoice alone the charge's own figure is enough, as before", [posts, run.saved.r], [[[A, 1000]], "done"]);
  extraRow = null;

  part("Controls");
  run = await closing({ tot: 2000, charges: [[A, { amount: 2000, share: 2000 }]], made: [refund(A, 300, null)] });
  is("a charge that paid only this invoice: what the creator gave back is taken off, as before", [posts, run.saved.back], [[[A, 700]], 700]);
  for (const [gave, final] of [[2000, false], [2000, true], [1000, false], [1000, true]] as const) {
    run = await closing({ final, tot: 2000, charges: [[A, { amount: 2000, share: 2000 }]], made: [refund(A, gave, null)] });
    is(`${final ? "on" : "before"} the closing day, the creator gave back $${gave / 100} already: nothing is owed, sent or told`, [posts, run.saved.r, run.out.none, run.out.failed, run.out.unmade.length, run.waiting], [[], "none", 1, 0, 0, 0]);
  }
  for (const counted of [true, false]) {
    pendingCounted = counted;
    const how = `Stripe's own total ${counted ? "counts" : "does not count"} a pending refund`;
    run = await closing({ final: true, tot: 2000, charges: [[A, { amount: 2000, share: 2000 }]], made: [refund(A, 300, null, "pending"), refund(A, 700, INVOICE, "pending")] });
    is(`${how}: the creator's $3 and our $7 on their way are the whole $10`, [posts, run.saved.r, run.saved.back, run.out.unmade.length], [[], "pending", 700, 0]);
    run = await closing({ final: true, tot: 2000, charges: [[A, { amount: 2000, share: 2000 }]], made: [refund(A, 300, null, "pending")] });
    is(`${how}: only the $7 left is given`, [posts, run.saved.r], [[[A, 700]], "done"]);
    run = await closing({ final: true, tot: 4000, charges: [[A, { amount: 2000, share: 2000 }], [B, { amount: 2000, share: 2000 }]], made: [refund(A, 600, null, "pending"), refund(A, 1400, INVOICE)] });
    is(`${how}, in two payments of this invoice alone: nothing more is given`, [posts, run.saved.r, run.out.unmade.length], [[], "done", 0]);
  }
  pendingCounted = true;
  for (const final of [false, true]) {
    run = await closing({ final, tot: 2000, charges: [[A, { amount: 2000, share: 2000 }]], made: [refund(A, 300, null, "failed"), refund(A, 700, INVOICE)] });
    is(`${final ? "on" : "before"} the closing day, the creator's own $3 failed after our $7 was made: settled, as before`, [posts, run.saved.r, run.saved.back], [[], "done", 700]);
  }
  run = await closing({ final: true, tot: 9000, charges: [[A, { amount: 3000, share: 3000 }]], made: [refund(A, 2000, INVOICE)] });
  is("a payment smaller than the invoice that gave all it had left: the rest is told, though this invoice alone was paid", [posts, run.saved.r, run.saved.want], [[], "over", 2500]);
  for (const share of ["1000", null, 0, undefined]) {
    run = await closing({ charges: [[A, { amount: 8000, ...(share === undefined ? {} : { share }) }], [B, { amount: 9000, share: 9000 }]] });
    is(`a part that does not read (${String(share)}) keeps the debt, with nothing sent`, [posts, run.saved.r ?? null, run.waiting], [[], null, 1]);
  }

  part("One payment, and the list does not say what it paid toward the invoice");
  const quietPart = (share: unknown, amount = 2000): [string, Charge][] => [[A, { amount, share }]];
  for (const share of [undefined, null]) {
    for (const final of [false, true]) {
      run = await closing({ final, tot: 2000, charges: quietPart(share) });
      is(`${share}, ${final ? "on" : "before"} the closing day, its charge is all that the invoice took: the $10 goes back`, [posts, run.saved.r, run.saved.back], [[[A, 1000]], "done", 1000]);
    }
    run = await closing({ tot: 2000, charges: quietPart(share), made: [refund(A, 300, null)] });
    is(`${share}: the creator's own $3 is taken off`, [posts, run.saved.back], [[[A, 700]], 700]);
    run = await closing({ tot: 2000, charges: quietPart(share), made: [refund(A, 1000, INVOICE)] });
    is(`${share}: given back before, it is never sent twice`, [posts, run.saved.r, run.saved.back], [[], "done", 1000]);
    run = await closing({ tot: 2000, charges: [[A, { amount: 2000, share, dispute: { amount: 2000, status: "lost" } }]] });
    is(`${share}: disputed, it is settled so`, [posts, run.saved.r], [[], "disputed"]);
    for (const [what, setup] of [
      ["a charge larger than the invoice", { tot: 2000, charges: quietPart(share, 8000) }],
      ["a charge larger than the invoice, disputed", { tot: 2000, charges: [[A, { amount: 8000, share, dispute: { amount: 8000, status: "lost" } }]] }],
      ["a charge smaller than the invoice", { tot: 2000, charges: quietPart(share, 1500) }],
      ["a charge in another currency", { tot: 2000, charges: quietPart(share), cur: "eur" }],
      ["what the invoice took was not kept", { tot: 2000, charges: quietPart(share), unkept: true }],
      ["the same payment listed twice, once with a part", { tot: 2000, charges: [[A, { amount: 2000, share: [1000, share] }]] }],
      ["the same payment listed twice, with no part", { tot: 2000, charges: [[A, { amount: 2000, share: [share, share] }]] }],
      ["another payment listed beside it", { tot: 2000, charges: [[A, { amount: 2000, share }], [B, { amount: 2000, share: 1000 }]] }],
      ["another listed first", { tot: 2000, charges: [[B, { amount: 2000, share: 1000 }], [A, { amount: 2000, share }]] }],
      ["a list with more to come", { tot: 2000, charges: quietPart(share), more: true }],
      ["a list that does not say whether there is more", { tot: 2000, charges: quietPart(share), more: null }],
      ["a payment of a state Stripe does not document beside it", { tot: 2000, charges: quietPart(share), odd: { status: "brand_new_state", payment: { type: "payment_intent", payment_intent: B } } }],
      ["a paid one that is no payment intent beside it", { tot: 2000, charges: quietPart(share), odd: { status: "paid", payment: { type: "out_of_band_payment" } } }],
    ] as [string, Parameters<typeof closing>[0]][]) {
      for (const final of [false, true]) {
        run = await closing({ ...setup, final });
        is(`${share}, ${what}, ${final ? "on" : "before"} the closing day: nothing is sent, and the member is tried again`, [posts, run.saved.r ?? null, run.out.failed, run.waiting], [[], null, 1, 1]);
      }
    }
    run = await closing({ tot: 2000, charges: quietPart(share), odd: { status: "open", payment: { type: "payment_intent", payment_intent: B } } });
    is(`${share}, one not paid beside it: that one took nothing`, [posts, run.saved.r], [[[A, 1000]], "done"]);
  }
  for (const share of ["2000", 0, -2000, 1999.5, true, {}]) {
    run = await closing({ tot: 2000, charges: quietPart(share) });
    is(`a part that is there and does not read (${JSON.stringify(share)}) is not taken for a missing one`, [posts, run.saved.r ?? null, run.out.failed], [[], null, 1]);
  }

  part("The balance does not cover it, with part of what is owed in doubt");
  for (const how of ["read in the balance", "said by Stripe as the refund is asked for"]) {
    if (how.startsWith("read")) balance = 500;
    else poor = true;
    run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 300, null)] });
    is(`${how}: the member is told of the whole $10, not only of the $7 that would have been sent`, [posts, made.length, run.saved.r, run.saved.want, run.out.short.map((s) => s.amount)], [how.startsWith("read") ? [] : [[A, 700]], 1, "short", 1000, [1000]]);
    run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 1000 }], [B, { amount: 1000, share: 1000 }]], made: [refund(A, 300, null)] });
    is(`${how}: the same of an invoice paid in two parts`, [made.length, run.saved.r, run.saved.want, run.out.short.map((s) => s.amount)], [1, "short", 1000, [1000]]);
    balance = 100_000;
    poor = false;
  }

  part("Refused by the card on the closing day, with part of what is owed in doubt");
  answered = "failed";
  run = await closing({ tot: 2000, final: true, charges: [[A, { amount: 8000, share: 2000 }]], made: [refund(A, 300, null)] });
  is("the $7 is asked for once, and the member is told of the whole $10", [posts, run.saved.r, run.saved.want, run.out.unmade.map((u) => u.amount), run.out.failed, run.waiting], [[[A, 700]], "over", 1000, [1000], 0, 0]);
  answered = "succeeded";

  part("One member refunded, and the next, past the closing's calls, could not be written down");
  for (const sent of [true, false]) {
    const real = redis.pipeline;
    redis.pipeline = (async (commands: Parameters<typeof real>[0]) => {
      if (looking && commands[0]?.[0] === "HSET" && commands[0][2] === (sent ? `${SUB}b` : SUB)) throw new Error("the database did not answer");
      return real.call(redis, commands);
    }) as typeof redis.pipeline;
    const said = await closing({ proven: A, beside: true, final: true, calls: 0, rcalls: sent ? 3 : 0, charges: [[A, { amount: 10_000, share: 10_000 }]] }).catch((error: unknown) => String(error));
    redis.pipeline = real;
    looking = false;
    is(sent ? "what was sent is said, and the next is left for later" : "with nothing sent, the failure itself is said", typeof said === "string" ? said : [posts, said.out.done.map((d) => d.amount), said.out.left, said.out.unmade.length], sent ? [[[A, 5000]], [5000], 1, 0] : "Error: the database did not answer");
  }
  console.error = quiet;
  done();
}
main().catch((error) => { console.log(error); process.exit(1); });
