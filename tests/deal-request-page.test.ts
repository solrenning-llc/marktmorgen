/**
 * The payment requests page opened from a deal (#4407): it fills the form in from the deal it reads on the server, takes
 * nothing that the address itself says, and says so when the deal could not be read or is no longer there. The page, its form and its reads
 * are the real ones; only the session and the studio's header are stand-ins. Synthetic records only.
 */
import { renderToStaticMarkup } from "react-dom/server";
import StudioRequestsPage from "@/app/studio/requests/page";
import { type Store, addProduct, claimHandle, ensureStatsId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { who } from "./plan-refund-route-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_synthetic_only";
const OWNER = "requests-page@example.com";
const deal = { id: "d000000001", title: "Synthetic coaching", email: "person@example.test", cents: 12500, stage: "lead00", note: "", createdAt: 100, updatedAt: 200 };
const UNREAD = "This deal could not be read right now, so a request cannot be filled in from it.";
const GONE = "This deal is no longer on your board, or no longer names a person, so a request cannot be filled in from it.";

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "requestspage", "Synthetic store", "");
  const statsId = await ensureStatsId(OWNER).then((store) => store!.statsId);
  await setStripeAccount(OWNER, "acct_1TestRequests", true);
  await setSubscription(OWNER, { customerId: "cus_RequestsPage", subscriptionId: "sub_RequestsPage", active: true, tier: "pro", period: paidPeriod() });
  await addProduct(OWNER, "Synthetic product", "", "29");
  who.store = (await storeForEmail(OWNER)) as Store;
  who.role = "owner";
  await redis.pipeline([["HSET", `nl:crm:deals:${statsId}`, deal.id, JSON.stringify(deal), "d000000002", JSON.stringify({ ...deal, id: "d000000002", cents: 0 })]]);
  const page = async (query: Record<string, string | string[]>) => {
    const html = renderToStaticMarkup(await StudioRequestsPage({ searchParams: Promise.resolve(query) }));
    const typed = [...html.matchAll(/<input[^>]*\bvalue="([^"]*)"/g)].map((m) => m[1]);
    return { next: [" Reload the page to try again.", " If the form below is empty, reload the page to try again.", " If the form below is empty, reload the page to try again, or type it yourself."].findIndex((words) => html.includes(`${UNREAD}${words}</p>`)), filled: [deal.email, deal.title, "125"].map((value) => typed.includes(value)), typed, unread: html.includes(UNREAD), gone: html.includes(`<p role="status" class="notice mt-8">${GONE}</p>`), form: html.includes('id="pr-email"') };
  };

  part("Opened from a deal");
  const opened = await page({ deal: deal.id });
  is("the person, the text and the amount are filled in", [opened.form, opened.filled, opened.unread], [true, [true, true, true], false]);
  is("and nothing is said to be gone", opened.gone, false);
  const free = await page({ deal: "d000000002" });
  is("a deal with no amount fills no amount in, never a zero", [free.filled, free.typed.some((value) => /^0([.,]0+)?$/.test(value))], [[true, true, false], false]);

  part("Opened any other way");
  is("from the studio's own link: an empty form, and nothing said about a deal", [(await page({})).filled, (await page({})).unread, (await page({})).gone], [[false, false, false], false, false]);
  const old = await page({ email: deal.email, for: deal.title, amount: "125", name: "A person" });
  is("what the address says is not taken", [old.filled, old.typed.includes("A person")], [[false, false, false], false]);
  is("a deal named twice is none", (await page({ deal: [deal.id, deal.id] })).filled, [false, false, false]);

  part("A deal that is no longer there (read before review)");
  await redis.pipeline([["HSET", `nl:crm:deals:${statsId}`, "d000000003", JSON.stringify({ ...deal, id: "d000000003", email: "" }), "d000000004", JSON.stringify({ ...deal, id: "d000000004", email: " " })]]);
  for (const [name, id] of [["taken off the board", "d00000000f"], ["its person taken off since", "d000000003"], ["only a space in its person's place", "d000000004"]]) {
    const gone = await page({ deal: id });
    is(`${name}: said, over an empty form, and never that it could not be read`, [gone.gone, gone.unread, gone.form, gone.filled], [true, false, true, [false, false, false]]);
  }

  part("A deal that could not be read");
  const real = redis.pipeline;
  const quiet = console.error;
  console.error = () => {};
  let whole = false;
  let count = false;
  let list = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => String(c[1]).startsWith("nl:crm:") || ((whole || (list && !commands.some((one) => one[0] === "ZCARD"))) && /^nl:payreq/.test(String(c[1]))) || (count && c[0] === "ZCARD" && String(c[1]).startsWith("nl:payreq:")))) throw new Error("Redis request timed out");
    return real.call(redis, commands);
  }) as typeof redis.pipeline;
  const lost = await page({ deal: deal.id });
  whole = true;
  const nothing = await page({ deal: deal.id });
  whole = false;
  count = true;
  const uncounted = await page({ deal: deal.id });
  count = false;
  list = true;
  const unlisted = await page({ deal: deal.id });
  list = false;
  // Its Stripe account no longer takes payments: the form is there, and no request can be sent.
  who.store = { ...(who.store as Store), stripeChargesEnabled: false } as Store;
  const closed = await page({ deal: deal.id });
  redis.pipeline = real;
  await redis.pipeline([["HSET", `nl:crm:deals:${statsId}`, deal.id, "{"]]);
  const broken = await page({ deal: deal.id });
  is("nor is a record that does not read a deal that is gone", [broken.unread, broken.gone, lost.gone], [true, false, false]);
  for (const [name, record] of [["that names another deal", { ...deal, id: "d000000002", email: "another@example.test" }], ["whose address is not one", { ...deal, email: "not an address" }], ["whose address is not text", { ...deal, email: 7 }], ["whose address is 0", { ...deal, email: 0 }], ["whose address is longer than one can be", { ...deal, email: `person@${"a".repeat(260)}.test` }]] as [string, object][]) {
    await redis.pipeline([["HSET", `nl:crm:deals:${statsId}`, deal.id, JSON.stringify(record)]]);
    const odd = await page({ deal: deal.id });
    is(`a record ${name}: not read, over an empty form`, [odd.unread, odd.gone, odd.form, odd.filled], [true, false, true, [false, false, false]]);
  }
  console.error = quiet;
  is("the page says so, over an empty form", [lost.unread, lost.form, lost.filled], [true, true, [false, false, false]]);
  is("to reload is said of an empty form only where there is one, and to type it by hand only where it is open", [lost, nothing, uncounted, unlisted, closed].map((one) => [one.unread, one.form, one.next]), [[true, true, 2], [true, false, 0], [true, false, 0], [true, false, 0], [true, true, 1]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
