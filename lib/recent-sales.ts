/**
 * A store's latest purchases, shown on its own pages while the creator has
 * this switched on (Store.recentSales, added 13 October 2026): what
 * ClickFunnels sells as a "recent activity" pop-up, with the one difference
 * that matters. Theirs can be fed whatever the page owner types in; this one
 * can only show a payment Stripe settled on the creator's own account.
 *
 * What makes it true:
 *
 *   - a purchase is written down here only from a settled, live-mode checkout
 *     of this store (lib/sale-events.ts), for one of its own products, paid
 *     with real money: never a test payment, a free copy, a trial, a booked
 *     call or a tip, and nothing the creator can type;
 *   - it is shown for RECENT_DAYS and then no more, with the time it really
 *     happened; nothing is repeated to fill the space, and with no purchase
 *     in that time nothing is shown at all;
 *   - a payment refunded in any part, as the creator's Stripe account says,
 *     is left out; and when Stripe cannot be asked, nothing is shown, because
 *     an unchecked line is a line that might not be true;
 *   - a product the creator has since hidden or removed is left out.
 *
 * What it never says: who bought. Not a name, not a city, not a picture. The
 * country the card was billed in, when Stripe has it, and nothing finer.
 *
 * Records, under the store's own stats id:
 *
 *   nl:recent:<statsId>        list  the latest KEPT purchases, newest first
 *   nl:recent:feed:<statsId>   what the pages show, worked out at most every FEED_SECONDS
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { onAccount } from "@/lib/stripe-account";
import { KIND, readListings } from "@/lib/catalog";
import { ERASING_KEY, erasingField, storeIdCommand, storeRef, type Store } from "@/lib/store";
import { RECENT_DAYS, type RecentSale, SHOWN } from "@/lib/recent-sales-rules";

/** How many are kept. */
const KEPT = 20;
/** How long the list the pages show is kept before it is worked out again. */
const FEED_SECONDS = 300;

const listKey = (statsId: string) => `nl:recent:${statsId}`;
const feedKey = (statsId: string) => `nl:recent:feed:${statsId}`;

/**
 * Keeps a public feed only while the store is still live and its erasure has not begun. ARGV[4] is the store's ref:
 * the store is live only while its id key still holds it, never only while the key exists (v2, the rule of
 * KEEP_SALE_IF_LIVE below and of lib/live-fence.ts store-cache-live:v3): moveAccount repoints the id key to the new
 * owner's ref, and an erasure begun after a move marks the new ref's field, so a feed built under the old ref would
 * pass an EXISTS and an HEXISTS of the old field, and stay FEED_SECONDS under the erased statsId.
 */
const KEEP_FEED_IF_LIVE = `-- marktmorgen:recent-feed-live:v2
if redis.call("GET", KEYS[1]) ~= ARGV[4] or redis.call("HEXISTS", KEYS[2], ARGV[1]) == 1 then return "gone" end
redis.call("SET", KEYS[3], ARGV[2], "EX", ARGV[3])
return 1`;

/**
 * Writes a purchase down only while the store is still live and its erasure has not begun (Codex L-20261120-0455):
 * a settled checkout being handled (lib/sale-events.ts awaits the product reads first) when the erasure removes
 * nl:recent:<statsId> must not write it back. KEYS[1] the store's id key, KEYS[2] the erasing marks, KEYS[3] the
 * purchase list, KEYS[4] the cached feed; ARGV[1] the store's erasing field, ARGV[2] the purchase, ARGV[3] the last
 * index kept, ARGV[4] the list's lifetime, ARGV[5] the store's ref. "gone", nothing written; 1, written. Billed 1 + 2
 * + the 4 writes it holds. The store is live only while its id key still holds its ref, never only while it exists
 * (v2; Claude 6 i51q adopting #4965, the rule of lib/live-fence.ts store-cache-live:v3): moveAccount repoints the id
 * key to the new owner's ref, and an erasure begun after a move marks the new ref's field, so a write read under the
 * old ref would pass an EXISTS and an HEXISTS of the old field.
 */
const KEEP_SALE_IF_LIVE = `-- marktmorgen:recent-sale-live:v2
if redis.call("GET", KEYS[1]) ~= ARGV[5] or redis.call("HEXISTS", KEYS[2], ARGV[1]) == 1 then return "gone" end
redis.call("LPUSH", KEYS[3], ARGV[2])
redis.call("LTRIM", KEYS[3], 0, ARGV[3])
redis.call("EXPIRE", KEYS[3], ARGV[4])
redis.call("DEL", KEYS[4])
return 1`;

/**
 * One purchase as it is kept: the product, when, the billing country, the payment and the Stripe account it was made
 * on. A purchase is shown only while that account is the store's connected one (#4709): its refunds are read there.
 */
type Kept = { p: string; at: number; c: string; pi: string; a: string };

/** What the pages' cached copy holds: the account its purchases were checked on, and the cards (#4709). */
type Feed = { a: string; s: RecentSale[] };

/** A checkout as Stripe returns it, with only what is read here. */
export type RecentRecord = {
  id?: unknown;
  mode?: unknown;
  created?: unknown;
  amount_total?: unknown;
  payment_intent?: unknown;
  metadata?: Record<string, string> | null;
  customer_details?: { address?: { country?: unknown } | null } | null;
};

/** The checkout's payment, whether Stripe sent its id or the payment itself. */
function intentOf(record: RecentRecord): string {
  const pi = record.payment_intent;
  const id = typeof pi === "string" ? pi : pi && typeof pi === "object" ? (pi as { id?: unknown }).id : "";
  return typeof id === "string" && /^pi_[A-Za-z0-9]{6,}$/.test(id) ? id : "";
}

/** Whether a settled checkout may be shown as a purchase: real money, live, one of the store's own products. */
export function showable(record: RecentRecord, now = Date.now()): boolean {
  const meta = record.metadata ?? {};
  return (
    typeof record.id === "string" &&
    record.id.startsWith("cs_live_") &&
    record.mode === "payment" &&
    typeof record.created === "number" && Number.isSafeInteger(record.created) && record.created > 0 && record.created <= Math.floor(now / 1000) &&
    typeof record.amount_total === "number" && Number.isSafeInteger(record.amount_total) &&
    record.amount_total > 0 &&
    intentOf(record) !== "" &&
    typeof meta.product === "string" &&
    meta.product.length > 0 &&
    meta.kind !== "call" &&
    meta.kind !== "tip"
  );
}

/** Writes a settled checkout down, when it may be shown. Called once a checkout (lib/sale-events.ts). */
export async function rememberSale(store: Pick<Store, "statsId" | "recentSales" | "stripeAccountId" | "sid" | "email" | "extra">, record: RecentRecord): Promise<void> {
  if (!store.recentSales || !store.statsId || !store.stripeAccountId || !isRedisConfigured() || !showable(record)) return;
  const country = record.customer_details?.address?.country;
  const kept: Kept = {
    p: (record.metadata ?? {}).product as string,
    at: record.created as number,
    c: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : "",
    pi: intentOf(record),
    a: store.stripeAccountId,
  };
  // The pages read it afresh (the feed deleted), so a purchase shows within the minute it is confirmed; all of it only
  // while the store is live (KEEP_SALE_IF_LIVE). A store gone or being erased gets nothing written, which is no error.
  await redisPipeline([[
    "EVAL", KEEP_SALE_IF_LIVE, 4,
    storeIdCommand(store.sid)[1], ERASING_KEY, listKey(store.statsId), feedKey(store.statsId),
    await erasingField(storeRef(store)), JSON.stringify(kept), KEPT - 1, (RECENT_DAYS + 1) * 86_400, storeRef(store),
  ]]);
}

function parseKept(raw: unknown): Kept | null {
  if (typeof raw !== "string") return null;
  try {
    const v = JSON.parse(raw) as Partial<Kept>;
    if (typeof v.p !== "string" || !v.p || typeof v.pi !== "string" || !/^pi_[A-Za-z0-9]{6,}$/.test(v.pi) ||
        typeof v.at !== "number" || !Number.isSafeInteger(v.at) || v.at <= 0) return null;
    // A purchase kept before the account was written down reads with none, and is never shown as any account's.
    return { p: v.p, at: v.at, c: typeof v.c === "string" ? v.c : "", pi: v.pi, a: typeof v.a === "string" ? v.a : "" };
  } catch {
    return null;
  }
}

/** The payments on the creator's account refunded in any part since `since`, or null when Stripe could not say. */
async function refundedSince(account: string, since: number): Promise<Set<string> | null> {
  try {
    const listed = await onAccount("GET", account, `/refunds?limit=100&created[gte]=${since}`);
    // Only an explicitly complete list proves that no refund was omitted.
    // More than the requested page, or unknown evidence, cannot certify a sale.
    if (!listed || listed.object !== "list" || !Array.isArray(listed.data) || listed.data.length > 100 || listed.has_more !== false) return null;
    const refunded = new Set<string>();
    for (const row of listed.data) {
      if (!row || typeof row !== "object" || Array.isArray(row)) return null;
      const refund = row as Record<string, unknown>;
      if (typeof refund.status !== "string" || !["pending", "requires_action", "succeeded", "failed", "canceled"].includes(refund.status) ||
          typeof refund.payment_intent !== "string" || !/^pi_[A-Za-z0-9]{6,}$/.test(refund.payment_intent)) return null;
      if (refund.status !== "failed" && refund.status !== "canceled") refunded.add(refund.payment_intent);
    }
    return refunded;
  } catch (error) {
    console.error("reading refunds for recent purchases failed", error);
    return null;
  }
}

/**
 * What the store's pages show: up to SHOWN purchases of the last RECENT_DAYS,
 * newest first, refunds and hidden products left out. Empty when the switch is
 * off, when there is nothing to show, and when it could not be checked.
 */
export async function recentSales(store: Store, now = Date.now()): Promise<RecentSale[]> {
  if (!store.recentSales || !store.statsId || !store.stripeAccountId || !isRedisConfigured()) return [];
  const statsId = store.statsId;
  try {
    const reply = await redisPipeline([
      ["GET", feedKey(statsId)],
      ["LRANGE", listKey(statsId), 0, KEPT - 1],
    ]);
    if (!Array.isArray(reply) || reply.length !== 2) return [];
    const [cached, list] = reply;
    if (cached !== null && typeof cached !== "string") return [];
    // A copy checked on another account, or kept before copies said which (an array), is worked out again (#4709).
    const copy = typeof cached === "string" ? (JSON.parse(cached) as Partial<Feed> | null) : null;
    if (copy?.a === store.stripeAccountId) {
      const read = copy.s;
      return Array.isArray(read) ? read.filter((s) => s && typeof s.product === "string" && typeof s.title === "string" && typeof s.country === "string" && Number.isSafeInteger(s.at) && s.at > 0 && s.at * 1000 >= now - RECENT_DAYS * 86_400_000 && s.at * 1000 <= now && store.catalog.items.some(item => item.id === s.product && (item.kind & KIND.hidden) === 0)).slice(0, SHOWN) : [];
    }
    const since = Math.floor(now / 1000) - RECENT_DAYS * 86_400;
    // Unknown evidence is not a confirmed empty feed: let the next visit recover.
    if (!Array.isArray(list) || list.length > KEPT) return [];
    const read = list.map(parseKept);
    if (read.some(k => k === null)) return [];
    // Only purchases made on the account connected now (#4709), newest first by their own time (#4743): the order
    // they were written in is not their order, since a sweep can write several at once, newest first.
    const kept = read
      .filter((k): k is Kept => k !== null && k.a === store.stripeAccountId && k.at >= since && k.at <= Math.floor(now / 1000))
      .sort((x, y) => y.at - x.at);
    let shown: RecentSale[] = [];
    if (kept.length) {
      const refunded = await refundedSince(store.stripeAccountId, Math.min(...kept.map((k) => k.at)));
      // Not cached: the next visit asks again rather than showing nothing for five minutes.
      if (!refunded) return [];
      const listings = new Map((await readListings(store, [...new Set(kept.map((k) => k.p))])).map((p) => [p.id, p]));
      shown = kept
        .filter((k) => !refunded.has(k.pi))
        .flatMap((k) => {
          const product = listings.get(k.p);
          return product && !product.hidden ? [{ product: product.id, title: product.title, at: k.at, country: k.c }] : [];
        })
        .slice(0, SHOWN);
    }
    const feed: Feed = { a: store.stripeAccountId, s: shown };
    const [saved] = await redisPipeline([["EVAL", KEEP_FEED_IF_LIVE, 3, storeIdCommand(store.sid)[1], ERASING_KEY, feedKey(statsId), await erasingField(storeRef(store)), JSON.stringify(feed), FEED_SECONDS, storeRef(store)]]);
    return saved === 1 ? shown : [];
  } catch (error) {
    console.error("reading recent purchases failed", error);
    return [];
  }
}

/** Everything kept here for a store that is being deleted. */
export async function forgetRecentSales(statsId: string | null): Promise<void> {
  if (!statsId || !isRedisConfigured()) return;
  // Two keys: only 0, 1 or 2 is a possible answer; anything else leaves the step unconfirmed (the closing walk,
  // which erases both families by the store's ids, still runs: lib/data-families.ts).
  const removed = countOf(repliesFor(await redisPipeline([["DEL", listKey(statsId), feedKey(statsId)]]), 1)?.[0]);
  if (removed === null || removed > 2) throw new UnknownReplyError("the deletion of a store's recent purchases");
}
