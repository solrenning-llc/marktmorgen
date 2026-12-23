/**
 * The idle-affiliate sweep (lib/affiliates.ts idleSweep) never removes an affiliate who is still owed commission on
 * a payment plan's instalments.
 *
 * Instalments are read from the paid invoices on the creator's Stripe account, never written down as sales in
 * Redis, so an affiliate who brought only a payment plan looked idle and owed nothing to the sweep, and was removed;
 * removal takes them out of every later payment batch, so the commission was never paid. A program stops crediting
 * new memberships when the creator turns `recurring` off, but a plan sold before keeps paying its instalments, and
 * every one of them earns (recurringReferrals). Checked with the real sweep over the Redis stub, Stripe and the email
 * provider answered by a synthetic fetch:
 *
 *   - warned already and past the date, but an instalment's commission not yet paid: not removed;
 *   - the invoices unreadable: "still owed" is not known, so nobody is removed;
 *   - once the creator wrote the commission down as paid: removed, as before;
 *   - a store with no Stripe account (PayPal only) has no invoices, so nothing is unknown: an idle affiliate owed
 *     nothing is removed, as before this change;
 *   - a plan still paying its instalments is activity, as a sale is: an affiliate paid up between two instalments
 *     is not removed, since every later instalment would then drop out of every payout;
 *   - an instalment counts for the month's goals and for who invited the affiliate, and one whose payment cannot be
 *     told may be owed: nobody it concerns is removed;
 *   - the reading takes the store's studio requests first, as readBook's does: with no room, nobody is removed.
 */
import { NO_AFFILIATES, parseAffiliateSetting } from "@/lib/affiliate-setting";
import { idleSweep, readAffiliate } from "@/lib/affiliates";
import { claimHandle, ensureStatsId, setAffiliateSetting, setStripeAccount, storeForEmail } from "@/lib/store";
import { KEPT_INVOICES_STUDIO_UNITS } from "@/lib/api-read-rules";
import { takeAllowance } from "@/lib/store-allowance";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_affiliate_idle_instalments_only";
process.env.RESEND_API_KEY = "re_test_affiliate_idle_instalments_only";

const OWNER = "planner@example.com";
const DAY = 86_400;
const T0 = Math.floor(Date.now() / 1000) - 600 * DAY;
const ms = (days: number) => (T0 + days * DAY) * 1000;
const PLANNER = "a1b2c3d4e5f6";

let invoicesDown = false;
let invoicesAsked = 0;
/** A 2xx invoice page in a shape not known: never "complete, no instalments". */
let invoicesMalformed: unknown = null;
/** Invoices of other synthetic stores, answered with the first store's (each store reads only its own handle's). */
const moreInvoices: unknown[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.pathname === "/v1/invoices") {
    invoicesAsked += 1;
    if (invoicesDown) return answer({ error: { message: "down" } }, 500);
    if (invoicesMalformed !== null) return answer(invoicesMalformed);
    // One instalment of a plan sold through the affiliate's link: $100 paid, 30% of it theirs.
    return answer({
      object: "list",
      has_more: false,
      data: [
        {
          id: "in_PlanInstal0001",
          status: "paid",
          amount_paid: 10_000,
          currency: "usd",
          customer_email: "student@example.com",
          created: T0 + 200 * DAY,
          status_transitions: { paid_at: T0 + 200 * DAY },
          total_taxes: [],
          parent: { subscription_details: { metadata: { store: "planhouse", product: "prod01", via: PLANNER, via_rate: "30", kind: "plan" } } },
          payments: { object: "list", has_more: false, data: [{ object: "invoice_payment", status: "paid", payment: { type: "payment_intent", payment_intent: "pi_PlanInstal0001" } }] },
        },
        ...moreInvoices,
      ],
    });
  }
  return answer({ object: "list", data: [], has_more: false });
}) as typeof fetch;

/** One paid instalment of a plan sold through `via`'s link in the store `handle`: $100, 30% of it theirs, by its payments. */
const instalment = (handle: string, via: string, name: string, day: number, intents = [`pi_${name}`]) => ({
  id: `in_${name}`,
  status: "paid",
  amount_paid: 10_000,
  currency: "usd",
  customer_email: "student2@example.com",
  created: T0 + day * DAY,
  status_transitions: { paid_at: T0 + day * DAY },
  total_taxes: [],
  parent: { subscription_details: { metadata: { store: handle, product: "prod02", via, via_rate: "30", kind: "plan" } } },
  payments: { object: "list", has_more: false, data: intents.map((payment_intent) => ({ object: "invoice_payment", status: "paid", payment: { type: "payment_intent", payment_intent } })) },
});

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "planhouse", "Plan House", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestIdlePlan01", true);
  // The plan was sold while memberships and plans were credited; the creator has since turned that off.
  await setAffiliateSetting(OWNER, parseAffiliateSetting({ ...NO_AFFILIATES, enabled: true, recurring: 0, idle: 90, idleOn: T0 + 300 * DAY }));
  const store = (await storeForEmail(OWNER))!;
  const statsId = store.statsId!;
  await redis.pipeline([
    ["HSET", `nl:aff:${statsId}:people`, PLANNER, JSON.stringify({ id: PLANNER, email: "planner.aff@example.com", code: "plan1", status: "approved", appliedAt: ms(0), decidedAt: ms(0), note: "", warned: T0 + 400 * DAY })],
  ]);
  const status = async () => (await readAffiliate(store, PLANNER))?.status;

  part("Warned, past the date, but owed on an instalment: not removed");
  is("nobody removed", await idleSweep(store, ms(414)), { warned: 0, removed: 0 });
  is("still approved", await status(), "approved");

  part("The invoices unreadable: not known, so nobody is removed");
  invoicesDown = true;
  is("nothing done", await idleSweep(store, ms(420)), { warned: 0, removed: 0 });
  is("still approved", await status(), "approved");
  invoicesDown = false;

  part("An invoice page in a shape not known: not known, so nobody is removed");
  for (const [what, page] of [
    ["an empty object", {}],
    ["no object field", { data: [], has_more: false }],
    ["data that is not a list", { object: "list", data: "none", has_more: false }],
    ["has_more that is not a boolean", { object: "list", data: [], has_more: "no" }],
    ["more pages, but the last row has no id to go on from", { object: "list", data: [{ object: "invoice" }], has_more: true }],
  ] as const) {
    invoicesMalformed = page;
    is(`${what}: nothing done`, await idleSweep(store, ms(420)), { warned: 0, removed: 0 });
    is(`${what}: still approved`, await status(), "approved");
  }
  invoicesMalformed = null;

  part("Paid in full: the rule applies again");
  await redis.pipeline([
    ["HSET", `nl:aff:${statsId}:payouts`, "po_plan01", JSON.stringify({ id: "po_plan01", aff: PLANNER, cents: 3_000, currency: "usd", date: "2026-10-01", reference: "cash", at: 1 })],
  ]);
  is("removed", await idleSweep(store, ms(430)), { warned: 0, removed: 1 });
  is("their record stays, removed", await status(), "removed");

  part("No Stripe account: no invoices to read, so the sweep runs on what is written down");
  const OTHER = "paypal.only@example.com";
  const QUIET = "0a0b0c0d0e0f";
  await claimHandle(OTHER, "paypalonly", "PayPal Only", "");
  await ensureStatsId(OTHER);
  await setAffiliateSetting(OTHER, parseAffiliateSetting({ ...NO_AFFILIATES, enabled: true, recurring: 0, idle: 90, idleOn: T0 + 300 * DAY }));
  const noStripe = (await storeForEmail(OTHER))!;
  is("it has no Stripe account", Boolean(noStripe.stripeAccountId), false);
  await redis.pipeline([
    ["HSET", `nl:aff:${noStripe.statsId}:people`, QUIET, JSON.stringify({ id: QUIET, email: "quiet.aff@example.com", code: "quiet", status: "approved", appliedAt: ms(0), decidedAt: ms(0), note: "", warned: T0 + 400 * DAY })],
  ]);
  is("an idle affiliate owed nothing is removed", await idleSweep(noStripe, ms(414)), { warned: 0, removed: 1 });
  is("their record stays, removed", (await readAffiliate(noStripe, QUIET))?.status, "removed");

  part("A plan still paying is activity: paid up between two instalments, not removed");
  const STILL = "still.paying@example.com";
  const PAYING = "1a2b3c4d5e6f";
  await claimHandle(STILL, "planstill", "Plan Still", "");
  await ensureStatsId(STILL);
  await setStripeAccount(STILL, "acct_1TestIdlePlan02", true);
  await setAffiliateSetting(STILL, parseAffiliateSetting({ ...NO_AFFILIATES, enabled: true, recurring: 0, idle: 90, idleOn: T0 + 300 * DAY }));
  const still = (await storeForEmail(STILL))!;
  moreInvoices.push(instalment("planstill", PAYING, "Still1", 380), instalment("planstill", PAYING, "Still2", 410));
  await redis.pipeline([
    ["HSET", `nl:aff:${still.statsId}:people`, PAYING, JSON.stringify({ id: PAYING, email: "paying.aff@example.com", code: "paying", status: "approved", appliedAt: ms(0), decidedAt: ms(0), note: "", warned: T0 + 400 * DAY })],
    // Both instalments' commission written down as paid: owed nothing until the next one.
    ["HSET", `nl:aff:${still.statsId}:payouts`, "po_still01", JSON.stringify({ id: "po_still01", aff: PAYING, cents: 6_000, currency: "usd", date: "2026-10-01", reference: "cash", at: 1 })],
  ]);
  is("warned before the last instalment, swept four days after it: nobody removed", await idleSweep(still, ms(414)), { warned: 0, removed: 0 });
  is("still approved, so the next instalment is paid", (await readAffiliate(still, PAYING))?.status, "approved");
  await redis.pipeline([["HSET", `nl:aff:${still.statsId}:people`, PAYING, JSON.stringify({ id: PAYING, email: "paying.aff@example.com", code: "paying", status: "approved", appliedAt: ms(0), decidedAt: ms(0), note: "", warned: T0 + 560 * DAY })]]);
  is("control: warned long after the last one, removed", await idleSweep(still, ms(599)), { warned: 0, removed: 1 });

  /** A store with a plan's invoices, one affiliate warned and past the date, `paid` written down as paid to them. */
  const quiet = async (handle: string, id: string, paid: number, setting: Record<string, unknown> = {}, by?: { id: string; percent: number }) => {
    const owner = `${handle}@example.com`;
    await claimHandle(owner, handle, handle, "");
    await ensureStatsId(owner);
    await setStripeAccount(owner, `acct_1Test${handle}`, true);
    await setAffiliateSetting(owner, parseAffiliateSetting({ ...NO_AFFILIATES, enabled: true, recurring: 0, idle: 90, idleOn: T0 + 300 * DAY, ...setting }));
    const store = (await storeForEmail(owner))!;
    const add = (who: string, over: Record<string, unknown>) =>
      ["HSET", `nl:aff:${store.statsId}:people`, who, JSON.stringify({ id: who, email: `${who}@example.com`, code: who.slice(0, 6), status: "approved", appliedAt: ms(0), decidedAt: ms(0), note: "", warned: T0 + 400 * DAY, ...over })];
    await redis.pipeline([
      add(id, by ? { by } : {}),
      ...(by ? [add(by.id, {})] : []),
      ...(paid ? [["HSET", `nl:aff:${store.statsId}:payouts`, `po_${handle}`, JSON.stringify({ id: `po_${handle}`, aff: id, cents: paid, currency: "usd", date: "2026-10-01", reference: "cash", at: 1 })]] : []),
    ]);
    return store;
  };
  const left = async (store: Awaited<ReturnType<typeof quiet>>, id: string) => (await readAffiliate(store, id))?.status;

  part("The month's goal that instalments reached is owed too");
  const GOAL = "2a2b2c2d2e2f";
  moreInvoices.push(instalment("goalhouse", GOAL, "Goal1", 100), instalment("goalhouse", GOAL, "Goal2", 101));
  const goals = await quiet("goalhouse", GOAL, 6_000, { bonuses: [{ sales: 2, cents: 2_500 }] });
  is("the shares paid, the bonus not: nobody removed", [await idleSweep(goals, ms(414)), await left(goals, GOAL)], [{ warned: 0, removed: 0 }, "approved"]);
  await redis.pipeline([["HSET", `nl:aff:${goals.statsId}:payouts`, "po_goal2", JSON.stringify({ id: "po_goal2", aff: GOAL, cents: 2_500, currency: "usd", date: "2026-10-01", reference: "cash", at: 1 })]]);
  is("the bonus paid too: removed", await idleSweep(goals, ms(414)), { warned: 0, removed: 1 });

  part("Who invited the affiliate is owed their part of an instalment");
  const RECRUIT = "3a3b3c3d3e3f";
  const INVITER = "4a4b4c4d4e4f";
  moreInvoices.push(instalment("tierhouse", RECRUIT, "Tier1", 100));
  const tier = await quiet("tierhouse", RECRUIT, 3_000, {}, { id: INVITER, percent: 5 });
  is("the recruit, paid, is removed; the inviter is not", [await idleSweep(tier, ms(414)), await left(tier, RECRUIT), await left(tier, INVITER)], [{ warned: 0, removed: 1 }, "removed", "approved"]);

  part("An invoice whose payment cannot be told may be owed");
  const APART = "5a5b5c5d5e5f";
  const ABOVE = "6a6b6c6d6e6f";
  moreInvoices.push(instalment("aparthouse", APART, "Apart1", 100, ["pi_Apart1", "pi_Apart2"]));
  const apart = await quiet("aparthouse", APART, 0, {}, { id: ABOVE, percent: 5 });
  is("nobody it concerns is removed", [await idleSweep(apart, ms(414)), await left(apart, APART), await left(apart, ABOVE)], [{ warned: 0, removed: 0 }, "approved", "approved"]);

  part("One invoice that does not read, among the others: not all read, so nobody is removed");
  const HALF = "8a8b8c8d8e8f";
  moreInvoices.push({ ...instalment("halfhouse", HALF, "Half1", 100), total_taxes: "none" });
  const half = await quiet("halfhouse", HALF, 0);
  is("nothing done", [await idleSweep(half, ms(414)), await left(half, HALF)], [{ warned: 0, removed: 0 }, "approved"]);

  part("No studio requests left for the reading: not known, so nobody is removed, and Stripe is not asked");
  const SPENT = "7a7b7c7d7e7f";
  const spent = await quiet("spenthouse", SPENT, 0);
  while ((await takeAllowance(spent, "studio", KEPT_INVOICES_STUDIO_UNITS)).ok);
  invoicesAsked = 0;
  is("nothing done", [await idleSweep(spent, ms(414)), await left(spent, SPENT), invoicesAsked], [{ warned: 0, removed: 0 }, "approved", 0]);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
