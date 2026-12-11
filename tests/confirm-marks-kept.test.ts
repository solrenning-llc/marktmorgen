/**
 * Every key an order's confirmation leaves under "nl:confirm:" (lib/purchase-email.ts) has its own part in the store's
 * data registry (tests/store-data-registry.ts, FAMILIES): a part of at least the bytes of the key's name and its
 * value, kept at least as long as the real code keeps the key, and not an alternative of another part (in no group),
 * so the data room's reserve, its peak and the database-storage line add a part for each key. #5034 added a second
 * key to an order that bought a course again, the course note's mark ("...:noted", 40 days), and the family kept one
 * part only (issue #5668). The keys are read from what the real confirmation writes, not typed here.
 *
 * What Redis keeps beside a key (lib/order-data.ts, ORDER_KEY_BYTES) is not measured here, nor a checkout id longer
 * than the ones Stripe gives today: whether the registry's per-key ceilings cover those is issue #5674.
 *
 * Synthetic store, the in-memory Redis and a mocked email provider; nothing real is reached.
 */
import { addProduct, claimHandle, ensureStatsId, setProductCourse, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { confirmPurchase, confirmationKey } from "@/lib/purchase-email";
import { emailKey } from "@/lib/learn";
import { FAMILIES } from "./store-data-registry";
import * as registry from "./plan-cost-registry";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

let emails = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") {
    emails += 1;
    return new Response(JSON.stringify({ id: `email_${emails}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

const OWNER = "owner@example.com";
const BUYER = "buyer-kept@example.com";
const courseId = "6".repeat(32);
const DAY = 86_400;

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_confirm_marks_stand_in";
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestHarbor0001", true);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "Drip course", "", "49", null);
  if (!made.ok) throw new Error("no product");
  const set = await setProductCourse(OWNER, made.product.id, { id: courseId, lessons: 2 });
  if (!set.ok) throw new Error("no course");
  const store = (await storeForEmail(OWNER))!;
  const now = Math.floor(Date.now() / 1000);
  // The row the course page wrote for an earlier purchase, refunded in full four months before: this one is bought again.
  await redis.pipeline([["HSET", `nl:course:${courseId}:students`, emailKey(BUYER), JSON.stringify({ e: BUYER, s: now - 120 * DAY, l: now - 120 * DAY })]]);
  // A checkout id as long as the ones Stripe gives (cs_live_ and 58 characters).
  const id = `cs_live_${"a".repeat(58)}`;
  const checkout = {
    id, object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", currency: "usd",
    amount_total: 4900, created: now, customer_details: { email: BUYER }, metadata: { store: "harbor", product: made.product.id },
  };

  part("What an order that bought a course again leaves under nl:confirm:");
  is("its confirmation is sent", await confirmPurchase(store, id, checkout as never), "sent");
  const left = redis.keys().filter((key) => key.startsWith(confirmationKey(id)));
  is("it leaves the sent mark and the course note's mark", left.length, 2);
  // Each key's own bytes, its name and its value, and its whole expiry (what Redis keeps beside a key: issue #5674).
  const kept = left.map((key) => ({
    key,
    bytes: Buffer.byteLength(key) + Buffer.byteLength(String(redis.run(["GET", key]))),
    days: Math.ceil((redis.run(["PTTL", key]) as number) / 1000 / DAY),
  }));
  is("every one of them expires", kept.every((k) => k.days > 0), true);

  part("The registry's family for them");
  const family = FAMILIES["nl:confirm:@lib/purchase-email.ts"];
  const parts = (family?.parts ?? []).flatMap((p) => ("per" in p && p.per === "order" ? [p] : []));
  is("one part an order for each key", parts.length, kept.length);
  // Parts of one group are alternatives, counted as the dearest of them, not added (store-data-registry.ts, sum).
  is("no part is in a group, so the reserve and its peak add them all", parts.every((p) => !("group" in p) || !p.group), true);
  // Each key matched to a part of its own: the widest key to the widest part, and so on, so no part counts two keys.
  const keys = [...kept].sort((a, b) => b.bytes - a.bytes || b.days - a.days);
  const room = [...parts].sort((a, b) => b.bytes - a.bytes || b.days - a.days);
  keys.forEach((k, i) => {
    const p = room[i];
    is(`${k.key.slice(confirmationKey(id).length) || "the sent mark"}: its part holds the ${k.bytes} bytes of its name and value`, p ? p.bytes >= k.bytes : false, true);
    is(`${k.key.slice(confirmationKey(id).length) || "the sent mark"}: kept as long as its ${k.days} days`, p ? p.days >= k.days : false, true);
  });

  part("Priced once");
  // The registry prices the mark's bytes in the data room (the database-storage line, by partAverage), so the
  // order-bought-again line keeps only its commands and the rows it reads, never the mark a second time.
  const { COMMAND, DB_BYTE } = registry;
  const commands = Number((registry as Record<string, unknown>).ORDER_BOUGHT_AGAIN_COMMANDS);
  const bytes = Number((registry as Record<string, unknown>).ORDER_BOUGHT_AGAIN_BYTES);
  const perOrder = Number((registry as Record<string, unknown>).ORDER_BOUGHT_AGAIN);
  is("order-bought-again is its commands and the rows it reads", Math.abs(perOrder - (commands * COMMAND + bytes * DB_BYTE)) < 1e-15, true);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
