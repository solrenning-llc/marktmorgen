/**
 * A plan paid for a store that is already closing (queue item 307 [EC1],
 * held to item 569 [NC1]: no wrong charge reaches a customer, and nothing
 * needs a person to put it right).
 *
 * A plan checkout opened before a store's closing day can still be finished
 * on it. From the start of that day the store is being removed and its
 * members' memberships have ended, so a plan paid then would be paid for and
 * never given. So, wherever a plan subscription comes to light while its
 * store is in its closing day (FINAL_INDEX) or after it was removed
 * (the way back from Stripe, the daily sync, the closing job itself):
 *
 *   - it is put in line here (UNDO_KEY) before anything else is done, so a
 *     step that fails is tried again on every later run, never dropped;
 *   - the subscription is ended at once (no final bill, no proration);
 *   - its unpaid invoices are voided and its drafts told never to advance;
 *   - every payment made for it since the closing day began is refunded in
 *     full, on any invoice that holds money (one paid in parts stays open or
 *     is marked uncollectible, and a paid one can be paid in several
 *     payments). The refund's idempotency key is the invoice (and, for one
 *     paid in parts, the payment) and the number of refunds of that charge
 *     that have failed, so a retry of any caller
 *     never refunds twice, and a refund the bank turned down is made again;
 *   - the creator is told, once, that the store had already closed and the
 *     payment was returned;
 *   - only then is it marked settled, its address and name dropped; it is
 *     looked at again on each run for DONE_KEEP_DAYS (a refund the bank
 *     sends back is made again, the creator not told twice), then taken out.
 *
 * When the day starts, the open plan checkouts of the store are expired
 * (POST /v1/checkout/sessions/:id/expire, which only an `open` session
 * takes), so most of these never happen; and a store whose records are gone
 * is still known for SHUT_DAYS by a mark of its hashed address (SHUT_PREFIX).
 *
 *   nl:closing:undo           field a plan subscription, value its Undo: the
 *                             company's; once settled only its dates are
 *                             kept, and taken out DONE_KEEP_DAYS later
 *   nl:closing:shut:<hash>    the closing day's start for a store's address
 *                             (hashed), expiring by itself after SHUT_DAYS
 */
import { createHash } from "node:crypto";
import { BillingError, type StartedSubscription, isBillingConfigured, onPlatform, ownedBy, startedFromObservedSubscription } from "@/lib/billing";
import { PAYABLE_STATUSES, voidPlanInvoice } from "@/lib/plan-invoice-void";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { SUPPORT_EMAIL } from "@/lib/creator-research";
import { EMAIL_PATTERN, normaliseEmail } from "@/lib/auth";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { CUSTOMER_PATTERN, erasingSince, SUBSCRIPTION_PATTERN, type Store, saleHandles, storeRef } from "@/lib/store";
import { FINAL_INDEX, finalScoreOf } from "@/lib/closing-holds";
import { UnknownReplyError, repliesFor } from "@/lib/redis-reply";
import { formatMoney } from "@/lib/money";
import { STRIPE_LIST_VERSION, StripeListUnreadable, ownField, plainObject, readStripePage } from "@/lib/stripe-list";

export const UNDO_KEY = "nl:closing:undo";
const SHUT_PREFIX = "nl:closing:shut:";
/** How long a closed store's address is still known after its last closing run: past any checkout it had open (Stripe keeps one at most a day) and the daily sync after it. */
export const SHUT_DAYS = 30;
/**
 * How long a plan checkout opened for a store in its closing period lasts:
 * the shortest Stripe allows ("anywhere from 30 minutes to 24 hours after
 * Checkout Session creation", docs.stripe.com/api/checkout/sessions/create,
 * expires_at, read 30/10/2026), and a minute more so a clock a little
 * ahead of Stripe's is never refused.
 */
export const CLOSING_CHECKOUT_SECONDS = 31 * 60;

/**
 * The last moment a plan can be started to keep a store whose closing day
 * is `day` (ms): a checkout opened then has expired a minute before the day
 * begins, so none can be paid on it. Started again before then, the store
 * stays (the owner's decision of 30/10/2026, 18h16: starting again saves it).
 */
export function lastPlanMoment(day: number): number {
  return day - CLOSING_CHECKOUT_SECONDS * 1000 - 60_000;
}

/** The API version these reads are made at: a paid invoice names its `payment_intent` there. */
const AT = "2024-06-20";
const SESSION = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;
const OBJECT_ID = /^[a-z]{2,4}_[A-Za-z0-9]{6,128}$/;

/**
 * Every row of one Stripe list on our account, each page read in its exact
 * shape (CX-123 rule 24, lib/stripe-list.ts). A page in another shape, a row
 * that cannot be read, or more pages than `pages` throws StripeListUnreadable:
 * what the list holds is then not known, and the caller keeps its step for the
 * next run instead of taking it as none.
 */
async function allRows(path: string, query: URLSearchParams, legible: (row: Record<string, unknown>) => boolean, pages: number, idPattern?: RegExp, version = AT): Promise<Record<string, unknown>[]> {
  const rows: Record<string, unknown>[] = [];
  for (let page = 0; page < pages; page += 1) {
    const read = readStripePage(await onPlatform("GET", `${path}?${query}`, undefined, { version }), legible, idPattern);
    if (read.unreadable > 0) throw new StripeListUnreadable(`${read.unreadable} rows of ${path} could not be read`);
    rows.push(...read.rows);
    if (!read.hasMore) return rows;
    if (!read.lastId) throw new StripeListUnreadable(`${path} has more pages and no row to read them from`);
    query.set("starting_after", read.lastId);
  }
  throw new StripeListUnreadable(`${path} has more than ${pages} pages`);
}

const textField = (row: Record<string, unknown>, name: string) => typeof ownField(row, name) === "string";
const wholeAtLeast = (value: unknown, least: number): value is number => Number.isSafeInteger(value) && (value as number) >= least;
/** Every status Stripe gives an invoice: another one is not known, never taken as "no payment". */
const INVOICE_STATUSES: ReadonlySet<unknown> = new Set(["draft", "open", "paid", "uncollectible", "void"]);
/** Every status Stripe gives a refund: another one is not known, never taken as "no refund". */
const REFUND_STATUSES: ReadonlySet<unknown> = new Set(["pending", "requires_action", "succeeded", "failed", "canceled"]);
/**
 * An invoice row of this subscription (rule 30), read in its exact shape (CX-123 rule 24): its status, one of Stripe's own; its `amount_paid`, a whole
 * number whatever the status (Stripe lets an invoice be paid in parts, and money then sits on an `open` one, or on one
 * marked `uncollectible`: docs.stripe.com/invoicing/partial-payments, read 08/11/2026); and for one that holds money
 * (paid, or any status with `amount_paid` above zero) every field a refund is decided by. One that does not read is
 * never taken as "no payment".
 */
const invoiceKnown = (subscription: string) => (row: Record<string, unknown>) => {
  // This plan's own invoice (rule 30): a row of another subscription in the reply is not this list, so the whole list
  // is not known, and nothing of it is refunded, voided or written to the creator about.
  if (ownField(row, "subscription") !== subscription) return false;
  const status = ownField(row, "status");
  if (!INVOICE_STATUSES.has(status)) return false;
  const amountPaid = ownField(row, "amount_paid");
  if (!wholeAtLeast(amountPaid, 0)) return false;
  if (status !== "paid" && amountPaid === 0) return true;
  const transitions = ownField(row, "status_transitions");
  if (!plainObject(transitions)) return false;
  const paidAt = ownField(transitions, "paid_at");
  const intent = ownField(row, "payment_intent");
  // Only a paid invoice's own `payment_intent` is ever refunded on; another's payments are read from its list.
  return wholeAtLeast(ownField(row, "created"), 1) && (paidAt === null || wholeAtLeast(paidAt, 1)) && (status !== "paid" || intent === null || typeof intent === "string");
};
/** Every status Stripe gives an invoice payment: another one is not known, never taken as "not paid". */
const INVOICE_PAYMENT_STATUSES: ReadonlySet<unknown> = new Set(["open", "paid", "canceled"]);
const INVOICE_PAYMENT_ID = /^inpay_[A-Za-z0-9]{6,128}$/;
/**
 * One payment of this invoice read in its exact shape: this invoice's, its status one of Stripe's, and a paid one with
 * its amount, its time and the payment intent that can be refunded. A paid one of another kind (a charge, a payment
 * record) cannot be refunded here, so it does not read and the plan is kept in line.
 */
const invoicePaymentKnown = (invoiceId: string) => (row: Record<string, unknown>) => {
  const status = ownField(row, "status");
  if (ownField(row, "invoice") !== invoiceId || !INVOICE_PAYMENT_STATUSES.has(status)) return false;
  if (status !== "paid") return true;
  const transitions = ownField(row, "status_transitions");
  const payment = ownField(row, "payment");
  if (!plainObject(transitions) || !plainObject(payment)) return false;
  const intent = ownField(payment, "payment_intent");
  return wholeAtLeast(ownField(row, "amount_paid"), 1) && wholeAtLeast(ownField(transitions, "paid_at"), 1) && ownField(payment, "type") === "payment_intent" && typeof intent === "string" && OBJECT_ID.test(intent);
};

/**
 * The payments that paid an invoice, from Stripe's own list of them (GET /v1/invoice_payments, `invoice` filter: "List
 * all payments for an invoice"), read in full at STRIPE_LIST_VERSION, where the list exists. `paid` adds up to at least
 * the invoice's `amount_paid`, or it throws: money not found is never taken as none. `pending`: a payment of it is
 * still open, so more may yet be taken. Stripe's own default payment (`is_default` true), which it opens when the
 * invoice is finalized and keeps for exactly the invoice's `amount_remaining`, is not one: with the plan ended it never
 * resolves, so it would hold the plan in line for good, the creator never told and the entry kept with their address
 * (#5285 row #3274, the LEVE of 6727386237). A payment taken on it later is still read and given back while the entry
 * is looked at again (DONE_KEEP_DAYS). Any other open payment, or a default one for another amount, still holds.
 */
async function paidParts(invoiceId: string, amountPaid: number, amountRemaining: unknown): Promise<{ paid: { intent: string; paidAt: number }[]; pending: boolean }> {
  const rows = await allRows("/invoice_payments", new URLSearchParams({ invoice: invoiceId, limit: "100" }), invoicePaymentKnown(invoiceId), 5, INVOICE_PAYMENT_ID, STRIPE_LIST_VERSION);
  const paid = rows.filter((row) => row.status === "paid");
  const sum = paid.reduce((total, row) => total + (row.amount_paid as number), 0);
  if (sum < amountPaid) throw new Error(`the payments of ${invoiceId} add up to less than it was paid`);
  // One entry per payment intent, at its latest payment: a charge is given back once, and counted once in the letter.
  const byIntent = new Map<string, number>();
  for (const row of paid) {
    const intent = (row.payment as { payment_intent: string }).payment_intent;
    byIntent.set(intent, Math.max(byIntent.get(intent) ?? 0, (row.status_transitions as { paid_at: number }).paid_at));
  }
  const stripesOwnRest = (row: Record<string, unknown>) =>
    ownField(row, "is_default") === true && wholeAtLeast(amountRemaining, 1) && ownField(row, "amount_requested") === amountRemaining;
  return { paid: [...byIntent].map(([intent, paidAt]) => ({ intent, paidAt })), pending: rows.some((row) => row.status === "open" && !stripesOwnRest(row)) };
}
const metadataKnown = (row: Record<string, unknown>) => {
  const meta = ownField(row, "metadata");
  return meta === null || plainObject(meta);
};

/** One plan subscription to undo. */
export type Undo = {
  /** The store's address it named. */
  h: string;
  /** Its customer, the creator. */
  c: string;
  /** The creator's address, when known; read from the customer otherwise. */
  to: string;
  /** The store's name, for the letter. */
  name: string;
  /** When the closing day began (ms): payments since then are refunded. */
  since: number;
  /** When the store's last plan ended (ms): a plan started after it is refunded whatever minute it was paid. */
  ended?: number;
  /** When it was put in line (ms). */
  at: number;
  /** Runs that could not settle it yet. */
  n: number;
  /** When it was all done (ms): kept DONE_KEEP_DAYS, so a retry of any caller finds it settled and tells nobody twice, and a refund the bank sends back later is made again. */
  done?: number;
  /** The creator was told: never told twice, even when a refund is made again later. */
  t?: 1;
  /** It was paid before the closing day began: it came too late to stop the closing, not after it began. */
  e?: 1;
  /**
   * One of its invoices, open or marked uncollectible, still has an amount remaining after a payment in part (Stripe
   * does not void an invoice with money on it, and either can still be paid): the
   * settled entry is looked at again past DONE_KEEP_DAYS while one is, so a payment made on it later is given back
   * (#5285 row #3274; Claude 7 xAF's LEVE on #5344): once every OPEN_RECHECK_DAYS, until OPEN_KEEP_DAYS.
   */
  o?: 1;
  /** Past DONE_KEEP_DAYS, when an entry kept for an open invoice (o) is next looked at (ms). */
  next?: number;
};

/** Stripe: a refund can fail up to 30 days after it was asked for (docs.stripe.com/refunds, "Handle failed refunds", read 30/10/2026). A settled one is looked at again until then, and a little after. */
export const DONE_KEEP_DAYS = 40;
/**
 * An entry kept for an invoice still open with money left (Undo.o) is looked at again past DONE_KEEP_DAYS once a week,
 * not on every run, and taken out a year after it was settled (Claude 2 lpgvy's LEVE on #5344): the daily job walks
 * every entry inside its 20 seconds, so such entries, which Stripe can keep open for good, must not grow its work
 * without a bound, and the job walks them after every plan not settled yet, which never waits behind them.
 */
export const OPEN_RECHECK_DAYS = 7;
export const OPEN_KEEP_DAYS = 365;

const shutKey = (handle: string) => `${SHUT_PREFIX}${createHash("sha256").update(handle.toLowerCase()).digest("hex").slice(0, 32)}`;

/** When a store's closing day began and when the plan before it ended (ms; 0 when not known). */
export type ClosingTimes = { since: number; ended: number };

/**
 * The store's plan subscriptions on our account, read from Stripe's list by
 * the store's customer: unlike its search, whose index can lag about a
 * minute, the list shows one made a moment ago. GET /v1/subscriptions takes
 * `customer`, `status` ("all": every status, canceled ones too) and `limit`
 * up to 100 (docs.stripe.com/api/subscriptions/list, read 30/10/2026). Only
 * those that name one of the store's addresses and are its own.
 */
export async function plansByCustomer(store: Store): Promise<Record<string, unknown>[]> {
  const customer = store.stripeCustomerId;
  if (!customer || !CUSTOMER_PATTERN.test(customer) || !isBillingConfigured()) return [];
  const observedStore = { ...store, previousHandles: [...store.previousHandles], releasedHandles: [...store.releasedHandles], stripeCustomerId: customer };
  const query = new URLSearchParams({ customer, status: "all", limit: "100" });
  query.append("expand[]", "data.customer");
  const page = await onPlatform("GET", `/subscriptions?${query}`);
  // The independent fallback may save a store and activate a funded plan.
  // It needs the same full-page proof as the two-read recovery path.
  const data = Object.getOwnPropertyDescriptor(page, "data");
  const more = Object.getOwnPropertyDescriptor(page, "has_more");
  const cursor = Object.getOwnPropertyDescriptor(page, "next_page");
  if (!data || !Object.hasOwn(data, "value") || !Array.isArray(data.value) || data.value.length > 100 ||
      !more || !Object.hasOwn(more, "value") || more.value !== false ||
      cursor && (!Object.hasOwn(cursor, "value") || cursor.value !== null && cursor.value !== undefined)) throw new Error("Subscription customer page is incomplete");
  const rows: Record<string, unknown>[] = [];
  for (let index = 0; index < data.value.length; index++) {
    const entry = Object.getOwnPropertyDescriptor(data.value, String(index));
    if (!entry || !Object.hasOwn(entry, "value")) throw new Error("Subscription customer page is incomplete");
    rows.push(entry.value);
  }
  const handles = saleHandles(observedStore);
  return rows
    .filter((row) => {
      const meta = row.metadata as Record<string, string> | null | undefined;
      return typeof row.id === "string" && SUBSCRIPTION_PATTERN.test(row.id) && typeof meta?.store === "string" && handles.has(meta.store) && ownedBy(observedStore, row);
    })
    .sort((a, b) => (Number(b.created) || 0) - (Number(a.created) || 0));
}

/** A plan of the store in good standing that Stripe's list shows: what keeps a closing store when its search has not caught up yet. */
export async function liveByCustomer(store: Store): Promise<StartedSubscription | null> {
  for (const row of await plansByCustomer(store)) {
    const started = await startedFromObservedSubscription(store, row);
    if (started) return started;
  }
  return null;
}

/**
 * Marks every address a closing store sells under, from its closing day's
 * start, with the end of its last plan; renewed on each closing run.
 */
export async function markShut(store: Pick<Store, "handle" | "previousHandles" | "releasedHandles"> & { planEndedAt?: string }, since: number, ended = Date.parse(store.planEndedAt ?? "")): Promise<void> {
  if (!isRedisConfigured()) return;
  const handles = [...saleHandles(store)].filter(Boolean);
  if (!handles.length) return;
  const value = `${Math.floor(since)}|${Number.isFinite(ended) && ended > 0 ? Math.floor(ended) : 0}`;
  await redisPipeline(handles.map((handle) => ["SET", shutKey(handle), value, "EX", SHUT_DAYS * 86_400]));
}

/** When the closing day of the store that sold under this address began, and its last plan ended, while that is still known. */
export async function shutOf(handle: string): Promise<ClosingTimes | null> {
  if (!handle || !isRedisConfigured()) return null;
  // Read exactly (rule 30; Claude 5's second money review of #3279): only Redis's null is "no mark". Anything else
  // must be the mark as markShut writes it, "since|ended" (or "since" alone, as older marks were), or it throws:
  // never "not closing", which would keep a payment for a store already removed.
  const raw = repliesFor(await redisPipeline([["GET", shutKey(handle)]]), 1)?.[0];
  if (raw === null) return null;
  const mark = typeof raw === "string" ? /^([1-9][0-9]*)(?:\|(0|[1-9][0-9]*))?$/.exec(raw) : null;
  if (!mark) throw new UnknownReplyError("a closed store's address mark");
  return { since: Number(mark[1]), ended: Number(mark[2] ?? 0) };
}

/** When the closing day of the store that sold under this address began, while that is still known. */
export async function shutSince(handle: string): Promise<number | null> {
  return (await shutOf(handle))?.since ?? null;
}

/**
 * When this store's closing day began and its plan ended, or null when it is
 * not in one. Only a store whose plan ended can be. A failed read throws:
 * the caller does not adopt a plan it could not check.
 */
export async function closingSince(store: Store): Promise<ClosingTimes | null> {
  if (!isRedisConfigured()) return null;
  // A store whose erasure has begun is closing whatever its record says (Codex N1's HIGH on #3156): the walk takes it
  // out of the final line before it deletes, and its plan may read running if its closing day began under one. A plan
  // paid for it is returned in full, as on its closing day. Read exactly (erasingSince): a reply that does not read
  // throws, and the caller does not adopt the plan.
  const began = await erasingSince(storeRef(store));
  if (began !== null) {
    const ended = Date.parse(store.planEndedAt);
    return { since: began, ended: Number.isFinite(ended) ? ended : began };
  }
  if (!store.planEndedAt) return null;
  // Read exactly (finalScoreOf, rule 24): a score that is missing or not a number throws, never "not closing".
  const ended = finalScoreOf(await redisPipeline([["ZSCORE", FINAL_INDEX, storeRef(store)]]));
  if (ended === null) return null;
  // The line's score is the end of the plan (lib/plan-closing.ts, closingDay).
  const marked = await shutOf(store.handle);
  return { since: marked?.since ?? ended, ended };
}

/** "returned-early": returned, and it had been paid just before the closing day began (too late to stop it). */
export type Refused = "no" | "returned" | "returned-early" | "returning";

/**
 * Whether this plan subscription belongs to a store in its closing day (or,
 * `store` null, to one already removed whose address is still marked). If
 * so it is put in line and undone now as far as Stripe allows: "returned"
 * when everything is done, "returning" when a step is left for a later run.
 * The caller must never write it down as the store's plan unless "no".
 */
export async function refusePlanIfClosing(input: { store: Store | null; handle: string; subscriptionId: string; customerId: string; onStopped?: () => void }): Promise<Refused> {
  if (!SUBSCRIPTION_PATTERN.test(input.subscriptionId)) return "no";
  const times = input.store ? await closingSince(input.store) : await shutOf(input.handle);
  if (times === null) return "no";
  const entry: Undo = {
    h: input.handle,
    c: CUSTOMER_PATTERN.test(input.customerId) ? input.customerId : "",
    to: input.store?.email ?? "",
    name: input.store?.name ?? "",
    since: times.since,
    ...(times.ended ? { ended: times.ended } : {}),
    at: Date.now(),
    n: 0,
  };
  // In line first: whatever fails after this is tried again by the closing job.
  await redisPipeline([["HSETNX", UNDO_KEY, input.subscriptionId, JSON.stringify(entry)]]);
  if (!(await settleOne(input.subscriptionId, false, input.onStopped))) return "returning";
  const [raw] = await redisPipeline([["HGET", UNDO_KEY, input.subscriptionId]]);
  const settled = readUndo(raw);
  if (!settled || typeof settled.done !== "number" || !Number.isFinite(settled.done) || settled.done <= 0) return "returning";
  return settled.e ? "returned-early" : "returned";
}

/**
 * The way back from a plan checkout for a store in its closing day: the
 * session is read (it must be a subscription checkout naming this store)
 * and its subscription undone. "no" when the session made nothing to undo.
 */
export async function refuseSession(store: Store, sessionId: string | undefined): Promise<Refused> {
  if (!sessionId || !SESSION.test(sessionId)) return "no";
  const session = await onPlatform("GET", `/checkout/sessions/${encodeURIComponent(sessionId)}`, undefined, { version: AT });
  const meta = session.metadata as Record<string, string> | null | undefined;
  if (session.mode !== "subscription" || typeof meta?.store !== "string" || !saleHandles(store).has(meta.store)) return "no";
  if (session.status === "open") {
    await expireSession(sessionId);
    return "no";
  }
  const subscriptionId = typeof session.subscription === "string" ? session.subscription : "";
  const customerId = typeof session.customer === "string" ? session.customer : "";
  if (!SUBSCRIPTION_PATTERN.test(subscriptionId)) return "no";
  return refusePlanIfClosing({ store, handle: meta.store, subscriptionId, customerId });
}

async function expireSession(id: string): Promise<boolean> {
  try {
    const done = await onPlatform("POST", `/checkout/sessions/${encodeURIComponent(id)}/expire`, new URLSearchParams(), { version: AT, idempotencyKey: `closing-expire:${id}` });
    return done.status === "expired";
  } catch (error) {
    // Stripe failing or not answering is not "it was not open": thrown, so the closing day tries it again.
    if (!(error instanceof BillingError) || error.status >= 500 || error.status === 429) throw error;
    // Only an open session can be expired: one finished meanwhile is undone when it comes to light.
    return false;
  }
}

/**
 * At the start of the closing day: every plan checkout still open for this
 * store is expired, so it can no longer be paid. Found by the store's Stripe
 * customer, which a store whose plan ended has; a checkout this misses is
 * undone by refusePlanIfClosing if it is ever paid. Returns how many were expired.
 */
export async function expirePlanCheckouts(store: Store, customerIds: string[]): Promise<number> {
  if (!isBillingConfigured()) return 0;
  const handles = saleHandles(store);
  let expired = 0;
  // Not known in full (a list in another shape, a row that cannot be read, more pages than read, Stripe not
  // answering): what could be read is still expired, then the step is refused so the closing day tries it again.
  let unknown: unknown = null;
  for (const customer of [...new Set(customerIds)].filter((id) => CUSTOMER_PATTERN.test(id))) {
    let after = "";
    let complete = false;
    // Open checkouts last a day at most; a customer has a handful at once.
    for (let page = 0; page < 3; page += 1) {
      const query = new URLSearchParams({ status: "open", customer, limit: "100" });
      if (after) query.set("starting_after", after);
      let listed: ReturnType<typeof readStripePage>;
      try {
        listed = readStripePage(await onPlatform("GET", `/checkout/sessions?${query}`, undefined, { version: AT }), (row) => textField(row, "mode") && metadataKnown(row));
      } catch (error) {
        console.error("listing a closing store's open plan checkouts failed", error);
        unknown = error;
        break;
      }
      for (const row of listed.rows) {
        const meta = row.metadata as Record<string, string> | null | undefined;
        const id = row.id;
        if (row.mode !== "subscription" || !SESSION.test(id) || typeof meta?.store !== "string" || !handles.has(meta.store)) continue;
        try {
          if (await expireSession(id)) expired += 1;
        } catch (error) {
          console.error("expiring a closing store's plan checkout failed", error);
          unknown = error;
        }
      }
      if (listed.unreadable > 0) {
        unknown = new StripeListUnreadable(`${listed.unreadable} open checkouts could not be read`);
        break;
      }
      if (!listed.hasMore) {
        complete = true;
        break;
      }
      if (!listed.lastId) break;
      after = listed.lastId;
    }
    if (!complete && !unknown) unknown = new StripeListUnreadable("the open checkouts were not read to their end");
  }
  if (unknown) throw unknown;
  return expired;
}

function readUndo(raw: unknown): Undo | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<Undo>;
    if (typeof value.since !== "number" || !Number.isFinite(value.since)) return null;
    return {
      h: typeof value.h === "string" ? value.h : "",
      c: typeof value.c === "string" ? value.c : "",
      to: typeof value.to === "string" ? value.to : "",
      name: typeof value.name === "string" ? value.name.slice(0, 200) : "",
      since: value.since,
      ...(typeof value.ended === "number" && value.ended > 0 ? { ended: value.ended } : {}),
      at: typeof value.at === "number" ? value.at : 0,
      n: typeof value.n === "number" ? value.n : 0,
      ...(typeof value.done === "number" ? { done: value.done } : {}),
      ...(value.t === 1 ? { t: 1 as const } : {}),
      ...(value.e === 1 ? { e: 1 as const } : {}),
      ...(value.o === 1 ? { o: 1 as const } : {}),
      ...(typeof value.next === "number" && Number.isFinite(value.next) ? { next: value.next } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Ends the subscription at once. True once Stripe says it is ended. Each reply is read for this subscription and in its
 * exact shape (CX-123 rules 24 and 30): one for another id, with no status, or whose start is not a whole number of
 * seconds throws, and settleOne keeps the plan in line. A start read as 0 would make the store's own plan a plan for a
 * closing store and give back what it was rightly paid; a reply for another plan, settle this one on its word.
 */
async function endIt(id: string): Promise<{ ended: boolean; created: number }> {
  const over = (sub: unknown) => {
    const status = plainObject(sub) ? ownField(sub, "status") : undefined;
    const created = plainObject(sub) ? ownField(sub, "created") : undefined;
    if (!plainObject(sub) || ownField(sub, "id") !== id || typeof status !== "string" || !wholeAtLeast(created, 1)) {
      throw new Error(`Stripe answered the subscription ${id} in another shape`);
    }
    return { ended: status === "canceled" || status === "incomplete_expired", created };
  };
  try {
    // A DELETE is idempotent at Stripe by itself; no key is sent with it.
    const ended = over(await onPlatform("DELETE", `/subscriptions/${encodeURIComponent(id)}`, undefined, { version: AT }));
    if (ended.ended) return ended;
  } catch (error) {
    if (!(error instanceof BillingError)) throw error;
  }
  // Already ended (a second DELETE is refused), or not: Stripe is asked which.
  return over(await onPlatform("GET", `/subscriptions/${encodeURIComponent(id)}`, undefined, { version: AT }));
}

type ChargeOutcome = { settled: boolean; returned: number; disputed: number; currency: string };

/**
 * Returns one payment of an invoice, its charge in full. Settled when refunded in full, or when a dispute returns it.
 * `key` names the payment in the refund's idempotency key. Null, before anything is asked for, when the charge is
 * less than `least`: another payment paid the rest, and the invoice's own list of payments is read instead.
 */
async function giveBack(id: string, key: string, intent: string, least = 1): Promise<ChargeOutcome | null> {
  if (!OBJECT_ID.test(intent)) return { settled: false, returned: 0, disputed: 0, currency: "" };
  const pi = await onPlatform("GET", `/payment_intents/${encodeURIComponent(intent)}?expand[]=latest_charge`, undefined, { version: AT });
  // Only this payment's own reply, and its own charge, decide what is refunded (rules 24 and 30, #4423): an answer
  // for another payment throws before any refund is read or asked for, and settleOne keeps the plan in line, never
  // sized, refunded or reported from someone else's charge. The charge must prove it is this payment's own: its
  // payment_intent, as an id or as an expanded object with its own id, exactly the one asked for. Absent, null, an
  // object without an id, another shape or another id is unknown, never taken as this payment's (Codex P on #4423).
  if (!pi || typeof pi !== "object" || !Object.hasOwn(pi, "id") || (pi as { id?: unknown }).id !== intent) throw new Error("Stripe answered for another payment");
  const charge = pi.latest_charge as Record<string, unknown> | null | undefined;
  if (!charge || typeof charge.id !== "string" || !OBJECT_ID.test(charge.id)) return { settled: false, returned: 0, disputed: 0, currency: "" };
  const named = Object.hasOwn(charge, "payment_intent") ? charge.payment_intent : undefined;
  const namedId =
    typeof named === "string"
      ? named
      : named !== null && typeof named === "object" && !Array.isArray(named) && Object.hasOwn(named, "id")
        ? (named as { id?: unknown }).id
        : undefined;
  if (typeof namedId !== "string" || namedId !== intent) throw new Error("Stripe answered with an unproven payment's charge");
  // Each field the refund is decided by, in its exact shape (CX-123 rule 24): one that does not read throws, and
  // settleOne keeps the plan in line, never settled as refunded with nothing given back.
  const amount = ownField(charge, "amount");
  const onCharge = ownField(charge, "amount_refunded");
  const isDisputed = ownField(charge, "disputed");
  const currency = ownField(charge, "currency");
  if (!wholeAtLeast(amount, 1) || !wholeAtLeast(onCharge, 0) || typeof isDisputed !== "boolean" || typeof currency !== "string" || !/^[a-z]{3}$/.test(currency)) {
    throw new Error(`Stripe answered the charge of ${key} in another shape`);
  }
  if (amount < least) return null;
  // A disputed charge cannot be refunded: the bank's dispute takes it back to the creator.
  if (isDisputed) return { settled: true, returned: 0, disputed: amount, currency };
  // Read in full or not at all: a refund missed on an unknown list would be asked for twice (settleOne keeps it on the throw).
  // Each row in Stripe's own domain: a refund's amount is above zero and its status one of Stripe's. A negative one
  // would ask for more than was paid, an unknown one for a second refund: either throws before anything is asked for.
  const refunds = await allRows("/refunds", new URLSearchParams({ charge: charge.id, limit: "100" }), (row) => REFUND_STATUSES.has(ownField(row, "status")) && wholeAtLeast(ownField(row, "amount"), 1), 5);
  const sum = (status: string) => refunds.filter((row) => row.status === status).reduce((total, row) => total + (Number(row.amount) || 0), 0);
  const succeeded = sum("succeeded");
  const pending = sum("pending") + sum("requires_action");
  const failed = refunds.filter((row) => row.status === "failed" || row.status === "canceled").length;
  if (succeeded >= amount) return { settled: true, returned: succeeded, disputed: 0, currency };
  // On its way: looked at again on the next run.
  if (pending > 0) return { settled: false, returned: succeeded, disputed: 0, currency };
  // The charge itself says it was refunded although the list does not show it yet: never a second one. (Only
  // while no refund of it has failed: a failed refund's amount goes back, and the list is then what counts.)
  if (failed === 0 && onCharge >= amount) return { settled: false, returned: succeeded, disputed: 0, currency };
  const made = await onPlatform(
    "POST",
    "/refunds",
    new URLSearchParams({ payment_intent: intent, amount: String(amount - succeeded), reason: "requested_by_customer", "metadata[closing_plan]": id }),
    { version: AT, idempotencyKey: `closing-plan-refund:${key}:${failed}` },
  );
  // The creation reply must prove that it is the exact refund just asked for. A successful-looking refund of another
  // payment or charge must not settle this plan or tell its creator that this payment came back (rules 24 and 30).
  if (
    !plainObject(made) ||
    typeof ownField(made, "id") !== "string" ||
    !OBJECT_ID.test(ownField(made, "id") as string) ||
    ownField(made, "payment_intent") !== intent ||
    ownField(made, "charge") !== charge.id ||
    ownField(made, "amount") !== amount - succeeded ||
    !REFUND_STATUSES.has(ownField(made, "status"))
  ) {
    throw new Error(`Stripe answered the refund of ${key} in another shape`);
  }
  const status = ownField(made, "status");
  const now = status === "succeeded" ? succeeded + (ownField(made, "amount") as number) : succeeded;
  return { settled: status === "succeeded" && now >= amount, returned: now, disputed: 0, currency };
}

/**
 * Settles one subscription in line, as far as it can today: ended, its unpaid
 * invoices voided, its payments since the closing day
 * began returned, its creator told. True once it is all done. `recheck`
 * looks again at one settled already: a refund the bank sent back since is
 * made again, and it goes back in line if that cannot be done now.
 */
export async function settleOne(id: string, recheck = false, onStopped?: () => void): Promise<boolean> {
  const [raw] = await redisPipeline([["HGET", UNDO_KEY, id]]);
  const entry = readUndo(raw);
  if (!entry) {
    if (raw !== null && raw !== undefined) console.error(`closing-plan-guard: an unreadable entry for ${id} is kept for a person to see`);
    return raw === null || raw === undefined;
  }
  if (entry.done && !recheck) return true;
  const keep = async (why: string, error?: unknown) => {
    console.error(`closing-plan-guard: ${id} is not settled yet (${why}); tried again on the next run`, error ?? "");
    const { done: _settled, ...open } = entry;
    void _settled;
    await redisPipeline([["HSET", UNDO_KEY, id, JSON.stringify({ ...open, n: entry.n + 1 })]]).catch(() => null);
    return false;
  };
  if (!isBillingConfigured()) return keep("Stripe is not configured");
  try {
    const plan = await endIt(id);
    if (!plan.ended) return keep("Stripe did not end it");
    // The independent queue was read above and holds every field the retry
    // needs. Its confirmed cancellation can release file retention even if
    // refunding or telling the creator still needs a later worker pass.
    onStopped?.();
    // A plan started after the store's last one ended is a plan for a closing store: every payment of it is given
    // back, whatever minute it was paid (one paid just before the day began and found only after it, too). The
    // store's own plan from before that end gives back only what it was paid since the closing day began.
    const before = plan.created > 0 && (entry.ended ? plan.created * 1000 < entry.ended : plan.created * 1000 < entry.since);
    const cutoff = before ? entry.since : (entry.ended ?? entry.since);
    // Every page read before anything is voided or refunded; a list not known in full throws, and the
    // plan is kept in line (catch below), never settled as having had no payment.
    const invoices = await allRows("/invoices", new URLSearchParams({ subscription: id, limit: "100" }), invoiceKnown(id), 10, OBJECT_ID);
    let settled = true;
    // An unpaid invoice Stripe did not say is void: it could still be paid, so the plan stays in line.
    let unvoided = false;
    // An invoice paid in part with an amount remaining, or whose remaining amount does not read: still payable.
    let openRest = false;
    let returned = 0;
    let disputed = 0;
    let currency = "usd";
    for (const invoice of invoices) {
      const invoiceId = typeof invoice.id === "string" ? invoice.id : "";
      if (!OBJECT_ID.test(invoiceId)) continue;
      // Read by invoiceKnown: amount_paid is a whole number whatever the status.
      const amountPaid = invoice.amount_paid as number;
      const payable = PAYABLE_STATUSES.find((status) => status === invoice.status);
      if (payable && amountPaid > 0 && ownField(invoice, "amount_remaining") !== 0) openRest = true;
      if (amountPaid === 0) {
        // One Stripe refuses to void keeps the plan in line, and never the payments on the invoices after it from
        // being given back.
        const closed = !payable || (await voidPlanInvoice({ id: invoiceId, auto_advance: ownField(invoice, "auto_advance") }, payable, "closing-plan-void", AT).catch((error: unknown) => {
          console.error(`closing-plan-guard: voiding invoice ${invoiceId} of ${id} failed`, error);
          return false;
        }));
        if (!closed) unvoided = true;
        continue;
      }
      // Money on it, whatever its status: given back. (An open one paid in part is not voided: Stripe refuses an
      // invoice with paid payments, and ending the subscription stopped its automatic collection.) Read by
      // invoiceKnown: its dates are whole numbers, its payment time null or one.
      let paidAt = ((invoice.status_transitions as { paid_at: number | null }).paid_at) ?? 0;
      const created = invoice.created as number;
      // Paid before the closing day began: a payment for a plan the store had, not this one.
      if (invoice.status === "paid" && Math.max(paidAt, created) * 1000 < cutoff) continue;
      const direct = invoice.status === "paid" && typeof invoice.payment_intent === "string" ? invoice.payment_intent : "";
      // A paid invoice's own payment, as before, when its charge covers what the invoice was paid.
      const first = direct ? await giveBack(id, invoiceId, direct, amountPaid) : null;
      const outcomes: ChargeOutcome[] = [];
      if (first) outcomes.push(first);
      else {
        // Paid in parts, or paid with no payment named: every payment of it, from its own list.
        // The plan is ended above, so Stripe's own default payment for what remains is not "more may yet be taken".
        const parts = await paidParts(invoiceId, amountPaid, payable ? ownField(invoice, "amount_remaining") : undefined);
        paidAt = Math.max(paidAt, ...parts.paid.map((one) => one.paidAt));
        if (Math.max(paidAt, created) * 1000 < cutoff) continue;
        for (const one of parts.paid) {
          const outcome = await giveBack(id, `${invoiceId}:${one.intent}`, one.intent);
          if (outcome) outcomes.push(outcome);
        }
        if (parts.pending) settled = false;
      }
      for (const outcome of outcomes) {
        if (paidAt > 0 && paidAt * 1000 < entry.since && (outcome.returned > 0 || outcome.disputed > 0)) entry.e = 1;
        returned += outcome.returned;
        disputed += outcome.disputed;
        if (outcome.currency) currency = outcome.currency;
        if (!outcome.settled) settled = false;
      }
    }
    if (!settled) return keep("a refund is not made in full yet");
    if (unvoided) return keep("an unpaid invoice is not void yet");
    if (entry.done) {
      // A recheck keeps the mark of an invoice still open in line with what Stripe says now and, past DONE_KEEP_DAYS,
      // sets the next look a week on (OPEN_RECHECK_DAYS).
      const next = openRest && Date.now() - entry.done > DONE_KEEP_DAYS * 86_400_000 ? Date.now() + OPEN_RECHECK_DAYS * 86_400_000 : undefined;
      if (Boolean(entry.o) !== openRest || next !== undefined || entry.next !== undefined) {
        const { o: _open, next: _next, ...rest } = entry;
        void _open;
        void _next;
        await redisPipeline([["HSET", UNDO_KEY, id, JSON.stringify({ ...rest, ...(openRest ? { o: 1 } : {}), ...(next !== undefined ? { next } : {}) })]]);
      }
      return true;
    }
    // The store's own plan, started before its last plan ended and never paid since the closing day began: ended
    // so it can charge no more, and no letter (there is no payment to speak of, and it was not started anew).
    const own = before && returned === 0 && disputed === 0;
    if (!entry.t && !own) {
      if (!(await tell(id, entry, returned, disputed, currency))) return keep("the creator could not be told yet");
      // Written at once, so whatever happens next the creator is never written to twice.
      entry.t = 1;
      await redisPipeline([["HSET", UNDO_KEY, id, JSON.stringify(entry)]]);
    }
    // Settled: only its dates are kept, for a retry or a recheck to find (no address, no customer, no name).
    await redisPipeline([["HSET", UNDO_KEY, id, JSON.stringify({ h: "", c: "", to: "", name: "", since: entry.since, ...(entry.ended ? { ended: entry.ended } : {}), at: entry.at, n: entry.n, done: Date.now(), t: 1, ...(entry.e ? { e: 1 } : {}), ...(openRest ? { o: 1 } : {}) })]]);
    return true;
  } catch (error) {
    return keep("Stripe did not answer", error);
  }
}

/** The letter to the creator: what happened, honestly, and that nothing more is charged. */
export function planReturnedLetter(name: string, returned: number, disputed: number, currency: string, early = false): { subject: string; text: string } {
  const store = name || "your store";
  const money = (cents: number) => formatMoney(cents, currency.toUpperCase());
  const lines = [
    early
      ? `Your plan for ${store} went through just before its closing day began on Marktmorgen, too late to stop the closing, which had already started. So the plan could not keep the store.`
      : `Your store ${store} had already begun closing on Marktmorgen when this plan went through, so the plan could not be given.`,
    "",
    "We ended that plan at once.",
  ];
  if (returned > 0) lines.push(`We returned your payment of ${money(returned)} in full, to the card or account you paid with. Your bank may take a few days to show it.`);
  if (disputed > 0) lines.push(`A payment of ${money(disputed)} is in a dispute with your bank, and the dispute returns it to you. We have not charged anything more.`);
  if (returned === 0 && disputed === 0) lines.push("No payment was taken for it.");
  lines.push("", "Nothing else will be charged for this plan.", "", "If you have a question, reply to this email.", "", "Marktmorgen");
  return { subject: returned > 0 ? `${store}: your plan payment was returned` : `${store}: the plan you started was ended`, text: lines.join("\n") };
}

async function tell(id: string, entry: Undo, returned: number, disputed: number, currency: string): Promise<boolean> {
  let to = entry.to;
  if (!to && CUSTOMER_PATTERN.test(entry.c)) {
    // Read for this customer and its email in its exact shape (CX-123 rules 24 and 30): a reply for another customer
    // is never written to, and one whose email does not read is never "no address" (the plan would be settled and its
    // creator never told). A thrown read keeps the plan in line. Only a customer with no email, or a deleted one,
    // has no address to tell.
    const customer: unknown = await onPlatform("GET", `/customers/${encodeURIComponent(entry.c)}`, undefined, { version: AT });
    const email = plainObject(customer) ? ownField(customer, "email") : undefined;
    const deleted = plainObject(customer) && ownField(customer, "deleted") === true;
    if (!plainObject(customer) || ownField(customer, "id") !== entry.c || (!deleted && email !== null && typeof email !== "string")) {
      throw new Error(`Stripe answered the customer of ${id} in another shape`);
    }
    to = typeof email === "string" ? email : "";
  }
  const address = normaliseEmail(to);
  if (!EMAIL_PATTERN.test(address)) {
    // The money is back; there is no address to say so to.
    console.error(`closing-plan-guard: ${id} was undone and there is no address to tell`);
    return true;
  }
  if (!isSenderConfigured()) return false;
  const { subject, text } = planReturnedLetter(entry.name, returned, disputed, currency, entry.e === 1);
  return sendEmail({ meter: { by: "company" }, from: NIMBUS_FROM, to: address, replyTo: SUPPORT_EMAIL, subject, text, idempotencyKey: `closing-plan-told:${id}` }).catch((error) => {
    console.error("telling a creator their plan payment was returned failed", error);
    return false;
  });
}

/** The closing job: every subscription still in line, tried again until `deadline` (ms). */
export async function retryPlanUndos(deadline: number): Promise<{ settled: number; left: number }> {
  if (!isRedisConfigured()) return { settled: 0, left: 0 };
  const [fields] = await redisPipeline([["HKEYS", UNDO_KEY]]);
  const ids = Array.isArray(fields) ? (fields as unknown[]).map(String) : [];
  let settled = 0;
  let left = 0;
  // Plans not settled yet first: a payment still owed back never waits behind a recheck of a settled one (Claude 2
  // lpgvy's LEVE on #5344).
  const later: [string, Undo & { done: number }][] = [];
  for (const id of ids) {
    if (Date.now() > deadline) {
      left += 1;
      continue;
    }
    const [raw] = await redisPipeline([["HGET", UNDO_KEY, id]]);
    const entry = readUndo(raw);
    if (entry?.done) {
      later.push([id, entry as Undo & { done: number }]);
      continue;
    }
    if (await settleOne(id)) settled += 1;
    else left += 1;
  }
  for (const [id, entry] of later) {
    if (Date.now() > deadline) {
      left += 1;
      continue;
    }
    const age = Date.now() - entry.done;
    // Settled long enough ago that no refund can still come back and no retry still come: taken out, unless one of its
    // invoices is still open with an amount remaining, which can still be paid (o): then until OPEN_KEEP_DAYS.
    if (age > DONE_KEEP_DAYS * 86_400_000 && (!entry.o || age > OPEN_KEEP_DAYS * 86_400_000)) {
      if (entry.o) console.error(`closing-plan-guard: ${id} is taken out ${OPEN_KEEP_DAYS} days after it was settled, an invoice still open`);
      await redisPipeline([["HDEL", UNDO_KEY, id]]);
      continue;
    }
    // Past DONE_KEEP_DAYS, an entry kept for an open invoice is looked at once a week.
    if (age > DONE_KEEP_DAYS * 86_400_000 && entry.next !== undefined && entry.next > Date.now()) continue;
    if (!(await settleOne(id, true))) left += 1;
  }
  return { settled, left };
}

