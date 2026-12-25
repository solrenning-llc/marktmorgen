/**
 * The VAT on top is charged at a rate that holds until the buyer can no longer pay (#5835), so what a checkout does with
 * its closing time decides whether it may be opened. Through both checkouts, one product's (lib/store-checkout.ts) and a
 * cart's (lib/cart-checkout.ts), with the clock on the official table's last day and Stripe a stand-in for `fetch`:
 *   - a checkout that closes sooner than Stripe's day, because it holds a limited unit or because the buyer asked for a
 *     reminder, is judged by its own closing time, and one that says nothing by Stripe's day;
 *   - when Stripe refuses the reminder's fields and the checkout is asked for again without them, it still closes when
 *     its rate was held to;
 *   - the rate is judged again at each request, by the clock at that moment;
 *   - without VAT, the bodies are the ones sent before.
 * Nothing real is reached, and nothing collects today (tests/eu-vat-collect-card.test.ts).
 */
process.env.RESEND_API_KEY ??= "re_test_vat_closing_time_stand_in";
process.env.STRIPE_SECRET_KEY = "sk_test_vat_closing_time_only";
import { addProduct, claimHandle, ensureStatsId, setProductLink, setRecovery, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readProduct } from "@/lib/catalog";
import { createCheckout } from "@/lib/store-checkout";
import { createCartCheckout } from "@/lib/cart-checkout";
import { EuVatCollectRefused, vatHoldsUntilClosed } from "@/lib/eu-vat-collect";
import { EU_VAT_RATES, EU_VAT_RATES_VALID_UNTIL } from "@/lib/eu-vat-amount";
import { UK_VAT_RATE_VALID_UNTIL } from "@/lib/uk-vat";
import { TEST_CONSENT } from "./digital-consent-fixture";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const HOUR = 3_600_000;
const NativeDate = Date;
let clock = NativeDate.now();
/** The clock every part of the checkout reads, set by the test. */
class TestDate extends NativeDate {
  constructor(...given: unknown[]) {
    if (given.length === 0) super(clock);
    else super(...(given as [number]));
  }
  static now(): number {
    return clock;
  }
}

const sent: URLSearchParams[] = [];
/** What Stripe answers to each checkout asked for, in order; opened when there is nothing left. */
let answers: (() => Response)[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const path = new URL(String(input)).pathname.replace(/^\/v1/, "");
  if (path === "/checkout/sessions" && init?.method === "POST") {
    sent.push(new URLSearchParams(String(init.body)));
    const answer = answers.shift();
    return answer ? answer() : new Response(JSON.stringify({ id: `cs_test_${"t".repeat(24)}`, url: "https://checkout.stripe.com/c/pay/test" }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;
/** Stripe refuses the reminder's fields, `later` milliseconds after it was asked. */
const noReminders = (later = 0) => () => {
  clock += later;
  return new Response(JSON.stringify({ error: { type: "invalid_request_error", message: "consent_collection[promotions] is not available" } }), { status: 400 });
};

const ORIGIN = "https://marktmorgen.com";
const OWNER = "vatclosing@example.com";

async function main(): Promise<void> {
  await claimHandle(OWNER, "vatclosingshop", "VAT Closing Shop", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestVatClose1", true);
  await setSubscription(OWNER, { customerId: "cus_VatClosing01", subscriptionId: "sub_VatClosing01", active: true, period: paidPeriod() });
  const ids: string[] = [];
  for (const [title, price] of [["Pattern pack", "29"], ["Stitch guide", "15"]]) {
    const made = await addProduct(OWNER, title, "", price, null);
    if (!made.ok) throw new Error("no product");
    await setProductLink(OWNER, made.product.id, "https://example.com/pack");
    ids.push(made.product.id);
  }
  const plain = (await storeForEmail(OWNER))!;
  const products = await Promise.all(ids.map(async (id) => (await readProduct(plain, id))!));
  const asked = await setRecovery(OWNER, { enabled: true, address: "9 Kiln Road, Portland, OR 97201", asks: true });
  if (!asked.ok) throw new Error("no reminders");
  const reminding = asked.store;

  // When the code stops holding a rate: 21:00 UTC on the table's last day. It takes the Member States' clocks to be three
  // hours ahead of UTC all year, the most any of them is, in summer time (EU_AHEAD_MS, lib/eu-vat-collect.ts).
  const ends = NativeDate.parse(`${EU_VAT_RATES_VALID_UNTIL}T21:00:00Z`);
  globalThis.Date = TestDate as DateConstructor;

  type Extras = { held?: boolean; remind?: string; country?: string; vat?: boolean };
  const doors = [
    ["one product", (store: typeof plain, extras: object) => createCheckout(store, products[0], ORIGIN, undefined, extras)],
    ["a cart", (store: typeof plain, extras: object) => createCartCheckout(store, products, ORIGIN, extras)],
  ] as const;
  for (const [name, door] of doors) {
    /** Opened `minutes` before the rate ends: what came of it, and when each body sent to Stripe closes, in minutes from then. */
    const open = async (store: typeof plain, minutes: number, { country = "DE", vat = true, ...extras }: Extras, replies: (() => Response)[] = []) => {
      clock = ends - minutes * 60_000;
      const from = clock;
      answers = replies;
      const before = sent.length;
      const euVat = vat ? { euVat: { country, rates: EU_VAT_RATES, costsCents: () => 12 } } : {};
      const said = await door(store, { digitalConsent: TEST_CONSENT, ...euVat, ...extras }).then(() => "opened", (error: unknown) => (error instanceof EuVatCollectRefused ? "refused" : String(error)));
      return [said, ...sent.slice(before).map((body) => (body.has("expires_at") ? Math.round((Number(body.get("expires_at")) * 1000 - from) / 60_000) : "a day"))];
    };

    part(`${name}: judged by when it closes`);
    is("says nothing: Stripe's day, and the hour more", [await open(plain, 25 * 60 + 1, {}), await open(plain, 25 * 60 - 1, {})], [["opened", "a day"], ["refused"]]);
    is("holds a limited unit: its own 31 minutes", [await open(plain, 32, { held: true }), await open(plain, 31, { held: true })], [["opened", 31], ["refused"]]);
    is("a reminder the buyer asked for: its hour", [await open(plain, 61, { remind: "yes" }), await open(plain, 60, { remind: "yes" })], [["opened", 60], ["refused"]]);
    is("a store whose checkouts ask for reminders: the same hour", [await open(reminding, 61, {}), await open(reminding, 60, {})], [["opened", 60], ["refused"]]);
    is("a store with reminders, holding a unit: the unit's time", [await open(reminding, 32, { held: true }), await open(reminding, 31, { held: true })], [["opened", 31], ["refused"]]);

    part(`${name}: Stripe refuses the reminder's fields`);
    is("asked again without them, it closes when it would have", await open(reminding, 61, {}, [noReminders()]), ["opened", 60, 60]);
    is("and the second body asks for no reminder", [sent.at(-1)!.has("after_expiration[recovery][enabled]"), sent.at(-1)!.has("consent_collection[promotions]"), sent.at(-2)!.has("after_expiration[recovery][enabled]")], [false, false, true]);
    is("a held unit's time is counted again from the second request, and the rate judged with it", [await open(reminding, 34, { held: true }, [noReminders(2 * 60_000)]), await open(reminding, 32, { held: true }, [noReminders(2 * 60_000)])], [["opened", 31, 33], ["refused", 31]]);
    is("the UK's rate is judged again too", [await open(reminding, -3 * 60 + 34, { held: true, country: "GB" }, [noReminders(2 * 60_000)]), await open(reminding, -3 * 60 + 32, { held: true, country: "GB" }, [noReminders(2 * 60_000)])], [["opened", 31, 33], ["refused", 31]]);

    part(`${name}: without VAT, nothing changes`);
    is("past the table's last day it opens, a day, 31 minutes or an hour", [await open(plain, -600, { vat: false }), await open(plain, -600, { vat: false, held: true }), await open(plain, -600, { vat: false, remind: "yes" })], [["opened", "a day"], ["opened", 31], ["opened", 60]]);
    is("and once the reminder's fields are refused, it is Stripe's day again", await open(reminding, -600, { vat: false }, [noReminders()]), ["opened", 60, "a day"]);
  }

  part("The rate held to, asked on its own");
  const holds = (country: string, minutes: number, closes: number | string | null, now = ends) => {
    const body = new URLSearchParams({ "line_items[0][price_data][currency]": country === "GB" ? "gbp" : "eur" });
    if (closes !== null) body.set("expires_at", typeof closes === "string" ? closes : String((now + closes * 60_000) / 1000));
    try {
      vatHoldsUntilClosed(body, { country, now: new NativeDate(now - minutes * 60_000), rates: EU_VAT_RATES });
      return "holds";
    } catch (error) {
      return error instanceof EuVatCollectRefused ? "refused" : String(error);
    }
  };
  const ukEnds = NativeDate.parse(`${UK_VAT_RATE_VALID_UNTIL}T00:00:00Z`) + 24 * HOUR;
  is("Germany: until the last moment, and not after", [holds("DE", 60, -1), holds("DE", 60, 0)], ["holds", "refused"]);
  is("the UK: until its own midnight", [holds("GB", 60, -1, ukEnds), holds("GB", 60, 0, ukEnds)], ["holds", "refused"]);
  is("no closing time is Stripe's day and an hour", [holds("DE", 25 * 60 + 1, null), holds("DE", 25 * 60, null)], ["holds", "refused"]);
  is("an end that has passed, or that cannot be read, refuses", [holds("DE", 60, -61), holds("DE", 60, "soon"), holds("DE", 60, "0")], ["refused", "refused", "refused"]);
  // Twelve digits of seconds reach past the year 9999, which is written with a sign and compares as text before 2026.
  is("an end later than Stripe keeps any checkout open refuses, however far", [holds("DE", 72 * 60, -46 * 60), holds("DE", 60, "253402300800"), holds("DE", 60, "999999999999"), holds("GB", 60, "253402300800")], ["refused", "refused", "refused", "refused"]);
  globalThis.Date = NativeDate;
  done();
}

void main();
