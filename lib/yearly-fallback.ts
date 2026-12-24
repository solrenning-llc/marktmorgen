/**
 * Keeping a yearly member whose renewal failed, at the same membership's
 * monthly price (630 [HN6](14), unit 2a; added 4 November 2026), on the
 * creator's own Stripe account. The rules are in lib/yearly-fallback-rules.ts;
 * the email that offers it and its page are the next unit. Nothing calls
 * this yet.
 *
 * Checked against Stripe's own documentation (Pending updates, read 4
 * November 2026, docs.stripe.com/billing/subscriptions/pending-updates):
 * `payment_behavior=pending_if_incomplete` applies a change only when the
 * invoice it makes is paid, accepts `billing_cycle_anchor` and `items`, and
 * leaves a `pending_update` on the subscription when the payment fails, whose
 * invoice is voided to cancel it. So:
 *
 *   1. Under the same lock as every other change to a membership, the
 *      subscription and the failed invoice are read again from Stripe and the
 *      rules are asked again: nothing typed or kept elsewhere decides.
 *   2. The failed yearly invoice stops being retried by itself
 *      (`auto_advance=false`) and is read once more: a year paid meanwhile is
 *      never moved.
 *   3. The membership moves to the product's monthly price with the period
 *      starting now (`billing_cycle_anchor=now`) and no proration: the year
 *      was never paid, so none of it is credited. The API version is pinned,
 *      and every try has an idempotency key of its own, so a second try with
 *      a new card is never Stripe's saved answer to a decline.
 *   4. Declined: a `pending_update` left, the latest invoice read back as an
 *      open invoice of its own (never the failed year), and voiding it
 *      succeeded; only then is the year retried again as before. A pending
 *      update "doesn't always mean that the payment failed" (Stripe, Pending
 *      updates: a payment may still be processing), so any other shape, or a
 *      void that failed, leaves the year with no retry for the daily job
 *      (FALLBACK_CHECK_KEY). A card asking for authentication (3D Secure,
 *      `requires_action`) is answered the same way as a decline here: the
 *      month is voided and the year retried; taking the member through the
 *      authentication is the page's (the next unit). Refused for certain (a
 *      4xx other than 409, which can be an idempotency clash over a request
 *      in flight): the year is retried, and a monthly price Stripe no longer
 *      has is dropped from the cache. No answer, a 409 or Stripe's own
 *      failure: the move may have been made, so the year is never turned
 *      back on; it waits for the daily job, which reads the membership again.
 *      Anything failing between stopping the year's retries and the move
 *      (nothing sent yet) turns them back on.
 *   5. Moved with the month paid: the yearly invoice is voided, so it can
 *      never be paid as well. If voiding fails it waits, with no automatic
 *      retry, for the daily job (FALLBACK_VOID_KEY); if it turns out it was
 *      paid in those seconds, the month is refunded (FALLBACK_BOTH_KEY), never
 *      both kept. Moved with the month not paid yet: the year is voided only
 *      once the month is (FALLBACK_CHECK_KEY).
 *
 * A list that cannot be written to (Redis down) is never only a log line: the
 * result says so (`unrecorded`, or the reason "unknown-unrecorded"), for the
 * page to tell the member and the creator. The daily job behind the three
 * lists is unit 2c; until it exists, nothing calls this (found by the
 * independent review, 4 November 2026; its second pass the same day added
 * the cases above).
 */
import { PriceStoreGoneError } from "@/lib/store-live-cache";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { StripeError, onAccount } from "@/lib/stripe-account";
import { readListings } from "@/lib/catalog";
import { canSellProduct } from "@/lib/store-checkout";
import { productOfSub } from "@/lib/tier-rules";
import { forgetTierPrice, tierPrice } from "@/lib/tier-switch";
import { LockBusyError, withLock } from "@/lib/redis-lock";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { type FallbackSub, type MonthlyFallback, monthlyFallback } from "@/lib/yearly-fallback-rules";
import type { Listing, Store } from "@/lib/store";

const SUB_PATTERN = /^sub_[A-Za-z0-9]{6,64}$/;
const INVOICE_PATTERN = /^in_[A-Za-z0-9]{6,64}$/;

/**
 * The API version every call here is made at, as lib/stripe-connect.ts makes its own: from 2026-09-30.endive,
 * `billing_cycle_anchor` takes an object instead of "now" (Stripe's changelog), so the version is never left to the
 * account's default.
 */
export const FALLBACK_STRIPE_VERSION = "2026-08-26.dahlia";

/**
 * Left for the daily recovery job (unit 2c), each "account|…":
 *   - VOID: a yearly invoice to void again after a paid move whose void failed, with the month's invoice that paid
 *     the move, so a year found paid meanwhile has its month refunded ("account|yearly|monthly");
 *   - CHECK: a move whose outcome is not known yet (Stripe did not answer, a pending update whose payment is not known
 *     to have failed, or it applied with the first month not paid yet): the year stays with no automatic retry until
 *     the job reads the membership again ("account|subscription|invoice"). The job knows the move happened by the
 *     price's interval being month together with `metadata.monthly_replaced` naming this yearly invoice, which Stripe
 *     writes with the move itself, never before it applies (fallbackBody; from API version 2026-05-27.dahlia). Still
 *     to do in unit 2c, as an extra defence: take the CHECK entry itself plus an interval of month as the move made,
 *     without requiring the metadata;
 *   - BOTH: the year was paid while the month was charged; the month is refunded ("account|yearly|monthly").
 */
export const FALLBACK_VOID_KEY = "nl:yearly:fallback:void";
export const FALLBACK_CHECK_KEY = "nl:yearly:fallback:check";
export const FALLBACK_BOTH_KEY = "nl:yearly:fallback:both";
/** The same lock as a switch between plans or to yearly: one change to a membership at a time (lib/tier-switch.ts). */
export const fallbackLockKey = (subscription: string) => `nl:tier:${subscription}:lock`;
/** One try at a move counted per failed invoice, so a second try after a decline is never Stripe's saved answer to the first. */
const tryKey = (invoice: string) => `nl:yearly:fallback:try:${invoice}`;
/**
 * Longer than every Stripe call of the longest path here at its ceiling, in a row: two reads, a price made, the year
 * stopped and read again, the move, then two more (a void and a retry, or a void and a read), nine at
 * STRIPE_TIMEOUT_MS (20 s, lib/fetch-timeout.ts) each, with a minute to spare for the database.
 */
export const FALLBACK_LOCK_SECONDS = 240;

/**
 * The move itself: the product's monthly price from now, made only if the first month is paid.
 *
 * `proration_behavior=none`, decided with unit 2a (4 November 2026) and kept by the third review: the failed yearly
 * invoice was never paid, so there is no paid time of the year to credit, and the new period starts now
 * (`billing_cycle_anchor=now`), so the first month is charged whole. Any proration would credit the member for a
 * year they never paid, or charge them for days of it.
 *
 * The membership's own record travels with the move, atomic with it: from API version 2026-05-27.dahlia Stripe
 * accepts `metadata` with `payment_behavior=pending_if_incomplete`, keeps it in `pending_update.metadata` and merges
 * it into the subscription's only when the pending update applies (changelog, read 4 November 2026:
 * docs.stripe.com/changelog/dahlia/2026-05-27/pending-subscription-update-metadata; before that version it was an
 * error). FALLBACK_STRIPE_VERSION is pinned after it, and tests/yearly-fallback.test.ts fails if it ever goes back.
 * `metadata.every` is read by lib/purchase-email.ts, app/[handle]/thanks/page.tsx and lib/yearly-switch-rules.ts.
 */
export function fallbackBody(itemId: string, monthlyPrice: string, failedInvoice: string): URLSearchParams {
  const body = new URLSearchParams({
    "items[0][id]": itemId,
    "items[0][price]": monthlyPrice,
    billing_cycle_anchor: "now",
    proration_behavior: "none",
    payment_behavior: "pending_if_incomplete",
    // As a membership bought monthly says it, and which yearly invoice it replaced.
    "metadata[every]": "month",
    "metadata[monthly_from]": "year",
    "metadata[monthly_replaced]": failedInvoice,
  });
  body.append("expand[]", "latest_invoice");
  return body;
}

/** The subscription as the rules need it: its payment method and its customer's default, expanded. */
export function fallbackReadQuery(): URLSearchParams {
  const query = new URLSearchParams();
  query.append("expand[]", "default_payment_method");
  query.append("expand[]", "customer.invoice_settings.default_payment_method");
  return query;
}

export type FallbackResult =
  | {
      ok: true;
      title: string;
      charged: number;
      currency: string;
      offer: MonthlyFallback;
      paid: boolean;
      /** A list for the daily job that could not be written: what is left undone, said to the member and the creator. */
      unrecorded?: "void" | "check" | "both";
    }
  | { ok: false; reason: "gone" | "fallback" | "declined" | "busy" | "unknown" | "unknown-unrecorded" | "error" };

type SubRead = FallbackSub & { id?: unknown; latest_invoice?: unknown; items?: { data?: { id?: unknown }[] } };
type InvoiceRead = { id?: unknown; status?: unknown; amount_paid?: unknown; currency?: unknown };

/**
 * A Stripe answer that says for certain the request was refused and nothing was done: a 4xx, but never a 409, which
 * Stripe also answers while a request under the same idempotency key is still being worked on.
 */
const refused = (error: unknown) => error instanceof StripeError && error.status >= 400 && error.status < 500 && error.status !== 409;
/** A monthly price Stripe no longer has or no longer sells: the cached one is dropped, so the next try makes another. */
const priceGone = (error: unknown) =>
  error instanceof StripeError && (error.code === "resource_missing" || /\binactive\b|no such price/i.test(error.stripeMessage));
/**
 * A Stripe reply decides only when it is the object asked for (rule 30): it holds its own id, equal to the one
 * requested. A reply for another membership or invoice, or with no id, says nothing about this one. A reply that is not an object at all (an HTTP 200 whose JSON body is `null`) is not this object either: it never
 * throws here, so the read after a failed void still records VOID (Claude 6 on #3098).
 */
const isOwnReply = (reply: unknown, id: string): boolean =>
  reply !== null && typeof reply === "object" && Object.hasOwn(reply, "id") && (reply as { id?: unknown }).id === id;
/** Thrown when a reply is not the object asked for: nothing is decided on it. */
class NotOwnReply extends Error {
  constructor(id: string) {
    super(`Stripe's reply was not the object asked for (${id})`);
  }
}
/**
 * The move's own reply decides only when it is this membership and carries what the move wrote (rule 30): the yearly
 * invoice it replaces, in `metadata.monthly_replaced`, merged by Stripe into the subscription's metadata only when the
 * change applies, atomically with its items, and kept in `pending_update.metadata` while it waits (fallbackBody). A
 * reply for another membership, with no id, or without that invoice says nothing about this move.
 */
const carriesMove = (reply: Record<string, unknown>, subscription: string, failedInvoice: string): boolean => {
  if (!isOwnReply(reply, subscription)) return false;
  const holder = reply.pending_update ? reply.pending_update : reply;
  const metadata = holder && typeof holder === "object" ? (holder as { metadata?: unknown }).metadata : null;
  return Boolean(metadata) && typeof metadata === "object" && (metadata as Record<string, unknown>).monthly_replaced === failedInvoice;
};
/**
 * Whether the entry is on its list for the daily job: only a whole count from SADD says so (1 added, 0 already
 * there); any other reply is unknown and said as not left (CX-123 rule 24).
 */
const record = async (key: string, entry: string): Promise<boolean> => {
  try {
    const [added] = repliesFor(await redisPipeline([["SADD", key, entry]]), 1) ?? [];
    if (countOf(added) === null) throw new UnknownReplyError("a list for the daily job");
    return true;
  } catch (error) {
    console.error("a move to monthly could not be left for the daily job; the result says so", key, entry, error);
    return false;
  }
};

/** Whether Stripe's answer says that very invoice is void (#6032): one about another invoice, or in another state, is no answer. */
const isVoid = (reply: unknown, id: string): boolean => isOwnReply(reply, id) && (reply as { status?: unknown }).status === "void";

/**
 * Moves one yearly membership whose renewal `failedInvoice` did not go through
 * to its product's monthly price. `customer` is the member's own Stripe
 * customer, read from their link by the caller: a subscription of anyone else
 * is refused.
 */
export async function moveToMonthly(store: Store, customer: string, subscription: string, failedInvoice: string): Promise<FallbackResult> {
  const account = store.stripeAccountId;
  if (!account || !isRedisConfigured()) return { ok: false, reason: "error" };
  if (!SUB_PATTERN.test(subscription) || !INVOICE_PATTERN.test(failedInvoice) || !customer) return { ok: false, reason: "gone" };
  const v = FALLBACK_STRIPE_VERSION;
  const check = `${account}|${subscription}|${failedInvoice}`;
  try {
    // The same lock as a switch between plans or to yearly: one change to a membership at a time.
    return await withLock(fallbackLockKey(subscription), FALLBACK_LOCK_SECONDS, 5_000, async (): Promise<FallbackResult> => {
      const sub = (await onAccount("GET", account, `/subscriptions/${encodeURIComponent(subscription)}?${fallbackReadQuery()}`, undefined, v)) as SubRead;
      // Nothing is sent yet: a reply for another membership, or with no id, ends here with "error", the year still
      // retried by itself.
      if (!isOwnReply(sub, subscription)) throw new NotOwnReply(subscription);
      const owner = sub.customer && typeof sub.customer === "object" ? (sub.customer as { id?: unknown }).id : sub.customer;
      if (owner !== customer) return { ok: false, reason: "gone" };
      const invoice = await onAccount("GET", account, `/invoices/${encodeURIComponent(failedInvoice)}`, undefined, v);
      if (!isOwnReply(invoice, failedInvoice)) throw new NotOwnReply(failedInvoice);
      const itemId = typeof sub.items?.data?.[0]?.id === "string" ? (sub.items.data[0].id as string) : "";
      if (!itemId) return { ok: false, reason: "gone" };
      const productId = productOfSub(sub as Parameters<typeof productOfSub>[0]);
      const [product] = productId ? await readListings(store, [productId]).catch(() => [] as Listing[]) : [];
      if (!product || !canSellProduct(store, product)) return { ok: false, reason: "fallback" };
      // Only an invoice still retried by itself is offered (monthlyFallback), so turning its retries back on below is
      // always "as before".
      const offer = monthlyFallback(subscription, sub, invoice, product, store.tiers, store.currency, Math.floor(Date.now() / 1000));
      if (!offer) return { ok: false, reason: "fallback" };
      const price = await tierPrice(store, product);

      // Never charged for the year while the month is; then read once more, so a year paid meanwhile is never moved.
      // Nothing is sent to the subscription yet: whatever fails here turns the year's retries back on.
      let attempt: number | null;
      try {
        await onAccount("POST", account, `/invoices/${encodeURIComponent(failedInvoice)}`, new URLSearchParams({ auto_advance: "false" }), v);
        const still = await onAccount("GET", account, `/invoices/${encodeURIComponent(failedInvoice)}`, undefined, v);
        // Another invoice's "open" never proves the year still unpaid: the catch below turns its retries back on.
        if (!isOwnReply(still, failedInvoice)) throw new NotOwnReply(failedInvoice);
        // An open invoice may have become partly paid, or its pause may not
        // have applied. Both facts must still be known before charging a month.
        if (still.status !== "open" || still.amount_paid !== 0 || still.auto_advance !== false) {
          if (still.status !== "paid") await retryYear(account, failedInvoice);
          return { ok: false, reason: "fallback" };
        }
        // The try's own number, read exactly (CX-123 rule 24): any other reply is unknown, never "try 1", so the move
        // is never sent under a key a declined try already used, whose saved answer Stripe would give again.
        const counted = repliesFor(await redisPipeline([["INCR", tryKey(failedInvoice)], ["EXPIRE", tryKey(failedInvoice), 2 * 86_400]]), 2);
        attempt = counted ? countOf(counted[0]) : null;
        if (!attempt) throw new UnknownReplyError("the try counter of a move to monthly");
      } catch (error) {
        await retryYear(account, failedInvoice);
        throw error;
      }

      let updated: Record<string, unknown>;
      try {
        updated = await onAccount("POST", account, `/subscriptions/${encodeURIComponent(subscription)}`, fallbackBody(itemId, price, failedInvoice), v, `fallback:${failedInvoice}:${attempt}`);
      } catch (error) {
        if (refused(error)) {
          // Refused for certain: nothing was done, and the year is retried as before.
          if (priceGone(error)) await forgetTierPrice(store, product).catch(() => {});
          await retryYear(account, failedInvoice);
          throw error;
        }
        // No answer, a 409 or Stripe's own failure: the move may have been made and the month charged. The year stays
        // with no automatic retry, and the daily job reads the membership again before anything else.
        return { ok: false, reason: (await record(FALLBACK_CHECK_KEY, check)) ? "unknown" : "unknown-unrecorded" };
      }
      // A reply that is not this move is no answer, as when Stripe does not answer: the move was sent and may have been
      // made, so nothing is voided on it and the year is never turned back on; it waits, with no retry, for the daily
      // job, which reads the membership again. A second try is refused by the rules, the year no longer being retried
      // by itself, so it never sends the move twice.
      if (!carriesMove(updated, subscription, failedInvoice)) {
        console.error("a move to monthly was answered with a reply that is not that move; kept for the daily job", subscription);
        return { ok: false, reason: (await record(FALLBACK_CHECK_KEY, check)) ? "unknown" : "unknown-unrecorded" };
      }
      const latest = updated.latest_invoice && typeof updated.latest_invoice === "object" ? (updated.latest_invoice as InvoiceRead) : null;
      const latestId = typeof latest?.id === "string" && INVOICE_PATTERN.test(latest.id) && latest.id !== failedInvoice ? latest.id : "";
      if (updated.pending_update) {
        // Declined only when the month's own invoice is read back open and is voided now: then nothing changed, and
        // the year is retried as before. Anything else (a payment still processing, a paid month, an id with no
        // invoice read, a void that failed or was not said) may still apply the move: the year waits, with no retry, for the daily job.
        if (latestId && latest?.status === "open") {
          const voided = await onAccount("POST", account, `/invoices/${encodeURIComponent(latestId)}/void`, new URLSearchParams(), v).then(
            (reply) => {
              if (isVoid(reply, latestId)) return true;
              console.error("voiding a declined monthly move was answered with a reply that does not say so; the year waits for the daily job", subscription);
              return false;
            },
            (error) => {
              console.error("voiding a declined monthly move failed; the year waits for the daily job", error);
              return false;
            },
          );
          if (voided) {
            await retryYear(account, failedInvoice);
            return { ok: false, reason: "declined" };
          }
        }
        return { ok: false, reason: (await record(FALLBACK_CHECK_KEY, check)) ? "unknown" : "unknown-unrecorded" };
      }
      const paid = latest?.status === "paid";
      const result: Extract<FallbackResult, { ok: true }> = {
        ok: true,
        title: product.title,
        charged: paid && typeof latest?.amount_paid === "number" ? latest.amount_paid : 0,
        currency: typeof latest?.currency === "string" ? latest.currency : store.currency,
        offer,
        paid,
      };
      if (!paid || !latestId) {
        // Applied with the first month not paid yet (a payment still processing), or with no month's invoice read
        // back: the year is voided only once the month is, by the daily job; until then it is never retried by itself.
        if (!(await record(FALLBACK_CHECK_KEY, check))) result.unrecorded = "check";
        return result;
      }
      // Moved and the month paid: the year can never be paid as well.
      try {
        const voided = await onAccount("POST", account, `/invoices/${encodeURIComponent(failedInvoice)}/void`, new URLSearchParams(), v);
        // Any other answer is no answer: the invoice is read again, as when the request fails (#6032).
        if (!isVoid(voided, failedInvoice)) throw new NotOwnReply(failedInvoice);
      } catch (error) {
        // A reply for another invoice, or with no id, is no answer: the year is left to void again (VOID), never taken
        // as voided or as paid twice on it.
        const again = await onAccount("GET", account, `/invoices/${encodeURIComponent(failedInvoice)}`, undefined, v).then(
          (reply) => (isOwnReply(reply, failedInvoice) ? reply : null),
          () => null,
        );
        if (again?.status === "paid") {
          // Paid in the seconds the month was: the month is refunded, never both kept.
          console.error("a yearly invoice was paid while the monthly move was made; the month is refunded by the daily job", error);
          if (!(await record(FALLBACK_BOTH_KEY, `${account}|${failedInvoice}|${latestId}`))) result.unrecorded = "both";
        } else if (again?.status !== "void") {
          console.error("voiding the yearly invoice after a monthly move failed; kept for the daily job", error);
          if (!(await record(FALLBACK_VOID_KEY, `${account}|${failedInvoice}|${latestId}`))) result.unrecorded = "void";
        }
      }
      return result;
    });
  } catch (error) {
    if (error instanceof LockBusyError) return { ok: false, reason: "busy" };
    // The monthly price is made before anything is sent to the membership or its invoice: nothing was changed.
    if (error instanceof PriceStoreGoneError) return { ok: false, reason: "gone" };
    if (!(error instanceof StripeError)) console.error("moving a yearly membership to monthly failed", error);
    // NotOwnReply lands here too: "error", nothing decided on that reply.
    return { ok: false, reason: "error" };
  }
}

/** The yearly invoice is retried by itself again, as before the member tried to move. */
async function retryYear(account: string, invoice: string): Promise<void> {
  await onAccount("POST", account, `/invoices/${encodeURIComponent(invoice)}`, new URLSearchParams({ auto_advance: "true" }), FALLBACK_STRIPE_VERSION).catch((error) =>
    console.error("letting a yearly invoice retry again failed", error),
  );
}
