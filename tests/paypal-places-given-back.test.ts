/**
 * The places PayPal orders hold in a store's monthly figure (#3970). Opening one took a place and nothing gave it back:
 * orders opened and left unpaid, or never opened at PayPal at all, paused every sale of a small plan for 25 hours, and a
 * paid one was counted twice until its hour ended. Now a place comes back when PayPal opens no order, once a paid order
 * is counted, and, in a full store, from orders nobody came back for in half an hour.
 *
 * What matters as much is what is never given back or lost: a payment PayPal may hold, a paid order not yet counted, a
 * place twice. Synthetic; PayPal is a stand-in for fetch, and the return is the real route.
 */
import { NextRequest } from "next/server";
import { TEST_CONSENT } from "./digital-consent-fixture";
import { GET as paypalReturn } from "@/app/api/store/paypal/return/route";
import { readListing } from "@/lib/catalog";
import { ADMIT_ORDERS, ABANDONED_CLOSED_MOST, ABANDONED_EVERY_SECONDS, ABANDONED_SECONDS, admitOrders } from "@/lib/order-admission";
import { ORDERS_INCLUDED } from "@/lib/order-rules";
import { sweepPayPal } from "@/lib/paypal-delivery";
import { openOrder } from "@/lib/paypal-sales";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureStatsId, setPayPalSeller, setProductLink, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { orderDataBytes } from "@/lib/store-data-rules";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const LIMIT = ORDERS_INCLUDED.creator;
const OWNER = "full@example.com";
const SELLER = "7KNGBPH2U58GQ";
const HALF_HOUR = ABANDONED_SECONDS / 60;
let clock = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 20 * 60_000;
Date.now = () => clock;
const minutes = (n: number) => void (clock += n * 60_000);

type Command = (string | number)[];
/** How PayPal answers: to an order asked for, and to a payment asked for. */
let opening: "ok" | "refused" | "no page" = "ok";
let paying: "COMPLETED" | "PENDING" | "not approved" = "COMPLETED";
/** What PayPal says it took. */
let taken = "49.00";
let made = 0;
let captures = 0;
/** Requests for the store's open Stripe checkouts; every one of them fails. */
let listedAtStripe = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
  if (url.hostname === "api.resend.com") return json({ id: "e" });
  if (url.hostname === "api.stripe.com" && url.pathname === "/v1/checkout/sessions") {
    listedAtStripe += 1;
    return json({ error: { type: "api_error", message: "synthetic: Stripe is down" } }, 500);
  }
  if (url.hostname !== "api-m.paypal.com") return json({ object: "list", data: [], has_more: false });
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname === "/v2/checkout/orders" && init?.method === "POST") {
    if (opening === "refused") return json({ name: "UNPROCESSABLE_ENTITY" }, 422);
    const id = `5O190127TN3${String((made += 1)).padStart(6, "0")}`;
    return json({ id, status: "PAYER_ACTION_REQUIRED", links: opening === "no page" ? [] : [{ href: `https://www.paypal.com/checkoutnow?token=${id}`, rel: "payer-action" }] });
  }
  const order = /^\/v2\/checkout\/orders\/([A-Z0-9]+)(\/capture)?$/.exec(url.pathname);
  if (order) {
    if (order[2]) captures += 1;
    if (paying === "not approved") return json({ name: "UNPROCESSABLE_ENTITY", details: [{ issue: "ORDER_NOT_APPROVED" }] }, 422);
    return json({
      id: order[1],
      status: "COMPLETED",
      payer: { email_address: `buyer${order[1].slice(-4)}@example.com`, payer_id: "QYR5Z8XDVJNXQ" },
      purchase_units: [{ payee: { merchant_id: SELLER }, payments: { captures: [{ id: `3C679366HH9${order[1].slice(-6)}`, status: paying, amount: { currency_code: "USD", value: taken } }] } }],
    }, 201);
  }
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;

let store: Store;
let product = "";
async function freshStore(): Promise<void> {
  redis.clear();
  opening = "ok";
  paying = "COMPLETED";
  taken = "49.00";
  await claimHandle(OWNER, "fullstore", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_FullStore1", subscriptionId: "sub_FullStore1", active: true, tier: "creator", period: paidPeriod(clock) });
  const added = await addProduct(OWNER, "Sourdough Guide", "", "49", null);
  if (!added.ok) throw new Error("no product");
  product = added.product.id;
  await setProductLink(OWNER, product, "https://example.com/guide");
  await setPayPalSeller(OWNER, SELLER);
  store = (await storeForEmail(OWNER))!;
}
const press = async () => openOrder(store, (await readListing(store, product))!, "https://marktmorgen.com", { digitalConsent: TEST_CONSENT });
async function open(): Promise<string> {
  const opened = await press();
  if (!opened.ok) throw new Error(`not opened: ${opened.reason}`);
  return opened.order;
}
async function fill(count: number): Promise<string[]> {
  const orders: string[] = [];
  for (let i = 0; i < count; i += 1) orders.push(await open());
  return orders;
}
/** The buyer of `order` back from PayPal, through the real route: where they are sent. */
async function comesBack(order: string): Promise<string> {
  for (const key of redis.keys().filter((k) => k.startsWith("nl:rl:"))) redis.run(["DEL", key]);
  const answer = await paypalReturn(new NextRequest(`https://marktmorgen.com/api/store/paypal/return?store=${store.handle}&token=${order}`, { headers: { host: "marktmorgen.com", "x-forwarded-for": "198.51.100.7" } }));
  const to = new URL(answer.headers.get("location")!);
  return to.searchParams.get("status") ?? to.pathname.split("/").pop()!;
}
const buyer = async () => {
  const admitted = await admitOrders(store, 1, clock);
  return admitted.ok ? "admitted" : admitted.reason;
};
const sums = (bytes: boolean) => redis.keys().filter((k) => k.startsWith("nl:orders:open:") && k.endsWith(":b") === bytes).flatMap((k) => redis.run(["HVALS", k]) as string[]).reduce((sum, v) => sum + Number(v), 0);
/** The places held now, and that their room is held with them. */
const held = () => (sums(true) === sums(false) * orderDataBytes(1) ? sums(false) : `${sums(false)} places and ${sums(true)} bytes`);
const listed = () => redis.run(["ZCARD", `nl:ppsell:places:${store.statsId}`]);
const has = (key: string) => redis.keys().includes(key);
/** Runs `work` with `then` run before (or an answer lost after) the first step that holds a command `match` picks. */
async function around(match: (c: Command) => boolean, when: "before" | "refused" | "refused each time" | "lost", then: () => unknown, work: () => Promise<unknown>): Promise<unknown> {
  const real = redis.pipeline;
  let met = false;
  redis.pipeline = (async (commands: Command[]) => {
    if ((met && when !== "refused each time") || !commands.some(match)) return real.call(redis, commands);
    met = true;
    if (when.startsWith("refused")) throw new Error("synthetic: no answer");
    await then();
    const replies = await real.call(redis, commands);
    if (when === "lost") throw new Error("synthetic: the answer was lost");
    return replies;
  }) as typeof redis.pipeline;
  try {
    const result = await work();
    if (!met) throw new Error("the step was never sent");
    return result;
  } finally {
    redis.pipeline = real;
  }
}
const none = () => {};
const keepsOrder = (c: Command) => c[0] === "SET" && String(c[1]).startsWith("nl:ppsell:o:");
const counts = (c: Command) => String(c[1]).startsWith("-- marktmorgen:orders-count:");
const lets = (c: Command) => String(c[1]).startsWith("-- marktmorgen:paypal-let-go:");

async function main(): Promise<void> {
  console.error = () => {};
  process.env.RESEND_API_KEY = "re_test_paypal_sales";
  delete process.env.PAYPAL_ENV;
  process.env.PAYPAL_PARTNER_CLIENT_ID = "AZpartnerClientId0123456789";
  process.env.PAYPAL_PARTNER_SECRET = "EPpartnerSecret0123456789";
  process.env.PAYPAL_PARTNER_MERCHANT_ID = "PARTNERMERCH01";
  process.env.PAYPAL_BN_CODE = "NimbusLabs_SP";

  part("Was RED: every place held by PayPal orders left unpaid for over half an hour");
  {
    await freshStore();
    const orders = await fill(LIMIT);
    is("the store is full", [await buyer(), held(), listed()], ["paused", LIMIT, LIMIT]);
    minutes(HALF_HOUR + 1);
    is("the next buyer is admitted, and only as many places as were freed came back", [await buyer(), held()], ["admitted", LIMIT - ABANDONED_CLOSED_MOST + 1]);
    is("the oldest were let go of, and the others left alone", [has(`nl:ppsell:o:${orders[0]}`), has(`nl:ppsell:o:${orders[ABANDONED_CLOSED_MOST - 1]}`), has(`nl:ppsell:o:${orders[ABANDONED_CLOSED_MOST]}`), listed()], [false, false, true, LIMIT - ABANDONED_CLOSED_MOST]);
    captures = 0;
    is("a buyer who comes back to one is told nothing was charged, and PayPal is not asked to take it", [await comesBack(orders[0]), captures], ["paypal-declined", 0]);
    is("one who comes back to an order left alone pays as before", [await comesBack(orders.at(-1)!), captures], ["thanks", 1]);
    let more = 0;
    while ((await buyer()) === "admitted") more += 1;
    is("and the store stops at its figure again: what is held and the order paid", held(), LIMIT - 1);
    clock += ABANDONED_EVERY_SECONDS * 1000 + 1000;
    is("a minute later more are let go of", [more > 0, await buyer()], [true, "admitted"]);
  }

  part("Orders opened within the half hour are somebody's");
  {
    await freshStore();
    await fill(LIMIT);
    minutes(HALF_HOUR - 1);
    is("paused, and every order kept", [await buyer(), held(), listed()], ["paused", LIMIT, LIMIT]);
  }

  part("Never one PayPal may hold a payment for, nor one paid and not counted");
  {
    await freshStore();
    paying = "PENDING";
    const waiting = await open();
    is("PayPal still holds the first one's payment", await comesBack(waiting), "thanks");
    paying = "COMPLETED";
    const uncounted = await open();
    is("the second is paid, and counting it was not confirmed", await around(counts, "refused each time", none, () => comesBack(uncounted)).catch(String), "thanks");
    is("its place is still held", [held(), listed()], [2, 2]);
    paying = "not approved";
    const refused = await open();
    is("PayPal refused the third for certain", await comesBack(refused), "paypal-declined");
    await fill(LIMIT - 3);
    minutes(HALF_HOUR + 1);
    is("the next buyer is admitted", await buyer(), "admitted");
    is("the first two are kept; the refused one was let go of", [waiting, uncounted, refused].map((o) => has(`nl:ppsell:o:${o}`)), [true, true, false]);
  }

  part("Money PayPal took for another amount: never let go of, nor its buyer told that nothing was charged");
  for (const when of ["said at once", "said to the sweep"] as const) {
    await freshStore();
    const order = await open();
    if (when === "said at once") taken = "48.00";
    else paying = "PENDING";
    is(`${when}: the buyer comes back`, (await comesBack(order)) === "paypal-declined", false);
    if (when === "said to the sweep") {
      paying = "COMPLETED";
      taken = "48.00";
      minutes(120);
    }
    await sweepPayPal(store, clock + 10_000).catch(none);
    is("its place goes back, once", [held(), listed()], [0, 0]);
    await fill(LIMIT);
    minutes(HALF_HOUR + 1);
    is("a full store lets go of the others, and its buyer is not told that nothing was charged", [await buyer(), has(`nl:ppsell:o:${order}`), (await comesBack(order)) === "paypal-declined"], ["admitted", true, false]);
  }

  part("Twenty of those, all older, do not hide the unpaid ones behind them");
  for (const kind of ["held by PayPal", "paid and not counted"] as const) {
    await freshStore();
    paying = kind === "held by PayPal" ? "PENDING" : "COMPLETED";
    const old = await fill(ABANDONED_CLOSED_MOST);
    const back = async () => {
      for (const order of old) await comesBack(order);
    };
    await (kind === "held by PayPal" ? back() : around(counts, "refused each time", none, back));
    minutes(1);
    await fill(LIMIT - (sums(false) as number));
    minutes(HALF_HOUR + 1);
    is(`${kind}: the next buyer is admitted, and all of them are kept`, [await buyer(), old.filter((order) => has(`nl:ppsell:o:${order}`)).length], ["admitted", ABANDONED_CLOSED_MOST]);
  }

  part("A buyer back at the very moment their order is let go of");
  {
    await freshStore();
    const [first] = await fill(LIMIT);
    minutes(HALF_HOUR + 1);
    captures = 0;
    let told: string | undefined;
    await around(lets, "before", async () => (told = await comesBack(first)), buyer);
    is("before it: they pay, once", [told, captures, has(`nl:ppsell:paid:${first}`)], ["thanks", 1, true]);

    await freshStore();
    const [other] = await fill(LIMIT);
    minutes(HALF_HOUR + 1);
    captures = 0;
    let next: string | undefined;
    const back = await around((c) => c[0] === "ZADD" && String(c[1]).startsWith("nl:ppsell:pending:"), "before", async () => (next = await buyer()), () => comesBack(other));
    is("after it: told nothing was charged, and PayPal is not asked", [back, next, captures], ["paypal-declined", "admitted", 0]);
  }

  part("A paid order is counted once: its place goes back, however often it is handed over");
  {
    await freshStore();
    const [paid] = await fill(3);
    await comesBack(paid);
    is("two of the three are still held", [held(), listed()], [2, 2]);
    await comesBack(paid);
    minutes(120);
    await sweepPayPal(store, clock + 10_000).catch(none);
    is("and still two after it is handed over again", [held(), listed()], [2, 2]);
  }

  part("Two hand-overs at once: the one that finds the place already taken gives none back");
  {
    await freshStore();
    const [paid] = await fill(3);
    const real = redis.pipeline;
    redis.pipeline = (async (commands: Command[]) => {
      const replies = await real.call(redis, commands);
      return commands[0][0] === "ZSCORE" && String(commands[0][1]).startsWith("nl:ppsell:places:") ? [replies[0], 0] : replies;
    }) as typeof redis.pipeline;
    await comesBack(paid);
    redis.pipeline = real;
    is("three are still held: the other one gives it back", held(), 3);
  }

  part("A buyer deleted from the store right after paying");
  for (const [what, refused, left] of [["counted: the place goes back", false, 1], ["the count not confirmed: it stays held", true, 2]] as const) {
    await freshStore();
    const [paid] = await fill(2);
    const erase = () => erasePerson(store, `buyer${paid.slice(-4)}@example.com`, { kind: "person" });
    const back = () => around((c) => c[0] === "HGET" && String(c[1]).startsWith("nl:erased:"), "before", erase, () => comesBack(paid));
    await (refused ? around(counts, "refused each time", none, back) : back());
    is(what, held(), left);
  }

  part("No order at PayPal, no place held");
  {
    await freshStore();
    for (const answer of ["refused", "no page"] as const) {
      opening = answer;
      for (let i = 0; i < 5; i += 1) await press();
      is(`${answer}: nothing is held`, [(await press()).ok, held(), listed()], [false, 0, 0]);
    }
    opening = "ok";
    is("the order could not be kept here: nothing is held", [((await around(keepsOrder, "refused", none, press)) as { ok: boolean }).ok, held()], [false, 0]);
    is("kept, its answer lost: let go of, and its place given back once", [((await around(keepsOrder, "lost", none, press)) as { ok: boolean }).ok, held(), listed()], [false, 0, 0]);
    await open();
    const twice = await around(keepsOrder, "lost", none, () => around(lets, "refused", none, press));
    is("not known to be let go of: its place stays held", [(twice as { ok: boolean }).ok, held()], [false, 2]);
  }

  part("What does not read gives nothing back");
  for (const [name, match] of [["the list of places", (c: Command) => c[0] === "ZRANGEBYSCORE" && String(c[1]).startsWith("nl:ppsell:places:")], ["what PayPal holds", (c: Command) => c[0] === "ZMSCORE" && String(c[1]).startsWith("nl:ppsell:pending:")], ["the step that lets go", lets]] as const) {
    await freshStore();
    await fill(LIMIT);
    minutes(HALF_HOUR + 1);
    is(`${name}: paused, every place held`, [await around(match, "refused", none, buyer), held()], ["paused", LIMIT]);
  }

  part("A buyer who needs more places than PayPal's orders give back is still let in when that leaves room");
  {
    process.env.STRIPE_SECRET_KEY = "sk_test_full_store_stand_in";
    const again = async (n: number) => {
      const admitted = await admitOrders(store, n, clock);
      return admitted.ok ? "admitted" : admitted.reason;
    };
    const nearlyFull = async () => {
      await freshStore();
      await setStripeAccount(OWNER, "acct_1TestPlacesBack", true);
      store = (await storeForEmail(OWNER))!;
      await fill(1);
      minutes(HALF_HOUR + 1);
      await fill(LIMIT - 2);
      listedAtStripe = 0;
    };
    await nearlyFull();
    is("one place free and one given back make the two they need, and no checkout at Stripe is looked for", [held(), await again(2), listedAtStripe, held()], [LIMIT - 1, "admitted", 0, LIMIT]);
    await nearlyFull();
    is("where they do not, Stripe is asked, and a failure there leaves the store paused with the place still given back", [await again(3), listedAtStripe > 0, held()], ["paused", true, LIMIT - 2]);
    await nearlyFull();
    let asks = 0;
    const second = (c: Command) => c[0] === "EVAL" && c[1] === ADMIT_ORDERS && (asks += 1) === 2;
    is("the second asking's answer lost: never said as paused, and Stripe is not asked", [await around(second, "lost", none, () => again(2)), listedAtStripe], ["unavailable", 0]);
  }

  part("Each order opened drops those of over two days ago, and an hour out of the window frees nothing twice");
  {
    await freshStore();
    await fill(3);
    minutes(30 * 60);
    await open();
    minutes(30 * 60);
    await setSubscription(OWNER, { customerId: "cus_FullStore1", subscriptionId: "sub_FullStore1", active: true, tier: "creator", period: paidPeriod(clock) });
    store = (await storeForEmail(OWNER))!;
    await open();
    is("those of over two days ago are not listed", listed(), 2);
  }

  done();
}
void main();
