/**
 * Recurring revenue month by month, by what moved it (lib/mrr-movements.ts;
 * added 12 October 2026). Checked, on members whose story is known:
 *
 *   - a member who joins is new; one who left and joins again comes back;
 *   - a move to a dearer plan, read from the invoice that charged it, is a
 *     move up in the month it was made, not one leaving and one joining;
 *   - a free trial counts once it ends; another currency never counts;
 *   - the last month ends on the membership as Stripe holds it today;
 *   - ARR, the average per member, and what was kept from a year ago;
 *   - either shape of invoice line Stripe has given.
 */
import { movementsFrom, pricesFrom, type Invoice } from "@/lib/mrr-movements";
import type { Sub } from "@/lib/membership-numbers";
import { done, is, part } from "./check";

const at = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d, 12) / 1000;
const NOW = at(2026, 10, 12);

const sub = (id: string, customer: string, start: number, amount: number, over: Partial<Sub> = {}): Sub => ({
  id,
  customer,
  status: "active",
  product: "club",
  amount,
  currency: "usd",
  interval: "month",
  count: 1,
  start,
  ended: 0,
  trialEnd: 0,
  channel: "direct",
  canceledAt: 0,
  cancelCause: "",
  feedback: "",
  comment: "",
  ...over,
});

const subs = [
  sub("sub_ana", "cus_ana", at(2026, 6, 5), 4000),
  sub("sub_ben1", "cus_ben", at(2026, 5, 10), 2000, { status: "canceled", ended: at(2026, 7, 15) }),
  sub("sub_ben2", "cus_ben", at(2026, 9, 3), 2000),
  sub("sub_cy", "cus_cy", at(2026, 9, 25), 1000, { trialEnd: at(2026, 10, 2) }),
  sub("sub_dee", "cus_dee", at(2026, 1, 15), 24000, { interval: "year" }),
  sub("sub_eve", "cus_eve", at(2025, 8, 1), 3000),
  sub("sub_fay", "cus_fay", at(2025, 7, 1), 1000, { status: "canceled", ended: at(2026, 3, 5) }),
  sub("sub_gus", "cus_gus", at(2026, 2, 1), 9900, { currency: "eur" }),
];

// Ana's invoices: $20 a month, then a move to $40 on August 20 — in the older
// shape of a line, and in the newer one.
const old = (start: number, unit: number, proration = false) => ({ subscription: "sub_ana", amount: proration ? 1500 : unit, quantity: 1, proration, period: { start }, price: { unit_amount: unit, recurring: { interval: "month", interval_count: 1 } } });
const newer = (start: number, unit: number) => ({ amount: unit, quantity: 1, period: { start }, pricing: { unit_amount_decimal: String(unit) }, parent: { subscription_item_details: { subscription: "sub_ana", proration: false } } });
const invoices: Invoice[] = [
  { status: "paid", created: at(2026, 6, 5), lines: { data: [old(at(2026, 6, 5), 2000)] } },
  { status: "paid", created: at(2026, 7, 5), lines: { data: [old(at(2026, 7, 5), 2000)] } },
  { status: "paid", created: at(2026, 8, 5), lines: { data: [newer(at(2026, 8, 5), 2000)] } },
  { status: "paid", created: at(2026, 8, 20), lines: { data: [{ ...old(at(2026, 8, 20), 2000, true), amount: -800 }, old(at(2026, 8, 20), 4000, true)] } },
  { status: "paid", created: at(2026, 9, 5), lines: { data: [newer(at(2026, 9, 5), 4000)] } },
];

part("What each membership was charged at");
const prices = pricesFrom(invoices, new Map(subs.map((s) => [s.id, s])));
is("each line read, either shape, a credit left out", prices.get("sub_ana")?.map((e) => e.value), [2000, 2000, 2000, 4000, 4000]);

part("An invoice nobody paid proves no price (#4695)");
for (const status of ["draft", "open", "uncollectible", "void"]) {
  // $60 for Ana's $20 membership in July, never paid: not one month of the history moves.
  const beside = pricesFrom([...invoices, { status, created: at(2026, 7, 20), lines: { data: [old(at(2026, 7, 20), 6000)] } }], new Map(subs.map((s) => [s.id, s])));
  is(`${status}: every month as without it`, movementsFrom(subs, beside, "usd", NOW), movementsFrom(subs, prices, "usd", NOW));
  is(`${status}, one that says it has more lines: passed over too`, pricesFrom([...invoices, { status, created: at(2026, 7, 20), customer: "cus_ana", lines: { data: [], has_more: true } }], new Map(subs.map((s) => [s.id, s]))).get("sub_ana"), prices.get("sub_ana"));
}
const paidSixty = movementsFrom(subs, pricesFrom([...invoices, { status: "paid", created: at(2026, 7, 20), lines: { data: [old(at(2026, 7, 20), 6000)] } }], new Map(subs.map((s) => [s.id, s]))), "usd", NOW);
is("paid: July shows it", paidSixty.months.find((m) => m.month === "2026-07")?.expansion, 4000);

part("Months before the first paid invoice keep the price they were billed at");
{
  const both = new Map(subs.map((s) => [s.id, s]));
  const bill = (status: string, m: number, unit: number, billing_reason = "subscription_cycle"): Invoice => ({ status, billing_reason, created: at(2026, m, 5), lines: { data: [old(at(2026, m, 5), unit)] } });
  const row = (list: Invoice[], month: string) => movementsFrom(subs, pricesFrom(list, both), "usd", NOW).months.find((m) => m.month === month);
  const moved = (list: Invoice[]) => ["2026-06", "2026-09"].map((m) => [row(list, m)?.new, row(list, m)?.expansion]);
  // Ana joins in June at $20, is paused with her invoices void, and comes back in September at $40.
  const paused = [bill("void", 6, 2000), bill("void", 7, 2000), bill("void", 8, 2500), bill("paid", 9, 4000)];
  is("the pause at $20, then the move to $40, whichever way they are listed", [moved(paused), moved([...paused].reverse())], [[[2000, 0], [0, 2000]], [[2000, 0], [0, 2000]]]);
  is("only the earliest of them, and only up to the paid one", pricesFrom(paused, both).get("sub_ana")?.map((e) => e.value), [2000, 4000]);
  is("nobody paid any: the first bill's price", pricesFrom(paused.slice(0, 3), both).get("sub_ana")?.map((e) => e.value), [2000]);
  is("a change nobody paid is not that price", pricesFrom([bill("void", 6, 6000, "subscription_update"), bill("paid", 9, 4000)], both).get("sub_ana")?.map((e) => e.value), [4000]);
  is("nor is an unpaid first bill, which is no renewal", pricesFrom([bill("void", 6, 6000, "subscription_create"), bill("paid", 9, 4000)], both).get("sub_ana")?.map((e) => e.value), [4000]);
  // Ana's price goes from $20 to $40 at the renewal of July, and nobody has paid the bills since.
  const raised = (july: string) => pricesFrom([bill("paid", 6, 2000), bill(july, 7, 4000), bill("open", 8, 4000), bill("open", 9, 4000)], both);
  const forty = [{ ...subs.find((s) => s.id === "sub_ana")!, amount: 4000 }];
  const rise = (july: string, now: number) => movementsFrom(forty, raised(july), "usd", now).months.filter((m) => m.expansion).map((m) => [m.month, m.expansion]);
  is("a rise nobody has paid yet is drawn in the month being read, and in its own month once paid", [rise("open", at(2026, 9, 20)), rise("open", at(2026, 10, 20)), rise("paid", at(2026, 9, 20))], [[["2026-09", 2000]], [["2026-10", 2000]], [["2026-07", 2000]]]);
  // The void bill of August also bills a change made on July 10 at $60, undone since; the membership itself is at $20.
  const mixed: Invoice = { ...bill("void", 8, 2000), lines: { data: [old(at(2026, 7, 10), 6000, true), old(at(2026, 8, 5), 2000)] } };
  is("nor is one billed beside the period itself", pricesFrom([mixed, bill("paid", 9, 4000)], both).get("sub_ana")?.map((e) => e.value), [2000, 4000]);
  is("nor is a bill cut short", pricesFrom([{ ...bill("void", 6, 6000), lines: { data: [old(at(2026, 6, 5), 6000)], has_more: true } }, bill("paid", 9, 4000)], both).get("sub_ana")?.map((e) => e.value), [4000]);
  is("one after the first paid one changes nothing", pricesFrom([bill("paid", 6, 2000), bill("void", 7, 6000)], both).get("sub_ana")?.map((e) => e.value), [2000]);
}

part("Month by month");
const moves = movementsFrom(subs, prices, "usd", NOW);
const row = (month: string) => moves.months.find((m) => m.month === month)!;
is("from the first month anything was paid", moves.months[0].month, "2025-11");
is("June: Ana joins", [row("2026-06").new], [2000]);
is("July: Ben leaves", [row("2026-07").canceled], [2000]);
is("August: Ana moves up, the month she did", [row("2026-08").expansion, row("2026-08").new, row("2026-08").canceled], [2000, 0, 0]);
is("September: Ben comes back", [row("2026-09").reactivated, row("2026-09").new], [2000, 0]);
is("October: Cy, once the trial ended", row("2026-10").new, 1000);
is("March: Fay leaves; January: Dee joins, a yearly membership as a month", [row("2026-03").canceled, row("2026-01").new], [1000, 2000]);
is("the last month ends on today's memberships, euros left out", [row("2026-10").end, row("2026-10").members], [12000, 5]);
is("each month starts where the last ended", moves.months.every((m, i) => i === 0 || m.start === moves.months[i - 1].end), true);

part("ARR, per member, and kept from a year ago");
is("a year at this rate, and per paying member", [moves.arr, moves.arpu], [144000, 2400]);
is("Eve stayed and Fay left: three quarters kept", moves.nrr, 0.75);
is("nobody paying a year ago: nothing to say", movementsFrom([subs[0]], prices, "usd", NOW).nrr, null);

done();
