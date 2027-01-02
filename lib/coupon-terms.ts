/**
 * One coupon of ours read back from a creator's own Stripe account (#4712), after Stripe said its id is taken already:
 * lib/fair-coupon.ts and lib/intro-coupon.ts use it only when it takes off exactly what theirs would, off any product and
 * for as long. Its name is not compared: Stripe lets the creator change it, and it changes nothing of what is paid.
 */
import { onAccount } from "@/lib/stripe-account";
import { NEXT_OFFER_REQUEST_UNITS } from "@/lib/next-offer-rules";
import { stripeSilent } from "@/lib/stripe-silence";

/**
 * What is noted of a coupon made, or read back and found ours. Until December 2026 the note was "1", written also for a
 * coupon that was not ours (#4712): each such coupon is asked for once more.
 */
export const COUPON_OURS = "2";
const NOTED_BEFORE = "1";

/**
 * Whether a coupon with the old note is used without being read: only when Stripe gave no answer about it (no network,
 * too long, 429, 5xx: lib/stripe-silence.ts), so a checkout that opened before this check does not stop for that. It is
 * not noted anew, and the next checkout asks again. Stripe's own no, or a coupon that is not ours, is an answer. With no
 * note (`known` null) nothing says there is a coupon at all.
 */
export function usedAsBefore(known: unknown, error: unknown): boolean {
  return known === NOTED_BEFORE && stripeSilent(error);
}

/**
 * The note of a coupon that is ours. Where a note was there already (an older one, or `again`), or may have been (it did
 * not read), only one that is there is written over: a store deleted while Stripe was asked took its notes away, and none
 * comes back.
 */
export const noteOurs = (key: string, noted: boolean): string[] => ["SET", key, COUPON_OURS, ...(noted ? ["XX"] : [])];

/**
 * What an offer needs at Stripe (its coupon, or the member's customer) was not had, so no checkout was asked for there.
 * The failure goes on as it is, for all that reads why Stripe refused; this only remembers where it was.
 */
const before = new WeakSet<object>();
export function beforeCheckout(failure: unknown): unknown {
  if (typeof failure === "object" && failure !== null) before.add(failure);
  return failure;
}
export const wasBeforeCheckout = (failure: unknown): boolean => typeof failure === "object" && failure !== null && before.has(failure);

/**
 * Public requests of the store a try that stops there counts as, taken before its place among the month's orders goes
 * back (lib/store-checkout.ts): a place given back holds the next try off no more, so this count does. They pay for its
 * four calls to Stripe at the most and COUPON_TRY_COMMANDS (tests/plan-cost-registry.test.ts).
 */
export const COUPON_TRY_REQUEST_UNITS = NEXT_OFFER_REQUEST_UNITS;
/**
 * More than the commands of a whole press that stops there: 44 with a limited product, 52 measured with a gift, an
 * affiliate's link with two codes, a funnel's mark and the creator's notice too.
 */
export const COUPON_TRY_COMMANDS = 80;

/** What the coupon has to say to be used: what it takes off, and for how long. */
export type CouponTerms = { percent_off: number } | { amount_off: number; currency: string };

/**
 * Whether the coupon kept under `id` can be used now and takes exactly `expected` off every product, for `months` monthly
 * payments (1 is once), with no last day and no number of uses. Stripe sends the products a coupon is only for when
 * asked, as here (https://docs.stripe.com/api/coupons/object, read 25 December 2026: "nullable, includable"). For all
 * of them it is null, or left out: Stripe's own specification (openapi/spec3.json, version 2026-09-30, read 28 December
 * 2026) has the field optional and never null, and a request to expand what cannot be is refused, never ignored.
 */
export async function couponKept(account: string, id: string, expected: CouponTerms, months: number): Promise<boolean> {
  const read: unknown = await onAccount("GET", account, `/coupons/${encodeURIComponent(id)}?expand[]=applies_to`);
  if (!read || typeof read !== "object" || Array.isArray(read)) return false;
  const found = read as Record<string, unknown>;
  const takesOff =
    "percent_off" in expected
      ? found.percent_off === expected.percent_off && (found.amount_off ?? null) === null
      : found.amount_off === expected.amount_off && (found.percent_off ?? null) === null && typeof found.currency === "string" && found.currency.toLowerCase() === expected.currency.toLowerCase();
  return (
    takesOff &&
    found.id === id &&
    found.valid === true &&
    found.duration === (months > 1 ? "repeating" : "once") &&
    (months === 1 || found.duration_in_months === months) &&
    (found.applies_to ?? null) === null &&
    // Ours end with nothing: one that stops at a number of uses or on a day would leave the offer refusing buyers then.
    (found.max_redemptions ?? null) === null &&
    (found.redeem_by ?? null) === null
  );
}
