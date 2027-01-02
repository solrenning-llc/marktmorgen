/**
 * #4699 (Codex X8): a code typed on a booking with a deposit is applied by the app itself, outside Stripe's checkout,
 * so every rule of the code must be read before the price is cut. Absent restrictions, a limit or an end date that is
 * not a number, and a page of one row with more rows after it were read as "no rule". Each is now a refusal.
 * Synthetic Stripe stand-in; no real account.
 */
import { depositWithCode, readDepositCode } from "@/lib/deposit-code";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_deposit_code_unread";
const NOW = 1_800_000_000;
const coupon = { id: "c1", percent_off: 25, amount_off: null, currency: null, valid: true, max_redemptions: null, redeem_by: null };
/** What the coupon says of its products: left out, as Stripe does for a code that is for everything; null in some cases below. */
let products: Record<string, unknown> = {};
const row = (over: Record<string, unknown> = {}, couponOver: Record<string, unknown> = {}) => ({
  id: "promo_1",
  code: "SPRING",
  active: true,
  customer: null,
  expires_at: null,
  max_redemptions: null,
  restrictions: { first_time_transaction: false, minimum_amount: null, minimum_amount_currency: null },
  promotion: { type: "coupon", coupon: { ...coupon, ...products, ...couponOver } },
  ...over,
});
let page: Record<string, unknown> = {};
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.pathname === "/v1/promotion_codes") return Response.json(page);
  return Response.json({ error: { message: "unexpected" } }, { status: 404 });
}) as typeof fetch;

const without = (of: Record<string, unknown>, field: string) => Object.fromEntries(Object.entries(of).filter(([key]) => key !== field));
const booking = { priceCents: 10000, deposit: 2500, currency: "usd" as const, nowSeconds: NOW };
async function outcome(data: Record<string, unknown>[], extra: Record<string, unknown> = {}, over: { priceCents?: number; currency?: "usd" | "eur" } = {}): Promise<string> {
  page = { object: "list", has_more: false, data, ...extra };
  const code = await readDepositCode("acct_depcode01", "SPRING");
  if (!code) return "refused: no code";
  const result = depositWithCode(code, { ...booking, ...over });
  return result.ok ? `applied: charged ${result.figures.charged}, rest ${result.figures.rest}` : `refused: ${result.why}`;
}

async function main(): Promise<void> {
  part("A $100 booking, a $25 deposit, a 25% code");
  is("(control) a code proven unrestricted is applied", await outcome([row()]), "applied: charged 2500, rest 5000");
  is("(control) a real end date still in the future is applied", await outcome([row({ expires_at: NOW + 3600 })]), "applied: charged 2500, rest 5000");
  is("(control) an amount off is applied", await outcome([row({}, { percent_off: null, amount_off: 5_000, currency: "usd" })]), "applied: charged 2500, rest 2500");
  const cases = (): [string, Record<string, unknown>[], Record<string, unknown>?][] => [
    ["restrictions absent", [without(row(), "restrictions")]],
    ["restrictions not an object", [row({ restrictions: "none" })]],
    ["first order rule not a yes or no", [row({ restrictions: { first_time_transaction: "false", minimum_amount: null, minimum_amount_currency: null } })]],
    ["max_redemptions as text", [row({ max_redemptions: "5" })]],
    ["the coupon's max_redemptions as text", [row({}, { max_redemptions: "5" })]],
    ["expires_at as text (a past date)", [row({ expires_at: "1700000000" })]],
    ["the coupon's redeem_by as text", [row({}, { redeem_by: "1700000000" })]],
    ...["true", null, undefined, 1].map((valid) => [`the coupon's valid ${JSON.stringify(valid)}`, [row({}, { valid })]] as [string, Record<string, unknown>[]]),
    ...["customer", "expires_at", "max_redemptions"].map((field) => [`${field} not sent`, [without(row(), field)]] as [string, Record<string, unknown>[]]),
    ...["redeem_by", "max_redemptions", "amount_off"].map((field) => [`the coupon's ${field} not sent`, [row({ promotion: { type: "coupon", coupon: without({ ...coupon, ...products }, field) } })]] as [string, Record<string, unknown>[]]),
    // Over an amount off, so that the coupon still has a discount to refuse.
    ["the coupon's percent_off not sent", [row({ promotion: { type: "coupon", coupon: without({ ...coupon, ...products, amount_off: 5_000, currency: "usd" }, "percent_off") } })]],
    ["the minimum not sent", [row({ restrictions: { first_time_transaction: false } })]],
    ["a percent as text beside an amount", [row({}, { percent_off: "25", amount_off: 5_000, currency: "usd" })]],
    ["a percent beside an amount", [row({}, { amount_off: 5_000, currency: "usd" })]],
    ["a page of one row with has_more: true", [row()], { has_more: true }],
    ["a page that does not say whether there is more", [row()], { has_more: undefined }],
  ];
  for (const [what, data, extra] of cases()) is(`${what}: not applied`, (await outcome(data, extra)).startsWith("applied"), false);
  // Before this was corrected, a coupon that left its products out was refused for that alone, whatever else was not
  // read. With null there instead, which Stripe does not send, only the rule each case names can refuse it.
  part("The same, where the coupon's products are null and not left out");
  products = { applies_to: null };
  is("(control) a code proven unrestricted is applied", await outcome([row()]), "applied: charged 2500, rest 5000");
  for (const [what, data, extra] of cases()) is(`${what}: not applied`, (await outcome(data, extra)).startsWith("applied"), false);
  part("Two figures for one currency, and a code that takes nothing off");
  products = {};
  const least = (options: Record<string, unknown>) => [row({ restrictions: { first_time_transaction: false, minimum_amount: 100, minimum_amount_currency: "usd", currency_options: options } })];
  is("(control) a least price in another currency", await outcome(least({ eur: { minimum_amount: 20_000 } })), "applied: charged 2500, rest 5000");
  is("(control) the same, for a booking in it", await outcome(least({ eur: { minimum_amount: 20_000 } }), {}, { currency: "eur" }), "refused: unknown");
  is("eur and EUR: the second does not take the place of the first", await outcome(least({ eur: { minimum_amount: 20_000 }, EUR: { minimum_amount: 100 } }), {}, { currency: "eur" }), "refused: limited");
  is("the code's own currency again, with another least price: not used", await outcome(least({ usd: { minimum_amount: 9_000 } })), "refused: limited");
  is("(control) and with the same one: used", await outcome(least({ usd: { minimum_amount: 100 } })), "applied: charged 2500, rest 5000");
  const amounts = (EUR: number) => [row({}, { percent_off: null, amount_off: 5_000, currency: "usd", currency_options: { eur: { amount_off: 1_000 }, EUR: { amount_off: EUR } } })];
  is("two amounts off for one currency: not used", await outcome(amounts(9_000), {}, { currency: "eur" }), "refused: no code");
  const own = (currency_options: unknown) => [row({}, { percent_off: null, amount_off: 5_000, currency: "usd", currency_options })];
  is("the coupon's own currency again, with another amount off: not used", await outcome(own({ usd: { amount_off: 100 } })), "refused: no code");
  is("(control) and with the same one: used", await outcome(own({ usd: { amount_off: 5_000 } })), "applied: charged 2500, rest 2500");
  for (const unread of ["100", null, 0, 10.5]) {
    is(`one of two amounts for a currency is ${JSON.stringify(unread)}: not used`, await outcome(own({ eur: { amount_off: 9_000 }, EUR: { amount_off: unread } }), {}, { currency: "eur" }), "refused: no code");
  }
  is("(control) the same amount twice: used", await outcome(amounts(1_000), {}, { currency: "eur" }), "applied: charged 2500, rest 6500");
  const small = [row({}, { percent_off: 0.01 })];
  is("(control) a hundredth of a percent of $100 is a cent", await outcome(small), "applied: charged 2500, rest 7499");
  is("of $49.99, it is nothing: refused, never said to be used", await outcome(small, {}, { priceCents: 4999 }), "refused: unknown");
  done();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
