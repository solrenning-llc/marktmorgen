/**
 * A buyer deleted from a store who buys again through PayPal is back, as after a card order (#6024): the mark of their
 * deletion goes, so the creator can write a field about them again. `personReturned` (lib/crm.ts) was called for a card
 * order, a confirmed sign-up, a waitlist place and a free product, never for a PayPal purchase, and the creator's fields
 * about that buyer were refused for up to 31 days.
 *
 * What says they came back is when the order was opened, never when it was paid: one opened before the deletion and
 * paid after it changes nothing, nor does a payment written down before that time was kept.
 *
 * Synthetic only: a stand-in for PayPal's API, the Redis stub, the real return route and the real sweep.
 */
import { NextRequest } from "next/server";
import { GET as paypalReturn } from "@/app/api/store/paypal/return/route";
import { readListing } from "@/lib/catalog";
import { sweepPayPal } from "@/lib/paypal-delivery";
import { openOrder } from "@/lib/paypal-sales";
import { personKey } from "@/lib/person-key";
import { addProduct, claimHandle, ensureStatsId, setPayPalSeller, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { TEST_CONSENT } from "./digital-consent-fixture";
import { store as redis } from "./redis-stub";

const PARTNER_CLIENT = "AZpartnerClientId0123456789";
const SELLER = "7KNGBPH2U58GQ";
const orders = new Map<string, Record<string, unknown>>();
let made = 0;
const orderId = (n: number) => `5O190127TN36472${String(n).padStart(2, "0")}`;
let buyerFor = "a@example.com";

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.hostname === "api.resend.com") return json({ id: "e" });
  if (url.hostname !== "api-m.paypal.com") return json({ error: "unexpected" }, 404);
  const method = init?.method ?? "GET";
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname === "/v2/checkout/orders" && method === "POST") {
    made += 1;
    const id = orderId(made);
    orders.set(id, { id, status: "PAYER_ACTION_REQUIRED" });
    return json({ id, status: "PAYER_ACTION_REQUIRED", links: [{ href: `https://www.paypal.com/checkoutnow?token=${id}`, rel: "payer-action", method: "GET" }] });
  }
  const capture = /^\/v2\/checkout\/orders\/([A-Z0-9]+)\/capture$/.exec(url.pathname)?.[1];
  if (capture && method === "POST") {
    const body = {
      id: capture,
      status: "COMPLETED",
      payer: { email_address: buyerFor, payer_id: "QYR5Z8XDVJNXQ" },
      purchase_units: [{ reference_id: "x", payee: { merchant_id: SELLER }, payments: { captures: [{ id: `3C679366HH9088${capture.slice(-2)}`, status: "COMPLETED", amount: { currency_code: "USD", value: "49.00" } }] } }],
    };
    orders.set(capture, body);
    return json(body, 201);
  }
  const read = /^\/v2\/checkout\/orders\/([A-Z0-9]+)$/.exec(url.pathname)?.[1];
  if (read && method === "GET") return orders.has(read) ? json(orders.get(read)) : json({ name: "RESOURCE_NOT_FOUND" }, 404);
  const cap = /^\/v2\/payments\/captures\/([A-Z0-9]+)$/.exec(url.pathname)?.[1];
  if (cap && method === "GET") return json({ id: cap, status: "COMPLETED" });
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;

const realNow = Date.now.bind(Date);
let ahead = 0;
Date.now = () => realNow() + ahead;
const DAY_MS = 86_400_000;
const OWNER = "owner@example.com";

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  process.env.RESEND_API_KEY = "re_test_paypal_sales";
  delete process.env.PAYPAL_ENV;
  process.env.PAYPAL_PARTNER_CLIENT_ID = PARTNER_CLIENT;
  process.env.PAYPAL_PARTNER_SECRET = "EPpartnerSecret0123456789";
  process.env.PAYPAL_PARTNER_MERCHANT_ID = "PARTNERMERCH01";
  process.env.PAYPAL_BN_CODE = "NimbusLabs_SP";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  const added = await addProduct(OWNER, "Sourdough Guide", "", "49", null);
  if (!added.ok) throw new Error("no product");
  await setProductLink(OWNER, added.product.id, "https://example.com/guide");
  await setPayPalSeller(OWNER, SELLER);
  const fresh = async () => (await storeForEmail(OWNER))!;
  const statsId = (await fresh()).statsId!;

  const markOf = (buyer: string) => `nl:crm:erased:${statsId}:${personKey(statsId, buyer)}`;
  const deleted = (buyer: string) => redis.run(["SET", markOf(buyer), String(Date.now()), "EX", 31 * 86_400]);
  const marked = (buyer: string) => redis.run(["EXISTS", markOf(buyer)]);
  const open = async () => {
    const store = await fresh();
    const opened = await openOrder(store, (await readListing(store, added.product.id))!, "https://marktmorgen.com", { digitalConsent: TEST_CONSENT });
    if (!opened.ok) throw new Error(`no order: ${opened.reason}`);
    return opened.order;
  };
  const pay = async (order: string, buyer: string) => {
    buyerFor = buyer;
    await paypalReturn(new NextRequest(`https://marktmorgen.com/api/store/paypal/return?store=harbor&token=${order}`, { headers: { host: "marktmorgen.com" } }));
    return redis.run(["EXISTS", `nl:ppsell:paid:${order}`]);
  };

  part("Deleted, and back with a new PayPal order");
  deleted("back@example.com");
  ahead += DAY_MS;
  is("the order is paid", await pay(await open(), "back@example.com"), 1);
  is("the mark of the deletion is gone", marked("back@example.com"), 0);

  part("The order was opened before the deletion and paid after it");
  const before = await open();
  ahead += 60_000;
  deleted("before@example.com");
  ahead += 60_000;
  is("the order is paid", await pay(before, "before@example.com"), 1);
  is("the mark stays", marked("before@example.com"), 1);

  part("A payment written down before the opening time was kept, handed over again");
  const old = await open();
  is("the order is paid", await pay(old, "old@example.com"), 1);
  const kept = JSON.parse(String(redis.run(["GET", `nl:ppsell:paid:${old}`]))) as Record<string, unknown>;
  is("the time it was opened is kept with it", Number.isSafeInteger(kept.opened) && Number(kept.opened) > 0, true);
  delete kept.opened;
  redis.run(["SET", `nl:ppsell:paid:${old}`, JSON.stringify(kept)]);
  redis.run(["SET", markOf("old@example.com"), "1", "EX", 31 * 86_400]);
  redis.run(["ZADD", `nl:ppsell:handover:${statsId}`, Math.floor(Date.now() / 1000), old]);
  ahead += 3_600_000;
  await sweepPayPal(await fresh(), Date.now() + 10_000);
  is("it is handed over", redis.run(["ZSCORE", `nl:ppsell:handover:${statsId}`, old]), null);
  is("the mark stays: when they came back is not known", marked("old@example.com"), 1);

  Date.now = realNow;
  done();
}

main().catch((error) => {
  console.log(String(error?.stack ?? error));
  process.exit(1);
});
