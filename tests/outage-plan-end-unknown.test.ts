/**
 * Outage drill (Claude 7, 13 November 2026; synthetic only).
 * A payment plan's end (lib/plans.ts, finishPlan/settlePlans) when Stripe's answer to
 * the subscription read is a 200 whose body is not the subscription (an empty object, as a proxy or a partial answer
 * can give). Unknown must never be "nothing to do": the plan must stay pending so a later run gives it its end.
 */
import { rememberPlan, settlePlans } from "@/lib/plans";
import { soldEndOf } from "@/lib/fixed-end-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_outage_probe_plans";

// The drill's own clock (#5822): the plan's waits are read from it, so a slow runner cannot move a try past the run
// that should make it; it is moved only where the drill says so.
const realNow = Date.now;
let clock = realNow();
Date.now = () => clock;

const ACCOUNT = "acct_1ProbePlan0001";
const SESSION = "cs_test_probeplan000001";
let subscriptionBody: Record<string, unknown> = {};
const posts: string[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (path === `/checkout/sessions/${SESSION}`) {
    return answer({ id: SESSION, object: "checkout.session", status: "complete", subscription: "sub_ProbePlan0001", metadata: { kind: "plan", plan_payments: "3", plan_interval: "month" } });
  }
  if (path === "/subscriptions/sub_ProbePlan0001" && method === "GET") return answer(subscriptionBody);
  if (path === "/subscriptions/sub_ProbePlan0001" && method === "POST") {
    posts.push(String(init?.body));
    // Stripe answers with the end it was sent (#5821): a fixed cancel_at would not be the plan's end, so the plan
    // would stay unread while a check that only counts the POST still passed.
    const cancelAt = Number(new URLSearchParams(String(init?.body)).get("cancel_at"));
    return answer({ id: "sub_ProbePlan0001", object: "subscription", cancel_at: cancelAt });
  }
  return answer({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  part("A completed 3-payment plan; Stripe's subscription read answers 200 {} (not the subscription)");
  await rememberPlan(ACCOUNT, SESSION);
  // A slow runner: 10 seconds pass before the run, so the plan's next try is due a few seconds after it (#5822).
  clock += 10_000;
  subscriptionBody = {};
  const first = await settlePlans();
  console.log("  first run:", JSON.stringify(first));
  // Kept for a later run: moved to the line of plans tried again (since #3367), due half the time it has waited, so
  // 5 seconds after this run (#5831 A2 of GPT-6.1 Terra and A3 of Gemini 4 Neon).
  const [left, line] = await redis.pipeline([["SMEMBERS", "nl:plans:pending"], ["ZRANGE", "nl:plans:retry", 0, -1]]);
  is("the plan is kept pending (its end is unknown, not 'nothing to do')", (left as string[]).length + (line as string[]).length, 1);

  part("Stripe answers properly on the next run");
  // The cycle began a day ago, so the plan's own end (3 monthly payments) is always to come and its end is set with a
  // POST. A fixed anchor (1_790_000_000) put that end at 2026-12-21 14:13:20 UTC, after which the plan's end had passed
  // and the test failed on every run (#5819).
  const anchor = Math.floor(Date.now() / 1000) - 86_400;
  subscriptionBody = {
    id: "sub_ProbePlan0001", object: "subscription", status: "active", billing_cycle_anchor: anchor, trial_end: null,
  };
  // The plan's next try is read from the line of plans tried again, to check when it was put (#5822;
  // #5831 A5 and A6).
  const [due] = await redis.pipeline([["ZRANGE", "nl:plans:retry", 0, -1, "WITHSCORES"]]);
  const dueAt = Number((due as string[])[1] ?? 0);
  // Exactly 5 seconds after this run (#5831 A1 of GPT-6.1 Terra): the clock moves on those 5 seconds only, never to
  // the try's own time, so a try put off for longer is not reached and the checks below fail too (#5831 A4).
  const wait = dueAt - Math.floor(clock / 1000);
  is("the plan's next try is 5 seconds after this run (half the 10 seconds it waited)", wait, 5);
  clock += 5_000;
  const second = await settlePlans();
  is("the plan gets its end (cancel_at set once)", posts.length, 1);
  is("and the run reads it as done (Stripe answered with that end)", second.done, 1);
  const [after, afterLine] = await redis.pipeline([["SMEMBERS", "nl:plans:pending"], ["ZRANGE", "nl:plans:retry", 0, -1]]);
  is("the plan leaves the pending set and the line of plans tried again", [(after as string[]).length, (afterLine as string[]).length], [0, 0]);

  part("The studio's own reading of a fixed end: a trial's end that is there and does not read is not \"no trial\"");
  const fixed = (trial: unknown) => soldEndOf({ metadata: { ends_after: "3", ends_interval: "month" }, billing_cycle_anchor: anchor, trial_end: trial } as Parameters<typeof soldEndOf>[0]);
  for (const odd of ["1790000000", Number.NaN, -1, {}, false]) is(`${JSON.stringify(odd)} (${typeof odd}): the end is not known`, fixed(odd), 0);
  is("null, or none said: counted from the anchor", [fixed(null) > anchor, fixed(undefined) === fixed(null)], [true, true]);
  is("a date: counted from the later one", fixed(anchor + 7 * 86_400) > fixed(null), true);
  const unanchored = (cycle: unknown) => soldEndOf({ metadata: { ends_after: "3", ends_interval: "month" }, billing_cycle_anchor: cycle, trial_end: anchor } as Parameters<typeof soldEndOf>[0]);
  is("no billing date that reads: not known, whatever the trial's end says", [unanchored(undefined), unanchored("1790000000"), unanchored(null)], [0, 0, 0]);
  Date.now = realNow;
  done();
}

void main();
