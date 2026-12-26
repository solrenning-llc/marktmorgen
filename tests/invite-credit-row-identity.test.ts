/**
 * An invite credit is worked out from what Stripe says of one customer: its paid invoices, their refunds and the
 * adjustments of its balance. Each row is read only as the one asked for:
 *
 *   - an invoice of another customer earns nothing, and never marks the invited creator as one who paid before (#4716);
 *   - an adjustment that carries a credit's mark but is a debit, another amount, another currency or another
 *     customer's does not close the credit, and nothing is sent beside it (#4717);
 *   - a refund listed twice comes off once, and one of another payment, in another currency, or listed twice with two
 *     answers says nothing sure: nothing is earned (#4718).
 *
 * In each unsure case the store or the credit fails this run, the run is not complete, and a next run that reads well
 * pays. Every service and identifier here is a local synthetic stand-in.
 */
import { claimHandle, setSubscription, storeForEmail } from "@/lib/store";
import { ALL_KEY, OWED_KEY, byKey, creditKey } from "@/lib/creator-invites";
import { creditOnPlan, settleInvites } from "@/lib/creator-invite-credit";
import { INVITE_HOLD_DAYS } from "@/lib/creator-invite-rules";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const DAY = 86_400;
const NOW_MS = Date.UTC(2026, 9, 16, 12);
const NOW = Math.floor(NOW_MS / 1000);
const INVITER = "cus_Inviter0001";
const INVITED = "cus_Invited0001";
const OTHER = "cus_Another0001";
const INVOICE = "in_Identity001";
type Row = Record<string, unknown>;
let invoices: Row[] = [];
let refunds: Row[] = [];
/** What Stripe answers for one payment alone, when a case has more than one. */
let refundsOf: Record<string, Row[]> = {};
let history: Row[] = [];
let posts = 0;
let account: Row | null = {};

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin !== "https://api.stripe.com") throw new Error(`unexpected synthetic request to ${url.origin}`);
  const path = url.pathname.replace(/^\/v1/, "");
  const list = (data: Row[]) => Response.json({ object: "list", data, has_more: false });
  if (path === "/invoices") return list(url.searchParams.get("customer") === INVITED ? invoices : []);
  if (path === "/disputes") return list([]);
  if (path === "/refunds") return list(refundsOf[url.searchParams.get("payment_intent") ?? url.searchParams.get("charge") ?? ""] ?? refunds);
  if (path === `/customers/${INVITER}`) return Response.json(account);
  if (path === `/customers/${INVITER}/balance_transactions`) {
    if (init?.method !== "POST") return list(history);
    posts += 1;
    const form = new URLSearchParams(String(init.body));
    return Response.json(adjustment({ amount: Number(form.get("amount")), currency: form.get("currency") }));
  }
  throw new Error(`unexpected synthetic operation ${init?.method} ${path}`);
}) as typeof fetch;

/** $100.00 paid after the invite and past the days a refund may be asked in; `extra` makes it another one. */
const invoice = (extra: Row = {}): Row => {
  const at = NOW - (INVITE_HOLD_DAYS + 4) * DAY;
  return {
    id: INVOICE, object: "invoice", customer: INVITED, status: "paid", amount_paid: 10_000, post_payment_credit_notes_amount: 0, currency: "usd",
    created: at, status_transitions: { paid_at: at }, parent: { type: "subscription_details" },
    payments: { object: "list", data: [{ payment: { type: "payment_intent", payment_intent: "pi_identity" } }], has_more: false },
    ...extra,
  };
};
const refund = (extra: Row = {}): Row => ({ id: "re_identity", object: "refund", payment_intent: "pi_identity", currency: "usd", amount: 1_000, status: "succeeded", ...extra });
/** The credit as it stands on the inviter's balance: half of $100.00. */
const adjustment = (extra: Row = {}): Row => ({ id: "cbtxn_Identity001", object: "customer_balance_transaction", customer: INVITER, amount: -5_000, currency: "usd", metadata: { nimbus_invite_credit: INVOICE }, ...extra });

let invited = "";
async function world(): Promise<void> {
  redis.clear();
  [invoices, refunds, history, posts] = [[invoice()], [], [], 0];
  refundsOf = {};
  for (const [who, customer] of [["inviter", INVITER], ["invited", INVITED]]) {
    await claimHandle(`${who}@example.com`, who, who, "");
    await setSubscription(`${who}@example.com`, { customerId: customer, subscriptionId: `sub_${who}000001`, active: true, period: paidPeriod() });
  }
  invited = (await storeForEmail("invited@example.com"))!.sid;
  const inviter = (await storeForEmail("inviter@example.com"))!.sid;
  redis.run(["SET", byKey(invited), JSON.stringify({ r: inviter, at: NOW - 60 * DAY, terms: { version: 1, sharePercent: 50, bonusCents: 0 } })]);
  redis.run(["ZADD", ALL_KEY, NOW - 60 * DAY, invited]);
}

/** One daily run, and what it left: complete, the credit's state and cents, whether it is still owed, and what was sent. */
async function run() {
  const quiet = console.error;
  console.error = () => {};
  const counts = await settleInvites(Date.now() + 60_000, NOW_MS).finally(() => { console.error = quiet; });
  const kept = JSON.parse(String(redis.run(["GET", creditKey(INVOICE)]))) as { state: string; cents: number } | null;
  return [counts.complete, kept && `${kept.state} ${kept.cents}`, redis.run(["SISMEMBER", OWED_KEY, INVOICE]), posts];
}
const paidBefore = () => (JSON.parse(String(redis.run(["GET", byKey(invited)]))) as { back?: boolean }).back === true;

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_invite_row_identity";

  part("A paid invoice of the customer asked about (#4716)");
  await world();
  is("(control) its own invoice earns half, sent once", [await run(), paidBefore()], [[true, "done 5000", 0, 1], false]);
  for (const [label, customer] of [["another customer's", OTHER], ["one that names no customer", undefined], ["one of no customer", null]] as const) {
    await world();
    invoices = [invoice({ customer })];
    is(`${label}: nothing earned`, await run(), [false, null, 0, 0]);
    await world();
    invoices = [invoice(), invoice({ id: "in_Before0001", customer, created: NOW - 400 * DAY })];
    is(`${label}, from before the invite: not marked as paid before`, [await run(), paidBefore()], [[false, null, 0, 0], false]);
  }
  invoices = [invoice()];
  is("the next run that reads well pays", await run(), [true, "done 5000", 0, 1]);

  part("An adjustment that is this credit (#4717)");
  /** The credit was earned, and sending it was not confirmed: the next run reads the balance's history first. */
  const owed = async () => {
    await world();
    const inviter = JSON.parse(String(redis.run(["GET", byKey(invited)]))) as { r: string };
    redis.run(["SET", creditKey(INVOICE), JSON.stringify({ id: INVOICE, kind: "share", to: inviter.r, from: invited, cents: 5_000, cur: "usd", at: NOW - 10 * DAY, state: "owed" })]);
    redis.run(["SADD", OWED_KEY, INVOICE]);
  };
  await owed();
  history = [adjustment()];
  is("(control) the credit itself: done, nothing sent again", await run(), [true, "done 5000", 0, 0]);
  for (const [label, extra] of [
    ["a debit", { amount: 5_000 }],
    ["another amount", { amount: -4_900 }],
    ["another currency", { currency: "eur" }],
    ["another customer's", { customer: OTHER }],
    ["not an adjustment", { object: "invoice" }],
    ["another kind of id", { id: "in_Identity002" }],
    ["an id cut short", { id: "cbtxn_" }],
  ] as const) {
    await owed();
    history = [adjustment(extra)];
    is(`${label}, with the credit's mark: still owed, nothing sent`, await run(), [false, "owed 5000", 1, 0]);
    const beside = adjustment({ id: "cbtxn_Identity002", ...extra });
    for (const rows of [[adjustment(), beside], [beside, adjustment()]]) {
      history = rows;
      is(`${label}, beside the credit itself: still owed, nothing sent`, await run(), [false, "owed 5000", 1, 0]);
    }
  }
  for (const [label, extra] of [["another customer's", { customer: OTHER }], ["not an adjustment", { object: "invoice" }]] as const) {
    await owed();
    history = [adjustment({ id: "cbtxn_Identity003", metadata: null, ...extra })];
    is(`${label}, with no mark: not this customer's history, so still owed, nothing sent`, await run(), [false, "owed 5000", 1, 0]);
  }
  await owed();
  history = [adjustment({ id: "cbtxn_Identity003", metadata: null })];
  is("(control) an adjustment of theirs with no mark: the credit is sent", await run(), [true, "done 5000", 0, 1]);
  await owed();
  const kept = JSON.parse(String(redis.run(["GET", creditKey(INVOICE)]))) as Row;
  redis.run(["SET", creditKey(INVOICE), JSON.stringify({ ...kept, id: "in_Identity002" })]);
  is("Was RED (GPT-6.1 Terra on #6053): a record that names another credit: still owed, nothing sent", await run(), [false, "owed 5000", 1, 0]);
  redis.run(["SREM", OWED_KEY, INVOICE]);
  is("and neither credit is put on the list of those owed", [await run(), redis.run(["SMEMBERS", OWED_KEY])], [[false, "owed 5000", 0, 0], []]);
  await owed();
  history = [];
  is("a whole history without it: sent once, and done", await run(), [true, "done 5000", 0, 1]);

  part("A refund of the payment asked about, counted once (#4718)");
  const earned = async (rows: Row[]) => {
    await world();
    refunds = rows;
    return (await run()).slice(0, 2);
  };
  is("(control) one refund of $10.00: half of $90.00", await earned([refund()]), [true, "done 4500"]);
  is("the same refund listed twice: it comes off once", await earned([refund(), refund()]), [true, "done 4500"]);
  is("two refunds: both come off", await earned([refund(), refund({ id: "re_identity2" })]), [true, "done 4000"]);
  for (const [label, extra] of [
    ["another payment's", { payment_intent: "pi_other" }],
    ["one that names no payment", { payment_intent: null }],
    ["one in another currency", { currency: "eur" }],
    ["one without an id", { id: undefined }],
    ["one with an empty id", { id: "" }],
    ["one whose id is a number", { id: 7 }],
    ["the payment's charge, not a refund", { id: "ch_identity", object: "charge" }],
    ["a row that does not say what it is", { object: undefined }],
  ] as const) is(`${label}: nothing earned`, await earned([refund(extra)]), [false, null]);
  is("one listed twice, with two amounts: nothing earned", await earned([refund(), refund({ amount: 500 })]), [false, null]);
  is("one listed twice, in two states: nothing earned", await earned([refund(), refund({ status: "failed" })]), [false, null]);
  await world();
  invoices = [invoice({ payments: { object: "list", data: [{ payment: { type: "charge", charge: "ch_identity" } }], has_more: false } })];
  refunds = [refund({ charge: "ch_identity" })];
  is("a payment that is a charge: its refund names the charge", (await run()).slice(0, 2), [true, "done 4500"]);
  /** An invoice of two payments, each with its own list of refunds. */
  const two = async (payments: Row[], of: Record<string, Row[]>) => {
    await world();
    invoices = [invoice({ payments: { object: "list", data: payments.map((payment) => ({ payment })), has_more: false } })];
    refundsOf = of;
    return (await run()).slice(0, 2);
  };
  const intents = ["pi_identity", "pi_second"].map((payment_intent) => ({ type: "payment_intent", payment_intent }));
  is("(control) two payments, a refund on each: both come off", await two(intents, { pi_identity: [refund()], pi_second: [refund({ id: "re_second", payment_intent: "pi_second" })] }), [true, "done 4000"]);
  is("Was RED (GPT-6.1 Terra on #6053): one id on the refunds of two payments: nothing earned", await two(intents, { pi_identity: [refund()], pi_second: [refund({ payment_intent: "pi_second" })] }), [false, null]);
  const both = refund({ charge: "ch_identity" });
  is("one refund met through its payment intent and through its charge: it comes off once", await two([intents[0], { type: "charge", charge: "ch_identity" }], { pi_identity: [both], ch_identity: [both] }), [true, "done 4500"]);

  part("The credit the studio shows is the balance of the customer asked about");
  const inviter = (await storeForEmail("inviter@example.com"))!;
  const shown = async (extra: Row) => {
    account = { id: INVITER, object: "customer", balance: -5_000, currency: "usd", ...extra };
    return creditOnPlan(inviter);
  };
  is("(control) its own balance", await shown({}), { cents: 5_000, currency: "usd" });
  is("another customer's: nothing shown", await shown({ id: OTHER }), null);
  is("one without an id: nothing shown", await shown({ id: undefined }), null);
  account = null;
  is("an answer that is null: nothing shown", await creditOnPlan(inviter), null);
  is("a deleted customer's: no account there, and no amount", await shown({ deleted: true }), "none");
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
