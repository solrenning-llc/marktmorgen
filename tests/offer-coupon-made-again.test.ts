/**
 * An introductory price, a member's price and a country's price each take a coupon off on the creator's own Stripe
 * account, made once and noted here with no end. The creator deleting that coupon in the Stripe dashboard left the note,
 * so every later checkout of the offer was refused (#4377, Codex X8). The refused checkout now makes the same coupon
 * again, once, and opens at the price the buyer was shown; it never opens at the full price.
 *
 * Checked against a stand-in for Stripe; nothing real is reached.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { addProduct, claimHandle, ensureStatsId, setFair, setProductIntro, setProductExtras, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readProduct } from "@/lib/catalog";
import { stockLeft, withStockHold } from "@/lib/stock";
import { createCheckout } from "@/lib/store-checkout";
import { StripeError } from "@/lib/stripe-account";
import { COUPON_TRY_COMMANDS, COUPON_TRY_REQUEST_UNITS, wasBeforeCheckout } from "@/lib/coupon-terms";
import { storeIsLive } from "@/lib/store-live-cache";
import { ERASING_KEY, erasingField, ownerKey, storeRef } from "@/lib/store";
import { givePublicRequests, holdPublicRequests } from "@/lib/traffic";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const OWNER = "offer-coupon@example.com";
const ACCOUNT = "acct_1TestOffrCoupon";
/** The coupons the creator's account holds, by id, as they were made. */
const live = new Map<string, URLSearchParams>();
let made: string[] = [];
let sent: URLSearchParams[] = [];
let customers = 0;
/** What Stripe says of a coupon it does not have. */
let missing: (id: string) => { status: number; code?: string; message: string };
let refuseMaking = false;
let refuseCustomer = false;
let deleteAtOnce = false;
/** What happens to the store while Stripe is asked for a coupon. */
let meanwhile = () => {};
const noSuch = (id: string) => ({ status: 400, code: "resource_missing", message: `No such coupon: '${id}'` });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  const body = new URLSearchParams(String(init?.body ?? ""));
  if (path === "/checkout/sessions" && method === "POST") {
    sent.push(body);
    const coupon = body.get("discounts[0][coupon]");
    if (coupon && !live.has(coupon)) {
      const { status, code, message } = missing(coupon);
      return answer({ error: { type: "invalid_request_error", code, message, param: "discounts[0][coupon]" } }, status);
    }
    return answer({ id: `cs_test_${"o".repeat(24)}`, url: "https://checkout.stripe.com/c/pay/test" });
  }
  if (path === "/coupons" && method === "POST") {
    meanwhile();
    const id = body.get("id") ?? "";
    if (refuseMaking) return answer({ error: { type: "api_error", message: "synthetic refusal" } }, 500);
    if (live.has(id)) return answer({ error: { code: "resource_already_exists", message: "Coupon already exists." } }, 400);
    made.push(id);
    if (!deleteAtOnce) live.set(id, body);
    return answer({ id });
  }
  if (path === "/customers" && method === "POST") {
    customers += 1;
    if (refuseCustomer) return answer({ error: { type: "api_error", message: "synthetic outage" } }, 500);
    return answer({ id: "cus_OfferCoupon01", email: body.get("email") });
  }
  if (method === "GET") return answer({ object: "list", data: [], has_more: false });
  return answer({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_offer_coupon_only_a_stand_in";
  await claimHandle(OWNER, "offercoupon", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  await setSubscription(OWNER, { customerId: "cus_OfferOwner1", subscriptionId: "sub_OfferOwner1", active: true, period: paidPeriod() });
  const club = await addProduct(OWNER, "Supper Club", "", "20", { interval: "month", trialDays: 0, payments: 0 });
  const planner = await addProduct(OWNER, "Planner", "", "50", null);
  if (!club.ok || !planner.ok) throw new Error("no product");
  await setProductLink(OWNER, club.product.id, "https://example.com/club");
  await setProductLink(OWNER, planner.product.id, "https://example.com/planner");
  await setProductIntro(OWNER, club.product.id, { cents: 500, count: 3 });
  await setFair(OWNER, { on: true, auto: true, maxOff: 50, levels: { MX: 30 } });
  const open = async (product: string, more: Parameters<typeof createCheckout>[4]) => {
    made = [];
    sent = [];
    customers = 0;
    const store = (await storeForEmail(OWNER))!;
    const log = console.error;
    console.error = () => {};
    try {
      const { url } = await createCheckout(store, (await readProduct(store, product))!, "https://marktmorgen.com", "", { ...more, digitalConsent: TEST_CONSENT });
      return url ? "opened" : "no address";
    } catch {
      return "refused";
    } finally {
      console.error = log;
    }
  };
  const cases = [
    { name: "an introductory price", product: club.product.id, more: {}, id: "mm_intro_usd_1500_3", note: `nl:intro:c:${ACCOUNT}:mm_intro_usd_1500_3`, says: "metadata[intro]" },
    { name: "a country's price", product: planner.product.id, more: { country: "MX" }, id: "mm_fair_30", note: `nl:fair:c:${ACCOUNT}:30`, says: "metadata[fair]" },
    { name: "a member's price", product: planner.product.id, more: { member: { percent: 20, email: "member@example.com" } }, id: "mm_member_20", note: `nl:member:c:${ACCOUNT}:20`, says: "metadata[member]" },
  ] as const;
  for (const c of cases) {
    part(`${c.name}: made once, and used again`);
    missing = noSuch;
    is("the first checkout makes the coupon", [await open(c.product, c.more), made, sent.length], ["opened", [c.id], 1]);
    const whole = String(live.get(c.id));
    is("the next one uses it", [await open(c.product, c.more), made, sent.length], ["opened", [], 1]);

    part(`Was RED: ${c.name}, its coupon deleted in the Stripe dashboard`);
    live.delete(c.id);
    is("the checkout still opens, with the coupon made again once", [await open(c.product, c.more), made, sent.length], ["opened", [c.id], 2]);
    is("the same coupon, taking off what it did", String(live.get(c.id)), whole);
    is("no request ever left the discount out, and the order says the offer", sent.map((body) => [body.get("discounts[0][coupon]"), body.has(c.says)]), [[c.id, true], [c.id, true]]);
    is("the same request twice", String(sent[0]) === String(sent[1]), true);
    is("a member's customer is not made twice", customers <= 1, true);
    is("the one after uses it as before", [await open(c.product, c.more), made, sent.length], ["opened", [], 1]);

    part(`${c.name}: never at the full price`);
    live.delete(c.id);
    refuseMaking = true;
    is("not made again: no checkout", [await open(c.product, c.more), sent.length], ["refused", 1]);
    refuseMaking = false;
    deleteAtOnce = true;
    is("made and gone again: tried once, then no checkout", [await open(c.product, c.more), made, sent.length], ["refused", [c.id], 2]);
    deleteAtOnce = false;
    for (const [what, answer] of [
      ["another coupon", { status: 400, code: "resource_missing", message: "No such coupon: 'mm_other_1'" }],
      ["something else missing", { status: 400, code: "resource_missing", message: `No such price: '${c.id}'` }],
      ["no code", { status: 400, message: `No such coupon: '${c.id}'` }],
      ["Stripe failing with those very words, which proves nothing", { status: 500, code: "resource_missing", message: `No such coupon: '${c.id}'` }],
      ["Stripe down", { status: 500, code: "api_error", message: "synthetic outage" }],
    ] as const) {
      missing = () => answer;
      is(`${what}: nothing is made on it, and no checkout opens`, [await open(c.product, c.more), made, sent.length], ["refused", [], 1]);
    }
    missing = noSuch;
    is("then made again", [await open(c.product, c.more), made], ["opened", [c.id]]);

    part(`${c.name}: a coupon that cannot be used, before any checkout is asked for`);
    const held = () => redis.keys().filter((key) => key.startsWith("nl:orders:open:")).sort().map((key) => JSON.stringify(redis.run(["HGETALL", key])));
    const before = held();
    redis.run(["SET", c.note, "1"]);
    is("one that is there and is not ours: refused, and nothing asked", [await open(c.product, c.more), sent.length], ["refused", 0]);
    is("the place among the month's orders, and its room, went back", held(), before);
    redis.run(["SET", c.note, "2"]);
    is("control: an open checkout holds one", [await open(c.product, c.more), String(held()) === String(before)], ["opened", false]);

    part(`${c.name}, noted before December 2026, while Stripe gives no answer about coupons`);
    is("control: it is noted as ours", redis.run(["GET", c.note]), "2");
    redis.run(["SET", c.note, "1"]);
    refuseMaking = true;
    is("the checkout opens with the coupon, at the offer's price", [await open(c.product, c.more), sent.map((body) => body.get("discounts[0][coupon]"))], ["opened", [c.id]]);
    live.delete(c.id);
    is("the coupon deleted too: no checkout, never the full price", [await open(c.product, c.more), sent.map((body) => body.get("discounts[0][coupon]"))], ["refused", [c.id]]);
    refuseMaking = false;
    is("Stripe answers again: made, used and noted", [await open(c.product, c.more), made, redis.run(["GET", c.note])], ["opened", [c.id], "2"]);
  }

  part("What goes back is what was taken: four places for a group of three, the bytes of two products with a box checked");
  const box = await addProduct(OWNER, "Shopping list", "", "10", null);
  if (!box.ok) throw new Error("no product");
  await setProductLink(OWNER, box.product.id, "https://example.com/list");
  const boxed = await setProductExtras(OWNER, planner.product.id, { bump: { productId: box.product.id, priceCents: 500, pitch: "Add it." }, slot: 0 });
  is("the box is on the product", boxed.ok, true);
  const places = () => redis.keys().filter((key) => key.startsWith("nl:orders:open:")).sort().map((key) => JSON.stringify(redis.run(["HGETALL", key])));
  const fairNote = `nl:fair:c:${ACCOUNT}:30`;
  const seen = new Set<string>();
  for (const [what, more] of [
    ["a group of three", { country: "MX", group: { id: `grp_${"a".repeat(24)}`, people: 3 } }],
    ["a box checked", { country: "MX", bumps: ["yes"] }],
  ] as const) {
    const start = places();
    redis.run(["SET", fairNote, "1"]);
    is(`${what}: the coupon is not ours, nothing asked, and the count and the bytes are as before`, [await open(planner.product.id, more as never), sent.length, places()], ["refused", 0, start]);
    redis.run(["SET", fairNote, "2"]);
    is(`${what}: control, an open checkout holds them`, [await open(planner.product.id, more as never), String(places()) === String(start)], ["opened", false]);
    seen.add(String(places()));
  }
  is("control: the two hold different counts", seen.size, 2);
  await setProductExtras(OWNER, planner.product.id, { bump: null, slot: 0 });

  part("The member's customer not made at Stripe: no checkout was asked for, so the place goes back");
  const early = places();
  refuseCustomer = true;
  is("refused, nothing asked, and the count as before", [await open(planner.product.id, { member: { percent: 20, email: "member@example.com" } }), sent.length, places()], ["refused", 0, early]);
  const why = await createCheckout((await storeForEmail(OWNER))!, (await readProduct((await storeForEmail(OWNER))!, planner.product.id))!, "https://marktmorgen.com", "", { member: { percent: 20, email: "member@example.com" }, digitalConsent: TEST_CONSENT }).catch((error: unknown) => error);
  is("what Stripe said goes on as it is, for the count of refusals and the creator's email", [why instanceof StripeError, (why as StripeError).status, wasBeforeCheckout(why), wasBeforeCheckout(new Error("another"))], [true, 500, true, false]);
  refuseCustomer = false;

  part("Each try that stops there is counted before its place goes back, so none is free");
  {
    const real = redis.pipeline.bind(redis);
    let commands = 0;
    /** One try, and how many commands Redis is asked for at the most: each one sent, and every call in the text of each
     * script sent (lib/redis-memory.ts does not count those of the admission). An old hour taken off is two more, once. */
    const billed = async (attempt: () => Promise<string>) => {
      commands = 0;
      redis.pipeline = (async (all: (string | number)[][]) => {
        for (const command of all) commands += 1 + (command[0] === "EVAL" ? String(command[1]).split("redis.call(").length - 1 : 0);
        return real(all);
      }) as typeof redis.pipeline;
      try {
        return await attempt();
      } finally {
        redis.pipeline = real;
      }
    };
    const tries = () => open(planner.product.id, { country: "MX" });
    redis.run(["SET", fairNote, "1"]);
    const start = places();
    is("a try that stops: its place goes back", [await billed(tries), sent.length, places()], ["refused", 0, start]);
    console.log(`        a try that stops: ${commands} commands`);
    const store = (await storeForEmail(OWNER))!;
    await setProductExtras(OWNER, planner.product.id, { stock: 1 });
    const limited = (await readProduct(store, planner.product.id))!;
    const quiet = console.error;
    console.error = () => {};
    const holding = () => withStockHold(store, limited, () => createCheckout(store, limited, "https://marktmorgen.com", "", { country: "MX", digitalConsent: TEST_CONSENT })).then(() => "opened", () => "refused");
    is("a limited product's: refused, its unit and its place back", [await billed(holding), await stockLeft(store, limited), places()], ["refused", 1, start]);
    console.error = quiet;
    console.log(`        the same for a limited product: ${commands} commands`);
    is("its commands, with a limited product's unit, are inside what those units pay for", commands > 30 && commands <= COUPON_TRY_COMMANDS, true);
    await setProductExtras(OWNER, planner.product.id, { stock: null });
    const counted = () => redis.keys().filter((key) => key.startsWith("nl:traffic:r:"));
    const before = counted();
    for (const [what, erased, back] of [
      ["being erased", ["HSET", ERASING_KEY, await erasingField(storeRef(store)), "1"], ["HDEL", ERASING_KEY, await erasingField(storeRef(store))]],
      ["erased", ["DEL", `nl:store:id:${store.sid}`], ["SET", `nl:store:id:${store.sid}`, storeRef(store)]],
      ["moved to another account", ["SET", `nl:store:id:${store.sid}`, "another@example.com"], ["SET", `nl:store:id:${store.sid}`, storeRef(store)]],
    ]) {
      for (const key of before) redis.run(["DEL", key]);
      meanwhile = () => void redis.run(erased as string[]);
      is(`the store ${what} while Stripe is asked: refused`, await tries(), "refused");
      meanwhile = () => {};
      redis.run(back as string[]);
      is("and its count of requests does not come back", [before.length > 0, counted()], [true, []]);
    }
    const held = places();
    await tries();
    is("control: the store live, it is counted, and its place goes back", [counted().length, places()], [1, held]);
    const legacy = { ...store, sid: "", extra: undefined } as never as typeof store;
    const record = await ownerKey(storeRef(legacy));
    const was = redis.run(["GET", record]);
    const answers: unknown[] = [];
    for (const kept of [JSON.stringify({ statsId: store.statsId }), JSON.stringify({ statsId: "another" }), "null", "not json", null]) {
      redis.run(kept === null ? ["DEL", record] : ["SET", record, kept]);
      answers.push(await storeIsLive(legacy));
    }
    redis.run(["SET", record, JSON.stringify({ statsId: null })]);
    is("and never when nothing tells it from another", await storeIsLive({ ...legacy, statsId: null } as never), false);
    redis.run(was === null ? ["DEL", record] : ["SET", record, String(was)]);
    is("a store from before ids: live only while its owner's record is its own", answers, [true, false, false, false, false]);
    for (let size = 1 << 22; size >= 1; size /= 2) while (await holdPublicRequests(store, size, Date.now(), "buyer", { shared: true }));
    is("control: none is left", await holdPublicRequests(store, 1, Date.now(), "buyer", { shared: true }), false);
    await givePublicRequests(store, COUPON_TRY_REQUEST_UNITS, Date.now());
    const stops = async () => [await open(planner.product.id, { country: "MX" }), sent.length, String(places()) === String(held)];
    is("with one try's left, the place goes back", await stops(), ["refused", 0, true]);
    is("and that try took them all", await holdPublicRequests(store, 1, Date.now(), "buyer", { shared: true }), false);
    is("then it stays held", await stops(), ["refused", 0, false]);
    redis.run(["SET", fairNote, "2"]);
  }

  part("A limited product, the coupon deleted and not made again: Stripe made no checkout, so its unit goes back");
  await setProductExtras(OWNER, planner.product.id, { stock: 1 });
  const units = (await storeForEmail(OWNER))!;
  const last = (await readProduct(units, planner.product.id))!;
  const buy = async () => {
    const log = console.error;
    console.error = () => {};
    try {
      return await withStockHold(units, last, () => createCheckout(units, last, "https://marktmorgen.com", "", { country: "MX", digitalConsent: TEST_CONSENT })).then((held) => (held.ok ? "opened" : held.reason), () => "refused");
    } finally {
      console.error = log;
    }
  };
  live.delete("mm_fair_30");
  refuseMaking = true;
  is("control: one unit is left", await stockLeft(units, last), 1);
  is("no checkout, and the unit is still there", [await buy(), await stockLeft(units, last)], ["refused", 1]);
  refuseMaking = false;
  is("so the next buyer has it, with the coupon made again", [await buy(), await stockLeft(units, last)], ["opened", 0]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
