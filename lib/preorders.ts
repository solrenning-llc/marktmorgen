/**
 * Pre-orders, kept and handed over (the rules are in lib/preorder-rules.ts).
 *
 *   nl:wl:<store>:pre             hash    product → the day it is expected, while it takes pre-orders
 *   nl:pre:<store>:<product>      hash    checkout → Preorder: who paid, and what became of it; 400 days after its last change
 *   nl:pre:pi:<payment>           string  "<store>|<product>|<checkout>", so a refund finds its pre-order
 *   nl:pre:<store>:any            string  present once the store has taken a pre-order
 *   nl:pre:<store>:refunds        string  how far the refunds were read for pre-orders
 *   nl:pre:<store>:seen           set     refunds already handled, thirty days from the last
 *   nl:pre:jobs                   set     "<store>|<product>|<handle>": products put on sale with pre-orders to hand over
 *
 * <store> is the store's statsId, which stays through a change of handle.
 *
 * A pre-order's checkout hands over nothing by itself (lib/bundle-rules.ts,
 * deliveredIds). The day the product goes on sale it is handed over as a
 * gift is (lib/gifts.ts): written down under the buyer's address
 * (lib/imported-purchases.ts), so the list of purchases and the course open
 * it, and its buyer is emailed the way in. A refund in full, before or after,
 * takes it back.
 */
import { consentEmailLines } from "@/lib/digital-consent-email";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { sendEmail } from "@/lib/email";
import { grantImported, importedKey } from "@/lib/imported-purchases";
import { onAccount } from "@/lib/stripe-account";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { confirmLostRead, givenBack, lostCursorKey, lostDisputesOrRetry, refundRowKnown, rowGivesBack } from "@/lib/refunds";
import { UnknownReplyError, countOf, replyList, repliesFor, stringList } from "@/lib/redis-reply";
import { canSell } from "@/lib/store-checkout";
// On its own line, so open pull requests that change the redis-reply import above still merge cleanly.
import { listSlots } from "@/lib/redis-reply";
import { type Listing, type Store, saleHandles, setPastBuyers, storeRef } from "@/lib/store";
import { speech } from "@/lib/buyer-words";
import { givingWords } from "@/lib/buyer-words/giving";
import { preorderWords } from "@/lib/buyer-words/preorder";
import { isSettled, paymentIntentForDelivery } from "@/lib/instant-pay";
import { formatMoney } from "@/lib/money";
import { type Preorder, keptDay, parsePreorder, preorderCounts, preorderJob, preorderOpen, preorderProblem, readPreorderJob } from "@/lib/preorder-rules";
// On its own line, so open pull requests that change the imports above still merge cleanly.
import { type StripePage, StripeListUnreadable, readStripePage } from "@/lib/stripe-list";
import { createHash } from "node:crypto";
import { MAX_PRODUCTS } from "@/lib/catalog-rules";

const soonKey = (sid: string) => `nl:wl:${sid}:soon`;
const dayKey = (sid: string) => `nl:wl:${sid}:pre`;
export const entriesKey = (sid: string, product: string) => `nl:pre:${sid}:${product}`;
export const piKey = (pi: string) => `nl:pre:pi:${pi}`;
const anyKey = (sid: string) => `nl:pre:${sid}:any`;
/**
 * A person's pre-orders, for the copy of their data (#5125; coordinator b3f6 and 8dc1, 22 November 2026): beside each
 * product's hash of pre-orders, a hash from the SHA-256 of the buyer's address in lower case to their checkouts for it,
 * one a line, written in the same script as the entry (PREORDER_RECORD) and given its expiry with it at every write
 * (keep), so the two are made and run out together. And the store's products that ever took a pre-order, so the copy
 * finds those the store no longer lists. Product ids hold no ":", so neither can be a product's own hash.
 */
export const whoKey = (sid: string, product: string) => `nl:pre:${sid}:who:${product}`;
export const productsKey = (sid: string) => `nl:pre:${sid}:prods`;
export const whoField = (email: string) => createHash("sha256").update(email.trim().toLowerCase()).digest("hex");
const anchorKey = (sid: string) => `nl:pre:${sid}:refunds`;

/**
 * Pages of the creator's refunds (GET /refunds, up to 100 each) the checkout sweep reads for pre-orders per store per run,
 * only for a store that ever sold one (CX-123 rule 24; r24 money inventory, item 1). Stripe lists the newest first: a
 * run that stops here with pages left keeps the anchor, so no refund behind them is passed over, and the next
 * run goes on from where it stopped (passKey). With the gifts (lib/gifts.ts, GIFT_REFUND_PAGES_PER_STORE),
 * at most twice this many calls a store every five minutes; priced in tests/plan-cost-registry.ts (NOT_A_COST).
 */
export const PREORDER_REFUND_PAGES_PER_STORE = 3;
const seenKey = (sid: string) => `nl:pre:${sid}:seen`;
/** The refunds already handled are kept thirty days from the last one marked (tests/store-data-registry.ts): each mark
 * gives the set its expiry again. Past it a row is only read again, and handling it again changes nothing (the record
 * it took back is marked revoked and kept on its own). */
const SEEN_KEEP_SECONDS = 30 * 86_400;
/** Where a pass over the refunds stands between runs (revokeRefundedPreorders), in the store's nl:pre: keys (erased with it). */
const passKey = (sid: string) => `nl:pre:${sid}:refunds:pass`;
/** How long a pass is kept: well past the runs it takes, and short enough that one left behind is started again. */
const REFUND_PASS_SECONDS = 7 * 86_400;
/**
 * Refunds Stripe finished (succeeded) whose work could not be done, refund id to payment, in the store's nl:pre: keys (erased
 * with it): read again from Stripe and tried again first on every run, and let go only once handled or once Stripe says
 * there is nothing to take back, never in silence, so one row that can never
 * be handled (a record that does not read, a course removal that always fails) does not hold the anchor forever (r24
 * money inventory, item 1). At most REFUND_RETRY_CAP; with the list full, the row holds the anchor at its time instead. Kept as long as the records a refund on it could take
 * back (KEPT_SECONDS, renewed with every row put on it): past that there is nothing left for it to take back.
 */
const retryKey = (sid: string) => `nl:pre:${sid}:refunds:retry`;
/**
 * The last refund on the list to try again that a run read again (focal review of #3302, comment 6786660350, MEDIUM),
 * in the store's nl:pre: keys (erased with it): the next run of this store reads on from the one after it, in the
 * order of their ids, and back to the first after the last, so the place moves with this store's own runs, never with
 * the clock, and every refund on the list is read again within a bounded number of runs however often the sweep
 * reaches the store. Kept as long as the list (KEPT_SECONDS); a place absent or in another shape reads from the first:
 * read again, never skipped.
 */
const retryFromKey = (sid: string) => `nl:pre:${sid}:refunds:retry:from`;
/**
 * The time a run gives the refunds on the list to try again before it reads its pages (focal review of #3302, LOW 1):
 * past it the run reads none more (at least one is read whenever the deadline allows), and the next run reads on from
 * where this one stopped, so a list of rows kept on every read never takes the time the pages need.
 */
const REFUND_REREAD_MS = 2_000;
const REFUND_RETRY_CAP = 100;
/**
 * Refunds on the list to try again read again from Stripe (GET /refunds/{id}, its charge expanded) per store per run,
 * before any is taken back (review of #3302, Claude 2 MEDIUM; the owner's decision 18 of 9 November 2026): in the order of
 * their ids from the one after the last a run of this store read (retryFromKey), so each on the list is read in turn
 * whatever the time of the runs. Priced in tests/plan-cost-registry.ts (NOT_A_COST).
 */
export const PREORDER_REFUND_REREADS_PER_STORE = 10;
const REFUND_ID = /^(re|pyr)_[A-Za-z0-9]{3,250}$/;
const PAYMENT_ID = /^pi_[A-Za-z0-9]{3,252}$/;
/** The anchor in its exact shape: the whole seconds of the newest refund a pass read to its end. */
const ANCHOR = /^\d{1,12}$/;
/**
 * A pass: the window it reads (created since), the last refund it read, the newest refund it read, the connected
 * account it reads (a pass kept from the store's earlier account is started over: its cursor names a refund the
 * account it has now does not have; review of #3301, Claude 2 M2), the time the anchor waits at when the pass ends
 * (absent: nothing to wait for), that of the oldest refund it read that Stripe had not finished (heldAt) or that could
 * not be handled and was not kept on the list to try again, and whether it read a row that is not readable (then the
 * anchor stays where it was when the pass ends), so the next pass reads each of those rows again.
 */
type RefundPass = { since: number; after: string; newest: number; account: string; waiting?: number; unread?: true };
/** A kept pass in its exact shape; null when there is none or it is in any other shape (then the pass starts over). */
function readRefundPass(raw: unknown): RefundPass | null {
  if (typeof raw !== "string") return null;
  let pass: unknown;
  try {
    pass = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!pass || typeof pass !== "object" || Array.isArray(pass)) return null;
  const { since, after, newest, account, waiting, unread } = pass as Record<string, unknown>;
  if (!Number.isSafeInteger(since) || (since as number) < 0 || !Number.isSafeInteger(newest) || (newest as number) < 0) return null;
  if (typeof after !== "string" || !/^[A-Za-z0-9_]{3,255}$/.test(after)) return null;
  if (typeof account !== "string" || !/^acct_[A-Za-z0-9]{1,255}$/.test(account)) return null;
  if (waiting !== undefined && (!Number.isSafeInteger(waiting) || (waiting as number) < 0)) return null;
  if (unread !== undefined && unread !== true) return null;
  // Figures a pass never keeps, each of which would move the anchor wrongly (review of #3301, Claude 2 L1): its newest
  // refund and the time it waits at lie within its window, from its start to now (with the anchor's 300 s margin).
  const latest = now() + 300;
  if ((newest as number) < (since as number) || (newest as number) > latest) return null;
  if (waiting !== undefined && ((waiting as number) < (since as number) || (waiting as number) > latest)) return null;
  return {
    since: since as number,
    after,
    newest: newest as number,
    account,
    ...(waiting === undefined ? {} : { waiting: waiting as number }),
    ...(unread === true ? { unread } : {}),
  };
}
/**
 * Whether a row gives back what it paid for, by the one shared rule (lib/refunds.ts rowGivesBack), as the other jobs
 * that take things back read it: a full refund going through (succeeded or pending), or a dispute lost; and, as
 * before, a refund that succeeded on a charge marked refunded, whatever else that charge says.
 */
function givesBack(refund: Record<string, unknown>): boolean {
  const charge = refund.charge as { refunded?: unknown } | null;
  return rowGivesBack(refund) || (refund.object !== "dispute" && refund.status === "succeeded" && charge?.refunded === true);
}
/**
 * The time of a refund Stripe has not finished (pending, or waiting on an action) whose charge is not refunded in full
 * yet; null for any other row. It holds the anchor at its time (review of #3188, Claude 3): a later refund never moves
 * the read past it, so it is listed again and taken back once it goes through. One that already gives everything back
 * is taken back now and holds nothing.
 */
function heldAt(refund: Record<string, unknown>): number | null {
  if (refund.object === "dispute" || (refund.status !== "pending" && refund.status !== "requires_action") || givesBack(refund)) return null;
  return typeof refund.created === "number" ? refund.created : 0;
}
/** A write of one item (HDEL, HSET, EXPIRE or SADD of one field, member or key) answers 0 or 1; anything else is unknown (Codex Z). */
const oneWrite = (reply: unknown): boolean => reply === 0 || reply === 1;
/** Marks a row of the refunds job read; true only when Redis answered the SADD of one member with 0 or 1. */
const markRead = async (sid: string, id: string): Promise<boolean> => {
  const marked = repliesFor(await redisPipeline([["SADD", seenKey(sid), id], ["EXPIRE", seenKey(sid), SEEN_KEEP_SECONDS]]), 2);
  return !!marked && oneWrite(marked[0]) && marked[1] === 1;
};
const giveKey = (session: string) => `nl:pre:give:${session}`;
const JOBS = "nl:pre:jobs";
/** How long a pre-order is kept after it was last changed: past any refund window, as a gift is. */
const KEPT_SECONDS = 400 * 86_400;
/**
 * The expiry every write of a product's pre-orders gives again: its hash, the index of whose they are beside it, and
 * the store's list of products with pre-orders, so the index never runs out before an entry it leads to, and the list
 * never before a product in it (tests/preorders-person-read.test.ts holds every EXPIRE of a product's hash to this).
 */
const keep = (sid: string, product: string): (string | number)[][] => [
  ["EXPIRE", entriesKey(sid, product), KEPT_SECONDS],
  ["EXPIRE", whoKey(sid, product), KEPT_SECONDS],
  ["EXPIRE", productsKey(sid), KEPT_SECONDS],
];
/** keep's three EXPIREs each answer 0 or 1 (the index of an entry written before the index was may be missing: 0). */
const kept3 = (replies: unknown[]) => replies.length === 3 && replies.every((r) => r === 0 || r === 1);
const now = () => Math.floor(Date.now() / 1000);

const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;

// ------------------------------------------------------------------ the pages

/**
 * `partial` is set when some member of the coming-soon set could not be read: the products read stay coming soon,
 * and whether any other product is coming soon is unknown (CX-123 rule 24), so a page draws no way to buy it.
 */
export type SoonState = { soon: Set<string>; days: Map<string, string>; partial?: true };

/**
 * True only when the product is known not to be coming soon: not in the read set, and the set read whole. While the
 * read is `partial`, a product outside the read set is unknown (CX-123 rule 24), so it is never "not coming soon": a
 * caller that sells, lists or sends it to Stripe leaves it out.
 */
export function knownNotSoon(state: SoonState, productId: string): boolean {
  return !state.partial && !state.soon.has(productId);
}

function knownSoonMember(raw: unknown): boolean {
  if (raw === 1 || raw === "1") return true;
  if (raw === 0 || raw === "0") return false;
  throw new UnknownReplyError("coming-soon membership");
}

/**
 * The products coming soon, and the day each pre-ordered one is expected: one request, for the store page. A reply
 * that is not a list is unknown, never "none coming soon" (CX-123 rule 24): it throws, and each page then draws no way
 * to buy. A list with a member that is not a product id keeps the ones that are, marked `partial`. A day that cannot
 * be read only takes its pre-order away (preorderDay).
 */
export async function soonState(store: Store): Promise<SoonState> {
  if (!store.statsId || !isRedisConfigured()) return { soon: new Set(), days: new Map() };
  const replies = repliesFor(await redisPipeline([["SMEMBERS", soonKey(store.statsId)], ["HGETALL", dayKey(store.statsId)]]), 2);
  if (!replies) throw new UnknownReplyError("coming-soon products");
  const slots = listSlots(replies[0]);
  if (!slots) throw new UnknownReplyError("coming-soon products");
  const members = slots.filter((member): member is string => typeof member === "string");
  const days = daysOf(replies[1]);
  return members.length === slots.length ? { soon: new Set(members), days } : { soon: new Set(members), days, partial: true };
}

/** One product: coming soon or not, and the day it is expected when it takes pre-orders. One request. */
export async function soonOne(store: Store, productId: string): Promise<{ soon: boolean; day: string | null }> {
  if (!store.statsId || !isRedisConfigured()) return { soon: false, day: null };
  const replies = repliesFor(await redisPipeline([["SISMEMBER", soonKey(store.statsId), productId], ["HGET", dayKey(store.statsId), productId]]), 2);
  if (!replies) throw new UnknownReplyError("coming-soon product");
  const day = replies[1];
  if (day !== null && typeof day !== "string") throw new UnknownReplyError("coming-soon day");
  return { soon: knownSoonMember(replies[0]), day: keptDay(day) };
}

/** One exact membership read for callers that do not need the pre-order day. */
export async function isComingSoon(store: Store, productId: string): Promise<boolean> {
  if (!store.statsId || !isRedisConfigured()) return false;
  const replies = repliesFor(await redisPipeline([["SISMEMBER", soonKey(store.statsId), productId]]), 1);
  if (!replies) throw new UnknownReplyError("coming-soon product");
  return knownSoonMember(replies[0]);
}

function daysOf(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  const pairs: [string, unknown][] = [];
  if (Array.isArray(raw)) for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([String(raw[i]), raw[i + 1]]);
  else if (raw && typeof raw === "object") pairs.push(...Object.entries(raw as Record<string, unknown>));
  for (const [product, value] of pairs) {
    const day = keptDay(value);
    if (day) out.set(product, day);
  }
  return out;
}

/**
 * The day a product's page offers a pre-order for, or null: coming soon,
 * expected on a day that has not passed, a product a pre-order can be, a
 * published one, on a store that can take a payment.
 */
export function preorderDay(store: Store, product: Listing, soon: boolean, day: string | null, nowMs = Date.now()): string | null {
  if (!soon || !day || !preorderOpen(day, nowMs)) return null;
  if (product.hidden || preorderProblem(product) !== null || !canSell(store)) return null;
  return day;
}

// ------------------------------------------------------------------ the studio

/**
 * The expected day's HSET or HDEL answered in another shape, or not at all once sent: it may or may not have been
 * written, never said saved and never said unchanged.
 */
export class PreorderDayUnconfirmed extends Error {
  constructor(cause?: unknown) {
    super("the expected day of a pre-order could not be confirmed saved", cause === undefined ? undefined : { cause });
    this.name = "PreorderDayUnconfirmed";
  }
}

/**
 * Sets the day a coming-soon product is expected, so it takes pre-orders; null stops taking them. The write of one
 * field answers 0 or 1; anything else throws PreorderDayUnconfirmed, so the switch never says "Saved." on it
 * (independent review of #3005).
 */
export async function setExpectedDay(store: Store, productId: string, day: string | null): Promise<void> {
  if (!store.statsId) return;
  // Not set up: nothing is sent, so nothing was written; the route's own error, never "unconfirmed".
  if (!isRedisConfigured()) throw new Error("Redis is not configured");
  let replies: unknown[];
  try {
    replies = await redisPipeline([day ? ["HSET", dayKey(store.statsId), productId, day] : ["HDEL", dayKey(store.statsId), productId]]);
  } catch (error) {
    // Sent, then its answer lost (one that does not read, a timeout, a dropped connection): the write may have been
    // applied, so it is unconfirmed, never "nothing was changed" (Codex X4 6984205751 and X6 6989392736 on #3005).
    throw new PreorderDayUnconfirmed(error);
  }
  if (!oneWrite(repliesFor(replies, 1)?.[0])) throw new PreorderDayUnconfirmed();
}

export type PreorderView = { day: string | null; waiting: number; given: number; refunded: number };

/** One product's pre-orders could not be read exactly: said so for that product alone (Codex X6's LOW on #3005). */
export const PREORDERS_UNREAD = "unread" as const;

/**
 * What the studio shows of each product's pre-orders, read exactly (CX-123 rule 24): the expected days a list of
 * texts in pairs, each asked-about product's day a day, each product's pre-orders a list of pre-orders. Anything
 * else throws UnknownReplyError, never "no pre-orders": the studio says they could not be read, the pre-order
 * switch answers 503 "preorders_unread".
 */
export async function preorderViews(store: Store, productIds: string[]): Promise<Record<string, PreorderView | typeof PREORDERS_UNREAD>> {
  const out: Record<string, PreorderView | typeof PREORDERS_UNREAD> = {};
  if (!store.statsId || !isRedisConfigured() || !productIds.length) return out;
  const sid = store.statsId;
  const rows = repliesFor(await redisPipeline([["HGETALL", dayKey(sid)], ...productIds.map((p) => ["HVALS", entriesKey(sid, p)])]), productIds.length + 1);
  if (!rows) throw new UnknownReplyError("the studio's pre-orders");
  const { days, unread } = exactDays(rows[0], new Set(productIds));
  productIds.forEach((p, i) => {
    // One product's record that does not read leaves that product's panel unread, never every product's (Codex X6's
    // LOW on #3005); a reply that is not a list at all still throws, for every product.
    if (unread.has(p)) {
      out[p] = PREORDERS_UNREAD;
      return;
    }
    let entries: Preorder[];
    try {
      entries = exactPreorders([rows[i + 1]]);
    } catch (error) {
      if (!(error instanceof UnknownReplyError)) throw error;
      out[p] = PREORDERS_UNREAD;
      return;
    }
    const day = days.get(p) ?? null;
    if (!day && entries.length === 0) return;
    out[p] = { day, ...preorderCounts(entries) };
  });
  return out;
}

/**
 * The expected days, read exactly: texts in pairs, or it throws. A product asked about whose kept day is not a day is
 * unread, that product alone.
 */
function exactDays(reply: unknown, asked: Set<string>): { days: Map<string, string>; unread: Set<string> } {
  const fields = stringList(reply);
  if (!fields || fields.length % 2 !== 0) throw new UnknownReplyError("the expected days of pre-orders");
  const days = new Map<string, string>();
  const unread = new Set<string>();
  for (let i = 0; i < fields.length; i += 2) {
    if (!asked.has(fields[i])) continue;
    const day = keptDay(fields[i + 1]);
    if (day) days.set(fields[i], day);
    else unread.add(fields[i]);
  }
  return { days, unread };
}

/**
 * A product's pre-orders as kept, read exactly (CX-123 rule 24): one reply, a list of texts, each one a pre-order.
 * Anything else (no reply, a number, text, a member that is not text or not a pre-order) is unknown and throws,
 * never "nobody waits" in the studio's view. (waitingCount, after main's #2963, counts a record that does not read
 * as waiting instead of throwing.)
 */
function exactPreorders(replies: unknown): Preorder[] {
  const values = stringList(repliesFor(replies, 1)?.[0]);
  if (!values) throw new UnknownReplyError("a product's pre-orders");
  return values.map((value) => {
    const entry = parsePreorder(value);
    if (!entry) throw new UnknownReplyError("a product's pre-orders");
    return entry;
  });
}

/**
 * How many of a product's pre-orders wait to be handed over. Read exactly (CX-123 rule 24): an answer in another
 * shape throws UnknownReplyError, never "none waiting" (a product removed while paid pre-orders wait, a release never
 * queued); a record that does not read counts as waiting, since it may be a paid one.
 */
export async function waitingCount(store: Store, productId: string): Promise<number> {
  if (!store.statsId || !isRedisConfigured()) return 0;
  const read = repliesFor(await redisPipeline([["HVALS", entriesKey(store.statsId, productId)]]), 1);
  const values = read ? stringList(read[0]) : null;
  if (!values) throw new UnknownReplyError("a product's pre-orders");
  const entries = values.map(parsePreorder);
  const unread = entries.filter((e) => e === null).length;
  return preorderCounts(entries.filter((e): e is Preorder => e !== null)).waiting + unread;
}

/**
 * The product went on sale: its expected day is let go, and its pre-orders
 * still waiting are queued for the five-minute job to hand over
 * (runPreorderReleases). A count that cannot be read queues the job all the
 * same, never "nobody waits": the job reads the pre-orders again and keeps
 * itself in line until it can (sweep APP3). It still throws that unknown read
 * afterwards (main's preorder-release-exact: a release is not left on a
 * guess), so the caller says it was not done while the job is already in line.
 * The job's SADD answered in another shape throws, so the caller says it was
 * not done.
 */
export async function queueRelease(store: Store, productId: string): Promise<void> {
  if (!store.statsId || !isRedisConfigured()) return;
  let waiting: number;
  let unknown: UnknownReplyError | null = null;
  try {
    waiting = await waitingCount(store, productId);
  } catch (error) {
    if (!(error instanceof UnknownReplyError)) throw error;
    console.error("could not read a product's pre-orders going on sale; its hand-over job is queued to read them again", error);
    unknown = error;
    waiting = Number.POSITIVE_INFINITY;
  }
  const queue = waiting > 0;
  const replies = await redisPipeline([
    ["HDEL", dayKey(store.statsId), productId],
    ...(queue ? [["SADD", JOBS, `${store.statsId}|${productId}|${store.handle}`]] : []),
  ]);
  if (queue && !oneWrite(repliesFor(replies, 2)?.[1])) throw new UnknownReplyError("a pre-order hand-over job");
  if (unknown) throw unknown;
}

// ------------------------------------------------------------------ one pre-order

export async function readPreorder(store: Store, productId: string, sessionId: string): Promise<Preorder | null> {
  if (!store.statsId || !isRedisConfigured() || !SESSION_ID.test(sessionId)) return null;
  const [raw] = await redisPipeline([["HGET", entriesKey(store.statsId, productId), sessionId]]);
  return parsePreorder(raw);
}

/**
 * One pre-order's entry, read exactly for the hand-over (Codex C2 on #2963; CX-123 rule 24): one reply; null is a
 * confirmed absence; an entry that parses is the entry. Anything else (no reply, a hole, one too many, another type,
 * text that does not parse) throws, so the release job keeps it and the next run asks again, never "skip".
 */
async function readPreorderExact(sid: string, productId: string, sessionId: string): Promise<Preorder | null> {
  const replies = repliesFor(await redisPipeline([["HGET", entriesKey(sid, productId), sessionId]]), 1);
  if (!replies) throw new UnknownReplyError("a pre-order's entry");
  const [raw] = replies;
  if (raw === null) return null;
  const entry = parsePreorder(raw);
  if (!entry) throw new UnknownReplyError("a pre-order's entry");
  return entry;
}

/**
 * Whether a pre-order is given, read exactly, for a run that found another
 * run's mark (Codex CX1 on #2726; CX-123 rule 24): one reply, the entry as
 * text, JSON with its buyer's address, and `given` a positive whole number of
 * seconds (true) or absent (false). Anything else is unknown and throws.
 */
async function givenExactly(sid: string, productId: string, sessionId: string): Promise<boolean> {
  const raw = repliesFor(await redisPipeline([["HGET", entriesKey(sid, productId), sessionId]]), 1)?.[0];
  let entry: unknown = null;
  try {
    entry = typeof raw === "string" ? JSON.parse(raw) : null;
  } catch {
    entry = null;
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || typeof (entry as { to?: unknown }).to !== "string" || !(entry as { to: string }).to) {
    throw new UnknownReplyError("a pre-order's entry");
  }
  const given = (entry as { given?: unknown }).given;
  if (given === undefined) return false;
  if (typeof given === "number" && Number.isSafeInteger(given) && given > 0) return true;
  throw new UnknownReplyError("a pre-order's entry");
}

/** The products a person's copy reads the index of in one request at the most (coordinator 66f4): MAX_PRODUCTS. */
export const PREORDER_COPY_PRODUCTS_MOST = MAX_PRODUCTS;

/**
 * A person's pre-orders and what became of them, for the copy of their data (619 [SZ3]; #5125, coordinator b3f6). Only
 * reads, and never Stripe: the store's products that ever took a pre-order (productsKey), the person's line of each
 * product's index (whoKey, whoField), then each entry those lines name, one HGET each, never a product's whole hash.
 * Every pre-order is made by recordPreorder alone, whose one script writes the entry and its line together, and every
 * write of a product's hash gives the index its expiry again (keep), so a kept entry always has its line
 * (tests/preorders-person-read.test.ts holds both). Every reply is read exactly; anything unknown throws, so the copy is
 * not handed over without them. A store with more products in its list than PREORDER_COPY_PRODUCTS_MOST throws too,
 * until the copy reads it in pages (#5131): never a copy said to be whole without them.
 */
export async function preordersOf(store: Store, email: string): Promise<(Preorder & { product: string; checkout: string })[]> {
  if (!store.statsId || !isRedisConfigured()) return [];
  const sid = store.statsId;
  const address = email.trim().toLowerCase();
  const listed = repliesFor(await redisPipeline([["SMEMBERS", productsKey(sid)]]), 1);
  const products = listed ? stringList(listed[0]) : null;
  if (!products || products.some((p) => !p || p.includes(":"))) throw new UnknownReplyError("the store's products with pre-orders");
  if (!products.length) return [];
  if (products.length > PREORDER_COPY_PRODUCTS_MOST) throw new UnknownReplyError("more products with pre-orders than one copy request reads");
  const field = whoField(address);
  const lines = repliesFor(await redisPipeline(products.map((p) => ["HGET", whoKey(sid, p), field])), products.length);
  if (!lines) throw new UnknownReplyError("a person's index of pre-orders");
  const asked: { product: string; checkout: string }[] = [];
  products.forEach((product, i) => {
    const line = lines[i];
    if (line === null) return;
    if (typeof line !== "string" || !line) throw new UnknownReplyError("a person's index of pre-orders");
    for (const checkout of line.split("\n")) {
      if (!SESSION_ID.test(checkout)) throw new UnknownReplyError("a person's index of pre-orders");
      asked.push({ product, checkout });
    }
  });
  if (!asked.length) return [];
  const replies = repliesFor(await redisPipeline(asked.map((a) => ["HGET", entriesKey(sid, a.product), a.checkout])), asked.length);
  if (!replies) throw new UnknownReplyError("a person's pre-orders");
  return asked.flatMap((a, i) => {
    const raw = replies[i];
    // A line whose entry is gone: never, while keep gives both their expiry together; read as none, not as unknown.
    if (raw === null) return [];
    const entry = typeof raw === "string" ? parsePreorder(raw) : null;
    if (!entry) throw new UnknownReplyError("a person's pre-orders");
    return entry.to.trim().toLowerCase() === address ? [{ ...entry, product: a.product, checkout: a.checkout }] : [];
  });
}

type Session = {
  id?: unknown;
  created?: unknown;
  status?: unknown;
  payment_status?: unknown;
  amount_total?: unknown;
  currency?: unknown;
  payment_intent?: unknown;
  metadata?: Record<string, string> | null;
  customer_details?: { email?: unknown } | null;
};

/** What a paid pre-order checkout says: its product, buyer and payment. Null for anything else. */
function readSession(store: Store, session: Session): { id: string; productId: string; email: string; at: number; pi: string | null; ship: boolean } | null {
  const meta = session.metadata ?? {};
  if (meta.preorder !== "yes" || !saleHandles(store).has(meta.store ?? "")) return null;
  if (!isSettled(session)) return null;
  const id = typeof session.id === "string" ? session.id : "";
  const email = typeof session.customer_details?.email === "string" ? session.customer_details.email.trim() : "";
  if (!SESSION_ID.test(id) || !email || !meta.product) return null;
  return { id, productId: meta.product, email, at: typeof session.created === "number" ? session.created : now(), pi: paymentIntentForDelivery(session), ship: meta.ship === "yes" };
}

/**
 * A paid pre-order's entry and, only when the entry is new, the checkout's line in its buyer's index (whoKey, field
 * whoField) and the product in the store's list (productsKey), in one step, so an entry is never without its line;
 * then keep's three expiries, and the entry as kept. KEYS: the product's hash, its index, the store's list. ARGV: the
 * buyer's field, the checkout, the entry, the product, the expiry. Answers {1 or 0, the entry}. Simulated in
 * lib/redis-memory.ts and held in tests/preorders-person-read.test.ts.
 */
export const PREORDER_RECORD = `-- marktmorgen:preorder-record:v1
local made = redis.call("HSETNX", KEYS[1], ARGV[2], ARGV[3])
if made == 1 then
  local list = redis.call("HGET", KEYS[2], ARGV[1])
  if list then list = list .. "\\n" .. ARGV[2] else list = ARGV[2] end
  redis.call("HSET", KEYS[2], ARGV[1], list)
  redis.call("SADD", KEYS[3], ARGV[4])
end
redis.call("EXPIRE", KEYS[1], ARGV[5])
redis.call("EXPIRE", KEYS[2], ARGV[5])
redis.call("EXPIRE", KEYS[3], ARGV[5])
return {made, redis.call("HGET", KEYS[1], ARGV[2])}`;

/**
 * What the index costs a pre-order over its life beyond the entry itself, in commands (#5125; priced in the line
 * order-preorder-index of tests/plan-cost-registry.ts): PREORDER_RECORD's EVAL and its eight calls in place of the three
 * commands the entry took before (HSETNX, HGET, EXPIRE), and keep's two more EXPIREs at each later write of the entry,
 * at most two (given, then revoked). Held in tests/preorders-person-read.test.ts.
 */
export const PREORDER_INDEX_COMMANDS = 1 + 8 - 3 + 2 * 2;

/**
 * Writes a paid pre-order down, once. Returns it as it is kept. Every reply is read exactly (CX-123 rule 24; Claude 5
 * on #2963): HSETNX and EXPIRE answer 0 or 1, HGET the entry as kept, each SET "OK". Anything else throws
 * UnknownReplyError, never "recorded": a receipt for an entry that does not exist, or a "skip" on sale, would leave
 * the paid pre-order never handed over. confirmPreorderOnce then lets its mark go and the webhook is retried; HSETNX
 * keeps the first entry, so the retry records it once.
 */
async function recordPreorder(store: Store, read: NonNullable<ReturnType<typeof readSession>> & { pi: string }): Promise<Preorder> {
  const sid = store.statsId as string;
  const entry: Preorder = { to: read.email, at: read.at, pi: read.pi, ship: read.ship };
  const commands: (string | number)[][] = [
    // The entry and, only when it is new, its line in the buyer's index and its product in the store's list: one step.
    ["EVAL", PREORDER_RECORD, 3, entriesKey(sid, read.productId), whoKey(sid, read.productId), productsKey(sid), whoField(read.email), read.id, JSON.stringify(entry), read.productId, KEPT_SECONDS],
    ...(read.pi ? [["SET", piKey(read.pi), `${sid}|${read.productId}|${read.id}`, "EX", KEPT_SECONDS]] : []),
    ["SET", anyKey(sid), "1"],
  ];
  const replies = repliesFor(await redisPipeline(commands), commands.length);
  const made = replies?.[0];
  const kept = replies && Array.isArray(made) && made.length === 2 && oneWrite(made[0]) && replies.slice(1).every((r) => r === "OK") ? parsePreorder(made[1]) : null;
  if (!kept) throw new UnknownReplyError("a paid pre-order's record");
  return kept;
}

/** What hands a pre-order over needs from the pages around it, passed in so this file imports none of them. */
export type HandOverDeps = {
  /** Where the store lives, for the links in the email (lib/purchase-email.ts storeBase). */
  base: string;
  from: string;
  ordersLink: (email: string) => Promise<string | null>;
  recordStart: (email: string, courseProductId: string, startSeconds: number) => Promise<void>;
};

export type HandOverOutcome = "given" | "already" | "skip";

/**
 * Hands one pre-order over, once: writes the product down under its buyer's
 * address (and a course's start, so its modules open on time for them),
 * marks it given, and emails the buyer the way in.
 */
export async function handOverPreorder(store: Store, product: Listing, sessionId: string, deps: HandOverDeps): Promise<HandOverOutcome> {
  if (!store.statsId || !isRedisConfigured()) return "skip";
  const sid = store.statsId;
  // The mark read exactly (lib/claim-mark.ts; CX-123 rules 24 and 25): somebody else's is "already"; an unknown one
  // hands nothing over and says so, as when Redis does not answer, and the next run tries again.
  const value = claimValue();
  const claimed = await claimMark(giveKey(sessionId), 300, value);
  if (claimed === "taken") {
    // Another run holds the mark: "already" only once the pre-order is given, as for a gift (lib/gifts.ts):
    // confirmPreorder answers "given" for it, so said while the other run may still fail, nothing would hand it over.
    if (await givenExactly(sid, product.id, sessionId)) return "already";
    throw new Error("another run is handing this pre-order over right now");
  }
  if (claimed === "unknown") throw new UnknownReplyError("a pre-order's giving mark");
  try {
    if (!SESSION_ID.test(sessionId)) return "skip";
    const entry = await readPreorderExact(sid, product.id, sessionId);
    if (!entry || entry.revoked) return "skip";
    if (entry.given) {
      // Given by an earlier run: the way in is asked for again under the SAME idempotency key, which the senders
      // keep (Amazon's once-only mark, Resend's key and receipt), so an email already sent is not sent or billed
      // again, and one that run never reached (it stopped between the mark and the email) still goes out.
      await sendOut(store, product, entry.to, deps, `nimbus-preorder-out:${sessionId}`);
      return "already";
    }
    // Whether it ships goes with the grant, which outlives the entry (Claude 1's H on #2827; lib/preorder-rules.ts).
    await grantImported(sid, preorderJob(sessionId, entry.ship), [{ email: entry.to, productId: product.id, items: null }], entry.at, store.sid);
    if (!store.pastBuyers) await setPastBuyers(storeRef(store));
    if (product.course) await deps.recordStart(entry.to, product.id, now());
    // The way in is emailed once the grant stands and BEFORE the "given" mark is written (Codex P on #3077): a mark
    // that Redis applied but whose answer was lost (the transport threw) would otherwise leave the pre-order given and
    // never emailed, since a retry stops at "given". Its idempotency key makes a retry's email the same one.
    await sendOut(store, product, entry.to, deps, `nimbus-preorder-out:${sessionId}`);
    // The "given" mark read exactly (rule 30 of Claude 5's finding on #2963): HSET and EXPIRE of one field answer 0 or
    // 1. On anything else the grant and the email above stand; it throws, never "given": the caller retries, and the
    // retry finds it given or marks it.
    const marked = repliesFor(await redisPipeline([["HSET", entriesKey(sid, product.id), sessionId, JSON.stringify({ ...entry, given: now() } satisfies Preorder)], ...keep(sid, product.id)]), 4);
    if (!marked || !oneWrite(marked[0]) || !kept3(marked.slice(1))) throw new UnknownReplyError("a pre-order's given mark");
    return "given";
  } finally {
    // Let go only while it still holds this run's value (releaseMark never throws).
    await releaseMark(giveKey(sessionId), value);
  }
}

/** The email the day it comes out: it is theirs, and the way in. */
async function sendOut(store: Store, product: Listing, to: string, deps: HandOverDeps, idempotencyKey?: string): Promise<boolean> {
  const p = preorderWords(store.language);
  const g = givingWords(store.language);
  const link = product.course ? `${deps.base}/course/${product.id}` : ((await deps.ordersLink(to)) ?? `${deps.base}/orders`);
  return sendEmail({ meter: { by: "order", store },
    from: deps.from,
    to,
    subject: p.outSubject(product.title).slice(0, 200),
    text: [
      p.outLead(product.title, store.name),
      "",
      ...(product.course ? [p.outCourse(link)] : [p.outOpen, link, "", g.link24(`${deps.base}/orders`)]),
      "",
      p.outQuestions(store.name),
    ].join("\n"),
    replyTo: store.email,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  }).catch((error) => {
    console.error("a pre-order's email failed", error);
    return false;
  });
}

/** The receipt: what was pre-ordered, what it cost, and the day it is expected. */
async function sendReceipt(store: Store, product: Listing, session: Session, to: string, reference: string, day: string | null, deps: HandOverDeps, idempotencyKey?: string): Promise<boolean> {
  const p = preorderWords(store.language);
  // What Stripe charged, read exactly (CX-123 rule 24; audit R48): a whole number of cents, never below zero, in a
  // three-letter currency. Anything else sends nothing and answers false, never the catalog's current price or the
  // store's own currency: the confirmation lets its mark go (confirmPreorderOnce) and a later pass, reading the
  // checkout again, sends the receipt under the same idempotency key.
  const amount = session.amount_total;
  const currency = session.currency;
  if (!Number.isSafeInteger(amount) || Number(amount) < 0 || typeof currency !== "string" || !/^[a-z]{3}$/.test(currency)) {
    console.error("a pre-order's receipt waits: the amount charged is unknown");
    return false;
  }
  const said = speech(store);
  return sendEmail({ meter: { by: "order", store },
    from: deps.from,
    to,
    subject: p.receiptSubject(product.title).slice(0, 200),
    text: [
      p.receiptLead(store.name),
      "",
      p.receiptWhat(product.title),
      p.receiptPaid(formatMoney(Number(amount), currency, said.lang.locale)),
      p.receiptRef(reference),
      ...consentEmailLines(store, session.metadata),
      "",
      day ? p.receiptWhen(said.date(Date.parse(`${day}T00:00:00Z`))) : p.receiptLater,
      "",
      p.receiptRefund(store.name),
    ].join("\n"),
    replyTo: store.email,
    ...(idempotencyKey ? { idempotencyKey } : {}),
  }).catch((error) => {
    console.error("a pre-order's receipt failed", error);
    return false;
  });
}

export type PreorderConfirm = "sent" | "given" | "skip" | "failed";

/**
 * A paid pre-order, confirmed once (lib/purchase-email.ts, confirmPurchase):
 * written down, and its buyer sent a receipt with the day it is expected. A
 * product already on sale by then is handed over at once instead.
 */
export async function confirmPreorder(store: Store, session: Session, product: Listing, deps: HandOverDeps): Promise<PreorderConfirm> {
  if (!store.statsId || !isRedisConfigured()) return "skip";
  const read = readSession(store, session);
  if (!read || read.productId !== product.id) return "skip";
  if (read.pi === null) throw new UnknownReplyError("a pre-order checkout's payment reference");
  await recordPreorder(store, { ...read, pi: read.pi });
  const { soon, day } = await soonOne(store, product.id);
  if (!soon) {
    // Refunded in full or lost to a dispute before it was first confirmed: the refund pass may have read that refund
    // before this pre-order was written down to meet it (nl:pre:pi:), so it would never take it back. Read the payment
    // itself first, as the release does (MM-E2E-RG-2); a read that fails or answers for another payment throws and the
    // confirmation is tried again.
    if (read.pi && store.stripeAccountId) {
      const payment = await onAccount("GET", store.stripeAccountId, `/payment_intents/${encodeURIComponent(read.pi)}?expand[]=latest_charge`);
      if (!payment || typeof payment !== "object" || (payment as { id?: unknown }).id !== read.pi) throw new UnknownReplyError("a pre-order's payment");
      if (await givenBack(store.stripeAccountId, payment)) {
        // Written just above (recordPreorder): an entry that is now gone cannot be taken as handled, so the
        // confirmation is tried again rather than skipped (Codex X6's LOW on #4408).
        const current = await readPreorderExact(store.statsId, product.id, read.id);
        if (!current) throw new UnknownReplyError("a pre-order given back, whose entry is gone");
        if (!current.given && !current.revoked) {
          const replies = repliesFor(await redisPipeline([["HSET", entriesKey(store.statsId, product.id), read.id, JSON.stringify({ ...current, revoked: now() } satisfies Preorder)], ...keep(store.statsId, product.id)]), 4);
          // Every reply is read: the HSET's count, the entries' EXPIRE's 1 (they were just written, so 0 is unknown) and keep's other two.
          if (!replies || typeof replies[0] !== "number" || replies[1] !== 1 || !kept3(replies.slice(1))) throw new UnknownReplyError("a pre-order given back");
        }
        return "skip";
      }
    }
    const outcome = await handOverPreorder(store, product, read.id, deps);
    return outcome === "skip" ? "skip" : "given";
  }
  const sent = await sendReceipt(store, product, session, read.email, read.id, day, deps, `nimbus-preorder:${read.id}`);
  return sent ? "sent" : "failed";
}

/**
 * Sends a pre-order's buyer their email again, when the creator asks from the
 * studio's list of sales: the receipt while it waits, the way in once it was
 * handed over. "refunded" once it was given back.
 */
export async function resendPreorder(store: Store, session: Session, product: Listing, deps: HandOverDeps): Promise<"sent" | "refunded" | "unknown" | "failed"> {
  const read = readSession(store, session);
  if (!read || read.productId !== product.id || read.pi === null) return "unknown";
  const entry = (await readPreorder(store, product.id, read.id)) ?? (await recordPreorder(store, { ...read, pi: read.pi }));
  if (entry.revoked) return "refunded";
  if (entry.given) return (await sendOut(store, product, entry.to, deps)) ? "sent" : "failed";
  const { day } = await soonOne(store, product.id);
  return (await sendReceipt(store, product, session, read.email, read.id, day, deps)) ? "sent" : "failed";
}

// ------------------------------------------------------------------ the five-minute job

/**
 * Hands over what products put on sale still owe their pre-orders, until
 * `deadline`. Each pre-order's payment is read from Stripe first: one given
 * back in full is marked refunded and never handed over. Returns how many
 * were handed over.
 */
export async function runPreorderReleases(
  load: (handle: string) => Promise<Store | null>,
  readProduct: (store: Store, id: string) => Promise<Listing | null>,
  depsFor: (store: Store) => HandOverDeps,
  deadline: number,
): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const read = repliesFor(await redisPipeline([["SMEMBERS", JOBS]]), 1);
  const members = read ? stringList(read[0]) : null;
  if (!members) throw new UnknownReplyError("the products with pre-orders to hand over");
  let given = 0;
  for (const member of members) {
    if (Date.now() > deadline) break;
    // One job that cannot be read (a listing that does not read throws) is kept for the next run, never holding up
    // the others.
    try {
      given += await releaseJob(member, load, readProduct, depsFor, deadline);
    } catch (error) {
      console.error("a product's pre-orders could not be handed over; kept for the next run", member, error);
    }
  }
  return given;
}

/**
 * One job of runPreorderReleases. Paid pre-orders (CX-123 rule 24; Claude 4's Stripe hand-over audit): the job is let
 * go only on a confirmed reading, every pre-order handed over or refunded, or the product put back to coming soon
 * (queueRelease queues it again). Pre-orders read in another shape throw; a store or product not found, a store
 * without its Stripe account, or a pre-order record that does not read keep the job and are said. Returns how many
 * were handed over.
 */
async function releaseJob(
  member: string,
  load: (handle: string) => Promise<Store | null>,
  readProduct: (store: Store, id: string) => Promise<Listing | null>,
  depsFor: (store: Store) => HandOverDeps,
  deadline: number,
): Promise<number> {
  const [sid, pid, handle] = member.split("|");
  if (!sid || !pid || !handle) {
    console.error("a pre-order job that does not read is kept", member);
    return 0;
  }
  const read = repliesFor(await redisPipeline([["HGETALL", entriesKey(sid, pid)]]), 1);
  const flat = read ? stringList(read[0]) : null;
  if (!flat || flat.length % 2 !== 0) throw new UnknownReplyError("a product's pre-orders");
  const pairs: [string, Preorder][] = [];
  let unread = 0;
  for (let i = 0; i < flat.length; i += 2) {
    const entry = parsePreorder(flat[i + 1]);
    if (entry) pairs.push([flat[i], entry]);
    else unread += 1;
  }
  if (unread) console.error(`${unread} pre-order record(s) do not read; the job is kept`, member);
  const waiting = pairs.filter(([, e]) => !e.given && !e.revoked);
  // Confirmed: nothing left to hand over.
  if (!waiting.length && !unread) {
    await redisPipeline([["SREM", JOBS, member]]);
    return 0;
  }
  const store = await load(handle);
  const product = store && store.statsId === sid ? await readProduct(store, pid) : null;
  if (!store || !product || !store.stripeAccountId) {
    console.error("a product's pre-orders wait: its store or product could not be read; the job is kept", member);
    return 0;
  }
  // Put back to "coming soon" since: it waits for its next release.
  const { soon } = await soonOne(store, pid);
  if (soon) {
    await redisPipeline([["SREM", JOBS, member]]);
    return 0;
  }
  const deps = depsFor(store);
  let given = 0;
  let left = unread;
  for (const [session, entry] of waiting) {
    if (Date.now() > deadline) {
      left += 1;
      continue;
    }
    try {
      if (entry.pi) {
        const payment = await onAccount("GET", store.stripeAccountId, `/payment_intents/${encodeURIComponent(entry.pi)}?expand[]=latest_charge`);
        // Refunded in full or lost to a dispute (lib/refunds.ts): never handed over.
        if (await givenBack(store.stripeAccountId, payment)) {
          // Under the giving mark, as the refund pass writes it (revokeRefundedPreorders): another run handing this one
          // over holds it, and its `given` write would land over this one; left for the next run, which reads it again.
          const value = claimValue();
          if ((await claimMark(giveKey(session), 300, value)) !== "ours") {
            left += 1;
            continue;
          }
          try {
            const current = await readPreorderExact(sid, pid, session);
            if (current && !current.given && !current.revoked) {
              await redisPipeline([["HSET", entriesKey(sid, pid), session, JSON.stringify({ ...current, revoked: now() } satisfies Preorder)], ...keep(sid, pid)]);
            }
            // Handed over since it was read: the refund pass (revokeRefundedPreorders) takes back what was given.
          } finally {
            await releaseMark(giveKey(session), value);
          }
          continue;
        }
      }
      const outcome = await handOverPreorder(store, product, session, deps);
      if (outcome === "given") given += 1;
      else if (outcome === "already") left += 1;
    } catch (error) {
      console.error("handing over a pre-order failed", store.handle, error);
      left += 1;
    }
  }
  if (left === 0) await redisPipeline([["SREM", JOBS, member]]);
  return given;
}

/**
 * Takes back pre-orders whose payment was refunded in full: one already
 * handed over leaves its buyer's purchases and course; one still waiting is
 * marked so it never is. Reads the store's refunds since it last looked.
 * Returns how many changed.
 */
export async function revokeRefundedPreorders(
  store: Store,
  deadline: number,
  dropStart: (email: string, courseProductId: string) => Promise<void>,
): Promise<number> {
  if (!store.statsId || !store.stripeAccountId || !isRedisConfigured()) return 0;
  const sid = store.statsId;
  const account = store.stripeAccountId;
  // The first reads in their exact shape (CX-123 rule 24): a reply cut short or in another shape does nothing this
  // run, and asks nothing of Stripe; the next run reads them again.
  const begun = repliesFor(await redisPipeline([["GET", anyKey(sid)], ["GET", anchorKey(sid)], ["GET", passKey(sid)]]), 3);
  if (!begun) return 0;
  const [any, anchorRaw, passRaw] = begun;
  if (!any) return 0;
  // The anchor read exactly (r24 money inventory, item 1), as lib/group-buy.ts does: in another shape this run asks
  // nothing of Stripe and writes no pass or anchor, never a pass from a week back that would skip the refunds older
  // than that; only the list to try again, which does not depend on it, is read (review of #3302, Claude 5 LEVE 2).
  // Only a confirmed absent anchor (the store's first pass) starts from a week back.
  const anchorKnown = anchorRaw === null || (typeof anchorRaw === "string" && ANCHOR.test(anchorRaw));
  const fresh = Math.max(0, (anchorKnown && anchorRaw !== null ? Number(anchorRaw) : now() - 7 * 86_400) - 300);
  // A pass over the refunds longer than one run goes on where the last run stopped (r24 money inventory, item 1, the
  // gap left by #3188), as lib/group-buy.ts does: without it a store with more refunds since the anchor than one run
  // reads read the same newest pages every run and never reached the older ones. A pass kept in an unknown shape (not
  // text, not the pass's JSON, a cursor that is not an id), or of another anchor's window, is started over from the
  // anchor, which never moved past it: read again, never skipped.
  const keptPass = readRefundPass(passRaw);
  const pass = keptPass && keptPass.account === account && (anchorRaw === null || keptPass.since === fresh) ? keptPass : null;
  const since = pass ? pass.since : fresh;
  let newest = pass ? pass.newest : anchorKnown && anchorRaw !== null ? Number(anchorRaw) : since;
  let after = pass ? pass.after : "";
  // The oldest refund the pass read that Stripe had not finished (heldAt; Infinity: none), kept with the pass.
  let waiting = pass?.waiting ?? Infinity;
  /** The pass as it is kept between runs. */
  // Whether the pass read a row that is not readable: the anchor then stays where it was when the pass ends.
  let unread = pass?.unread === true;
  const passNow = (): RefundPass => ({ since, after, newest, account, ...(Number.isFinite(waiting) ? { waiting } : {}), ...(unread ? { unread } : {}) });
  let revoked = 0;

  /** One row read whole and handled: false when something it needed was left unknown, and then it is not marked read. */
  const handle = async (refund: Record<string, unknown>): Promise<boolean> => {
    const id = typeof refund.id === "string" ? refund.id : "";
    const pi = typeof refund.payment_intent === "string" ? refund.payment_intent : "";
    const dispute = refund.object === "dispute";
    if (dispute && id && !pi) {
      // No payment to look up: nothing of this store can be told from it, so it is read, and never holds the place back.
      return markRead(sid, id);
    }
    if (!id || !pi || !givesBack(refund)) return true;
    // Read before anything is marked (Codex Z on #2724; CX-123 rule 24): whether this row was handled, the payment's
    // pre-order and the pre-order itself, each in its exact shape. Unknown leaves the row unread and the read unsure,
    // and the next run asks again; nothing is marked read until it was handled.
    const looked = repliesFor(await redisPipeline([["SISMEMBER", seenKey(sid), id], ["GET", piKey(pi)]]), 2);
    const handled = countOf(looked?.[0]);
    const found = looked?.[1];
    if (!looked || handled === null || handled > 1 || (found !== null && typeof found !== "string")) return false;
    if (handled === 1) return true;
    const [foundSid, productId, session] = typeof found === "string" ? found.split("|") : [];
    if (foundSid === sid && productId && session) {
      // Under the hand-over's own giving mark (handOverPreorder): a hand-over that read this entry before the revoked
      // write and wrote `given` after it would undo it, the grant would stand, and this refund, marked read, would never
      // be read again (Claude 7, Redis race hunt). While a hand-over holds the mark, the row is not handled this run (a
      // refund Stripe finished goes on the list to try again, any other holds the anchor) and the next run takes back
      // what it gave.
      const value = claimValue();
      const claimed = await claimMark(giveKey(session), 300, value);
      if (claimed !== "ours") return false;
      try {
        const raw = repliesFor(await redisPipeline([["HGET", entriesKey(sid, productId), session]]), 1)?.[0];
        if (raw !== null && typeof raw !== "string") return false;
        const entry = parsePreorder(raw);
        if (entry && !entry.revoked) {
          if (entry.given) {
            // Only what this pre-order gave: a purchase of the same product given another way stays.
            const given = repliesFor(await redisPipeline([["HGET", importedKey(sid, entry.to), productId]]), 1)?.[0];
            if (given !== null && typeof given !== "string") return false;
            // No record: nothing of this pre-order is held as a purchase any more (null). A record that does not read,
            // or whose job is not text, is unknown, never "given another way" (rule 30, Claude 4 on #2781).
            let job = "";
            if (typeof given === "string") {
              let v: unknown;
              try {
                v = JSON.parse(given);
              } catch {
                v = undefined;
              }
              const named = v && typeof v === "object" && !Array.isArray(v) ? (v as { job?: unknown }).job : undefined;
              if (typeof named !== "string") return false;
              job = named;
            }
            if (readPreorderJob(job)?.checkout === session) {
              // The course first, then the purchase (Codex G on #2781; rule 30): a course removal that fails keeps the
              // purchase, so the next run takes both away again; taking a course away twice is harmless.
              try {
                await dropStart(entry.to, productId);
              } catch (error) {
                console.error("taking a refunded pre-order's course away failed; tried again next run", error);
                return false;
              }
              // Each write confirmed in its exact shape before the next (Codex Z, review 5794703899; CX-123 rule 24):
              // a write left unknown marks nothing taken back or read and keeps the anchor, so the next run does it again.
              const removed = repliesFor(await redisPipeline([["HDEL", importedKey(sid, entry.to), productId]]), 1);
              if (!oneWrite(removed?.[0])) return false;
            }
          }
          const saved = repliesFor(await redisPipeline([["HSET", entriesKey(sid, productId), session, JSON.stringify({ ...entry, revoked: now() } satisfies Preorder)], ...keep(sid, productId)]), 4);
          if (!saved || !oneWrite(saved[0]) || !kept3(saved.slice(1))) return false;
          revoked += 1;
        }
      } finally {
        await releaseMark(giveKey(session), value);
      }
    }
    // Marked read once handled: a run that stops halfway leaves it to the next, which does the same again.
    return markRead(sid, id);
  };

  /** One page of refunds in its exact shape (lib/stripe-list.ts), each row as refundRowKnown() reads it; null when the page itself could not be read. */
  const readPage = async (from: string): Promise<StripePage | null> => {
    const query = new URLSearchParams({ limit: "100", "created[gte]": String(since) });
    query.append("expand[]", "data.charge");
    if (from) query.set("starting_after", from);
    try {
      const raw = await onAccount("GET", account, `/refunds?${query}`);
      const latest = now() + 300;
      return readStripePage(raw, row => refundRowKnown(row) && (row.created as number) <= latest);
    } catch (error) {
      if (!(error instanceof StripeListUnreadable)) throw error;
      console.error("reading refunds for pre-orders: a page in another shape", error);
      return null;
    }
  };

  /**
   * Puts refunds Stripe finished whose work could not be done on the list to try again; true only when every one is
   * kept for sure. Only a refund that succeeded (reviews of #3302, Claude 6 and Claude 5 LEVE 1; the owner's decision 18
   * of 9 November 2026): the list tries a row again as finished, so a refund not final yet is never put on it.
   */
  const keepForLater = async (rows: Record<string, unknown>[]): Promise<boolean> => {
    const fields: string[] = [];
    for (const row of rows) {
      const { id, payment_intent: pi } = row;
      if (row.status !== "succeeded" || typeof id !== "string" || typeof pi !== "string" || !REFUND_ID.test(id) || !PAYMENT_ID.test(pi)) return false;
      fields.push(id, pi);
    }
    // Only rows not on the list yet count against its cap (Claude 5 on #3302): a page read again puts back rows already
    // there, which HLEN holds. Each already there is read in its exact shape (its payment), a new one as nil.
    const ids = fields.filter((_, i) => i % 2 === 0);
    const read = repliesFor(await redisPipeline([["HLEN", retryKey(sid)], ["HMGET", retryKey(sid), ...ids]]), 2);
    const counted = countOf(read?.[0]);
    const there = read?.[1];
    // Read slot by slot from the reply's own data (replyList; Codex X6 on #3302, LOW): a sparse reply would let every and
    // filter skip its holes and count too few new rows. Any text already there is a field HLEN counts, so the HSET below
    // puts the payment read from Stripe over it, a malformed one included (Codex X6, LOW), and it adds nothing to the
    // count; only nil is a new row.
    const slots = replyList(there);
    let fresh: number | null = slots && slots.length === ids.length ? 0 : null;
    for (const value of slots ?? []) {
      if (fresh === null) break;
      if (value === null) fresh += 1;
      else if (typeof value !== "string") fresh = null;
    }
    if (counted === null || fresh === null || counted + fresh > REFUND_RETRY_CAP) {
      console.error("reading refunds for pre-orders: the list to try again is full or unknown; the anchor waits at the rows");
      return false;
    }
    const kept = repliesFor(await redisPipeline([["HSET", retryKey(sid), ...fields], ["EXPIRE", retryKey(sid), KEPT_SECONDS]]), 2);
    const added = countOf(kept?.[0]);
    return added !== null && added <= rows.length && kept?.[1] === 1;
  };

  /**
   * A refund on the list read again from Stripe before anything is taken back (review of #3302, Claude 2 MEDIUM; the
   * owner's decision 18 of 9 November 2026): the list keeps which refund it was, never whether it still gives the money
   * back. Read in its exact shape (refundRowKnown, the same refund and payment): the row itself when it succeeded on a
   * charge refunded in full; "drop" when Stripe failed or canceled it, or its charge is not refunded in full (nothing
   * to take back); "keep" when it is not final yet, read in another shape, or Stripe could not be asked (nothing taken
   * back, read again next run).
   */
  const reread = async (id: string, pi: string): Promise<Record<string, unknown> | "drop" | "keep"> => {
    let row: Record<string, unknown>;
    try {
      row = await onAccount("GET", account, `/refunds/${id}?${new URLSearchParams([["expand[]", "charge"]])}`);
    } catch (error) {
      console.error("reading refunds for pre-orders: a row to try again could not be read again; kept", error);
      return "keep";
    }
    if (row.object !== "refund" || row.id !== id || row.payment_intent !== pi || !refundRowKnown(row)) return "keep";
    if (row.status === "failed" || row.status === "canceled") return "drop";
    const charge = row.charge as { refunded?: unknown } | null;
    if (row.status !== "succeeded" || !charge) return "keep";
    return charge.refunded === true ? row : "drop";
  };

  // The refunds Stripe finished whose work could not be done, first, at most PREORDER_REFUND_REREADS_PER_STORE a run
  // and at most REFUND_REREAD_MS of the run, in the order of their ids from the one after the last this store's runs
  // read (retryFromKey; focal review of #3302, MEDIUM: a place taken from the clock read the same rows on every run of
  // a store reached every ten minutes, and the refunds behind rows never handled stayed with the buyer): each read
  // again from Stripe and handled as the row Stripe sends only when it succeeded on a charge refunded in full; let go once handled, or once Stripe failed or canceled it or its
  // charge is not refunded in full, nothing taken back. A list read in another shape, or a row on it that is not a
  // refund and a payment, is left as it is and read again next run: never taken as empty or dropped.
  const retrying = repliesFor(await redisPipeline([["HGETALL", retryKey(sid)], ["GET", retryFromKey(sid)]]), 2);
  const flat = retrying ? stringList(retrying[0]) : null;
  if (!flat || flat.length % 2 !== 0) console.error("reading refunds for pre-orders: the list to try again was read in another shape; read again next run");
  else {
    const listed: [string, string][] = [];
    for (let i = 0; i < flat.length; i += 2) {
      if (REFUND_ID.test(flat[i]) && PAYMENT_ID.test(flat[i + 1])) listed.push([flat[i], flat[i + 1]]);
      else console.error("reading refunds for pre-orders: a row to try again in another shape; kept");
    }
    // In the order of their ids, whatever order the store keeps the list in; from the one after the last read.
    listed.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const from = retrying?.[1] ?? null;
    const place = typeof from === "string" && REFUND_ID.test(from) ? from : null;
    if (from !== null && place === null) console.error("reading refunds for pre-orders: the place on the list to try again was read in another shape; read from its first row");
    const past = place === null ? 0 : listed.findIndex(([id]) => id > place);
    const start = past < 0 ? 0 : past;
    const until = Math.min(deadline, Date.now() + REFUND_REREAD_MS);
    let last = "";
    let late = false;
    for (let k = 0; k < Math.min(listed.length, PREORDER_REFUND_REREADS_PER_STORE); k += 1) {
      if (Date.now() >= deadline) {
        late = true;
        break;
      }
      if (k > 0 && Date.now() >= until) break;
      const [id, pi] = listed[(start + k) % listed.length];
      last = id;
      const verdict = await reread(id, pi);
      if (verdict === "keep") continue;
      if (verdict !== "drop" && !(await handle(verdict))) continue;
      // Handled and marked read, or nothing to take back: one left on the list by a reply lost here is read again.
      const gone = repliesFor(await redisPipeline([["HDEL", retryKey(sid), id]]), 1);
      if (!oneWrite(gone?.[0])) console.error("reading refunds for pre-orders: letting go of a row was left unknown; read again next run");
    }
    // The place moves past every row read this run, kept or not, also when the deadline cut the run short. A write left
    // unknown reads the same rows again next run: never one skipped.
    if (last) {
      const moved = repliesFor(await redisPipeline([["SET", retryFromKey(sid), last, "EX", KEPT_SECONDS]]), 1);
      if (moved?.[0] !== "OK") console.error("reading refunds for pre-orders: the place on the list to try again was left unknown; read from it again next run");
    }
    if (late) return revoked;
  }

  if (!anchorKnown) {
    console.error("reading refunds for pre-orders: the anchor was read in another shape; only the list to try again was read this run");
    return revoked;
  }

  // A dispute closed as lost takes a pre-order back as a full refund does, whatever its amount (lib/refunds.ts, the
  // owner's rule of 4 November 2026; queue 388 [TB14]): read from Stripe's closing events, as lib/call-meetings.ts
  // does. A read that fails or does not reach the end keeps the place, so it is read again next run.
  const lost = await lostDisputesOrRetry(account, since, deadline, lostCursorKey("pre", sid));
  let unsure = !lost.complete;
  let lostNewest = 0;
  for (const row of lost.rows) {
    if (Date.now() >= deadline) return revoked;
    lostNewest = Math.max(lostNewest, typeof row.created === "number" ? row.created : 0);
    if (!(await handle(row))) unsure = true;
  }

  // Every page of the refunds since the anchor (CX-123 rule 24; r24 money inventory, item 1), newest first, read in
  // its exact shape. The pass moves past a page once every row on it was read and handled as far as it can be (kept in
  // passKey, a week); a refund Stripe finished whose work could not be done goes on the list to try again (retryKey),
  // any other row not handled or not readable holds the anchor, never the pass, and a page in another shape or a run
  // out of time leaves the pass on that page, read again next run. A run that resumes a pass
  // first reads the newest page, so a refund made meanwhile does not wait for the pass: what it reads there never
  // moves the pass or the anchor, and the next pass reads it again (each handled one stays handled).
  let pages = PREORDER_REFUND_PAGES_PER_STORE;
  if (after) {
    pages -= 1;
    const top = await readPage("");
    for (const refund of top?.rows ?? []) {
      if (Date.now() >= deadline) return revoked;
      await handle(refund);
    }
  }
  let ended = false;
  for (let page = 0; page < pages; page += 1) {
    if (Date.now() >= deadline) return revoked;
    const read = await readPage(after);
    if (!read) break;
    const failed: Record<string, unknown>[] = [];
    for (const refund of read.rows) {
      if (Date.now() >= deadline) return revoked;
      if (!(await handle(refund))) failed.push(refund);
    }
    // One row that cannot be handled, or that is not readable at all, never holds the pages behind it (reviews of
    // #3301, Claude 2 M1 and Claude 5; of #3302, Claude 5 MEDIUM 1): the pass goes on and the row is never marked read.
    // A refund Stripe finished goes on the list to try again, so the anchor need not wait for it. Any other row not
    // handled (a refund not final yet, or one the list could not keep for sure: full, or a reply left unknown) holds
    // the anchor at its time, as a refund Stripe had not finished does; a row not readable, whose time is not known,
    // keeps the anchor where it was. The next pass reads each again: never taken as refunded, never as not refunded,
    // never passed over.
    const finished = failed.filter((refund) => refund.status === "succeeded");
    const listed = finished.length > 0 && (await keepForLater(finished));
    for (const refund of failed) {
      if (listed && refund.status === "succeeded") continue;
      waiting = Math.min(waiting, typeof refund.created === "number" ? refund.created : since);
    }
    if (read.unreadable > 0) unread = true;
    // The page read and handled as far as it can be moves the pass, and what it read moves with it: its newest refund,
    // and the time the anchor waits at, however far the pass goes on (the pass skips no page; the anchor waits on it).
    for (const refund of read.rows) {
      newest = Math.max(newest, typeof refund.created === "number" ? refund.created : 0);
      const held = heldAt(refund);
      if (held !== null) waiting = Math.min(waiting, held);
    }
    if (!read.hasMore) {
      ended = true;
      break;
    }
    // The next page is read from the last row, or, when that row is not readable, from the last readable one, which
    // reads the rows after it again (never skipped). A page with no readable row at all has nothing to go on from:
    // the pass stays on it and the anchor where it was, so nothing behind it is passed over.
    const from = read.lastId ?? read.rows.at(-1)?.id ?? null;
    if (!from) {
      console.error("reading refunds for pre-orders: a page with no readable row; the pass stays on it");
      break;
    }
    after = from;
    // Either reply leaves a place that skips nothing: this page's last row, or the one kept before it (read again).
    await redisPipeline([["SET", passKey(sid), JSON.stringify(passNow()), "EX", REFUND_PASS_SECONDS]]);
  }
  // The lost disputes' place moves only once every one read was handled (lib/refunds.ts, confirmLostRead), and the
  // anchor with it: the closing events are read from the anchor, so it waits while they are not all read.
  if (!(await confirmLostRead(lost, seenKey(sid)))) unsure = true;
  else if (lost.complete && lost.resumed) newest = Math.min(newest, Math.max(lost.newest, since));
  // The anchor moves, and the pass is let go, only once the list was read to its end and every lost dispute handled.
  // A closing read in this run counts toward it only when this run began the pass: one that resumed it may have
  // passed refunds made since the pass began, which the next pass reads from the anchor.
  if (ended && !unsure) {
    // Never past a refund the pass read that Stripe had not finished, or that could not be handled: the next pass reads
    // it again from there. A pass that read a row not readable lets the pass go and keeps the anchor where it was.
    const anchor = Math.min(pass || (lost.complete && lost.resumed) ? newest : Math.max(newest, lostNewest), Math.max(waiting, since));
    const closed = repliesFor(await redisPipeline([...(unread ? [] : [["SET", anchorKey(sid), String(anchor)]]), ["DEL", passKey(sid)]]), unread ? 1 : 2);
    if (!closed) console.error("ending a pass over refunds for pre-orders was left unknown");
    // A row that keeps failing never holds the anchor in silence (Claude 5's LOW and Claude 6's LEVE on #3301): the
    // log says why the anchor did not move to the newest refund, each pass, so a row stuck for good is seen.
    if (unread) console.error("reading refunds for pre-orders: the pass read a row not readable; the anchor stays where it was and the row is read again next pass");
    else if (Number.isFinite(waiting) && Math.max(waiting, since) < newest) {
      console.error(`reading refunds for pre-orders: the anchor waits at ${Math.max(waiting, since)} for a refund not finished or not handled; read again next pass`);
    }
  }
  return revoked;
}
