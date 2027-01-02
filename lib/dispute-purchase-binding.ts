/**
 * Bind records fetched on the creator's connected Stripe account.
 * Pure validation only: no network call, submission, delivery reopening or retention.
 * Server callers must supply the actual account used for all three Stripe reads,
 * and the store's saleHandles; none of those values may come from a buyer payload.
 */
type Row = Record<string, unknown>;
function row(value: unknown): Row | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : null;
}
function id(value: unknown, prefix: string): string | null {
  const raw = typeof value === "string" ? value : row(value)?.id;
  return typeof raw === "string" && new RegExp("^" + prefix + "_[A-Za-z0-9]{1,128}$").test(raw) ? raw : null;
}
/**
 * A dispute's id as Stripe gives it: du_ in the API reference (docs.stripe.com/api/disputes/object), dp_ in Stripe's own
 * recorded dispute (stripe/openapi, openapi/fixtures3.json), both read 27 December 2026 (#6097).
 */
export const DISPUTE_ID = /^d[pu]_[A-Za-z0-9]{1,200}$/;
/** A checkout's id as Stripe gives it, cs_live_ or cs_test_ and its own letters (#4713), as the store's other readers take it. */
export const DISPUTED_CHECKOUT = /^cs_(?:test|live)_[A-Za-z0-9]{10,200}$/;
/** A product's id as the store makes it (freshId, lib/store.ts: ten letters and digits), in the form the store's other readers take. */
export const DISPUTED_PRODUCT = /^[a-z0-9]{6,40}$/;
/** A charge's id is ch_ for a card and py_ for some other ways to pay; the object is a charge in both (as lib/closing-refunds.ts). */
const CHARGE = "(?:ch|py)";
function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}
export type StripePurchaseBinding = {
  account: string; dispute: string; purchase: string; charge: string; paymentIntent: string;
  buyerEmail: string; product: string; title: string | null;
  checkoutCreatedAt: number; chargeCreatedAt: number; amount: number; disputedAmount: number; currency: string;
};
/**
 * This initial adapter supports fully captured Checkout payments with an expanded charge, whichever way to pay made it.
 * Missing/mismatched records, subscription invoices and payments with no charge return
 * null; callers must show unavailable evidence rather than guess a relationship.
 */
export function bindStripeDisputePurchase(input: {
  account: string;
  saleHandles: ReadonlySet<string>;
  dispute: unknown;
  session: unknown;
}): StripePurchaseBinding | null {
  const dispute = row(input.dispute);
  const session = row(input.session);
  if (!dispute || !session || !id(input.account, "acct") ||
      dispute.object !== "dispute" || session.object !== "checkout.session" ||
      typeof dispute.id !== "string" || !DISPUTE_ID.test(dispute.id) || typeof session.id !== "string" || !DISPUTED_CHECKOUT.test(session.id) ||
      session.mode !== "payment" || session.status !== "complete" || session.payment_status !== "paid") return null;
  const metadata = row(session.metadata);
  if (!metadata || typeof metadata.store !== "string" || !input.saleHandles.has(metadata.store) ||
      typeof metadata.product !== "string" || !DISPUTED_PRODUCT.test(metadata.product)) return null;
  const intent = row(session.payment_intent);
  const charge = row(intent?.latest_charge);
  const paymentIntent = id(intent, "pi");
  const chargeId = id(charge, CHARGE);
  if (!intent || !charge || intent.object !== "payment_intent" || charge.object !== "charge" ||
      !paymentIntent || !chargeId || intent.status !== "succeeded" || charge.paid !== true || charge.captured !== true ||
      id(dispute.charge, CHARGE) !== chargeId ||
      id(dispute.payment_intent, "pi") !== paymentIntent ||
      id(charge.payment_intent, "pi") !== paymentIntent) return null;
  if (!integer(session.amount_total) || !integer(charge.amount) || !integer(charge.amount_captured) || !integer(dispute.amount) ||
      session.amount_total <= 0 || charge.amount !== session.amount_total || charge.amount_captured !== charge.amount ||
      dispute.amount <= 0 || dispute.amount > charge.amount ||
      !integer(session.created) || !integer(charge.created) || charge.created < session.created ||
      typeof session.currency !== "string" || !/^[a-z]{3}$/.test(session.currency) ||
      charge.currency !== session.currency || dispute.currency !== session.currency) return null;
  const details = row(session.customer_details);
  const email = details?.email;
  if (typeof email !== "string" || email.length > 254 || email !== email.trim() ||
      !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return null;
  return {
    account: input.account, dispute: dispute.id as string, purchase: session.id as string,
    charge: chargeId, paymentIntent, buyerEmail: email,
    product: metadata.product,
    title: typeof metadata.title === "string" && metadata.title.length <= 480 ? metadata.title : null,
    checkoutCreatedAt: session.created, chargeCreatedAt: charge.created, amount: charge.amount, disputedAmount: dispute.amount, currency: session.currency,
  };
}
