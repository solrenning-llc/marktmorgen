/**
 * A plan on a break whose store is being erased. The daily job read the store, and then started the plan again with no
 * look at the erasure: the creator was charged, the store refused the new plan, and nothing ended it until the daily sync found it (#5150). Now no
 * plan is started once the erasure began, and one that Stripe was already starting is ended and its payment returned.
 *
 * The real job, with a stand-in for Stripe and the in-memory Redis. Synthetic only.
 */
import { runBreaks } from "@/lib/plan-pause";
import { FINAL_INDEX } from "@/lib/closing-holds";
import { UNDO_KEY, markShut } from "@/lib/closing-plan-guard";
import { PLAN_PRICES } from "@/lib/plan";
import { ERASING_KEY, claimHandle, erasingField, setSubscription, storeForEmail } from "@/lib/store";
import { done, is, part } from "./check";
import { setPlanEndedAt } from "./closed-for-erasure";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_break_erasing_only";
const OLD = "sub_BreakOld00001", NEW = "sub_BreakNew00001", CUSTOMER = "cus_BreakErase01", OWNER = "break-erasing@example.com";
const DAY = 86_400, now = Math.floor(Date.now() / 1000), PRICE = PLAN_PRICES.creator.month;
let started = false, ended = false, refunded = 0;
/** Runs while Stripe is starting the plan. */
let meanwhile: () => Promise<unknown> = async () => undefined;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input)), method = init?.method ?? "GET", path = url.pathname.slice(3);
  if (url.hostname !== "api.stripe.com") return new Response("{}", { status: 404 });
  const price = { id: "price_BreakErase01", lookup_key: url.searchParams.get("lookup_keys[]") ?? url.searchParams.get("lookup_keys[0]") ?? "nimbus_labs_creator_month", active: true, currency: "usd", unit_amount: PRICE, recurring: { interval: "month", interval_count: 1 } };
  const list = (data: unknown[]) => Response.json({ object: "list", data, has_more: false });
  const plan = () => ({
    id: NEW, object: "subscription", status: ended ? "canceled" : "active", customer: { id: CUSTOMER, email: OWNER }, metadata: { store: "breakerasing", tier: "creator", restarted: "break" }, trial_end: null, start_date: now, created: now, cancel_at: null, cancel_at_period_end: false,
    items: { object: "list", has_more: false, data: [{ quantity: 1, current_period_start: now - 60, current_period_end: now + 30 * DAY, price: { ...price, lookup_key: "nimbus_labs_creator_month" } }] },
  });
  if (path.startsWith("/prices")) return list([price]);
  if (path === "/subscriptions" && method === "POST") { started = true; await meanwhile(); return Response.json(plan()); }
  if (path === `/subscriptions/${NEW}`) { if (method === "DELETE") ended = true; return Response.json(plan()); }
  const intent = "pi_BreakErase01", charge = "ch_BreakErase01";
  if (path === "/invoices") return list([{ id: "in_BreakErase01", object: "invoice", subscription: NEW, status: "paid", amount_paid: PRICE, payment_intent: intent, created: now, status_transitions: { paid_at: now } }].filter((row) => url.searchParams.get("status") === null || url.searchParams.get("status") === row.status));
  if (path === `/payment_intents/${intent}`) return Response.json({ id: intent, object: "payment_intent", latest_charge: { id: charge, object: "charge", payment_intent: intent, currency: "usd", amount: PRICE, amount_refunded: refunded, disputed: false } });
  const refund = { id: "re_BreakErase01", object: "refund", charge, payment_intent: intent, amount: refunded, currency: "usd", status: "succeeded" };
  if (path === "/refunds" && method === "GET") return list(refunded ? [refund] : []);
  if (path === "/refunds") { refunded = Number(new URLSearchParams(String(init?.body)).get("amount")); return Response.json({ ...refund, amount: refunded }); }
  return Response.json({ error: { message: `no stand-in for ${method} ${path}` } }, { status: 404 });
}) as typeof fetch;

async function main(): Promise<void> {
  await claimHandle(OWNER, "breakerasing", "A store", "");
  const real = redis.pipeline.bind(redis);
  const erasing = async () => redis.run(["HSET", ERASING_KEY, await erasingField(OWNER), String(Date.now())]);
  /** The day after the break, for a store whose plan stopped for it: what the job did. */
  const run = async (during: () => Promise<unknown>, until = now - 60) => {
    redis.run(["DEL", ERASING_KEY]);
    redis.run(["DEL", UNDO_KEY]);
    await setSubscription(OWNER, { customerId: CUSTOMER, subscriptionId: OLD, active: true, tier: "creator", cycle: "month" });
    await setSubscription(OWNER, { active: false });
    await setPlanEndedAt(OWNER, (until - 30 * DAY) * 1000);
    await real([["SET", `nl:pause:${OWNER}`, JSON.stringify({ subscription: OLD, customer: CUSTOMER, paymentMethod: "pm_BreakErase01", tier: "creator", from: until - 30 * DAY, until, told: now - DAY })], ["ZADD", "nl:pause:due", until, OWNER]]);
    started = false; ended = false; refunded = 0;
    meanwhile = during;
    const counts = await runBreaks(now);
    redis.pipeline = real;
    return { started, ended, refunded, restarted: counts.restarted, failed: counts.failed, active: (await storeForEmail(OWNER))?.subscriptionActive, kept: (await real([["EXISTS", `nl:pause:${OWNER}`], ["ZSCORE", "nl:pause:due", OWNER]])).filter(Boolean).length === 2 };
  };
  const nothing = async () => undefined;

  part("Control: a store that stays gets its plan back");
  is("started, kept and not refunded", await run(nothing), { started: true, ended: false, refunded: 0, restarted: 1, failed: 0, active: true, kept: false });

  part("The store is in its closing day, with its erasure not begun");
  {
    redis.run(["ZADD", FINAL_INDEX, Date.now(), OWNER]);
    is("no plan is started", await run(nothing), { started: false, ended: false, refunded: 0, restarted: 0, failed: 1, active: false, kept: true });
    redis.run(["ZREM", FINAL_INDEX, OWNER]);
  }

  part("The erasure began before Stripe is asked");
  {
    // It begins once the job has read the break and then the store.
    let read = 0;
    redis.pipeline = (async (list: (string | number)[][]) => {
      const reply = await real(list);
      if (String(list[0]?.[1]).includes("pause-observation:v1")) read = 1;
      else if (read === 1 && list[0]?.[0] === "GET" && String(list[0][1]).startsWith("nl:store:owner:")) { read = 2; await erasing(); }
      return reply;
    }) as typeof redis.pipeline;
    is("no plan is started", await run(nothing), { started: false, ended: false, refunded: 0, restarted: 0, failed: 1, active: false, kept: true });
  }

  part("Whether the store is being erased does not read");
  let observed = false;
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (String(list[0]?.[1]).includes("pause-observation:v1")) observed = true;
    if (observed && list[0]?.[0] === "HGET" && list[0][1] === ERASING_KEY) throw new Error("synthetic");
    return real(list);
  }) as typeof redis.pipeline;
  is("four days after the break: no plan is started, and the break is kept for the next run", await run(nothing, now - 4 * DAY), { started: false, ended: false, refunded: 0, restarted: 0, failed: 1, active: false, kept: true });

  part("The erasure begins while Stripe starts the plan");
  is("the plan is ended and its payment returned", await run(erasing), { started: true, ended: true, refunded: PRICE, restarted: 0, failed: 1, active: false, kept: true });

  part("The store's write fails");
  const failing = (alsoErasing: boolean, times = 1) => async () => {
    if (alsoErasing) await erasing();
    let failed = 0;
    redis.pipeline = (async (list: (string | number)[][]) => { if (failed < times && list.length === 1 && list[0][0] === "GET" && String(list[0][1]).startsWith("nl:store:owner:")) { failed += 1; throw new Error("synthetic"); } return real(list); }) as typeof redis.pipeline;
  };
  is("in a store being erased: the plan is ended and its payment returned", await run(failing(true)), { started: true, ended: true, refunded: PRICE, restarted: 0, failed: 1, active: false, kept: true });
  is("and the store does not read again either: the same", await run(failing(true, 2)), { started: true, ended: true, refunded: PRICE, restarted: 0, failed: 1, active: false, kept: true });
  is("in a store that stays: the plan goes on, and the break is kept for the next run", await run(failing(false)), { started: true, ended: false, refunded: 0, restarted: 0, failed: 1, active: false, kept: true });

  part("The plan could not be put in the line of those to return");
  const errors: string[] = [];
  const say = console.error;
  console.error = (...words: unknown[]) => { errors.push(String(words[0])); };
  const unlined = await run(async () => {
    await erasing();
    redis.pipeline = (async (list: (string | number)[][]) => (list[0]?.[0] === "HSETNX" ? [null] : real(list))) as typeof redis.pipeline;
  });
  console.error = say;
  is("it goes on for now, and the log says so", [unlined.ended, unlined.refunded, errors.filter((one) => one.includes("is not settled")).length], [false, 0, 1]);

  part("The erasure ends while Stripe starts the plan");
  const gone = await run(async () => {
    await markShut((await storeForEmail(OWNER))!, Date.now());
    for (const key of redis.keys().filter((one) => one.startsWith("nl:store:owner:"))) redis.run(["DEL", key]);
  });
  is("the plan is ended and its payment returned", [gone.started, gone.ended, gone.refunded, gone.active], [true, true, PRICE, undefined]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
