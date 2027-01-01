/**
 * A store closes only once each refund that Stripe was still processing was looked at on the closing day (#4451, read
 * before review): one of them may have failed since, and then it is asked for again or its member is told. A run looks at
 * 200 members. The ones not refunded yet come first, so that a page of refunds on their way never keeps them waiting.
 *
 * The real closing (lib/plan-closing.ts closeOne) and the real refunds, with a stand-in for Stripe. Synthetic data only.
 */
import { paidKey, workKey, FINAL_INDEX } from "@/lib/closing-holds";
import { creditKey } from "@/lib/closing-credit";
import { REFUNDS_PER_REQUEST } from "@/lib/closing-buyers-rules";
import { markShut } from "@/lib/closing-plan-guard";
import { closeOne, type Hands } from "@/lib/plan-closing";
import { claimHandle, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { type Sent, standIns } from "./closing-journey";

const DAY = 86_400_000;
const OWNER = "pending-looked@example.com";
const HANDLE = "pendinglooked";
const sent: Sent[] = [];
/** What Stripe says of each member's refund, by their number: none when it was not made. */
const refunds = new Map<string, string>();
/** Each refund asked for, by its member, and each member whose refunds were read. */
let asked: string[] = [];
let read: string[] = [];
/** The member whose payment does not read, while it is set. */
let broken = "";
const row = (i: string, status: string) => ({ id: `re_looked${i}`, object: "refund", amount: 500, currency: "usd", payment_intent: `pi_looked${i}`, status, metadata: { closing_refund: `in_looked${i}` } });
const journey = standIns({ sessions: [], memberships: [], posted: [] }, sent, null);
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (url.hostname !== "api.stripe.com") return journey(input, init);
  if (path === "/balance") return Response.json({ object: "balance", available: [{ amount: 1_000_000, currency: "usd" }] });
  if (path.startsWith("/payment_intents/pi_looked")) {
    const i = path.slice("/payment_intents/pi_looked".length);
    if (i === broken) return Response.json({ error: { type: "api_error", message: "synthetic" } }, { status: 500 });
    const back = refunds.has(i) && refunds.get(i) !== "failed" ? 500 : 0;
    return Response.json({ id: `pi_looked${i}`, object: "payment_intent", latest_charge: { id: `ch_looked${i}`, object: "charge", payment_intent: `pi_looked${i}`, amount: 1_000, currency: "usd", amount_refunded: back, disputed: false, balance_transaction: { id: `txn_looked${i}`, object: "balance_transaction", source: `ch_looked${i}`, currency: "usd", amount: 1_000, exchange_rate: null } } });
  }
  if (path === "/refunds" && init?.method === "POST") {
    const i = String(new URLSearchParams(String(init.body)).get("payment_intent")).slice("pi_looked".length);
    asked.push(i);
    refunds.set(i, "succeeded");
    return Response.json(row(i, "succeeded"));
  }
  if (path === "/refunds") {
    const i = String(url.searchParams.get("payment_intent")).slice("pi_looked".length);
    read.push(i);
    return Response.json({ object: "list", has_more: false, data: refunds.has(i) ? [row(i, refunds.get(i)!)] : [] });
  }
  return journey(input, init);
}) as typeof fetch;
const hands: Hands = { measure: async () => 0, list: async () => [], remove: async () => {} };
const name = (i: number) => String(i).padStart(4, "0");

/** A store on its closing day: `pending` members whose refund is at Stripe, of longer periods, then `fresh` not refunded. */
async function closing(pending: number, fresh: number): Promise<{ run: () => Promise<string>; rows: () => Promise<Record<string, { r?: string; w?: number }>> }> {
  redis.clear();
  refunds.clear();
  broken = "";
  await claimHandle(OWNER, HANDLE, "Pending Looked", "");
  await setStripeAccount(OWNER, "acct_1PendingLooked", true);
  const ended = Date.UTC(2026, 10, 2, 12, 0, 0);
  const realNow = Date.now;
  Date.now = () => ended;
  try {
    await setSubscription(OWNER, { active: false });
  } finally {
    Date.now = realNow;
  }
  const store = (await storeForEmail(OWNER))!;
  const key = storeRef(store);
  const day = ended + 30 * DAY;
  await markShut(store, day, ended);
  const folder = await storeFolder(key);
  const at = Math.floor(day / 1000);
  const member = (i: number) => {
    const waits = i < pending;
    if (waits) refunds.set(name(i), "pending");
    const half = (waits ? 20 : 15) * 86_400;
    return ["HSET", paidKey(folder), `sub_looked${name(i)}`, JSON.stringify({ inv: `in_looked${name(i)}`, pi: `pi_looked${name(i)}`, one: 1, amt: 1_000, tot: 1_000, cur: "usd", ps: at - half, pe: at + half, e: `m${name(i)}@example.com`, ...(waits ? { r: "pending", back: 500 } : {}) })];
  };
  await redis.pipeline([
    ["ZADD", FINAL_INDEX, ended, key],
    ...Array.from({ length: pending + fresh }, (_, i) => member(i)),
    ["HSET", workKey(folder), "calls", 20, "rcalls", 3 * (pending + fresh) + 200],
    ["SET", creditKey(folder), 10_000],
  ]);
  return {
    run: async () => {
      asked = [];
      read = [];
      return (await closeOne(key, day + 3 * DAY, hands, Number.POSITIVE_INFINITY)).state;
    },
    rows: async () => {
      const [flat] = (await redis.pipeline([["HGETALL", paidKey(folder)]])) as [string[] | null];
      return Object.fromEntries(Array.from({ length: (flat?.length ?? 0) / 2 }, (_, i) => [flat![2 * i].slice("sub_looked".length), JSON.parse(flat![2 * i + 1])]));
    },
  };
}

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_closing_pending_looked_only";
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  process.env.COMPANY_POSTAL_ADDRESS = "100 Example Street, Example City, NY 10001, United States";
  const quiet = console.error;
  console.error = () => {};

  part("100 refunds on their way, one of which failed at Stripe since, and 150 members not refunded yet");
  let shop = await closing(100, 150);
  refunds.set(name(99), "failed");
  is("the first run does not close the store", await shop.run(), "held");
  is("it refunded every member not refunded yet", asked.length, 150);
  is("the next one asks again for the one that failed, and closes it", [await shop.run(), asked], ["removed", [name(99)]]);

  part("More than a page on their way");
  shop = await closing(REFUNDS_PER_REQUEST + 50, 1);
  refunds.set(name(REFUNDS_PER_REQUEST + 49), "failed");
  is("the member not refunded yet is reached first", [await shop.run(), asked], ["held", [name(REFUNDS_PER_REQUEST + 50)]]);
  is("the next run begins with those not looked at, the failed one among them, and closes it", [await shop.run(), asked], ["removed", [name(REFUNDS_PER_REQUEST + 49)]]);
  is("with nobody else to try, the rest of its page is looked at again", read.length, REFUNDS_PER_REQUEST);

  part("One member's payment does not read: the refunds on their way are looked at once, and no call is spent on them again");
  shop = await closing(5, 1);
  broken = name(5);
  is("held for it", [await shop.run(), read.length], ["held", 5]);
  const before = await shop.rows();
  is("held again, with none of them read", [await shop.run(), read.length, await shop.rows()], ["held", 0, before]);
  broken = "";
  refunds.set(name(2), "failed");
  is("once it reads, they are looked at again before the store closes", [await shop.run(), asked], ["removed", [name(5), name(2)]]);

  part("Control: one refund, still on its way");
  shop = await closing(1, 0);
  is("looked at once, and the store closes", [await shop.run(), read], ["removed", [name(0)]]);

  console.error = quiet;
  done();
}

void main().catch((error) => { console.log(error); process.exit(1); });
