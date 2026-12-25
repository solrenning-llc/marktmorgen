/**
 * After paying for a membership with a free trial, or one moved from another platform, the page names the first charge
 * its checkout was made with, whatever the creator charges now (#4723). The email: tests/yearly-trial-first-charge.test.ts.
 *
 * The real page over the in-memory store of the tests; only what was bought is answered by the test instead of Stripe
 * (tests/i18n-thanks-bundle-heading-world.ts). Every name and address is synthetic.
 */
import { renderToReadableStream } from "react-dom/server";
import ThanksPage from "@/app/[handle]/thanks/page";
import { answerOrder } from "./i18n-thanks-bundle-heading-world";
import { readListing } from "@/lib/catalog";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setProductYearly, setSubscription, storeForEmail } from "@/lib/store";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const OWNER = "kiln@example.com";
const SESSION = "cs_test_firstcharge0000000000000";
globalThis.fetch = (async () => new Response(JSON.stringify({ id: "e" }), { status: 200 })) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "kiln", "Kiln", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_kiln00000001", subscriptionId: "sub_kiln00000001", active: true, tier: "creator", period: paidPeriod() });
  // What it costs now: $25 a month, or $220 a year. The orders below were made at $20 and $200.
  const made = await addProduct(OWNER, "Supper Club", "", "25", { interval: "month", trialDays: 7, payments: 0 });
  if (!made.ok || !(await setProductYearly(OWNER, made.product.id, { cents: 22000 })).ok) throw new Error("no membership");
  const product = (await readListing((await storeForEmail(OWNER))!, made.product.id))!;
  const now = Math.floor(Date.now() / 1000);

  /** Which of the four prices the page names, for an order with this metadata. */
  const named = async (metadata: Record<string, string>, more: object, discounts: unknown = [], subscription: unknown = "sub_kilnmember01"): Promise<string[]> => {
    answerOrder({
      state: "paid", product, option: null, file: null, link: null, amount: 0, email: "buyer@example.com", secondsLeft: 86_400, call: null,
      bumps: [], items: null, created: now, upsellKey: null, plan: null, buyerKey: null, news: false, clicks: false,
      trialDays: 0, firstChargeAt: 0, endsAfter: 0, answers: [], record: { id: SESSION, metadata, discounts, subscription }, membership: null, reference: SESSION,
      gift: null, group: null, preorder: false, currency: "usd", reusable: false, ...more,
    } as never);
    answering(new Request(`https://marktmorgen.com/@kiln/thanks?session_id=${SESSION}`, { headers: { "x-forwarded-for": "203.0.113.9" } }));
    const tree = (await ThanksPage({ params: Promise.resolve({ handle: "@kiln" }), searchParams: Promise.resolve({ session_id: SESSION }) })) as React.ReactElement;
    const stream = await renderToReadableStream(tree, { onError: () => {} });
    await stream.allReady;
    const html = (await new Response(stream).text()).replace(/<!--.*?-->/g, "");
    if (!html.includes("Supper Club")) throw new Error("the page was not drawn");
    const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    return ["$200", "$220", "$20", "$25"].filter((price) => new RegExp(`\\${price}(?![0-9])`).test(main));
  };

  part("A free trial");
  const trial = { trialDays: 7 };
  is("paid yearly: the $200 of its checkout", await named({ trial_days: "7", every: "year", first_cents: "20000" }, trial), ["$200"]);
  is("paid monthly: the $20 of its checkout", await named({ trial_days: "7", first_cents: "2000" }, trial), ["$20"]);
  is("an order that keeps no figure names none", await named({ trial_days: "7", every: "year" }, trial), []);
  is("a code typed on Stripe's page: none", await named({ trial_days: "7", first_cents: "2000" }, trial, [{ coupon: null, promotion_code: "promo_1" }]), []);

  part("A membership switched in its free trial");
  const at = (...amounts: number[]) => ({ id: "sub_kilnmember01", items: { data: amounts.map((unit_amount) => ({ price: { unit_amount } })) } });
  const bought = { trial_days: "7", first_cents: "2000" };
  is("still at the $20 it was bought at: $20", await named(bought, trial, [], at(2000)), ["$20"]);
  is("now at another price: none is named, never the one it was bought at", await named(bought, trial, [], at(5000)), []);
  is("a discount put on it since, listed or alone: none is named", [await named(bought, trial, [], { ...at(2000), discounts: ["di_stay1"] }), await named(bought, trial, [], { ...at(2000), discounts: [], discount: { id: "di_stay1" } }), await named(bought, trial, [], { ...at(2000), discounts: [], discount: null })], [[], [], ["$20"]]);
  is("a membership with no price that reads: none", await named(bought, trial, [], { id: "sub_kilnmember01" }), []);

  part("Moved from another platform");
  const moved = { firstChargeAt: now + 20 * 86_400 };
  is("the $20 of its checkout", await named({ moved: "yes", first_charge: String(moved.firstChargeAt), first_cents: "2000" }, moved), ["$20"]);
  is("an order that keeps no figure names none", await named({ moved: "yes", first_charge: String(moved.firstChargeAt) }, moved), []);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
