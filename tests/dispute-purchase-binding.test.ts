import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DISPUTE_ID, bindStripeDisputePurchase } from "@/lib/dispute-purchase-binding";
import { addProduct, claimHandle } from "@/lib/store";
function fixture() {
  const charge = { object: "charge", id: "ch_fixture", paid: true, captured: true, created: 200, payment_intent: "pi_fixture", amount: 1000, amount_captured: 1000, currency: "usd" };
  const session = {
    object: "checkout.session", id: "cs_test_fixture0001", mode: "payment", status: "complete", payment_status: "paid",
    metadata: { store: "old-handle", product: "0a1b2c3d4e", title: "Original synthetic title" },
    payment_intent: { object: "payment_intent", status: "succeeded", id: "pi_fixture", latest_charge: charge },
    customer_details: { email: "buyer@example.test" }, amount_total: 1000, currency: "usd", created: 100,
  };
  const dispute = { object: "dispute", id: "du_fixture", charge: "ch_fixture", payment_intent: "pi_fixture", amount: 500, currency: "usd" };
  return { account: "acct_fixture", saleHandles: new Set(["old-handle", "new-handle"]), session, dispute };
}
test("binds partial dispute to original account, payment, buyer and recorded title", () => {
  const bound = bindStripeDisputePurchase(fixture());
  assert.ok(bound);
  assert.equal(bound.disputedAmount, 500);
  assert.equal(bound.amount, 1000);
  assert.equal(bound.buyerEmail, "buyer@example.test");
  assert.equal(bound.title, "Original synthetic title");
  assert.equal(bound.purchase, "cs_test_fixture0001");
  assert.equal(bound.checkoutCreatedAt, 100);
  assert.equal(bound.chargeCreatedAt, 200);
  assert.equal("paidAt" in bound, false);
  assert.equal("submitted" in bound, false);
});
test("a dispute's id is taken in both forms Stripe gives, and in no other", () => {
  for (const [id, bound] of [["du_fixture", true], ["dp_fixture", true], ["idp_fixture", false], ["dx_fixture", false], ["dp_", false]] as const) {
    const input = fixture();
    input.dispute.id = id;
    assert.equal(bindStripeDisputePurchase(input)?.dispute ?? null, bound ? id : null, id);
  }
});
test("a payment that is not by card, whose charge is py_, is bound under the same conditions", () => {
  const other = () => {
    const input = fixture();
    input.session.payment_intent.latest_charge.id = "py_fixture";
    input.dispute.charge = "py_fixture";
    return input;
  };
  const bound = bindStripeDisputePurchase(other());
  assert.equal(bound?.charge, "py_fixture");
  assert.equal(bound?.purchase, "cs_test_fixture0001");
  assert.equal(bound?.disputedAmount, 500);
  // The charge's own evidence is asked for as for a card's, and both records must name the same charge.
  for (const patch of [{ id: "ch_fixture" }, { id: "pyr_fixture" }, { object: "payment" }, { paid: false }, { captured: false }, { amount_captured: undefined }, { amount_captured: 800 }, { payment_intent: "pi_other" }, { currency: "eur" }]) {
    const input = other();
    Object.assign(input.session.payment_intent.latest_charge, patch);
    assert.equal(bindStripeDisputePurchase(input), null, JSON.stringify(patch));
  }
  for (const id of ["pyr_fixture", "re_fixture", "xpy_fixture"]) {
    const input = other();
    input.session.payment_intent.latest_charge.id = id;
    input.dispute.charge = id;
    assert.equal(bindStripeDisputePurchase(input), null, id);
  }
});
test("renames work only through server-resolved sale handles", () => {
  const input = fixture();
  input.saleHandles = new Set(["unrelated"]);
  assert.equal(bindStripeDisputePurchase(input), null);
});
test("different charge or intent cannot borrow another purchase's receipt", () => {
  for (const key of ["charge", "payment_intent"] as const) {
    const input = fixture();
    input.dispute[key] = key === "charge" ? "ch_other" : "pi_other";
    assert.equal(bindStripeDisputePurchase(input), null);
  }
  const input = fixture();
  input.session.payment_intent.latest_charge.payment_intent = "pi_other";
  assert.equal(bindStripeDisputePurchase(input), null);
});
test("unpaid, nonpayment and malformed records never become paid proof", () => {
  for (const patch of [
    { mode: "subscription" }, { payment_status: "unpaid" }, { status: "open" },
    { object: "other" }, { created: NaN }, { created: 201 }, { amount_total: 999 }, { currency: "eur" },
  ]) {
    const input = fixture();
    Object.assign(input.session, patch);
    assert.equal(bindStripeDisputePurchase(input), null);
  }
  assert.equal(bindStripeDisputePurchase({ ...fixture(), session: null }), null);
  assert.equal(bindStripeDisputePurchase({ ...fixture(), dispute: [] }), null);
});
test("oversized dispute, unknown buyer and missing expanded payment fail closed", () => {
  const oversized = fixture(); oversized.dispute.amount = 1001;
  assert.equal(bindStripeDisputePurchase(oversized), null);
  const buyer = fixture(); buyer.session.customer_details.email = "";
  assert.equal(bindStripeDisputePurchase(buyer), null);
  const unexpanded = fixture();
  assert.equal(bindStripeDisputePurchase({ ...unexpanded, session: { ...unexpanded.session, payment_intent: "pi_fixture" } }), null);
  const missing = fixture();
  assert.equal(bindStripeDisputePurchase({ ...missing, dispute: { ...missing.dispute, payment_intent: null } }), null);
});
test("expanded dispute references are supported without changing purchase identifiers", () => {
  const input = fixture();
  const bound = bindStripeDisputePurchase({ ...input, dispute: { ...input.dispute, charge: { id: "ch_fixture" }, payment_intent: { id: "pi_fixture" } } });
  assert.equal(bound?.charge, "ch_fixture");
  assert.equal(bound?.paymentIntent, "pi_fixture");
});

test("authorization without capture or a succeeded intent is not settled purchase proof", () => {
  const authorization = fixture();
  authorization.session.payment_intent.latest_charge.captured = false;
  assert.equal(bindStripeDisputePurchase(authorization), null);
  const partial = fixture();
  partial.session.payment_intent.latest_charge.amount_captured = 800;
  assert.equal(bindStripeDisputePurchase(partial), null);
  const incomplete = fixture();
  incomplete.session.payment_intent.status = "requires_capture";
  assert.equal(bindStripeDisputePurchase(incomplete), null);
});
test("a checkout's id as Stripe gives it, live or test, is bound; anything else is not (#4713)", () => {
  for (const id of ["cs_live_a1SyntheticCheckout01", "cs_test_a1SyntheticCheckout01"]) {
    const input = fixture();
    input.session.id = id;
    assert.equal(bindStripeDisputePurchase(input)?.purchase, id);
  }
  for (const id of ["cs_fixture", "xcs_live_a1SyntheticCheckout01", "cs_live_", "cs_live_short", "cs_other_a1SyntheticCheckout01", "cs_live_a1Synthetic_Checkout01", "cs_live_a1SyntheticCheckout01\n", "pi_a1SyntheticCheckout01", "", null, 7, ["cs_live_a1SyntheticCheckout01"], { id: "cs_live_a1SyntheticCheckout01" }]) {
    const input = fixture();
    (input.session as { id: unknown }).id = id;
    assert.equal(bindStripeDisputePurchase(input), null, String(id));
  }
  const listed = fixture();
  assert.equal(bindStripeDisputePurchase({ ...listed, dispute: { ...listed.dispute, id: [listed.dispute.id] } }), null, "a dispute's id in a list");
});
test("the product of a sale is taken by the id the store really gives, and by no other form", async () => {
  await claimHandle("owner@example.test", "bindshop", "Bind Shop", "");
  const made = await addProduct("owner@example.test", "Guide", "", "19", null);
  assert.ok(made.ok);
  for (const [product, bound] of [[made.product.id, true], ["short", false], ["0A1B2C3D4E", false], ["0a1b2c3d4e:x", false], ["0a1b2c3d4e\n", false], ["a".repeat(41), false]] as const) {
    const input = fixture();
    input.session.metadata.product = product;
    assert.equal(bindStripeDisputePurchase(input)?.product ?? null, bound ? product : null, product);
  }
});
test("the longest dispute id is taken, and the form takes what the server takes", () => {
  const id = "dp_" + "x".repeat(200);
  const input = fixture();
  input.dispute.id = id;
  assert.equal(bindStripeDisputePurchase(input)?.dispute, id);
  const form = readFileSync("components/dispute-purchase-review.tsx", "utf8");
  assert.ok(form.includes(`pattern="${DISPUTE_ID.source.slice(1, -1)}" maxLength={${id.length}}`));
});
