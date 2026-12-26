/**
 * A store's money figures are kept a few minutes, or a day, under the store's own numbers id. The creator connects
 * another Stripe account, or changes the store's currency, and the id stays: the kept figures were shown as the new
 * account's, or in the new currency ($72.00 read as 72.00 euros). Each copy now says which account and currency it was
 * read under, and is a copy only for those (lib/read-under.ts; #4694, #4701, #4707).
 *
 * Every kept money figure is read here through the store's own doors, with a synthetic Stripe that holds one sale of
 * $72.00 from an email, one membership of $72.00 and one recovered renewal of $72.00 in account A, and nothing in B.
 */
import { broadcastMoney, readMailRevenue } from "@/lib/mail-revenue";
import { keptNumbersWithin, membershipNumbers } from "@/lib/membership-numbers";
import { readEarningsYear } from "@/lib/earnings-read";
import { recoveryReport } from "@/lib/payment-recovery-report";
import { broadcastCampaigns } from "@/lib/mail-links";
import { claimHandle, ensureStatsId, setCurrency, setStripeAccount, storeForEmail, type Store } from "@/lib/store";
import { buyerLedger } from "@/lib/segments";
import { memberHealth } from "@/lib/member-health";
import { readAllTimeSales, readToday } from "@/lib/stats";
import { STORE_READINGS_PER_DAY } from "@/lib/store-reading-rules";
import { ReadingsUsed, keptMembers, keptMembersCopy, keptSales, keptStats } from "@/lib/store-readings";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_money_read_under";
const OWNER = "under@example.com";
const [A, B] = ["acct_1TestUnderA001", "acct_1TestUnderB001"];
const EMAIL = "b_under0001";
const NOW = Date.now();
const at = Math.floor(NOW / 1000);
const SALE_AT = at - 3_600;
let asked: string[] = [];

const rows: Record<string, object[]> = {
  "/v1/checkout/sessions": [{
    id: "cs_test_under0001", object: "checkout.session", created: SALE_AT, status: "complete", payment_status: "paid", mode: "payment", amount_total: 7_200, currency: "usd",
    customer_details: { email: "buyer@example.com" }, payment_intent: "pi_test_under0001",
    metadata: { store: "under", product: "p1", utm_source: "email", utm_campaign: broadcastCampaigns(EMAIL)[0] },
  }],
  "/v1/subscriptions": [{
    id: "sub_Under000001", object: "subscription", status: "active", currency: "usd", start_date: at - 90 * 86_400, customer: { id: "cus_Under000001", object: "customer", email: "member@example.com" },
    metadata: { store: "under", product: "club" }, items: { data: [{ quantity: 1, current_period_end: at + 86_400, price: { unit_amount: 7_200, recurring: { interval: "month", interval_count: 1 } } }] },
  }],
  "/v1/invoices": [{
    id: "in_Under000001", object: "invoice", status: "paid", created: at - 86_400, currency: "usd", amount_paid: 7_200, attempt_count: 2, paid_out_of_band: false, billing_reason: "subscription_cycle",
    status_transitions: { paid_at: at - 3_600, finalized_at: at - 86_400 }, parent: { type: "subscription_details", subscription_details: { subscription: "sub_Under000001", metadata: { store: "under", product: "club" } } },
  }],
};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.origin !== "https://api.stripe.com") throw new Error(`unexpected synthetic request to ${url.origin}`);
  const account = new Headers(init?.headers).get("stripe-account");
  asked.push(String(account));
  return Response.json({ object: "list", data: (account === A && rows[url.pathname]) || [], has_more: false });
}) as typeof fetch;

/** What each kept figure says of the account: [currency, cents in it, sales or renewals in another]. */
const figures: [string, (store: Store) => Promise<unknown>, [unknown, unknown, unknown]][] = [
  ["what an email sold (#4701)", async (store) => {
    const money = broadcastMoney(await readMailRevenue(store), EMAIL);
    return money && [money.cents, money.elsewhere ?? 0];
  }, [[7_200, 0], [0, 1], null]],
  ["the memberships' revenue a month (#4694)", async (store) => {
    const numbers = await membershipNumbers(store);
    return numbers && [numbers.currency, numbers.mrr];
  }, [["usd", 7_200], ["eur", 0], ["usd", 0]]],
  ["the renewals recovered (#4694)", async (store) => {
    const report = await recoveryReport(store);
    return report && [report.currency, report.cents, report.elsewhere];
  }, [["usd", 7_200, 0], ["eur", 0, 1], ["usd", 0, 0]]],
  ["the studio's sales (#4707)", async (store) => {
    const { value } = await keptSales(store);
    return value && [value.totals.d90.cents, value.elsewhere ?? 0];
  }, [[7_200, 0], [0, 1], [0, 0]]],
  ["the studio's memberships", async (store) => {
    const numbers = await keptMembers(store);
    return numbers && [numbers.currency, numbers.mrr];
  }, [["usd", 7_200], ["eur", 0], ["usd", 0]]],
  ["today's sales", async (store) => {
    const { sales } = await readToday(store, SALE_AT * 1000);
    return sales && [sales.sales, sales.cents];
  }, [[1, 7_200], [0, 0], [0, 0]]],
  ["all-time sales", async (store) => {
    const all = await readAllTimeSales(store);
    return all && [all.currency, all.totals.cents, all.elsewhere];
  }, [["usd", 7_200, 0], ["eur", 0, 1], ["usd", 0, 0]]],
  ["the members' scores", async (store) => {
    const health = await memberHealth(store);
    return health && [health.currency, health.members.map((m) => `${m.email} ${m.monthly} ${m.own?.currency}`).join(), health.unscored];
  }, [["usd", "member@example.com 7200 usd", 0], ["eur", "member@example.com 0 usd", 0], ["usd", "", 0]]],
  ["what each buyer spent", async (store) => {
    const { buyers } = await buyerLedger(store);
    return buyers.get("buyer@example.com")?.cents ?? "no buyer";
  }, [7_200, 0, "no buyer"]],
  ["the year's earnings", async (store) => {
    const year = (await readEarningsYear(store, "UTC"))?.value;
    return JSON.stringify(year).includes("7200");
  }, [true, true, false]],
];

async function shop(): Promise<Store> {
  redis.clear();
  await claimHandle(OWNER, "under", "Under House", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, A, true);
  asked = [];
  return (await storeForEmail(OWNER))!;
}
const again = async () => (await storeForEmail(OWNER))!;

async function main(): Promise<void> {
  for (const [what, read, [inA, inEuros, inB]] of figures) {
    part(what);
    const store = await shop();
    is("read from account A", [await read(store), asked.length > 0], [inA, true]);
    asked = [];
    is("kept: the same figure, nobody asked", [await read(await again()), asked], [inA, []]);
    await setCurrency(OWNER, "eur");
    is("the store now sells in euros: read again, the dollars never shown as euros", [await read(await again()), asked.length > 0], [inEuros, true]);
    asked = [];
    is("and that is kept", [await read(await again()), asked], [inEuros, []]);
    await shop();
    await read(await again());
    asked = [];
    await setStripeAccount(OWNER, B, true);
    is("account B connected: read again from B alone, nothing of A shown", [await read(await again()), asked.length > 0 && asked.every((account) => account === B)], [inB, true]);
    if (what === "the members' scores") {
      asked = [];
      is("a store with no members: kept as well, nobody asked", [await read(await again()), asked], [inB, []]);
    }
  }

  part("The day's readings used up: the old figure is not shown instead");
  const store = await shop();
  await keptSales(store);
  await keptMembers(store);
  await keptStats(store);
  redis.run(["SET", `nl:reading:day:${store.statsId}:${new Date().toISOString().slice(0, 10)}`, String(STORE_READINGS_PER_DAY), "EX", 86_400]);
  is("(control) the same account and currency: the kept one", (await keptSales(store)).value?.totals.d90.cents, 7_200);
  await setCurrency(OWNER, "eur");
  is("in euros: the day's readings are used, and no figure", await keptSales(await again()).then((kept) => kept.value?.totals.d90.cents, (error) => error instanceof ReadingsUsed), true);
  is("the visits are the store's own: still shown", (await keptStats(await again()))?.stale, false);

  part("Copies read without asking Stripe");
  const own = await shop();
  await membershipNumbers(own);
  await keptMembers(own);
  is("(control) both there", [(await keptNumbersWithin(own, 100_000))?.mrr, ((await keptMembersCopy(own)) as { value: { mrr: number } }).value.mrr], [7_200, 7_200]);
  await setStripeAccount(OWNER, B, true);
  const other = await again();
  is("another account: neither is", [await keptNumbersWithin(other, 100_000), await keptMembersCopy(other)], [null, null]);
  redis.run(["SET", `nl:reading:members:${own.statsId}`, "[]"]);
  is("a copy that is no reading at all: unknown, not none", await keptMembersCopy(own), "unknown");
  is("and no account is told which one it was", JSON.stringify(await membershipNumbers(own)).includes("acct_"), false);
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
