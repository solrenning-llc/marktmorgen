/**
 * What a creator pays us for stays tied to their store after it changes address and lets the old one go: a disputed
 * plan payment, a plan paid again, a trial's email and the Store assistant's subscription. Each names in Stripe the
 * address it was bought under, which then leads to no store, or to another creator's (lib/subscription-store.ts).
 * Synthetic Stripe and email, in-memory Redis.
 */
import { syncSubscriptions } from "@/lib/billing-sync";
import { markShut } from "@/lib/closing-plan-guard";
import { syncPlanDisputes } from "@/lib/plan-disputes";
import { type Store, claimHandle, createStore, ensureStatsId, ensureStoreId, ownerKey, releaseHandle, renameHandle, setAssistantPlan, setSubscription, storeForEmail, storeForHandle, storeRef } from "@/lib/store";
import { sendTrialNudges } from "@/lib/trial-nudges";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
process.env.STRIPE_SECRET_KEY = "sk_test_released_address_plan_only";
process.env.RESEND_API_KEY = "re_test_trial_nudges_only";

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const OWNER = "first@example.com";
const OTHER = "second@example.com";
const OLD = "harbor";
const PLAN = "sub_ReleasedPlan01";
const ADDON = "sub_ReleasedAddOn1";
const CUSTOMER = "cus_ReleasedPlan01";
const period = paidPeriod();
type Row = Record<string, unknown>;

let listed: Row[] = [];
let disputes: Row[] = [];
let emails: string[] = [];
let stops: string[] = [];
/** Stripe gives a customer as an id unless it is asked to expand it. */
const plainCustomer = (row: Row): Row => ({ ...row, customer: (row.customer as { id: string }).id });
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  if (url.hostname === "api.resend.com") {
    emails.push(String([JSON.parse(String(init?.body)).to].flat()[0]));
    return Response.json({ id: "re_synthetic" });
  }
  if (url.hostname !== "api.stripe.com") throw new Error(`unexpected request: ${url}`);
  if (method === "GET" && url.pathname === "/v1/disputes") return Response.json({ object: "list", data: disputes, has_more: false });
  if (method === "GET" && url.pathname === "/v1/invoices") return Response.json({ object: "list", data: [], has_more: false });
  if (method === "GET" && url.pathname === "/v1/subscriptions") {
    const status = url.searchParams.get("status");
    return Response.json({ object: "list", data: listed.filter((row) => status === "all" || row.status === status), has_more: false });
  }
  const row = listed.find((one) => url.pathname === `/v1/subscriptions/${one.id}`);
  if (!row) return Response.json({ error: { message: "No such subscription", code: "resource_missing" } }, { status: 404 });
  if (method === "POST") {
    stops.push(String(row.id));
    row.cancel_at_period_end = true;
  }
  return Response.json(url.searchParams.getAll("expand[]").includes("customer") ? row : plainCustomer(row));
}) as typeof fetch;

function plan(over: Row = {}): Row {
  return {
    id: PLAN, object: "subscription", status: "active", customer: { id: CUSTOMER, email: OWNER }, created: period.start, metadata: { store: OLD },
    cancel_at: null, cancel_at_period_end: false, pending_update: null,
    items: { object: "list", has_more: false, data: [{ id: "si_Released01", quantity: 1, current_period_start: period.start, current_period_end: period.end, price: { id: "price_Released01", currency: "usd", unit_amount: 44900, lookup_key: "nimbus_pro_month", recurring: { interval: "month", interval_count: 1 } } }] },
    ...over,
  };
}
/** The plan of whoever took the address, as Stripe lists it. */
const theirPlan = () => plan({ id: "sub_SomebodyElse01", customer: { id: "cus_SomebodyElse01", email: OTHER }, items: { object: "list", has_more: false, data: [{ id: "si_Somebody01", quantity: 1, current_period_start: period.start, current_period_end: period.end, price: { id: "price_Somebody01", currency: "usd", unit_amount: 6900, lookup_key: "nimbus_creator_month", recurring: { interval: "month", interval_count: 1 } } }] } });
const addOn = (over: Row = {}): Row => plan({ id: ADDON, metadata: { addon: "assistant", assistant_for: OLD }, ...over });

/** Bought under OLD, moved to a new address, OLD let go and, when asked, taken by another creator with a plan of their own. */
async function moved(taken: boolean, paid = true): Promise<Store> {
  redis.clear();
  listed = [];
  disputes = [];
  emails = [];
  stops = [];
  await claimHandle(OWNER, OLD, "Harbor", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: CUSTOMER, subscriptionId: PLAN, active: paid, tier: "pro", cycle: "month", trialEnds: 0, period });
  if (!(await renameHandle(OWNER, "harbor-kitchen")).ok || !(await releaseHandle(OWNER, OLD)).ok) throw new Error("the address was not let go");
  if (taken) {
    await redis.pipeline([["DEL", `nl:store:handle:${OLD}`]]);
    if (!(await claimHandle(OTHER, OLD, "Somebody else", "")).ok) throw new Error("the address was not taken");
    await ensureStatsId(OTHER);
    await ensureStoreId(OTHER);
    await setSubscription(OTHER, { customerId: "cus_SomebodyElse01", subscriptionId: "sub_SomebodyElse01", active: true, tier: "creator", cycle: "month", trialEnds: 0, period });
  }
  return (await storeForEmail(OWNER))!;
}
/** The same creator's second store, which pays as the same customer. */
async function second(handle: string): Promise<Store> {
  await createStore(OWNER, handle, "Harbor Two", "");
  const two = (await storeForHandle(handle))!;
  await setSubscription(storeRef(two), { customerId: CUSTOMER, subscriptionId: "sub_SecondStore01", active: true, tier: "creator", cycle: "month", trialEnds: 0, period });
  return (await storeForHandle(handle))!;
}
const disputed = (): Row => ({ id: "du_Released1", object: "dispute", status: "needs_response", created: NOW - DAY, charge: { id: "ch_Released1", invoice: { id: "in_Released1", subscription: PLAN, lines: { data: [{ period: { start: period.start, end: period.end } }] } } } });
const mine = async () => (await storeForEmail(OWNER))!;
const theirs = async () => storeForEmail(OTHER);
const sync = () => syncSubscriptions(Date.now() + 30_000);

async function main(): Promise<void> {
  for (const taken of [false, true]) {
    const when = taken ? "taken by another creator" : "let go";

    part(`A disputed plan payment, the address ${when}`);
    await moved(taken);
    listed = [plan()];
    disputes = [disputed()];
    const counts = await syncPlanDisputes(Date.now() + 30_000);
    is("is written on the store that paid", [counts.recorded, (await mine()).planDisputes?.map((one) => one.id)], [1, ["du_Released1"]]);
    is("and on no other", (await theirs())?.planDisputes ?? [], []);

    part(`A plan that lapsed and was paid again, the address ${when}`);
    await moved(taken, false);
    is("(control) it is not paid up", (await mine()).subscriptionActive, false);
    listed = taken ? [plan(), theirPlan()] : [plan()];
    is("the daily job writes it down", [(await sync()).updated, (await mine()).subscriptionActive, (await mine()).subscriptionId], [1, true, PLAN]);
    const other = await theirs();
    is("another creator's plan is left alone", other ? [other.subscriptionId, other.subscriptionActive, other.tier] : [], taken ? ["sub_SomebodyElse01", true, "creator"] : []);

    part(`A plan paid for and never written down, the address ${when}`);
    await moved(taken, false);
    listed = [plan({ id: "sub_ReleasedNext01" })];
    is("is written down on the store that pays as this customer", [(await sync()).adopted, (await mine()).subscriptionId], [1, "sub_ReleasedNext01"]);

    part(`A trial's email, the address ${when}`);
    await moved(taken);
    listed = [plan({ status: "trialing", trial_start: NOW - 3 * DAY, trial_end: NOW + 11 * DAY })];
    is("goes to the creator on trial", [(await sendTrialNudges(NOW, Date.now() + 15_000)).sent, emails], [1, [OWNER]]);

    part(`The Store assistant, the address ${when}`);
    await moved(taken, false);
    await setAssistantPlan(OWNER, { subscriptionId: ADDON, active: true, period, cancelsAtEnd: false, disputedAt: "" });
    listed = [addOn()];
    await sync();
    is("is set to stop once its store has no plan", [stops, (await mine()).assistantPlan?.cancelsAtEnd], [[ADDON], true]);
    is("and nothing is written on another store", (await theirs())?.assistantPlan ?? null, null);
  }

  part("Never by the name alone, nor by a guess");
  await moved(true);
  listed = [plan({ id: "sub_Foreign00001", customer: { id: "cus_Foreign00001", email: OWNER } })];
  is("another customer with this creator's email address: nothing is written", [(await sync()).adopted, (await mine()).subscriptionId, (await theirs())?.subscriptionId], [0, PLAN, "sub_SomebodyElse01"]);
  await moved(false, false);
  listed = [plan({ id: "sub_NoAddress0001", customer: { id: CUSTOMER, deleted: true } })];
  is("a customer Stripe no longer has: nothing is written", [(await sync()).adopted, (await mine()).subscriptionId], [0, PLAN]);
  await moved(false, false);
  await second("harbor-two");
  listed = [plan()];
  await sync();
  is("the creator's other store keeps its own plan", [(await mine()).subscriptionActive, (await storeForHandle("harbor-two"))?.subscriptionId], [true, "sub_SecondStore01"]);

  await moved(false, false);
  await second("harbor-two");
  listed = [plan({ id: "sub_ReleasedNext01" }), plan({ id: "sub_SecondStore01", metadata: { store: "harbor-two" } })];
  is("a plan never written down goes to the store that let the address go, not to the other one", [(await sync()).adopted, (await mine()).subscriptionId, (await storeForHandle("harbor-two"))?.subscriptionId], [1, "sub_ReleasedNext01", "sub_SecondStore01"]);

  part("The creator's second store is at the address now");
  await moved(false, false);
  await redis.pipeline([["DEL", `nl:store:handle:${OLD}`]]);
  const there = await second(OLD);
  await setSubscription(storeRef(there), { customerId: CUSTOMER, subscriptionId: "sub_SecondStore01", active: false, tier: "creator", cycle: "month", trialEnds: 0, period });
  // The mark of a store removed from the address before may still be there: it is not this store's.
  await markShut({ handle: OLD, previousHandles: [], releasedHandles: [] }, Date.now() - 1000, Date.now() - 1000);
  listed = [plan({ id: "sub_SecondNext001" })];
  is("a plan paid for and never written down is that store's", [(await sync()).adopted, (await storeForHandle(OLD))?.subscriptionId, (await mine()).subscriptionActive], [1, "sub_SecondNext001", false]);
  listed = [plan({ id: "sub_SecondStore01" })];
  disputes = [{ ...disputed(), charge: { id: "ch_Released1", invoice: { id: "in_Released1", subscription: "sub_SecondStore01", lines: { object: "list", data: [], has_more: false } } } }];
  is("and so is a disputed payment for a plan it has since replaced", [(await syncPlanDisputes(Date.now() + 30_000)).recorded, (await storeForHandle(OLD))?.planDisputes?.length, (await mine()).planDisputes ?? []], [1, 1, []]);

  part("The creator's second store was at the address, and was closed and removed");
  for (const running of [true, false]) {
    await moved(false, running);
    await markShut({ handle: OLD, previousHandles: [], releasedHandles: [] }, Date.now() - 1000, Date.now() - 1000);
    listed = [plan({ id: "sub_ForRemoved001" })];
    const counts = await sync();
    is(`a plan paid for it late is put in line to be ended and returned (the first store's plan ${running ? "runs" : "has lapsed"})`,
      [counts.adopted, (await mine()).subscriptionId, (await redis.pipeline([["HEXISTS", "nl:closing:undo", "sub_ForRemoved001"]]))[0]], [0, PLAN, 1]);
  }

  const inLine = async (id: string) => (await redis.pipeline([["HEXISTS", "nl:closing:undo", id]]))[0];
  await moved(false);
  await markShut({ handle: OLD, previousHandles: [], releasedHandles: [] }, Date.now() - 1000, Date.now() - 1000);
  listed = [plan()];
  await sync();
  is("the first store's own plan, bought under that address, is never ended", [await inLine(PLAN), (await mine()).subscriptionId, (await mine()).subscriptionActive], [0, PLAN, true]);
  for (const status of ["canceled", "incomplete_expired"]) {
    listed = [plan({ id: "sub_OverAlready01", status })];
    await sync();
    is(`one that can charge no more (${status}) is not put in line`, await inLine("sub_OverAlready01"), 0);
  }

  // Read before review: what was paid for the store removed is never taken for the first store's.
  await moved(false);
  listed = [plan({ id: "sub_ForRemoved001" }), addOn({ id: "sub_RemovedAddOn1" })];
  disputes = [{ ...disputed(), charge: { id: "ch_Released1", invoice: { id: "in_Released1", subscription: "sub_ForRemoved001", lines: { object: "list", data: [], has_more: false } } } }];
  is("a disputed payment for it pauses nothing on the first store", [(await syncPlanDisputes(Date.now() + 30_000)).recorded, (await mine()).planDisputes ?? []], [0, []]);
  await sync();
  is("and its Store assistant is not given to the first store", [(await mine()).assistantPlan ?? null, stops], [null, []]);

  part("A plan paid for a store that was removed, by somebody with no store now");
  redis.clear();
  await markShut({ handle: OLD, previousHandles: [], releasedHandles: [] }, Date.now() - 1000, Date.now() - 1000);
  listed = [plan({ id: "sub_NobodysNow001" })];
  is("is put in line to be ended and returned", [(await sync()).adopted, await inLine("sub_NobodysNow001")], [0, 1]);

  part("The creator's second store had the address too, and let it go as well");
  await moved(false, false);
  await redis.pipeline([["DEL", `nl:store:handle:${OLD}`]]);
  const again = await second(OLD);
  is("(control) both let it go", [(await renameHandle(storeRef(again), "harbor-two")).ok, (await releaseHandle(storeRef(again), OLD)).ok], [true, true]);
  listed = [plan(), plan({ id: "sub_SecondStore01" })];
  await sync();
  is("each plan is its own store's", [(await mine()).subscriptionActive, (await mine()).subscriptionId, (await storeForHandle("harbor-two"))?.subscriptionId], [true, PLAN, "sub_SecondStore01"]);
  await setSubscription(storeRef(again), { customerId: CUSTOMER, subscriptionId: PLAN, active: false, tier: "creator", cycle: "month", trialEnds: 0, period });
  await setSubscription(OWNER, { customerId: CUSTOMER, subscriptionId: PLAN, active: false, tier: "pro", cycle: "month", trialEnds: 0, period });
  listed = [plan()];
  is("one that two stores wrote down is for a person to settle", [(await sync()).updated, (await mine()).subscriptionActive, (await storeForHandle("harbor-two"))?.subscriptionActive], [0, false, false]);

  listed = [plan({ id: "sub_WhoseIsIt0001" })];
  is("and so is one that neither wrote down, both having let the address go", [(await sync()).adopted, (await mine()).subscriptionId, (await storeForHandle("harbor-two"))?.subscriptionId], [0, PLAN, PLAN]);

  part("The store took the address back, and the mark of a store removed from it before is still there");
  for (const away of [false, true]) {
    await moved(false, false);
    // The 30 days it stays held back are over.
    await redis.pipeline([["DEL", `nl:store:handle:${OLD}`]]);
    if (!(await renameHandle(OWNER, OLD)).ok || (away && !(await renameHandle(OWNER, "harbor-house")).ok)) throw new Error("the address was not taken back");
    is(`(control) it leads to this store${away ? ", under a newer address" : ""}, and is still on the list of those let go`, [(await storeForHandle(OLD))?.sid === (await mine()).sid, (await mine()).handle === OLD, (await mine()).releasedHandles.includes(OLD)], [true, !away, true]);
    await markShut({ handle: OLD, previousHandles: [], releasedHandles: [] }, Date.now() - 1000, Date.now() - 1000);
    listed = [plan({ id: "sub_TakenBack0001" })];
    is("a plan paid for and never written down is this store's, never ended", [(await sync()).adopted, (await mine()).subscriptionId, (await redis.pipeline([["HEXISTS", "nl:closing:undo", "sub_TakenBack0001"]]))[0]], [1, "sub_TakenBack0001", 0]);
  }

  part("Two stores from before stores had an id, one of this account's and one of the creator who took the address");
  await moved(true, false);
  for (const ref of [OWNER, OTHER]) {
    const [raw] = await redis.pipeline([["GET", await ownerKey(ref)]]);
    const { sid: _sid, ...older } = JSON.parse(String(raw)) as Record<string, unknown>;
    await redis.pipeline([["SET", await ownerKey(ref), JSON.stringify(older)]]);
  }
  is("(control) neither has one", [(await mine()).sid, (await theirs())?.sid], ["", ""]);
  listed = [plan({ id: "sub_ReleasedNext01" })];
  is("the plan is written down on the store that let the address go", [(await sync()).adopted, (await mine()).subscriptionId], [1, "sub_ReleasedNext01"]);

  part("A disputed payment for a plan the store has since replaced");
  await moved(false);
  await setSubscription(OWNER, { customerId: CUSTOMER, subscriptionId: "sub_ReleasedNext01", active: true, tier: "pro", cycle: "month", trialEnds: 0, period });
  listed = [plan({ metadata: { store: "harbor-kitchen" }, customer: { id: CUSTOMER, deleted: true } })];
  disputes = [disputed()];
  is("is found by the address, with no email address to look by", [(await syncPlanDisputes(Date.now() + 30_000)).recorded, (await mine()).planDisputes?.length], [1, 1]);

  part("An account that cannot be read settles nothing");
  await moved(false, false);
  listed = [plan()];
  const real = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => (commands.length === 2 && commands[1][0] === "SMEMBERS" && String(commands[1][1]).startsWith("nl:account:stores:") ? [null] : real(commands))) as typeof redis.pipeline;
  const unread = await sync();
  redis.pipeline = real;
  is("said as failed, and read again on the next run", [unread.updated, unread.failed, (await mine()).subscriptionActive, (await sync()).updated], [0, 1, false, 1]);

  const trial = (over: Row) => plan({ status: "trialing", trial_start: NOW - 3 * DAY, trial_end: NOW + 11 * DAY, ...over });
  await moved(true);
  listed = [trial({}), { ...theirPlan(), status: "trialing", trial_start: NOW - 3 * DAY, trial_end: NOW + 11 * DAY }];
  redis.pipeline = (async (commands: (string | number)[][]) => (commands.length === 2 && commands[1][0] === "SMEMBERS" && String(commands[1][1]).startsWith("nl:account:stores:") ? [null] : real(commands))) as typeof redis.pipeline;
  const nudged = await sendTrialNudges(NOW, Date.now() + 15_000);
  redis.pipeline = real;
  is("a trial whose account does not read is said as failed, and the trial after it gets its email", [nudged.failed, nudged.sent, nudged.complete, emails], [1, 1, true, [OTHER]]);
  emails = [];
  is("the next run finds it", [(await sendTrialNudges(NOW, Date.now() + 15_000)).sent, emails], [1, [OWNER]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
