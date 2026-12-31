/**
 * The plan refund route and the words around it (305 [SY1] unit 2b2:
 * app/api/billing/refund/route.ts, lib/plan-refund-words.ts, the email in
 * lib/plan-refund-flow.ts), against the stand-in Stripe and Resend of
 * tests/plan-refund-stripe-world.ts. The signed-in creator is set by the
 * test (tests/plan-refund-route-world.ts). Nothing real is reached.
 *
 * What fails here:
 *   - a refund made without the review page's one-time pass, with a pass
 *     used before, by someone who is not the store's owner, or for another
 *     amount than the page showed;
 *   - no confirmation email, two of them, or one whose amount or words do
 *     not match what was done;
 *   - a refusal without a reason in plain words and the way to support.
 */
import { NextRequest } from "next/server";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { POST } from "@/app/api/billing/refund/route";
import { ENDING_KEY, finishPlanRefunds, issueReview } from "@/lib/plan-refund-flow";
import { CLOSING_DAYS } from "@/lib/plan-closing-rules";
import { REFUND_DAYS } from "@/lib/plan";
import { REFUND_DONE, SUPPORT_ADDRESS, planRefundLetter, refundEffects, refusalWords } from "@/lib/plan-refund-words";
import { setAssistantPlan, setSubscription } from "@/lib/store";
import { who } from "./plan-refund-route-world";
import { DAY, NOW, paidShop, world } from "./plan-refund-stripe-world";

const post = async (review: string) => {
  const response = await POST(new NextRequest("https://local.example/api/billing/refund", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `review=${encodeURIComponent(review)}` }));
  const to = new URL(response.headers.get("location")!);
  return { page: to.pathname, done: to.searchParams.get("done") };
};

async function main() {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_a_stand_in_key_for_tests_only";
  process.env.RESEND_API_KEY = "re_a_stand_in_key_for_tests_only";

  part("Only from the review page, only by the owner");
  const a = await paidShop();
  who.store = await a.store();
  is("no pass: nothing refunded, told on the review page", [await post(""), a.refunds().length], [{ page: "/studio/refund", done: "review" }, 0]);
  is("a made-up pass: nothing refunded", [(await post("abcdefghijklmnopqrstuvwx")).done, a.refunds().length], ["review", 0]);
  who.role = "admin";
  const asAdmin = await issueReview(who.store.sid, 6_900);
  is("an admin of the store: refused before anything", [(await post(asAdmin)).done, a.refunds().length, a.sub().cancel_at_period_end], ["owner", 0, false]);
  who.role = "owner";

  part("Confirmed on the review page");
  const pass = await issueReview(who.store.sid, 6_900);
  world.emails = [];
  is("refunded and ended", (await post(pass)).done, "refunded");
  is("one refund, for the amount shown; the plan ended", [a.refunds().map((r) => r.amount), a.sub().status, (await a.store()).subscriptionActive], [[6_900], "canceled", false]);
  is("one email, to the store's own address", world.emails.map((e) => e.to), [who.store.email]);
  const letter = world.emails[0];
  is("it says the amount and that the plan ended", [letter.text.includes("We refunded $69 for your Marktmorgen plan"), letter.text.includes("Your plan ends today"), letter.subject.endsWith("your plan payment was refunded")], [true, true, true]);
  is("sent under the refund's own key, so a retry never sends it twice", letter.key.includes(`plan-refund-told:${a.refunds()[0].id}`), true);
  is("the same pass again: nothing more", [(await post(pass)).done, a.refunds().length, world.emails.length], ["review", 1, 1]);

  part("Refunded and ended, and the last answer of the database lost (#6296)");
  for (const lost of ["its answer", "the request"] as const) {
    const m = await paidShop();
    who.store = await m.store();
    const again = await issueReview(who.store.sid, 6_900);
    world.emails = [];
    const real = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0][0] !== "HDEL" || commands[0][1] !== ENDING_KEY) return real.call(redis, commands);
      if (lost === "its answer") await real.call(redis, commands);
      throw new Error("a stand-in lost connection");
    }) as typeof redis.pipeline;
    const said = (await post(again)).done;
    redis.pipeline = real;
    is(`${lost}: said as made`, [said, m.refunds().map((r) => r.amount), m.sub().status], ["made", [6_900], "canceled"]);
    if (lost === "its answer") continue;
    await finishPlanRefunds(Date.now() + 10_000);
    is("the note is left, and the daily job emails, with nothing said to end today, and drops it", [world.emails.map((e) => [e.subject.endsWith("your plan payment was refunded"), e.text.includes("The plan this refund is for has ended."), e.text.includes("today")]), m.refunds().length, await m.note()], [[[true, true, false]], 1, null]);
  }

  part("The same, with another payment's refund still pending from an earlier request");
  for (const lost of ["its answer", "the request"] as const) {
    const m = await paidShop({ at: NOW - 2 * DAY });
    m.addPayment(NOW - DAY);
    who.store = await m.store();
    // The earlier request: both payments in its note, the first one's refund pending, the second one's failed.
    const [first, second] = world.charges.slice(-2);
    world.refunds.push({ id: `re_earlier${lost === "its answer" ? "A" : "B"}`, object: "refund", charge: first.id, payment_intent: first.payment_intent, amount: 6_900, currency: "usd", status: "pending", created: NOW, metadata: { plan_refund: who.store.sid } });
    first.amount_refunded = 6_900;
    await redis.pipeline([["HSET", ENDING_KEY, who.store.sid, JSON.stringify({ s: m.subId, at: NOW - 60, t: NOW - 60, m: 1, p: [{ c: first.id, a: 6_900 }, { c: second.id, a: 6_900 }] })]]);
    const again = await issueReview(who.store.sid, 6_900);
    world.emails = [];
    const real = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0][0] !== "HDEL" || commands[0][1] !== ENDING_KEY) return real.call(redis, commands);
      if (lost === "its answer") await real.call(redis, commands);
      throw new Error("a stand-in lost connection");
    }) as typeof redis.pipeline;
    const said = (await post(again)).done;
    redis.pipeline = real;
    is(`${lost}: said as made, and the notice says that another may still be on its way`, [said, REFUND_DONE.made.body.includes("another refund may still be on its way"), m.allRefunds().map((r) => [r.charge === first.id ? "first" : "second", r.status]), m.sub().status], ["made", true, [["first", "pending"], ["second", "succeeded"]], "canceled"]);
    is("the note and the email are as the removal left them", [(await m.note()) === null, world.emails.length], [lost === "its answer", 0]);
  }

  part("Another amount than the page showed");
  const b = await paidShop();
  who.store = await b.store();
  const stale = await issueReview(who.store.sid, 5_000);
  is("the policy gives another amount now: nothing refunded, the new one shown", [(await post(stale)).done, b.refunds().length], ["changed", 0]);
  is("and the stop set for it taken back", [b.sub().status, b.sub().cancel_at_period_end], ["active", false]);
  const newer = await issueReview(who.store.sid, 6_900);
  await issueReview(who.store.sid, 6_900);
  is("an older copy of the page, once a newer one was opened: refused", [(await post(newer)).done, b.refunds().length], ["review", 0]);

  part("Not owed");
  const late = await paidShop({ at: NOW - 400 * 86_400 });
  who.store = await late.store();
  is("outside the window: told why on the review page, nothing changed", [(await post(await issueReview(who.store.sid, 6_900))).done, late.refunds().length, late.sub().cancel_at_period_end], ["none", 0, false]);

  part("Pressed twice, or answered part way");
  const c = await paidShop();
  who.store = await c.store();
  const twice = await issueReview(who.store.sid, 6_900);
  world.slow = 30;
  const both = (await Promise.all([post(twice), post(twice)])).map((r) => r.done).sort();
  world.slow = 0;
  is("two presses at once: one refund, and the second told it is being handled, never 'nothing'", [both, c.refunds().length], [["busy", "refunded"], 1]);

  const d = await paidShop();
  who.store = await d.store();
  world.refundsDown = true;
  is("the refund write fails after we set the stop: 'could not confirm', the stop kept", [(await post(await issueReview(who.store.sid, 6_900))).done, d.sub().cancel_at_period_end], ["error-stop", true]);
  world.refundsDown = false;

  const e = await paidShop({ stopSet: true });
  who.store = await e.store();
  world.refundsDown = true;
  is("the refund write fails, the creator had set the stop: 'could not confirm', not 'nothing'", [(await post(await issueReview(who.store.sid, 6_900))).done, Boolean(await e.note())], ["unsure", true]);
  world.refundsDown = false;

  const f = await paidShop();
  who.store = await f.store();
  world.stopDown = true;
  is("the stop cannot be set: nothing was done, told so", [(await post(await issueReview(who.store.sid, 6_900))).done, f.refunds().length, await f.note()], ["error", 0, null]);
  world.stopDown = false;

  const g = await paidShop();
  who.store = await g.store();
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((cmd) => cmd[0] === "HSET" && cmd[1] === ENDING_KEY)) throw new Error("a stand-in store failure");
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const thrown = await post(await issueReview(who.store.sid, 6_900));
  redis.pipeline = pipeline;
  is("the store fails before any money moves: told nothing was done, never a raw error", [thrown.page, thrown.done, g.refunds().length], ["/studio/refund", "error", 0]);

  part("The emails of the daily job, for the plan as it is by then (#6303)");
  const before = "The plan this refund is for has ended. Open your studio to see your store's plan now and, if your store is closing, the day it closes and how to download its data.";
  for (const [plan, says] of [
    ["still running", "Your plan ends today."],
    ["ended by itself since", before],
    ["replaced by another plan since", before],
  ] as const) {
    const m = await paidShop({ at: NOW - DAY });
    who.store = await m.store();
    world.refundStatus = "pending";
    const answer = await post(await issueReview(who.store.sid, 6_900));
    world.refundStatus = "succeeded";
    m.refunds()[0].status = "succeeded";
    if (plan !== "still running") {
      m.sub().status = "canceled";
      await setSubscription(who.store.email, { active: false, period: null });
    }
    if (plan === "replaced by another plan since") await setSubscription(who.store.email, { subscriptionId: `${m.subId}next`, active: true, tier: "creator", cycle: "month", trialEnds: 0 });
    world.emails = [];
    await finishPlanRefunds(Date.now() + 10_000, NOW + DAY);
    const sent = world.emails.filter((e) => e.to === who.store!.email).map((e) => e.text);
    const now = await m.store();
    is(`a refund pending, then made, the plan ${plan}: one email, true of the plan`, [answer.done, sent.length, sent[0].includes("We refunded $69"), sent[0].includes(says), /ends today|stops taking payments today|for 30 days/.test(sent[0]), sent[0].includes("Store assistant"), now.subscriptionActive, await m.note()], ["ending", 1, true, true, plan === "still running", false, plan === "replaced by another plan since", null]);
  }
  {
    const m = await paidShop({ at: NOW - DAY });
    who.store = await m.store();
    world.refundStatus = "pending";
    await post(await issueReview(who.store.sid, 6_900));
    world.refundStatus = "succeeded";
    m.refunds()[0].status = "succeeded";
    // The store is read as having no plan, and has it again by the time its refund has been read.
    await setSubscription(who.store.email, { active: false, period: null });
    const real = globalThis.fetch;
    let again = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).includes("/refunds") && again++ === 0) await setSubscription(who.store!.email, { subscriptionId: m.subId, active: true, tier: "creator", cycle: "month", trialEnds: 0 });
      return real(input, init);
    }) as typeof fetch;
    world.emails = [];
    await finishPlanRefunds(Date.now() + 10_000, NOW + DAY);
    globalThis.fetch = real;
    const sent = world.emails.filter((e) => e.to === who.store!.email).map((e) => e.text);
    is("the plan running again while its refund is read: one email, which says that it ends today", [again > 0, sent.length, sent[0].includes("Your plan ends today."), sent[0].includes(before), (await m.store()).subscriptionActive], [true, 1, true, false, false]);
  }
  // The Store assistant add-on, as Stripe has it by the time the plan ends: at once, or after its stop was refused at first.
  const stops = "Your Store assistant add-on stops at the end of the month you already paid for, and nothing more is charged for it.";
  const unsure = "We could not confirm that nothing more will be charged for your Store assistant add-on. Reply to this email and we will check it for you.";
  for (const [when, status, says] of [
    ["at once", "active", stops],
    ["at once", "past_due", unsure],
    ["at once", "past_due, set to stop", unsure],
    ["at once", "past_due, recorded before", unsure],
    ["at once", "disputed, recorded before", unsure],
    ["at once", "canceled", null],
    ["by the daily job", "active", stops],
    ["by the daily job", "past_due", unsure],
    ["by the daily job", "canceled", null],
  ] as const) {
    const m = await paidShop({ at: NOW - DAY });
    const addOn = `${m.subId}addon`;
    const row = { id: addOn, customer: m.sub().customer, status: "active" as string, cancel_at: null, cancel_at_period_end: false, items: { object: "list", data: [{ quantity: 1, price: { unit_amount: 6_900, currency: "usd", recurring: { interval: "month", interval_count: 1 } }, current_period_start: NOW - DAY, current_period_end: NOW + 29 * DAY }] } };
    world.subs.set(addOn, row);
    await setAssistantPlan((await m.store()).email, { subscriptionId: addOn, active: !status.endsWith("recorded before"), period: null, cancelsAtEnd: false, ...(status.startsWith("disputed") ? { terminal: true, disputedAt: "2026-12-20T10:00:00.000Z" } : { disputedAt: "" }) });
    who.store = await m.store();
    world.emails = [];
    // Once the note is gone nothing reads the store again: what the email says was known by then.
    const real = redis.pipeline;
    let dropped = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (dropped && commands.some((c) => c[0] === "GET" && String(c[1]).startsWith("nl:store:"))) throw new Error("a stand-in store failure");
      const out = await real.call(redis, commands);
      if (commands[0][0] === "HDEL" && commands[0][1] === ENDING_KEY) dropped = true;
      return out;
    }) as typeof redis.pipeline;
    if (when === "at once") row.status = status.startsWith("disputed") ? "active" : status.split(",")[0];
    else world.postDownFor.add(addOn);
    if (status.endsWith("set to stop")) row.cancel_at_period_end = true;
    await post(await issueReview(who.store.sid, 6_900));
    if (when === "by the daily job") {
      is(`the add-on's stop refused at first (then ${status}): the plan has ended and no email goes yet`, [(await m.store()).subscriptionActive, world.emails.length], [false, 0]);
      world.postDownFor.delete(addOn);
      row.status = status;
      await finishPlanRefunds(Date.now() + 10_000, NOW + DAY);
    }
    redis.pipeline = real;
    const sent = world.emails.filter((e) => e.to === who.store!.email).map((e) => e.text.split("\n"));
    is(`the plan's end taken ${when}, the add-on ${status}: one email, with the add-on as it is`, [sent.length, sent[0].filter((line) => line.includes("Store assistant")), sent[0].includes(before), row.cancel_at_period_end, await m.note()], [1, says ? [says] : [], when === "by the daily job", says === stops || status.endsWith("set to stop"), null]);
  }
  for (const plan of ["set to stop", "kept by its creator", "ended by itself since"] as const) {
    const m = await paidShop({ at: NOW - 2 * DAY });
    m.addPayment(NOW - DAY);
    who.store = await m.store();
    world.refundsLeft = 1;
    const answer = await post(await issueReview(who.store.sid, 13_800));
    world.refundsLeft = null;
    if (plan === "kept by its creator") m.sub().cancel_at_period_end = false;
    if (plan === "ended by itself since") m.sub().status = "canceled";
    world.emails = [];
    await finishPlanRefunds(Date.now() + 10_000, NOW + 8 * DAY);
    const sent = world.emails.filter((e) => e.to === who.store!.email).map((e) => e.text);
    is(`a part not made, the plan ${plan}: one email, which leaves the plan to the studio`, [answer.done, sent.length, sent[0].includes("Only part of the refund"), sent[0].includes("\n\nCheck your plan in your studio to see whether it renews.\nReply to this email"), /set to stop|nothing more will be charged/.test(sent[0]), await m.note()], ["partial", 1, true, true, false, null]);
  }

  part("The words");
  const reasons = ["no_plan_payment", "not_paid", "nothing_paid", "dispute_open", "dispute_returned", "already_refunded", "guarantee_used", "outside_window", "renewal", "switch_charge", "months_used", "fee_kept"];
  is("every reason is said in plain words, with the way to support", reasons.every((reason) => {
    const w = refusalWords({ refund: { kind: "none", reason } as never });
    return !w.body.startsWith("This payment cannot be refunded") && w.body.includes(SUPPORT_ADDRESS);
  }), true);
  // The same words reach a renewal inside the window whose first payment was not covered (the guarantee used
  // before, for another store), so they never say it was made after the window (independent review, 31/10/2026).
  const partWords = REFUND_DONE.partial;
  is("part of a refund made: said so, with the stop kept and the way to support", [partWords.title, /Part of your refund is on its way/.test(partWords.body), /set to stop at the end of the period you paid for/.test(partWords.body), partWords.body.includes("do not know")], ["Part of your refund went through", true, true, false]);
  is("a renewal or a switch is refused with words true inside the window too (owner, 31/10/2026 15h41)", ["renewal", "switch_charge"].map((reason) => {
    const body = refusalWords({ refund: { kind: "none", reason } as never }).body;
    return [body.includes(`within ${REFUND_DAYS} days of that payment`), body.includes("once per person"), /more than \d+ days after/.test(body)];
  }), [[true, true, false], [true, true, false]]);
  is("the guarantee is once per person", refusalWords({ refund: { kind: "none", reason: "guarantee_used" } as never }).body.includes("once per person"), true);
  is("the window is the policy's", refusalWords({ refund: { kind: "none", reason: "outside_window" } as never }).body.includes(`${REFUND_DAYS} days`), true);
  is("not decidable: support, never a no", ["customer_credit", "stripe_unread", "unreadable"].every((reason) => refusalWords({ refund: { kind: "unknown", reason } as never }).body.includes(SUPPORT_ADDRESS)), true);
  is("what happens to the store uses the closing rules' own days", refundEffects({ assistant: false }).some((line) => line.includes(`${CLOSING_DAYS} days`)), true);
  is("the add-on is mentioned only when the store has it", [refundEffects({ assistant: true }).length - refundEffects({ assistant: false }).length], [1]);
  is("the letter's pending wording", planRefundLetter({ store: "Maya", cents: 6_900, currency: "usd", pending: true, addOn: "none", ends: true }).text.includes("still processing"), true);
  is("what happens says closing stops the renewals sold on the creator's own Stripe, never that it is untouched", [refundEffects({ assistant: false }).some((line) => line.includes("stopped at Stripe")), refundEffects({ assistant: false }).some((line) => /not touched/.test(line))], [true, false]);
  done();
}

void main();
