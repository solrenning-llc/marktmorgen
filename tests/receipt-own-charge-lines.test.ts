/**
 * A sale's receipt PDF (lib/receipt-pdf.ts, receiptFrom) says only what this
 * sale's own payment shows.
 *
 * - Its date, the amount given back and whether it was refunded or disputed
 *   come from the payment's charge, and a charge is used only when it names
 *   that payment. Another payment's charge, even one of the same amount, is
 *   unreadable, never this sale's refund or its "refunded" (#4437).
 * - Its lines are printed only when each is listed once. A page that repeats a
 *   line in place of another does not show what was bought, even when its
 *   amounts add up to the subtotal (#4445).
 */
import { receiptFrom } from "@/lib/receipt-pdf";
import { done, is } from "./check";

const REF = "cs_test_a1B2c3D4e5F6g7H8i9J0";
const HANDLE = "harborreceipts";
const INTENT = "pi_1TestReceipt0001";
const OTHER = "pi_OtherSynthetic01";
const UNREADABLE = { ok: false, why: "unreadable" };

function paidSession(charge: Record<string, unknown> = {}, intent: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: REF, object: "checkout.session", mode: "payment", status: "complete", payment_status: "paid", currency: "usd",
    amount_subtotal: 5400, amount_total: 5260, total_details: { amount_discount: 500, amount_shipping: 0, amount_tax: 360 },
    customer_details: { email: "dana@example.com" }, metadata: { store: HANDLE, product: "p1" },
    payment_intent: {
      id: INTENT, object: "payment_intent", status: "succeeded", amount: 5260, currency: "usd",
      latest_charge: {
        id: "ch_1TestReceipt0001", object: "charge", payment_intent: INTENT, paid: true, status: "succeeded",
        amount: 5260, amount_refunded: 0, refunded: false, disputed: false, currency: "usd", created: 1_790_000_000, ...charge,
      },
      ...intent,
    },
  };
}
const row = (id: string, description: string) => ({ id, object: "item", description, quantity: 1, amount_subtotal: 2700, amount_total: 2700, currency: "usd" });
const first = row("li_EqualSynthetic01", "First paid product");
const second = row("li_EqualSynthetic02", "Second paid product");
const linesPage = (rows: Record<string, unknown>[] = [first, second]) => ({ object: "list", has_more: false, data: rows });
const seller = { name: "Harbor Kitchen", address: "12 Pier Road, Portland, ME 04101, USA", handles: new Set([HANDLE]) };

async function main(): Promise<void> {
  const own = receiptFrom(seller, REF, paidSession({ amount_refunded: 1200 }), linesPage());
  is("control: the payment's own charge reads, with what was given back", own.ok ? own.receipt.refunded : null, 1200);
  is("control: the payment's own charge, refunded in full, says refunded", receiptFrom(seller, REF, paidSession({ amount_refunded: 5260, refunded: true }), linesPage()), { ok: false, why: "refunded" });
  is("a charge that gives its payment as an object is read by that object's id", receiptFrom(seller, REF, paidSession({ payment_intent: { id: INTENT } }), linesPage()).ok, true);

  is("another payment's charge is unreadable, never this sale's refund", receiptFrom(seller, REF, paidSession({ payment_intent: OTHER, amount_refunded: 1200 }), linesPage()), UNREADABLE);
  is("another payment's charge, refunded in full, is unreadable, not refunded", receiptFrom(seller, REF, paidSession({ payment_intent: OTHER, amount_refunded: 5260, refunded: true }), linesPage()), UNREADABLE);
  is("another payment's disputed charge is unreadable, not disputed", receiptFrom(seller, REF, paidSession({ payment_intent: { id: OTHER }, disputed: true }), linesPage()), UNREADABLE);
  is("a charge that names no payment cannot be tied to this one", receiptFrom(seller, REF, paidSession({ payment_intent: null }), linesPage()), UNREADABLE);
  is("nor can any charge be tied to a payment with no id", receiptFrom(seller, REF, paidSession({ payment_intent: undefined }, { id: undefined }), linesPage()), UNREADABLE);
  is("nor to one whose id is empty", receiptFrom(seller, REF, paidSession({ payment_intent: "" }, { id: "" }), linesPage()), UNREADABLE);

  const distinct = receiptFrom(seller, REF, paidSession(), linesPage());
  is("control: two lines of equal value are both printed", distinct.ok ? distinct.receipt.lines.map((line) => line.description) : null, ["First paid product", "Second paid product"]);
  is("a line repeated in place of another is unreadable", receiptFrom(seller, REF, paidSession(), linesPage([first, first])), UNREADABLE);
  is("also when only its id repeats", receiptFrom(seller, REF, paidSession(), linesPage([first, { ...second, id: first.id }])), UNREADABLE);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
