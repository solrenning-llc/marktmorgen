/**
 * A store that changes its currency keeps its statsId, and so the figures kept for a while. They were shown in the new
 * currency without being read again: $72 kept became €72 (#4707, and #4701 for what the emails sold).
 *
 * The real readings on the in-memory Redis, with a stand-in Stripe that lists one sale in dollars. Synthetic.
 */
import { HEAVY_READINGS_PER_DAY } from "@/lib/store-reading-rules";
import { keptMailRevenueBytes, readMailRevenue, readMailRevenuePaid } from "@/lib/mail-revenue";
import { readToday } from "@/lib/stats";
import { ReadingsUsed, keptSales } from "@/lib/store-readings";
import { claimHandle, ensureStatsId, setCurrency, setStripeAccount, storeForEmail } from "@/lib/store";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_money_kept_stand_in";
const OWNER = "owner@moneykept.example";
// Noon of today, so the sale a minute before is always of the same UTC day.
const NOW = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 43_200_000;
const sale = {
  id: "cs_test_moneykept01", object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", currency: "usd", amount_total: 7200,
  created: NOW / 1000 - 60, payment_intent: "pi_moneykept01", customer_details: { email: "buyer@moneykept.example" },
  metadata: { store: "moneykept", product: "p1", utm_source: "email", utm_campaign: "broadcast-one" },
};
let asked = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  asked += 1;
  const data = new URL(String(input)).pathname.endsWith("/checkout/sessions") ? [sale] : [];
  return new Response(JSON.stringify({ object: "list", data, has_more: false }));
}) as typeof fetch;

const inMoney = async (currency: "usd" | "eur") => {
  const set = await setCurrency(OWNER, currency);
  if (!set.ok) throw new Error("currency not set");
  asked = 0;
  return (await storeForEmail(OWNER))!;
};
const fresh = async () => {
  redis.clear();
  await claimHandle(OWNER, "moneykept", "Money Kept", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestMoneyKept1", true);
  return inMoney("usd");
};

async function main(): Promise<void> {
  part("The studio's sales, kept for the day");
  const month = async (store: Parameters<typeof keptSales>[0], at: number) => {
    const { value } = await keptSales(store, at);
    return [value?.totals.d30.cents, value?.elsewhere];
  };
  let store = await fresh();
  is("read in dollars", await month(store, NOW), [7200, 0]);
  asked = 0;
  is("in the same currency they are the kept ones: Stripe is not asked", [await month(store, NOW + 1000), asked], [[7200, 0], 0]);
  store = await inMoney("eur");
  is("in euros they are read again: no euro, and one sale in another currency", [await month(store, NOW + 2000), asked > 0], [[0, 1], true]);
  store = await inMoney("usd");
  redis.run(["SET", `nl:reading:day:${store.statsId}:${new Date(NOW).toISOString().slice(0, 10)}:heavy`, String(HEAVY_READINGS_PER_DAY), "EX", 86_400]);
  is("with the day's readings used, there are none to show", await keptSales(store, NOW + 3000).then(() => "shown", (error) => error instanceof ReadingsUsed), true);

  part("A copy from before the currency was written down");
  store = await fresh();
  await keptSales(store, NOW);
  const key = `nl:reading:sales:${store.statsId}`;
  const kept = JSON.parse(redis.run(["GET", key]) as string) as { value: { currency?: string } };
  is("the currency is kept with it", kept.value.currency, "usd");
  delete kept.value.currency;
  redis.run(["SET", key, JSON.stringify(kept)]);
  asked = 0;
  is("is taken as it was, and no reading of the day is spent on it", [await month(store, NOW + 1000), asked], [[7200, 0], 0]);

  part("What the emails sold, kept ten minutes");
  store = await fresh();
  is("read in dollars", (await readMailRevenue(store))?.by, { "broadcast-one": { sales: 1, cents: 7200 } });
  asked = 0;
  is("in the same currency it is the kept one, with its size", [(await readMailRevenue(store))?.by["broadcast-one"]?.cents, asked, ((await keptMailRevenueBytes(store)) ?? 0) > 0], [7200, 0, true]);
  const inDollars = (await keptMailRevenueBytes(store)) ?? 0;
  store = await inMoney("eur");
  const sizes: unknown[] = [];
  const paid = await readMailRevenuePaid(store, null, (bytes) => sizes.push(bytes));
  is("in euros it is read again: no euro, and one sale in another currency", [paid !== "refused" && paid?.by, asked > 0], [{ "broadcast-one": { sales: 0, cents: 0, elsewhere: 1 } }, true]);
  is("and the copy in dollars that it read is counted in its size", sizes, [{ kept: ((await keptMailRevenueBytes(store)) ?? 0) + inDollars }]);
  asked = 0;
  is("in euros again it is the kept one", [(await readMailRevenue(store))?.by["broadcast-one"], asked], [{ sales: 0, cents: 0, elsewhere: 1 }, 0]);
  store = await inMoney("usd");
  is("back in dollars it is read again", [(await readMailRevenue(store))?.by["broadcast-one"]?.cents, asked > 0], [7200, true]);

  part("Today's sales, kept two minutes");
  store = await fresh();
  is("read in dollars", (await readToday(store, NOW)).sales, { sales: 1, cents: 7200 });
  asked = 0;
  is("in the same currency they are the kept ones", [(await readToday(store, NOW)).sales, asked], [{ sales: 1, cents: 7200 }, 0]);
  store = await inMoney("eur");
  is("in euros they are read again", [(await readToday(store, NOW)).sales, asked > 0], [{ sales: 0, cents: 0 }, true]);
  asked = 0;
  is("in euros again they are the kept ones", [(await readToday(store, NOW)).sales, asked], [{ sales: 0, cents: 0 }, 0]);
  store = await inMoney("usd");
  is("back in dollars they are read again", [(await readToday(store, NOW)).sales, asked > 0], [{ sales: 1, cents: 7200 }, true]);
  const day = `nl:stats:${store.statsId}:today:${new Date(NOW).toISOString().slice(0, 10)}`;
  redis.run(["SET", day, JSON.stringify({ sales: 3, cents: 900 })]);
  asked = 0;
  is("a copy from before the currency was written down is taken as it was", [(await readToday(store, NOW)).sales, asked], [{ sales: 3, cents: 900 }, 0]);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
