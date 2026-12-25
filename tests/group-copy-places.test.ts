/**
 * A purchase for several paid on a copy of its checkout (Stripe's recovery link; `recovered_from`) gives back no place
 * of the store's month: the closed checkout gave every one of them back when the sweep read it, and the copy carries
 * its hour without having held anything. Given back again, they would be other checkouts' places, and the store would
 * admit orders over its plan's figure. Synthetic: the in-memory Redis, stand-ins for Stripe and the email.
 */
import { ADMITTED_FIELD, admitOrders, holdCheckout, releaseExpiredHolds, settlePaidCheckout } from "@/lib/order-admission";
import { addProduct, claimHandle, ensureStatsId, saleHandles, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { settleGroup, startGroup, takePlace } from "@/lib/group-buy";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidIntentReply } from "./paid-intent-standin";

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const paid = paidIntentReply(input, init?.method ?? "GET");
  if (paid) return paid;
  if (new URL(String(input)).hostname === "api.resend.com") return Response.json({ id: "email_1" });
  return Response.json({ error: { message: "no stand-in" } }, { status: 404 });
}) as typeof fetch;

/** How many places of the store's month its open checkouts hold now. */
const held = () => {
  const key = redis.keys().find((k) => /^nl:orders:open:[^:]+$/.test(k));
  return key ? (redis.run(["HVALS", key]) as string[]).reduce((sum, v) => sum + Number(v), 0) : 0;
};

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_group_copy_places_only";
  process.env.RESEND_API_KEY = "re_test_groups_only";
  const OWNER = "groupcopy@example.com";
  await claimHandle(OWNER, "groupcopy", "Group Copy", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestGroupCopy", true);
  await setSubscription(OWNER, { customerId: "cus_GroupCopy0001", subscriptionId: "sub_GroupCopy0001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "Glaze Guide", "", "49", null);
  if (!made.ok) throw new Error("no product");
  await setProductLink(OWNER, made.product.id, "https://example.com/guide");
  const store = async () => (await storeForEmail(OWNER))!;
  const product = (await readListing(await store(), made.product.id))!;
  const PEOPLE = 3;

  /** A checkout for several, admitted and recorded as the route does. */
  const opened = async (id: string) => {
    const admitted = await admitOrders(await store(), PEOPLE);
    if (!admitted.ok || admitted.hour === null) throw new Error("not admitted");
    await holdCheckout(await store(), id, admitted);
    const started = await startGroup(await store(), product, String(PEOPLE));
    if (!started.ok) throw new Error("no group");
    const metadata = { store: "groupcopy", product: product.id, group: started.group.id, people: String(PEOPLE), [ADMITTED_FIELD]: String(admitted.hour) };
    return { id, group: started.group.id, metadata };
  };
  const pay = async (checkout: Awaited<ReturnType<typeof opened>>, id: string, more: Record<string, unknown> = {}) =>
    settleGroup({
      store: await store(), product, base: "https://marktmorgen.com/@groupcopy", from: '"Group Copy" <hello@marktmorgen.com>',
      session: { id, created: Math.floor(Date.now() / 1000), amount_total: 4900 * PEOPLE, currency: "usd", payment_intent: `pi_GroupCopy${id.slice(-6)}`, metadata: checkout.metadata, customer_details: { email: "payer@example.com" }, ...more },
    });
  const take = async (group: string, email: string) => {
    const token = Buffer.from((group.slice(-6) + email).padEnd(32, "x").slice(0, 32)).toString("hex");
    redis.run(["SET", `nl:grp:take:${token}`, JSON.stringify({ g: group, e: email }), "EX", 3600]);
    return (await takePlace({ store: await store(), token, recordStart: async () => {} })).outcome;
  };

  part("Control: paid on its own checkout, each place taken gives back the one held for it");
  const own = await opened("cs_test_groupown000000000001");
  is("three held", held(), PEOPLE);
  is("paid", await pay(own, own.id), "settled");
  is("one taken: two still held", [await take(own.group, "ana@example.com"), held()], ["taken", PEOPLE - 1]);

  part("Closed unpaid, and paid later on the copy its recovery link opens");
  const closed = await opened("cs_test_groupold000000000001");
  is("three more held", held(), PEOPLE - 1 + PEOPLE);
  const back = await releaseExpiredHolds(await store(), [{ id: closed.id, status: "expired", payment_status: "unpaid", metadata: closed.metadata }], new Set(saleHandles(await store())));
  is("the closed checkout gives back all it held, once", [back, held()], [1, PEOPLE - 1]);
  is("the copy is paid", await pay(closed, "cs_test_groupnew000000000001", { recovered_from: closed.id }), "settled");
  is("two of its places taken: the other checkouts' places stay held", [await take(closed.group, "ben@example.com"), await take(closed.group, "cleo@example.com"), held()], ["taken", "taken", PEOPLE - 1]);

  part("Paid on the copy before the sweep gave the first checkout's places back: every one of them comes back, once");
  const late = await opened("cs_test_grouplate00000000001");
  is("three more held", held(), PEOPLE - 1 + PEOPLE);
  await settlePaidCheckout(await store(), { metadata: late.metadata, recovered_from: late.id });
  is("all three come back", held(), PEOPLE - 1);
  await settlePaidCheckout(await store(), { metadata: late.metadata, recovered_from: late.id });
  const after = await releaseExpiredHolds(await store(), [{ id: late.id, status: "expired", payment_status: "unpaid", metadata: late.metadata }], new Set(saleHandles(await store())));
  is("and neither a second confirmation nor the late sweep gives another checkout's back", [after, held()], [0, PEOPLE - 1]);
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
