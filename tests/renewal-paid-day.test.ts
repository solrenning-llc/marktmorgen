/**
 * #4371: a renewal paid after a retry was counted on the day its invoice was made, and one made before the window but
 * paid in it was not read. It is now counted on the day its money came in. Synthetic invoices, no network.
 */
import { readRenewalPayments, readSales, renewalEntries, renewalsFrom } from "@/lib/stats";
import { claimHandle, ensureStatsId, setStripeAccount, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const NOW = Date.UTC(2026, 10, 12, 12);
const DAY = 86_400;
const daysAgo = (days: number) => NOW / 1000 - days * DAY;
const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
const invoice = (id: string, created: number, paidAt: number | null, cents = 7500) => ({
  id, object: "invoice", status: "paid", billing_reason: "subscription_cycle", amount_paid: cents, currency: "usd", created, customer_email: "jo@example.com", payment_intent: `pi_${id}`,
  ...(paidAt === null ? {} : { status_transitions: { paid_at: paidAt } }),
  subscription_details: { metadata: { store: "harbor", product: "club01", channel: "newsletter" } },
});
/** What the account holds, newest first; the list answers as Stripe's does, by when an invoice was made. */
let held: ReturnType<typeof invoice>[] = [];
let calls = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const from = Number(url.searchParams.get("created[gte]") ?? 0);
  if (url.pathname.endsWith("/invoices")) calls += 1;
  const all = url.pathname.endsWith("/invoices") ? held.filter((each) => each.created >= from) : [];
  const start = all.findIndex((each) => each.id === url.searchParams.get("starting_after")) + 1;
  return new Response(JSON.stringify({ object: "list", data: all.slice(start, start + 100), has_more: all.length > start + 100 }));
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_renewals_only_a_stand_in";
  await claimHandle("owner@example.com", "harbor", "Harbor Kitchen", "");
  await ensureStatsId("owner@example.com");
  await setStripeAccount("owner@example.com", "acct_1TestHarbor0001", true);
  const store = (await storeForEmail("owner@example.com"))!;

  part("Made on Nov 3, paid after a retry on Nov 11, read on Nov 12");
  const late = invoice("in_late", daysAgo(9), daysAgo(1));
  const report = renewalsFrom(store, [late], NOW, "usd");
  is("in the last 7 days", [report.d7.cents, report.d30.cents], [7500, 7500]);
  is("on Nov 11 in its channel", report.bySourceDay.newsletter, { "2026-11-11": 7500 });
  is("on Nov 11 in what was kept", renewalEntries(store, [late])[0]?.day, "2026-11-11");
  held = [late];
  is("and as the buyer's last payment", (await readRenewalPayments(store, 0, 1)).rows[0]?.created, daysAgo(1) * 1000);
  is("one that does not say when is dated by when it was made", renewalEntries(store, [invoice("in_old", daysAgo(9), null)])[0]?.day, "2026-11-03");

  for (const odd of [true, [5], "1793707200", 0, -5, 1.5, Infinity]) {
    is(`nor one that says ${JSON.stringify(odd)}`, renewalEntries(store, [{ ...invoice("in_odd", daysAgo(9), null), status_transitions: { paid_at: odd } }])[0]?.day, "2026-11-03");
  }

  part("The reading of 90 days");
  held = [
    invoice("in_now", daysAgo(5), daysAgo(5), 1),
    invoice("in_before", daysAgo(95), daysAgo(80), 20),
    invoice("in_longest", daysAgo(150), daysAgo(89), 300),
    invoice("in_gone", daysAgo(100), daysAgo(95), 4000),
  ];
  const read = (await readSales(store, NOW))!.renewals!;
  is("made before it and paid in it: counted; paid before it: not", [read.d90.cents, read.d90.payments, read.partial], [321, 3, false]);
  is("each on its own day", read.bySourceDay?.newsletter, { [day(daysAgo(5))]: 1, [day(daysAgo(80))]: 20, [day(daysAgo(89))]: 300 });

  part("A store with more invoices than the ten pages that are read");
  const many = (perDay: number) => Array.from({ length: 152 * perDay }, (_, n) => invoice(`in_many${n}`, daysAgo(0.05 + n / perDay), daysAgo(0.05 + n / perDay), 1));
  const readMany = async (perDay: number) => { held = many(perDay); calls = 0; const it = (await readSales(store, NOW))!.renewals!; return [it.d90.payments, it.partial, calls]; };
  is("control: the 152 days fit: whole", await readMany(6), [540, false, 10]);
  is("the 90 days fit, and one made before them may be left: partial", await readMany(9), [810, true, 10]);
  is("the 90 days do not: partial, in ten calls and no more", await readMany(12), [1000, true, 10]);
  done();
}
void main();
