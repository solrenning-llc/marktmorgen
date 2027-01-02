/**
 * #4685 (Codex X8): a payment request was dated by when its checkout's page was opened. One opened before midnight and
 * paid after it had a receipt, a page and a studio line that said the day before the money came in. Its date is now when
 * its own charge settled, and, when Stripe does not tell that, when the payment was seen. Through the real
 * lib/payment-requests.ts, with a stand-in for Stripe and the in-memory Redis.
 */
import { claimHandle, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { readDraft } from "@/lib/payment-request-rules";
import { createRequest, requestOf } from "@/lib/payment-request-store";
import { markPaidOutside, openRequestCheckout, refreshRefunds, settleFromReturn, withdrawRequest } from "@/lib/payment-requests";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";

const MINUTE = 60_000;
type Row = Record<string, unknown>;
const sessions = new Map<string, Row>();
/** The charge a paid session is sent with, only when the reading asks for its balance transaction. */
let charge: unknown = null;
let refundsAsked = "";

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  if (path === "/checkout/sessions" && method === "POST") {
    const id = `cs_test_${String(sessions.size + 1).padStart(24, "d")}`;
    const metadata = Object.fromEntries([...new URLSearchParams(String(init?.body))].flatMap(([key, value]) => (key.startsWith("metadata[") ? [[key.slice(9, -1), value]] : [])));
    sessions.set(id, { id, status: "open", payment_status: "unpaid", url: `https://checkout.stripe.com/c/pay/${id}`, metadata, created: Math.floor(Date.now() / 1000) });
    return answer(sessions.get(id));
  }
  if (path.startsWith("/checkout/sessions/") && method === "GET") {
    const found = sessions.get(decodeURIComponent(path.slice("/checkout/sessions/".length)));
    if (!found) return answer({ error: { code: "resource_missing", message: "No such checkout" } }, 404);
    const whole = url.searchParams.getAll("expand[]").includes("payment_intent.latest_charge.balance_transaction");
    return answer(found.payment_intent && whole ? { ...found, payment_intent: { id: found.payment_intent, object: "payment_intent", latest_charge: charge } } : found);
  }
  if (path === "/refunds") refundsAsked = url.searchParams.get("created[gte]") ?? "";
  return answer({ object: "list", data: [], has_more: false });
}) as typeof fetch;

let store: Store;
let made = 0;
/** A request whose checkout was opened at `opened` and is paid at Stripe since. */
async function paidRequest(opened: number) {
  made += 1;
  const draft = readDraft({ email: `buyer${made}@example.com`, name: "Buyer", lines: [{ text: "Guide", quantity: 1, amount: "12" }], note: "", dueDate: "", autoReminders: 0, consent: true }, "usd", opened);
  if (!draft.ok) throw new Error("draft refused");
  const created = await createRequest(store, draft.draft, opened);
  if (!created.ok) throw new Error("request refused");
  const page = await openRequestCheckout(store, created.request.id, "https://marktmorgen.com", opened);
  if (!page.ok) throw new Error(`no checkout: ${page.reason}`);
  const request = (await requestOf(store, created.request.id))!;
  sessions.set(request.session, { ...sessions.get(request.session)!, status: "complete", payment_status: "paid", amount_total: 1200, currency: "usd", payment_intent: `pi_PaidDate${String(made).padStart(6, "0")}`, created: Math.floor(opened / 1000) });
  return request;
}
const settledAt = (ms: number) => ({ id: "ch_PaidDate000001", status: "succeeded", paid: true, created: Math.floor(ms / 1000) - 600, balance_transaction: { id: "txn_PaidDate1", created: Math.floor(ms / 1000) } });

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_payment_requests_only_a_stand_in";
  const owner = "paid-date@example.com";
  await claimHandle(owner, "paiddate", "Harbor Kitchen", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setStripeAccount(owner, "acct_1Reqpaiddate", true);
  await setSubscription(owner, { customerId: "cus_paiddate001", subscriptionId: "sub_paiddate001", active: true, tier: "creator", period: paidPeriod() });
  store = (await storeForEmail(owner))!;
  const now = Math.floor(Date.now() / 1000) * 1000;
  const opened = now - 90 * MINUTE;
  const paid = now - 30 * MINUTE;

  part("the four readings that write a request down as paid");
  for (const [name, read] of [
    ["the buyer comes back", async (r) => void (await settleFromReturn(store, r, r.session, now))],
    ["the page's button pressed again", async (r) => void (await openRequestCheckout(store, r.id, "https://marktmorgen.com", now))],
    ["withdrawn in the studio", async (r) => void (await withdrawRequest(store, r.id, now))],
    ["marked as paid outside in the studio", async (r) => void (await markPaidOutside(store, r.id, { method: "transfer", note: "", paidAt: now }, now))],
  ] as [string, (r: Awaited<ReturnType<typeof paidRequest>>) => Promise<void>][]) {
    charge = settledAt(paid);
    const request = await paidRequest(opened);
    await read(request);
    const kept = (await requestOf(store, request.id))!;
    is(`${name}: paid when its charge settled`, [kept.state, kept.paidAt, kept.payment], ["paid", paid, `pi_PaidDate${String(made).padStart(6, "0")}`]);
  }

  part("Stripe does not tell when: the time it was seen, never the opening");
  for (const [name, answer] of [
    ["no charge", null],
    ["a charge by its id only", "ch_PaidDate000001"],
    ["not said to be paid", { ...settledAt(paid), paid: undefined }],
    ["not said to have succeeded", { ...settledAt(paid), status: "pending" }],
    ["not settled yet", { ...settledAt(paid), balance_transaction: null }],
    ["the settlement by its id only", { ...settledAt(paid), balance_transaction: "txn_PaidDate1" }],
    ["a time as text", { ...settledAt(paid), balance_transaction: { created: String(Math.floor(paid / 1000)) } }],
    ["a time of zero", { ...settledAt(paid), balance_transaction: { created: 0 } }],
    ["a time still to come", settledAt(now + 10 * MINUTE)],
  ] as [string, unknown][]) {
    charge = answer;
    const request = await paidRequest(opened);
    const kept = await settleFromReturn(store, request, request.session, now);
    is(name, [kept.state, kept.paidAt], ["paid", now]);
  }

  part("Its refunds are read from when its checkout was opened");
  charge = null;
  const request = await paidRequest(opened);
  await settleFromReturn(store, request, request.session, now);
  await refreshRefunds(store, [(await requestOf(store, request.id))!], now);
  is("so one made before the payment was seen is not missed", refundsAsked, String(Math.floor(opened / 1000) - 60));
  await refreshRefunds(store, [{ ...(await requestOf(store, request.id))!, sessionAt: 0 }], now);
  is("(control) no opening kept: from its own date", refundsAsked, String(Math.floor(now / 1000) - 60));
  await refreshRefunds(store, [{ ...(await requestOf(store, request.id))!, paidAt: opened - 3_600_000 }], now);
  is("paid before its last opening: from the payment", refundsAsked, String(Math.floor(opened / 1000) - 3_600 - 60));
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
