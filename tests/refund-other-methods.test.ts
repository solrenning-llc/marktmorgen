/**
 * Stripe names a refund re_ for a card and pyr_ for some other payment methods (board #5285, row #4458). Four readers
 * took only re_, so a refund that was made read as unknown: a creator's plan refund answered "failed" with the money
 * given back and the plan still on, a late payment's refund was never seen settled, and a member's refund at a store's
 * closing, made once, read as unknown on each later run, so the member was not settled. Both names are refunds; any
 * other id still proves nothing.
 *
 * Real code, in-memory Redis and the synthetic Stripe of tests/plan-refund-stripe-world.ts. Nothing real is reached.
 */
import { NOW, paidShop } from "./plan-refund-stripe-world";
import { partsOutcome, refundAndEndPlan } from "@/lib/plan-refund-flow";
import { refundPlanPayment } from "@/lib/plan-refund-write";
import { refundsSettled } from "@/lib/plan-late-refunds";
import { failedRefunds, priorRefund, refundState } from "@/lib/closing-refunds";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_other_methods_only";
/** Every refund id the synthetic Stripe answers starts with this instead of re_. */
let prefix = "re_";
const inner = globalThis.fetch;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const answer = await inner(input, init);
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.pathname !== "/v1/refunds" || !answer.ok) return answer;
  return new Response((await answer.text()).replaceAll('"id":"re_', `"id":"${prefix}`), { status: answer.status });
}) as typeof fetch;

const INTENT = "pi_othermethod01";
const INVOICE = "in_othermethod01";
const row = (id: string, status = "succeeded") => ({ id, object: "refund", payment_intent: INTENT, amount: 1000, currency: "usd", status, metadata: { closing_refund: INVOICE } });
const list = (...data: unknown[]) => ({ object: "list", data, has_more: false });

async function main(): Promise<void> {
  console.error = () => {};
  const names: [string, boolean][] = [["re_", true], ["pyr_", true], ["xre_", false], ["py_", false]];

  for (const [name, refund] of names) {
    part(`a refund named ${name}`);
    prefix = name;
    redis.clear();
    let shop = await paidShop();
    const made = await refundPlanPayment(await shop.store(), NOW, 6_900);
    is("the plan's refund: its receipt", made.ok ? "made" : made.reason, refund ? "made" : "failed");

    redis.clear();
    shop = await paidShop();
    const ended = await refundAndEndPlan(await shop.store(), NOW, 6_900);
    is("the plan ends with it", [ended.ok && ended.ended, (await shop.store()).subscriptionActive, shop.refunds().length], refund ? [true, false, 1] : [false, true, 1]);
    const given = shop.refunds()[0];
    is("and a later run finds it in the charge's list", (await partsOutcome((await shop.store()).sid, [{ c: String(given.charge), a: 6_900 }])).kind, refund ? "found" : "unknown");

    const id = `${name}OtherMethod01`;
    is("a late payment's: settled", refundsSettled(list(row(id)), INTENT, 1000, "usd"), refund ? "done" : "unknown");
    is("a closing store's member's: its receipt", refundState(row(id), INTENT, 1000, "usd"), refund ? "done" : "unknown");
    is("and found again the next day", priorRefund(list(row(id)), INTENT, INVOICE, "usd"), refund ? { state: "done", amount: 1000 } : "unknown");
    is("one that failed is counted as failed", failedRefunds(list(row(id, "failed")), INTENT, INVOICE, "usd"), refund ? 1 : 0);
  }
  done();
}
main().catch((error) => {
  console.log(error);
  process.exit(1);
});
