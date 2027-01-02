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

  /** The dollar amounts that the page names, each once, for an order with this metadata. */
  const named = async (metadata: Record<string, string>, more: object, subscription: unknown = "sub_kilnmember01"): Promise<string[]> => {
    answerOrder({
      state: "paid", product, option: null, file: null, link: null, amount: 0, email: "buyer@example.com", secondsLeft: 86_400, call: null,
      bumps: [], items: null, created: now, upsellKey: null, plan: null, buyerKey: null, news: false, clicks: false,
      trialDays: 0, firstChargeAt: 0, endsAfter: 0, answers: [], record: { id: SESSION, metadata, subscription }, membership: null, reference: SESSION,
      gift: null, group: null, preorder: false, currency: "usd", reusable: false, ...more,
    } as never);
    answering(new Request(`https://marktmorgen.com/@kiln/thanks?session_id=${SESSION}`, { headers: { "x-forwarded-for": "203.0.113.9" } }));
    const tree = (await ThanksPage({ params: Promise.resolve({ handle: "@kiln" }), searchParams: Promise.resolve({ session_id: SESSION }) })) as React.ReactElement;
    const stream = await renderToReadableStream(tree, { onError: () => {} });
    await stream.allReady;
    const html = (await new Response(stream).text()).replaceAll("<!-- -->", "");
    if (!html.includes("Supper Club")) throw new Error("the page was not drawn");
    const main = html.slice(html.indexOf("<main"), html.indexOf("</main>"));
    return [...new Set(main.match(/-?\$-?[0-9][0-9,.]*[0-9]|-?\$-?[0-9]|\$?NaN/g) ?? [])];
  };

  part("A free trial");
  const trial = { trialDays: 7 };
  is("paid yearly: the $200 of its checkout", await named({ trial_days: "7", every: "year", first_cents: "20000" }, trial), ["$200"]);
  is("paid monthly: the $20 of its checkout", await named({ trial_days: "7", first_cents: "2000" }, trial), ["$20"]);
  is("an order that keeps no figure names none", await named({ trial_days: "7", every: "year" }, trial), []);
  for (const kept of ["0", "-2000", "2000.5", "", "2e3", 2000]) is(`nor one that keeps ${JSON.stringify(kept)}`, await named({ trial_days: "7", first_cents: kept as string }, trial), []);

  part("The subscription sent with the order");
  const monthly = { interval: "month", interval_count: 1 };
  const as = (unit_amount: unknown, recurring: unknown = monthly) => ({ id: "sub_kilnmember01", items: { data: [{ price: { unit_amount, recurring } }] } });
  const bought = { trial_days: "7", first_cents: "2000" };
  is("still as it was bought: $20", await named(bought, trial, as(2000)), ["$20"]);
  is("switched in its free trial: the $200 it has now, not the $20 it was bought at", await named(bought, trial, as(20000)), ["$200"]);
  for (const price of [undefined, null, 0, -2000, 2000.5, "2000"]) is(`a price of ${JSON.stringify(price)}: none is named`, await named(bought, trial, as(price)), []);
  is("no price at all: none is named", [await named(bought, trial, { id: "sub_kilnmember01", items: { data: [] } }), await named(bought, trial, { id: "sub_kilnmember01" })], [[], []]);

  const yearly = { interval: "year", interval_count: 1 };
  is("paid yearly, as its order says: $200", await named({ ...bought, every: "year" }, trial, as(20000, yearly)), ["$200"]);
  for (const [what, every] of [["a year", yearly], ["three months", { interval: "month", interval_count: 3 }], ["nothing that reads", null]] as const) is(`charged every month by its order and now every ${what}: none is named`, await named(bought, trial, as(20000, every)), []);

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
