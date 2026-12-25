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
 *   - an invoice already written down as a sale is counted once, as the sale says it;
 *   - the reading takes the store's studio requests first (IDLE_INVOICES_STUDIO_UNITS): with no room, or no time for
 *     one page, nobody is removed, and what was not looked at is said (`waiting`); a reading that fails throws;
 *   - a sale made while Stripe answers, or between the last reading and the removal, keeps its affiliate.
 */
import { NO_AFFILIATES, parseAffiliateSetting } from "@/lib/affiliate-setting";
import { AFFILIATE_SWAP_BOOK, idleSweep, readAffiliate } from "@/lib/affiliates";
import { claimHandle, ensureStatsId, setAffiliateSetting, setStripeAccount, storeForEmail } from "@/lib/store";
import { IDLE_INVOICES_STUDIO_UNITS } from "@/lib/api-read-rules";
import { takeAllowance } from "@/lib/store-allowance";
import type { Store } from "@/lib/store";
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
/** Done once, as the invoices are asked for: what another request writes meanwhile. */
let meanwhile: (() => Promise<unknown>) | null = null;
/** A 2xx invoice page in a shape not known: never "complete, no instalments". */
let invoicesMalformed: unknown = null;
/** Invoices of other synthetic stores, answered with the first store's (each store reads only its own handle's). */
const moreInvoices: unknown[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.pathname === "/v1/invoices") {
    invoicesAsked += 1;
    const now = meanwhile;
    meanwhile = null;
    await now?.();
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
  const failed = async (work: Promise<unknown>) => work.then(() => false, () => true);
  is("the sweep fails, never says it was done", await failed(idleSweep(store, ms(420))), true);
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
    is(`${what}: the sweep fails`, await failed(idleSweep(store, ms(420))), true);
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
    // More stores here than the month's places for those that pay nothing (lib/free-pool.ts): each of these holds one.
    for (const key of redis.keys()) if (key.startsWith("nl:free:n:")) await redis.pipeline([["DEL", key]]);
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
  moreInvoices.push(instalment("goalhouse", GOAL, "Goal1", 100), instalment("goalhouse", GOAL, "Goal2", 100));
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
  is("nothing done, and said", [await idleSweep(half, ms(414)), await left(half, HALF)], [{ warned: 0, removed: 0, waiting: true }, "approved"]);

  /** An instalment's sale line, as approving it or its first payment writes it: the invoice's id, $100, 30%. */
  const sale = (aff: string, ref: string, day: number, over: Record<string, unknown> = {}) =>
    JSON.stringify({ ref, pi: `pi_${ref}`, aff, at: T0 + day * DAY, product: "prod02", base: 10_000, total: 10_000, currency: "usd", rate: 30, how: "click", ...over });

  part("An invoice already written down as a sale is counted once, as the sale says it");
  const TWICE = "9a9b9c9d9e9f";
  moreInvoices.push(instalment("twicehouse", TWICE, "Twice1", 100));
  const twice = await quiet("twicehouse", TWICE, 3_000);
  await redis.pipeline([["HSET", `nl:aff:${twice.statsId}:sales`, "in_Twice1", sale(TWICE, "in_Twice1", 100)]]);
  is("its one commission paid: removed", [await idleSweep(twice, ms(414)), await left(twice, TWICE)], [{ warned: 0, removed: 1 }, "removed"]);
  const OWN = "9a9b9c9d9e8f";
  moreInvoices.push(instalment("ownhouse", OWN, "Own1", 380));
  const own = await quiet("ownhouse", OWN, 0);
  await redis.pipeline([["HSET", `nl:aff:${own.statsId}:sales`, "in_Own1", sale(OWN, "in_Own1", 380, { self: true })]]);
  is("written down as their own purchase: neither owed nor activity", await idleSweep(own, ms(414)), { warned: 0, removed: 1 });

  part("No studio requests left for the reading: not known, so nobody is removed, and Stripe is not asked");
  const SPENT = "7a7b7c7d7e7f";
  const spent = await quiet("spenthouse", SPENT, 0);
  const room = async () => {
    const taken = await takeAllowance(spent, "studio", 1);
    if (!taken.ok || typeof taken.left !== "number") throw new Error("the studio figure could not be read");
    return taken.left;
  };
  const had = await room();
  invoicesAsked = 0;
  is("no time left for one page: nothing done, nothing taken, nothing asked", [await idleSweep(spent, ms(414), Date.now() + 900), had - (await room()) - 1, invoicesAsked], [{ warned: 0, removed: 0, waiting: true }, 0, 0]);
  await takeAllowance(spent, "studio", (await room()) - IDLE_INVOICES_STUDIO_UNITS);
  is("room for the pages, none for the book read again: nothing done", [await idleSweep(spent, ms(414)), await left(spent, SPENT), invoicesAsked], [{ warned: 0, removed: 0, waiting: true }, "approved", 0]);

  part("What the reading takes: the invoices' requests, and one for the book read again");
  const COUNTED = "7a7b7c7d7e8f";
  const counted = await quiet("counthouse", COUNTED, 0);
  const before = await takeAllowance(counted, "studio", 1);
  await idleSweep(counted, ms(414));
  const after = await takeAllowance(counted, "studio", 1);
  is("taken once", before.ok && after.ok ? Number(before.left) - Number(after.left) - 1 : null, IDLE_INVOICES_STUDIO_UNITS + 1);

  part("The book read again is taken for at the most it can weigh, and the rest is given back");
  /** What one sweep takes of the store's studio requests. */
  const takes = async (of: Store): Promise<number | null> => {
    const [then, , now] = [await takeAllowance(of, "studio", 1), await idleSweep(of, ms(414)), await takeAllowance(of, "studio", 1)];
    return then.ok && now.ok ? Number(then.left) - Number(now.left) - 1 : null;
  };
  /** `n` sales through nobody's link here, each of about `weight` bytes. */
  const others = (n: number, weight: number, from = 0) =>
    Array.from({ length: n }, (_, i) => ["HSET", "", `pi_other${from + i}`, sale("0f0f0f0f0f0f", `pi_other${from + i}`, 380, { filler: "x".repeat(weight) })]);
  const into = (of: Store, sales: (string | number)[][]) => redis.pipeline(sales.map(([name, , ...rest]) => [name, `nl:aff:${of.statsId}:sales`, ...rest]));
  const small = await quiet("smallhouse", "7a7b7c7d7a01", 0);
  await into(small, others(600, 0));
  is("600 small sales: three set aside, one kept", await takes(small), IDLE_INVOICES_STUDIO_UNITS + 1);
  const grew = await quiet("growhouse", "7a7b7c7d7a02", 0);
  meanwhile = () => into(grew, others(400, 3_600));
  is("Was RED (GPT-6.1 Terra on #6013): 1.4 MB more while Stripe answers, and two are taken", await takes(grew), IDLE_INVOICES_STUDIO_UNITS + 2);
  const light = await quiet("lighthouse", "7a7b7c7d7a04", 0);
  meanwhile = () => into(light, others(600, 0));
  is("600 small ones come meanwhile: two more set aside, both given back", await takes(light), IDLE_INVOICES_STUDIO_UNITS + 1);
  await into(half, others(600, 0));
  is("an invoice that does not read: the book is not read again, and all set aside for it is given back", await takes(half), IDLE_INVOICES_STUDIO_UNITS);
  const cut = await quiet("cuthouse", "7a7b7c7d7a05", 0);
  await into(cut, others(600, 0));
  const had2 = Number((await takeAllowance(cut, "studio", 1) as { left: number }).left);
  invoicesDown = true;
  const down = await idleSweep(cut, ms(414)).then(() => "", (error: Error) => error.name);
  invoicesDown = false;
  is("Stripe down: the sweep fails, and the same", [down, had2 - Number((await takeAllowance(cut, "studio", 1) as { left: number }).left) - 1], ["Error", IDLE_INVOICES_STUDIO_UNITS]);
  const tight = await quiet("tighthouse", "7a7b7c7d7a06", 0);
  await into(tight, others(600, 0));
  await takeAllowance(tight, "studio", Number((await takeAllowance(tight, "studio", 1) as { left: number }).left) - IDLE_INVOICES_STUDIO_UNITS - 2);
  invoicesAsked = 0;
  is("no room for the most it can weigh: Stripe is not asked", [await idleSweep(tight, ms(414)), invoicesAsked], [{ warned: 0, removed: 0, waiting: true }, 0]);
  const odd = await quiet("oddhouse", "7a7b7c7d7a07", 0);
  const plain = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => (await plain(commands)).map((reply, i) => (commands[i][0] === "HLEN" && commands.length === 4 ? "many" : reply))) as typeof redis.pipeline;
  const thrown = await idleSweep(odd, ms(414)).then(() => "", (error: Error) => error.name);
  redis.pipeline = plain;
  is("its size not read: the sweep fails, nobody removed", [thrown, await left(odd, "7a7b7c7d7a07")], ["UnknownReplyError", "approved"]);
  const full = await quiet("fullhouse", "7a7b7c7d7a03", 0);
  const leftOf = async (of: Store) => {
    const taken = await takeAllowance(of, "studio", 1);
    return taken.ok ? Number(taken.left) : 0;
  };
  await takeAllowance(full, "studio", (await leftOf(full)) - IDLE_INVOICES_STUDIO_UNITS - 1);
  meanwhile = () => into(full, others(400, 3_600));
  const asked: string[] = [];
  const through = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    for (const command of commands) if (command[0] === "HGETALL") asked.push(String(command[1]));
    return through(commands);
  }) as typeof redis.pipeline;
  const refused = await idleSweep(full, ms(414));
  redis.pipeline = through;
  is("no room for what it grew to: not read again, nobody removed, the store waits", [refused, await left(full, "7a7b7c7d7a03"), asked.filter((key) => key.endsWith(":sales")).length], [{ warned: 0, removed: 0, waiting: true }, "approved", 1]);
  is("and the one set aside for it is given back", [(await takeAllowance(full, "studio", 1)).ok, (await takeAllowance(full, "studio", 1)).ok], [true, false]);

  part("A sale made while Stripe answers keeps its affiliate");
  const LATE = "ba1b2c3d4e5f";
  const late = await quiet("latehouse", LATE, 0);
  meanwhile = () => redis.pipeline([["HSET", `nl:aff:${late.statsId}:sales`, "pi_late", sale(LATE, "pi_late", 414)]]);
  is("read before anybody is judged: nobody removed", [await idleSweep(late, ms(414)), await left(late, LATE)], [{ warned: 0, removed: 0 }, "approved"]);

  part("A sale, a lead or a payment written between the reading and the removal");
  const real = redis.pipeline.bind(redis);
  for (const [what, hash, id] of [["a sale", "sales", "ca1b2c3d4e01"], ["a lead", "leads", "ca1b2c3d4e02"], ["a payment", "payouts", "ca1b2c3d4e03"]] as const) {
    const race = await quiet(`race${hash}`, id, 0);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "EVAL" && commands[0][1] === AFFILIATE_SWAP_BOOK) {
        redis.pipeline = real;
        await real([["HSET", `nl:aff:${race.statsId}:${hash}`, "written_now", "{}"]]);
      }
      return real(commands);
    }) as typeof redis.pipeline;
    is(`${what}: nobody removed, the store looked at again`, [await idleSweep(race, ms(414)), await left(race, id), redis.pipeline === real], [{ warned: 0, removed: 0, waiting: true }, "approved", true]);
    redis.pipeline = real;
    await real([["DEL", `nl:aff:${race.statsId}:${hash}`]]);
    is(`control, without ${what}: removed`, await idleSweep(race, ms(414)), { warned: 0, removed: 1 });
  }
  const decided = await quiet("racedecided", "ca1b2c3d4e05", 0);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const key = `nl:aff:${decided.statsId}:people`;
    if (commands.length === 1 && commands[0][0] === "HGET" && commands[0][1] === key) {
      redis.pipeline = real;
      const [raw] = await real([["HGET", key, "ca1b2c3d4e05"]]);
      const was = JSON.parse(String(raw)) as { decidedAt: number };
      await real([["HSET", key, "ca1b2c3d4e05", JSON.stringify({ ...was, decidedAt: was.decidedAt + 1 })]]);
    }
    return real(commands);
  }) as typeof redis.pipeline;
  is("approved again just before their record is read: not removed", [await idleSweep(decided, ms(414)), await left(decided, "ca1b2c3d4e05"), redis.pipeline === real], [{ warned: 0, removed: 0 }, "approved", true]);
  redis.pipeline = real;
  const shared = await quiet("raceshare", "ca1b2c3d4e04", 0);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "EVAL" && commands[0][1] === AFFILIATE_SWAP_BOOK) {
      redis.pipeline = real;
      const key = `nl:aff:${shared.statsId}:people`;
      const [raw] = await real([["HGET", key, "ca1b2c3d4e04"]]);
      await real([["HSET", key, "ca1b2c3d4e04", JSON.stringify({ ...JSON.parse(String(raw)), note: "changed" })]]);
    }
    return real(commands);
  }) as typeof redis.pipeline;
  is("their own record changed meanwhile: not written over", [await idleSweep(shared, ms(414)), (await readAffiliate(shared, "ca1b2c3d4e04"))?.note], [{ warned: 0, removed: 0 }, "changed"]);
  redis.pipeline = real;

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
