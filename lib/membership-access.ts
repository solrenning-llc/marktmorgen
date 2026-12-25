/**
 * Membership access that ends when the membership does.
 *
 * A membership is paid for as it goes, so what it hands over — its file, its
 * course — is open while it is being paid for and closed once it is not.
 * Until this existed the thanks-page link of a membership kept its file open
 * for its three days whatever happened to the membership meanwhile. Now every
 * delivery a membership makes through Marktmorgen asks Stripe first:
 *
 *   - a download from the thanks page or the emailed list of purchases reads
 *     the checkout from the creator's own account on every request, as it
 *     always did, and now reads the membership's state in that same request;
 *   - a course page, lesson or lesson download reads it through lib/learn.ts,
 *     which keeps Stripe's answer for ten minutes;
 *   - anything else that only has the membership's id asks for it here, and
 *     the answer is kept for two minutes.
 *
 * Open means Stripe calls the membership active, in its free trial, or past
 * due while Stripe still has another attempt at its latest invoice scheduled
 * — the member's grace, not a reason to lock them out mid-retry. Anything
 * else — cancelled, unpaid after the retries, past due with no attempt left
 * (a creator's Stripe may leave it so), paused (by Stripe, or by a pause the
 * member chose, memberState), a first payment never made —
 * is ended, and the member is shown a page that says so plainly, with the
 * way to join again and, where a card can be fixed, the way to fix it.
 *
 * A membership that ends by itself after a set number of payments has ended
 * too, once the last period is over: that is what the creator sold.
 *
 * What this cannot reach is a link to somewhere else. A product delivered as
 * a link to a Google Drive folder, a Notion page or a private video is on
 * somebody else's server; once the member has the address they have it, and
 * only the creator can take it back there. The studio says so beside that
 * choice.
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError } from "@/lib/redis-reply";
import { onAccount } from "@/lib/stripe-account";
import { STORE_ID_PATTERN, erasingSince, storeRef, type Listing, type Store } from "@/lib/store";
import { setWhileStoreLive } from "@/lib/store-live-cache";
import { type PauseSub, pausedNow } from "@/lib/membership-pause-rules";

/** The states in which a membership still hands over what it sells. */
export const LIVE_STATES = new Set(["active", "trialing", "past_due"]);

/** How long an answer read here is reused. */
export const STATUS_SECONDS = 2 * 60;

const SUBSCRIPTION_PATTERN = /^sub_[A-Za-z0-9]{6,200}$/;
const statusKey = (account: string, subscription: string) => `nl:member:status:${account}:${subscription}`;

export function isLive(status: unknown): boolean {
  return typeof status === "string" && LIVE_STATES.has(status);
}

/**
 * What the doors call a membership that is past due with no attempt at its
 * latest invoice scheduled, or whose latest invoice was not read: ended.
 */
export const PAST_DUE_NO_RETRY = "past_due_no_retry";

/**
 * Whether Stripe has another attempt at a past-due membership's latest
 * invoice scheduled. The subscription carries no retry date of its own; its
 * latest invoice does (`next_payment_attempt`, null once none is scheduled),
 * so every door reads the membership with that invoice expanded. An invoice
 * not expanded, or any other shape, is not a retry.
 */
function retryScheduled(sub: object): boolean {
  const invoice = (sub as { latest_invoice?: unknown }).latest_invoice;
  if (!invoice || typeof invoice !== "object" || Array.isArray(invoice)) return false;
  const next = (invoice as { next_payment_attempt?: unknown }).next_payment_attempt;
  return typeof next === "number" && Number.isSafeInteger(next) && next > 0;
}

/**
 * Every state Stripe gives a subscription (its API reference, Subscription.status). A kept state outside them is read
 * from Stripe again, never trusted (Codex L on #3889). memberState itself keeps main's reading of other text (ended,
 * tests/money-e2e-buyer-subscriptions.test.ts).
 */
const STRIPE_SUB_STATUSES = new Set(["incomplete", "incomplete_expired", "trialing", "active", "past_due", "canceled", "unpaid", "paused"]);

/** What memberState can answer, and so the only states membershipStatus keeps and reads back. */
const KEPT_STATES = new Set([...STRIPE_SUB_STATUSES, PAST_DUE_NO_RETRY]);

/**
 * The state a membership's doors go by: Stripe's own, or "paused" while a
 * pause its member chose is running (lib/membership-pause-rules.ts). Stripe
 * keeps calling a paused membership active, because it is not cancelled;
 * here it is not being paid for, so it opens nothing until the pause ends.
 * Past due is Stripe's own only while a retry is scheduled (PAST_DUE_NO_RETRY).
 */
export function memberState(sub: unknown): string | null {
  if (!sub || typeof sub !== "object") return null;
  const status = (sub as { status?: unknown }).status;
  if (typeof status !== "string") return null;
  if (pausedNow(sub as PauseSub)) return "paused";
  return status === "past_due" && !retryScheduled(sub) ? PAST_DUE_NO_RETRY : status;
}

/** Whether a membership, as Stripe sent it, opens its doors now. */
export function isLiveSub(sub: unknown): boolean {
  return isLive(memberState(sub));
}

/**
 * Whether the membership on a paid subscription checkout, read with its
 * subscription expanded, opens its doors now (rule 30: every door that reads
 * one). A checkout in subscription mode always has its subscription, so one
 * that is still its id (not expanded), null, a list or anything but a
 * subscription is an answer not understood: it throws UnknownReplyError,
 * never "ended" (lib/learn.ts, lib/community-access.ts, lib/buyer-orders.ts).
 */
export function liveExpanded(sub: unknown): boolean {
  const state = Array.isArray(sub) ? null : memberState(sub);
  if (state === null) throw new UnknownReplyError("a checkout's membership");
  return isLive(state);
}

/**
 * Whether a checkout sold a membership, as opposed to a single sale or a
 * payment plan. A plan is also a subscription, but it pays for something
 * already handed over and ends by itself; it never closes anything.
 */
export function soldAMembership(_product: Listing, session: { mode?: unknown; metadata?: Record<string, string> | null }): boolean {
  // Read from the checkout, never from what the product is now: a membership the creator later turned into a
  // one-off sale was still sold as a membership, and stays judged by it.
  return session.mode === "subscription" && session.metadata?.kind !== "plan";
}

/**
 * Stripe's state for a membership, from the subscription on a checkout —
 * already expanded, or asked for by its id and kept for two minutes. Null
 * when no state could be read: not a membership reference, a subscription
 * with no readable status, or a store that is gone. Null is never an end, and
 * its caller answers a temporary error for it (#5181). Evidence read in an
 * unknown shape throws, for the same answer rather than an ended membership
 * or a renewal invitation. Its one
 * caller (lib/store-checkout.ts, readOrder) hands it the subscription with
 * its latest invoice expanded; read by its id alone, without that invoice, a
 * past-due membership is ended by the same rule (memberState).
 */
export async function membershipStatus(store: Store, subscription: unknown): Promise<string | null> {
  if (subscription && typeof subscription === "object") {
    if (Array.isArray(subscription)) throw new UnknownReplyError("an expanded membership");
    // An expanded status only proves access when its own data identity is
    // a subscription id. Do not read inherited or accessor identities.
    const id = Object.getOwnPropertyDescriptor(subscription, "id");
    if (!id || !("value" in id) || typeof id.value !== "string" || !SUBSCRIPTION_PATTERN.test(id.value)) throw new UnknownReplyError("an expanded membership");
    return memberState(subscription);
  }
  const account = store.stripeAccountId;
  if (typeof subscription !== "string" || !SUBSCRIPTION_PATTERN.test(subscription) || !account) return null;
  if (isRedisConfigured()) {
    const reply = await redisPipeline([["GET", statusKey(account, subscription)]]);
    if (!Array.isArray(reply) || reply.length !== 1 || !Object.hasOwn(reply, 0)) throw new UnknownReplyError("a membership status cache");
    const [cached] = reply;
    // A kept state obeys the same closed set as Stripe's own (Codex L on #3889): one of Stripe's states, or the doors'
    // own PAST_DUE_NO_RETRY and "paused". Other text (kept by an earlier version, or damaged) certifies nothing:
    // Stripe is asked again, and the state read is kept over it.
    if (typeof cached === "string" && KEPT_STATES.has(cached)) return cached;
    // Only an explicit missing key or such a non-empty text permits the provider lookup. A reply of another shape,
    // or an empty text, does not prove either a live membership or an absent cache.
    if (cached !== null && (typeof cached !== "string" || cached === "")) throw new UnknownReplyError("a membership status cache value");
  }
  const sub = await onAccount("GET", account, `/subscriptions/${encodeURIComponent(subscription)}`);
  // A status from a different or unidentified subscription cannot authorize
  // access or populate the cache for the subscription that was requested.
  if (!sub || !Object.hasOwn(sub, "id") || sub.id !== subscription) throw new UnknownReplyError("a membership provider identity");
  const status = memberState(sub);
  // Kept only while the store is live, in one step with its fence (Codex L-20261119-1248, #5010 row 115): a store erased while Stripe was read
  // gets no membership status back, and the late answer is not live access evidence. A store gone or being erased
  // answers no membership (null, never live); any other answer is unknown, as a cache reply of another shape is.
  if (status && isRedisConfigured()) {
    // A store kept from before ids with no statsId cannot be told from its owner's next store, so no fence can hold
    // the write (lib/live-fence.ts): nothing is kept for it, and its erasure is still read, so a store being erased
    // gets no membership back (review of #5272, Claude 1 and Claude 2). Any other store goes through the fence.
    if (!STORE_ID_PATTERN.test(store.sid) && !store.statsId) return (await erasingSince(storeRef(store))) === null ? status : null;
    const kept = await setWhileStoreLive(store, statusKey(account, subscription), status, STATUS_SECONDS).catch(() => "unknown" as const);
    if (kept === "gone") return null;
    if (kept !== "kept") throw new UnknownReplyError("a membership status kept");
  }
  return status;
}

/** Forgets what was kept of a membership's state, after it was changed here (lib/membership-pause.ts). */
export async function forgetStatus(account: string, subscription: string): Promise<void> {
  if (!isRedisConfigured() || !SUBSCRIPTION_PATTERN.test(subscription)) return;
  await redisPipeline([["DEL", statusKey(account, subscription)]]);
}

/** The page that tells a member their membership ended, and how to renew. */
export function renewPath(store: Store, product: Pick<Listing, "id">): string {
  return `/@${store.handle}/renew/${product.id}`;
}
