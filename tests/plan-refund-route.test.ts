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
import { setPlanEndedAt } from "./closed-for-erasure";
import { setSubscription } from "@/lib/store";
import { done, is, part } from "./check";
import { POST } from "@/app/api/billing/refund/route";
import { ENDING_KEY, finishPlanRefunds, issueReview } from "@/lib/plan-refund-flow";
import { CLOSING_DAYS } from "@/lib/plan-closing-rules";
import { REFUND_DAYS } from "@/lib/plan";
import { REFUND_DONE, SUPPORT_ADDRESS, planRefundLetter, refundEffects, refusalWords } from "@/lib/plan-refund-words";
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
  is("it says the amount and that the plan ended", [letter.text.includes("We refunded $69 for your Marktmorgen plan"), letter.text.includes("Your plan has ended."), letter.subject.endsWith("your plan payment was refunded")], [true, true, true]);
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
    is("the note is left, and the daily job emails and drops it", [world.emails.map((e) => e.subject.endsWith("your plan payment was refunded")), m.refunds().length, await m.note()], [[true], 1, null]);
  }

  part("The same, after an earlier request whose own refund was made");
  for (const lost of ["its answer", "the request"] as const) {
    const m = await paidShop({ at: NOW - 2 * DAY });
    m.addPayment(NOW - DAY);
    who.store = await m.store();
    // The earlier request: both payments in its note, the first one refunded, the second one not.
    const [first, second] = world.charges.slice(-2);
    world.refunds.push({ id: `re_earlier${lost === "its answer" ? "A" : "B"}`, object: "refund", charge: first.id, payment_intent: first.payment_intent, amount: 6_900, currency: "usd", status: "succeeded", created: NOW, metadata: { plan_refund: who.store.sid } });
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
    is(`${lost}: said as made, in words that do not count the payments`, [said, REFUND_DONE.made.body.includes("another refund may still be on its way"), m.allRefunds().map((r) => [r.charge === first.id ? "first" : "second", r.status]), m.sub().status], ["made", true, [["first", "succeeded"], ["second", "succeeded"]], "canceled"]);
    is("the note and the email are as the removal left them", [(await m.note()) === null, world.emails.length], [lost === "its answer", 0]);
  }

  part("Another payment's refund, from an earlier request (#6302)");
  // The earlier request asked for both payments and only the first one's refund was made; now the second one's is.
  for (const [first, told] of [["pending", "ending"], ["failed", "partial"], ["succeeded", "refunded"], ["unread", "ending"]] as const) {
    const m = await paidShop({ at: NOW - 2 * DAY });
    const next = m.addPayment(NOW - DAY);
    who.store = await m.store();
    const [one, two] = world.charges.slice(-2);
    const waiting = { id: `re_earlier${first}`, object: "refund", charge: one.id, payment_intent: one.payment_intent, amount: 6_900, currency: "usd", status: first === "unread" ? "a new word" : first, created: NOW, metadata: { plan_refund: who.store.sid } };
    world.refunds.push(waiting);
    one.amount_refunded = 6_900;
    m.sub().cancel_at_period_end = true;
    await redis.pipeline([["HSET", ENDING_KEY, who.store.sid, JSON.stringify({ s: m.subId, at: NOW - 60, t: NOW - 60, m: 1, p: [{ c: one.id, a: 6_900 }, { c: next, a: 6_900 }] })]]);
    world.emails = [];
    const mine = () => world.emails.filter((e) => e.to === who.store!.email);
    is(`${first}: what is told`, (await post(await issueReview(who.store.sid, 6_900))).done, told);
    const whole = ["succeeded", 1, true];
    is(`${first}: the plan ends, the email goes and the note is dropped only when both are made`, [m.allRefunds().find((r) => r.charge === two.id)?.status, mine().length, m.sub().status === "canceled" && (await m.note()) === null], first === "succeeded" ? whole : ["succeeded", 0, false]);
    is(`${first}: until then the stop stays, so nothing renews`, m.sub().status === "canceled" || m.sub().cancel_at_period_end === true, true);
    waiting.status = "succeeded";
    await finishPlanRefunds(Date.now() + 10_000);
    is(`${first}: once both are made: ended, one email in all`, [m.sub().status, mine().length, await m.note(), m.allRefunds().length], ["canceled", 1, null, 2]);
    if (first !== "succeeded") is(`${first}: with the whole amount`, mine()[0].text.includes("We refunded $138 for your Marktmorgen plan"), true);
  }

  // While the first refund is pending the plan ends by itself, or is kept by its creator: the emails of the daily job say how it is then.
  for (const [late, plan, says] of [
    ["succeeded", "ended", "Your plan ended on December 20, 2026 (UTC). Your checkout and the other paid features of your plan stopped with it.\nYour store stays as it is for 30 days from December 20, 2026 (UTC): its page"],
    ["succeeded", "ended, not recorded", "Your plan has ended. Your checkout and the other paid features of your plan stopped with it.\nYour store stays as it is for 30 days from today: its page"],
    ["failed", "ended", "Your plan has ended, and nothing more will be charged for it."],
    ["failed", "stops", "Your plan is set to stop at the end of the period you paid for, and nothing more will be charged for it."],
    ["failed", "renews", "Your plan goes on and renews as usual unless you cancel it in your studio."],
    ["failed", "unknown", "We could not read your plan just now, so check your plan in your studio to see whether it renews."],
  ] as const) {
    const m = await paidShop({ at: NOW - 2 * DAY });
    const next = m.addPayment(NOW - DAY);
    who.store = await m.store();
    const one = world.charges.slice(-2)[0];
    const waiting = { id: `re_late${world.refunds.length}`, object: "refund", charge: one.id, payment_intent: one.payment_intent, amount: 6_900, currency: "usd", status: "pending", created: NOW, metadata: { plan_refund: who.store.sid } };
    world.refunds.push(waiting);
    one.amount_refunded = 6_900;
    m.sub().cancel_at_period_end = true;
    await redis.pipeline([["HSET", ENDING_KEY, who.store.sid, JSON.stringify({ s: m.subId, at: NOW - 60, t: NOW - 60, m: 1, p: [{ c: one.id, a: 6_900 }, { c: next, a: 6_900 }] })]]);
    await post(await issueReview(who.store.sid, 6_900));
    if (plan.startsWith("ended")) m.sub().status = "canceled";
    if (plan === "ended") {
      await setSubscription(who.store.email, { active: false, period: null });
      await setPlanEndedAt(who.store.email, Date.parse("2026-12-20T10:00:00.000Z"));
    }
    if (plan === "renews") m.sub().cancel_at_period_end = false;
    if (plan === "unknown") m.sub().cancel_at_period_end = "a new word";
    waiting.status = late;
    world.emails = [];
    await finishPlanRefunds(Date.now() + 10_000, NOW + 8 * DAY);
    const [sent, ...more] = world.emails.filter((e) => e.to === who.store!.email).map((e) => e.text);
    is(`${late}, the plan ${plan}: one email, with the plan as it is, and the note goes`, [sent.includes(says), /ends today|taking payments today|when your plan ends/.test(sent), more.length, await m.note()], [true, false, 0, null]);
  }
  is("the notice of a refund on its way never says that nothing would be refunded", [REFUND_DONE.ending.body.includes("nothing is refunded"), REFUND_DONE.ending.body.includes("all or part of the refund did not go through")], [false, true]);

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
  is("the letter's pending wording", planRefundLetter({ store: "Maya", cents: 6_900, currency: "usd", pending: true, assistant: false, endedAt: "" }).text.includes("still processing"), true);
  is("what happens says closing stops the renewals sold on the creator's own Stripe, never that it is untouched", [refundEffects({ assistant: false }).some((line) => line.includes("stopped at Stripe")), refundEffects({ assistant: false }).some((line) => /not touched/.test(line))], [true, false]);
  done();
}

void main();
