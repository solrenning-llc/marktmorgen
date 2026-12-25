/**
 * The purchase email the creator sends again (lib/purchase-email.ts, resendPurchase) looks at the membership as it is
 * now: bought at $20 with a free trial and switched since to a $50 price, or given a discount, the copy no longer says
 * that the first payment will be $20. The real checkout and the real resend; Stripe and the email service are stand-ins,
 * and Stripe's gives the membership as an id unless it is asked to expand it, as the real one does.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { addProduct, claimHandle, ensureStatsId, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readProduct } from "@/lib/catalog";
import { createCheckout } from "@/lib/store-checkout";
import { resendPurchase } from "@/lib/purchase-email";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const OWNER = "owner@example.com";
const SESSION = `cs_test_${"c".repeat(24)}`;
const checkouts: URLSearchParams[] = [];
const emails: { text: string }[] = [];
let session: Record<string, unknown> = {};
let membership: Record<string, unknown> = {};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") {
    emails.push(JSON.parse(String(init?.body)) as { text: string });
    return answer({ id: `e_${emails.length}` });
  }
  if (path === "/checkout/sessions" && init?.method === "POST") {
    checkouts.push(new URLSearchParams(String(init.body)));
    return answer({ id: SESSION, url: "https://checkout.stripe.com/c/pay/test" });
  }
  if (path === `/checkout/sessions/${SESSION}`) return answer({ ...session, subscription: url.searchParams.getAll("expand[]").includes("subscription") ? membership : membership.id });
  return answer({ object: "list", data: [], has_more: false });
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_purchase_copy_stand_in";
  process.env.RESEND_API_KEY = "re_test_only";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestHarbor0001", true);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(OWNER, "Supper Club", "", "20", { interval: "month", trialDays: 7, payments: 0 });
  if (!made.ok) throw new Error("no product");
  await setProductLink(OWNER, made.product.id, "https://example.com/club");
  const store = (await storeForEmail(OWNER))!;
  await createCheckout(store, (await readProduct(store, made.product.id))!, "https://marktmorgen.com", "", { digitalConsent: TEST_CONSENT });
  const metadata = Object.fromEntries([...checkouts[0]].flatMap(([key, value]) => (/^metadata\[(\w+)\]$/.test(key) ? [[key.slice(9, -1), value]] : [])));
  is("control: the checkout kept its first charge", metadata.first_cents, "2000");
  session = {
    id: SESSION, object: "checkout.session", status: "complete", payment_status: "no_payment_required", mode: "subscription", amount_total: 0, amount_subtotal: 0, currency: "usd",
    created: Math.floor(Date.now() / 1000), customer: "cus_Buyer00001", customer_details: { email: "buyer@example.com" }, payment_intent: null, discounts: [], metadata,
  };
  /** Sends the copy with the membership as Stripe has it now, and answers what it says of the first payment. */
  const copy = async (cents: number, more: object = {}) => {
    membership = { id: "sub_Buyer00001", object: "subscription", status: "trialing", items: { data: [{ price: { unit_amount: cents } }] }, discounts: [], ...more };
    const outcome = await resendPurchase(store, SESSION);
    const text = emails.at(-1)?.text ?? "";
    return [outcome, text.includes("Harbor Kitchen asked us to send you this again."), text.includes("Your first payment of $20 is taken")];
  };

  part("The copy of a purchase whose free trial is not over");
  is("still at the price it was bought at: the amount is said", await copy(2000), ["sent", true, true]);
  is("switched to another price since: it is not", await copy(5000), ["sent", true, false]);
  is("given a discount since: it is not", await copy(2000, { discounts: ["di_stay1"] }), ["sent", true, false]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
