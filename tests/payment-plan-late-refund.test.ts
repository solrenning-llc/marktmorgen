/**
 * A payment taken after a plan's own end is given back (lib/plans.ts and lib/plan-late-refunds.ts; the owner's
 * decision of 9 November 2026, item 12: "Parcela cobrada depois da data final: reembolso automático, idempotente, e
 * cancelar o que restar do agendamento. A data foi prometida ao comprador.").
 *
 * Checked against a stand-in for the creator's Stripe account:
 *
 *   - a plan past its end has what is left of its schedule ended (DELETE), and every payment Stripe took after the
 *     end (an invoice created at or after it) refunded in full, once, under an idempotency key and a mark of its
 *     own invoice; a second pass refunds nothing more;
 *   - a payment inside the plan's term is never refunded, even when Stripe's list holds it;
 *   - a disputed payment is never refunded (the buyer's bank already gives it back);
 *   - a refund already made under the invoice's mark is never made again, even when the charge does not show it yet;
 *   - an answer that cannot be read (the list of invoices, the refund's reply) refunds nothing more on a guess and
 *     does not settle the plan: it stays in its line, and the next pass finds the refund already made;
 *   - a balance that does not cover the refund: nothing is attempted, the plan stays in its line to be tried again;
 *   - a plan Stripe already canceled after its end still has its late payments refunded (a pass that ended it and
 *     could not refund);
 *   - a plan canceled at or before its own end reads no invoices at all;
 *   - a try stays within the registry's Stripe calls (PLAN_SETTLE_RUN in tests/plan-cost-registry.ts);
 *   - the reviews of #3367 at 9489992283 (Claude 3, MEDIUM 1 and 2; Claude 6, N1): a payment Stripe refuses to refund
 *     for good (a 4xx such as charge_expired_for_refund) is left owed and the others are still refunded in the same
 *     pass; a refund Stripe answers pending is not money given back: the plan stays in its line, is read again, and
 *     settles only once the refund reads succeeded; one that then fails is made again.
 */
import { addPeriods, finishPlan, rememberPlan, settlePlans } from "@/lib/plans";
import { owedPlanWords, stuckPlanWords } from "@/lib/plan-stuck-notice";
import { LATE_REFUND_CALLS, LATE_REFUNDS_PER_TRY, refundLatePayments } from "@/lib/plan-late-refunds";
import * as registry from "./plan-cost-registry";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_plan_late_refund";

const ACCOUNT = "acct_1TestPlansLate1";
const DAY = 86_400;
const realNow = Date.now;
const clock = Math.floor(realNow() / 1000);
Date.now = () => clock * 1000;

type Charge = { id: string; object: "charge"; payment_intent: string; amount: number; amount_refunded: number; disputed: boolean; dispute?: { id: string; object: "dispute"; status: string; charge: string; amount?: number; currency?: string } | null; currency: string; balance_transaction: { amount: number; currency: string }; invoice: string };
type Invoice = { id: string; object: "invoice"; subscription: string; status: string; created: number; amount_paid: number; paid_out_of_band: boolean; charge: Charge };
type Refund = { id: string; object: "refund"; payment_intent: string; amount: number; currency: string; status: string; metadata: Record<string, string> };

const sessions: Record<string, Record<string, unknown>> = {};
const subscriptions: Record<string, Record<string, unknown>> = {};
const invoices: Record<string, Invoice[]> = {};
/** Refunds Stripe made, by payment intent. */
const refunds: Record<string, Refund[]> = {};
/** Every POST /refunds sent, with its idempotency key and body. */
const posts: { key: string | null; body: URLSearchParams }[] = [];
/** Idempotency keys already answered: a repeat gets the same refund, never a second. */
const keyed = new Map<string, Refund>();
const cancels: string[] = [];
/** Every payment intent whose refunds were asked for. */
const looked: string[] = [];
const invoiceQueries: URLSearchParams[] = [];
let balance = 1_000_000;
let stripeCalls = 0;
/** When set, the reply to the next POST /refunds (the refund is still made at Stripe, as on a reply lost on the way). */
let refundReply: unknown = null;
/** When set, what GET /invoices answers. */
let invoiceList: unknown = null;
/** While true, a refund made does not show on its charge's amount_refunded (Stripe's objects read at different times). */
let chargeLags = false;
/** The status Stripe gives a refund it makes. */
let refundStatus = "succeeded";
/** Payment intents whose refund Stripe refuses for good (a 400 with this code). */
const refusedFor = new Map<string, string>();
/** When set, the creator's account refuses us on every request, as Stripe does once the account disconnected us. */
let accountRefused = false;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname !== "api.stripe.com") return answer({ object: "list", data: [], has_more: false });
  stripeCalls += 1;
  if (accountRefused) return answer({ error: { type: "invalid_request_error", message: "The provided key does not have access to account acct_synthetic (or that account does not exist)." } }, 403);
  const method = init?.method ?? "GET";
  const path = url.pathname.replace(/^\/v1/, "");
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const session = /^\/checkout\/sessions\/(cs_test_[A-Za-z0-9]+)$/.exec(path);
  if (session) return sessions[session[1]] ? answer(sessions[session[1]]) : answer({ error: { message: "No such checkout" } }, 404);
  const sub = /^\/subscriptions\/(sub_[A-Za-z0-9]+)$/.exec(path);
  if (sub && method === "GET") return answer(subscriptions[sub[1]] ?? {});
  if (sub && method === "DELETE") {
    cancels.push(sub[1]);
    subscriptions[sub[1]] = { ...subscriptions[sub[1]], status: "canceled", ended_at: clock };
    return answer(subscriptions[sub[1]]);
  }
  if (sub && method === "POST") {
    const body = new URLSearchParams(String(init?.body));
    subscriptions[sub[1]] = { ...subscriptions[sub[1]], cancel_at: Number(body.get("cancel_at")) };
    return answer(subscriptions[sub[1]]);
  }
  if (path === "/invoices" && method === "GET") {
    invoiceQueries.push(url.searchParams);
    if (invoiceList !== null) return answer(invoiceList);
    // Filtered by subscription only: the code must not trust the list to hold only payments after the end.
    const rows = (invoices[url.searchParams.get("subscription") ?? ""] ?? []).filter((row) => row.status === "paid");
    return answer({ object: "list", data: rows, has_more: false, url: "/v1/invoices" });
  }
  if (path === "/balance" && method === "GET") return answer({ object: "balance", available: [{ amount: balance, currency: "usd" }], pending: [] });
  if (path === "/refunds" && method === "GET") {
    const intent = url.searchParams.get("payment_intent") ?? "";
    looked.push(intent);
    return answer({ object: "list", data: refunds[intent] ?? [], has_more: false, url: "/v1/refunds" });
  }
  if (path === "/refunds" && method === "POST") {
    const body = new URLSearchParams(String(init?.body));
    const key = headers["Idempotency-Key"] ?? null;
    posts.push({ key, body });
    const again = key ? keyed.get(key) : undefined;
    if (again) return answer(again);
    const intent = body.get("payment_intent") ?? "";
    const charge = Object.values(invoices).flat().map((row) => row.charge).find((c) => c.payment_intent === intent);
    if (!charge) return answer({ error: { message: "No such payment_intent" } }, 404);
    // As Stripe does: a charge with a dispute still open (or lost) is refused; one whose dispute the creator won can be refunded.
    if (charge.disputed && charge.dispute?.status !== "won") return answer({ error: { type: "invalid_request_error", code: "charge_disputed", message: "disputed" } }, 400);
    const refused = refusedFor.get(intent);
    if (refused) return answer({ error: { type: "invalid_request_error", code: refused, message: "This charge can no longer be refunded." } }, 400);
    const amount = Number(body.get("amount") ?? charge.amount - charge.amount_refunded);
    const made: Refund = { id: `re_${intent.slice(3)}${(refunds[intent]?.length ?? 0) + 1}`, object: "refund", payment_intent: intent, amount, currency: "usd", status: refundStatus, metadata: Object.fromEntries([...body].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v])) };
    (refunds[intent] ??= []).push(made);
    if (!chargeLags) charge.amount_refunded += amount;
    balance -= amount;
    // Stripe keeps the first answer under its key and replays it as it was, whatever the refund became since.
    if (key) keyed.set(key, { ...made, metadata: { ...made.metadata } });
    if (refundReply !== null) {
      const reply = refundReply;
      refundReply = null;
      return answer(reply);
    }
    return answer(made);
  }
  return answer({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

let serial = 0;
/** A monthly plan of `payments`, its first payment `ago` days back, with one paid invoice per month Stripe charged. */
function plan(payments: number, ago: number, charged: number, over: Record<string, unknown> = {}): { session: string; sub: string; end: number; invoices: Invoice[] } {
  serial += 1;
  const tag = `late${String(serial).padStart(8, "0")}`;
  const session = `cs_test_${tag}`;
  const sub = `sub_${tag}`;
  const anchor = clock - ago * DAY;
  sessions[session] = { id: session, status: "complete", subscription: sub, metadata: { store: "harbor", kind: "plan", plan_payments: String(payments), plan_interval: "month" } };
  subscriptions[sub] = { id: sub, status: "active", billing_cycle_anchor: anchor, trial_end: null, ...over };
  invoices[sub] = Array.from({ length: charged }, (_, i) => {
    const id = `in_${tag}x${i}`;
    const intent = `pi_${tag}x${i}`;
    return {
      id,
      object: "invoice" as const,
      subscription: sub,
      status: "paid",
      created: addPeriods(anchor, "month", i),
      amount_paid: 5_000,
      currency: "usd",
      paid_out_of_band: false,
      charge: { id: `ch_${tag}x${i}`, object: "charge" as const, payment_intent: intent, amount: 5_000, amount_refunded: 0, disputed: false, currency: "usd", balance_transaction: { amount: 5_000, currency: "usd" }, invoice: id },
    };
  });
  return { session, sub, end: addPeriods(anchor, "month", payments), invoices: invoices[sub] };
}
/** Makes a late payment one that stays owed, day after day, for the reason named. */
function owedAs(row: Invoice, kind: "refused" | "part pending" | "disputed, part pending" | "given back, pending"): void {
  const { charge } = row;
  if (kind === "refused") {
    refusedFor.set(charge.payment_intent, "charge_expired_for_refund");
    return;
  }
  const back = kind === "given back, pending" ? charge.amount : 1_000;
  charge.amount_refunded = back;
  refunds[charge.payment_intent] = [{ id: `re_${charge.payment_intent.slice(3)}1`, object: "refund", payment_intent: charge.payment_intent, amount: back, currency: "usd", status: "pending", metadata: {} }];
  if (kind !== "disputed, part pending") return;
  charge.disputed = true;
  charge.dispute = { id: `dp_${charge.payment_intent.slice(3)}`, object: "dispute", status: "lost", charge: charge.id, amount: charge.amount - back, currency: "usd" };
}
const madeFor = (row: Invoice) => refunds[row.charge.payment_intent] ?? [];
const inALine = async (session: string) => {
  const [pending, retry] = await redis.pipeline([["SMEMBERS", "nl:plans:pending"], ["ZRANGEBYSCORE", "nl:plans:retry", "-inf", "+inf"]]);
  return [...(pending as string[]), ...(retry as string[])].some((m) => m.startsWith(`${ACCOUNT}|${session}|`));
};
const reset = () => {
  posts.length = 0;
  cancels.length = 0;
  invoiceQueries.length = 0;
  refundReply = null;
  invoiceList = null;
  chargeLags = false;
  refundStatus = "succeeded";
  refusedFor.clear();
  balance = 1_000_000;
};

async function main(): Promise<void> {
  const realError = console.error;
  console.error = () => {};
  redis.clear();

  part("A payment taken after the plan's end is refunded once; the rest of the schedule is ended");
  reset();
  // Three monthly payments; Stripe kept charging: five taken, the fourth and fifth after the end.
  const a = plan(3, 130, 5);
  await rememberPlan(ACCOUNT, a.session);
  const first = await settlePlans();
  is("what is left of the schedule is ended (DELETE)", cancels, [a.sub]);
  is("the two payments after the end are refunded, each once and in full", a.invoices.map((row) => madeFor(row).map((r) => r.amount)), [[], [], [], [5_000], [5_000]]);
  is("each under its own invoice's idempotency key and mark", posts.map((p) => [p.key, p.body.get("metadata[plan_late_refund]")]), [a.invoices[3], a.invoices[4]].map((row) => [`plan-late-refund:${row.id}`, row.id]));
  is("the invoices asked for are the subscription's paid ones from its end on", invoiceQueries.map((q) => [q.get("subscription"), q.get("status"), q.get("created[gte]")]), [[a.sub, "paid", String(a.end)]]);
  // Settled, and watched a while for a refund Stripe fails later (#3367, LOW 1 of 6938631896): read further below.
  is("the plan is settled", first.done, 1);
  posts.length = 0;
  is("a second pass, the subscription canceled, refunds nothing more", [await finishPlan(ACCOUNT, a.session), posts.length], ["done", 0]);

  part("A payment inside the plan's term is never refunded");
  reset();
  // Stopped at its third payment: nothing taken after the end, though the list holds every payment.
  const b = plan(3, 100, 3);
  is("ended, nothing refunded", [await finishPlan(ACCOUNT, b.session), cancels, posts.length], ["done", [b.sub], 0]);

  part("A disputed payment is never refunded");
  reset();
  const c = plan(2, 100, 4);
  c.invoices[2].charge.disputed = true;
  c.invoices[2].charge.dispute = { id: "du_lostx2", object: "dispute", status: "lost", charge: c.invoices[2].charge.id, amount: 5_000, currency: "usd" };
  is("settled, only the undisputed late payment refunded", [await finishPlan(ACCOUNT, c.session), madeFor(c.invoices[2]).length, madeFor(c.invoices[3]).length], ["done", 0, 1]);
  is("no refund was even asked for the disputed one", posts.filter((p) => p.body.get("payment_intent") === c.invoices[2].charge.payment_intent).length, 0);

  part("A lost partial dispute keeps the late payment in the daily retry line");
  reset();
  redis.clear();
  const partialDispute = plan(2, 100, 3);
  const disputedCharge = partialDispute.invoices[2].charge;
  disputedCharge.disputed = true;
  disputedCharge.dispute = { id: "du_lostpartial", object: "dispute", status: "lost", charge: disputedCharge.id, amount: 1_000, currency: "usd" };
  await rememberPlan(ACCOUNT, partialDispute.session);
  const partialDisputeRun = await settlePlans();
  is("a 1000 chargeback on a 5000 payment is owed, not done, and remains reachable", [partialDisputeRun.owed, partialDisputeRun.done, await inALine(partialDispute.session), posts.length], [1, 0, true, 0]);
  // A later, readable full return is evidence the old partial answer did not provide.
  disputedCharge.dispute.amount = 5_000;
  Date.now = () => (clock + DAY) * 1000;
  const reconciled = await settlePlans();
  is("only a later full return releases the daily line, without a refund POST", [reconciled.done, await inALine(partialDispute.session), posts.length], [1, false, 0]);
  Date.now = () => clock * 1000;

  // Codex X5's MEDIUM at 52e9c7a1ed (adopted by Claude 3, nuvem E): `charge.disputed` stays true after the dispute closes,
  // so a dispute the creator won left them a payment taken after the plan's end, never refunded.
  part("A late payment whose dispute the creator won is refunded");
  reset();
  const w = plan(2, 100, 3);
  w.invoices[2].charge.disputed = true;
  w.invoices[2].charge.dispute = { id: "du_wonx2", object: "dispute", status: "won", charge: w.invoices[2].charge.id };
  is("settled, the late payment refunded once in full", [await finishPlan(ACCOUNT, w.session), madeFor(w.invoices[2]).map((r) => r.amount)], ["done", [5_000]]);

  part("A late payment whose dispute is still open is tried again, never settled as given back");
  reset();
  const o = plan(2, 100, 3);
  o.invoices[2].charge.disputed = true;
  o.invoices[2].charge.dispute = { id: "du_openx2", object: "dispute", status: "under_review", charge: o.invoices[2].charge.id };
  is("owed, nothing refunded while the bank decides", [await finishPlan(ACCOUNT, o.session), madeFor(o.invoices[2]).length], ["owed", 0]);

  part("A refund already made under the invoice's mark is never made again");
  reset();
  const d = plan(2, 70, 3);
  chargeLags = true;
  is("refunded once", [await finishPlan(ACCOUNT, d.session), madeFor(d.invoices[2]).length], ["done", 1]);
  posts.length = 0;
  // The charge does not show it yet; the refunds list does.
  is("a second pass reads the refund made and sends none", [await finishPlan(ACCOUNT, d.session), posts.length, madeFor(d.invoices[2]).length], ["done", 0, 1]);

  part("Unknown is never settled, and never refunded again on a guess");
  reset();
  const e = plan(2, 70, 3);
  refundReply = { id: "re_unreadable", object: "refund", status: "processing_maybe" };
  const unknown = await finishPlan(ACCOUNT, e.session).catch(() => "threw");
  is("a refund's reply that does not read does not settle the plan", unknown === "done", false);
  await rememberPlan(ACCOUNT, e.session);
  posts.length = 0;
  const after = await finishPlan(ACCOUNT, e.session);
  is("the next pass finds the refund made and sends no other", [after, posts.length, madeFor(e.invoices[2]).length], ["done", 0, 1]);
  reset();
  const f = plan(2, 70, 3);
  invoiceList = { object: "list", data: f.invoices, has_more: true };
  const partial = await finishPlan(ACCOUNT, f.session).catch(() => "threw");
  is("a list of invoices that is not whole refunds nothing and does not settle", [partial === "done", posts.length], [false, 0]);
  for (const [what, answered] of [["a word", "none"], ["another object", { object: "invoice", data: [], has_more: false }], ["a list with no rows of its own", { object: "list", data: null, has_more: false }]] as const) {
    invoiceList = answered;
    is(`${what} in place of the list: the same`, [await finishPlan(ACCOUNT, f.session).catch(() => "threw"), posts.length], [partial, 0]);
  }
  invoiceList = { object: "list", data: [{ id: f.invoices[2].id, object: "invoice" }], has_more: false };
  const shapeless = await finishPlan(ACCOUNT, f.session).catch(() => "threw");
  is("an invoice that does not read refunds nothing and does not settle", [shapeless === "done", posts.length], [false, 0]);

  part("A balance that does not cover the refund: nothing attempted, the plan kept");
  reset();
  const g = plan(2, 70, 3);
  balance = 1_000;
  await rememberPlan(ACCOUNT, g.session);
  await settlePlans();
  is("no refund asked, the plan still in its line", [posts.length, await inALine(g.session)], [0, true]);

  part("A plan Stripe already canceled after its end still has its late payments refunded");
  reset();
  const h = plan(2, 70, 3, { status: "canceled", ended_at: clock - 5 * DAY });
  is("refunded once, then settled", [await finishPlan(ACCOUNT, h.session), madeFor(h.invoices[2]).length, cancels.length], ["done", 1, 0]);
  reset();
  const k = plan(2, 70, 2);
  subscriptions[k.sub] = { ...subscriptions[k.sub], status: "canceled", ended_at: k.end };
  is("one canceled at its own end reads no invoices", [await finishPlan(ACCOUNT, k.session), invoiceQueries.length], ["done", 0]);

  part("A payment Stripe refuses to refund for good is left owed; the others are still refunded (Claude 3, MEDIUM 1)");
  reset();
  const r = plan(2, 130, 5);
  refusedFor.set(r.invoices[2].charge.payment_intent, "charge_expired_for_refund");
  await rememberPlan(ACCOUNT, r.session);
  const refusedRun = await settlePlans();
  is("the two refundable late payments are refunded in the same pass", [madeFor(r.invoices[3]).length, madeFor(r.invoices[4]).length], [1, 1]);
  is("the refused one is not, and the plan is kept as owed, not as a failure", [madeFor(r.invoices[2]).length, refusedRun.owed, refusedRun.failed, await inALine(r.session)], [0, 1, 0, true]);

  part("A refund Stripe answers pending is not given back yet (Claude 3, MEDIUM 2; Claude 6, N1)");
  reset();
  const p = plan(2, 70, 3);
  refundStatus = "pending";
  await rememberPlan(ACCOUNT, p.session);
  const pendingRun = await settlePlans();
  is("refunded once, pending: the plan is not settled and stays in its line", [madeFor(p.invoices[2]).length, pendingRun.done, await inALine(p.session)], [1, 0, true]);
  posts.length = 0;
  is("read again while pending: no second refund, still owed", [await finishPlan(ACCOUNT, p.session), posts.length], ["owed", 0]);
  // Stripe fails it later; its idempotency key is forgotten after a day.
  const pendingRefund = madeFor(p.invoices[2])[0];
  pendingRefund.status = "failed";
  p.invoices[2].charge.amount_refunded = 0;
  balance += pendingRefund.amount;
  keyed.clear();
  refundStatus = "succeeded";
  is("failed later: made again, and settled once it reads succeeded", [await finishPlan(ACCOUNT, p.session), madeFor(p.invoices[2]).map((one) => one.status)], ["done", ["failed", "succeeded"]]);

  part("A refund Stripe fails after answering is made again under a key of its own (Claude 6 on #3367)");
  reset();
  // Two late payments: A refunded, B refused this pass, so the plan stays owed.
  const fa = plan(2, 100, 4);
  const [lateA, lateB] = [fa.invoices[2], fa.invoices[3]];
  refusedFor.set(lateB.charge.payment_intent, "charge_expired_for_refund");
  await rememberPlan(ACCOUNT, fa.session);
  is("A refunded, B refused: the plan stays owed", [await finishPlan(ACCOUNT, fa.session), madeFor(lateA).map((one) => one.status), madeFor(lateB).length], ["owed", ["succeeded"], 0]);
  // Stripe fails A's refund later and still keeps A's key, replaying its first answer ("succeeded") under it.
  const failedA = madeFor(lateA)[0];
  failedA.status = "failed";
  lateA.charge.amount_refunded = 0;
  balance += failedA.amount;
  refusedFor.clear();
  posts.length = 0;
  is(
    "A is made again and B refunded before the plan settles: no buyer told of money that never went back",
    [await finishPlan(ACCOUNT, fa.session), madeFor(lateA).map((one) => one.status), madeFor(lateB).length],
    ["done", ["failed", "succeeded"], 1],
  );
  is("A's second refund goes under a key of its own", posts.filter((one) => one.body.get("metadata[plan_late_refund]") === lateA.id).map((one) => one.key), [`plan-late-refund:${lateA.id}:1`]);
  // A first answer of pending that fails later, the key still kept: made again, never owed for as long as Stripe keeps it.
  reset();
  const q = plan(2, 70, 3);
  refundStatus = "pending";
  await rememberPlan(ACCOUNT, q.session);
  is("control: pending, the plan is owed", await finishPlan(ACCOUNT, q.session), "owed");
  const failedQ = madeFor(q.invoices[2])[0];
  failedQ.status = "failed";
  q.invoices[2].charge.amount_refunded = 0;
  balance += failedQ.amount;
  refundStatus = "succeeded";
  is("pending, then failed, the key still kept: made again and settled", [await finishPlan(ACCOUNT, q.session), madeFor(q.invoices[2]).map((one) => one.status)], ["done", ["failed", "succeeded"]]);

  part("A previous partial late refund never drops the still-owed remainder from the retry line");
  reset();
  redis.clear();
  const remainder = plan(2, 70, 3);
  const late = remainder.invoices[2];
  const priorPart: Refund = { id: "re_vpriorpart", object: "refund", payment_intent: late.charge.payment_intent, amount: 3500, currency: "usd", status: "succeeded", metadata: { plan_late_refund: late.id } };
  const failedOther: Refund = { id: "re_vfailedother", object: "refund", payment_intent: late.charge.payment_intent, amount: 1500, currency: "usd", status: "failed", metadata: {} };
  refunds[late.charge.payment_intent] = [priorPart, failedOther];
  late.charge.amount_refunded = 3500;
  refundStatus = "pending";
  await rememberPlan(ACCOUNT, remainder.session);
  const partialRun = await settlePlans();
  is("only the remaining amount is requested", posts.map((one) => Number(one.body.get("amount"))), [1500]);
  is("the plan is not reported done and remains reachable while its remainder is pending", [partialRun.done, await inALine(remainder.session)], [0, true]);
  const finalPart = madeFor(late).find((one) => one !== priorPart && one !== failedOther);
  if (finalPart) finalPart.status = "succeeded";
  posts.length = 0;
  is("only a confirmed whole return settles the plan, with no second refund", [await finishPlan(ACCOUNT, remainder.session), posts.length], ["done", 0]);

  part("An external partial refund is not counted as final while the provider still reports it pending");
  reset();
  redis.clear();
  const external = plan(2, 100, 4);
  const [partialExternal, unaffected] = external.invoices.slice(2);
  const partialIntent = partialExternal.charge.payment_intent;
  const externalPending: Refund = { id: "re_externalPartial", object: "refund", payment_intent: partialIntent, amount: 2_000, currency: "usd", status: "pending", metadata: {} };
  refunds[partialIntent] = [externalPending];
  partialExternal.charge.amount_refunded = externalPending.amount;
  await rememberPlan(ACCOUNT, external.session);
  const externalRun = await settlePlans();
  is("the plan remains owed, with no second refund against this charge", [externalRun.owed, externalRun.done, await inALine(external.session), madeFor(partialExternal).length], [1, 0, true, 1]);
  is("the other late charge is refunded in the same pass", madeFor(unaffected).map((one) => one.amount), [5_000]);
  externalPending.status = "failed";
  partialExternal.charge.amount_refunded -= externalPending.amount;
  posts.length = 0;
  is("after the external refund fails, the run refunds the whole late charge once", [await finishPlan(ACCOUNT, external.session), posts.map((one) => one.body.get("amount")), madeFor(partialExternal).map((one) => one.status)], ["done", ["5000"], ["failed", "succeeded"]]);

  part("When an external partial refund succeeds, only the remaining amount is refunded");
  reset();
  const partialSuccess = plan(2, 70, 3);
  const one = partialSuccess.invoices[2];
  const intent = one.charge.payment_intent;
  refunds[intent] = [{ id: "re_externalSuccess", object: "refund", payment_intent: intent, amount: 2_000, currency: "usd", status: "succeeded", metadata: {} }];
  one.charge.amount_refunded = 2_000;
  is("the confirmed partial refund counts toward the total", [await finishPlan(ACCOUNT, partialSuccess.session), posts.map((item) => item.body.get("amount")), one.charge.amount_refunded], ["done", ["3000"], 5_000]);

  part("A late refund Stripe fails after the plan settled is read again and made again (#3367, LOW 1 of 6938631896)");
  {
    reset();
    redis.clear();
    // Refunded and settled; Stripe then fails the refund (a closed card), after the buyer was told it went back. The
    // plan is read again a week later, for LATE_REFUND_WATCH_DAYS, and the refund is made again under a key of its own.
    const w = plan(2, 70, 3);
    await rememberPlan(ACCOUNT, w.session);
    const settled = await settlePlans();
    is("refunded and settled", [madeFor(w.invoices[2]).map((one) => one.status), settled.done], [["succeeded"], 1]);
    is("still in the retry line, watched for a refund failed later", await inALine(w.session), true);
    const failedLater = madeFor(w.invoices[2])[0];
    failedLater.status = "failed";
    w.invoices[2].charge.amount_refunded = 0;
    balance += failedLater.amount;
    posts.length = 0;
    Date.now = () => (clock + 6 * DAY) * 1000;
    await settlePlans();
    is("not read again before its week", posts.length, 0);
    Date.now = () => (clock + 8 * DAY) * 1000;
    const again = await settlePlans();
    is("read again as watched, never counted done a second time", [again.watched, again.done], [1, 0]);
    is("read again a week later: the failed refund is made again", madeFor(w.invoices[2]).map((one) => one.status), ["failed", "succeeded"]);
    is("under a key of its own", posts.map((one) => one.key), [`plan-late-refund:${w.invoices[2].id}:1`]);
    is("still watched", await inALine(w.session), true);
    // Past the watch: let go.
    Date.now = () => (clock + 40 * DAY) * 1000;
    const letGo = await settlePlans();
    is("let go once the watch has run out", await inALine(w.session), false);
    // Counted done once, when it first settled: never counted again, nor as dropped (Claude 6 i51q's NIT on #5385).
    is("the end of the watch counts it neither done again nor dropped", [letGo.done, letGo.dropped], [0, 0]);
    // A plan whose late payments were all given back with nothing refunded here is not watched longer than one with them.
    Date.now = () => clock * 1000;
    reset();
    const none = plan(3, 100, 3);
    await rememberPlan(ACCOUNT, none.session);
    await settlePlans();
    is("control: a plan with no late payment is let go at once", await inALine(none.session), false);
    // Owed first and its creator told, then refunded: owed anew while it is watched, its creator is told again.
    reset();
    redis.clear();
    const o = plan(2, 70, 3);
    await redis.pipeline([["ZADD", "nl:plans:retry", clock - 60, `${ACCOUNT}|${o.session}|${clock}||||${clock - 5 * DAY}|told`]]);
    await settlePlans();
    const [members] = (await redis.pipeline([["ZRANGE", "nl:plans:retry", 0, -1]])) as string[][];
    is("refunded: nothing owed, nobody told of anything still owed, and the watch begun now", members.map((member) => member.split("|").slice(6)), [["", "", String(clock)]]);
  }

  part("A watched plan whose account refuses us is never made stuck: read again while watched, let go after (OWNER-20261124-0218, MEDIO 1)");
  {
    reset();
    redis.clear();
    Date.now = () => clock * 1000;
    const w = plan(2, 70, 3);
    await rememberPlan(ACCOUNT, w.session);
    is("(setup) refunded, settled and watched", [(await settlePlans()).done, await inALine(w.session)], [1, true]);
    // The creator disconnects us after the plan ended: every read of the watched plan is refused from now on.
    accountRefused = true;
    let stuck = 0;
    let told = 0;
    try {
      for (const day of [8, 15, 22, 29]) {
        Date.now = () => (clock + day * DAY) * 1000;
        const run = await settlePlans();
        stuck += run.stuck;
        told += run.told;
      }
      is("RED: inside its watch it is never counted stuck, and its creator is never told the plan is stuck", [stuck, told], [0, 0]);
      is("still in the line while watched", await inALine(w.session), true);
      Date.now = () => (clock + 45 * DAY) * 1000;
      const after = await settlePlans();
      is("RED: past its watch, a refused read lets it go", await inALine(w.session), false);
      is("never stuck, never told, never counted again", [after.stuck, after.told, after.done, after.dropped], [0, 0, 0, 0]);
    } finally {
      accountRefused = false;
      Date.now = () => clock * 1000;
    }
  }

  part("A refund that failed is not given up because the last look did not answer");
  {
    reset();
    redis.clear();
    const l = plan(2, 70, 3);
    await rememberPlan(ACCOUNT, l.session);
    const looks: number[] = [];
    const run = async (day: number, refused = false, down = false) => {
      Date.now = () => (clock + day * DAY) * 1000;
      const before = stripeCalls;
      accountRefused = refused;
      const plain = globalThis.fetch;
      if (down) globalThis.fetch = (async () => { stripeCalls += 1; return new Response("{}", { status: 503 }); }) as typeof fetch;
      try {
        await settlePlans();
      } finally {
        accountRefused = false;
        globalThis.fetch = plain;
      }
      if (stripeCalls > before) looks.push(day);
    };
    for (let day = 0; day <= 28; day += 1) await run(day, false, day === 14);
    is("looked at every week, and the day after Stripe is down", looks, [0, 7, 14, 15, 22]);
    for (let day = 29; day <= 33; day += 1) await run(day, day >= 29);
    const first = madeFor(l.invoices[2])[0];
    first.status = "failed";
    l.invoices[2].charge.amount_refunded = 0;
    balance += first.amount;
    looks.length = 0;
    await run(36, true);
    is("past its watch, no answer: tried again", [looks, await inALine(l.session)], [[36], true]);
    await run(37);
    is("the refund that failed is made again", madeFor(l.invoices[2]).map((one) => one.status), ["failed", "succeeded"]);
    looks.length = 0;
    for (let day = 38; day <= 100; day += 1) await run(day);
    is("and watched as long as the first one was, then let go", [looks, await inALine(l.session)], [[44, 51, 58, 65, 72], false]);
    // Two payments: one made again late in the watch, the other then waiting for the creator's balance.
    reset();
    redis.clear();
    const p = plan(2, 100, 4);
    const [again, waiting] = [p.invoices[2], p.invoices[3]];
    await rememberPlan(ACCOUNT, p.session);
    for (let day = 0; day <= 28; day += 1) await run(day);
    for (const row of [again, waiting]) {
      madeFor(row)[0].status = "failed";
      row.charge.amount_refunded = 0;
    }
    balance = 5_000;
    await run(35);
    is("one made again, the other owed", [madeFor(again).length, madeFor(waiting).length, await inALine(p.session)], [2, 1, true]);
    // The creator refunds the other one by hand: nothing is made by the next look.
    refunds[waiting.charge.payment_intent].push({ ...madeFor(waiting)[0], id: "re_byhand000002", status: "succeeded", metadata: {} });
    waiting.charge.amount_refunded = waiting.charge.amount;
    await run(36);
    is("settled the next day, the one made again still watched", await inALine(p.session), true);
    // With every look answered: five after the first, in its 30 days.
    reset();
    redis.clear();
    const f = plan(2, 70, 3);
    await rememberPlan(ACCOUNT, f.session);
    looks.length = 0;
    for (let day = 0; day <= 60; day += 1) await run(day);
    is("read again five times at the most, then let go", [looks, await inALine(f.session)], [[0, 7, 14, 21, 28, 35], false]);
    // Never an answer again: seven days more, then let go.
    reset();
    redis.clear();
    const n = plan(2, 70, 3);
    await rememberPlan(ACCOUNT, n.session);
    looks.length = 0;
    for (let day = 0; day <= 60; day += 1) await run(day, day > 0);
    is("no answer again: once a week, then once a day for a few days, then let go", [looks, await inALine(n.session)], [[0, 7, 14, 21, 28, 35, 36, 37], false]);
    Date.now = () => clock * 1000;
  }

  part("A watched plan whose list of late invoices does not read is not owed: nothing of it is known to be");
  {
    reset();
    redis.clear();
    Date.now = () => clock * 1000;
    const w = plan(2, 70, 3);
    await rememberPlan(ACCOUNT, w.session);
    is("(setup) refunded, settled and watched", [(await settlePlans()).done, await inALine(w.session)], [1, true]);
    invoiceList = { object: "list", data: [], has_more: true };
    invoiceQueries.length = 0;
    const seen = { owed: 0, owedTold: 0, watched: 0 };
    for (let day = 1; day <= 29; day += 1) {
      Date.now = () => (clock + day * DAY) * 1000;
      const run = await settlePlans();
      seen.owed += run.owed;
      seen.owedTold += run.owedTold;
      seen.watched += run.watched;
    }
    is("read again once a week, never counted owed", [invoiceQueries.length, seen], [4, { owed: 0, owedTold: 0, watched: 4 }]);
    Date.now = () => (clock + 40 * DAY) * 1000;
    await settlePlans();
    is("let go once its watch is over", await inALine(w.session), false);
    // Watched, and owed since: the refund failed and could not be made again. A list that does not read keeps it owed.
    redis.clear();
    const since = clock + 38 * DAY;
    await redis.pipeline([["ZADD", "nl:plans:retry", clock, `${ACCOUNT}|${w.session}|${clock}||||${since}||${clock + 30 * DAY}`]]);
    is("one known owed since stays owed", (await settlePlans()).owed, 1);
    // Its list reads, its refund failed and the balance no longer covers it: owed for the first time while watched.
    redis.clear();
    invoiceList = null;
    madeFor(w.invoices[2])[0].status = "failed";
    w.invoices[2].charge.amount_refunded = 0;
    balance = 0;
    await redis.pipeline([["ZADD", "nl:plans:retry", clock, `${ACCOUNT}|${w.session}|${clock}||||||${clock + 30 * DAY}`]]);
    is("a watched plan whose failed refund cannot be made again is owed", (await settlePlans()).owed, 1);
    Date.now = () => clock * 1000;
  }

  part("Was RED (read before review): a debt known while the plan is watched is never let go because a look did not answer");
  {
    reset();
    redis.clear();
    const d = plan(2, 70, 3);
    // Refunded once and that refund failed: watched since day 0, owed since day 28, the balance short.
    refunds[d.invoices[2].charge.payment_intent] = [{ id: "re_debtknown0001", object: "refund", payment_intent: d.invoices[2].charge.payment_intent, amount: d.invoices[2].charge.amount, currency: "usd", status: "failed", metadata: { plan_late_refund: d.invoices[2].id } }];
    balance = 0;
    const at = (day: number) => clock + day * DAY;
    for (const [what, refused] of [["Stripe down", false], ["its account refusing us", true]] as const) {
      redis.clear();
      await redis.pipeline([["ZADD", "nl:plans:retry", at(38), `${ACCOUNT}|${d.session}|${at(38)}||||${at(28)}|told|${clock}`]]);
      Date.now = () => at(38) * 1000;
      accountRefused = refused;
      const plain = globalThis.fetch;
      if (!refused) globalThis.fetch = (async () => new Response("{}", { status: 503 })) as typeof fetch;
      const run = await settlePlans();
      globalThis.fetch = plain;
      accountRefused = false;
      const [members] = (await redis.pipeline([["ZRANGE", "nl:plans:retry", 0, -1]])) as string[][];
      is(`${what}, past its watch: kept, with the debt and since when`, [members.map((member) => member.split("|").slice(6)), run.failed], [[[String(at(28)), "told", String(clock)]], 1]);
    }
    balance = 1_000_000;
    Date.now = () => at(39) * 1000;
    await settlePlans();
    is("and refunded once the balance covers it", madeFor(d.invoices[2]).map((one) => one.status), ["failed", "succeeded"]);
    Date.now = () => clock * 1000;
  }

  part("Was RED (read before review): a refund made again whose answer was lost is watched from when Stripe made it");
  for (const listed of [true, false]) {
    reset();
    redis.clear();
    const l = plan(2, 70, 3);
    const row = l.invoices[2];
    const made = { object: "refund" as const, payment_intent: row.charge.payment_intent, amount: row.charge.amount, currency: "usd", metadata: { plan_late_refund: row.id } };
    refunds[row.charge.payment_intent] = [
      { ...made, id: "re_lostanswer001", status: "failed", created: clock } as Refund,
      { ...made, id: "re_lostanswer002", status: "succeeded", created: clock + 28 * DAY } as Refund,
    ];
    row.charge.amount_refunded = row.charge.amount;
    if (listed) (row.charge as unknown as { refunds: unknown }).refunds = { object: "list", data: [...refunds[row.charge.payment_intent]].reverse(), has_more: false };
    await redis.pipeline([["ZADD", "nl:plans:retry", clock + 35 * DAY, `${ACCOUNT}|${l.session}|${clock + 35 * DAY}||||||${clock}`]]);
    Date.now = () => (clock + 35 * DAY) * 1000;
    await settlePlans();
    const [members] = (await redis.pipeline([["ZRANGE", "nl:plans:retry", 0, -1]])) as string[][];
    is(listed ? "its refunds on the charge" : "its refunds asked for", members.map((member) => member.split("|").slice(6)), [["", "", String(clock + 28 * DAY)]]);
    Date.now = () => clock * 1000;
  }

  part("Refunds already made that their charge does not show yet: watched from when Stripe made the newest");
  for (const [what, parts] of [["one, of the whole", [5_000]], ["two, in parts", [2_000, 3_000]]] as [string, number[]][]) {
    reset();
    redis.clear();
    const l = plan(2, 70, 3);
    const row = l.invoices[2];
    refunds[row.charge.payment_intent] = parts.map((amount, i) => ({ id: `re_behind0000${i}`, object: "refund", payment_intent: row.charge.payment_intent, amount, currency: "usd", status: "succeeded", metadata: { plan_late_refund: row.id }, created: clock + (27 + i) * DAY }) as Refund);
    await redis.pipeline([["ZADD", "nl:plans:retry", clock + 35 * DAY, `${ACCOUNT}|${l.session}|${clock + 35 * DAY}||||||${clock}`]]);
    Date.now = () => (clock + 35 * DAY) * 1000;
    await settlePlans();
    const [members] = (await redis.pipeline([["ZRANGE", "nl:plans:retry", 0, -1]])) as string[][];
    is(`${what}: no other refund is made, and the watch goes on from the newest`, [posts.length, members.map((member) => member.split("|").slice(6))], [0, [["", "", String(clock + (26 + parts.length) * DAY)]]]);
    Date.now = () => clock * 1000;
  }

  part("A watched plan read as gone is not counted dropped: it was counted done (OWNER-20261124-0218, LEVE 2)");
  {
    reset();
    redis.clear();
    Date.now = () => clock * 1000;
    const g = plan(2, 70, 3);
    await rememberPlan(ACCOUNT, g.session);
    is("(setup) settled and watched", [(await settlePlans()).done, await inALine(g.session)], [1, true]);
    delete sessions[g.session];
    Date.now = () => (clock + 8 * DAY) * 1000;
    const gone = await settlePlans();
    is("RED: let go, counted neither dropped nor done again", [await inALine(g.session), gone.dropped, gone.done], [false, 0, 0]);
    Date.now = () => clock * 1000;
  }

  part("The email for a plan whose list could not be read says only what is known (OWNER-20261124-0218, NIT 3)");
  {
    const words = owedPlanWords("Harbor", "Course", "cs_test_synthetic", [], 7);
    // A list that never read may hold no late payment at all.
    is("it never says the buyer was charged after their last payment", [/was charged after/.test(words.text), /waiting/.test(words.subject + words.text)], [false, false]);
    // The plan may have been owed for another reason first, and earlier tries may have refunded part of its payments.
    is("RED: it never says the list went unread for all those days", /For 7 days we could not read/.test(words.text), false);
    is("RED: it never says none was refunded", /not refunded any of them/.test(words.text), false);
    is("it says payments already refunded stay refunded", /already refunded/.test(words.text), true);
    is("and asks to refund only what is not refunded yet", /not refunded yet/.test(words.text), true);
    const never = "We do not try again a refund that failed twice, nor refund the rest of a payment that the buyer's bank took back in part.";
    is("each email that says what we do by ourselves says what we never do", [words, ...[true, false].map((owed) => stuckPlanWords("Harbor", "Course", "acct_x", "cs_test_synthetic", 3, owed)), owedPlanWords("Harbor", "Course", "cs_test_synthetic", ["in_one"], 0)].map((one) => one.text.includes(never)), [true, true, true, true]);
    is("it says for how many days, or nothing of days when this is the first", [words.text.includes("for 7 days"), /days/.test(owedPlanWords("Harbor", "Course", "cs_test_synthetic", [], 0).text)], [true, false]);
    const [one, two] = [["in_one"], ["in_one", "in_two"]].map((named) => owedPlanWords("Harbor", "Course", "cs_test_synthetic", named, 0).text);
    is("a payment the bank took back in part: named as a reason, what is left is the creator's to refund, and never said to be tried again", [one, two].map((text) => [
      text.includes("the buyer's bank took back only part of the payment"),
      text.includes("refund all that is left of"),
      text.includes("nor refund the rest of a payment that the buyer's bank took back in part"),
    ]), [[true, true, true], [true, true, true]]);
    is("one payment is 'it', two are 'them'", [one.includes("We could not refund it yet: your Stripe balance does not cover it"), one.includes("The payment to refund (Stripe invoice):"), two.includes("We could not refund them yet: your Stripe balance does not cover them"), two.includes("The payments to refund (Stripe invoices):")], [true, true, true, true]);
  }

  part("A plan owed today is read again by the next daily run, even one that starts a little early (#3367, LOW 3 of 6938631896)");
  {
    reset();
    redis.clear();
    Date.now = () => clock * 1000;
    // The balance does not cover the refund: owed, read again "the next day". A daily cron starts some minutes either
    // side of 24 hours after this run; due at exactly 24 hours, a run two minutes early skips it to the day after.
    const o = plan(2, 70, 3);
    balance = 1_000;
    await rememberPlan(ACCOUNT, o.session);
    const owedRun = await settlePlans();
    is("owed, nothing refunded", [owedRun.owed, madeFor(o.invoices[2]).length], [1, 0]);
    balance = 1_000_000;
    Date.now = () => (clock + DAY - 120) * 1000;
    await settlePlans();
    is("the next daily run, two minutes early, reads it again and refunds", madeFor(o.invoices[2]).length, 1);
    Date.now = () => clock * 1000;
  }

  part("A watched plan is looked at by the seventh daily run after, even one that starts a little early");
  for (const answers of [true, false]) {
    reset();
    redis.clear();
    Date.now = () => clock * 1000;
    const w = plan(2, 70, 3);
    await rememberPlan(ACCOUNT, w.session);
    is("(setup) refunded and watched", [(await settlePlans()).done, await inALine(w.session)], [1, true]);
    // After a look that did not answer because the account refused us, the next one is a week on too.
    if (!answers) {
      accountRefused = true;
      Date.now = () => (clock + 7 * DAY) * 1000;
      await settlePlans();
    }
    const from = answers ? clock : clock + 7 * DAY;
    Date.now = () => (from + 6 * DAY) * 1000;
    is("not the day before", (await settlePlans()).watched, 0);
    Date.now = () => (from + 7 * DAY - 120) * 1000;
    is(`${answers ? "after a good look" : "after a refused one"}, two minutes early: looked at`, (await settlePlans()).watched, 1);
    accountRefused = false;
    Date.now = () => clock * 1000;
  }

  part("Payments take turns: one that could be refunded is not kept waiting by three others, whatever keeps them owed");
  for (const others of ["refused for good", "refunded in full, the refunds still pending"]) for (const every of [1, 2]) {
    reset();
    redis.clear();
    Date.now = () => clock * 1000;
    // Four after the end, and the balance does not cover the fourth till day 10.
    const four = plan(2, 170, 6);
    const late = four.invoices.slice(2);
    for (const row of late.slice(0, 3)) owedAs(row, others === "refused for good" ? "refused" : "given back, pending");
    balance = 0;
    await rememberPlan(ACCOUNT, four.session);
    let refundedOn = -1;
    for (let day = 0; day <= 30 && refundedOn < 0; day += every) {
      Date.now = () => (clock + day * DAY) * 1000;
      if (day === 10) balance = 1_000_000;
      await finishPlan(ACCOUNT, four.session, { asked: () => day >= 4 } as unknown as Parameters<typeof finishPlan>[2]).catch(() => null);
      if (madeFor(late[3]).length) refundedOn = day;
    }
    is(`${others}, a try every ${every} day(s): the fourth refunded by the third try once the balance covers it`, refundedOn >= 10 && refundedOn <= 10 + 2 * every, true);
    Date.now = () => clock * 1000;
  }

  part("Any mix of payments that stay owed: each is looked at in its turn, inside the calls of one try");
  {
    // None, one or three of each kind; the last of each kind is one the creator was not told of yet.
    const counts = [0, 1, 3];
    const kinds = ["refused", "part pending", "disputed, part pending", "given back, pending"] as const;
    const waited: unknown[] = [];
    let mixes = 0;
    let mostCalls = 0;
    for (let n = 1; n < counts.length ** kinds.length; n += 1) {
      const mix = kinds.map((_, k) => counts[Math.floor(n / counts.length ** k) % counts.length]);
      const total = mix.reduce((sum, count) => sum + count, 0);
      reset();
      Date.now = () => clock * 1000;
      const mixed = plan(2, 460, 2 + total);
      const late = mixed.invoices.slice(2);
      const untold = new Set<string>();
      kinds.flatMap((kind, k) => Array.from({ length: mix[k] }, (_, at) => ({ kind, last: at === mix[k] - 1 }))).forEach(({ kind, last }, at) => {
        owedAs(late[at], kind);
        if (last) untold.add(late[at].id);
      });
      // The first two have a place each day; the others share the third: twice as many days as they are, less one, hold a turn of each.
      const days = Math.max(1, 2 * (total - LATE_REFUNDS_PER_TRY + 1) - 1);
      const lastLook = new Map<string, number>(late.map((row) => [row.charge.payment_intent, -1]));
      let longest = 0;
      for (let day = 0; day < 2 * days; day += 1) {
        Date.now = () => (clock + day * DAY) * 1000;
        looked.length = 0;
        stripeCalls = 0;
        await refundLatePayments(ACCOUNT, mixed.sub, mixed.end, (invoice) => !untold.has(invoice));
        mostCalls = Math.max(mostCalls, stripeCalls);
        for (const intent of looked) {
          longest = Math.max(longest, day - (lastLook.get(intent) ?? -1));
          lastLook.set(intent, day);
        }
      }
      for (const day of lastLook.values()) longest = Math.max(longest, 2 * days - day);
      if (longest > days) waited.push({ mix, longest, days });
      mixes += 1;
    }
    is("none waits longer than its turn, in any mix", [mixes, waited], [80, []]);
    is("and the most calls of one try are LATE_REFUND_CALLS", mostCalls, LATE_REFUND_CALLS);
    Date.now = () => clock * 1000;
  }

  part("A try stays within the registry's Stripe calls");
  reset();
  const declared = (registry as Record<string, unknown>).PLAN_SETTLE_RUN as Record<string, number>;
  const m = plan(2, 240, 8);
  stripeCalls = 0;
  await finishPlan(ACCOUNT, m.session).catch(() => "threw");
  is("calls within stripeCallsPerPlanTried", stripeCalls <= declared.stripeCallsPerPlanTried, true);
  is("the registry names the late refunds a try makes", typeof declared.lateRefundsPerTry, "number");
  is("and they are the code's: the plan's three calls and LATE_REFUND_CALLS", [declared.lateRefundsPerTry, declared.stripeCallsPerPlanTried], [LATE_REFUNDS_PER_TRY, 3 + LATE_REFUND_CALLS]);
  // Six late payments, LATE_REFUNDS_PER_TRY a try: every one refunded, once, after enough passes.
  for (let pass = 0; pass < 6; pass += 1) await finishPlan(ACCOUNT, m.session).catch(() => "threw");
  is("every late payment refunded once in the end", m.invoices.map((row) => madeFor(row).length), [0, 0, 1, 1, 1, 1, 1, 1]);

  console.error = realError;
  Date.now = realNow;
  done();
}
void main();
