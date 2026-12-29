/**
 * Who is told when a payment plan took a payment after its own end (lib/plans.ts, lib/plan-late-refunds.ts,
 * lib/plan-late-notice.ts, lib/plan-stuck-notice.ts; the owner's decision of 9 November 2026, item 12, and the
 * coordinator's follow-up on #3367):
 *
 *   - the buyer, once per payment given back: an email in the store's language, from the store's own transactional
 *     figure, saying the payment taken after the agreed end was refunded and that the plan has ended. A second pass,
 *     or a pass through the buyer's thanks page, never sends it again; an email that could not be sent (the provider
 *     down) is sent on the next day's pass, once;
 *   - the creator, once per invoice, when a payment after the end has been owed for PLAN_OWED_TELL_DAYS (3) because
 *     their balance does not cover it or Stripe refused the refund: an email saying what is to be refunded and what
 *     to do. Never before those days, never twice; until then only the log knew;
 *   - a try stays within the registry's figures (PLAN_SETTLE_RUN in tests/plan-cost-registry.ts), and the buyer's
 *     email is a store email site (EMAIL_SITES).
 */
import { readFileSync } from "node:fs";
import * as plans from "@/lib/plans";
import { addPeriods, finishPlan, rememberPlan, settlePlans } from "@/lib/plans";
import { LATE_REFUND_FAILURES_MOST, LATE_REFUNDS_PER_TRY } from "@/lib/plan-late-refunds";
import { tellPlanOwed } from "@/lib/plan-stuck-notice";
import { addProduct, claimHandle, ensureStatsId, setLanguage, setStripeAccount, storeForEmail } from "@/lib/store";
import * as registry from "./plan-cost-registry";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_plan_late_notice";
// A synthetic credential the Resend fixture knows (tests/resend-fixture-credentials.ts).
process.env.RESEND_API_KEY = "re_test_store_alerts_stand_in";
process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";

const OWNER = "plans-late-owner@example.com";
const ACCOUNT = "acct_1TestPlansNote1";
const DAY = 86_400;
const realNow = Date.now;
let clock = Math.floor(realNow() / 1000);
Date.now = () => clock * 1000;
const tick = (days: number) => {
  clock += days * DAY;
};

type Charge = { id: string; object: "charge"; payment_intent: string; amount: number; amount_refunded: number; disputed: boolean; currency: string; balance_transaction: { amount: number; currency: string }; invoice: string };
type Invoice = { id: string; object: "invoice"; subscription: string; status: string; created: number; amount_paid: number; paid_out_of_band: boolean; customer_email: string; charge: Charge };
type Refund = { id: string; object: "refund"; payment_intent: string; amount: number; currency: string; status: string; metadata: Record<string, string> };

const sessions: Record<string, Record<string, unknown>> = {};
const subscriptions: Record<string, Record<string, unknown>> = {};
const invoices: Record<string, Invoice[]> = {};
const refunds: Record<string, Refund[]> = {};
const keyed = new Map<string, Refund>();
const emails: { to: string; subject: string; text: string; key: string | null }[] = [];
/** Payment intents whose refund Stripe refuses for good (a 400 with this code). */
const refusedFor = new Map<string, string>();
let resendFails = false;
/** Resend answers 5xx without saying whether it took the email (Claude 1 cloud on #3367, MEDIUM 1). */
let resendUncertain = false;
let resendPosts = 0;
let balance = 1_000_000;
let stripeCalls = 0;
/** Subscriptions whose late invoices Stripe lists with more than one page (has_more). */
const moreThanAPage = new Set<string>();

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") {
    resendPosts += 1;
    if (resendUncertain) return answer({ message: "bad gateway" }, 502);
    // A certain refusal (422): since #3387 a 5xx is an unknown answer, never posted again under its key (lib/resend-fallback-transport.ts).
    if (resendFails) return answer({ message: "refused" }, 422);
    const body = JSON.parse(String(init?.body)) as { to: string | string[]; subject: string; text: string };
    emails.push({ to: [body.to].flat()[0], subject: body.subject, text: body.text, key: ((init?.headers ?? {}) as Record<string, string>)["Idempotency-Key"] ?? null });
    return answer({ id: `email_${emails.length}` });
  }
  if (url.hostname !== "api.stripe.com") return answer({ object: "list", data: [], has_more: false });
  if (shutOut) return answer({ error: { type: "invalid_request_error", code: "account_invalid", message: "No access to this account." } }, 403);
  stripeCalls += 1;
  const method = init?.method ?? "GET";
  const path = url.pathname.replace(/^\/v1/, "");
  const headers = (init?.headers ?? {}) as Record<string, string>;
  const session = /^\/checkout\/sessions\/(cs_test_[A-Za-z0-9]+)$/.exec(path);
  if (session) return sessions[session[1]] ? answer(sessions[session[1]]) : answer({ error: { message: "No such checkout" } }, 404);
  const sub = /^\/subscriptions\/(sub_[A-Za-z0-9]+)$/.exec(path);
  if (sub && method === "GET") return answer(subscriptions[sub[1]] ?? {});
  if (sub && method === "DELETE") {
    subscriptions[sub[1]] = { ...subscriptions[sub[1]], status: "canceled", ended_at: clock };
    return answer(subscriptions[sub[1]]);
  }
  if (path === "/invoices" && method === "GET") {
    const rows = (invoices[url.searchParams.get("subscription") ?? ""] ?? []).filter((row) => row.status === "paid");
    return answer({ object: "list", data: rows, has_more: moreThanAPage.has(url.searchParams.get("subscription") ?? ""), url: "/v1/invoices" });
  }
  if (path === "/balance" && method === "GET") return answer({ object: "balance", available: [{ amount: balance, currency: "usd" }], pending: [] });
  if (path === "/refunds" && method === "GET") {
    const intent = url.searchParams.get("payment_intent") ?? "";
    return answer({ object: "list", data: refunds[intent] ?? [], has_more: false, url: "/v1/refunds" });
  }
  if (path === "/refunds" && method === "POST") {
    const body = new URLSearchParams(String(init?.body));
    const key = headers["Idempotency-Key"] ?? null;
    const again = key ? keyed.get(key) : undefined;
    if (again) return answer(again);
    const intent = body.get("payment_intent") ?? "";
    const charge = Object.values(invoices).flat().map((row) => row.charge).find((c) => c.payment_intent === intent);
    if (!charge) return answer({ error: { message: "No such payment_intent" } }, 404);
    const refused = refusedFor.get(intent);
    if (refused) return answer({ error: { type: "invalid_request_error", code: refused, message: "This charge can no longer be refunded." } }, 400);
    const amount = Number(body.get("amount") ?? charge.amount - charge.amount_refunded);
    const made: Refund = { id: `re_${intent.slice(3)}${(refunds[intent]?.length ?? 0) + 1}`, object: "refund", payment_intent: intent, amount, currency: "usd", status: "succeeded", metadata: Object.fromEntries([...body].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v])) };
    (refunds[intent] ??= []).push(made);
    charge.amount_refunded += amount;
    balance -= amount;
    if (key) keyed.set(key, made);
    return answer(made);
  }
  return answer({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

let serial = 0;
/** A monthly plan of `payments`, its first payment `ago` days back, with one paid invoice per month Stripe charged. */
function plan(payments: number, ago: number, charged: number, buyer: string): { session: string; sub: string; end: number; invoices: Invoice[] } {
  serial += 1;
  const tag = `note${String(serial).padStart(8, "0")}`;
  const session = `cs_test_${tag}`;
  const sub = `sub_${tag}`;
  const anchor = clock - ago * DAY;
  sessions[session] = { id: session, status: "complete", subscription: sub, metadata: { kind: "plan", plan_payments: String(payments), plan_interval: "month" } };
  subscriptions[sub] = { id: sub, status: "active", billing_cycle_anchor: anchor, trial_end: null };
  invoices[sub] = Array.from({ length: charged }, (_, i) => {
    const id = `in_${tag}x${i}`;
    const intent = `pi_${tag}x${i}`;
    return {
      id,
      object: "invoice" as const,
      subscription: sub,
      status: "paid",
      created: addPeriods(anchor, "month", i),
      amount_paid: 5_000,
      currency: "usd",
      paid_out_of_band: false,
      customer_email: buyer,
      charge: { id: `ch_${tag}x${i}`, object: "charge" as const, payment_intent: intent, amount: 5_000, amount_refunded: 0, disputed: false, currency: "usd", balance_transaction: { amount: 5_000, currency: "usd" }, invoice: id },
    };
  });
  return { session, sub, end: addPeriods(anchor, "month", payments), invoices: invoices[sub] };
}
type Remember = (account: string, session: string, about?: { sid: string; product: string }) => Promise<void>;
const remember = rememberPlan as unknown as Remember;
const inALine = async (session: string) => {
  const [pending, retry] = await redis.pipeline([["SMEMBERS", "nl:plans:pending"], ["ZRANGEBYSCORE", "nl:plans:retry", "-inf", "+inf"]]);
  return [...(pending as string[]), ...(retry as string[])].some((m) => m.startsWith(`${ACCOUNT}|${session}|`));
};
/**
 * Settled with its late payments given back: out of the new plans, and in the retry line only to be read again
 * LATE_REFUND_RECHECK_DAYS from now, less the hour a daily run may start early by, for a refund Stripe fails later (#3367, LOW 1 of 6938631896), never sooner (as a
 * plan kept for an email is, the next day).
 */
const settledWatched = async (session: string) => {
  const now = Math.floor(Date.now() / 1000);
  const [pending, retry] = await redis.pipeline([["SMEMBERS", "nl:plans:pending"], ["ZRANGEBYSCORE", "nl:plans:retry", "-inf", "+inf", "WITHSCORES"]]);
  const rows = retry as string[];
  const mine = rows.flatMap((m, i) => (i % 2 === 0 && m.startsWith(`${ACCOUNT}|${session}|`) ? [Number(rows[i + 1])] : []));
  return !(pending as string[]).some((m) => m.startsWith(`${ACCOUNT}|${session}|`)) && mine.length === 1 && Math.abs(mine[0] - (now + plans.LATE_REFUND_RECHECK_DAYS * 86_400 - 3_600)) <= 60;
};
/** Whether the creator's account refuses us. */
let shutOut = false;
const to = (address: string) => emails.filter((e) => e.to === address);

async function main(): Promise<void> {
  const realError = console.error;
  console.error = () => {};
  redis.clear();
  await claimHandle(OWNER, "plansnote", "Harbor Notes", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  const made = await addProduct(OWNER, "Twelve-week coaching", "", "300", null);
  const store = (await storeForEmail(OWNER))!;
  const about = { sid: store.sid, product: made.ok ? made.product.id : "" };

  part("A payment after the plan's end refunded: its buyer is emailed once, in the store's language");
  const buyer = "late-buyer-one@example.com";
  // Three monthly payments; Stripe kept charging: four taken, the fourth after the end.
  const a = plan(3, 100, 4, buyer);
  await remember(ACCOUNT, a.session, about);
  await settlePlans();
  is("the late payment is refunded", (refunds[a.invoices[3].charge.payment_intent] ?? []).length, 1);
  const letter = to(buyer)[0];
  is("one email to the buyer", to(buyer).length, 1);
  is("from the store, saying the payment after the plan's end was refunded and the plan ended", [
    /Harbor Notes/.test(letter?.subject ?? ""),
    /refund/i.test(letter?.subject ?? ""),
    // Rule 23: the RED asked for "$50.00"; the store writes a whole amount without cents (lib/money.ts, formatMoney).
    / \$50 /.test(letter?.text ?? ""),
    (letter?.text ?? "").includes("Twelve-week coaching"),
    /refunded in full/i.test(letter?.text ?? ""),
    /plan has ended/i.test(letter?.text ?? ""),
  ], [true, true, true, true, true, true]);
  is("the plan is settled, read again only a week on for a refund failed later", await settledWatched(a.session), true);

  part("A second pass never emails the buyer again");
  await finishPlan(ACCOUNT, a.session);
  await remember(ACCOUNT, a.session, about);
  await settlePlans();
  tick(1);
  await remember(ACCOUNT, a.session, about);
  await settlePlans();
  is("still one email to the buyer", to(buyer).length, 1);

  part("In the store's language");
  await setLanguage(OWNER, "es");
  const spanish = "late-buyer-two@example.com";
  const b = plan(2, 80, 3, spanish);
  await remember(ACCOUNT, b.session, about);
  await settlePlans();
  is("one email, in Spanish", [to(spanish).length, /reembols/i.test(to(spanish)[0]?.text ?? ""), /refunded in full/i.test(to(spanish)[0]?.text ?? "")], [1, true, false]);
  await setLanguage(OWNER, "en");

  part("An email that could not be sent is sent on the next pass, once");
  const later = "late-buyer-three@example.com";
  const c = plan(2, 80, 3, later);
  await remember(ACCOUNT, c.session, about);
  resendFails = true;
  await settlePlans();
  is("refunded, nothing sent, the plan kept for the email", [(refunds[c.invoices[2].charge.payment_intent] ?? []).length, to(later).length, await inALine(c.session)], [1, 0, true]);
  resendFails = false;
  tick(1);
  await settlePlans();
  is("sent the next day, once, and the plan settled (watched a week on)", [to(later).length, await settledWatched(c.session)], [1, true]);
  tick(1);
  await remember(ACCOUNT, c.session, about);
  await settlePlans();
  is("never again", to(later).length, 1);

  part("An email whose send is not known (a 5xx) is never posted again, and the plan is not kept for it");
  const unsure = "late-buyer-unsure@example.com";
  const u = plan(2, 80, 3, unsure);
  await remember(ACCOUNT, u.session, about);
  resendUncertain = true;
  resendPosts = 0;
  await settlePlans();
  resendUncertain = false;
  is("the plan is settled at once, not kept to try an email that may have gone (only watched a week on)", await settledWatched(u.session), true);
  for (let day = 0; day < 9; day += 1) {
    tick(1);
    await settlePlans();
  }
  is("posted once, never again under the same key", resendPosts, 1);

  part("Owed for PLAN_OWED_TELL_DAYS: the creator is told once");
  const N = (plans as Record<string, unknown>).PLAN_OWED_TELL_DAYS;
  is("PLAN_OWED_TELL_DAYS is 3", N, 3);
  const owedBuyer = "late-buyer-four@example.com";
  const d = plan(2, 80, 3, owedBuyer);
  await remember(ACCOUNT, d.session, about);
  balance = 1_000;
  const toldOn: number[] = [];
  for (let day = 0; day <= 8; day += 1) {
    const before = to(OWNER).length;
    await settlePlans();
    if (to(OWNER).length > before) toldOn.push(day);
    tick(1);
  }
  is("told once, on the first pass PLAN_OWED_TELL_DAYS after the payment was first owed", toldOn, [3]);
  const owedNote = to(OWNER)[0];
  is("naming the store, the invoice to refund, the balance and what to do", [
    /Harbor Notes/.test(owedNote?.subject ?? ""),
    (owedNote?.text ?? "").includes(d.invoices[2].id),
    /balance/i.test(owedNote?.text ?? ""),
    /Stripe dashboard/i.test(owedNote?.text ?? ""),
  ], [true, true, true, true]);
  is("nothing about the buyer: no address in it", (owedNote?.text ?? "").includes(owedBuyer), false);
  // The reviews of #3367 at 9489992283 (Claude 6 A1 and LEVE 2): the purchase named, the email sent under its own key.
  is("naming the checkout that started the plan, under an idempotency key", [(owedNote?.text ?? "").includes(d.session), /plan-owed/.test(owedNote?.key ?? "")], [true, true]);
  is("the buyer not emailed while nothing was given back, the plan kept", [to(owedBuyer).length, await inALine(d.session)], [0, true]);
  balance = 1_000_000;
  await settlePlans();
  is("once the balance covers it: refunded, the buyer emailed once, the plan settled", [(refunds[d.invoices[2].charge.payment_intent] ?? []).length, to(owedBuyer).length, await settledWatched(d.session)], [1, 1, true]);
  is("and the creator was told only that once", to(OWNER).length, 1);

  part("A refund Stripe refuses for good: the creator is told once, the others still refunded (Claude 3, MEDIUM 1; Claude 6, N2)");
  const refusedBuyer = "late-buyer-six@example.com";
  const r = plan(2, 130, 5, refusedBuyer);
  refusedFor.set(r.invoices[2].charge.payment_intent, "charge_expired_for_refund");
  await remember(ACCOUNT, r.session, about);
  const ownerBefore = to(OWNER).length;
  const refusedOn: number[] = [];
  for (let day = 0; day <= 6; day += 1) {
    const before = to(OWNER).length;
    await settlePlans();
    if (to(OWNER).length > before) refusedOn.push(day);
    tick(1);
  }
  is("the refundable two refunded and their buyer told, once each", [(refunds[r.invoices[3].charge.payment_intent] ?? []).length, (refunds[r.invoices[4].charge.payment_intent] ?? []).length, to(refusedBuyer).length], [1, 1, 2]);
  is("the creator told once, PLAN_OWED_TELL_DAYS after, naming the refused invoice", [refusedOn, to(OWNER).length - ownerBefore, (to(OWNER).at(-1)?.text ?? "").includes(r.invoices[2].id)], [[3], 1, true]);
  is("the plan still in its line, never let go", await inALine(r.session), true);
  refusedFor.clear();
  // Taken out by hand so the measure below tries one plan only.
  const [lined] = await redis.pipeline([["ZRANGEBYSCORE", "nl:plans:retry", "-inf", "+inf"]]);
  for (const member of lined as string[]) if (member.startsWith(`${ACCOUNT}|${r.session}|`)) await redis.pipeline([["ZREM", "nl:plans:retry", member]]);

  part("The public pages say what the code does (rule 27; Claude 3 LOW 4 on #3367)");
  const flat = (path: string) => readFileSync(path, "utf8").replace(/\s+/g, " ").replace(/&rsquo;/g, "'");
  const terms = flat("app/terms/page.tsx");
  const refundsPage = flat("app/refunds/page.tsx");
  const partOf = (page: string) => page.slice(page.indexOf('id="plan-past-end"'), page.indexOf("</p>", page.indexOf('id="plan-past-end"')));
  const termsPart = partOf(terms);
  const refundsPart = partOf(refundsPage);
  is("the Terms tell the creator: the plan ended, the payment refunded from their own Stripe balance, told after PLAN_OWED_TELL_DAYS", [
    terms.includes('id="plan-past-end"'),
    /end the subscription/.test(termsPart),
    /refund that payment in full/.test(termsPart),
    /your own Stripe account's balance/.test(termsPart),
    // Rule 23: the RED asked for "after 3 days"; tests/refund-window.test.ts refuses a typed number of days next to a
    // refund after "after", so the Terms say "3 days later", still checked against PLAN_OWED_TELL_DAYS.
    termsPart.includes(`still owed ${String(N)} days later`),
  ], [true, true, true, true, true]);
  is("the Refund Policy tells the buyer: refunded in full, from the creator's account, and emailed", [
    refundsPage.includes('id="plan-past-end"'),
    /refund that payment in full/.test(refundsPart),
    /creator's own Stripe account/.test(refundsPart),
    /email you/.test(refundsPart),
  ], [true, true, true, true]);
  // Codex X5's MEDIUM at 52e9c7a1ed (adopted by Claude 3, nuvem E): the refund needs the creator's Stripe account to let
  // us act on it (a refused account waits in nl:plans:retry). The pages promised it with no condition.
  is("both pages say the refund needs the creator's Stripe account to let us act on it, and what to do when it does not", [
    /only while the creator's Stripe account still lets us act on it/.test(refundsPart),
    /ask the creator, or your bank or card company/.test(refundsPart),
    /only while your Stripe account still lets us act on it/.test(termsPart),
    /you must refund it yourself/.test(termsPart),
  ], [true, true, true, true]);
  // The review of #6119 (finding 3): both pages promised a try every day, whatever became of the refund.
  is("the numbers in both pages are the code's: payments a try, days a refund is checked, refunds made", [LATE_REFUNDS_PER_TRY, plans.LATE_REFUND_WATCH_DAYS, LATE_REFUND_FAILURES_MOST], [3, 30, 2]);
  for (const [page, text, stops] of [
    ["the Terms", termsPart, "If that one fails too, we stop, and you must pay the buyer back yourself."],
    ["the Refund Policy", refundsPart, "If that one fails too, we stop and tell the creator, who must pay you back another way."],
  ]) {
    is(`${page}: how many a day, how long a refund is checked, one more refund and then none, and what only the creator can do`, [
      text.includes("If a plan has more than three of these payments, we try up to three a day, in turn."),
      text.includes("We keep checking for 30 days. If a refund fails in that time, we make it one more time."),
      text.includes(stops),
      /We do not refund the rest of a payment that (your|the buyer's) bank took back in part:/.test(text),
    ], [true, true, true, true]);
  }

  part("Late invoices Stripe cannot list whole: tried once a day, the creator told once (#3367, LOW 2 of 6938631896)");
  {
    // More late invoices than one page (has_more) or a list that does not read: nothing is refunded on a part of it.
    // It was a plain failure, tried again at every run with nobody told; now the plan is owed, read again the next day,
    // and its creator is told once, PLAN_OWED_TELL_DAYS after, what to refund by hand.
    const many = plan(2, 130, 5, "late-buyer-many@example.com");
    moreThanAPage.add(many.sub);
    await remember(ACCOUNT, many.session, about);
    const ownerBefore = to(OWNER).length;
    const toldOn: number[] = [];
    const runs: { owed: number; failed: number }[] = [];
    let sameDay = true;
    for (let day = 0; day <= 6; day += 1) {
      const before = to(OWNER).length;
      const run = await settlePlans();
      runs.push({ owed: run.owed, failed: run.failed });
      if (to(OWNER).length > before) toldOn.push(day);
      if (day === 0) {
        const [due] = await redis.pipeline([["ZRANGEBYSCORE", "nl:plans:retry", "-inf", String(Math.floor(Date.now() / 1000) + 3600)]]);
        sameDay = (due as string[]).some((m) => m.startsWith(`${ACCOUNT}|${many.session}|`));
      }
      tick(1);
    }
    is("counted owed, not a failure", runs.every((one) => one.owed >= 1 && one.failed === 0), true);
    is("the creator told once, PLAN_OWED_TELL_DAYS after", [toldOn, to(OWNER).length - ownerBefore], [[3], 1]);
    const note = to(OWNER).at(-1)?.text ?? "";
    is("naming the checkout, saying the payments could not be read whole, and what to do", [note.includes(many.session), /cannot read from Stripe the whole list/i.test(note), /Stripe dashboard/i.test(note)], [true, true, true]);
    is("nothing refunded on a part of the list, the buyer not told", [many.invoices.map((row) => (refunds[row.charge.payment_intent] ?? []).length), to("late-buyer-many@example.com").length], [[0, 0, 0, 0, 0], 0]);
    is("not due again within the same day (read again the next day)", sameDay, false);
    moreThanAPage.clear();
    const [lined] = await redis.pipeline([["ZRANGEBYSCORE", "nl:plans:retry", "-inf", "+inf"]]);
    for (const member of lined as string[]) if (member.startsWith(`${ACCOUNT}|${many.session}|`)) await redis.pipeline([["ZREM", "nl:plans:retry", member]]);
  }

  part("A refund Stripe accepts and fails every time: made twice, then the creator is told");
  {
    const closed = plan(2, 80, 3, "late-buyer-closed@example.com");
    const row = closed.invoices[2];
    const made = () => refunds[row.charge.payment_intent] ?? [];
    await remember(ACCOUNT, closed.session, about);
    const ownerBefore = to(OWNER).length;
    const toldOn: number[] = [];
    for (let day = 0; day <= 45; day += 1) {
      const before = to(OWNER).length;
      await settlePlans();
      if (to(OWNER).length > before) toldOn.push(day);
      // Accepted at every look, and failed at the bank before the next one.
      for (const one of made()) {
        if (one.status === "failed") continue;
        one.status = "failed";
        row.charge.amount_refunded = 0;
        balance += one.amount;
      }
      tick(1);
    }
    is("two refunds, never a third", made().map((one) => one.status), ["failed", "failed"]);
    is("the creator told once, PLAN_OWED_TELL_DAYS after the second failed", [toldOn, to(OWNER).length - ownerBefore], [[17], 1]);
    const note = to(OWNER).at(-1)?.text ?? "";
    is("naming the invoice, and saying what happened", [note.includes(row.id), note.includes("the refund failed twice after Stripe accepted it"), note.includes("We do not try again a refund that failed twice, nor")], [true, true, true]);
    is("the plan stays in its line until the buyer has the money", await inALine(closed.session), true);
    // The creator refunds it by hand.
    made().push({ ...made()[0], id: "re_byhand000001", status: "succeeded", metadata: {} });
    row.charge.amount_refunded = row.charge.amount;
    tick(31);
    await settlePlans();
    is("refunded by hand: nothing owed any more, and no refund of ours to watch", await inALine(closed.session), false);
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
  }

  part("Told that the list does not read, then a payment Stripe will not refund is found: told of it too, once");
  {
    const two = plan(2, 80, 3, "late-buyer-listed@example.com");
    const invoice = two.invoices[2].id;
    moreThanAPage.add(two.sub);
    refusedFor.set(two.invoices[2].charge.payment_intent, "charge_expired_for_refund");
    await remember(ACCOUNT, two.session, about);
    const seen: [number, boolean][] = [];
    let told = 0;
    const keysBefore = emails.length;
    for (let day = 0; day <= 14; day += 1) {
      const before = to(OWNER).length;
      if (day === 6) moreThanAPage.clear();
      // And not read again later: nothing new to say.
      if (day === 9) moreThanAPage.add(two.sub);
      // The first email of the payment is refused: its next try is the next day, the first notice's mark kept.
      resendFails = day === 6;
      told += (await settlePlans()).owedTold;
      if (to(OWNER).length > before) seen.push([day, (to(OWNER).at(-1)?.text ?? "").includes(invoice)]);
      tick(1);
    }
    is("one notice of the list, then one that names the invoice", [seen, told], [[[3, false], [7, true]], 2]);
    is("each under a key of its own", new Set(emails.slice(keysBefore).filter((one) => one.to === OWNER).map((one) => one.key)).size, 2);
    moreThanAPage.clear();
    refusedFor.clear();
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
  }

  part("Was RED (read before review): told of a balance short, then the refund made fails twice while another payment waits: told again");
  {
    const both = plan(2, 100, 4, "late-buyer-both@example.com");
    const [fails, waits] = [both.invoices[2], both.invoices[3]];
    refusedFor.set(waits.charge.payment_intent, "charge_expired_for_refund");
    await remember(ACCOUNT, both.session, about);
    balance = 0;
    const seen: [number, boolean][] = [];
    for (let day = 0; day <= 30; day += 1) {
      const before = to(OWNER).length;
      if (day === 5) balance = 1_000_000;
      await settlePlans();
      if (to(OWNER).length > before) seen.push([day, (to(OWNER).at(-1)?.text ?? "").includes(fails.id)]);
      // Made on day 5, failed by the bank on day 7; made again on day 8, failed on day 12.
      const one = refunds[fails.charge.payment_intent]?.at(-1);
      if (one && one.status === "succeeded" && (day === 7 || day === 12)) {
        one.status = "failed";
        fails.charge.amount_refunded = 0;
      }
      tick(1);
    }
    is("told of both on day 3, and of the one that failed twice once it is known, the other waiting all along", seen, [[3, true], [13, true]]);
    refusedFor.clear();
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
  }

  part("Read before review: told of two, one refunded by hand, then a list that does not read, then a third: each told once, and what it says is so");
  {
    const three = plan(2, 160, 5, "late-buyer-three@example.com");
    const [first, second, third] = three.invoices.slice(2);
    for (const row of [first, second, third]) refusedFor.set(row.charge.payment_intent, "charge_expired_for_refund");
    // Stripe takes the third payment only on day 15.
    three.invoices.pop();
    await remember(ACCOUNT, three.session, about);
    const seen: [number, string[], string][] = [];
    for (let day = 0; day <= 20; day += 1) {
      const before = to(OWNER).length;
      if (day === 6) {
        refunds[first.charge.payment_intent] = [{ id: "re_byhand000002", object: "refund", payment_intent: first.charge.payment_intent, amount: 5_000, currency: "usd", status: "succeeded", metadata: {} }];
        first.charge.amount_refunded = first.charge.amount;
      }
      if (day === 15) three.invoices.push(third);
      if (day === 9) moreThanAPage.add(three.sub);
      if (day === 12) moreThanAPage.delete(three.sub);
      await settlePlans();
      if (to(OWNER).length > before) {
        const text = to(OWNER).at(-1)?.text ?? "";
        seen.push([day, [first, second, third].filter((row) => text.includes(row.id)).map((row) => row.id), /for \d+ days/i.exec(text)?.[0] ?? "no days"]);
      }
      tick(1);
    }
    is("the two on day 3; the list; the third alone, never as owed for days", seen, [[3, [first.id, second.id], "for 3 days"], [9, [], "no days"], [15, [third.id], "no days"]]);
    refusedFor.clear();
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
  }

  part("Read before review: a payment owed, then the account refuses us for 30 days: never said to be a plan whose end was not saved");
  for (const told of [false, true]) {
    const shut = plan(2, 80, 3, `late-buyer-shut${told ? 2 : 1}@example.com`);
    const row = shut.invoices[2];
    refusedFor.set(row.charge.payment_intent, "charge_expired_for_refund");
    await remember(ACCOUNT, shut.session, about);
    const seen: [number, string, boolean][] = [];
    for (let day = 0; day <= 45; day += 1) {
      const before = to(OWNER).length;
      shutOut = day >= (told ? 5 : 1);
      await settlePlans();
      const mail = to(OWNER).at(-1)!;
      if (to(OWNER).length > before) seen.push([day, mail.subject, mail.text.includes(row.id)]);
      tick(1);
    }
    const WAITING = told ? "Harbor Notes: a payment to refund to a buyer is waiting" : "Harbor Notes: please check a buyer's payments after their plan ended";
    is(told ? "told of it before: not told again" : "told once, of the refund", seen.map(([day, subject, named]) => [told ? day : day >= 30, subject, named]), told ? [[3, WAITING, true]] : [[true, WAITING, false]]);
    const text = to(OWNER).at(-1)?.text ?? "";
    if (!told) is("what happened, what to do, and nothing of an end not saved", [text.includes("for 30 days the Stripe account"), text.includes(shut.session), text.includes("refund it in full"), text.includes("once a week"), /could not tell Stripe when/.test(text)], [true, true, true, true, false]);
    is("it stays in its line", await inALine(shut.session), true);
    shutOut = false;
    refusedFor.clear();
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
  }

  part("Read before review: more payments Stripe will not refund than one try reaches: each told once, none kept from its turn");
  {
    const many = plan(2, 200, 7, "late-buyer-many@example.com");
    const late = many.invoices.slice(2);
    for (const row of late) refusedFor.set(row.charge.payment_intent, "charge_expired_for_refund");
    await remember(ACCOUNT, many.session, about);
    const from = to(OWNER).length;
    for (let day = 0; day <= 14; day += 1) {
      await settlePlans();
      tick(1);
    }
    const mails = to(OWNER).slice(from).map((mail) => late.map((row) => row.id).filter((id) => mail.text.includes(id)));
    is("five of them: every one named, in one email only", [late.length, mails.flat().sort(), mails.length], [5, late.map((row) => row.id).sort(), 2]);
    refusedFor.clear();
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
  }

  part("Read before review: told of a payment, then its buyer disputes it: told of it once, whatever the bank decides");
  for (const [tag, seen] of [["read", true], ["refused", false]] as const) {
    const one = plan(2, 80, 3, `late-buyer-dispute-${tag}@example.com`);
    const charge = one.invoices[2].charge as Record<string, unknown>;
    const intent = one.invoices[2].charge.payment_intent;
    refusedFor.set(intent, "charge_expired_for_refund");
    await remember(ACCOUNT, one.session, about);
    const from = to(OWNER).length;
    for (let day = 0; day <= 12; day += 1) {
      // Day 5: a dispute opens, read on the charge, or found by the refund that Stripe then refuses. Day 8: the creator won.
      if (day === 5 && seen) Object.assign(charge, { disputed: true, dispute: { id: `dp_${tag}`, object: "dispute", charge: charge.id, status: "under_review" } });
      if (day === 5 && !seen) refusedFor.set(intent, "charge_disputed");
      if (day === 8 && seen) Object.assign(charge, { dispute: { id: `dp_${tag}`, object: "dispute", charge: charge.id, status: "won" } });
      if (day === 8) refusedFor.set(intent, "charge_expired_for_refund");
      await settlePlans();
      tick(1);
    }
    is(`${tag}: one email`, to(OWNER).slice(from).map((mail) => mail.text.includes(one.invoices[2].id)), [true]);
    refusedFor.clear();
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
  }

  part("Read before review: told before invoices were named, then a list that does not read, or a dispute open on it, then one that does: told nothing twice");
  for (const how of ["list", "dispute"] as const) {
    const old = plan(2, 80, 3, `late-buyer-old-${how}@example.com`);
    const charge = old.invoices[2].charge as Record<string, unknown>;
    refusedFor.set(old.invoices[2].charge.payment_intent, "charge_expired_for_refund");
    const mark = clock - 4 * DAY;
    await redis.pipeline([["ZADD", "nl:plans:retry", clock, `${ACCOUNT}|${old.session}|${mark}|${about.sid}|${about.product}||${mark}|told`]]);
    const from = to(OWNER).length;
    for (let day = 0; day <= 6; day += 1) {
      if (day < 3 && how === "list") moreThanAPage.add(old.sub);
      else moreThanAPage.delete(old.sub);
      if (how === "dispute") Object.assign(charge, day < 3 ? { disputed: true, dispute: { id: "dp_old", object: "dispute", charge: charge.id, status: "under_review" } } : { disputed: false, dispute: null });
      await settlePlans();
      tick(1);
    }
    is(`${how}: no email`, to(OWNER).length - from, 0);
    refusedFor.clear();
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
  }

  part("Refunded, then owed anew because that refund failed: a notice of its own");
  {
    const at = { sid: about.sid, product: about.product, account: ACCOUNT, session: "cs_test_owedAnew01", days: 3, invoices: ["in_owedAnew01"] };
    const before = to(OWNER).length;
    const now = 1_900_300_000;
    await tellPlanOwed({ ...at, owed: 1_900_000_000, now });
    await tellPlanOwed({ ...at, owed: 1_900_000_000, now });
    const once = to(OWNER).slice(before).map((one) => one.key);
    await tellPlanOwed({ ...at, owed: 1_900_900_000, now });
    await tellPlanOwed({ ...at, owed: 1_900_000_000, now: now + 9 * 86_400 });
    const keys = to(OWNER).slice(before).map((one) => one.key);
    is("the same debt goes under one key, a later one under another, and so does this one told anew days later", [new Set(once).size, new Set(keys).size], [1, 3]);
  }

  part("Refunded with its buyer still to be told: what comes after is a debt of its own, and a refund made again is watched anew");
  {
    const wait = plan(2, 80, 3, "late-buyer-wait@example.com");
    const row = wait.invoices[2];
    const made = () => refunds[row.charge.payment_intent] ?? [];
    const failLast = () => {
      const last = made().at(-1);
      if (last) last.status = "failed";
      row.charge.amount_refunded = 0;
    };
    await remember(ACCOUNT, wait.session, about);
    const toldOn: number[] = [];
    for (let day = 0; day <= 10; day += 1) {
      const before = to(OWNER).length;
      // Owed for four days, then refunded on a day the buyer's email is refused, and that refund fails before the next.
      balance = day === 4 ? 1_000_000 : 0;
      resendFails = day === 4;
      await settlePlans();
      if (to(OWNER).length > before) toldOn.push(day);
      if (day === 4) {
        const [line] = (await redis.pipeline([["ZRANGE", "nl:plans:retry", 0, -1]])) as string[][];
        const parts = (line.find((member) => member.startsWith(`${ACCOUNT}|${wait.session}|`)) ?? "").split("|");
        is("refunded, its buyer not told: in the line, and watched from now", [parts[1], parts[8] ?? ""], [wait.session, String(Math.floor(Date.now() / 1000))]);
        failLast();
      }
      tick(1);
    }
    is("the creator told of each debt, once", [toldOn, made().map((one) => one.status)], [[3, 8], ["failed"]]);
    await redis.pipeline([["DEL", "nl:plans:retry"]]);

    // Refunded, its buyer not told, and the account refuses us from the next day on: it has ended, so its creator is
    // never told that its end could not be saved, and it is let go once its watch is over.
    balance = 1_000_000;
    const shut = plan(2, 80, 3, "late-buyer-shut@example.com");
    await remember(ACCOUNT, shut.session, about);
    resendFails = true;
    const settled: number[] = [];
    for (let day = 0; day <= 2; day += 1) {
      if (day) tick(1);
      settled.push((await settlePlans()).done);
    }
    is("counted done once, on the day it was refunded, however long its buyer waits", settled, [1, 0, 0]);
    resendFails = false;
    const mails = to(OWNER).length;
    shutOut = true;
    let stuck = 0;
    const said: string[] = [];
    const quiet = console.error;
    console.error = (...words: unknown[]) => said.push(words.map(String).join(" "));
    for (let day = 1; day <= 45; day += 1) {
      tick(1);
      stuck += (await settlePlans()).stuck;
    }
    shutOut = false;
    console.error = quiet;
    is("and that it was let go so is written down, once", said.filter((line) => line.includes("let go with no answer at its last looks") && line.includes(shut.session)).length, 1);
    is("ended and refunded, its account then refusing us: never stuck, nothing said to its creator, let go in the end", [stuck, to(OWNER).length - mails, await inALine(shut.session)], [0, 0, false]);

    // So many payments given back that their emails, refused every day, go on past the watch: one day on which Stripe
    // does not answer then never lets the plan go with the last buyers untold.
    const long = plan(2, 180, 26, "late-buyer-long@example.com");
    // A weekly one. Its refunds come with each charge, as asked for: so many are read in the one list.
    (sessions[long.session].metadata as Record<string, string>).plan_interval = "week";
    for (const [i, { charge }] of long.invoices.entries()) {
      long.invoices[i].created = clock - (180 - 7 * i) * DAY;
      Object.defineProperty(charge, "refunds", { enumerable: true, get: () => ({ object: "list", data: refunds[charge.payment_intent] ?? [], has_more: false }) });
    }
    await remember(ACCOUNT, long.session, about);
    resendFails = true;
    const watched: string[] = [];
    for (let day = 0; day <= 44; day += 1) {
      await settlePlans();
      const [line] = (await redis.pipeline([["ZRANGE", "nl:plans:retry", 0, -1]])) as string[][];
      if (day <= 30) watched.push((line.find((member) => member.startsWith(`${ACCOUNT}|${long.session}|`)) ?? "").split("|")[8] ?? "");
      tick(1);
    }
    is("its watch counts from one day, not again from each day a buyer is untold", [...new Set(watched)].length, 2);
    shutOut = true;
    await settlePlans();
    shutOut = false;
    is("past its watch, one look with no answer: still in the line", await inALine(long.session), true);
    resendFails = false;
    for (let day = 0; day <= 12; day += 1) {
      tick(1);
      await settlePlans();
    }
    is("and the buyers left are told", to("late-buyer-long@example.com").length > 0, true);
    await redis.pipeline([["DEL", "nl:plans:retry"]]);

    // Settled and watched; made again late in the watch, on a day the buyer's mark does not read.
    balance = 1_000_000;
    const late = plan(2, 80, 3, "late-buyer-again@example.com");
    const again = late.invoices[2];
    await remember(ACCOUNT, late.session, about);
    const pipe = redis.pipeline;
    for (let day = 0; day <= 70; day += 1) {
      if (day === 28) {
        refunds[again.charge.payment_intent][0].status = "failed";
        again.charge.amount_refunded = 0;
        (redis as unknown as { pipeline: unknown }).pipeline = async (sent: (string | number)[][]) => {
          const replies = (await pipe.call(redis, sent)) as unknown[];
          return sent.map((one, i) => (one[0] === "HEXISTS" && String(one[1]).startsWith("nl:plans:late-told:") ? "?" : replies[i]));
        };
      }
      await settlePlans();
      (redis as unknown as { pipeline: unknown }).pipeline = pipe;
      if (day === 28) is("made again, its buyer not known to be told", [refunds[again.charge.payment_intent].map((one) => one.status), to("late-buyer-again@example.com").length], [["failed", "succeeded"], 1]);
      if (day === 50) is("still watched, three weeks after it was made again", await inALine(late.session), true);
      tick(1);
    }
    is("and let go once that watch is over, the buyer told once", [await inALine(late.session), to("late-buyer-again@example.com").length], [false, 1]);
    await redis.pipeline([["DEL", "nl:plans:retry"]]);
    resendFails = false;
  }

  part("A try stays within the registry's figures");
  const declared = (registry as Record<string, unknown>).PLAN_SETTLE_RUN as Record<string, number>;
  const sites = (registry as Record<string, unknown>).EMAIL_SITES as Record<string, string[]>;
  is("the buyer's email is a store email site", sites["lib/plan-late-notice.ts"], ["store"]);
  is("the registry names the buyer emails a try sends and their commands", [typeof declared.lateTellsPerTry, typeof declared.lateTellCommandsPerPlan], ["number", "number"]);
  const many = "late-buyer-five@example.com";
  const e = plan(2, 240, 8, many);
  await remember(ACCOUNT, e.session, about);
  type Pipe = (commands: (string | number)[][]) => Promise<unknown[]>;
  const real: Pipe = redis.pipeline.bind(redis);
  let commands = 0;
  (redis as unknown as { pipeline: Pipe }).pipeline = async (sent) => {
    commands += sent.length;
    return real(sent);
  };
  // Only this plan in the lines: the plans settled above are still watched for a refund failed later, and the clock
  // moved past some of their weeks; they would be tried in this run too.
  await redis.pipeline([["DEL", "nl:plans:retry"]]);
  stripeCalls = 0;
  const run = await settlePlans();
  (redis as unknown as { pipeline: Pipe }).pipeline = real;
  is("emails within lateTellsPerTry", to(many).length <= declared.lateTellsPerTry, true);
  is("Redis commands within readCommandsPerRun + ownCommandsPerPlanTried + lateTellCommandsPerPlan", commands <= declared.readCommandsPerRun + declared.ownCommandsPerPlanTried + declared.lateTellCommandsPerPlan, true);
  is("Stripe calls within stripeCallsPerPlanTried", stripeCalls <= declared.stripeCallsPerPlanTried, true);
  is("one plan tried", Object.values(run).reduce((sum, n) => sum + n, 0) >= 1, true);
  for (let pass = 0; pass < 6; pass += 1) {
    tick(1);
    await settlePlans();
  }
  is("in the end each late payment emailed once", to(many).length, 6);

  // The dearest: three payments given back in one try for a store with no email left, so each claim and each count for
  // an email goes back. A script counts as itself and the calls it made (MOVE_IF_LIVE three, the give-back two).
  const spent = plan(2, 130, 5, "late-buyer-spent@example.com");
  await remember(ACCOUNT, spent.session, about);
  // And the month's place of its free store is taken in this try, not in an earlier one of the month.
  await redis.pipeline([["DEL", "nl:plans:retry", ...redis.keys().filter((key) => key.startsWith("nl:free:"))]]);
  const inside: Record<string, number> = { "plan-move-if-live:v1": 3, "allowance-give-back:v1": 2 };
  let ran = 0;
  let claims = 0;
  (redis as unknown as { pipeline: Pipe }).pipeline = async (sent) => {
    for (const command of sent) {
      if (command[0] === "HEXISTS" && String(command[1]).startsWith("nl:plans:late-told:")) claims += 1;
      else ran += 1;
      if (command[0] === "EVAL") ran += inside[/^-- marktmorgen:(\S+)/.exec(String(command[1]))?.[1] ?? ""] ?? 1_000;
      if (command[0] === "INCRBY" && String(command[1]).startsWith("nl:allow:transactional:")) await real([["SET", command[1], 1_000_000_000]]);
    }
    return real(sent);
  };
  await settlePlans();
  (redis as unknown as { pipeline: Pipe }).pipeline = real;
  is("none sent, three claims given back", [to("late-buyer-spent@example.com").length, claims], [0, 3]);
  // Less the run's two reads and the plan's own move (a GET, MOVE_IF_LIVE and its three, SREM, ZREM); more a claim for
  // each of the 100 late payments a list can hold, and one for a product read outside the store's own record.
  is("lateTellCommandsPerPlan is the dearest try", ran - declared.readCommandsPerRun - 7 + 100 + 1, declared.lateTellCommandsPerPlan);

  console.error = realError;
  Date.now = realNow;
  done();
}
void main();
