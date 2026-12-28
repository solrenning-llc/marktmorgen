/**
 * The payment requests page opened from a deal (#4407): it fills the form in from the deal it reads on the server, takes
 * nothing that the address itself says, and says so when the deal could not be read. The page, its form and its reads
 * are the real ones; only the session and the studio's header are stand-ins. Synthetic records only.
 */
import { renderToStaticMarkup } from "react-dom/server";
import StudioRequestsPage from "@/app/studio/requests/page";
import { type Store, addProduct, claimHandle, ensureStatsId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { who } from "./plan-refund-route-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "requests-page@example.com";
const deal = { id: "d000000001", title: "Synthetic coaching", email: "person@example.test", cents: 12500, stage: "lead00", note: "", createdAt: 100, updatedAt: 200 };
const UNREAD = "This deal could not be read right now, so nothing below is filled in.";

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "requestspage", "Synthetic store", "");
  const statsId = await ensureStatsId(OWNER).then((store) => store!.statsId);
  await setStripeAccount(OWNER, "acct_1TestRequests", true);
  await setSubscription(OWNER, { customerId: "cus_requests_page", subscriptionId: "sub_requests_page", active: true, tier: "pro", period: paidPeriod(Date.now(), { behind: 1, ahead: 20 }) });
  await addProduct(OWNER, "Synthetic product", "", "29");
  who.store = (await storeForEmail(OWNER)) as Store;
  who.role = "owner";
  await redis.pipeline([["HSET", `nl:crm:deals:${statsId}`, deal.id, JSON.stringify(deal), "d000000002", JSON.stringify({ ...deal, id: "d000000002", cents: 0 })]]);
  const page = async (query: Record<string, string | string[]>) => {
    const html = renderToStaticMarkup(await StudioRequestsPage({ searchParams: Promise.resolve(query) }));
    const typed = [...html.matchAll(/<input[^>]*\bvalue="([^"]*)"/g)].map((m) => m[1]);
    return { filled: [deal.email, deal.title, "125"].map((value) => typed.includes(value)), typed, unread: html.includes(UNREAD), form: html.includes('id="pr-email"') };
  };

  part("Opened from a deal");
  const opened = await page({ deal: deal.id });
  is("the person, the text and the amount are filled in", [opened.form, opened.filled, opened.unread], [true, [true, true, true], false]);
  const free = await page({ deal: "d000000002" });
  is("a deal with no amount fills no amount in, never a zero", [free.filled, free.typed.some((value) => /^0([.,]0+)?$/.test(value))], [[true, true, false], false]);

  part("Opened any other way");
  is("from the studio's own link: an empty form, and nothing said about a deal", [(await page({})).filled, (await page({})).unread], [[false, false, false], false]);
  const old = await page({ email: deal.email, for: deal.title, amount: "125", name: "A person" });
  is("what the address says is not taken", [old.filled, old.typed.includes("A person")], [[false, false, false], false]);
  is("a deal named twice is none", (await page({ deal: [deal.id, deal.id] })).filled, [false, false, false]);

  part("A deal that could not be read");
  const real = redis.pipeline;
  const quiet = console.error;
  console.error = () => {};
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => String(c[1]).startsWith("nl:crm:"))) throw new Error("Redis request timed out");
    return real.call(redis, commands);
  }) as typeof redis.pipeline;
  const lost = await page({ deal: deal.id });
  redis.pipeline = real;
  console.error = quiet;
  is("the page says so, over an empty form", [lost.unread, lost.form, lost.filled], [true, true, [false, false, false]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
