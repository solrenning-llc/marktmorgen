/**
 * The plan refund (app/api/billing/refund/route.ts, lib/plan-refund-flow.ts) with a failure at each of its steps in
 * turn (tests/fault-sim.ts), then what follows it for real: the daily job, and the creator asking again when nothing
 * was given back. Stripe and Resend are the stand-ins of tests/plan-refund-stripe-world.ts; nothing real is reached.
 */
import { NextRequest } from "next/server";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { FAILURES, withFailure } from "./fault-sim";
import { POST } from "@/app/api/billing/refund/route";
import { ENDING_KEY, FLOW_LOCK_SECONDS, SETTLE_SECONDS, finishPlanRefunds, issueReview } from "@/lib/plan-refund-flow";
import { who } from "./plan-refund-route-world";
import { DAY, paidShop, world } from "./plan-refund-stripe-world";

const CENTS = 6_900;
const post = async (review: string) => {
  const response = await POST(new NextRequest("https://local.example/api/billing/refund", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: `review=${encodeURIComponent(review)}` }));
  return new URL(response.headers.get("location")!).searchParams.get("done");
};
type Shop = Awaited<ReturnType<typeof paidShop>>;
const given = (s: Shop) => s.refunds().reduce((sum, r) => sum + Number(r.amount), 0);
/** The letters that say the refund was made, once for each of Resend's keys: it sends one key once. */
const letters = (s: Shop, to: string) => new Set(world.emails.filter((e) => e.to === to && e.subject.endsWith("was refunded")).map((e) => e.key)).size;
/** Whether the email itself was asked of a sender that failed: it is asked once (#6299). */
const noMail = (steps: string[], at: number, how: (typeof FAILURES)[number]) =>
  how.endsWith("outage") || [at, how === "lost, the next refused" ? at + 1 : at].some((step) => steps[step - 1] === "POST api.resend.com/emails");
/** Answers whose page says that nothing was refunded. */
const NOTHING = new Set(["error", "none", "changed", "review", "later", "unread"]);

async function run(at: number, how: (typeof FAILURES)[number]) {
  const wrong: string[] = [];
  // Only this shop's: Stripe's own page holds 100 at most, and the stand-in gives them all in one.
  world.refunds.length = 0;
  world.emails.length = 0;
  const shop = await paidShop();
  who.store = await shop.store();
  const to = who.store.email;
  const pass = await issueReview(who.store.sid, CENTS);
  const { answer, threw, steps } = await withFailure(at, how, () => post(pass));
  const mailFailed = noMail(steps, at, how);
  if (threw) wrong.push(`the page failed: ${String(threw)}`);
  if ((steps[at - 1] ?? "").includes("take-review") && answer !== "unchecked") wrong.push(`told "${answer}" with the pass not read`);
  if (given(shop) > CENTS) wrong.push(`refunded ${given(shop)}`);
  if (answer === "refunded" && (given(shop) !== CENTS || shop.sub().status !== "canceled" || (await shop.store()).subscriptionActive)) wrong.push("told refunded, and it is not all done");
  if (answer === "refunded" && !mailFailed && letters(shop, to) !== 1) wrong.push(`told refunded, with ${letters(shop, to)} letters`);
  if (NOTHING.has(answer ?? "") && given(shop) > 0) wrong.push(`told "${answer}", and ${given(shop)} was refunded`);
  // The daily job, on two days, once the lock a stopped request left has gone.
  redis.advance((FLOW_LOCK_SECONDS + 1) * 1000);
  const now = Math.floor(Date.now() / 1000);
  for (const later of [SETTLE_SECONDS + 60, DAY]) await finishPlanRefunds(Date.now() + 60_000, now + later);
  if (given(shop) === 0) {
    if (shop.sub().cancel_at_period_end) wrong.push(`told "${answer}": nothing refunded, and the plan is left to stop`);
    if (shop.sub().status !== "active") wrong.push("nothing refunded, and the plan ended");
    who.store = await shop.store();
    const again = await post(await issueReview(who.store.sid, CENTS));
    if (again !== "refunded") wrong.push(`asked again: ${again}`);
  }
  if (given(shop) !== CENTS || shop.refunds().length !== 1) wrong.push(`in the end ${shop.refunds().length} refunds of ${given(shop)}`);
  if (shop.sub().status !== "canceled" || (await shop.store()).subscriptionActive) wrong.push(`told "${answer}": in the end the plan is ${String(shop.sub().status)}, the store ${(await shop.store()).subscriptionActive ? "on it" : "off it"}`);
  if (await shop.note()) wrong.push("the note is left");
  // The letter is asked of Resend once, after the page's own answer is known (`mail` in lib/plan-refund-flow.ts): Resend down is no letter.
  // The note removed, and then nothing answered: nobody can put it back, on `main` neither. The page says "unsure".
  const noNoteNoAnswer = how === "lost, then outage" && (steps[at - 1] ?? "").startsWith("redis HDEL") && answer === "unsure";
  if (letters(shop, to) !== 1 && !noNoteNoAnswer && !(answer === "refunded" && mailFailed)) wrong.push(`told "${answer}": in the end ${letters(shop, to)} letters say it was refunded`);
  return { wrong, steps, answer };
}

async function main() {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_a_stand_in_key_for_tests_only";
  process.env.RESEND_API_KEY = "re_a_stand_in_key_for_tests_only";
  const say = console.error;
  console.error = () => undefined;
  const clean = await run(0, "refused");
  part(`No failure: ${clean.steps.length} steps`);
  is("refunded once, ended and told", [clean.wrong, clean.answer], [[], "refunded"]);
  for (const how of FAILURES) {
    part(`Each step ${how}`);
    for (let at = 1; at <= clean.steps.length; at += 1) {
      const { wrong, steps } = await run(at, how);
      is(`${at}. ${steps[at - 1] ?? "not reached"}`, wrong, []);
    }
  }
  // A request after which nothing answered any more is the daily job's to finish: with the refund made, or not.
  const asked = clean.steps.indexOf("POST api.stripe.com/v1/refunds") + 1;
  const job = async (made: boolean, at: number, how: (typeof FAILURES)[number]) => {
    world.refunds.length = 0;
    world.emails.length = 0;
    const shop = await paidShop();
    who.store = await shop.store();
    const to = who.store.email;
    const pass = await issueReview(who.store.sid, CENTS);
    const { answer: told } = await withFailure(asked + (made ? 1 : 0), "outage", () => post(pass));
    redis.advance((FLOW_LOCK_SECONDS + 1) * 1000);
    const now = Math.floor(Date.now() / 1000);
    const { steps } = await withFailure(at, how, () => finishPlanRefunds(Date.now() + 60_000, now + SETTLE_SECONDS + 60));
    const mailFailed = noMail(steps, at, how);
    redis.advance((FLOW_LOCK_SECONDS + 1) * 1000);
    await finishPlanRefunds(Date.now() + 60_000, now + DAY);
    const wrong: string[] = [];
    if (told === "refunded" || NOTHING.has(told ?? "")) wrong.push(`told "${told}" before the job`);
    if (shop.refunds().length !== (made ? 1 : 0) || shop.sub().status !== (made ? "canceled" : "active") || shop.sub().cancel_at_period_end || (await shop.store()).subscriptionActive === made || (await shop.note())) wrong.push("not finished");
    const sent = [...new Map(world.emails.filter((e) => e.to === to).map((e) => [e.key, e.subject.endsWith("was refunded")])).values()];
    if (!mailFailed && (sent.length !== 1 || sent[0] !== made)) wrong.push(`${sent.length} letters: ${sent.join(", ")}`);
    return { wrong, steps };
  };
  for (const made of [true, false]) {
    const day = await job(made, 0, "refused");
    part(`The daily job, the refund ${made ? "made" : "not made"}, no failure: ${day.steps.length} steps`);
    is("decided and told", day.wrong, []);
    for (const how of FAILURES) {
      part(`The same, each step ${how}`);
      for (let at = 1; at <= day.steps.length; at += 1) {
        const { wrong, steps } = await job(made, at, how);
        is(`${at}. ${steps[at - 1] ?? "not reached"}`, wrong, []);
      }
    }
  }
  part("The removal's answer lost, and the note neither read nor put back");
  const shop = await paidShop();
  who.store = await shop.store();
  const pass = await issueReview(who.store.sid, CENTS);
  const real = redis.pipeline;
  let removed = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const [name, key] = commands[0];
    if (key !== ENDING_KEY || name === "HEXISTS") return real.call(redis, commands);
    if (removed) throw new Error("a stand-in database failure");
    removed = name === "HDEL";
    const replies = await real.call(redis, commands);
    if (removed) throw new Error("a stand-in lost database answer");
    return replies;
  }) as typeof redis.pipeline;
  const told = await post(pass);
  redis.pipeline = real;
  is("a refund that was made is not told as nothing refunded", [told, given(shop), await shop.note()], ["unsure", CENTS, null]);
  console.error = say;
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
