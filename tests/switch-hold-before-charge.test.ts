/**
 * The membership's lock is held again right before the charging update
 * (Claude 2's LOW on #3287). The switch takes a 60 s lock, then reads the
 * member, the grant and the price; if those reads take long enough for the
 * lock to run out and another switch takes it, the charging POST must not be
 * sent: the answer is "busy" and no charge is sent. A concurrent preview at
 * another second has its own idempotency key, so without this a second charge
 * could go out. When the lock cannot be held and nobody else is known to have
 * it, no charge is sent either, and the answer is "error", which says that
 * nothing was changed, never that another change is under way (GPT-6.1 Terra
 * on #6055).
 * Synthetic only: the Redis stub and a stand-in for Stripe.
 */
// Fixture reused from tests/cx1-review-2764-transport.test.ts (CX1 proof 08f9d750d).
import { addProduct, claimHandle, ensureStatsId, setProductLink, setProductYearly, setStoreTiers, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { requestManageLink } from "@/lib/membership-manage";
import { switchTier } from "@/lib/tier-switch";
import { switchYearly } from "@/lib/yearly-switch";
import { EU_WITHDRAWAL_CONSENT_VERSION } from "@/lib/digital-consent";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { is, done } from "./check";

// Synthetic transport only. No request is forwarded to a provider.
const emails: { to: string | string[]; text: string }[] = [];
const calls: { path: string; body: URLSearchParams }[] = [];
const subscription = "sub_CX1Member0001", customer = "cus_CX1Member0001";
const now = Math.floor(Date.now() / 1000);
const consent = { version: EU_WITHDRAWAL_CONSENT_VERSION, at: now };
let product = "", mode = "exact", actualPrice = "price_CX1Monthly0001", actualConsent = "";
let chargeRequests = 0;
/** What becomes of the lock while the member's reads run: held, taken by another switch, run out, or a Redis that does not answer the hold. */
let lockMeanwhile: "held" | "taken" | "run out" | "not answered" = "held";
const LOCK = `nl:tier:${subscription}:lock`;
const pipeline = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: Parameters<typeof pipeline>[0]) => {
  if (lockMeanwhile === "not answered" && String(commands[0][1]).startsWith("-- marktmorgen:extend:")) throw new TypeError("Synthetic: Redis did not answer");
  return pipeline(commands);
}) as typeof redis.pipeline;
const row = () => ({
  id: subscription, object: "subscription", status: "active", customer, created: now - 90 * 86400,
  start_date: now - 90 * 86400, trial_end: null, discount: null, discounts: [], pause_collection: null,
  metadata: { store: "cx1switch", product, ...(actualConsent ? { dc: actualConsent } : {}) },
  items: { data: [{ id: "si_CX1Member0001", quantity: 1, price: { id: actualPrice, unit_amount: 2000, currency: "usd", metadata: { product }, recurring: { interval: "month", interval_count: 1 } } }] },
});
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input)), method = init?.method ?? "GET";
  const json = (value: unknown) => new Response(JSON.stringify(value));
  if (url.hostname === "api.resend.com") { emails.push(JSON.parse(String(init?.body))); return json({ id: "synthetic_email" }); }
  if (url.hostname !== "api.stripe.com") throw new Error("Unexpected external request");
  const path = url.pathname.replace(/^\/v1/, ""), body = new URLSearchParams(String(init?.body ?? ""));
  calls.push({ path, body });
  if (method === "GET" && path === "/customers") return json({ object: "list", data: [{ id: customer, created: 1 }], has_more: false });
  if (method === "GET" && path === `/customers/${customer}`) return json({ id: customer, email: "member@example.test" });
  if (method === "GET" && path === "/subscriptions") {
    // The member's reads took past the lock's term, and another switch of the same membership took it.
    if (lockMeanwhile === "taken") await pipeline([["SET", LOCK, "another-switch-token", "EX", 60]]);
    if (lockMeanwhile === "run out") await pipeline([["DEL", LOCK]]);
    return json({ object: "list", data: [row()], has_more: false });
  }
  if (method === "POST" && path === "/prices") return json({ id: "price_CX1Target0001" });
  if (method === "POST" && path === `/subscriptions/${subscription}`) {
    if (!body.has("items[0][price]")) return json(row());
    chargeRequests++;
    if (mode === "known rejection") return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "Synthetic known rejection, no change applied" } }), { status: 400 });
    const invoice = { id: "in_CX1Paid0001", status: "paid", total: 1000, amount_paid: 1000, currency: "usd" };
    if (mode === "empty") return json({});
    if (mode === "wrong subscription") return json({ ...row(), id: "sub_CX1Other0001", pending_update: null, latest_invoice: invoice });
    if (mode === "false pending") return json({ ...row(), pending_update: false, latest_invoice: invoice });
    if (mode === "declined") return json({ ...row(), pending_update: { expires_at: now + 100 }, latest_invoice: { ...invoice, id: "in_CX1Declined0001", status: "open" } });
    actualPrice = body.get("items[0][price]")!;
    actualConsent = body.get("metadata[dc]") ?? "";
    // The same actual synthetic update is now applied; its HTTP response never reaches onAccount.
    if (mode === "lost response") throw new TypeError("Synthetic connection lost after applied update");
    return json({ ...row(), pending_update: null, latest_invoice: invoice });
  }
  if (method === "POST" && path === "/invoices/in_CX1Declined0001/void") return json({ id: "in_CX1Declined0001", status: "void" });
  throw new Error(`Missing synthetic response ${method} ${path}`);
}) as typeof fetch;

async function main() {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_cx1_synthetic_fixture_only";
  // Existing allowlisted synthetic fixture credential; no account credential.
  process.env.RESEND_API_KEY = "re_test_tiers_only";
  const owner = "cx1-switch-owner@example.test";
  await claimHandle(owner, "cx1switch", "Synthetic membership", "");
  await ensureStatsId(owner);
  await setStripeAccount(owner, "acct_1CX1Fake0001", true);
  await setSubscription(owner, { customerId: "cus_CX1Owner0001", subscriptionId: "sub_CX1Owner0001", active: true, period: paidPeriod() });
  const monthly = { interval: "month" as const, trialDays: 0, payments: 0 };
  const a = await addProduct(owner, "Basic", "", "20", monthly), b = await addProduct(owner, "Pro", "", "30", monthly);
  if (!a.ok || !b.ok) throw new Error("Missing products");
  product = a.product.id;
  await setProductLink(owner, product, "https://example.test/basic");
  await setProductLink(owner, b.product.id, "https://example.test/pro");
  await setStoreTiers(owner, [product, b.product.id]);
  let store = (await storeForEmail(owner))!;
  const sent = await requestManageLink({ store, email: "member@example.test", ip: "203.0.113.15", origin: "https://example.test" });
  const token = /token=([0-9a-f]{64})/.exec(emails.at(-1)?.text ?? "")?.[1];
  if (sent !== "sent" || !token) throw new Error(`Missing synthetic member token: ${sent}; ${emails.length} emails; paths=${calls.map(c => c.path).join(",")}`);
  for (const flow of ["tier", "yearly"]) {
    if (flow === "yearly") {
      await setStoreTiers(owner, []);
      const yearly = await setProductYearly(owner, product, { cents: 20000 });
      if (!yearly.ok) throw new Error("Missing yearly offer");
      store = (await storeForEmail(owner))!;
    }
    for (const [meanwhile, answer, charges, lockAfter] of [
      ["held", "applied", 1, null],
      ["taken", "busy", 0, "another-switch-token"],
      ["run out", "error", 0, null],
      ["not answered", "error", 0, null],
    ] as const) {
      mode = "exact"; lockMeanwhile = meanwhile;
      emails.length = 0; calls.length = 0; chargeRequests = 0;
      await pipeline([["DEL", LOCK]]);
      actualPrice = "price_CX1Monthly0001"; actualConsent = "";
      const result = flow === "tier"
        ? await switchTier(store, token, subscription, b.product.id, now, consent)
        : await switchYearly(store, token, subscription, now, consent);
      lockMeanwhile = "held";
      is(`${flow}: the lock ${meanwhile} before the charge: ${answer}, ${charges === 1 ? "one charge" : "no charge sent"}`, [result.ok ? "applied" : result.reason, chargeRequests], [answer, charges]);
      is(`${flow}: the lock ${meanwhile}: what it holds after`, (await pipeline([["GET", LOCK]]))[0], lockAfter);
    }
  }
  done();
}
main().catch(error => { console.error(error); process.exit(1); });
