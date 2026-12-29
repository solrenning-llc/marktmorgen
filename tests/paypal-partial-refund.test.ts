/**
 * A PayPal payment refunded in part (#4706): PayPal says PARTIALLY_REFUNDED, and its answer does not say how much. The
 * purchase stays, but nothing told the store's numbers: they read no refund, "complete", and showed the whole price as
 * kept. Now the watch marks it (lib/paypal-sales.ts, PARTIAL_MARK), and the refunds read as not complete.
 *
 * The real order, capture, hand-over and watch on the in-memory Redis; PayPal is a stand-in. Synthetic data only.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { claimHandle, ensureStatsId, addProduct, setProductLink, setSubscription, setPayPalSeller, storeForEmail, storeRef, ERASING_KEY, erasingField } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { PAYPAL_REFUNDS_READ, captureOrder, openOrder, readPayPalRefundsWithCoverage, watchPayPal, salesKey } from "@/lib/paypal-sales";
import { handOverPayPal } from "@/lib/paypal-delivery";
import { importedFor } from "@/lib/imported-purchases";
import { readEarningsLists } from "@/lib/earnings-read";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { PAYPAL_REFUND_KEPT, PAYPAL_REFUND_WATCH } from "./plan-cost-registry";

const PARTNER_CLIENT = "AZpartnerClientId0123456789";
const PARTNER_SECRET = "EPpartnerSecret0123456789";
const PARTNER = "PARTNERMERCH01";
const SELLER = "7KNGBPH2U58GQ";

const orders = new Map<string, Record<string, unknown>>();
/** capture id -> its status and the merchant it was paid to */
const captures = new Map<string, { status: string; merchant: string }>();
let made = 0;
/** Run once while PayPal answers about a capture. */
let whileAnswering: (() => Promise<unknown>) | null = null;
let captureWith: (order: string) => { status: number; body: Record<string, unknown> } = () => ({ status: 500, body: {} });
const orderId = (n: number) => `7P190127TN36471${String(n).padStart(2, "0")}`;

function body(order: string, status: string, email: string): Record<string, unknown> {
  const cap = `4D679366HH9087${order.slice(-2)}`;
  captures.set(cap, { status, merchant: SELLER });
  return {
    id: order,
    status: "COMPLETED",
    payer: { email_address: email },
    purchase_units: [{ payee: { merchant_id: SELLER }, payments: { captures: [{ id: cap, status, amount: { currency_code: "USD", value: "49.00" } }] } }],
  };
}

const assertedMerchant = (headers: Headers): string => {
  const claims = String(headers.get("paypal-auth-assertion") ?? "").split(".")[1] ?? "";
  try {
    return String((JSON.parse(Buffer.from(claims, "base64url").toString()) as { payer_id?: unknown }).payer_id ?? "");
  } catch {
    return "";
  }
};

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.hostname === "api.resend.com") return json({ id: "e" });
  if (url.hostname !== "api-m.paypal.com") return json({ error: "unexpected" }, 404);
  const headers = new Headers(init?.headers);
  const method = init?.method ?? "GET";
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname === "/v2/checkout/orders" && method === "POST") {
    made += 1;
    const id = orderId(made);
    orders.set(id, { id, status: "PAYER_ACTION_REQUIRED" });
    return json({ id, status: "PAYER_ACTION_REQUIRED", links: [{ href: `https://www.paypal.com/checkoutnow?token=${id}`, rel: "payer-action" }] });
  }
  const capture = /^\/v2\/checkout\/orders\/([A-Z0-9]+)\/capture$/.exec(url.pathname)?.[1];
  if (capture && method === "POST") {
    const answer = captureWith(capture);
    if (answer.status < 300) orders.set(capture, answer.body);
    return json(answer.body, answer.status);
  }
  const read = /^\/v2\/checkout\/orders\/([A-Z0-9]+)$/.exec(url.pathname)?.[1];
  if (read && method === "GET") {
    if (assertedMerchant(headers) !== SELLER) return json({ name: "RESOURCE_NOT_FOUND" }, 404);
    return orders.has(read) ? json(orders.get(read)) : json({ name: "RESOURCE_NOT_FOUND" }, 404);
  }
  const cap = /^\/v2\/payments\/captures\/([A-Z0-9]+)$/.exec(url.pathname)?.[1];
  if (cap && method === "GET") {
    const held = captures.get(cap);
    const step = whileAnswering;
    whileAnswering = null;
    if (step) await step();
    // A capture is shown only to the account it was paid to.
    if (!held || assertedMerchant(headers) !== held.merchant) return json({ name: "RESOURCE_NOT_FOUND" }, 404);
    return json({ id: cap, status: held.status });
  }
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  process.env.RESEND_API_KEY = "re_test_paypal_part";
  delete process.env.PAYPAL_ENV;
  process.env.PAYPAL_PARTNER_CLIENT_ID = PARTNER_CLIENT;
  process.env.PAYPAL_PARTNER_SECRET = PARTNER_SECRET;
  process.env.PAYPAL_PARTNER_MERCHANT_ID = PARTNER;
  process.env.PAYPAL_BN_CODE = "NimbusLabs_SP";
  const OWNER = "owner@example.com";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  const added = await addProduct(OWNER, "Sourdough Guide", "", "49", null);
  if (!added.ok) throw new Error("no product");
  await setProductLink(OWNER, added.product.id, "https://example.com/guide");
  await setPayPalSeller(OWNER, SELLER);
  const store = (await storeForEmail(OWNER))!;
  const statsId = store.statsId!;
  const product = (await readListing(store, added.product.id))!;
  const refundedKey = `nl:ppsell:refunded:${statsId}`;
  const watchKey = `nl:ppsell:watch:${statsId}`;

  /** A sale paid and handed over; answers its order and its capture. */
  const sell = async (email: string) => {
    const opened = await openOrder(store, product, "https://marktmorgen.com", { digitalConsent: TEST_CONSENT });
    if (!opened.ok) throw new Error("no order");
    const order = orderId(made);
    captureWith = (id) => ({ status: 201, body: body(id, "COMPLETED", email) });
    const taken = await captureOrder(store, order);
    if (!taken.ok) throw new Error("not captured");
    await handOverPayPal(store, taken.paid);
    return { order, capture: `4D679366HH9087${order.slice(-2)}` };
  };
  const look = async (order: string) => {
    await redis.pipeline([["ZADD", watchKey, "0", order]]);
    return watchPayPal(store, Date.now() + 10_000, { handOver: async () => {}, dropStart: async () => {} });
  };
  const says = (capture: string, status: string) => captures.set(capture, { status, merchant: SELLER });
  const marks = async () => (await redis.pipeline([["ZRANGE", refundedKey, 0, -1]]))[0];
  const score = async (member: string) => Number((await redis.pipeline([["ZSCORE", refundedKey, member]]))[0]);

  /** The refunds as the earnings by month read them (lib/earnings-read.ts). */
  const earned = async () => {
    const lists = (await readEarningsLists(store, Date.now() - 30 * 86_400_000)).find((one) => one.source === "paypal")?.lists ?? [];
    const refunds = lists.find((one) => one.kind === "refund") as { events?: { cents: number }[]; complete?: boolean; reachedBack?: number | null } | undefined;
    return [refunds?.events?.map((event) => event.cents), refunds?.complete, refunds?.reachedBack];
  };

  const sale = await sell("buyer@example.com");
  part("Nothing refunded (control)");
  await look(sale.order);
  is("no refund, and the reading is complete", await readPayPalRefundsWithCoverage(statsId, 0), { rows: [], partial: false });

  part("Refunded in part");
  says(sale.capture, "PARTIALLY_REFUNDED");
  is("the purchase stays", (await look(sale.order)).revoked, 0);
  is("no amount is made up, and the reading is not complete", await readPayPalRefundsWithCoverage(statsId, 0), { rows: [], partial: true });
  is("the earnings by month read on: the mark has no amount, and is no refund in full", await earned(), [[], true, null]);
  is("a reading of the days after it is complete", (await readPayPalRefundsWithCoverage(statsId, Math.floor(Date.now() / 1000) + 60)).partial, false);
  await redis.pipeline([["ZADD", refundedKey, "1000", `part:${sale.order}`]]);
  await look(sale.order);
  is("seen again months later, when another part may have gone back: its day is the last look's", [await marks(), (await score(`part:${sale.order}`)) > Date.now() / 1000 - 60], [[`part:${sale.order}`], true]);
  is("so the last 90 days are not said to be complete", (await readPayPalRefundsWithCoverage(statsId, Math.floor(Date.now() / 1000) - 90 * 86_400)).partial, true);
  await redis.pipeline([["ZADD", watchKey, "0", sale.order]]);
  const plain = redis.pipeline.bind(redis);
  let asked = 0;
  const inside = redis.scriptCalls;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    asked += commands.filter((command) => command.some((value) => String(value).includes(sale.order) || String(value) === refundedKey || String(value) === watchKey)).length;
    return plain(commands);
  }) as typeof redis.pipeline;
  await watchPayPal(store, Date.now() + 10_000, { handOver: async () => {}, dropStart: async () => {} });
  redis.pipeline = plain;
  const most = PAYPAL_REFUND_WATCH.listReadsPerStoreRun + PAYPAL_REFUND_WATCH.ownCommandsPerOrderLook + PAYPAL_REFUND_KEPT.markCommandsPerRefundLookAtMost;
  is("a look costs what the watch's lines count, at the most", [asked + redis.scriptCalls - inside > 0, asked + redis.scriptCalls - inside <= most], [true, true]);
  is("still watched, for the rest may be refunded", (await redis.pipeline([["ZSCORE", watchKey, sale.order]]))[0] !== null, true);

  part("Then refunded in full");
  says(sale.capture, "REFUNDED");
  is("the purchase is taken back", (await look(sale.order)).revoked, 1);
  const full = await readPayPalRefundsWithCoverage(statsId, 0);
  is("the whole price, and the reading is complete", [full.rows.map((row) => [row.order, row.cents]), full.partial], [[[sale.order, 4900]], false]);

  is("the earnings by month read that refund, the mark still beside it", [await earned(), (await marks() as string[]).length], [[[4900], true, null], 2]);

  part("The same words among the sales are no mark: a sale that does not read");
  const sales = async () => {
    const lists = (await readEarningsLists(store, Date.now() - 30 * 86_400_000)).find((one) => one.source === "paypal")?.lists ?? [];
    const sold = lists.find((one) => one.kind === "sale") as { events?: { cents: number }[]; complete?: boolean } | undefined;
    return [sold?.events?.map((event) => event.cents), sold?.complete];
  };
  is("control: the sale is read", await sales(), [[4900], true]);
  await redis.pipeline([["ZADD", salesKey(statsId), "9999999999", `part:${sale.order}`]]);
  is("nothing older than it is known", await sales(), [[], false]);
  await redis.pipeline([["ZREM", salesKey(statsId), `part:${sale.order}`]]);

  part("More marks than one reading lists");
  const now = Math.floor(Date.now() / 1000);
  await redis.pipeline([["ZADD", refundedKey, ...Array.from({ length: PAYPAL_REFUNDS_READ }, (_, i) => [String(now + 100 + i), `part:MANYMARKS${String(i).padStart(4, "0")}`]).flat()]]);
  is("nothing older than the last one listed is known", await earned(), [[], false, (now + 100) * 1000]);
  const day = await score(sale.order);
  await redis.pipeline([["ZADD", refundedKey, String(now + 10_000), sale.order]]);
  is("with a refund in full beside them, that one is read, and nothing older than the last listed", await earned(), [[4900], false, (now + 101) * 1000]);
  await redis.pipeline([["ZADD", refundedKey, String(day), sale.order]]);
  await redis.pipeline([["ZREM", refundedKey, ...Array.from({ length: PAYPAL_REFUNDS_READ }, (_, i) => `part:MANYMARKS${String(i).padStart(4, "0")}`)]]);

  part("A name in the list that is neither an order nor a mark");
  for (const name of ["part:short", "not an order"]) {
    await redis.pipeline([["ZADD", refundedKey, String(now), name]]);
    const odd = await readPayPalRefundsWithCoverage(statsId, 0);
    is(`"${name}": the refund beside it is read, and the reading is not complete`, [odd.rows.map((row) => row.cents), odd.partial], [[4900], true]);
    await redis.pipeline([["ZREM", refundedKey, name]]);
  }
  is("control: without it, complete", (await readPayPalRefundsWithCoverage(statsId, 0)).partial, false);

  part("Seen longer ago than the sales are kept");
  const DAYS = 86_400, today = Math.floor(Date.now() / 1000);
  for (const [what, name] of [["a mark of a sale refunded in part", "part:OLDORDER00001"], ["a refund in full whose record is gone", "OLDORDER00002"]]) {
    const at = async (days: number) => {
      await redis.pipeline([["ZADD", refundedKey, today - days * DAYS, name]]);
      return (await readPayPalRefundsWithCoverage(statsId, 0)).partial;
    };
    is(`${what}: 399 days ago, not complete; 401 days ago, its sale is not among them any more, and complete`, [await at(399), await at(401)], [true, false]);
    await redis.pipeline([["ZREM", refundedKey, name]]);
  }
  const old = Array.from({ length: PAYPAL_REFUNDS_READ + 1 }, (_, i) => `part:OLDMARK${String(i).padStart(6, "0")}`);
  await redis.pipeline([["ZADD", refundedKey, ...old.flatMap((name) => [today - 401 * DAYS, name])]]);
  const beside = await readPayPalRefundsWithCoverage(statsId, 0);
  is("more of them than one reading lists: the refund seen since is still read, and the reading is complete", [beside.rows.map((row) => row.cents), beside.partial], [[4900], false]);
  await redis.pipeline([["ZREM", refundedKey, ...old]]);

  part("The mark could not be written");
  const other = await sell("other@example.com");
  says(other.capture, "PARTIALLY_REFUNDED");
  // Paid sixty days ago, when the watch itself looks once a day: an hour is the mark's own next try.
  const paidKey = `nl:ppsell:paid:${other.order}`;
  const record = JSON.parse(String((await redis.pipeline([["GET", paidKey]]))[0])) as { at: number };
  await redis.pipeline([["SET", paidKey, JSON.stringify({ ...record, at: record.at - 60 * 86_400 })]]);
  const real = redis.pipeline.bind(redis);
  const isMark = (commands: (string | number)[][]) => commands.some((command) => command[0] === "EVAL" && command.includes(`part:${other.order}`));
  redis.pipeline = (async (commands: (string | number)[][]) => (isMark(commands) ? [] : real(commands))) as typeof redis.pipeline;
  const before = Math.floor(Date.now() / 1000);
  await look(other.order);
  redis.pipeline = real;
  const next = Number((await redis.pipeline([["ZSCORE", watchKey, other.order]]))[0]);
  is("looked at again in an hour", next >= before + 3600 && next <= before + 3660, true);
  await look(other.order);
  is("and marked then", (await marks() as string[]).includes(`part:${other.order}`), true);
  is("marked, it is looked at in a day, as before", Number((await redis.pipeline([["ZSCORE", watchKey, other.order]]))[0]) > before + 80_000, true);
  is("one sale refunded in part beside one refunded in full: not complete", (await readPayPalRefundsWithCoverage(statsId, 0)).partial, true);

  part("The store is erased while PayPal answers");
  const last = await sell("last@example.com");
  says(last.capture, "PARTIALLY_REFUNDED");
  whileAnswering = async () => redis.pipeline([["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())], ["DEL", watchKey], ["DEL", refundedKey]]);
  await look(last.order);
  is("neither list is made again", [whileAnswering, redis.keys().filter((key) => key === refundedKey || key === watchKey)], [null, []]);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
