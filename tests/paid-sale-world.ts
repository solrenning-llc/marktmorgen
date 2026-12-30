/**
 * Stripe's answer about one paid sale, by its checkout (cs_...) or its payment (pi_...), read with the charge: what an
 * upload of license keys asks before it gives a waiting buyer one (lib/licence-keys.ts moneyOfSale). Null for any other
 * path. `back`: the whole of it was given back.
 */
export function paidSale(path: string, back = false): Record<string, unknown> | null {
  const id = /^(?:\/v1)?\/(?:checkout\/sessions|payment_intents)\/((?:cs|pi)_\w+)$/.exec(path)?.[1];
  if (!id) return null;
  const charge = { object: "charge", id: "ch_PaidSaleWorld01", amount: 4_000, amount_refunded: back ? 4_000 : 0, refunded: back, disputed: false };
  const payment = { id: id.startsWith("pi_") ? id : "pi_PaidSaleWorld01", object: "payment_intent", metadata: {}, latest_charge: charge };
  return id.startsWith("pi_") ? payment : { id, object: "checkout.session", mode: "payment", metadata: {}, payment_intent: payment };
}
