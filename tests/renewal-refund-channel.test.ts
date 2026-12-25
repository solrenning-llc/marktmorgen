/**
 * What was given back of a membership's renewal is put under the channel the
 * membership was sold through, as the renewal itself is (#4375; lib/stats.ts
 * readSales). Until then a refund or a dispute of a renewal was under no
 * channel, and one refund of one renewal made the whole 90-day table of money
 * by source wait for "complete figures". Only a payment the account's own list
 * of invoice payments shows to be the store's alone is placed: a list cut
 * short or unread, or a payment that also paid somebody else's invoice, leaves
 * it unmatched, as before. The page says how renewals and refunds are dated
 * (#4369, #4371). Synthetic store; Stripe is answered here.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { KeptByCurrency } from "@/components/kept-by-currency";
import { readSales, type StatsData } from "@/lib/stats";
import { claimHandle, ensureStatsId, setStripeAccount, storeForEmail } from "@/lib/store";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_cashflow_stand_in";
const NOW = Date.parse("2026-12-20T12:00:00Z");
const DAY = 86_400;
const at = (days: number) => NOW / 1000 - days * DAY;
let sessions: Record<string, unknown>[] = [];
let invoices: Record<string, unknown>[] = [];
let refunds: Record<string, unknown>[] = [];
let disputes: Record<string, unknown>[] = [];
let payments: Record<string, unknown>[] = [];
let bulk: "whole" | "cut" | "down" = "whole";
let bulkReads = 0;
/** Whether a payment asked for alone is answered, and invoices only that answer carries. */
let alone = true;
let older: Record<string, unknown>[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const list = (data: unknown[], more = false) => new Response(JSON.stringify({ object: "list", data, has_more: more }), { status: 200 });
  const path = url.pathname.replace("/v1", "");
  if (path === "/checkout/sessions") return list(sessions);
  if (path === "/invoices") return list(invoices);
  if (path === "/refunds") return list(refunds);
  if (path === "/disputes") return list(disputes);
  if (path === "/invoice_payments") {
    const intent = url.searchParams.get("payment[payment_intent]");
    if (intent) {
      if (!alone) return new Response("{}", { status: 503 });
      const rows = payments.filter((row) => (row.payment as { payment_intent?: string }).payment_intent === intent);
      const whole = (row: Record<string, unknown>) => ({ ...row, invoice: [...invoices, ...older].find((i) => i.id === row.invoice) ?? row.invoice });
      return list(rows.slice(0, 1).map(whole), rows.length > 1);
    }
    bulkReads += 1;
    if (bulk === "down") return new Response("{}", { status: 503 });
    if (bulk === "whole") return list(payments);
    return list(bulkReads === 1 ? payments : [pay(`inpay_more${bulkReads}`, `in_other${bulkReads}`, `pi_other${bulkReads}00`)], true);
  }
  return list([]);
}) as typeof fetch;
const metadata = (channel?: string) => ({ store: "harbor", product: "club", ...(channel === undefined ? {} : { channel }) });
const renewal = (id: string, channel?: string, more: Record<string, unknown> = {}) => ({
  id, object: "invoice", status: "paid", billing_reason: "subscription_cycle", amount_paid: 5000, currency: "usd", created: at(3),
  parent: { subscription_details: { metadata: metadata(channel) } }, ...more,
});
const pay = (id: string, invoice: string, intent: string) => ({ id, object: "invoice_payment", invoice, status: "paid", payment: { type: "payment_intent", payment_intent: intent } });
const refund = (intent: string, cents: number, more: Record<string, unknown> = {}) => ({ id: `re_${intent}`, object: "refund", status: "succeeded", amount: cents, currency: "usd", created: at(1), payment_intent: intent, ...more });
const dispute = (intent: string, cents: number) => ({ id: `dp_${intent}`, object: "dispute", status: "needs_response", amount: cents, currency: "usd", created: at(1), payment_intent: intent });

async function main(): Promise<void> {
  redis.clear();
  const owner = "harbor-owner@example.com";
  await claimHandle(owner, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(owner);
  await setStripeAccount(owner, "acct_TestHarbor001", true);
  const store = (await storeForEmail(owner))!;
  const read = async () => {
    bulkReads = 0;
    const quiet = console.error;
    console.error = () => {};
    try {
      return (await readSales(store, NOW))!;
    } finally {
      console.error = quiet;
    }
  };

  part("A renewal sold through the newsletter, $10 of its $50 given back");
  invoices = [renewal("in_letter", "newsletter")];
  payments = [pay("inpay_1", "in_letter", "pi_letter0001")];
  refunds = [refund("pi_letter0001", 1000)];
  let out = await read();
  is("the refund is under the newsletter, in every window", [out.refundsIn!.d7, out.refundsIn!.d30, out.refundsIn!.d90], Array(3).fill([{ source: "newsletter", refunds: 1, cents: 1000 }]));
  is("so the figures are complete, and the table by source shows", out.cashflowComplete, true);
  is("$40 kept, all of it on the newsletter", [out.keptIn!.d7.lines[0].keptCents, out.keptIn!.d7.unattributed], [4000, { direct: 0, unrecorded: 0 }]);
  is("the account's invoice payments are read once", bulkReads, 1);

  part("The other ways a renewal says where it was sold");
  invoices = [renewal("in_plain", "direct"), renewal("in_old"), renewal("in_change", "podcast", { billing_reason: "subscription_update" })];
  payments = [pay("inpay_1", "in_plain", "pi_plain00001"), pay("inpay_2", "in_old", "pi_old0000001"), pay("inpay_3", "in_change", "pi_change0001")];
  refunds = [refund("pi_plain00001", 300), refund("pi_change0001", 200)];
  out = await read();
  is("direct, and a plan change charged at once", out.refundsIn!.d90, [{ source: "", refunds: 1, cents: 300 }, { source: "podcast", refunds: 1, cents: 200 }]);
  refunds = [refund("pi_old0000001", 100)];
  out = await read();
  is("sold before channels were written down: said as unrecorded, never a guess, and everything was read", [out.refundsIn!.d90, out.cashflowComplete], [[{ source: "unrecorded", refunds: 1, cents: 100 }], true]);
  refunds = [refund("pi_old0000001", 100), refund("pi_nobody00001", 100)];
  is("a refund nobody can place still leaves the figures waiting", (await read()).cashflowComplete, false);

  part("A dispute of a renewal");
  invoices = [renewal("in_letter", "newsletter")];
  payments = [pay("inpay_1", "in_letter", "pi_letter0001")];
  refunds = [];
  disputes = [dispute("pi_letter0001", 5000)];
  out = await read();
  is("under the newsletter too", [out.disputesIn!.d90, out.keptIn!.d90.lines[0].keptCents], [[{ source: "newsletter", disputes: 1, cents: 5000 }], 0]);
  disputes = [];

  part("The first payment of a membership, whose checkout names only its invoice");
  sessions = [{ id: "cs_test_club0001", object: "checkout.session", mode: "subscription", payment_status: "paid", status: "complete", amount_total: 5000, currency: "usd", created: at(2), invoice: "in_first", metadata: metadata("instagram") }];
  payments = [pay("inpay_1", "in_first", "pi_first00001")];
  refunds = [refund("pi_first00001", 700)];
  out = await read();
  is("its refund is under the checkout's channel, and the product's", [out.refundsIn!.d90, out.refundsByProduct], [[{ source: out.bySource[0].source, refunds: 1, cents: 700 }], { club: { refunds: 1, cents: 700 } }]);
  is("and that is a real channel", out.bySource[0].source, "instagram");
  const opening = renewal("in_first", undefined, { billing_reason: "subscription_create" });
  older = [opening];
  for (const state of ["cut", "down"] as const) {
    bulk = state;
    out = await read();
    is(`the list ${state}: the payment's own invoice says the same, product and channel`, [out.refundsIn!.d90, out.refundsByProduct, out.cashflowComplete], [[{ source: "instagram", refunds: 1, cents: 700 }], { club: { refunds: 1, cents: 700 } }, true]);
  }
  bulk = "whole";
  sessions = [];
  payments = [pay("inpay_1", "in_first", "pi_first00001")];
  older = [{ ...opening, created: at(200) }];
  out = await read();
  is("first paid before what is read of sales: under its product all the same", [out.refundsByProduct, out.cashflowComplete], [{ club: { refunds: 1, cents: 700 } }, true]);
  older = [renewal("in_first", "podcast", { created: at(200) })];
  is("control: a renewal's is under no product, which the page says", (await read()).refundsByProduct, {});
  older = [];

  part("One payment of several invoices");
  sessions = [];
  invoices = [renewal("in_a", "newsletter"), renewal("in_b", "newsletter"), renewal("in_c", "podcast")];
  refunds = [refund("pi_shared0001", 900)];
  payments = [pay("inpay_1", "in_a", "pi_shared0001"), pay("inpay_2", "in_b", "pi_shared0001")];
  is("both sold through the newsletter: there", (await read()).refundsIn!.d90, [{ source: "newsletter", refunds: 1, cents: 900 }]);
  payments = [pay("inpay_1", "in_a", "pi_shared0001"), pay("inpay_2", "in_c", "pi_shared0001")];
  is("sold through two channels: neither", (await read()).refundsIn!.d90, [{ source: "unrecorded", refunds: 1, cents: 900 }]);
  payments = [pay("inpay_1", "in_a", "pi_shared0001"), pay("inpay_2", "in_somebody_else", "pi_shared0001")];
  is("one that is not the store's: not placed", (await read()).refundsIn!.d90, [{ source: "unrecorded", refunds: 1, cents: 900 }]);
  payments = [pay("inpay_1", "in_a", "pi_shared0001"), { ...pay("inpay_2", "in_b", "pi_shared0001"), status: "a_new_status" }];
  is("one whose status is not known: not placed", (await read()).refundsIn!.d90, [{ source: "unrecorded", refunds: 1, cents: 900 }]);

  part("The account's list could not be read whole");
  invoices = [renewal("in_a", "newsletter", { payment_intent: "pi_shared0001" })];
  payments = [pay("inpay_1", "in_a", "pi_shared0001")];
  for (const state of ["cut", "down"] as const) {
    bulk = state;
    out = await read();
    is(`${state}: the payment's own invoice places it, and the figures are complete`, [out.refundsIn!.d90, out.cashflowComplete], [[{ source: "newsletter", refunds: 1, cents: 900 }], true]);
    alone = false;
    out = await read();
    is(`${state}, and the payment alone not answered: not placed, even when the invoice names the payment, and the figures wait`, [out.refundsIn!.d90[0].source, out.cashflowComplete], ["unrecorded", false]);
    alone = true;
  }
  const one = refunds;
  payments = Array.from({ length: 12 }, (_, i) => pay(`inpay_m${i}`, "in_a", `pi_many${i}00000`));
  refunds = payments.map((row, i) => refund((row.payment as { payment_intent: string }).payment_intent, 100, { id: `re_many${i}` }));
  is("ten are asked for alone at most, and the rest are said as unrecorded", (await read()).refundsIn!.d90, [{ source: "newsletter", refunds: 10, cents: 1000 }, { source: "unrecorded", refunds: 2, cents: 200 }]);
  refunds = one;
  payments = [pay("inpay_1", "in_a", "pi_shared0001")];
  bulk = "whole";
  is("read again: placed", (await read()).refundsIn!.d90[0].source, "newsletter");

  part("A renewal invoiced before the 90 days, given back inside them");
  older = [renewal("in_old95", "podcast", { created: at(95) })];
  payments = [pay("inpay_9", "in_old95", "pi_shared0001")];
  out = await read();
  is("its own invoice places it", [out.refundsIn!.d90, out.cashflowComplete], [[{ source: "podcast", refunds: 1, cents: 900 }], true]);
  alone = false;
  is("not answered: not placed", (await read()).refundsIn!.d90[0].source, "unrecorded");
  alone = true;

  part("Nothing given back, or only of sales that name their payment");
  refunds = [];
  await read();
  is("no list is read for it", bulkReads, 0);

  part("What the page says about the dates");
  refunds = [refund("pi_shared0001", 900, { status: "pending" })];
  out = await read();
  const html = renderToStaticMarkup(createElement(KeptByCurrency, { data: { kept: out.keptIn, currency: "usd" } as unknown as StatsData, range: "d30" }));
  is("a refund Stripe has not finished is taken out already", out.keptIn!.d30.lines[0].refundCents, 900);
  is("and the page says so", html.includes("A refund that Stripe shows as pending is taken out already; one that fails is put back."), true);
  is("and which day a renewal belongs to", html.includes("A renewal belongs to the day its invoice was made, even when it was paid later."), true);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
