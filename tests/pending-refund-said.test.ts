/**
 * A refund that Stripe lists as pending is counted in the numbers, and some panels did not say so (#4369): the money
 * kept by currency, the sales with a discount, the table of channels and the table of products. The real reading of the sales, with a stand-in
 * for Stripe, and the real panels. Synthetic only.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { DiscountImpact } from "@/components/discount-impact";
import { KeptByCurrency } from "@/components/kept-by-currency";
import { StatsPanel } from "@/components/stats-panel";
import { numbersContext } from "@/lib/numbers-ask";
import { readSales, readStats, studioStats, type StatsData } from "@/lib/stats";
import { claimHandle, ensureStatsId, setStripeAccount, storeForEmail } from "@/lib/store";
import { done, is, part } from "./check";
import { find, mount, texts } from "./client-hooks";

process.env.STRIPE_SECRET_KEY = "sk_test_cashflow_stand_in";
const OWNER = "pending-refund@example.com", NOW = Date.parse("2026-10-13T12:00:00Z"), INTENT = "pi_pendingrefund01";
const SAID = "A refund still pending in Stripe is counted too. If it fails, it is left out.";
let status = "pending";
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input)), list = (data: unknown[]) => Response.json({ object: "list", data, has_more: false });
  if (url.pathname.endsWith("/checkout/sessions")) return list([{
    id: "cs_test_pendingrefund01", status: "complete", payment_status: "paid", amount_total: 5_000, currency: "usd", created: NOW / 1000, payment_intent: INTENT,
    customer_details: { email: "buyer@example.com" }, total_details: { amount_discount: 500 }, metadata: { store: "pendingrefund", product: "p1", channel: "instagram" },
  }]);
  if (url.pathname.endsWith("/refunds")) return list([{ id: "re_pendingrefund01", object: "refund", status, amount: 1_000, currency: "usd", created: NOW / 1000, payment_intent: INTENT }]);
  return list([]);
}) as typeof fetch;

async function main(): Promise<void> {
  await claimHandle(OWNER, "pendingrefund", "Pending refund", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_pendingrefund01", true);
  const store = (await storeForEmail(OWNER))!;
  const read = async (now: string): Promise<StatsData> => {
    status = now;
    const stats = (await readStats(store, NOW))!, sales = await readSales(store, NOW);
    return studioStats(store, stats, sales, "ok", [{ id: "p1", name: "A guide", priceCents: 5_000 }] as never);
  };
  /** The panel as it is after the button of a period is pressed. */
  const panel = async (data: StatsData, period = "90 days") => {
    const shown = await mount(StatsPanel as never, { data, canExport: false, askHeard: false } as never);
    const button = find(shown.tree(), (n) => n.type === "button" && texts(n).join("").trim() === period)[0];
    (button.props as { onClick: () => void }).onClick();
    await shown.settle();
    const words = texts(shown.tree()).join("");
    shown.unmount();
    return words;
  };
  const waiting = await read("pending"), failed = await read("failed");

  part("The sentence is true of what is counted");
  const line = (data: StatsData) => data.kept!.d90.lines.map((row) => [row.refundCents, row.keptCents]);
  is("pending: counted", [line(waiting), waiting.refundsByProduct?.p1, waiting.discounts?.rows?.map((row) => row.refunded)], [[[1_000, 4_000]], { refunds: 1, cents: 1_000 }, [1]]);
  is("failed: left out", [line(failed), failed.refundsByProduct?.p1, failed.discounts?.rows?.map((row) => row.refunded)], [[[0, 5_000]], undefined, [0]]);

  part("Each panel with a refund figure says it");
  const discounts = (refundsRead: boolean) => renderToStaticMarkup(createElement(DiscountImpact, { rows: waiting.discounts!.rows!, refundsRead, currency: "usd" }));
  is("the money kept by currency", renderToStaticMarkup(createElement(KeptByCurrency, { data: waiting, range: "d90" })).includes(SAID), true);
  is("the sales with a discount", discounts(true).includes(SAID), true);
  is("not when their refunds are not shown", discounts(false).includes(SAID), false);
  const channels = (words: string) => words.slice(words.indexOf("Read from your own Stripe account"), words.indexOf("Page views are the times"));
  is("the table of channels", channels(await panel(waiting)).includes(SAID), true);
  is("not without its refunds", [channels(await panel(failed)).includes("the money that actually arrived"), channels(await panel(failed)).includes(SAID)], [true, false]);
  const table = (words: string) => words.slice(words.indexOf("Page views are the times"), words.indexOf("Take your numbers with you"));
  is("the table of products", table(await panel(waiting)).includes(SAID), true);
  is("not without its refunds", [table(await panel(failed)).includes("it has no sales."), table(await panel(failed)).includes(SAID)], [true, false]);
  const week = table(await panel(waiting, "7 days"));
  is("nor over 7 days, where the table has no refunds", [week.includes("it has no sales."), week.includes(SAID)], [true, false]);
  const told = (data: StatsData) => (numbersContext(data).discounts_last_90_days as Record<string, unknown>[]).map((row) => row.refunded_sales_including_pending_refunds);
  is("and what the AI is given about discounts", [told(waiting), told(failed)], [[1], [0]]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
