/**
 * What the creator reads after pressing "Refund" on a closing store's review screen, for a member whose refund can only
 * be settled on the closing day (#4451, read before review). The press said "Nothing was refunded. Not done yet: 1.
 * Reload the page and press the button again" after $5 had gone out, and pressing again could change nothing. The real
 * button, the real route, a real session and the real lib/closing-refunds.ts, with a stand-in for Stripe. Synthetic
 * data only.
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

const OWNER = "press-waiting-owner@example.com";
const INVOICE = "in_presswaiting1";
const A = "pi_presswaitinga1";
const B = "pi_presswaitingb1";

let cookie = "";
/** Whether the server answers as the version before this one does, with no word of what waits or went out in part. */
let before = false;
let refunds: { pi: string; amount: number; inv: string | null }[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (String(input) === "/api/store/closing-refunds") {
    const headers = { ...(init?.headers as Record<string, string>), origin: "https://marktmorgen.com", host: "marktmorgen.com", cookie };
    const answer = await POST(new NextRequest("https://marktmorgen.com/api/store/closing-refunds", { method: "POST", headers, body: String(init?.body) }));
    if (!before) return answer;
    const { ok, given, pending } = (await answer.json()) as Record<string, unknown>;
    return Response.json({ ok, given, pending });
  }
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  const back = (pi: string | null) => refunds.filter((r) => r.pi === pi).reduce((sum, r) => sum + r.amount, 0);
  const read = (r: (typeof refunds)[number], i: number) => ({ id: `re_presswaiting${i + 1}`, object: "refund", amount: r.amount, currency: "usd", payment_intent: r.pi, status: slow ? "pending" : "succeeded", metadata: r.inv ? { closing_refund: r.inv } : {} });
  const amounts: Record<string, number> = { [A]: 500, [B]: 9000 };
  if (path === "/balance") return Response.json({ object: "balance", available: [{ amount: balance, currency: "usd" }] });
  if (path === `/invoices/${INVOICE}`) return Response.json({ id: INVOICE, object: "invoice", payment_intent: null });
  if (path === "/invoice_payments") {
    // A paid $5 for this invoice alone; B, $90, paid $15 toward it.
    const data = [[A, 500], [B, 1500]].map(([pi, share], i) => ({ id: `inpay_presswaiting${i}`, object: "invoice_payment", invoice: INVOICE, status: "paid", amount_paid: share, payment: { type: "payment_intent", payment_intent: pi } }));
    return Response.json({ object: "list", has_more: false, data });
  }
  if (path.startsWith("/payment_intents/")) {
    const id = path.slice("/payment_intents/".length);
    return Response.json({ id, object: "payment_intent", latest_charge: { id: `ch_${id.slice(3)}`, payment_intent: id, amount: amounts[id], currency: "usd", amount_refunded: back(id), disputed: id === B && disputed, balance_transaction: { source: `ch_${id.slice(3)}`, amount: amounts[id], currency: "usd", exchange_rate: null } } });
  }
  if (path === "/disputes") return Response.json({ object: "list", has_more: false, data: [{ id: "dp_presswaiting1", object: "dispute", charge: url.searchParams.get("charge"), currency: "usd", amount: 9000, status: "won" }] });
  if (path === "/refunds" && init?.method === "POST") {
    const body = new URLSearchParams(String(init.body));
    if (refunds.length === late) return Response.json({ error: { type: "invalid_request_error", code: "charge_disputed", message: "This charge has been charged back." } }, { status: 400 });
    refunds.push({ pi: String(body.get("payment_intent")), amount: Number(body.get("amount")), inv: body.get("metadata[closing_refund]") });
    if (down) return Response.json({ error: { type: "api_error", message: "An unknown error occurred." } }, { status: 500 });
    return Response.json(read(refunds[refunds.length - 1], refunds.length - 1));
  }
  if (path === "/refunds") return Response.json({ object: "list", has_more: false, data: refunds.map(read).filter((r) => r.payment_intent === url.searchParams.get("payment_intent")) });
  throw new Error(`nothing else is called: ${path}`);
}) as typeof fetch;
/** Whether B carries a dispute the creator won: Stripe refuses a refund on it all the same. */
let disputed = false;
/** What the store's Stripe balance holds, whether refunds stay on their way, and the refund a new dispute stops. */
let balance = 100_000;
let slow = false;
let late = -1;
/** Whether Stripe makes a refund and answers with an error of its own. */
let down = false;

type Node = { type?: unknown; props?: { children?: unknown; onClick?: () => unknown } };
const all = (node: unknown, type: string): Node[] =>
  Array.isArray(node) ? node.flatMap((child) => all(child, type)) : node && typeof node === "object" ? [...((node as Node).type === type ? [node as Node] : []), ...all((node as Node).props?.children, type)] : [];

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_press_waiting_synthetic";
  const quiet = console.error;
  console.error = () => {};
  await claimHandle(OWNER, "presswaiting", "Press Waiting", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_presswaiting");
  cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const store = (await storeForEmail(OWNER))!;
  (globalThis as { __pinnedStore?: string }).__pinnedStore = store.sid;
  redis.run(["ZADD", FINAL_INDEX, Date.now(), OWNER]);
  const folder = (await storeFolder(OWNER))!;

  /** One press, with half of a $20 month unused, and what the screen says after it. */
  const press = async (): Promise<string[]> => {
    const closing = (await closingOf(store))!;
    if (!closing.today) throw new Error("the closing day has not begun");
    const start = Math.floor(closing.day / 1000);
    redis.run(["DEL", paidKey(folder)]);
    redis.run(["HSET", paidKey(folder), "sub_presswaiting1", JSON.stringify({ inv: INVOICE, amt: 2000, tot: 2000, cur: "usd", ps: start - 15 * 86_400, pe: start + 15 * 86_400, e: "member@example.com" })]);
    redis.run(["HSET", workKey(folder), "calls", 60, "rcalls", 60]);
    const screen = await mount(ClosingRefundsConfirm, { mark: reviewMark(await unusedRows(store, closing.day)), label: "Refund", back: "/studio" });
    await all(screen.tree(), "button")[0].props!.onClick!();
    await screen.settle();
    const lines = all(screen.tree(), "p").map((p) => p.props?.children).filter((said): said is string => typeof said === "string");
    screen.unmount();
    return lines;
  };
  // The closing day has begun for this store (FINAL_INDEX above), so what is said has to be true on that day as well.
  const WAITS = "Waiting for your store to close: 1. This button does not send what is left to them, because a payment of theirs cannot give all of it back, or because an earlier refund or dispute does not say which invoice it was for. When your store closes, we send what we can and email them about the rest. You do not need to press the button again for them.";

  part("Was RED: an earlier refund names no invoice, so nothing can be sent yet");
  refunds = [{ pi: B, amount: 300, inv: null }];
  is("nothing went out, and it waits for the closing day", await press(), ["Nothing was refunded.", WAITS]);

  part("Was RED: $5 of the $10 can go back now, the rest not before the closing day");
  refunds = [];
  disputed = true;
  is("the $5 is said, and the rest waits", await press(), ["Refunded: 1 member, $5 in all.", WAITS]);

  part("Read before review: what went out is said whatever stopped the rest");
  disputed = false;
  refunds = [];
  balance = 700;
  is("the balance covers the first $5 only", await press(), ["Refunded: 1 member, $5 in all.", "Not refunded yet: 1 ($5). Your Stripe balance did not cover them. Add funds in Stripe, then reload this page and press the button again. On the closing day they are tried once more."]);
  balance = 100_000;
  refunds = [];
  late = 1;
  is("the second payment is disputed as it is asked for", await press(), ["Refunded: 1 member, $5 in all.", "Not done yet: 1. Reload the page and press the button again; nobody is refunded twice."]);
  late = -1;
  refunds = [];
  slow = true;
  disputed = true;
  is("a refund on its way at Stripe is not said to be made", await press(), ["Nothing was refunded.", "Waiting at Stripe: 1. Stripe sends them as soon as it can.", WAITS]);
  refunds = [];
  disputed = false;
  is("nor is it counted twice when the member is done", await press(), ["Nothing was refunded.", "Waiting at Stripe: 1. Stripe sends them as soon as it can."]);
  slow = false;

  part("A refund that Stripe did not say it had made");
  refunds = [];
  down = true;
  is("may have been made, so it is not said that nothing was", (await press())[0], "No refund was confirmed.");
  down = false;

  part("Control: all of it goes back");
  refunds = [];
  disputed = false;
  is("only what was refunded is said", await press(), ["Refunded: 1 member, $10 in all."]);
  refunds = [];
  before = true;
  is("and on a page opened while the site is being updated, answered by the version before", await press(), ["Refunded: 1 member, $10 in all."]);
  console.error = quiet;
  done();
}
main().catch((error: unknown) => {
  console.log(error);
  process.exit(1);
});
