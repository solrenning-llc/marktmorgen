/**
 * The price a member is moved onto when they switch plans is made on the creator's Stripe account, and kept only while
 * the store is live. As the yearly price did (#5158), it was handed on whatever that answer was: a store whose erasure
 * began meanwhile still asked Stripe for a preview, or moved the member's subscription and charged it. Now neither
 * happens for a store that is gone, nor for one whose state could not be read. A live store still switches.
 * Every service and identifier here is a local synthetic stand-in.
 */
import { previewSwitch, switchTier, tierPrice } from "@/lib/tier-switch";
import { requestManageLink } from "@/lib/membership-manage";
import { ERASING_KEY, addProduct, claimHandle, ensureListId, ensureStatsId, erasingField, setProductLink, setStoreTiers, setStripeAccount, setSubscription, storeForEmail, storeRef, type Store } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { TEST_CONSENT } from "./digital-consent-fixture";
import { skipWaits } from "./skip-waits";
skipWaits(["takeLock", "paced"]);

process.env.STRIPE_SECRET_KEY = "sk_test_tier_price_gone";
process.env.RESEND_API_KEY = "re_test_tiers_only";

const OWNER = "gone-owner@example.com";
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const mails: { text: string }[] = [];
const calls: { method: string; path: string; body: URLSearchParams }[] = [];
let product = "";
/** What the next price POST does while Stripe is working on it, before it answers. */
let duringPrice: () => Promise<void> = async () => {};

const member = () => ({
  id: "sub_Gone00000001",
  status: "active",
  customer: { id: "cus_Gone000001", email: "gone@example.com" },
  created: NOW - 90 * DAY,
  start_date: NOW - 90 * DAY,
  trial_end: null,
  discount: null,
  discounts: [],
  pause_collection: null,
  metadata: { store: "gonehouse", product },
  items: { data: [{ id: "si_Gone00000001", quantity: 1, current_period_end: NOW + 10 * DAY, price: { unit_amount: 2000, currency: "usd", metadata: {}, recurring: { interval: "month", interval_count: 1 } } }] },
});

let made = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown) => new Response(JSON.stringify(v));
  if (url.hostname === "api.resend.com") {
    mails.push(JSON.parse(String(init?.body)));
    return json({ id: `email_${mails.length}` });
  }
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const body = new URLSearchParams(init?.body ? String(init.body) : "");
  calls.push({ method, path, body });
  if (method === "GET" && path === "/customers") return json({ data: [{ id: "cus_Gone000001", created: 1 }], has_more: false });
  if (method === "GET" && path === "/customers/cus_Gone000001") return json({ id: "cus_Gone000001", email: "gone@example.com" });
  if (method === "GET" && path === "/subscriptions") {
    const row = member();
    return json({ object: "list", data: url.searchParams.get("customer") ? [{ ...row, customer: row.customer.id }] : [row], has_more: false });
  }
  if (method === "POST" && path === "/prices") {
    await duringPrice();
    made += 1;
    return json({ id: `price_GoneTier${String(made).padStart(4, "0")}` });
  }
  if (method === "POST" && path === "/invoices/create_preview") {
    const at = Number(body.get("subscription_details[proration_date]"));
    return json({
      currency: "usd",
      starting_balance: 0,
      lines: {
        object: "list",
        has_more: false,
        data: [
          { amount: -667, parent: { subscription_item_details: { proration: true } }, period: { start: at } },
          { amount: 20000, parent: { subscription_item_details: { proration: false } }, period: { start: at } },
        ],
      },
    });
  }
  if (method === "POST" && path === "/subscriptions/sub_Gone00000001") {
    if (body.get("items[0][price]")) {
      return json({ id: "sub_Gone00000001", pending_update: null, items: { data: [{ id: "si_Gone00000001", price: { id: body.get("items[0][price]") } }] }, metadata: body.get("metadata[dc]") ? { dc: body.get("metadata[dc]") } : {}, latest_invoice: { id: "in_Gone0001", status: "paid", total: 19333, amount_paid: 19333, currency: "usd" } });
    }
    return json({ id: "sub_Gone00000001" });
  }
  return json({ object: "list", data: [], has_more: false });
}) as typeof fetch;

/** The store's erasure begun, as closeStoreRecord's first step leaves it: its erasing mark set. */
async function beginErasure(store: Store): Promise<void> {
  await redis.pipeline([["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]]);
}
async function endErasure(store: Store): Promise<void> {
  await redis.pipeline([["HDEL", ERASING_KEY, await erasingField(storeRef(store))]]);
}

/** Calls that touch the member's subscription or ask Stripe what it would charge. */
const touched = (from: number) => calls.slice(from).filter((c) => c.method === "POST" && (c.path === "/invoices/create_preview" || c.path.startsWith("/subscriptions/"))).map((c) => c.path);
const kept = () => redis.keys().filter((key) => key.startsWith("nl:tier:price:"));

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "gonehouse", "Gone House", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestGoneHse", true);
  await setSubscription(OWNER, { customerId: "cus_Owner0Gone1", subscriptionId: "sub_Owner0Gone1", active: true, period: paidPeriod() });
  const monthly = { interval: "month" as const, trialDays: 0, payments: 0 };
  const basic = await addProduct(OWNER, "Basic", "", "20", monthly);
  const pro = await addProduct(OWNER, "Pro", "", "200", monthly);
  if (!basic.ok || !pro.ok) throw new Error("no products");
  product = basic.product.id;
  await setProductLink(OWNER, basic.product.id, "https://example.com/basic");
  await setProductLink(OWNER, pro.product.id, "https://example.com/pro");
  await setStoreTiers(OWNER, [basic.product.id, pro.product.id]);
  const store = (await storeForEmail(OWNER))!;
  const sent = await requestManageLink({ store, email: "gone@example.com", ip: "203.0.113.9", origin: "https://marktmorgen.com" });
  const token = /token=([0-9a-f]{64})/.exec(mails.at(-1)?.text ?? "")?.[1] ?? "";
  is("(control) the member has their link", [sent, token.length], ["sent", 64]);

  part("tierPrice: Stripe answers after the store's erasure began");
  duringPrice = () => beginErasure(store);
  const direct = await tierPrice(store, pro.product).then((id) => `returned ${id}`, (error: unknown) => ((error as Error)?.name === "PriceStoreGoneError" ? "gone" : `threw: ${String(error)}`));
  is("it says the store is gone, never hands the price on", direct, "gone");
  is("and keeps no price", kept(), []);
  await endErasure(store);

  part("previewSwitch: no preview of a charge for a store being erased");
  duringPrice = () => beginErasure(store);
  let from = calls.length;
  const preview = await previewSwitch(store, token, "sub_Gone00000001", pro.product.id);
  is("answers gone", preview.ok ? "ok" : preview.reason, "gone");
  is("Stripe is asked for no invoice preview", touched(from), []);
  is("and no price is kept", kept(), []);
  await endErasure(store);

  part("switchTier: the member's subscription is never moved nor charged");
  duringPrice = () => beginErasure(store);
  from = calls.length;
  const moved = await switchTier(store, token, "sub_Gone00000001", pro.product.id, Math.floor(Date.now() / 1000), TEST_CONSENT);
  is("answers gone", moved, { ok: false, reason: "gone" });
  is("nothing sent to the member's subscription", touched(from), []);
  is("and no price is kept", kept(), []);
  await endErasure(store);

  part("tierPrice: the store's live check answers neither kept nor gone");
  {
    const real = redis.pipeline.bind(redis);
    redis.pipeline = (async (batch: (string | number)[][]) => {
      if (batch.length === 1 && batch[0][0] === "EVAL" && String(batch[0][1]).includes("marktmorgen:store-cache-live")) return [-2];
      return real(batch);
    }) as typeof redis.pipeline;
    duringPrice = async () => {};
    const unknown = await tierPrice(store, pro.product).then((id) => `returned ${id}`, (error: unknown) => ((error as Error)?.name === "PriceStoreUnknownError" ? "unknown" : `threw: ${String(error)}`));
    is("it never hands the price on when liveness is unknown", unknown, "unknown");
    from = calls.length;
    const previewUnknown = await previewSwitch(store, token, "sub_Gone00000001", pro.product.id);
    is("the preview answers error (try again)", previewUnknown.ok ? "ok" : previewUnknown.reason, "error");
    is("Stripe is asked for no invoice preview", touched(from), []);
    from = calls.length;
    is("the move answers error", await switchTier(store, token, "sub_Gone00000001", pro.product.id, Math.floor(Date.now() / 1000), TEST_CONSENT), { ok: false, reason: "error" });
    is("nothing sent to the member's subscription", touched(from), []);
    is("and no price is kept", kept(), []);
    redis.pipeline = real;
  }

  part("A live store still previews and moves");
  duringPrice = async () => {};
  const live = await previewSwitch(store, token, "sub_Gone00000001", pro.product.id);
  if (!live.ok) throw new Error(`no preview: ${live.reason}`);
  is("the new plan, less what is left of the old one", live.preview.due, 19333);
  is("its price kept once", kept().length, 1);
  from = calls.length;
  is("moved", await switchTier(store, token, "sub_Gone00000001", pro.product.id, live.preview.at, TEST_CONSENT), { ok: true, title: "Pro" });
  is("on the kept price, no new one made", calls.slice(from).filter((c) => c.path === "/prices").length, 0);

  done();
}

void main();
