/**
 * The PayPal pending sweep, order by order.
 *
 * 1. Orders that stay pending (PayPal still holds the capture as PENDING) go behind the others after each pass, so a
 *    full window of PAYPAL_WATCH_BATCH of them never keeps a newer completed order from being written down and handed
 *    over.
 * 2. A hand-over that throws stops nothing else: the next pending order is still written down and handed over in the
 *    same pass, and the paid order whose hand-over threw stays owed in the hand-over list. It is not counted as
 *    cleared until it is handed over, nor is one whose receipt is still owed.
 * Synthetic data only, written as the writers write them.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { PAYPAL_WATCH_BATCH, watchPayPal, type Paid } from "@/lib/paypal-sales";
import { plainAmount } from "@/lib/money";
import type { Store } from "@/lib/store";
import { store as redis } from "./redis-stub";

const SELLER = "7KNGBPH2U58GQ";
process.env.PAYPAL_PARTNER_CLIENT_ID = "AZpartnerClientId0123456789";
process.env.PAYPAL_PARTNER_SECRET = "EPpartnerSecret0123456789";
process.env.PAYPAL_PARTNER_MERCHANT_ID = "PARTNERMERCH01";
process.env.PAYPAL_BN_CODE = "Synthetic_SP";
delete process.env.PAYPAL_ENV;
delete process.env.PAYPAL_API_BASE;

const sid = "synthetic-paypal-sweep-isolation";
// email and sid: main's watchPayPal fences its watch writes against the store's erasure (storeRef, erasingField).
const shop = { statsId: sid, sid, email: "owner@example.com", handle: "sweepshop", paypalSeller: { merchant: SELLER } } as unknown as Store;
const EMAIL = "buyer@example.com";
let n = 0;
const nextOrder = () => `5O1901SWEEP${String(++n).padStart(4, "0")}`;
const now = () => Math.floor(Date.now() / 1000);
const opened = () => ({ s: sid, h: "sweepshop", p: "p1", c: 1500, cur: "usd", m: SELLER, at: now() });

// A stand-in for PayPal: orders in `held` are captured but still PENDING; every other one is COMPLETED in full.
const held = new Set<string>();
const order = (id: string, status: string) => ({
  id,
  status: "COMPLETED",
  payer: { email_address: EMAIL },
  purchase_units: [{ payee: { merchant_id: SELLER }, payments: { captures: [{ id: `CAP${id.slice(-6)}`, status, amount: { value: plainAmount(1500, "usd"), currency_code: "USD" } }] } }],
});
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "synthetic-token", expires_in: 3600 });
  const asked = url.pathname.match(/^\/v2\/checkout\/orders\/([A-Z0-9]+)$/);
  if (asked) {
    return json(order(asked[1], held.has(asked[1]) ? "PENDING" : "COMPLETED"));
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

const pendingKey = `nl:ppsell:pending:${sid}`;
let at = now() - 10_000;
async function putPendingOrder(id: string) {
  await redis.pipeline([["SET", `nl:ppsell:o:${id}`, JSON.stringify(opened()), "EX", 86_400], ["ZADD", pendingKey, String(at++), id]]);
}
const isPending = async (id: string) => (await redis.pipeline([["ZSCORE", pendingKey, id]]))[0] !== null;
const sweep = (handOver: (paid: Paid) => Promise<boolean | void>) => watchPayPal(shop, Date.now() + 60_000, { handOver, dropStart: async () => undefined });

test(`a full window of ${PAYPAL_WATCH_BATCH} orders PayPal still holds never keeps a newer completed one from being handed over`, async () => {
  redis.clear();
  held.clear();
  const stuck = Array.from({ length: PAYPAL_WATCH_BATCH }, nextOrder);
  for (const id of stuck) {
    held.add(id);
    await putPendingOrder(id);
  }
  const later = nextOrder();
  await putPendingOrder(later);
  const handed: string[] = [];
  for (let pass = 0; pass < 2; pass += 1) await sweep(async (paid) => void handed.push(paid.order));
  assert.deepEqual(handed, [later], "the newer completed order is handed over by the second pass");
  assert.equal(await isPending(later), false);
  for (const id of stuck) assert.equal(await isPending(id), true, "the held ones are still asked about");
});

test("control: with fewer than a window of held orders, the completed one is handed over on the first pass", async () => {
  redis.clear();
  held.clear();
  for (let i = 0; i < PAYPAL_WATCH_BATCH - 1; i += 1) {
    const id = nextOrder();
    held.add(id);
    await putPendingOrder(id);
  }
  const later = nextOrder();
  await putPendingOrder(later);
  const handed: string[] = [];
  await sweep(async (paid) => void handed.push(paid.order));
  assert.deepEqual(handed, [later]);
});

test("a hand-over that throws stops nothing else in the pass, and stays owed in the hand-over list", async () => {
  redis.clear();
  held.clear();
  const first = nextOrder();
  const second = nextOrder();
  await putPendingOrder(first);
  await putPendingOrder(second);
  const handed: string[] = [];
  // Every command the pass sends, to see that the store's refund watch still runs after the failed hand-over.
  const sent: (string | number)[][] = [];
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    sent.push(...commands);
    return pipeline(commands);
  }) as typeof redis.pipeline;
  try {
    const counts = await sweep(async (paid) => {
      if (paid.order === first) throw new Error("synthetic hand-over failure");
      handed.push(paid.order);
    }).catch(() => null);
    assert.equal(counts?.cleared, 1, "only the one handed over is counted");
  } finally {
    redis.pipeline = pipeline;
  }
  assert.deepEqual(handed, [second], "the next order is still written down and handed over");
  assert.ok(
    sent.some((c) => c[0] === "ZRANGEBYSCORE" && c[1] === `nl:ppsell:watch:${sid}`),
    "the store's refund watch in the same pass still reads its list after the failed hand-over",
  );
  const [owed] = await redis.pipeline([["ZSCORE", `nl:ppsell:handover:${sid}`, first]]);
  assert.notEqual(owed, null, "the one whose hand-over threw stays owed, for handOverAgain");
  assert.equal(await isPending(first), false, "and it is off pending: written down with every list");
});

test("an order that is still owed something is not counted yet", async () => {
  redis.clear();
  held.clear();
  await putPendingOrder(nextOrder());
  assert.equal((await sweep(async () => false)).cleared, 0);
  await putPendingOrder(nextOrder());
  assert.equal((await sweep(async () => true)).cleared, 1);
});
