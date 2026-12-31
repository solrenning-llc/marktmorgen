/**
 * The coupons on a creator's own Stripe account that take a fair price for a
 * country off at checkout (lib/fair-price.ts): one per percentage, made the
 * first time a buyer needs it and kept from then on, as a sale's coupon is.
 *
 * Its id is fixed (mm_fair_<percent>), so a second checkout racing the first
 * finds the same coupon rather than making another. Its name is what Stripe
 * shows the buyer beside the amount taken off.
 *
 * A member price (lib/member-price.ts, 620 [SZ4]) is taken off the same way,
 * with its own coupons (mm_member_<percent>, named "Member price"), and its
 * checkout belongs to a customer made on the same account with the proved
 * address (memberCustomer), so the buyer cannot type another one over it.
 */
import { createHash } from "node:crypto";
import { COUPON_OURS, couponKept, noteOurs, usedAsBefore } from "@/lib/coupon-terms";
import { redisPipeline } from "@/lib/redis";
import { StripeError, onAccount } from "@/lib/stripe-account";
import { fairCouponId } from "@/lib/fair-price";
import { memberCouponId } from "@/lib/member-price-rules";

const madeKey = (account: string, percent: number) => `nl:fair:c:${account}:${percent}`;
const memberMadeKey = (account: string, percent: number) => `nl:member:c:${account}:${percent}`;

/**
 * The coupon's id, made on the account if it is not there yet. Throws when Stripe has neither made nor found it.
 * `again`: Stripe just said it has no such coupon (its creator deleted it), so our note that it was made is not read.
 */
export async function fairCoupon(account: string, percent: number, again = false): Promise<string> {
  return percentCoupon(account, percent, fairCouponId(percent), madeKey(account, percent), "Fair price for your country", "fair-price", "fair price", again);
}

/**
 * A member price's coupon (lib/member-price.ts, 620 [SZ4]): the same, one per
 * percentage, named so the buyer sees on Stripe's page why the price is lower.
 */
export async function memberCoupon(account: string, percent: number, again = false): Promise<string> {
  return percentCoupon(account, percent, memberCouponId(percent), memberMadeKey(account, percent), "Member price", "member-price", "member price", again);
}

async function percentCoupon(account: string, percent: number, id: string, key: string, name: string, purpose: string, what: string, again: boolean): Promise<string> {
  const [known] = again ? [null] : await redisPipeline([["GET", key]]).catch(() => [undefined]);
  if (known === COUPON_OURS) return id;
  try {
    const made: unknown = await onAccount(
      "POST",
      account,
      "/coupons",
      new URLSearchParams({
        id,
        percent_off: String(percent),
        duration: "once",
        name,
        "metadata[made_by]": "marktmorgen",
        "metadata[purpose]": purpose,
      }),
    );
    // Used and kept as made only when the answer is the coupon asked for (Codex X8-20261119-0917): an empty answer,
    // another coupon's or an id that is not that text proves nothing was made, so nothing is kept and the checkout fails.
    if (!made || typeof made !== "object" || Array.isArray(made) || !Object.hasOwn(made, "id") || (made as { id?: unknown }).id !== id) {
      throw new Error(`Stripe did not confirm the ${what} coupon it was asked to make`);
    }
  } catch (error) {
    if (usedAsBefore(known, error)) return id;
    // Made already, by an earlier checkout whose note was lost: it is used, and noted, only
    // if it is what this one should be, for any product (#4712).
    if (!(error instanceof StripeError) || error.code !== "resource_already_exists") throw error;
    const kept = await couponKept(account, id, { percent_off: percent }, 1).catch((failure: unknown) => {
      if (usedAsBefore(known, failure)) return null;
      throw failure;
    });
    if (kept === null) return id;
    if (!kept) throw new Error(`coupon ${id} is not the ${what} it should be`);
  }
  await redisPipeline([noteOurs(key, again || known !== null)]).catch(() => undefined);
  return id;
}

const CUSTOMER_ID = /^cus_[A-Za-z0-9]{6,64}$/;
/** An address as lib/auth.ts normaliseEmail keeps it (trimmed, lower case), without importing the sign-in module here. */
const sameAddress = (email: string) => email.trim().toLowerCase();
/** Calls to the creator's Stripe account a member's checkout makes for its customer, inside the member price's read (tests/member-price.test.ts). */
export const MEMBER_CUSTOMER_STRIPE_CALLS = 1;

/**
 * The customer a member price's checkout belongs to (620 [SZ4]; Codex X4 on
 * #2999): made on the creator's own account with the address the member
 * price was proved for. customer_email is only a prefill the buyer may type
 * over on Stripe's page, and the delivery reads the address typed there
 * first; a customer that already has an address is shown and cannot be
 * changed, so the purchase at the member price is the member's own.
 *
 * One call, with a key for the account and the address, so a retry within
 * Stripe's day of keys finds the same customer rather than making another.
 * Throws when Stripe made none, or answered with an id not in a customer's
 * shape or an address other than the one sent (rule 24): the checkout then
 * does not open at the member price.
 */
export async function memberCustomer(account: string, email: string): Promise<string> {
  const key = `mm-member-customer:${createHash("sha256").update(`${account}\n${email}`).digest("hex")}`;
  const made = await onAccount(
    "POST",
    account,
    "/customers",
    new URLSearchParams({ email, "metadata[made_by]": "marktmorgen", "metadata[purpose]": "member-price" }),
    undefined,
    key,
  );
  if (typeof made.id !== "string" || !CUSTOMER_ID.test(made.id) || typeof made.email !== "string" || sameAddress(made.email) !== sameAddress(email)) {
    throw new Error("Stripe answered a member's customer in an unknown shape");
  }
  return made.id;
}
