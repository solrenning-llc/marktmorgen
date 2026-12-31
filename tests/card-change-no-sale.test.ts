/**
 * A member who changes the card of a membership goes through a checkout of
 * Stripe's that only saves a card (mode "setup", lib/card-update.ts). It is
 * complete, says "no_payment_required", names the store, and has no amount and
 * no money. It is not a sale:
 *
 *   - webhooks (lib/webhooks.ts): it was read as a sale whose amount is
 *     missing, so it waited, and every sale, refund and cancellation after it
 *     waited behind it, for as long as an event waits;
 *   - the creator's notices (lib/sale-events.ts): a "New sale" with no amount;
 *   - the buyer's page in the studio (lib/buyer-profile.ts): a purchase of $0.
 *
 * Every kind of checkout that is a sale is still told, one brought to zero
 * included. Stand-ins for Stripe, Slack and the endpoint only.
 */
import { addEndpoint, recentMessages, setSendHooksForTests, watchStripe } from "@/lib/webhooks";
import { noteSales, type SaleRecord } from "@/lib/sale-events";
import { buyerProfile } from "@/lib/buyer-profile";
import { setChatAddress } from "@/lib/chat-summary";
import { claimHandle, ensureStatsId, setChatSales, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_card_change_stand_in";
process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
const OWNER = "card-change@example.com";
const HANDLE = "card-change-shop";
const ACCOUNT = "acct_CardChange01";
const MEMBER = "member@example.com";
const now = Math.floor(Date.now() / 1000);

type Row = Record<string, unknown> & { id: string };
let events: Record<string, unknown>[] = [];
let sessions: Row[] = [];
const posted: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "hooks.slack.com") {
    posted.push((JSON.parse(String(init?.body)) as { text: string }).text);
    return new Response("ok");
  }
  if (url.origin !== "https://api.stripe.com") throw new Error(`unexpected synthetic operation ${url}`);
  if (url.pathname === "/v1/events") {
    // Stripe lists newest first, and with an anchor only what is newer than it.
    const before = events.findIndex((event) => event.id === url.searchParams.get("ending_before"));
    return Response.json({ object: "list", data: before < 0 ? events : events.slice(0, before), has_more: false });
  }
  if (url.pathname === "/v1/checkout/sessions") return Response.json({ object: "list", data: sessions, has_more: false });
  if (url.pathname === "/v1/charges") return Response.json({ object: "list", data: [], has_more: false });
  return Response.json({ error: { type: "invalid_request_error", code: "resource_missing", message: "No such object" } }, { status: 404 });
}) as typeof fetch;
setSendHooksForTests({ fetch: { resolve: async () => [{ address: "127.0.0.1", family: 4 }] } });
let failed = 0;
const logged = console.error;
console.error = (...args: unknown[]) => {
  const first = String(args[0]);
  if (first.startsWith("a webhook delivery failed")) return;
  if (first.startsWith("OUR CODE FAILED on a Stripe event")) {
    failed += 1;
    return;
  }
  logged(...args);
};

const session = (id: string, change: Record<string, unknown> = {}): Row => ({
  id, object: "checkout.session", mode: "payment", status: "complete", payment_status: "paid", created: now - 600,
  amount_total: 4900, currency: "eur", total_details: { amount_discount: 0 }, customer: "cus_CardChange01", customer_email: null,
  customer_details: { email: MEMBER, name: "Pat Member" }, payment_intent: null, setup_intent: null, subscription: null,
  metadata: { store: HANDLE, product: "p_course", title: "Course", channel: "instagram" }, ...change,
});
/** As Stripe gives the page that lib/card-update.ts opens, once the card is saved. */
const cardChange = (id: string, change: Record<string, unknown> = {}): Row => session(id, {
  mode: "setup", payment_status: "no_payment_required", amount_total: null, currency: null, total_details: null, created: now - 300,
  setup_intent: "seti_CardChange01", metadata: { store: HANDLE, kind: "card", subscription: "sub_Member01" }, ...change,
});
/** `rows` in the order they happened, as Stripe lists their events: newest first. */
const happened = (rows: Row[]) => rows.map((row, at) => ({ id: `evt_${row.id.slice(3)}`, type: "checkout.session.completed", created: now - 500 + at, data: { object: row } })).reverse();

async function shop() {
  redis.clear();
  failed = 0;
  posted.length = 0;
  await claimHandle(OWNER, HANDLE, "Card Change", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  await setSubscription(OWNER, { customerId: "cus_CardChangePlan01", subscriptionId: "sub_CardChangePlan01", active: true, tier: "scale", cycle: "month", period: paidPeriod() });
  return (await storeForEmail(OWNER))!;
}
async function listening() {
  const store = await shop();
  is("an endpoint listens", (await addEndpoint(store, "https://hooks.example.net/in", ["sale.completed", "membership.started"])).ok, true);
  return store;
}
const said = async (store: Awaited<ReturnType<typeof shop>>, type: "sale.completed" | "membership.started" = "sale.completed") =>
  (await recentMessages(store, type, 20)).map((m) => (m.data as { checkout_session: string }).checkout_session).sort();
const kept = (store: Awaited<ReturnType<typeof shop>>, what: "anchor" | "wait") => redis.run(["GET", `nl:hooks:${what}:${store.statsId}`]);

async function main() {
  part("A sale, a card change, a sale");
  {
    const store = await listening();
    events = happened([session("cs_sale01"), cardChange("cs_card01"), session("cs_sale02")]);
    await watchStripe(Date.now() + 10_000);
    is("both sales are sent in the same run, the card change is not", await said(store), ["cs_sale01", "cs_sale02"]);
    is("nothing waits, and the last event is done with", [kept(store, "wait"), kept(store, "anchor")], [null, "evt_sale02"]);
    is("no failure of our code is said", failed, 0);
    events = [...happened([session("cs_sale03")]), ...events];
    await watchStripe(Date.now() + 10_000);
    is("the next run goes on from there", await said(store), ["cs_sale01", "cs_sale02", "cs_sale03"]);
  }

  part("A card change that a store already waits on is let go");
  {
    const store = await listening();
    events = happened([session("cs_sale01"), cardChange("cs_card01"), session("cs_sale02")]);
    await redis.pipeline([["SET", `nl:hooks:anchor:${store.statsId}`, "evt_sale01"], ["SET", `nl:hooks:wait:${store.statsId}`, `evt_card01|200|${now - 60_000}`]]);
    await watchStripe(Date.now() + 10_000);
    is("the sale behind it is sent, and the wait is over", [await said(store), kept(store, "wait")], [["cs_sale02"], null]);
  }

  part("Each kind of checkout on the creator's account");
  {
    const store = await listening();
    const free = { payment_status: "no_payment_required", amount_total: 0 };
    const member = { mode: "subscription", subscription: "sub_Member02" };
    events = happened([
      session("cs_single01"),
      session("cs_coded01", { ...free, total_details: { amount_discount: 4900 } }),
      session("cs_preorder01", { metadata: { store: HANDLE, product: "p_course", preorder: "yes" } }),
      session("cs_tip01", { metadata: { store: HANDLE, kind: "tip" } }),
      session("cs_plan01", { ...member, metadata: { store: HANDLE, product: "p_course", kind: "plan" } }),
      session("cs_club01", member),
      session("cs_trial01", { ...member, ...free, subscription: "sub_Member03", metadata: { store: HANDLE, product: "p_club", trial_days: "7" } }),
      cardChange("cs_card01"),
      cardChange("cs_card02", { currency: "eur", amount_total: 0 }),
      cardChange("cs_card03", { status: "expired", payment_status: "unpaid" }),
      session("cs_unpaid01", { payment_status: "unpaid" }),
      session("cs_elsewhere01", { metadata: { store: "another-shop" } }),
      session("cs_elsewhere02", { metadata: {}, amount_total: null, currency: null }),
      cardChange("cs_elsewhere03", { metadata: {} }),
      session("cs_last01"),
    ]);
    await watchStripe(Date.now() + 10_000);
    is("every sale is told, an order brought to zero, a trial and a tip included", await said(store),
      ["cs_club01", "cs_coded01", "cs_last01", "cs_plan01", "cs_preorder01", "cs_single01", "cs_tip01", "cs_trial01"]);
    is("a membership starts where one was started", await said(store, "membership.started"), ["cs_club01", "cs_trial01"]);
    is("nothing waits", [kept(store, "wait"), failed], [null, 0]);
  }

  part("A sale whose amount is missing still waits");
  {
    const store = await listening();
    events = happened([session("cs_sale01"), session("cs_bad01", { amount_total: null }), session("cs_sale02")]);
    await watchStripe(Date.now() + 10_000);
    is("it is not taken for a card change", [await said(store), String(kept(store, "wait")).split("|").slice(0, 2)], [["cs_sale01"], ["evt_bad01", "1"]]);
  }

  part("The creator's own notices");
  {
    await shop();
    let store = (await storeForEmail(OWNER))!;
    await setChatAddress(store.statsId!, "Card Change", "https://hooks.slack.com/services/T000/B000/abcdefghijklmnop", store);
    await setChatSales(OWNER, true);
    store = (await storeForEmail(OWNER))!;
    posted.length = 0;
    const coded = session("cs_coded01", { payment_status: "no_payment_required", amount_total: 0 });
    is("two sales are told", await noteSales(store, [session("cs_sale01"), cardChange("cs_card01"), coded] as SaleRecord[]), 2);
    is("no line of a sale for the card change", posted, ["New sale on Card Change: €49, Course (from Instagram)", "New sale on Card Change: €0, Course (from Instagram)"]);
    is("and it is not marked as told", redis.run(["EXISTS", "nl:sale:told:cs_card01"]), 0);
  }

  part("The member's page in the studio");
  {
    const store = await shop();
    sessions = [cardChange("cs_card01"), session("cs_sale01")];
    const profile = await buyerProfile(store, MEMBER);
    is("one purchase, not a second one of $0", profile.orders.map((o) => [o.reference, o.cents]), [["cs_sale01", 4900]]);
    is("the count and the day of the latest one are the purchase's", [profile.purchases, profile.lastAt], [1, now - 600]);
  }
  done();
}

void main();
