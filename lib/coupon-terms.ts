/**
 * One coupon of ours read back from a creator's own Stripe account (#4712), after Stripe said its id is taken already:
 * lib/fair-coupon.ts and lib/intro-coupon.ts use it only when it is, word for word, the coupon they would have made.
 */
import { onAccount } from "@/lib/stripe-account";

/**
 * What is noted of a coupon made, or read back and found ours. Until December 2026 the note was "1", written also for a
 * coupon that was not ours (#4712): that one is not trusted, so each such coupon is asked for once more.
 */
export const COUPON_OURS = "2";

/** What the coupon has to say to be used: what it takes off, and for how long. */
export type CouponTerms = { percent_off: number } | { amount_off: number; currency: string };

/**
 * Whether the coupon kept under `id` can be used now and takes exactly `expected` off every product, for `months` monthly
 * payments (1 is once), with no last day and no number of uses. Stripe sends the products a coupon is only for when asked, and null when it is for all of
 * them (https://docs.stripe.com/api/coupons/object, read 25 December 2026: "nullable, includable"): left out, it was
 * not read, and the coupon is not used, as lib/deposit-code.ts takes it.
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
    found.applies_to === null &&
    // Ours end with nothing: one that stops at a number of uses or on a day would leave the offer refusing buyers then.
    (found.max_redemptions ?? null) === null &&
    (found.redeem_by ?? null) === null
  );
}
