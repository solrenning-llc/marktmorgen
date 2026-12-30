/**
 * A closing store's refunds to its members (lib/closing-refunds.ts, giveBackUnused) with a failure at each step in turn
 * (tests/fault-sim.ts), then the later passes that settle it: the same day, and after Stripe has forgotten the
 * idempotency keys (it keeps one for 24 hours at least). Each member is given back their part once, whatever failed.
 * Stripe is a stand-in; nothing real is reached.
 */
import { giveBackUnused } from "@/lib/closing-refunds";
import { paidKey, workKey } from "@/lib/closing-holds";
import { claimHandle, storeFolder, storeForEmail, type Store } from "@/lib/store";
import { FAILURES, type Failure, withFailure } from "./fault-sim";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const DAY = Date.UTC(2026, 10, 6);
const DAY_SECONDS = DAY / 1000;
const TAKEN = 1000;
const OWED = 500;
const MEMBERS = ["first", "second"];
type Row = Record<string, unknown>;
let refunds: Row[] = [];
const replies = new Map<string, Row>();
const backOf = (intent: string) => refunds.filter((r) => r.payment_intent === intent).reduce((sum, r) => sum + Number(r.amount), 0);
const list = (data: Row[]) => Response.json({ object: "list", has_more: false, data });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/balance") return Response.json({ object: "balance", available: [{ amount: 100_000, currency: "usd" }] });
  if (path.startsWith("/invoices/")) return Response.json({ id: decodeURIComponent(path.slice("/invoices/".length)), object: "invoice", payment_intent: null });
  if (path === "/invoice_payments") {
    const invoice = String(url.searchParams.get("invoice"));
    return list([{ id: `inpay_${invoice}`, object: "invoice_payment", invoice, status: "paid", amount_paid: TAKEN, currency: "usd", payment: { type: "payment_intent", payment_intent: invoice.replace("in_", "pi_") } }]);
  }
  const intent = /^\/payment_intents\/(pi_\w+)$/.exec(path)?.[1];
  if (intent) {
    const charge = `ch_${intent.slice(3)}`;
    return Response.json({ id: intent, object: "payment_intent", amount: TAKEN, currency: "usd", latest_charge: { id: charge, object: "charge", payment_intent: intent, amount: TAKEN, currency: "usd", amount_refunded: backOf(intent), disputed: false, balance_transaction: { id: `txn_${charge}`, object: "balance_transaction", source: charge, type: "charge", amount: TAKEN, currency: "usd", exchange_rate: null } } });
  }
  if (path === "/refunds" && init?.method === "POST") {
    const key = new Headers(init.headers).get("Idempotency-Key") ?? `none ${refunds.length}`;
    const kept = replies.get(key);
    if (kept) return Response.json(kept);
    const form = new URLSearchParams(String(init.body));
    const of = String(form.get("payment_intent"));
    const amount = Number(form.get("amount"));
    if (backOf(of) + amount > TAKEN) return Response.json({ error: { type: "invalid_request_error", message: "greater than the unrefunded amount" } }, { status: 400 });
    const metadata = Object.fromEntries([...form].flatMap(([k, v]) => { const m = /^metadata\[(.+)\]$/.exec(k); return m ? [[m[1], v]] : []; }));
    const row = { id: `re_made${refunds.length + 1}`, object: "refund", amount, currency: "usd", payment_intent: of, charge: `ch_${of.slice(3)}`, status: "succeeded", created: DAY_SECONDS, metadata };
    refunds.push(row);
    replies.set(key, row);
    return Response.json(row);
  }
  if (path === "/refunds") {
    const of = url.searchParams.get("payment_intent") ?? `pi_${(url.searchParams.get("charge") ?? "").slice(3)}`;
    return list(refunds.filter((r) => r.payment_intent === of).reverse());
  }
  return Response.json({ error: { message: `no stand-in for ${path}` } }, { status: 404 });
}) as typeof fetch;

let shops = 0;
async function seller(): Promise<Store> {
  shops += 1;
  refunds = [];
  replies.clear();
  const email = `closing${shops}@example.com`;
  await claimHandle(email, `closing${shops}`, "Closing", "");
  const folder = await storeFolder(email);
  const rows = MEMBERS.flatMap((m) => [`sub_${m}member${shops}`, JSON.stringify({ inv: `in_${m}member${shops}`, pi: `pi_${m}member${shops}`, amt: TAKEN, tot: TAKEN, cur: "usd", ps: DAY_SECONDS - 15 * 86_400, pe: DAY_SECONDS + 15 * 86_400, e: `${m}@example.com` })]);
  await redis.pipeline([["HSET", paidKey(folder), ...rows], ["HSET", workKey(folder), "calls", 200, "rcalls", 100]]);
  return { ...(await storeForEmail(email))!, stripeAccountId: "acct_closingfaults" };
}

async function run(at: number, how: Failure, keysForgotten: boolean) {
  const store = await seller();
  const wrong: string[] = [];
  const { answer, steps } = await withFailure(at, how, () => giveBackUnused(store, DAY));
  if (answer && typeof answer !== "string" && answer.done.length > refunds.length) wrong.push(`told ${answer.done.length} made, Stripe made ${refunds.length}`);
  for (let pass = 0; pass < 3; pass += 1) {
    redis.advance((keysForgotten ? 30 : 1) * 3_600_000);
    if (keysForgotten) replies.clear();
    await giveBackUnused(store, DAY).catch(() => null);
  }
  const back = MEMBERS.map((m) => backOf(`pi_${m}member${shops}`));
  if (JSON.stringify(back) !== JSON.stringify([OWED, OWED])) wrong.push(`in the end given back ${back.join(" and ")}, each owed ${OWED}`);
  return { wrong, steps };
}

async function main() {
  process.env.STRIPE_SECRET_KEY = "sk_test_closing_faults_stand_in";
  redis.clear();
  const say = console.error;
  console.error = () => undefined;
  const clean = await run(0, "refused", false);
  part(`No failure: ${clean.steps.length} steps`);
  is("each member given back once", clean.wrong, []);
  for (const how of FAILURES) {
    part(`Each step ${how}`);
    for (let at = 1; at <= clean.steps.length; at += 1) {
      const { wrong, steps } = await run(at, how, false);
      const after = await run(at, how, true);
      is(`${at}. ${steps[at - 1] ?? "not reached"}`, [wrong, after.wrong], [[], []]);
    }
  }
  console.error = say;
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
