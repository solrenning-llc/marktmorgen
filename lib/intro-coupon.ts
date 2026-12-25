/**
 * The coupons on a creator's own Stripe account that take a membership's
 * introductory price off at checkout (lib/intro-price.ts): one per currency,
 * amount taken off and number of payments, made the first time a buyer needs
 * it and kept from then on, as a fair price's coupon is (lib/fair-coupon.ts).
 *
 * Its id is fixed, so a second checkout racing the first finds the same
 * coupon rather than making another. Its name is what Stripe shows the buyer
 * beside the amount taken off.
 */
import { redisPipeline } from "@/lib/redis";
import { StripeError, onAccount } from "@/lib/stripe-account";
import { introCouponId } from "@/lib/intro-price";
import { addMonthsMs } from "@/lib/allowance-window";

const madeKey = (account: string, id: string) => `nl:intro:c:${account}:${id}`;

/**
 * How many months the coupon lasts so that it covers the first `count` monthly payments, the first of them taken at
 * `firstChargeAt` (seconds). Stripe counts a coupon's months from the day the membership begins, not from its first
 * payment: a member brought over from another platform who has paid there for two more months would otherwise pay the
 * introductory price once and not the three times the page says. So it lasts the fewest months that end after the last
 * of those payments. They are counted when the checkout opens. The membership begins when it is paid, up to a day later,
 * and the coupon's months then end a little later too. Never a payment short; near the end of a month, or when it is paid
 * later than it was opened, no whole number of months fits and one payment more is at the introductory price, which is
 * the buyer's gain.
 * A single payment needs none: that coupon is for the first charge, whenever it is.
 */
export function introCouponMonths(count: number, firstChargeAt: number | null, now = Date.now()): number {
  if (count <= 1 || !firstChargeAt) return count;
  const last = addMonthsMs(firstChargeAt * 1000, count - 1);
  let months = count;
  while (addMonthsMs(now, months) <= last) months += 1;
  return months;
}

/** The coupon's id, made on the account if it is not there yet. Throws when Stripe has neither made nor found it. */
export async function introCoupon(account: string, currency: string, offCents: number, count: number): Promise<string> {
  const id = introCouponId(currency, offCents, count);
  const [known] = await redisPipeline([["GET", madeKey(account, id)]]).catch(() => [null]);
  if (known === "1") return id;
  try {
    const made: unknown = await onAccount(
      "POST",
      account,
      "/coupons",
      new URLSearchParams({
        id,
        amount_off: String(offCents),
        currency,
        // The first payment, or the first months of a monthly membership: then the regular price, by itself.
        duration: count > 1 ? "repeating" : "once",
        ...(count > 1 ? { duration_in_months: String(count) } : {}),
        name: "Introductory price",
        "metadata[made_by]": "marktmorgen",
        "metadata[purpose]": "intro-price",
      }),
    );
    // Used and kept as made only when the answer is the coupon asked for (Codex X8-20261119-0917): an empty answer,
    // another coupon's or an id that is not that text proves nothing was made, so nothing is kept and the checkout fails.
    if (!made || typeof made !== "object" || Array.isArray(made) || !Object.hasOwn(made, "id") || (made as { id?: unknown }).id !== id) {
      throw new Error("Stripe did not confirm the introductory coupon it was asked to make");
    }
  } catch (error) {
    // Made already, by an earlier checkout whose note was lost: it is used only
    // if it takes off what this one should, for as long.
    if (!(error instanceof StripeError) || error.code !== "resource_already_exists") throw error;
    const found = (await onAccount("GET", account, `/coupons/${encodeURIComponent(id)}`)) as {
      amount_off?: unknown;
      currency?: unknown;
      duration?: unknown;
      duration_in_months?: unknown;
      valid?: unknown;
    };
    const same =
      Number(found.amount_off) === offCents &&
      String(found.currency).toLowerCase() === currency.toLowerCase() &&
      found.duration === (count > 1 ? "repeating" : "once") &&
      (count > 1 ? Number(found.duration_in_months) === count : true) &&
      found.valid !== false;
    if (!same) throw new Error(`coupon ${id} is not the introductory price it should be`);
  }
  await redisPipeline([["SET", madeKey(account, id), "1"]]).catch(() => undefined);
  return id;
}
