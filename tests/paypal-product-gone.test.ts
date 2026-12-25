/**
 * A product the store takes down while a buyer is at PayPal (lib/paypal-sales.ts captureOrder). Before, the return took
 * the money and then found nothing to hand over: the buyer paid, got nothing and was sent to a page for the purchase.
 * Now PayPal is not asked for the money and the buyer is told so. The routes, the stores and the sweep are the real
 * ones; PayPal is a stand-in in memory.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { claimHandle, ensureStatsId, addProduct, removeProduct, setProductLink, setSubscription, setPayPalSeller, storeForEmail, type Store } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { captureOrder, openOrder, readPaid } from "@/lib/paypal-sales";
import { wordsIn } from "@/lib/buyer-words";
import { LANGUAGES, type LanguageCode } from "@/lib/store-language";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { NextRequest } from "next/server";
import { GET as paypalReturn } from "@/app/api/store/paypal/return/route";

const SELLER = "7KNGBPH2U58GQ";
const orderId = (n: number) => `8E190127TN36472${String(n).padStart(2, "0")}`;
const captureOf = (order: string) => `4D679366HH9088${order.slice(-2)}`;

/** What PayPal answers for each order: the capture's reply (or a thrown answer), and the capture's later status. */
type CaptureShape = { status?: string; value?: string; currency?: string; payee?: string; email?: string } | "lost";
const captureShape = new Map<string, CaptureShape>();
const orderBodies = new Map<string, Record<string, unknown>>();
/** The capture's status as /v2/payments/captures/{id} answers it later ("" = no status; "throw" = no answer). */
const captureStatus = new Map<string, string>();
const captures = new Map<string, number>();
const receiptBodies: string[] = [];
let made = 0;

function orderReply(order: string, shape: Exclude<CaptureShape, "lost">): Record<string, unknown> {
  const row: Record<string, unknown> = { id: captureOf(order), amount: { currency_code: shape.currency ?? "USD", value: shape.value ?? "49.00" } };
  // No status key: COMPLETED; a status key set to undefined: the reply carries no status at all.
  const status = "status" in shape ? shape.status : "COMPLETED";
  if (status !== undefined) row.status = status;
  return {
    id: order,
    status: "COMPLETED",
    payer: { email_address: shape.email ?? "", payer_id: "QYR5Z8XDVJNXQ" },
    purchase_units: [{ reference_id: "x", payee: { merchant_id: shape.payee ?? SELLER }, payments: { captures: [row] } }],
  };
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  const method = init?.method ?? "GET";
  if (url.hostname === "api.resend.com") {
    receiptBodies.push(String(init?.body ?? ""));
    return json({ id: `e${receiptBodies.length}` });
  }
  if (url.hostname !== "api-m.paypal.com") return json({ error: "unexpected" }, 404);
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname === "/v2/checkout/orders" && method === "POST") {
    made += 1;
    const id = orderId(made);
    orderBodies.set(id, { id, status: "PAYER_ACTION_REQUIRED" });
    return json({ id, status: "PAYER_ACTION_REQUIRED", links: [{ href: `https://www.paypal.com/checkoutnow?token=${id}`, rel: "payer-action", method: "GET" }] });
  }
  const capture = /^\/v2\/checkout\/orders\/([A-Z0-9]+)\/capture$/.exec(url.pathname)?.[1];
  if (capture && method === "POST") {
    captures.set(capture, (captures.get(capture) ?? 0) + 1);
    const shape = captureShape.get(capture) ?? {};
    if (shape === "lost") throw new Error("Synthetic: the capture's answer never came back");
    const body = orderReply(capture, shape);
    orderBodies.set(capture, body);
    return json(body, 201);
  }
  const read = /^\/v2\/checkout\/orders\/([A-Z0-9]+)$/.exec(url.pathname)?.[1];
  if (read && method === "GET") return orderBodies.has(read) ? json(orderBodies.get(read)) : json({ name: "RESOURCE_NOT_FOUND" }, 404);
  const cap = /^\/v2\/payments\/captures\/([A-Za-z0-9-]+)$/.exec(url.pathname)?.[1];
  if (cap && method === "GET") {
    const status = captureStatus.get(cap) ?? "COMPLETED";
    if (status === "throw") return json({ name: "INTERNAL_SERVER_ERROR" }, 500);
    return json(status ? { id: cap, status } : { id: cap });
  }
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;

async function returnFor(store: Store, order: string): Promise<string> {
  const response = await paypalReturn(
    new NextRequest(`https://marktmorgen.com/api/store/paypal/return?store=${store.handle}&token=${order}`, {
      headers: { host: "marktmorgen.com", "x-forwarded-for": `198.51.100.${(made % 200) + 1}` },
    }),
  );
  return response.headers.get("location") ?? "";
}

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  process.env.RESEND_API_KEY = "re_test_paypal_sales";
  delete process.env.PAYPAL_ENV;
  delete process.env.PAYPAL_API_BASE;
  process.env.PAYPAL_PARTNER_CLIENT_ID = "AZpartnerClientId0123456789";
  process.env.PAYPAL_PARTNER_SECRET = "EPpartnerSecret0123456789";
  process.env.PAYPAL_PARTNER_MERCHANT_ID = "PARTNERMERCH01";
  process.env.PAYPAL_BN_CODE = "NimbusLabs_SP";
  const OWNER = "owner@example.com";
  await claimHandle(OWNER, "loafworks", "Loaf Works", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Owner00002", subscriptionId: "sub_Owner00002", active: true, period: paidPeriod() });
  await setPayPalSeller(OWNER, SELLER);
  const fresh = async () => (await storeForEmail(OWNER))!;
  const statsId = (await fresh()).statsId!;
  /** A product of its own and an order for it, open at PayPal; `gone` takes the product down. */
  const open = async (buyer: string, shape: CaptureShape = {}) => {
    const added = await addProduct(OWNER, `Handbook for ${buyer.split("@")[0]}`, "", "49", null);
    if (!added.ok) throw new Error("no product");
    await setProductLink(OWNER, added.product.id, "https://example.com/rye");
    const store = await fresh();
    const opened = await openOrder(store, (await readListing(store, added.product.id))!, "https://marktmorgen.com", { digitalConsent: TEST_CONSENT });
    if (!opened.ok) throw new Error(`no order: ${opened.reason}`);
    captureShape.set(opened.order, shape === "lost" ? shape : { email: buyer, ...shape });
    return { order: opened.order, id: added.product.id, gone: () => removeProduct(OWNER, added.product.id) };
  };
  const back = async (order: string) => {
    const at = new URL(await returnFor(await fresh(), order), "https://marktmorgen.com");
    return at.pathname.endsWith("/thanks") ? "thanks" : at.searchParams.get("status");
  };
  const pending = async (order: string) => ((await redis.pipeline([["ZSCORE", `nl:ppsell:pending:${statsId}`, order]]))[0] === null ? "" : "pending");
  const state = async (order: string) => [captures.get(order) ?? 0, Boolean(await readPaid(order)), await pending(order)];

  part("(control) The product is still there");
  const kept = await open("kept@example.com");
  is("the money is taken once and the buyer is sent to the purchase", [await back(kept.order), await state(kept.order)], ["thanks", [1, true, ""]]);

  part("Taken down while the buyer is at PayPal");
  const gone = await open("gone@example.com");
  await gone.gone();
  is("PayPal is never asked for the money, and the buyer is told nothing was charged", [await back(gone.order), await state(gone.order)], ["paypal-gone", [0, false, ""]]);
  is("the page loaded again: the same", [await back(gone.order), await state(gone.order)], ["paypal-gone", [0, false, ""]]);
  is("the notice exists in every buyer language", (Object.keys(LANGUAGES) as LanguageCode[]).filter((code) => !wordsIn(code).notices["paypal-gone"]?.title || !wordsIn(code).notices["paypal-gone"]?.body), []);

  part("PayPal refused a first try, then the product was taken down");
  const refused = await open("refused@example.com", { status: "DECLINED" });
  is("(refused, and nothing waits)", [await back(refused.order), await state(refused.order)], ["paypal-declined", [1, false, ""]]);
  await refused.gone();
  is("approved again: not asked again", [await back(refused.order), await state(refused.order)], ["paypal-gone", [1, false, ""]]);

  part("The money may have been taken before the product was: that order is still settled");
  const waiting = await open("waiting@example.com", { status: "PENDING" });
  is("(PayPal holds it)", [await back(waiting.order), await state(waiting.order)], ["thanks", [1, false, "pending"]]);
  await waiting.gone();
  is("never said that nothing was charged", await back(waiting.order), "thanks");

  part("Whether an earlier try took the money is not known");
  const maybe = await open("maybe@example.com", { status: "DECLINED" });
  await back(maybe.order);
  await maybe.gone();
  const real = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "ZSCORE" && commands[0][2] === maybe.order ? commands.map(() => ["odd"]) : real(commands))) as typeof redis.pipeline;
  is("never said that nothing was charged", (await back(maybe.order)) === "paypal-gone", false);
  redis.pipeline = real;

  part("Another return of the same order takes the payment while this one finds the product gone");
  const raced = await open("raced@example.com");
  await raced.gone();
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "ZSCORE" && commands[0][2] === raced.order) {
      const [paid] = await real([["GET", `nl:ppsell:paid:${kept.order}`]]);
      await real([["SET", `nl:ppsell:paid:${raced.order}`, String(paid).replaceAll(kept.order, raced.order)]]);
    }
    return real(commands);
  }) as typeof redis.pipeline;
  is("the buyer is sent to the purchase, never told nothing was charged", [await back(raced.order), (await state(raced.order)).slice(0, 2)], ["thanks", [0, true]]);
  redis.pipeline = real;

  part("A product that does not read is not taken as gone: the sale goes on as before");
  // As a store with many products keeps them: this one outside the store's own record, in a key of its own.
  const store = await fresh();
  const id = store.catalog.id ?? "c".repeat(32);
  const elsewhere = { ...store, catalog: { ...store.catalog, inline: null, head: [], id } } as Store;
  for (const [what, reply] of [["an answer in another shape", async () => [["odd"]]], ["no answer", async () => { throw new Error("timeout"); }]] as const) {
    const unread = await open(`unread${made}@example.com`);
    let asked = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.length !== 1 || commands[0][0] !== "GET" || !String(commands[0][1]).endsWith(`:l:${unread.id}`)) return real(commands);
      asked += 1;
      return reply();
    }) as typeof redis.pipeline;
    elsewhere.catalog.items = (await fresh()).catalog.items;
    const told = await captureOrder(elsewhere, unread.order);
    redis.pipeline = real;
    is(what, [asked, told.ok ? "paid" : told.reason, (await state(unread.order)).slice(0, 2)], [1, "paid", [1, true]]);
  }
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
