/**
 * A monthly membership paid yearly, with a free trial before it (both allowed
 * together: lib/yearly-price.ts, "a free trial is fine, before either"). The
 * checkout makes the subscription at the year's price (lib/store-checkout.ts),
 * so what the buyer is told will be taken when the trial ends must be the
 * year's price, never the monthly one. It is also what that checkout was made
 * with, whatever the creator charges by the time the buyer reads it (#4723).
 * Synthetic store, mocked Stripe.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { addProduct, claimHandle, editProduct, ensureStatsId, setProductLink, setProductYearly, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readListing, readProduct } from "@/lib/catalog";
import { createCheckout } from "@/lib/store-checkout";
import { confirmationFor } from "@/lib/purchase-email";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

/** The metadata a checkout was opened with, as Stripe gives it back on the order. */
const metadataOf = (body: URLSearchParams): Record<string, string> =>
  Object.fromEntries([...body].flatMap(([key, value]) => (/^metadata\[(\w+)\]$/.test(key) ? [[key.slice(9, -1), value]] : [])));

const OWNER = "owner@example.com";
const checkouts: URLSearchParams[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (path === "/checkout/sessions" && method === "POST") {
    checkouts.push(new URLSearchParams(String(init?.body)));
    return answer({ id: `cs_test_${"t".repeat(24)}`, url: "https://checkout.stripe.com/c/pay/test" });
  }
  if (method === "GET") return answer({ object: "list", data: [], has_more: false });
  return answer({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_yearly_trial_stand_in";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestHarbor0001", true);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "Supper Club", "", "20", { interval: "month", trialDays: 7, payments: 0 });
  if (!made.ok) throw new Error("no product");
  await setProductLink(OWNER, made.product.id, "https://example.com/club");
  is("a yearly price beside a 7-day trial is kept", (await setProductYearly(OWNER, made.product.id, { cents: 20000 })).ok, true);

  part("The checkout charges the year's price after the trial");
  const store = (await storeForEmail(OWNER))!;
  await createCheckout(store, (await readProduct(store, made.product.id))!, "https://marktmorgen.com", "", { yearly: true, digitalConsent: TEST_CONSENT });
  const sent = checkouts[0];
  is(
    "yearly price, once a year, after a 7-day trial",
    [sent.get("line_items[0][price_data][unit_amount]"), sent.get("line_items[0][price_data][recurring][interval]"), sent.get("subscription_data[trial_period_days]"), sent.get("metadata[every]"), sent.get("metadata[trial_days]")],
    ["20000", "year", "7", "year", "7"],
  );

  part("The confirmation names that same amount");
  const listing = (await readListing(store, made.product.id))!;
  const session = {
    id: "cs_test_yearlytrial000001",
    object: "checkout.session",
    status: "complete",
    payment_status: "no_payment_required",
    mode: "subscription",
    amount_total: 0,
    amount_subtotal: 0,
    currency: "usd",
    created: Math.floor(Date.now() / 1000),
    customer_details: { email: "buyer@example.com" },
    metadata: metadataOf(sent),
  };
  const text = confirmationFor(store, session as never, Date.now() / 1000, [], [listing])?.text ?? "";
  const trialLine = text.split("\n").find((line) => line.includes("trial ends")) ?? "";
  is("the trial line is there", trialLine !== "", true);
  is("the first payment after the trial is the year's $200, never the monthly $20", [trialLine.includes("$200"), /\$20(?![0-9])/.test(trialLine)], [true, false]);

  part("The creator changes both prices before the buyer reads it");
  const month = { interval: "month", trialDays: 7, payments: 0 } as const;
  await createCheckout(store, (await readProduct(store, made.product.id))!, "https://marktmorgen.com", "", { digitalConsent: TEST_CONSENT });
  const moved = Math.floor(Date.now() / 1000) + 20 * 86_400;
  await createCheckout(store, (await readProduct(store, made.product.id))!, "https://marktmorgen.com", "", { moved: { firstChargeAt: moved }, digitalConsent: TEST_CONSENT } as never);
  is("both prices are changed", [(await editProduct(OWNER, made.product.id, "Supper Club", "", "25", month)).ok, (await setProductYearly(OWNER, made.product.id, { cents: 22000 })).ok], [true, true]);
  const changed = (await storeForEmail(OWNER))!;
  const listed = (await readListing(changed, made.product.id))!;
  const emailOf = (metadata: Record<string, string>) => confirmationFor(changed, { ...session, metadata } as never, Date.now() / 1000, [], [listed])?.text ?? "";
  const said = (metadata: Record<string, string>) => {
    const body = emailOf(metadata);
    return ["$200", "$220", "$20", "$25"].filter((price) => new RegExp(`\\${price}(?![0-9])`).test(body));
  };
  is("paid yearly, the email names the $200 of its checkout", said(metadataOf(sent)), ["$200"]);
  is("paid monthly, the $20 of its checkout", said(metadataOf(checkouts[1])), ["$20"]);
  is("moved from another platform, the $20 of its checkout, on the day it renews", [checkouts[2].get("metadata[first_charge]"), said(metadataOf(checkouts[2]))], [String(moved), ["$20"]]);
  for (const kept of [undefined, "", "0", "-5", "20.5", "1e3", "two"]) {
    const { first_cents: _, ...rest } = metadataOf(sent);
    const order = kept === undefined ? rest : { ...rest, first_cents: kept };
    is(`an order that keeps ${JSON.stringify(kept)} says nothing of a first charge`, [emailOf(order) !== "", said(order), emailOf(order).includes("trial ends")], [true, [], false]);
  }

  part("A membership charged today keeps no such figure");
  await editProduct(OWNER, made.product.id, "Supper Club", "", "25", { ...month, trialDays: 0 });
  await createCheckout(changed, (await readProduct(changed, made.product.id))!, "https://marktmorgen.com", "", { digitalConsent: TEST_CONSENT });
  is("its checkout says none", [checkouts[3].get("line_items[0][price_data][unit_amount]"), checkouts[3].has("metadata[first_cents]")], ["2500", false]);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
