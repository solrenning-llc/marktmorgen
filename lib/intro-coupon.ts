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
import { COUPON_OURS, couponKept, noteOurs, usedAsBefore } from "@/lib/coupon-terms";
import { redisPipeline } from "@/lib/redis";
import { StripeError, onAccount } from "@/lib/stripe-account";
import { introCouponId } from "@/lib/intro-price";

const madeKey = (account: string, id: string) => `nl:intro:c:${account}:${id}`;

/**
 * The coupon's id, made on the account if it is not there yet. Throws when Stripe has neither made nor found it.
 * `again`: Stripe just said it has no such coupon (its creator deleted it), so our note that it was made is not read.
 */
export async function introCoupon(account: string, currency: string, offCents: number, count: number, again = false): Promise<string> {
  const id = introCouponId(currency, offCents, count);
  const [known] = again ? [null] : await redisPipeline([["GET", madeKey(account, id)]]).catch(() => [undefined]);
  if (known === COUPON_OURS) return id;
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
    if (usedAsBefore(known, error)) return id;
    // Made already, by an earlier checkout whose note was lost: it is used, and noted, only
    // if it is what this one should be, for as long and for any product (#4712).
    if (!(error instanceof StripeError) || error.code !== "resource_already_exists") throw error;
    const kept = await couponKept(account, id, { amount_off: offCents, currency }, count).catch((failure: unknown) => {
      if (usedAsBefore(known, failure)) return null;
      throw failure;
    });
    if (kept === null) return id;
    if (!kept) throw new Error(`coupon ${id} is not the introductory price it should be`);
  }
  await redisPipeline([noteOurs(madeKey(account, id), again || known !== null)]).catch(() => undefined);
  return id;
}
