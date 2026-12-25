/**
 * A confirmation knows whether its turn is its own (issue #5677; CX-123 rule 24). Four confirmations of
 * lib/purchase-email.ts take a key before they send: a paid checkout's (confirmPurchase), a paid payment request's, a
 * pre-order's and an offer taken after paying (confirmOffer). Each wrote "sending" and took any reply but null as won:
 * on an odd reply, the pass sent the email without holding the key, and then wrote over, or deleted, another pass's.
 *
 * The turn has a value of its own now, read back when the reply is lost or odd. What #5680 got wrong is held here too:
 * a turn that did land with an odd reply still sends its email, at once (its A1 and A2). And the first read of the key
 * is "already" only when it reads as a mark (#5682). Synthetic store, the in-memory Redis, stand-ins for Stripe and
 * the email provider.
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
/** The email provider refuses the next emails, after this ran. */
let refuse: (() => Promise<void>) | null = null;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const paid = paidIntentReply(input, init?.method ?? "GET");
  if (paid) return paid;
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    if (refuse) {
      await refuse();
      return new Response(JSON.stringify({ name: "validation_error", message: "refused (test)" }), { status: 422 });
    }
    emails += 1;
    return new Response(JSON.stringify({ id: `email_${emails}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

/**
 * What happens to the next taking of a turn (SET <key> <value> NX) and to its answer. `lands`: the write is made; `other`:
 * another pass holds the key first. `reply` is what this pass reads, LOST a call that fails; `blind`: reading back fails too.
 */
const LOST = Symbol("lost");
type Fault = { lands?: boolean; other?: boolean; reply: unknown; blind?: boolean };
let fault: Fault | null = null;
/** What the next first read of a key is answered. */
let first: { reply: unknown } | null = null;
let blind = false;
/** How many of the next askings to let a turn go fail. */
let letGoFails = 0;
const OTHER = "1730000000000.123456789";
const real = redis.pipeline.bind(redis);
redis.pipeline = async (commands) => {
  const [command] = commands;
  const confirms = commands.length === 1 && String(command[1]).startsWith("nl:confirm:") && !String(command[1]).endsWith(":noted");
  if (confirms && command[0] === "GET" && first) {
    const { reply } = first;
    first = null;
    return [reply];
  }
  if (confirms && command[0] === "GET" && blind) {
    blind = false;
    throw new Error("Redis did not answer (test)");
  }
  if (letGoFails > 0 && command[0] === "EVAL" && commands.length === 1 && String(command[3]).startsWith("nl:confirm:")) {
    letGoFails -= 1;
    throw new Error("Redis did not answer (test)");
  }
  if (!fault || !confirms || command[0] !== "SET" || command[3] !== "NX") return real(commands);
  const now = fault;
  fault = null;
  blind = now.blind === true;
  if (now.other) await real([["SET", command[1], OTHER, "EX", 900]]);
  if (now.lands) await real(commands);
  if (now.reply === LOST) throw new Error("Redis did not answer (test)");
  return [now.reply];
};

const OWNER = "claim-reply-owner@example.com";
const BUYER = "claim-reply-buyer@example.com";
/** Replies that are neither "OK" nor null. */
const UNKNOWN: unknown[] = ["QUEUED", "ok", 1, true, {}, LOST];
const said = (reply: unknown) => (reply === LOST ? "lost" : JSON.stringify(reply));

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
    part(`${name}: whether the turn is this pass's own is always known, or nothing is done`);
    emails = 0;
    const won = await pass();
    is("control: confirmed, one email or more, the key kept as sent", [won.outcome, emails > 0, await kept(won.key)], ["sent", true, ["sent", true]]);
    const usual = emails;

    emails = 0;
    fault = { other: true, reply: null };
    const lost = await pass();
    is("control: another pass's turn is already: nothing sent, the key left as it is", [lost.outcome, emails, await kept(lost.key), fault], ["already", 0, [OTHER, true], null]);

    for (const reply of UNKNOWN) {
      emails = 0;
      fault = { lands: true, reply };
      const own = await pass();
      is(`answered ${said(reply)} with the turn taken: read back as its own, confirmed at once`, [own.outcome, emails, await kept(own.key), fault], ["sent", usual, ["sent", true], null]);

      emails = 0;
      fault = { other: true, reply };
      const theirs = await pass();
      is(`answered ${said(reply)} with another pass's turn there: already, and left to it`, [theirs.outcome, emails, await kept(theirs.key)], ["already", 0, [OTHER, true]]);

      emails = 0;
      fault = { reply };
      const none = await pass();
      is(`answered ${said(reply)} with nothing taken: failed, nothing sent, the key free for the next pass`, [none.outcome, emails, await kept(none.key)], ["failed", 0, [null, false]]);
    }
    emails = 0;
    fault = { lands: true, reply: "QUEUED", blind: true };
    const dark = await pass();
    is("the reading back lost too: failed, nothing sent, and its own turn let go, so the next pass tries at once", [dark.outcome, emails, await kept(dark.key)], ["failed", 0, [null, false]]);
    emails = 0;
    fault = { other: true, reply: "QUEUED", blind: true };
    const others = await pass();
    is("the reading back lost, with another pass's turn there: failed, and that turn is left as it is", [others.outcome, emails, await kept(others.key)], ["failed", 0, [OTHER, true]]);

    for (const reply of [1, true, {}, "QUEUED", []]) {
      emails = 0;
      first = { reply };
      const read = await pass();
      is(`a first read answered ${said(reply)} is not "already": it is confirmed`, [read.outcome, emails, await kept(read.key), first], ["sent", usual, ["sent", true], null]);
    }
    emails = 0;
    first = { reply: "sending" };
    is('control: "sending", as a turn was written before, still is', [(await pass()).outcome, emails], ["already", 0]);

    // This pre-order's product is out already: it is handed over, which counts as given whatever its email does
    // (lib/preorders.ts, confirmPreorder), so there is no failed turn to let go.
    if (name === "a pre-order") continue;
    // The turn ran out while the email was being refused, and another pass took the key.
    let key = "";
    const keys = async () => redis.keys().filter((one) => one.startsWith("nl:confirm:") && !one.endsWith(":noted"));
    const before = new Set(await keys());
    refuse = async () => {
      key = (await keys()).find((one) => !before.has(one)) ?? key;
      await real([["SET", key, OTHER, "EX", 900]]);
    };
    const late = await pass();
    refuse = null;
    is("an email refused after the turn ran out: failed, and the next pass's turn is not let go", [late.outcome, late.key === key, await kept(late.key)], ["failed", true, [OTHER, true]]);
    refuse = async () => {};
    const freed = await pass();
    refuse = null;
    is("control: refused within the turn: failed, and the key is let go", [freed.outcome, await kept(freed.key)], ["failed", [null, false]]);
    // Redis fails while the turn is being let go (#5676): asked once more a moment later, and no more than that.
    for (const [fails, left] of [[1, [null, false]], [2, "its own turn"]] as const) {
      refuse = async () => {
        letGoFails = fails;
      };
      const again = await pass();
      refuse = null;
      const [value, runsOut] = await kept(again.key);
      is(
        `letting go failed ${fails === 1 ? "once: the key is free for the next pass" : "twice: the turn is left to run out by itself"}`,
        [again.outcome, letGoFails, typeof value === "string" && value !== "sent" && runsOut ? "its own turn" : [value, runsOut]],
        ["failed", 0, left],
      );
      letGoFails = 0;
    }
  }

  part("A gift, a purchase for several and a package of calls take no turn: a first read that does not say is asked again");
  for (const [name, metadata] of Object.entries<Record<string, string>>({ gift: { gift: "g1" }, group: { group: "g1" }, package: { kind: "package" } })) {
    const sid = id();
    const run = () => confirmPurchase(store, sid, checkout(sid, { product: made.product.id, ...metadata }));
    for (const reply of [1, true, {}, "QUEUED", []]) {
      first = { reply };
      is(`${name}, answered ${said(reply)}: failed, so the next pass tries`, [await run(), first], ["failed", null]);
    }
    first = { reply: "sent" };
    is(`${name}, "sent" is already`, await run(), "already");
    // Nothing at the key: it goes on, to the record each keeps of its own (none here, which a package says by throwing).
    is(`${name}, nothing there goes on`, await run().catch(() => "went on"), name === "package" ? "went on" : "skip");
  }
  done();
}

void main();
