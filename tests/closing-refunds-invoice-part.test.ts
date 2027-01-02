/**
 * A closing refund asks each payment for no more than it paid toward the member's invoice (#4451, Codex X8, money).
 *
 * A $100 invoice was paid $10 by charge A ($80, which also paid another invoice) and $90 by charge B, and $50 of unused
 * time is owed. A was asked for all $50, so $40 was money of the other invoice. The harness stands in for Stripe; real
 * MemoryRedis, synthetic figures.
 */
import { giveBackUnused } from "@/lib/closing-refunds";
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
/** What Stripe says of a refund just asked for. */
let answers = "succeeded";
/** Stripe makes no refund, and says so with a 500. */
let down = false;
const refunded = (pi: string) => made.filter((r) => r.pi === pi && r.status !== "failed").reduce((sum, r) => sum + r.amount, 0);

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/balance") return Response.json({ object: "balance", available: [{ amount: 100_000, currency: "usd" }] });
  if (path === `/invoices/${INVOICE}`) return Response.json({ id: INVOICE, object: "invoice", payment_intent: null });
  if (path === "/invoice_payments") {
    const rows = [...charges].flatMap(([pi, c]) => (Array.isArray(c.share) ? c.share : ["share" in c ? c.share : undefined]).map((share) => ({ pi, share })));
    const data = rows.map(({ pi, share }, i) => ({ id: `inpay_closeshare${i}`, object: "invoice_payment", invoice: INVOICE, status: "paid", ...(share === undefined ? {} : { amount_paid: share }), payment: { type: "payment_intent", payment_intent: pi } })) as Record<string, unknown>[];
    return new Response(JSON.stringify({ object: "list", has_more: false, data }).replace('"1e400"', "1e400"));
  }
  if (path.startsWith("/payment_intents/")) {
    const id = decodeURIComponent(path.slice("/payment_intents/".length));
    const c = charges.get(id)!;
    return Response.json({ id, object: "payment_intent", latest_charge: { id: `ch_${id.slice(3)}`, payment_intent: id, amount: c.amount, currency: "usd", amount_refunded: refunded(id), disputed: Boolean(c.dispute), balance_transaction: null } });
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
    if (amount > charges.get(pi)!.amount - refunded(pi)) return Response.json({ error: { type: "invalid_request_error", code: "charge_exceeds_refundable", message: "too much" } }, { status: 400 });
    if (down) return Response.json({ error: { type: "api_error", message: "synthetic" } }, { status: 500 });
    made.push({ pi, amount, inv: String(body.get("metadata[closing_refund]")), status: answers });
    return Response.json({ id: `re_closeshare${made.length}`, object: "refund", amount, currency: "usd", payment_intent: pi, status: answers, metadata: { closing_refund: body.get("metadata[closing_refund]") } });
  }
  if (path === "/refunds") {
    const pi = url.searchParams.get("payment_intent");
    const data = made.flatMap((r, i) => (r.pi === pi ? [{ id: `re_closeshare${i + 1}`, object: "refund", amount: r.amount, currency: "usd", payment_intent: r.pi, status: r.status, metadata: r.inv ? { [r.mark ?? "closing_refund"]: r.inv } : {} }] : []) as Record<string, unknown>[]);
    return Response.json({ object: "list", has_more: false, data });
  }
  return Response.json({ error: { message: "unexpected synthetic request" } }, { status: 404 });
}) as typeof fetch;

let shops = 0;
/** One closing store with one member, owed half of `tot`, and what its refunds came to. */
async function closing(setup: { charges: [string, Charge][]; made?: Refund[]; tot?: number; final?: boolean; calls?: number; back?: number }) {
  redis.clear();
  charges = new Map(setup.charges);
  made = setup.made ?? [];
  posts = [];
  shops += 1;
  const tot = setup.tot ?? 10_000;
  const email = `closeshare-${shops}@example.com`;
  await claimHandle(email, `closeshare${shops}`, "Shared charge fixture", "");
  const shop = { ...(await storeForEmail(email))!, stripeAccountId: "acct_closeshare1" } as Store;
  const folder = await storeFolder(email);
  await redis.pipeline([
    ["HSET", paidKey(folder), SUB, JSON.stringify({ inv: INVOICE, amt: tot, tot, cur: "usd", ps: DAY_SECONDS - 15 * 86_400, pe: DAY_SECONDS + 15 * 86_400, e: "member@example.com", back: setup.back })],
    ["HSET", workKey(folder), "calls", setup.calls ?? 60, "rcalls", setup.calls ?? 60],
  ]);
  const out = await giveBackUnused(shop, DAY, { final: setup.final === true });
  if (typeof out === "string") throw new Error(out);
  const saved = JSON.parse(String((await redis.pipeline([["HGET", paidKey(folder), SUB]]))[0])) as { r?: string; back?: number; want?: number; f?: number };
  const calls = Number((await redis.pipeline([["HGET", workKey(folder), "calls"]]))[0]);
  return { out, saved, calls };
}
const refund = (pi: string, amount: number, inv: string | null, status = "succeeded"): Refund => ({ pi, amount, inv, status });
const SPLIT: [string, Charge][] = [[A, { amount: 8000, share: 1000 }], [B, { amount: 9000, share: 9000 }]];

async function main() {
  process.env.STRIPE_SECRET_KEY = "sk_test_closing_share_synthetic";
  const quiet = console.error;
  console.error = () => {};

  part("A paid $10 of this invoice out of $80, B $90");
  let run = await closing({ charges: SPLIT });
  is("each payment is asked for no more than its part of this invoice", posts, [[A, 1000], [B, 4000]]);
  is("the member has the whole $50 back", [run.saved.r, run.saved.back], ["done", 5000]);
  run = await closing({ charges: [[A, { amount: 8000, share: [400, 600] }], SPLIT[1]] });
  is("a payment listed twice for this invoice paid the sum of its parts", posts, [[A, 1000], [B, 4000]]);
  run = await closing({ charges: [[A, { amount: 8000, share: "1000" }], SPLIT[1]] });
  is("a part that does not read: nothing is sent, and the member is tried again", [posts, run.saved.r ?? null, run.out.failed], [[], null, 1]);
  run = await closing({ charges: [[A, { amount: 8000, share: -1000 }], SPLIT[1]] });
  is("nor a part below zero", [posts, run.out.failed], [[], 1]);
  run = await closing({ charges: [[A, { amount: 8000, share: "1e400" }], SPLIT[1]] });
  is("nor a number too large to be one, which JSON reads as Infinity", [posts, run.out.failed], [[], 1]);
  for (const [how, share] of [["a list that does not say the part", undefined], ["or says null", null], ["or more than the payment took", 9000], ["or says it in one of its two rows alone", [400, null]], ["whichever comes first", [undefined, 400]]] as const) {
    run = await closing({ charges: [[A, { amount: 1000, share }], SPLIT[1]] });
    is(`${how}: the whole payment, as before`, posts, [[A, 1000], [B, 4000]]);
  }

  part("Ours under this invoice is taken off");
  run = await closing({ charges: SPLIT, made: [refund(A, 1000, INVOICE)] });
  is("and that payment is not asked again", [posts, run.saved.r, run.saved.back], [[[B, 4000]], "done", 5000]);
  run = await closing({ charges: SPLIT, made: [refund(A, 400, INVOICE)] });
  is("nor for what is left of its part: one refund of ours on each", [posts, run.saved.r, run.saved.back], [[[B, 4600]], "done", 5000]);
  run = await closing({ charges: SPLIT, made: [refund(A, 5000, INVOICE)] });
  is("one made before this fix, past its part, counts whole", [posts, run.saved.r, run.saved.back], [[], "done", 5000]);

  part("What a shared payment gave back comes off whole, as on main: it may have been for this time");
  run = await closing({ charges: SPLIT, made: [refund(A, 5000, null)] });
  is("$50 given back by hand: nothing is owed", [posts, run.saved.r], [[], "none"]);
  run = await closing({ charges: SPLIT, made: [refund(A, 2000, OTHER)] });
  is("$20 given back: A has no part left to give, and B gives the $30", [posts, run.saved.r, run.saved.back], [[[B, 3000]], "done", 3000]);
  run = await closing({ charges: SPLIT, made: [refund(A, 500, null)] });
  is("$5 given back: A is asked for the $5 left of its part", [posts, run.saved.r, run.saved.back], [[[A, 500], [B, 4000]], "done", 4500]);
  run = await closing({ charges: [[A, { amount: 8000, share: 1000, dispute: { amount: 2000, status: "lost" } }], SPLIT[1]] });
  is("$20 lost to a dispute: the same as given back", [posts, run.saved.r, run.saved.back], [[[B, 3000]], "done", 3000]);
  run = await closing({ charges: [[A, { amount: 8000, share: 0 }], SPLIT[1]] });
  is("a payment that paid none of this invoice is asked for nothing", [posts, run.saved.r], [[[B, 5000]], "done"]);

  part("B cannot give back: what A paid for the other invoice is not asked for in its place");
  const held: [string, Charge][] = [SPLIT[0], [B, { amount: 9000, share: 9000, dispute: { amount: 9000, status: "warning_needs_response" } }]];
  run = await closing({ charges: held });
  is("A gives its $10, and the member is tried again for the rest", [posts, run.saved.r ?? null, run.out.failed], [[[A, 1000]], null, 1]);
  run = await closing({ charges: held, final: true });
  is("on the closing day the member is told of the $40", [posts, run.saved.r, run.saved.want, run.out.unmade.map((u) => u.amount)], [[[A, 1000]], "over", 4000, [4000]]);

  answers = "pending";
  for (const [what, charge] of [["a payment that another invoice shares", SPLIT[0]], ["one that is all this invoice's", [A, { amount: 1000, share: 1000 }]]] as [string, [string, Charge]][]) {
    for (const final of [false, true]) {
      run = await closing({ charges: [charge, held[1]], final });
      is(`${what}: while its $10 is on its way the member is not settled, and nobody is told yet`, [posts, run.saved.r ?? null, run.saved.back, run.out.failed, run.out.pending, run.out.unmade], [[[A, 1000]], null, 1000, 1, 1, []]);
      run = await closing({ charges: [charge, held[1]], final, made: [refund(A, 1000, INVOICE, "pending")] });
      is("nor is it on the next day, and nothing more is sent", [posts, run.saved.r ?? null, run.out.failed, run.out.unmade], [[], null, 1, []]);
    }
  }
  run = await closing({ charges: held, final: true, calls: 9, made: [refund(A, 1000, INVOICE, "pending")] });
  is("with the closing's calls used up before any wait, the member is told of the whole, as on main", [posts, run.saved.r, run.saved.f, run.out.unmade.map((u) => u.amount)], [[], "over", 1, [5000]]);
  run = await closing({ charges: held, final: true, calls: 9, back: 1000, made: [refund(A, 1000, INVOICE, "pending")] });
  is("and after one, of the $40", [posts, run.saved.r, run.saved.f, run.out.unmade.map((u) => u.amount)], [[], "over", 1, [4000]]);
  down = true;
  run = await closing({ charges: held, final: true, back: 1000, made: [refund(A, 1000, INVOICE, "failed")] });
  down = false;
  is("and the $10 that failed since is not taken as given any more, also when Stripe does not answer a new one", [posts, run.saved.r ?? null, run.saved.back ?? null, run.out.failed], [[[A, 1000]], null, null, 1]);
  const failed = (times: number) => Array.from({ length: times }, () => refund(A, 1000, INVOICE, "failed"));
  run = await closing({ charges: held, final: true, made: [...failed(2), refund(A, 1000, INVOICE, "pending")] });
  is("one that failed twice is still waited for", [posts, run.saved.r ?? null], [[], null]);
  run = await closing({ charges: held, final: true, made: [...failed(3), refund(A, 1000, INVOICE, "pending")] });
  is("but not one that failed three times: the member is told of the $40", [posts, run.saved.r, run.saved.want], [[], "over", 4000]);
  answers = "succeeded";
  run = await closing({ charges: held, final: true, made: [refund(A, 1000, INVOICE)] });
  is("once it is there, the member is told of the $40", [posts, run.saved.r, run.saved.want, run.out.unmade.map((u) => u.amount)], [[], "over", 4000, [4000]]);
  run = await closing({ charges: held, final: true, made: [refund(A, 1000, INVOICE, "failed")] });
  is("had it failed, it is asked for again", [posts, run.saved.r, run.saved.want], [[[A, 1000]], "over", 4000]);
  run = await closing({ charges: SPLIT, final: true, made: [refund(A, 1000, INVOICE, "pending")] });
  is("and if B can give by then, it gives the $40, and nobody is told", [posts, run.saved.r, run.saved.back, run.out.unmade], [[[B, 4000]], "pending", 5000, []]);
  answers = "pending";
  run = await closing({ charges: SPLIT });
  is("all of it on its way is settled as waiting, as before", [posts, run.saved.r, run.saved.back], [[[A, 1000], [B, 4000]], "pending", 5000]);
  answers = "succeeded";

  part("As before");
  run = await closing({ tot: 2000, charges: [[A, { amount: 8000, share: 2000 }]] });
  is("an invoice's only payment, which paid another too: no more than half of this one's $20", [posts, run.saved.r, 60 - run.calls], [[[A, 1000]], "done", 5]);
  run = await closing({ charges: [[A, { amount: 1000, share: 1000 }], SPLIT[1]], made: [refund(A, 300, null), refund(B, 1000, null)] });
  is("payments of this invoice alone: every refund on them is taken off", [posts, run.saved.r, run.saved.back], [[[A, 700], [B, 3000]], "done", 3700]);

  console.error = quiet;
  done();
}

void main();
