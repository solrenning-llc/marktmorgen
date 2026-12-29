/** A lost dispute returns its own amount, never proof that a whole late payment was returned. Synthetic only. */
import assert from "node:assert/strict";
import test from "node:test";
import { refundLatePayments, LATE_REFUND_CALLS } from "@/lib/plan-late-refunds";

process.env.STRIPE_SECRET_KEY = "sk_test_x5_late_partial_dispute";
const invoice = "in_x5lostpartial01";
const charge = "ch_x5lostpartial01";
const intent = "pi_x5lostpartial01";
const subscription = "sub_x5lostpartial01";
let dispute: Record<string, unknown>;
let another = false;
/** Late payments still to give back that fill the try, and one refunded in full whose refunds are not on its charge. */
let crowd = false;
let most = 4;
let refunded = 0;
let refundRows: Record<string, unknown>[] = [];
let calls = 0;
const posts: string[] = [];
const fullDispute = (): Record<string, unknown> => ({ id: "du_x5lostpartial01", object: "dispute", charge, status: "lost", amount: 5_000, currency: "usd" });
const paid = (other = false) => ({
  object: "invoice", id: other ? "in_x5unaffected01" : invoice, subscription, status: "paid", created: 200,
  currency: "usd", amount_paid: 5_000, paid_out_of_band: false,
  charge: { object: "charge", id: other ? "ch_x5unaffected01" : charge, invoice: other ? "in_x5unaffected01" : invoice,
    payment_intent: other ? "pi_x5unaffected01" : intent, amount: 5_000, amount_refunded: other ? 0 : refunded, currency: "usd",
    disputed: !other, dispute: other ? null : dispute, balance_transaction: { amount: 5_000, currency: "usd", source: other ? "ch_x5unaffected01" : charge } },
});
const full = [1, 2, 3, 4].map((n) => {
  const row = paid(true);
  return { ...row, id: `in_x5crowd000${n}`, charge: { ...row.charge, id: `ch_x5crowd000${n}`, balance_transaction: { ...row.charge.balance_transaction, source: `ch_x5crowd000${n}` }, invoice: `in_x5crowd000${n}`, payment_intent: "pi_x5unaffected01", amount_refunded: n === 4 ? 5_000 : 0 } };
});
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  assert.equal(url.hostname, "api.stripe.com");
  calls += 1;
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/invoices") return Response.json({ object: "list", data: crowd ? [paid(), ...full.slice(0, most)] : another ? [paid(), paid(true)] : [paid()], has_more: false });
  if (path === "/balance") return Response.json({ object: "balance", available: [{ amount: 100_000, currency: "usd" }] });
  if (path === "/refunds" && init?.method !== "POST") return Response.json({ object: "list", data: url.searchParams.get("payment_intent") === intent ? refundRows : [], has_more: false });
  if (path === "/refunds") {
    const body = new URLSearchParams(String(init?.body));
    const payment = body.get("payment_intent") ?? "";
    posts.push(payment);
    assert.equal(payment, "pi_x5unaffected01", "a disputed charge is never refunded by guessing its remainder");
    return Response.json({ object: "refund", id: "re_x5unaffected01", payment_intent: payment, amount: 5_000, currency: "usd", status: "succeeded", metadata: {} });
  }
  throw new Error("unexpected synthetic route");
}) as typeof fetch;
function seed(): void { dispute = fullDispute(); another = false; crowd = false; most = 4; refunded = 0; refundRows = []; calls = 0; posts.length = 0; }
async function run(told?: (invoice: string) => boolean) {
  const out = await refundLatePayments("acct_x5synthetic", subscription, 100, told);
  assert.ok(calls <= LATE_REFUND_CALLS);
  return out;
}
test("a lost partial dispute stays owed and names the invoice the creator must reconcile", async () => {
  seed(); dispute.amount = 1_000;
  const out = await run();
  assert.deepEqual([out.state, out.disputed, out.given, out.short, posts], ["owed", 0, [], [invoice], []]);
});
test("the disputed remainder never blocks refunding a different late payment", async () => {
  seed(); dispute.amount = 1_000; another = true;
  const out = await run();
  assert.deepEqual([out.state, out.disputed, out.short, out.refunded, out.given.map(row => row.invoice), posts],
    ["owed", 0, [invoice], 1, ["in_x5unaffected01"], ["pi_x5unaffected01"]]);
});
test("those a try does not get to are named as not read, never as short", async () => {
  seed(); dispute.amount = 1_000; refunded = 4_000; crowd = true;
  const out = await run();
  assert.deepEqual([out.state, out.short, out.refunded, out.unread], ["owed", [], 3, [invoice, "in_x5crowd0004"]]);
});
test("a lost dispute the creator was not told of goes before those they were told of, and after the others", async () => {
  seed(); dispute.amount = 1_000; refunded = 4_000; refundRows = [refundRow("re_x5partshort001", 3_000, "succeeded")]; crowd = true; most = 3;
  const out = await run((one) => one !== invoice);
  assert.deepEqual([out.short, out.refunded, out.unread?.length, out.unread?.includes(invoice)], [[invoice], 2, 1, false]);
});
test("a lost dispute the creator was told of has no place of its own each day, but takes its turn", async () => {
  const realNow = Date.now; const reached: boolean[] = [];
  try {
    for (let day = 0; day < 3; day += 1) {
      Date.now = () => realNow() + day * 86_400_000;
      seed(); dispute.amount = 1_000; refunded = 4_000; refundRows = [refundRow("re_x5partshort001", 3_000, "succeeded")]; crowd = true; most = 3;
      reached.push((await run(() => true)).short.includes(invoice));
    }
  } finally { Date.now = realNow; }
  assert.deepEqual([...new Set(reached)].sort(), [false, true]);
});
// Claude 3's MEDIUM on #4893: a buyer refunded in part who then disputes the rest. The dispute covers only what was
// left on the charge, so a lost dispute plus the refunds Stripe confirmed (never `amount_refunded`, which counts
// pending ones) settles the whole late payment; a pending part keeps it owed, off `short`; too little stays short.
const refundRow = (id: string, amount: number, status: string): Record<string, unknown> => ({ object: "refund", id, payment_intent: intent, amount, currency: "usd", status, metadata: {} });
test("a lost dispute of what was left after a confirmed partial refund settles without a refund", async () => {
  seed(); dispute.amount = 1_000; refunded = 4_000; refundRows = [refundRow("re_x5partsucceed1", 4_000, "succeeded")];
  const out = await run();
  assert.deepEqual([out.state, out.disputed, out.short, posts], ["done", 1, [], []]);
});
test("the same with the partial refund still pending stays owed, never named short", async () => {
  seed(); dispute.amount = 1_000; refunded = 4_000; refundRows = [refundRow("re_x5partpending1", 4_000, "pending")];
  const out = await run();
  assert.deepEqual([out.state, out.disputed, out.short, posts], ["owed", 0, [], []]);
});
test("a lost dispute and a confirmed partial refund that still fall short stay owed and short", async () => {
  seed(); dispute.amount = 1_000; refunded = 3_000; refundRows = [refundRow("re_x5partshort001", 3_000, "succeeded")];
  const out = await run();
  assert.deepEqual([out.state, out.disputed, out.short, posts], ["owed", 0, [invoice], []]);
});
test("a refund list that does not read never settles a lost partial dispute", async () => {
  seed(); dispute.amount = 1_000; refunded = 4_000; refundRows = [{ object: "refund", id: "re_x5partodd00001", payment_intent: intent, amount: "4000", currency: "usd", status: "succeeded" }];
  await assert.rejects(run);
  assert.deepEqual(posts, []);
});
for (const amount of [5_000, 5_100]) test(`a readable lost dispute covering ${amount} settles without a refund`, async () => {
  seed(); dispute.amount = amount;
  const out = await run();
  assert.deepEqual([out.state, out.disputed, out.short, posts], ["done", 1, [], []]);
});
const unreadable: [string, (row: Record<string, unknown>) => void][] = [
  ["missing amount", row => { delete row.amount; }],
  ["text amount", row => { row.amount = "5000"; }],
  ["zero amount", row => { row.amount = 0; }],
  ["negative amount", row => { row.amount = -5_000; }],
  ["fractional amount", row => { row.amount = 4_999.5; }],
  ["unsafe amount", row => { row.amount = Number.MAX_SAFE_INTEGER + 1; }],
  ["other currency", row => { row.currency = "eur"; }],
  ["missing currency", row => { delete row.currency; }],
  ["other charge", row => { row.charge = "ch_x5anothercharge"; }],
  ["missing charge", row => { delete row.charge; }],
];
for (const [label, change] of unreadable) test(`a lost dispute with ${label} never proves money returned`, async () => {
  seed(); change(dispute);
  await assert.rejects(run);
  assert.deepEqual(posts, []);
});
