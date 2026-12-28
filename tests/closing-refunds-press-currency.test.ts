/**
 * What the creator reads after pressing "Refund" on a closing store's review screen, for a member whose payment was
 * charged in another currency than its invoice (#4715, read before review). Nothing can be sent for it, and the press
 * said "Not done yet: 1. Reload the page and press the button again", for ever. The real button, the real route, a real
 * session and the real lib/closing-refunds.ts, with a stand-in for Stripe. Synthetic data only.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/closing-refunds/route";
import { ClosingRefundsConfirm } from "@/components/closing-refunds-confirm";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { reviewMark, unusedRows } from "@/lib/closing-refunds";
import { FINAL_INDEX, paidKey, workKey } from "@/lib/closing-holds";
import { closingOf } from "@/lib/plan-closing";
import { claimHandle, ensureStatsId, setStripeAccount, storeFolder, storeForEmail } from "@/lib/store";
import { mount } from "./client-hooks";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "press-currency-owner@example.com";
const INVOICE = "in_presscurrency1";
const PAYMENT = "pi_presscurrency1";

let cookie = "";
let sent = 0;
/** What the charge says that it was made in. */
let made: unknown = "usd";
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (String(input) === "/api/store/closing-refunds") {
    const headers = { ...(init?.headers as Record<string, string>), origin: "https://marktmorgen.com", host: "marktmorgen.com", cookie };
    return POST(new NextRequest("https://marktmorgen.com/api/store/closing-refunds", { method: "POST", headers, body: String(init?.body) }));
  }
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (path === "/balance") return Response.json({ object: "balance", available: [{ amount: 100_000, currency: "usd" }] });
  if (path === `/invoices/${INVOICE}`) return Response.json({ id: INVOICE, object: "invoice", payment_intent: PAYMENT });
  if (path === "/invoice_payments") {
    return Response.json({ object: "list", has_more: false, data: [{ id: "inpay_presscurrency1", object: "invoice_payment", invoice: INVOICE, status: "paid", amount_paid: 2000, payment: { type: "payment_intent", payment_intent: PAYMENT } }] });
  }
  if (path === `/payment_intents/${PAYMENT}`) {
    return Response.json({ id: PAYMENT, object: "payment_intent", latest_charge: { id: "ch_presscurrency1", payment_intent: PAYMENT, amount: 2000, currency: made, amount_refunded: 0, disputed: false, balance_transaction: { source: "ch_presscurrency1", amount: 2000, currency: "usd", exchange_rate: null } } });
  }
  if (path === "/refunds" && init?.method === "POST") {
    sent += 1;
    return Response.json({ id: "re_presscurrency1", object: "refund", amount: Number(new URLSearchParams(String(init.body)).get("amount")), currency: "usd", payment_intent: PAYMENT, status: "succeeded", metadata: { closing_refund: INVOICE } });
  }
  if (path === "/refunds") return Response.json({ object: "list", has_more: false, data: [] });
  throw new Error(`nothing else is called: ${path}`);
}) as typeof fetch;

type Node = { type?: unknown; props?: { children?: unknown; onClick?: () => unknown } };
const all = (node: unknown, type: string): Node[] =>
  Array.isArray(node) ? node.flatMap((child) => all(child, type)) : node && typeof node === "object" ? [...((node as Node).type === type ? [node as Node] : []), ...all((node as Node).props?.children, type)] : [];

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_press_currency_synthetic";
  const quiet = console.error;
  console.error = () => {};
  await claimHandle(OWNER, "presscurrency", "Press Currency", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_presscurrency");
  cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const store = (await storeForEmail(OWNER))!;
  (globalThis as { __pinnedStore?: string }).__pinnedStore = store.sid;
  redis.run(["ZADD", FINAL_INDEX, Date.now(), OWNER]);
  const folder = (await storeFolder(OWNER))!;

  /** One press, with half of a $20 month unused, and what the screen says after it. */
  const press = async (currency: unknown): Promise<unknown[]> => {
    made = currency;
    sent = 0;
    const closing = (await closingOf(store))!;
    const start = Math.floor(closing.day / 1000);
    redis.run(["DEL", paidKey(folder)]);
    redis.run(["HSET", paidKey(folder), "sub_presscurrency1", JSON.stringify({ inv: INVOICE, amt: 2000, tot: 2000, cur: "usd", ps: start - 15 * 86_400, pe: start + 15 * 86_400, e: "member@example.com" })]);
    redis.run(["HSET", workKey(folder), "calls", 60, "rcalls", 60]);
    const screen = await mount(ClosingRefundsConfirm, { mark: reviewMark(await unusedRows(store, closing.day)), label: "Refund", back: "/studio" });
    await all(screen.tree(), "button")[0].props!.onClick!();
    await screen.settle();
    const lines = all(screen.tree(), "p").map((p) => p.props?.children).filter((said): said is string => typeof said === "string");
    screen.unmount();
    // The first line only sums up: with nothing sent, what is said beneath it is what is held here.
    return [sent, ...(sent ? lines : lines.slice(1))];
  };

  part("Was RED: charged in yen, on an invoice in dollars");
  is("nothing is sent, and the creator reads what to do, not to press again", await press("jpy"), [0, "Not refunded by us: 1, paid in a different currency than their invoice. Refund them from Stripe."]);
  part("(controls)");
  is("a charge that does not say its currency is tried again", await press(undefined), [0, "Not done yet: 1. Reload the page and press the button again; nobody is refunded twice."]);
  is("in the invoice's own, it is refunded", await press("usd"), [1, "Refunded: 1 member, $10 in all."]);
  console.error = quiet;
  done();
}
main().catch((error: unknown) => {
  console.log(error);
  process.exit(1);
});
