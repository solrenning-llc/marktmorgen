/**
 * #4697 (Codex X8): the stay-offer coupon was kept on its id alone. A coupon that came back from Stripe with 50% off,
 * three months, or `valid: false` was announced as the 10% for two months the creator asked for. A coupon is now kept
 * only when Stripe's answer is the coupon that was asked for: object, percent, duration, months and validity.
 * Synthetic Stripe stand-in; no real account.
 */
import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { POST as comeBack } from "@/app/api/store/come-back/route";
import { POST as stay } from "@/app/api/store/save-offer/route";
import { POST as welcome } from "@/app/api/store/welcome-offer/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { makeSaveCoupon } from "@/lib/save-offer-coupon";
import { type Store, addProduct, claimHandle, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_save_offer_coupon_exact";
let reply: Record<string, unknown> = {};
let asked = new URLSearchParams();
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.pathname === "/v1/coupons" && (init?.method ?? "GET") === "POST") {
    asked = new URLSearchParams(String(init?.body));
    return Response.json(reply);
  }
  return Response.json({ error: { message: "unexpected" } }, { status: 404 });
}) as typeof fetch;

const store = { stripeAccountId: "acct_savecoupon1" } as unknown as Store;
const twoMonths = { id: "SAVE10X2", object: "coupon", percent_off: 10, amount_off: null, duration: "repeating", duration_in_months: 2, max_redemptions: null, redeem_by: null, valid: true };
const oneMonth = { id: "SAVE10X1", object: "coupon", percent_off: 10, amount_off: null, duration: "once", duration_in_months: null, max_redemptions: null, redeem_by: null, valid: true };

async function made(answer: Record<string, unknown>, months: number): Promise<string> {
  reply = answer;
  try {
    return await makeSaveCoupon(store, 10, months);
  } catch {
    return "refused";
  }
}

test("(control) the coupon asked for is kept", async () => {
  assert.equal(await made(twoMonths, 2), "SAVE10X2");
  assert.equal(await made(oneMonth, 1), "SAVE10X1");
  // The same coupon, with a field that has nothing in it left out of the answer.
  assert.equal(await made({ ...twoMonths, amount_off: undefined }, 2), "SAVE10X2");
  assert.equal(await made({ ...oneMonth, duration_in_months: undefined }, 1), "SAVE10X1");
});

for (const [what, patch] of [
  ["50% off", { percent_off: 50 }],
  ["three months", { duration_in_months: 3 }],
  ["valid: false", { valid: false }],
  ["another object", { object: "promotion_code" }],
  ["an amount off besides the percent", { amount_off: 500 }],
  ["forever", { duration: "forever", duration_in_months: null }],
  ["once", { duration: "once", duration_in_months: null }],
  ["forever, with the two months beside it", { duration: "forever" }],
  ["a deleted coupon", { deleted: true }],
  ["no percent", { percent_off: null }],
  ["the percent as text", { percent_off: "10" }],
  ["one use only", { max_redemptions: 1 }],
  ["an end date", { redeem_by: 1_900_000_000 }],
  ["some products only", { applies_to: { products: ["prod_other"] } }],
] as const) {
  test(`a coupon that came back with ${what} is not kept as 10% for two months`, async () => {
    assert.equal(await made({ ...twoMonths, ...patch }, 2), "refused");
  });
}

test("a one-month coupon that came back repeating, or forever, is not kept", async () => {
  assert.equal(await made({ ...oneMonth, duration: "forever" }, 1), "refused");
  assert.equal(await made({ ...oneMonth, duration: "repeating", duration_in_months: 1 }, 1), "refused");
  assert.equal(await made({ ...oneMonth, duration_in_months: 3 }, 1), "refused");
});

test("the products it is only for are asked of Stripe, which leaves them out otherwise", async () => {
  await made(twoMonths, 2);
  assert.deepEqual(asked.getAll("expand[]"), ["applies_to"]);
});

test("the three settings say that the discount was not confirmed, and keep what they had", async () => {
  redis.clear();
  const OWNER = "coupon-exact@example.com";
  await claimHandle(OWNER, "couponexact", "Coupon Exact", "");
  await setStripeAccount(OWNER, "acct_1TestCouponExact", true);
  await setSubscription(OWNER, { customerId: "cus_CouponExact1", subscriptionId: "sub_CouponExact1", active: true, period: paidPeriod() });
  const product = await addProduct(OWNER, "The Kit", "", "20", null);
  if (!product.ok) throw new Error("no product");
  await setProductLink(OWNER, product.product.id, "https://example.com/kit");
  const session = await openSession(OWNER);
  const save = async (route: typeof stay, body: Record<string, unknown>) => {
    const answer = await route(new NextRequest("https://marktmorgen.com/api/store/offer", { method: "POST", headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify(body) }));
    return [answer.status, ((await answer.json()) as { error?: string }).error ?? "saved"];
  };
  const offers = [
    ["stay", stay, { percent: 10, months: 2 }],
    ["come back", comeBack, { percent: 10, months: 2, days: 7, address: "1 Main St, Springfield" }],
    ["welcome", welcome, { percent: 10, hours: 48, product: product.product.id }],
  ] as const;
  for (const [what, route, body] of offers) {
    const right = what === "welcome" ? oneMonth : twoMonths;
    reply = { ...right, percent_off: 50 };
    assert.deepEqual(await save(route, body), [502, "other_coupon"], what);
    const store = (await storeForEmail(OWNER))!;
    assert.deepEqual([store.save, store.winback, store.welcomeOffer].filter((offer) => offer.coupon).length, offers.findIndex(([name]) => name === what), what);
    reply = right;
    assert.deepEqual(await save(route, body), [200, "saved"], what);
  }
});

test("the three forms have words of their own for it", () => {
  for (const form of ["save-offer", "winback", "welcome-offer"]) {
    const source = readFileSync(`components/${form}-editor.tsx`, "utf8");
    assert.match(source, /\n {2}other_coupon: "Stripe's answer did not confirm the discount that you chose, so your settings were not saved\. Try again in a moment\.",\n/, form);
  }
});
