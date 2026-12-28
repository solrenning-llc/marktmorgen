import { previewKnown } from "@/lib/tier-switch";
import { dueNow } from "@/lib/tier-rules";
import { is, done } from "./check";

const at = 1_800_000_000;
const of = { currency: "usd", customer: "cus_Known1" };
const invoice = (amount: number, over: Record<string, unknown> = {}) => ({ currency: "usd", customer: "cus_Known1", starting_balance: 0, ...over,
  lines: { object: "list", has_more: false, data: [{ amount, proration: true, period: { start: at } }] } });
for (const amount of [0, -500, 1240]) {
  const value = invoice(amount);
  is(`known complete preview retains ${amount} cents`, [previewKnown(value, of), dueNow(value, at)], [true, amount]);
}
is("unsafe cents remain unknown", previewKnown(invoice(Number.MAX_SAFE_INTEGER + 1), of), false);
// #4719: the amount shown before a yes is for the customer asked about, in the currency the membership is paid in.
is("another currency, or none, is not this membership's price", [previewKnown(invoice(1240, { currency: "jpy" }), of), previewKnown(invoice(1240, { currency: undefined }), of), previewKnown(invoice(1240, { currency: "" }), of)], [false, false, false]);
is("another customer's, or one that names none, is not either", [previewKnown(invoice(1240, { customer: "cus_Another1" }), of), previewKnown(invoice(1240, { customer: undefined }), of), previewKnown(invoice(1240, { customer: null }), of), previewKnown(invoice(1240, { customer: { id: "cus_Another1" } }), of)], [false, false, false, false]);
is("the customer named whole is read by its id", previewKnown(invoice(1240, { customer: { id: "cus_Known1", object: "customer" } }), of), true);
is("no preview at all is not one", [null, undefined, "in_1", []].map((none) => previewKnown(none, of)), [false, false, false, false]);
done();
