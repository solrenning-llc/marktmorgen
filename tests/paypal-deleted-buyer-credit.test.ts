/**
 * A PayPal sale's commission is not lost when its credit fails, also for a buyer who deleted themselves (#4731).
 *
 * The ordinary hand-over keeps a failed affiliate or partner credit owed (`credit:<order>`, lib/paypal-delivery.ts).
 * For a buyer who deleted themselves at their own request before the hand-over, whose sale is credited with nothing
 * that names them, the failure was only logged and the order left the list, so nobody was ever paid for the sale. Now
 * it is kept owed the same way, and the sweep credits it again from the paid record, still naming nobody. Synthetic
 * store, affiliate and payments only.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { NO_AFFILIATES } from "@/lib/affiliate-setting";
import { handOverPayPal, sweepPayPal } from "@/lib/paypal-delivery";
import { handOverKey, type Paid } from "@/lib/paypal-sales";
import { ownErasureCommand } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_credit_retry_only";
process.env.RESEND_API_KEY = "re_test_paypal_sales";

const OWNER = "owner@example.com";
const ACCOUNT = "acct_1CreditRetry01";
const AFF = "aaaaaaaaaaaa";
const PARTNER = "bbbbbbbbbbbb";
const PI = "pi_test_CreditRetry0001";
const NOW = Math.floor(Date.now() / 1000);

/** The emails asked of the sender. */
let sent = 0;
const payment: Record<string, unknown> = {};
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") sent += 1;
  if (url.hostname === "api.resend.com") return answer({ id: "email_1" });
  if (url.hostname === "api.stripe.com" && url.pathname === `/v1/payment_intents/${PI}`) return answer(payment);
  return answer({ error: { message: `no stand-in for ${url.hostname}${url.pathname}` } }, 404);
}) as typeof fetch;

type Batch = (string | number)[][];
const pipeline = redis.pipeline.bind(redis);
/** The affiliate's own record answered in another shape (readAffiliate's HGET), everything else as stored. */
function affiliateReadBroken(statsId: string): void {
  redis.pipeline = (async (b: Batch) => (b.length === 1 && b[0][0] === "HGET" && b[0][1] === `nl:aff:${statsId}:people` ? [7] : pipeline(b))) as typeof redis.pipeline;
}
const heal = () => { redis.pipeline = pipeline; };
const hget = async (key: string, field: string) => (await pipeline([["HGET", key, field]]))[0];

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  await setStripeAccount(OWNER, ACCOUNT);
  const added = await addProduct(OWNER, "Sourdough Guide", "", "49", null);
  if (!added.ok) throw new Error("no product");
  await ensureListId(OWNER);
  const saved = (await storeForEmail(OWNER))!;
  const store: Store = { ...saved, affiliates: { ...NO_AFFILIATES, enabled: true, percent: 20, lifetime: true } };
  const stats = store.statsId!;
  const product = added.product.id;
  await pipeline([
    ["HSET", `nl:aff:${stats}:people`, AFF, JSON.stringify({ id: AFF, email: "sara@example.com", code: "sara", status: "approved", appliedAt: 1, decidedAt: 2, note: "" })],
    ["HSET", `nl:aff:${stats}:people`, PARTNER, JSON.stringify({ id: PARTNER, email: "pat@example.com", code: "pat", status: "approved", appliedAt: 1, decidedAt: 2, note: "", share: { products: [product], percent: 10 } })],
  ]);

  part("PayPal: a sale whose buyer deleted themselves before the hand-over, its credit failing");
  const order = "5O190127TN3647105";
  const paid: Paid = { store: stats, order, capture: "3C679366HH908705", email: "gone-first@example.com", product, cents: 4900, currency: "usd", at: NOW, handle: store.handle, via: { aff: AFF, rate: 20 } };
  await pipeline([["SET", `nl:ppsell:paid:${order}`, JSON.stringify(paid)]]);
  const listId = saved.listId!;
  await pipeline([ownErasureCommand(listId, paid.email, NOW + 1)]);
  const owed = () => pipeline([["ZSCORE", handOverKey(stats), `credit:${order}`]]).then((r) => r[0] !== null);
  affiliateReadBroken(stats);
  const result = await handOverPayPal(store, paid).catch(() => "threw");
  heal();
  is("the order is handed over as for a deleted buyer, nothing of them written", result, true);
  is("the credit that failed is kept owed, not dropped with the order", await owed(), true);
  await sweepPayPal(store, Date.now() + 10_000);
  is("once the read heals, the sweep credits the affiliate's referral for the sale paid", typeof (await hget(`nl:aff:${stats}:sales`, `paypal:${order}`)), "string");
  is("with no bond naming the person", (await pipeline([["HLEN", `nl:aff:${stats}:bond`]]))[0], 0);
  is("and the credit leaves the list", await owed(), false);

  part("A second sweep credits nothing twice");
  const tally = async () => (await pipeline([["HLEN", `nl:aff:${stats}:sales`], ["HGETALL", `nl:aff:${stats}:sales`], ["HLEN", `nl:aff:${stats}:shares`], ["HGETALL", `nl:aff:${stats}:shares`]]));
  const once = await tally();
  is("the partner's share for the sale is there after the first sweep", typeof (await hget(`nl:aff:${stats}:shares`, `paypal:${order}:${PARTNER}`)), "string");
  await sweepPayPal(store, Date.now() + 20_000);
  is("after a second sweep the sales and the shares are the same, count and content", await tally(), once);

  part("The credit fails, and so does the note that it is owed");
  const lost = "5O190127TN3647107";
  const third: Paid = { ...paid, order: lost, capture: "3C679366HH908707", email: "gone-third@example.com" };
  await pipeline([["SET", `nl:ppsell:paid:${lost}`, JSON.stringify(third)], ["ZADD", handOverKey(stats), "0", lost], ownErasureCommand(listId, third.email, NOW + 1)]);
  affiliateReadBroken(stats);
  const answering = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((command) => command[0] === "ZADD" && command[3] === `credit:${lost}`)) throw new Error("synthetic");
    return answering.call(redis, commands);
  }) as typeof redis.pipeline;
  await handOverPayPal(store, third).catch(() => "threw");
  redis.pipeline = answering;
  heal();
  is("the order stays in the list, its sale credited to nobody yet", [(await pipeline([["ZSCORE", handOverKey(stats), lost]]))[0] !== null, await hget(`nl:aff:${stats}:sales`, `paypal:${lost}`)], [true, null]);
  await sweepPayPal(store, Date.now() + 10_000);
  is("the next sweep credits it, and the order leaves", [typeof (await hget(`nl:aff:${stats}:sales`, `paypal:${lost}`)), (await pipeline([["ZSCORE", handOverKey(stats), lost]]))[0]], ["string", null]);

  part("The credit works at once: the sale is credited, and nothing ties the buyer to the affiliate");
  const next = "5O190127TN3647106";
  const second: Paid = { ...paid, order: next, capture: "3C679366HH908706", email: "gone-second@example.com" };
  await pipeline([["SET", `nl:ppsell:paid:${next}`, JSON.stringify(second)], ownErasureCommand(listId, second.email, NOW + 1)]);
  await handOverPayPal(store, second);
  is("the affiliate's referral is there", typeof (await hget(`nl:aff:${stats}:sales`, `paypal:${next}`)), "string");
  is("with no bond naming the person", (await pipeline([["HLEN", `nl:aff:${stats}:bond`]]))[0], 0);
  is("and nothing is owed", (await pipeline([["ZSCORE", handOverKey(stats), `credit:${next}`]]))[0], null);

  for (const [last, erasedMeanwhile] of [["08", false], ["09", true]] as const) {
    part(`The same for a buyer who ${erasedMeanwhile ? "deletes themselves during the hand-over" : "deleted nothing"}`);
    const id = `5O190127TN36471${last}`;
    const before = sent;
    const sale: Paid = { ...paid, order: id, capture: `3C679366HH9087${last}`, email: `buyer${last}@example.com` };
    await pipeline([["SET", `nl:ppsell:paid:${id}`, JSON.stringify(sale)], ["ZADD", handOverKey(stats), "0", id]]);
    affiliateReadBroken(stats);
    const plain = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((command) => command[0] === "ZADD" && command[3] === `credit:${id}`)) {
        if (erasedMeanwhile) await pipeline([ownErasureCommand(listId, sale.email, NOW + 1)]);
        throw new Error("synthetic");
      }
      return plain.call(redis, commands);
    }) as typeof redis.pipeline;
    await handOverPayPal(store, sale).catch(() => "threw");
    heal();
    const listed = async () => (await pipeline([["ZSCORE", handOverKey(stats), id]]))[0] !== null;
    is("the order stays in the list, its sale credited to nobody yet", [await listed(), await hget(`nl:aff:${stats}:sales`, `paypal:${id}`)], [true, null]);
    const mails = sent;
    await pipeline([["ZADD", handOverKey(stats), "0", id]]);
    await sweepPayPal(store, Date.now() + 10_000);
    is("the next try credits it, and the order leaves", [typeof (await hget(`nl:aff:${stats}:sales`, `paypal:${id}`)), await listed()], ["string", false]);
    is("with no second receipt", [mails - before, sent - mails], [1, 0]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
