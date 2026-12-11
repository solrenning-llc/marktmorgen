/**
 * A confirmation holds its claim only when Redis answered its SET NX with exactly "OK" (issue #5677; CX-123 rule 24:
 * a reply that does not read exactly is unknown, never taken as done). Four confirmations of lib/purchase-email.ts
 * claim their key that way: a paid checkout's (confirmPurchase), a paid payment request's, a pre-order's and an offer
 * taken after paying (confirmOffer). Each took any reply but null as its claim won: with a reply of another shape, the
 * pass sent the email without knowing it held the claim, and then wrote "sent" over, or deleted, a key another pass
 * held.
 *
 * Here another pass takes the key first and this pass's reply comes back in another shape: the pass ends as "failed",
 * sends nothing and leaves the key as the other pass has it. Controls: the reply "OK" confirms as before, and null is
 * "already". Synthetic store, the in-memory Redis and stand-ins for Stripe and for the email provider.
 */
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { confirmOffer, confirmPurchase, confirmationKey } from "@/lib/purchase-email";
import { readDraft } from "@/lib/payment-request-rules";
import { createRequest } from "@/lib/payment-request-store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { paidIntentReply } from "./paid-intent-standin";

let emails = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const paid = paidIntentReply(input, init?.method ?? "GET");
  if (paid) return paid;
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    emails += 1;
    return new Response(JSON.stringify({ id: `email_${emails}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

/**
 * What the next claim of a confirmation (SET <key> "sending" NX) is answered. The command never reaches Redis from
 * this pass: another pass takes the key first, as "sending", and this pass reads `reply`.
 */
let claim: { reply: unknown } | null = null;
const real = redis.pipeline.bind(redis);
redis.pipeline = async (commands) => {
  const hit = commands.findIndex((c) => c[0] === "SET" && c[2] === "sending" && c[3] === "NX");
  if (!claim || hit < 0) return real(commands);
  const { reply } = claim;
  claim = null;
  await real([["SET", commands[hit][1], "sending", "EX", 900]]);
  const replies = await real(commands.filter((_, i) => i !== hit));
  return [...replies.slice(0, hit), reply, ...replies.slice(hit)];
};

const OWNER = "claim-reply-owner@example.com";
const BUYER = "claim-reply-buyer@example.com";
/** Replies that are neither "OK" nor null. */
const UNKNOWN: unknown[] = ["QUEUED", "ok", 1, true, {}];

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_claim_reply_stand_in";
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestHarbor0001", true);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "Bread Basics", "", "49", null);
  if (!made.ok) throw new Error("no product");
  await setProductLink(OWNER, made.product.id, "https://example.com/bread");
  const store = (await storeForEmail(OWNER))!;
  const listing = (await readListing(store, made.product.id))!;
  const now = Math.floor(Date.now() / 1000);
  let n = 0;
  const id = () => `cs_test_claimreply${String((n += 1)).padStart(8, "0")}`;
  const checkout = (sid: string, metadata: Record<string, string>) => ({
    id: sid, object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", currency: "usd",
    amount_total: 4900, created: now, customer_details: { email: BUYER }, payment_intent: `pi_test${sid.slice(-16)}`,
    metadata: { store: "harbor", ...metadata },
  });

  /** One pass of each confirmation, on an order of its own: the outcome and the key its claim is kept under. */
  const passes: Record<string, () => Promise<{ outcome: string; key: string }>> = {
    "a paid checkout": async () => {
      const sid = id();
      return { outcome: await confirmPurchase(store, sid, checkout(sid, { product: made.product.id })), key: confirmationKey(sid) };
    },
    "a paid payment request": async () => {
      const sid = id();
      const read = readDraft({ email: `client-${n}@example.com`, name: "Dana", lines: [{ text: "Coaching", quantity: 1, amount: "49" }], note: "", dueDate: "", autoReminders: 0, consent: true }, "usd", Date.now());
      if (!read.ok) throw new Error("no draft");
      const created = await createRequest(store, read.draft, Date.now());
      if (!created.ok) throw new Error("no request");
      return { outcome: await confirmPurchase(store, sid, checkout(sid, { kind: "request", request: created.request.id })), key: confirmationKey(sid) };
    },
    "a pre-order": async () => {
      const sid = id();
      return { outcome: await confirmPurchase(store, sid, checkout(sid, { product: made.product.id, preorder: "yes" })), key: confirmationKey(sid) };
    },
    "an offer taken after paying": async () => {
      const reference = `pi_ClaimReply${String((n += 1)).padStart(8, "0")}`;
      const outcome = await confirmOffer(store, { reference, parent: id(), product: listing, email: BUYER, amountCents: 1900, currency: "usd" });
      return { outcome, key: confirmationKey(reference) };
    },
  };
  const kept = async (key: string) => {
    const [value, ttl] = await real([["GET", key], ["TTL", key]]);
    return [value, typeof ttl === "number" && ttl > 0];
  };

  for (const [name, pass] of Object.entries(passes)) {
    part(`${name}: the claim is won only on "OK"`);
    emails = 0;
    const won = await pass();
    is("control: with Redis answering as it does, it is confirmed, its email goes and the key is kept as sent",
      [won.outcome, emails > 0, await kept(won.key)], ["sent", true, ["sent", true]]);

    emails = 0;
    claim = { reply: null };
    const lost = await pass();
    is("control: null, the key taken by another pass, is already: nothing is sent and the key stays the other pass's",
      [lost.outcome, emails, await kept(lost.key), claim], ["already", 0, ["sending", true], null]);

    for (const reply of UNKNOWN) {
      emails = 0;
      claim = { reply };
      const unknown = await pass();
      is(`a reply of ${JSON.stringify(reply)} is unknown: the pass fails, sends nothing and leaves the key as the other pass has it`,
        [unknown.outcome, emails, await kept(unknown.key), claim], ["failed", 0, ["sending", true], null]);
    }
  }
  done();
}

void main();
