import { keptNumbersWithin, membershipNumbers } from "@/lib/membership-numbers";
import { recoveryReport } from "@/lib/payment-recovery-report";
import { HEAVY_READINGS_PER_DAY, ofThisAccount, READING_FRESH_SECONDS } from "@/lib/store-reading-rules";
import { keptMembers, keptMembersCopy, keptReading, keptSales, keptStats } from "@/lib/store-readings";
import { claimHandle, clearStripeAccount, ensureStatsId, setStripeAccount, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

// A store that changes its Stripe account keeps its statsId, and so its kept figures (#4694).
process.env.STRIPE_SECRET_KEY = "sk_test_figures_account_stand_in";
const NOW = Date.parse("2026-10-13T12:00:00Z");
const S = Math.floor(NOW / 1000);
const OWNER = "figures@example.com";
const A = "acct_TestFiguresA1", B = "acct_TestFiguresB1";
const sub = {
  id: "sub_figures1", object: "subscription", status: "active", currency: "usd", start_date: S - 120 * 86_400, customer: "cus_figures1", metadata: { store: "figures", product: "p1" },
  items: { data: [{ quantity: 1, price: { unit_amount: 4200, recurring: { interval: "month", interval_count: 1 } } }] },
};
const paid = { id: "in_figures0001", object: "invoice", currency: "usd", amount_paid: 4200, attempt_count: 2, paid_out_of_band: false, billing_reason: "subscription_cycle", status: "paid", status_transitions: { paid_at: S - 60 }, parent: { subscription_details: { metadata: { store: "figures" } } } };
let asked: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const account = new Headers(init?.headers).get("Stripe-Account") ?? "";
  asked.push(account);
  const data = account !== A ? [] : url.pathname.endsWith("/subscriptions") ? [sub] : url.pathname.endsWith("/invoices") ? [paid] : [];
  return new Response(JSON.stringify({ object: "list", data, has_more: false }), { status: 200 });
}) as typeof fetch;

const at = async (account: string) => {
  await setStripeAccount(OWNER, account, true);
  const store = (await storeForEmail(OWNER))!;
  asked = [];
  return store;
};
const fresh = async () => {
  redis.clear();
  await claimHandle(OWNER, "figures", "Figures", "");
  await ensureStatsId(OWNER);
  return at(A);
};

async function main(): Promise<void> {
  part("Recurring revenue and recovered payments, kept ten minutes");
  let store = await fresh();
  is("read on account A", [(await membershipNumbers(store, false, NOW))?.mrr, (await recoveryReport(store, false, NOW))?.cents], [4200, 4200]);
  asked = [];
  const again = [await membershipNumbers(store, false, NOW + 1000), await recoveryReport(store, false, NOW + 1000)] as const;
  is("on the same account they are the kept ones: Stripe is not asked", [again[0]?.mrr, again[1]?.cents, asked.length], [4200, 4200, 0]);
  is("and they do not carry the account to whoever reads them", again.map((each) => Object.hasOwn(each as object, "account")), [false, false]);
  is("the reading with a bound takes them too", (await keptNumbersWithin(store, 100_000))?.mrr, 4200);
  store = await at(B);
  is("on account B the one with a bound has none", await keptNumbersWithin(store, 100_000), null);
  is("and both are read again, on B", [(await membershipNumbers(store, false, NOW + 2000))?.mrr, (await recoveryReport(store, false, NOW + 2000))?.cents, asked.every((each) => each === B), asked.length > 0], [0, 0, true, true]);

  part("The readings of the day, kept one day");
  store = await fresh();
  is("read on account A", [(await keptMembers(store, NOW))?.mrr, (await keptMembersCopy(store) as { value: { mrr: number } }).value.mrr], [4200, 4200]);
  await keptSales(store, NOW);
  await keptStats(store, NOW);
  asked = [];
  await keptSales(store, NOW + 1000);
  is("on the same account the sales are the kept ones", asked.length, 0);
  store = await at(B);
  is("on account B no copy of the members is kept", await keptMembersCopy(store), null);
  is("they are read again, on B", [(await keptMembers(store, NOW + 2000))?.mrr, (await keptSales(store, NOW + 2000)).at, asked.every((each) => each === B)], [0, NOW + 2000, true]);
  is("the visits are the store's own: the kept ones stay", (await keptStats(store, NOW + 2000))?.at, NOW);
  await clearStripeAccount(OWNER);
  store = (await storeForEmail(OWNER))!;
  is("with no account, none of the ones before", await keptMembersCopy(store), null);

  part("A copy that names nobody, and one that is not a report");
  store = await fresh();
  const named = (value: string, then: number) => keptReading(store, "sales", async () => value, then, false, { listId: null, names: () => ["buyer@example.com"], without: (it) => `${it}, unnamed` }).then((each) => each?.value);
  is("kept for account A", [await named("of A", NOW), await named("again", NOW + 1000)], ["of A, unnamed", "of A, unnamed"]);
  store = await at(B);
  is("and read again on B", await named("of B", NOW + 2000), "of B, unnamed");
  await redis.run(["SET", `nl:dun:report:${store.statsId}:v2`, "null"]);
  is("is still unknown, never read as of another account", await recoveryReport(store, false, NOW).then(() => "read", (error: Error) => error.message), "Recovered payment figures could not be confirmed");

  part("With the day's readings used");
  store = await fresh();
  const earned = async (value: string, then: number) => keptReading(store, "earnings", async () => value, then).then((each) => [each?.value, each?.stale], (error: Error) => error.constructor.name);
  for (let n = 0; n < HEAVY_READINGS_PER_DAY; n += 1) await earned("of A", NOW + n * 1000 * READING_FRESH_SECONDS);
  const after = NOW + HEAVY_READINGS_PER_DAY * 1000 * READING_FRESH_SECONDS;
  is("on the same account the last ones are shown, and said to be old", await earned("new", after), ["of A", true]);
  store = await at(B);
  is("on account B there are none to show", await earned("of B", after + 1000), "ReadingsUsed");
  store = await fresh();
  await clearStripeAccount(OWNER);
  store = (await storeForEmail(OWNER))!;
  for (let n = 0; n < HEAVY_READINGS_PER_DAY; n += 1) await earned("by PayPal alone", NOW + n * 1000 * READING_FRESH_SECONDS);
  store = await at(A);
  is("what was read with no account is still shown once the store has one", await earned("of A", after), ["by PayPal alone", true]);

  part("A copy from before the account was written down");
  is("is taken as it was; one of another account is not", [ofThisAccount({}, { stripeAccountId: A }), ofThisAccount({ account: A }, { stripeAccountId: A }), ofThisAccount({ account: B }, { stripeAccountId: A }), ofThisAccount({ account: A }, { stripeAccountId: null })], [true, true, false, false]);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
