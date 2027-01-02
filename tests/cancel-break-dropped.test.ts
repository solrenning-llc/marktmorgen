/**
 * A plan canceled for good while a break was set on it. When the break's removal was not confirmed, the route said
 * that the plan was canceled all the same, and at the end of the break the daily job started it again and charged the
 * creator (#4659). Now the
 * creator is told to try again, and the next press removes it, also when the plan is over by then.
 *
 * The real route and the real job, with a stand-in for Stripe and the in-memory Redis. Synthetic only.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/billing/cancel/route";
import { runBreaks } from "@/lib/plan-pause";
import { PLAN_PRICES } from "@/lib/plan";
import { claimHandle, setSubscription, storeForEmail } from "@/lib/store";
import { state } from "./billing-resume-route-world";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_cancel_break_only";
const ID = "sub_CancelBreak01", CUSTOMER = "cus_CancelBreak01", OWNER = "cancel-break@example.com";
const DAY = 86_400, now = Math.floor(Date.now() / 1000), from = now + 10 * DAY, until = now + 40 * DAY;
let asked: string[] = [], over = false, unpaid = false;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input)), method = init?.method ?? "GET";
  if (url.hostname !== "api.stripe.com") return new Response("{}", { status: 404 });
  asked.push(`${method} ${url.pathname.slice(4)}`);
  if (url.pathname.startsWith("/v1/prices")) {
    return Response.json({ object: "list", has_more: false, data: [{ id: "price_CancelBreak01", lookup_key: url.searchParams.get("lookup_keys[]") ?? url.searchParams.get("lookup_keys[0]"), active: true, currency: "usd", unit_amount: PLAN_PRICES.creator.month, recurring: { interval: "month", interval_count: 1 } }] });
  }
  if (over && method === "POST" && url.pathname.endsWith(ID)) return Response.json({ error: { code: "resource_missing", message: "No such subscription" } }, { status: 404 });
  if (method === "DELETE") unpaid = false, over = true;
  // Active, and set to stop at the end of its month, as the break left it.
  return Response.json({
    id: ID, object: "subscription", status: over ? "canceled" : unpaid ? "past_due" : "active", customer: CUSTOMER, trial_end: unpaid ? from - 30 * DAY : null, cancel_at_period_end: true, cancel_at: null, metadata: { store: "cancelbreak" },
    items: { object: "list", data: [{ current_period_start: from - 30 * DAY, current_period_end: from, price: { unit_amount: 6900, currency: "usd", recurring: { interval: "month", interval_count: 1 } } }] },
  });
}) as typeof fetch;

async function main(): Promise<void> {
  const real = redis.pipeline.bind(redis);
  const cancel = async () => {
    asked = [];
    state.store = (await storeForEmail(OWNER))!;
    const response = await POST(new NextRequest("https://local.example/api/billing/cancel", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: "intent=cancel" }));
    return [new URL(response.headers.get("location")!).searchParams.get("billing"), asked];
  };
  await claimHandle(OWNER, "cancelbreak", "A store", "");
  const KEY = `nl:pause:${OWNER}`, DUE = "nl:pause:due";
  /** The plan as it is with a break set: still paid for, its record and its place in the line written. */
  const withBreak = async () => {
    await setSubscription(OWNER, { customerId: CUSTOMER, subscriptionId: ID, active: true, tier: "creator", cycle: "month" });
    await real([["SET", KEY, JSON.stringify({ subscription: ID, customer: CUSTOMER, paymentMethod: "pm_CancelBreak01", tier: "creator", from, until, told: now })], ["ZADD", DUE, until, OWNER]]);
  };
  const left = async () => real([["EXISTS", KEY], ["ZSCORE", DUE, OWNER]]);
  /** The day after the break's end, with the plan over: what the daily job asks of Stripe. */
  const afterBreak = async () => {
    await setSubscription(OWNER, { active: false });
    asked = [];
    await runBreaks(until + DAY);
    return asked.filter((one) => one.startsWith("POST"));
  };
  const removal = (list: (string | number)[][]) => list[0]?.[0] === "DEL" && list[0][1] === KEY;

  part("Control: a break that nobody took back starts the plan again");
  await withBreak();
  is("the job asks Stripe for a new subscription", (await afterBreak()).includes("POST subscriptions"), true);

  part("Canceled for good, and the break's removal is not confirmed");
  const faults: [string, (list: (string | number)[][]) => Promise<unknown>][] = [
    ["the removal throws", async () => { throw new Error("synthetic"); }],
    ["the removal is made and its answer lost", async (list) => { await real(list); return []; }],
    ["an answer that is not two counts", async () => ["OK", null]],
    ["a count that one key cannot have", async () => [2, 0]],
    ["one of the two is not confirmed", async (list) => [(await real([list[0]]))[0], null]],
  ];
  for (const [what, fault] of faults) {
    await withBreak();
    redis.pipeline = (async (list: (string | number)[][]) => (removal(list) ? fault(list) : real(list))) as typeof redis.pipeline;
    is(`${what}: Stripe is asked to stop the plan, and it is not said to be canceled`, await cancel(), ["cancel-error", [`POST subscriptions/${ID}`]]);
    redis.pipeline = real;
    is("pressed again: canceled at the end of the month", await cancel(), ["canceling", [`POST subscriptions/${ID}`]]);
    is("nothing of the break is left", await left(), [0, null]);
    is("and the plan never starts again", await afterBreak(), []);

    await withBreak();
    over = true;
    redis.pipeline = (async (list: (string | number)[][]) => (removal(list) ? fault(list) : real(list))) as typeof redis.pipeline;
    is("the same with the plan over by then: not said to have ended", (await cancel())[0], "cancel-error");
    redis.pipeline = real;
    is("pressed again: ended, and nothing of the break is left", [(await cancel())[0], await left()], ["ended", [0, null]]);
    is("and the plan never starts again", await afterBreak(), []);
    over = false;
  }

  part("The first payment after the free trial failed, and the break's removal is not confirmed");
  await withBreak();
  unpaid = true;
  redis.pipeline = (async (list: (string | number)[][]) => (removal(list) ? [] : real(list))) as typeof redis.pipeline;
  is("the plan is ended in Stripe all the same, and it is not said to have ended", await cancel(), ["cancel-error", [`POST subscriptions/${ID}`, `DELETE subscriptions/${ID}`]]);
  redis.pipeline = real;
  is("pressed again: ended, and nothing of the break is left", [(await cancel())[0], await left()], ["ended", [0, null]]);
  over = false;

  part("With no break set, a cancellation is as before");
  await withBreak();
  await real([["DEL", KEY], ["ZREM", DUE, OWNER]]);
  is("canceled at the end of the month", await cancel(), ["canceling", [`POST subscriptions/${ID}`]]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
