import assert from "node:assert/strict";
import test from "node:test";
import { leverEarnedWords, leverEarnings, type LeverReading, type LeverKey } from "@/lib/lever-earnings";

// #4736 and #4737 (Codex X8): a cart (lib/cart-checkout.ts, metadata cart=yes) writes the products after its first
// under the same bump/bump2/bump3 keys an order bump uses, and a bundle in it under bundle, bump_bundle, bump2_bundle
// or bump3_bundle by its position. On "Grow your sales" a cart's extra products are never order bump money, and a
// bundle in a cart of several products, in any position, is counted at its own price there: the later products' prices
// are kept (<key>_cents), and the first one's is the rest of the subtotal. A bundle sold in its own checkout keeps its rule.
// Synthetic records only; no provider is called.

const now = Date.parse("2026-11-10T12:00:00Z");
const created = Math.floor((now - 3_600_000) / 1000);
function checkout(meta: Record<string, string>, cents: number, off = 0, more: Record<string, unknown> = {}) {
  const row: Record<string, unknown> = { object: "checkout.session", status: "complete", payment_status: "paid", amount_total: cents, currency: "usd", created, metadata: meta, total_details: { amount_discount: off, amount_tax: 0 }, amount_subtotal: cents + off, ...more };
  return { created: created * 1000, cents, currency: "usd", upsell: false, row };
}
const measured = (row: LeverReading["rows"][LeverKey] | undefined) => {
  assert.ok(row && "measured" in row && row.measured, "measured lever");
  return row;
};

test("#4736: a cart's extra products are never counted as order bump money", () => {
  const cart = checkout({ product: "main0001", cart: "yes", bump: "extra001", bump_cents: "1500", bump2: "extra002", bump2_cents: "700" }, 5200);
  const discounted = checkout({ product: "main0001", cart: "yes", bump: "extra001", bump_cents: "1500" }, 4000, 500);
  const realBump = checkout({ product: "main0001", bump: "extra001", bump_cents: "1500" }, 4500);
  const bump = measured(leverEarnings([cart, discounted, realBump], "usd", false, now).rows.bump);
  assert.deepEqual(bump.amounts, [{ currency: "usd", cents: 1500, orders: 1 }], "only the checkout that is not a cart");
  assert.equal(bump.left, 0, "a discounted cart is not an order bump left out either");
});

const POSITIONS: Record<string, string>[] = [
  { product: "bndl0001", cart: "yes", bundle: "item0001,item0002", bump: "extra001", bump_cents: "3200" },
  { product: "extra001", cart: "yes", bump: "bndl0001", bump_cents: "2400", bump_bundle: "item0001,item0002" },
  { product: "extra001", cart: "yes", bump: "extra002", bump_cents: "800", bump2: "bndl0001", bump2_cents: "2400", bump2_bundle: "item0001,item0002" },
  { product: "extra001", cart: "yes", bump: "extra002", bump_cents: "800", bump2: "extra003", bump2_cents: "100", bump3: "bndl0001", bump3_cents: "2400", bump3_bundle: "item0001,item0002" },
];
const bundleOf = (row: ReturnType<typeof checkout>) => {
  const { amounts, left } = measured(leverEarnings([row], "usd", false, now).rows.bundle);
  return [amounts[0].cents, amounts[0].orders, left];
};

test("#4737: the same cart holding a bundle gives it its own price in any position", () => {
  for (const [at, meta] of POSITIONS.entries()) {
    assert.deepEqual(bundleOf(checkout(meta, 5600)), [2400, 1, 0], `position ${at + 1}`);
    assert.deepEqual(bundleOf(checkout(meta, 7100, 0, { amount_subtotal: 5600 })), [2400, 1, 0], `position ${at + 1}, with $15 of shipping and tax`);
  }
  const both = { product: "bndl0001", cart: "yes", bundle: "item0001,item0002", bump: "bndl0002", bump_cents: "2400", bump_bundle: "item0003,item0004", bump2: "extra001", bump2_cents: "1000" };
  assert.deepEqual(bundleOf(checkout(both, 5600)), [4600, 1, 0], "a cart with two bundles is one order, at both prices");
});

test("a cart of one product, a bundle, is counted as that bundle's own checkout", () => {
  const alone = { product: "bndl0001", bundle: "item0001,item0002" };
  const paid = [4400, 500, { amount_subtotal: 2400 }] as const;
  assert.deepEqual(bundleOf(checkout({ ...alone, cart: "yes" }, ...paid)), bundleOf(checkout(alone, ...paid)));
  assert.deepEqual(bundleOf(checkout({ ...alone, cart: "yes" }, ...paid)), [4400, 1, 0]);
});

test("#4737: an amount that is not in the record is left out, never guessed", () => {
  for (const [at, meta] of POSITIONS.entries()) {
    const key = Object.keys(meta).filter((name) => name.endsWith("_cents")).at(-1)!;
    assert.deepEqual(bundleOf(checkout(meta, 5000, 600)), [0, 0, 1], `position ${at + 1}: with a discount`);
    assert.deepEqual(bundleOf(checkout(meta, 5600, 0, { total_details: null })), [0, 0, 1], `position ${at + 1}: a discount that does not read`);
    assert.deepEqual(bundleOf(checkout({ ...meta, [key]: "24.00" }, 5600)), [0, 0, 1], `position ${at + 1}: a price that does not read`);
    assert.deepEqual(bundleOf(checkout({ ...meta, [key]: "9900" }, 5600)), [0, 0, 1], `position ${at + 1}: prices above the total`);
    assert.deepEqual(bundleOf(checkout(meta, 5600, 0, { amount_total: "5600" })), [0, 0, 1], `position ${at + 1}: a total that does not read`);
  }
  for (const amount_subtotal of [undefined, "5600", 5700]) assert.deepEqual(bundleOf(checkout(POSITIONS[0], 5600, 0, { amount_subtotal })), [0, 0, 1], `first, with a subtotal of ${amount_subtotal}`);
  assert.deepEqual(bundleOf(checkout(POSITIONS[1], 5600, 0, { amount_subtotal: undefined })), [2400, 1, 0], "a later one needs no subtotal (a PayPal order keeps none)");
});

test("#4737: a cart that holds only a bundle is all that bundle's", () => {
  const alone = measured(leverEarnings([checkout({ product: "bndl0001", cart: "yes", bundle: "item0001,item0002" }, 2400)], "usd", false, now).rows.bundle);
  assert.deepEqual([alone.amounts, alone.left], [[{ currency: "usd", cents: 2400, orders: 1 }], 0]);
});

test("#4737: a cart with no bundle is no Bundle order", () => {
  const rows = leverEarnings([checkout({ product: "main0001", cart: "yes", bump: "extra001", bump_cents: "1500" }, 4500)], "usd", false, now).rows;
  assert.deepEqual([measured(rows.bundle), measured(rows.bump)].map((row) => [row.amounts, row.left]), [[[{ currency: "usd", cents: 0, orders: 0 }], 0], [[{ currency: "usd", cents: 0, orders: 0 }], 0]]);
});

test("#4737: a bundle sold in its own checkout keeps its rule, and the card says how a cart is counted", () => {
  const own = measured(leverEarnings([checkout({ product: "bndl0001", bundle: "item0001,item0002" }, 2400)], "usd", false, now).rows.bundle);
  assert.deepEqual([own.amounts, own.left], [[{ currency: "usd", cents: 2400, orders: 1 }], 0]);
  const words = leverEarnedWords(own, "bundle", true);
  assert.match(words.how, /In a cart with other products, a bundle is counted at its own price, before tax\./, "the explanation names carts");
  assert.match(leverEarnedWords(own, "bump", true).how, /cart/i, "the order bump explanation says a cart's products are not bumps");
});
