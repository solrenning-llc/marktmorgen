/**
 * A store's twelve months of money, read (426 [BX2] unit 2; docs/bx2-earnings-design.md).
 *
 * From the creator's own Stripe account: the store's paid checkouts and the
 * one-click extras after them, every paid invoice of its memberships and
 * payment plans but the first (`subscription_create`, which its checkout
 * already counted), and the refunds on the account; and the PayPal sales and
 * full refunds kept here as each was paid (lib/paypal-sales.ts). Stripe's
 * disputes are said not read, with the money given back (`reinstated`): the
 * design reads them only from their own balance transactions, whose shape is
 * not confirmed here, and never through DISPUTE_TAKES, which drops a dispute
 * once won and would rewrite a month already shown (docs/bx2-earnings-design.md,
 * "Units" 2). The same lists, paths and page caps as the sales reading
 * (lib/stats.ts, readSales), less the disputes, so one reading of the year is
 * within one SALES_READ_SHAPE (lib/read-ceilings.ts): 55 of its 58 Stripe
 * pages, 2,000 PayPal sales and PAYPAL_REFUNDS_READ refunds. It is one of the store's
 * HEAVY_READINGS_PER_DAY, taken before anything is read (keptReading), and the
 * months are kept as the fourth kind of reading, "earnings", so looking again
 * does not read again.
 *
 * Read here in their exact shape rather than through lib/stats.ts, whose
 * readers answer one `partial` for two lists together, read PayPal refunds
 * oldest first, and take an answer they cannot read as an empty list or a
 * zero: the months need, list by list, how far back each was read in full.
 * Every Stripe page goes through readStripePage (lib/stripe-list.ts), every
 * Redis reply through lib/redis-reply.ts. What each list says:
 *
 *   - read to its end: every month from the reading's start is known;
 *   - stopped at its cap, or at a record it cannot read: every record newer
 *     than where it stopped was read, so the months wholly after it are known
 *     (`reachedBack`) and the rest unknown, never a lower amount; every list,
 *     the paid invoices included, is dated by the date it is listed by;
 *   - answered in another shape, out of order, with an id twice, or failed:
 *     unread, and every month of its source unknown.
 *
 * A refund is taken off in the month it was made whether it went through, is
 * on its way or failed later: its money left the balance then, and a failure
 * gives it back later (`reinstated`, said not read), so a month shown is never
 * rewritten by a pending refund failing (Codex N1 on #3022). One waiting on
 * the buyer or of a status not documented is a record not understood.
 *
 * Paid invoices are dated by when their invoice was made (`created`), as
 * readRenewals does, the date Stripe lists them by (Claude 3 on #3022): no
 * bound on how late an invoice is paid is proved (Stripe's retries can run
 * past four weeks, and lib/card-update.ts pays an old open invoice whenever
 * the card is updated), so dated by payment no month could be proved to hold
 * every renewal paid in it. Listed by their own date, the list proves every
 * month after where it stopped, like the others, and only paid ones are listed
 * (`status=paid`, as readRenewals), so void, open or draft invoices never use
 * up its pages. A month's renewals are those whose invoice was made in it and
 * paid by the reading's time; the page says so. Every record carries its provider's id (`stripe:…`, `paypal:…`), and
 * the reading's time is taken once every list was read, so a record made while
 * it ran is money so far. Nothing here ranks or rates the creator by revenue
 * (561 [NE1]).
 */
import { type Earnings, type ListReading, type MoneyEvent, type MoneyKind, type ProviderReading, earningsByMonth, readingSince } from "@/lib/earnings-by-month";
import { PAYPAL_REFUNDS_READ, paidKey, refundedKey, salesKey } from "@/lib/paypal-sales";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, repliesFor, stringList } from "@/lib/redis-reply";
import { readsSales } from "@/lib/stats";
import { type Store, saleHandles } from "@/lib/store";
import { HANDLE_PATTERN } from "@/lib/store-handle-pattern";
import { keyFor, onAccount } from "@/lib/stripe-account";
import { STRIPE_LIST_VERSION, StripeListUnreadable, ownField, plainObject, readStripePage } from "@/lib/stripe-list";
import { type Kept, NotRead, keptReading } from "@/lib/store-readings";

/** Pages of a hundred each Stripe list is read for: those of the sales reading (lib/stats.ts, readSales), less its 3 of disputes (said not read): 55 in all. */
export const EARNINGS_STRIPE_PAGES = { checkouts: 20, extras: 20, invoices: 10, refunds: 5 } as const;
/** PayPal sales read at most: those of the sales reading (readPaidSales(store, since, 20)). */
export const EARNINGS_PAYPAL_SALES = 20 * 100;
/** PayPal full refunds read at most. */
export const EARNINGS_PAYPAL_REFUNDS = PAYPAL_REFUNDS_READ;

const ID = /^[A-Za-z0-9_]{3,255}$/;
const CURRENCY = /^[A-Za-z]{3}$/;
// A documented non-money state may be excluded; an unknown state cannot prove the record is not money.
const CHECKOUT_STATUSES = new Set(["open", "complete", "expired"]);
const CHECKOUT_PAYMENT_STATUSES = new Set(["paid", "unpaid", "no_payment_required"]);
const INTENT_STATUSES = new Set(["requires_payment_method", "requires_confirmation", "requires_action", "processing", "requires_capture", "canceled", "succeeded"]);
const INVOICE_STATUSES = new Set(["draft", "open", "paid", "uncollectible", "void"]);

/** A whole count of seconds after 1970, or null. */
const seconds = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null);

/** What a row is: money of the store's (an event), not the store's or not money ("skip"), or not readable (null). */
type Taken = MoneyEvent | "skip" | null;

/** An amount of a row in the smallest unit, its currency and when it was made; null when any of them cannot be read. */
function money(row: Record<string, unknown>, field: string, at: number): MoneyEvent | null {
  const cents = ownField(row, field);
  const currency = ownField(row, "currency");
  const id = ownField(row, "id");
  if (typeof cents !== "number" || !Number.isSafeInteger(cents) || cents < 0) return null;
  if (typeof currency !== "string" || !CURRENCY.test(currency) || typeof id !== "string") return null;
  return { id: `stripe:${id}`, at: at * 1000, cents, currency: currency.toLowerCase() };
}

/** The row's metadata, a plain object of its own, or null. */
const metadataOf = (row: Record<string, unknown>): Record<string, unknown> | null => {
  const meta = ownField(row, "metadata");
  return plainObject(meta) ? meta : null;
};

/** The subscription's metadata an invoice carries, where either API version keeps it; null when neither has one. */
function invoiceMetadata(row: Record<string, unknown>): Record<string, unknown> | null {
  const parent = ownField(row, "parent");
  const newer = plainObject(parent) ? ownField(parent, "subscription_details") : undefined;
  const older = ownField(row, "subscription_details");
  for (const details of [newer, older]) {
    const meta = plainObject(details) ? ownField(details, "metadata") : undefined;
    if (plainObject(meta)) return meta;
  }
  return null;
}

/** How each Stripe list's rows are read for the store. */
function takers(store: Store): Record<keyof typeof EARNINGS_STRIPE_PAGES, (row: Record<string, unknown>, created: number) => Taken> {
  const handles = saleHandles(store);
  // Whose money a row is, as the refunds below read it (Codex G-20261121-0428): true for a handle this store owns, its
  // old ones included; false for a well-formed handle, another store's; null (unknown, the month and every older one
  // not reached) for a name present but in a shape no handle has: it cannot prove the money is another store's, and
  // leaving it out would show the month with less than the store took, zero included. A row naming no store at all is
  // `absent`: every checkout and subscription Marktmorgen makes writes metadata[store], so a checkout or an invoice
  // without it is a sale made outside it on the creator's account (a Payment Link, a renewal of the platform the
  // creator moved from), skipped, never hiding its month and every older one (#5196 triple audit, coordinator 090d).
  // So is one whose name no handle has and that carries neither a product nor a kind, one of which Marktmorgen always
  // writes beside it: another tool's own label ("My Shop").
  const ours = (meta: Record<string, unknown>, absent: false | null): boolean | null => {
    const owner = ownField(meta, "store");
    if (owner === undefined) return absent;
    if (typeof owner === "string" && handles.has(owner)) return true;
    return typeof owner === "string" && HANDLE_PATTERN.test(owner) ? false : ownField(meta, "product") === undefined && ownField(meta, "kind") === undefined ? absent : null;
  };
  const text = (row: Record<string, unknown>, field: string): string | null => {
    const value = ownField(row, field);
    return typeof value === "string" ? value : null;
  };
  return {
    // A checkout this store opened that was paid: what the buyer paid, after any code, before fees or refunds.
    checkouts: (row, created) => {
      if (ownField(row, "object") !== "checkout.session") return null;
      const meta = metadataOf(row);
      const status = text(row, "status");
      const paid = text(row, "payment_status");
      if (!meta || status === null || paid === null || !CHECKOUT_STATUSES.has(status) || !CHECKOUT_PAYMENT_STATUSES.has(paid)) return null;
      if (status !== "complete" || paid !== "paid") return "skip";
      const owned = ours(meta, false);
      if (owned === null) return null;
      if (!owned) return "skip";
      return money(row, "amount_total", created);
    },
    // A product taken in one click after paying: a payment of its own.
    extras: (row, created) => {
      if (ownField(row, "object") !== "payment_intent") return null;
      const meta = metadataOf(row);
      const status = text(row, "status");
      if (!meta || status === null || !INTENT_STATUSES.has(status)) return null;
      if (ownField(meta, "kind") !== "upsell" || status !== "succeeded") return "skip";
      // A one-click extra naming no store stays unknown: it is a payment the store's own flow makes.
      const owned = ours(meta, null);
      if (owned === null) return null;
      if (!owned) return "skip";
      return money(row, "amount", created);
    },
    // Every paid invoice of the store's memberships and payment plans but the first, whose payment the checkout
    // already counted (renewals, a switch charged at once, any other reason), dated by when the invoice was made.
    invoices: (row, created) => {
      if (ownField(row, "object") !== "invoice") return null;
      const status = text(row, "status");
      const reason = text(row, "billing_reason");
      if (status === null || reason === null || !INVOICE_STATUSES.has(status)) return null;
      if (status !== "paid" || reason === "subscription_create") return "skip";
      // An invoice of no subscription (one the creator sent by hand, or a quote's): not a membership's.
      const parent = ownField(row, "parent");
      if (parent === null || (plainObject(parent) && typeof ownField(parent, "type") === "string" && ownField(parent, "type") !== "subscription_details")) return "skip";
      const meta = invoiceMetadata(row);
      if (!meta) return null;
      const owned = ours(meta, false);
      if (owned === null) return null;
      if (!owned) return "skip";
      // Dated by its invoice, as readRenewals (Claude 3 on #3022): when it was paid has no proved bound.
      const event = money(row, "amount_paid", created);
      return event && event.cents === 0 ? "skip" : event;
    },
    // A refund on the account whose money left the balance when it was made: gone through, on its way, or failed
    // later. A failed one stays in the month it was made, so a month shown is never rewritten when a pending refund
    // fails (Codex N1's MEDIUM on #3022); the money given back then is `reinstated`, said not read. A canceled one
    // (only a refund waiting on the buyer can be) never took money: nothing. One waiting on the buyer
    // (`requires_action`) may yet go out, and a status not documented is not understood: unknown, never skipped.
    //
    // Whose refund it is (Codex T's LEVE on #3022): the account may sell for more than one store, so a refund is this
    // store's only when its payment, listed expanded, names one of this store's handles in its metadata, as a checkout
    // of the store writes it (payment_intent_data[metadata][store]). Another store's is skipped. A payment not
    // expanded, of another object, or naming no store (a membership's renewal, whose payment carries none) is
    // unknown: the month is never shown with a smaller exact net than the store had.
    refunds: (row, created) => {
      if (ownField(row, "object") !== "refund") return null;
      const status = text(row, "status");
      if (status === "canceled") return "skip";
      if (status !== "succeeded" && status !== "pending" && status !== "failed") return null;
      const intent = ownField(row, "payment_intent");
      if (!plainObject(intent) || ownField(intent, "object") !== "payment_intent") return null;
      const meta = metadataOf(intent);
      const owner = meta ? ownField(meta, "store") : undefined;
      if (typeof owner !== "string") return null;
      // Keep every identifier this store already owns, including archived ones.
      if (handles.has(owner)) return money(row, "amount", created);
      // An unreadable identifier cannot prove this is another store's refund.
      return HANDLE_PATTERN.test(owner) ? "skip" : null;
    },
  };
}

/**
 * One Stripe list since `sinceSec`, newest first, at most `pages` pages of a
 * hundred, in the version its shapes are read in; `filter` narrows it on
 * Stripe's side ("&status=paid"), so rows that are never money do not use up
 * its pages. Throws, so the list is unread, for a page in another shape, an id
 * twice or rows out of order.
 */
async function stripeList(account: string, path: string, kind: MoneyKind, sinceSec: number, pages: number, take: (row: Record<string, unknown>, created: number) => Taken, filter = ""): Promise<ListReading> {
  const events: MoneyEvent[] = [];
  const seen = new Set<string>();
  const since = sinceSec * 1000;
  const stopped = (back: number | null): ListReading => ({ kind, events, since, complete: false, reachedBack: back === null ? null : back * 1000 });
  let after = "";
  let last: number | null = null;
  for (let page = 0; page < pages; page += 1) {
    const answer = await onAccount("GET", account, `${path}?limit=100${filter}&created[gte]=${sinceSec}${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`, undefined, STRIPE_LIST_VERSION);
    if (!plainObject(answer) || ownField(answer, "object") !== "list") throw new StripeListUnreadable("earnings page is not a list object");
    // The page's own shape (a plain object, data a list, has_more true or false), or it throws.
    const { hasMore, lastId } = readStripePage(answer);
    const data = ownField(answer, "data") as unknown[];
    for (let i = 0; i < data.length; i += 1) {
      const slot = Object.getOwnPropertyDescriptor(data, String(i));
      const row: unknown = slot && Object.hasOwn(slot, "value") ? slot.value : undefined;
      const created = plainObject(row) ? seconds(ownField(row, "created")) : null;
      const id = plainObject(row) ? ownField(row, "id") : undefined;
      if (created !== null && last !== null && created > last) throw new Error(`Stripe listed ${path} out of order`);
      if (typeof id === "string" && seen.has(id)) throw new Error(`Stripe listed a row of ${path} twice`);
      const taken = plainObject(row) && created !== null && typeof id === "string" && ID.test(id) ? take(row, created) : null;
      // A row that cannot be read: every row newer than it was read, nothing older is known.
      if (taken === null) return stopped(created ?? last);
      seen.add(id as string);
      last = created;
      if (taken !== "skip") events.push(taken);
    }
    if (!hasMore) return { kind, events, since, complete: true, reachedBack: null };
    if (!data.length || lastId === null) return stopped(last);
    after = lastId;
  }
  return stopped(last);
}

/** The store's PayPal records kept under `key` since `sinceSec`, newest first, at most `cap`: two commands, a range and one read. */
async function payPalList(statsId: string, key: string, kind: "sale" | "refund", sinceSec: number, cap: number): Promise<ListReading> {
  const since = sinceSec * 1000;
  const ranged = repliesFor(await redisPipeline([["ZREVRANGEBYSCORE", key, "+inf", String(sinceSec), "WITHSCORES", "LIMIT", "0", String(cap + 1)]]), 1);
  const flat = ranged ? stringList(ranged[0]) : null;
  if (!flat || flat.length % 2 !== 0) throw new UnknownReplyError("a PayPal list");
  const listed: { order: string; at: number }[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    const at = Number(flat[i + 1]);
    if (!flat[i] || !Number.isSafeInteger(at) || at < sinceSec || (listed.length && at > listed[listed.length - 1].at)) throw new UnknownReplyError("a PayPal list");
    listed.push({ order: flat[i], at });
  }
  const capped = listed.length > cap;
  const read = listed.slice(0, cap);
  const events: MoneyEvent[] = [];
  if (!read.length) return { kind, events, since, complete: true, reachedBack: null };
  const got = repliesFor(await redisPipeline([["MGET", ...read.map((entry) => paidKey(entry.order))]]), 1);
  const records = got ? repliesFor(got[0], read.length) : null;
  if (!records) throw new UnknownReplyError("PayPal's records");
  for (let i = 0; i < read.length; i += 1) {
    const { order, at } = read[i];
    let paid: unknown = null;
    try {
      paid = typeof records[i] === "string" ? JSON.parse(records[i] as string) : null;
    } catch {
      paid = null;
    }
    const cents = plainObject(paid) ? ownField(paid, "cents") : undefined;
    const currency = plainObject(paid) ? ownField(paid, "currency") : undefined;
    const readable =
      plainObject(paid) && ownField(paid, "store") === statsId && ownField(paid, "order") === order
      && (kind === "refund" || ownField(paid, "at") === at)
      && typeof cents === "number" && Number.isSafeInteger(cents) && cents >= 0 && typeof currency === "string" && CURRENCY.test(currency);
    // A record gone or not understood: every record newer than it was read, nothing older is known.
    if (!readable) return { kind, events, since, complete: false, reachedBack: at * 1000 };
    events.push({ id: `paypal:${kind}:${order}`, at: at * 1000, cents: cents as number, currency: (currency as string).toLowerCase() });
  }
  return { kind, events, since, complete: !capped, reachedBack: capped ? read[read.length - 1].at * 1000 : null };
}

/** A list that failed, said as unread. */
const unread = (kind: MoneyKind) => (error: unknown): ListReading => {
  console.error(`reading a store's ${kind} list for its earnings failed`, error);
  return { kind, unread: true };
};

/**
 * Every list of the store's money from `since` (ms): Stripe's four, when it
 * has an account, with its disputes and money given back said not read; and
 * PayPal's two, when it sells or sold through PayPal (or PayPal could not be
 * read, so it may have), with its disputes said not read. Each list read side
 * by side.
 */
export async function readEarningsLists(store: Store, since: number): Promise<ProviderReading[]> {
  const sinceSec = Math.floor(since / 1000);
  const providers: ProviderReading[] = [];
  const stripe = (async (): Promise<ProviderReading | null> => {
    const account = store.stripeAccountId;
    if (!account) return null;
    const take = takers(store);
    const p = EARNINGS_STRIPE_PAGES;
    const lists = await Promise.all([
      stripeList(account, "/checkout/sessions", "sale", sinceSec, p.checkouts, take.checkouts).catch(unread("sale")),
      stripeList(account, "/payment_intents", "sale", sinceSec, p.extras, take.extras).catch(unread("sale")),
      // Only paid invoices are listed (as readRenewals): void, open or draft ones never use up its pages (review of #3022).
      stripeList(account, "/invoices", "renewal", sinceSec, p.invoices, take.invoices, "&status=paid").catch(unread("renewal")),
      // Each refund with its payment, to read which store sold it (Codex T on #3022); the same pages, larger rows.
      stripeList(account, "/refunds", "refund", sinceSec, p.refunds, take.refunds, "&expand[]=data.payment_intent").catch(unread("refund")),
    ]);
    // Disputes are read only from their own balance transactions, not confirmed here; money given back goes with them.
    return { source: "stripe", lists, notRead: ["dispute", "reinstated"] };
  })();
  const paypal = (async (): Promise<ProviderReading | null> => {
    if (!store.statsId || !isRedisConfigured()) return null;
    const statsId = store.statsId;
    const lists = await Promise.all([
      payPalList(statsId, salesKey(statsId), "sale", sinceSec, EARNINGS_PAYPAL_SALES).catch(unread("sale")),
      payPalList(statsId, refundedKey(statsId), "refund", sinceSec, EARNINGS_PAYPAL_REFUNDS).catch(unread("refund")),
    ]);
    const anything = lists.some((list) => "unread" in list || list.events.length > 0 || !list.complete);
    // PayPal disputes are not read anywhere in the product: said on every PayPal month.
    return store.paypalSeller || anything ? { source: "paypal", lists, notRead: ["dispute"] } : null;
  })();
  for (const provider of await Promise.all([stripe, paypal])) if (provider) providers.push(provider);
  return providers;
}

/**
 * The store's twelve months in `timeZone`, kept: the kept copy while it is
 * fresh (unless `fresh`), otherwise read again when the day has a heavy
 * reading left, counted before Stripe or PayPal is read; otherwise the last
 * copy, stale, or ReadingsUsed with none (lib/store-readings.ts). A copy kept
 * in another zone is not this zone's months, fresh or stale: it is taken as
 * none (review of #3022). A store with
 * neither Stripe, a PayPal seller nor a place where PayPal sales are kept
 * reads nothing and spends nothing; one that turned PayPal off still reads
 * the PayPal sales it made. null for an
 * unknown time zone or a store with no counts. Entries typed by the creator
 * are not built (unit 3): none are given.
 */
export async function readEarningsYear(store: Store, timeZone: string, now = Date.now(), fresh = false): Promise<Kept<Earnings | null> | null> {
  const since = readingSince(now, timeZone);
  if (!Number.isFinite(since)) return null;
  // Nothing to read only with neither Stripe nor a place where PayPal sales are kept: a store that turned PayPal off
  // still has the sales it made through it here, read as a heavy reading like any other (Claude 1's MEDIUM on #3022).
  if (!readsSales(store) && !store.statsId) return { value: earningsByMonth({ at: now, timeZone, providers: [], manual: [] }), at: now, stale: false };
  return keptReading(store, "earnings", async () => {
    // Selling not configured on our side: nothing is called, so the reading's unit is given back (inbox C4-53).
    if (store.stripeAccountId && !keyFor(store.stripeAccountId)) throw new NotRead("selling is not configured");
    const started = Date.now();
    const providers = await readEarningsLists(store, since);
    // Nothing could be read at all: a failed reading (the last copy is shown), not twelve unknown months kept a day.
    if (providers.length && providers.every((p) => p.lists.every((list) => "unread" in list))) throw new Error("no list of the store's money could be read");
    // The reading's time, taken once every list was read: a record made while it ran is money so far, not after it.
    return earningsByMonth({ at: now + Math.max(0, Date.now() - started), timeZone, providers, manual: [] });
  }, now, fresh, undefined, (value) => plainObject(value) && ownField(value, "timeZone") === timeZone);
}
