/**
* Issue #4777 (Codex T report of 13/11/2026 09:43, reproduced by Claude 2): a stored payment request line that can no longer be read (quantity written back as the
 * string "2") was dropped by parseRequest while the stored total was kept, so the page stayed payable and the checkout was
 * built from fewer lines than the total says. Such a request takes no payment and sends no reminder now; it is still
 * listed, written down as paid, canceled and deleted.
 *
 * Synthetic: in-memory Redis, stand-in Stripe, no email sent.
 */
import { readFileSync } from "node:fs";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { claimHandle, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { BROKEN_REQUEST, MAX_LINES, nextReminderAt, parseRequest, payableRequest, readDraft } from "@/lib/payment-request-rules";
import { createRequest, deleteRequest, listRequests, markPaid, readRequest, sendReceipt } from "@/lib/payment-request-store";
import { markPaidOutside, openRequestCheckout, remindNow, withdrawRequest } from "@/lib/payment-requests";
import { openRequestsFor } from "@/lib/buyer-waiting";
import { requestWords } from "@/lib/buyer-words/requests";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { PaymentRequestsStudio } from "@/components/payment-requests-studio";
import PaymentRequestPage from "@/app/[handle]/pay/[request]/page";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { answering } from "./security/next-headers";

/** The text of every email sent. */
const sentMail: string[] = [];
const sessions = new Map<string, Record<string, unknown>>();
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") {
    sentMail.push(String((JSON.parse(String(init?.body)) as { text?: string }).text));
    return answer({ id: "email_1" });
  }
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  if (path === "/checkout/sessions" && method === "POST") {
    const body = new URLSearchParams(String(init?.body));
    const id = `cs_test_${"r".repeat(24)}`;
    const meta: Record<string, string> = {};
    for (const [key, value] of body) {
      const m = /^metadata\[(.+)\]$/.exec(key);
      if (m) meta[m[1]] = value;
    }
    sessions.set(id, { id, status: "open", payment_status: "unpaid", url: `https://checkout.stripe.com/c/pay/${id}`, metadata: meta, created: Math.floor(Date.now() / 1000) });
    return answer(sessions.get(id));
  }
  if (path.startsWith("/checkout/sessions/") && method === "GET") {
    const found = sessions.get(decodeURIComponent(path.slice("/checkout/sessions/".length)));
    return found ? answer(found) : answer({ error: { code: "resource_missing", message: "No such checkout" } }, 404);
  }
  return answer({ object: "list", data: [], has_more: false });
}) as typeof fetch;

const draft = (over: Record<string, unknown> = {}) => ({ email: "client@example.com", name: "Dana", lines: [{ text: "Coaching, October", quantity: 1, amount: "100" }], note: "Thank you.", dueDate: "", autoReminders: 0, consent: true, ...over });

async function paidStore(owner: string, handle: string): Promise<Store> {
  await claimHandle(owner, handle, "Dana's Studio Coaching", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setStripeAccount(owner, `acct_1Req${handle.slice(0, 8).padEnd(8, "x")}`, true);
  await setSubscription(owner, { customerId: `cus_${handle}`, subscriptionId: `sub_${handle}`, active: true, tier: "creator", period: paidPeriod() });
  return (await storeForEmail(owner))!;
}

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_payment_request_lines_stand_in";
  process.env.RESEND_API_KEY = "re_test_payment_requests_only_a_stand_in";
  const now = Date.now();
  const store = await paidStore("requests-l@example.com", "danacoachl");
  const made = await createRequest(store, (readDraft(draft({ lines: [{ text: "Coaching session", quantity: 1, amount: "100" }, { text: "Second session", quantity: 2, amount: "10" }] }), "usd", now) as { ok: true; draft: Parameters<typeof createRequest>[1] }).draft, now);
  if (!made.ok) throw new Error("no request");
  const key = `nl:payreq:r:${made.request.id}`;
  const raw = JSON.parse(redis.run(["GET", key]) as string);
  is("control: stored total and lines agree", [raw.total, raw.lines.reduce((n: number, l: { cents: number; quantity: number }) => n + l.cents * l.quantity, 0)], [12000, 12000]);
  raw.lines[1].quantity = "2";
  redis.run(["SET", key, JSON.stringify(raw)]);
  part("A stored line that cannot be read");
  const read = await readRequest(made.request.id);
  is("the request reads, marked as broken, with only the lines that read", [read?.broken, read?.total, read?.lines.length], [true, 12000, 1]);
  const opened = await openRequestCheckout(store, made.request.id, "https://marktmorgen.com", now);
  is("no checkout is opened for lines that do not add up to the total; it is an error, never a request that is gone", opened.ok ? "opened" : opened.reason, "error");
  is("no checkout was posted to Stripe", sessions.size, 0);

  part("It is still a request: only its payment and its reminders stop");
  const whole = await createRequest(store, (readDraft(draft({ email: "other@example.com" }), "usd") as { draft: Parameters<typeof createRequest>[1] }).draft, now);
  if (!whole.ok) throw new Error("no second request");
  is("the studio still lists every request", (await listRequests(store))?.map((r) => [r.id === made.request.id, r.broken === true]).sort(), [[false, false], [true, true]]);
  is("no reminder is due, and none can be sent by hand", [nextReminderAt({ ...read!, sent: [now - 30 * 86_400_000], autoReminders: 2 }, now), (await remindNow(store, made.request.id, now)) as unknown], [null, { ok: false, why: BROKEN_REQUEST }]);
  const page = async (query: Record<string, string> = {}) =>
    renderToStaticMarkup((await PaymentRequestPage({ params: Promise.resolve({ handle: `@${store.handle}`, request: made.request.id }), searchParams: Promise.resolve(query) } as never)) as ReactElement);
  answering(new Request("https://marktmorgen.com/pay", { headers: { "x-forwarded-for": "203.0.113.7" } }));
  const words = requestWords(store.language);
  for (const query of [{}, { notice: "error" }, { notice: "abroad" }, { notice: "anything" }] as Record<string, string>[]) {
    const drawn = await page(query);
    is(`its page${query.notice ? ` with the notice "${query.notice}"` : ""} says it can't be paid and what to do, never to try again, with no line, no "pay for the following" and no Pay button`,
      [drawn.includes(renderToStaticMarkup(createElement("i", null, words.notices.broken.title)).slice(3, -4)), drawn.includes(words.notices.broken.body.slice(-24)), drawn.includes("Try again"), drawn.includes("the following"), drawn.includes("Coaching session"), drawn.includes("/api/store/pay-request"), drawn.includes("take payments right now")], [true, true, false, false, false, false, false]);
  }
  const onList = { ...read!, sent: [now] };
  is("nobody is asked to pay it: not on the buyer's orders page, an agreement or the studio's choice for one",
    [openRequestsFor([onList, { ...onList, id: whole.request.id, broken: undefined }], onList.email, now).map((one) => one.id), payableRequest(onList, now), payableRequest(whole.request, now)], [[whole.request.id], false, true]);
  for (const path of ["app/[handle]/sign/[agreement]/page.tsx", "app/api/store/agreements/route.ts", "app/studio/agreements/page.tsx"]) {
    is(`${path} asks payableRequest`, [readFileSync(path, "utf8").includes("payableRequest("), readFileSync(path, "utf8").includes("requestStatus(")], [true, false]);
  }
  // Paid in a checkout opened before the damage: written down, with a receipt.
  const paidBefore = { id: `cs_test_${"p".repeat(24)}`, status: "complete", payment_status: "paid", amount_total: 12000, currency: "usd", payment_intent: "pi_RequestPaid0001", created: Math.floor(now / 1000), metadata: { kind: "request", request: made.request.id, store: store.handle } };
  const other = JSON.parse(redis.run(["GET", key]) as string);
  const marked = await markPaid(store, made.request.id, paidBefore as never, now);
  is("paid in a checkout opened before, it is written down as paid", [marked?.request.state, marked?.request.amountPaid, (await readRequest(made.request.id))?.broken], ["paid", 12000, true]);
  sentMail.length = 0;
  await sendReceipt({ store, request: marked!.request, base: "https://marktmorgen.com/@x", from: "Shop <orders@marktmorgen.com>", idempotencyKey: "receipt-test" });
  is("its receipt says what was paid, without lines that do not make it", [sentMail.length, sentMail[0]?.includes("$120"), sentMail[0]?.includes("Coaching session")], [1, true, false]);
  const damaged = parseRequest({ ...JSON.parse(redis.run(["GET", key]) as string), total: null })!;
  sentMail.length = 0;
  await sendReceipt({ store, request: damaged, base: "https://marktmorgen.com/@x", from: "Shop <orders@marktmorgen.com>", idempotencyKey: "receipt-test-2" });
  is("with its total lost too: what was paid, and no tax worked out from it", [damaged.total, sentMail[0]?.includes(requestWords(store.language).emailTotal("$120")), /tax/i.test(sentMail[0] ?? "tax")], [0, true, false]);
  redis.run(["SET", key, JSON.stringify(other)]);
  const outside = await markPaidOutside(store, made.request.id, { method: "cash", note: "", paidAt: now }, now);
  is("it is not marked as paid outside Stripe: what it asked for can't be read", [outside.ok ? "marked" : outside.reason, (await readRequest(made.request.id))?.state], ["broken", "open"]);
  const studio = (row: object) =>
    renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never }, createElement(PaymentRequestsStudio, {
      rows: [{ ...row, link: "https://marktmorgen.com/pay/x" }] as never, now, currency: "usd", canSend: true, open: true, closedWhy: "", limits: { open: 10, kept: 50 }, openNow: 1, emails: { used: 0, limit: 100 },
      shareWords: "", taxOn: false, prefill: { email: "", name: "", text: "", amount: "" }, dueFirst: "2026-11-08", dueLast: "2026-12-08",
    })));
  const offered = [read!, { ...read!, broken: undefined }].map(studio);
  is("the studio offers that button only on a request that reads, and says why beside the other", [offered.map((drawn) => drawn.includes("Mark as paid outside Stripe")), offered.map((drawn) => drawn.includes(BROKEN_REQUEST.slice(-30)))], [[false, true], [true, false]]);
  // The money is in the currency of the checkout made from it while it read; another one of ours is still refused.
  redis.run(["SET", key, JSON.stringify({ ...other, currency: "zzz" })]);
  const lost = await markPaid(store, made.request.id, paidBefore as never, now);
  is("with its currency lost, a paid checkout of its own is still written down, in the checkout's currency", [lost?.request.state, lost?.request.amountPaid, (await readRequest(made.request.id))?.currency], ["paid", 12000, "usd"]);
  redis.run(["SET", key, JSON.stringify(other)]);
  is("a currency that reads and is not the checkout's: nothing is written", [await markPaid(store, made.request.id, { ...paidBefore, currency: "eur" } as never, now).catch(() => "threw"), (await readRequest(made.request.id))?.state], ["threw", "open"]);
  redis.run(["SET", key, JSON.stringify({ ...other, currency: "zzz" })]);
  is("nor for a checkout whose own currency does not read", [await markPaid(store, made.request.id, { ...paidBefore, currency: "zzz" } as never, now).catch(() => "threw"), (await readRequest(made.request.id))?.state], ["threw", "open"]);
  redis.run(["SET", key, JSON.stringify(other)]);
  is("it can be canceled, then deleted", [(await withdrawRequest(store, made.request.id, now)).ok, await deleteRequest(store, made.request.id)], [true, "deleted"]);

  // Reviewer 3rjdf (same family) on this branch: every other way a stored record can disagree with itself.
  part("A stored request is whole only when its lines make its total, as a draft makes them");
  const good = { ...raw, lines: [{ text: "Coaching session", quantity: 1, cents: 10000 }, { text: "Second session", quantity: 2, cents: 1000 }], total: 12000 };
  is("(control) a whole record", [parseRequest(good)?.total, parseRequest(good)?.broken, "broken" in parseRequest(good)!], [12000, undefined, false]);
  is("a total changed while every line reads", parseRequest({ ...good, total: 11000 })?.broken, true);
  is("more lines than a request may have", parseRequest({ ...good, lines: Array.from({ length: MAX_LINES + 1 }, () => ({ text: "x", quantity: 1, cents: 1 })), total: MAX_LINES + 1 })?.broken, true);
  is("no line at all", parseRequest({ ...good, lines: [], total: 0 })?.broken, true);
  is("lines that are not a list", parseRequest({ ...good, lines: { 0: good.lines[0] } })?.broken, true);
  is("a total that is not whole cents", parseRequest({ ...good, total: 12000.5 })?.broken, true);
  is("lines whose sum is past a safe integer", parseRequest({ ...good, lines: [{ text: "x", quantity: Number.MAX_SAFE_INTEGER, cents: 2 }], total: Number.MAX_SAFE_INTEGER * 2 })?.broken, true);
  is("no total beside lines whose sum cannot be told", parseRequest({ ...good, lines: [{ text: "x", quantity: Number.MAX_SAFE_INTEGER, cents: 2 }], total: null })?.broken, true);
  is("a quantity of 0", parseRequest({ ...good, lines: [{ text: "x", quantity: 0, cents: 12000 }, { text: "y", quantity: 1, cents: 12000 }], total: 12000 })?.broken, true);
  is("a negative amount", parseRequest({ ...good, lines: [{ text: "x", quantity: 1, cents: 13000 }, { text: "y", quantity: 1, cents: -1000 }], total: 12000 })?.broken, true);
  is("a line with no words", parseRequest({ ...good, lines: [{ text: " ", quantity: 1, cents: 12000 }] })?.broken, true);
  is("one written back as broken stays so, whatever its lines come to", parseRequest({ ...good, broken: true })?.broken, true);
  is("a currency we do not take", parseRequest({ ...good, currency: "zzz" })?.broken, true);
  is("no currency", parseRequest({ ...good, currency: null })?.broken, true);
  part("One in a currency we do not take never hides or holds the others");
  const odd = JSON.parse(redis.run(["GET", `nl:payreq:r:${whole.request.id}`]) as string);
  redis.run(["SET", `nl:payreq:r:${whole.request.id}`, JSON.stringify({ ...odd, currency: "zzz" })]);
  is("it is listed, canceled and deleted", [(await listRequests(store))?.length, (await withdrawRequest(store, whole.request.id, now)).ok, await deleteRequest(store, whole.request.id)], [1, true, "deleted"]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
