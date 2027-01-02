/**
 * The deals page's "by where people came from" table counts its reading of the buyers (board #5285, row #2270:
 * Claude 5's MÉDIO 2, outside that PR). DealChannelsLoader read the buyers' ledger without the studio-request count
 * every other caller passes (lib/segments.ts buyerLedger's `count`), so a reading from the creator's Stripe account
 * (BUYER_LEDGER_UNITS) was neither counted nor refused when the store's studio requests were spent. Now it counts
 * first, through countLedger as the people page does: with too few left, Stripe is not read and the table says how
 * many it needs; with enough, the reading is counted. When Stripe then fails, what the try took is said, since it
 * is not given back; and the help center and the studio say what such a page counts as.
 *
 * Synthetic only: the Redis stand-in and a Stripe stand-in that counts its calls.
 */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { DealChannelsLoader } from "@/components/deal-channels-table";
import { BUYER_LEDGER_UNITS } from "@/lib/segments";
import { HELP_SECTIONS } from "@/lib/help-content";
import { STUDIO_PAGE_UNITS } from "@/lib/studio-allowance-rules";
import { allowanceFor } from "@/lib/store-allowance-rules";
import { redisPipeline } from "@/lib/redis";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const OWNER = "deal-channels-counted@example.com";
let stripeCalls = 0;
let stripeDown = false;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname === "api.stripe.com") {
    stripeCalls += 1;
    if (stripeDown) return new Response(JSON.stringify({ error: { type: "api_error", message: "Synthetic outage" } }), { status: 500 });
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

const studioKey = () => redis.keys().find((key) => key.startsWith("nl:allow:studio:"));
/** Removes the hour's copy of the buyers, so the next draw that needs them has to read Stripe; answers how many were kept. */
const forgetCopy = async (): Promise<number> => {
  const kept = redis.keys().filter((key) => key.endsWith(":ledger"));
  if (kept.length) await redisPipeline(kept.map((key) => ["DEL", key]));
  return kept.length;
};

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_ledger_only_a_stand_in";
  await claimHandle(OWNER, "dealcounted", "Deal Counted", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_dealcount01", true);
  await setSubscription(OWNER, { customerId: "cus_dealcount", subscriptionId: "sub_dealcount", active: true, tier: "pro", period: paidPeriod() });
  const made = await addProduct(OWNER, "Deal Guide", "", "27", null);
  if (!made.ok) throw new Error("no product");
  const store = (await storeForEmail(OWNER))!;
  const { countStudio } = await import("@/lib/studio-route");
  await countStudio(store, null, 1);
  const used = async () => Number((await redisPipeline([["GET", studioKey()!]]))[0]);
  const draw = async () => renderToStaticMarkup(await DealChannelsLoader({ store, deals, stages: [{ id: "new", name: "New", kind: "open" }] } as never));
  const deal = (email: string) => ({ id: email || "none", title: "Synthetic", email, stage: "new", cents: 5000 });
  let deals = [deal("lia@example.com")];

  part("With fewer studio requests left than reading Stripe needs");
  await redisPipeline([["SET", studioKey()!, String(allowanceFor(store, "studio") - 3)]]);
  stripeCalls = 0;
  const refused = await draw();
  is("Stripe is not read", stripeCalls, 0);
  is("and the table says how many this needs and how many are left", refused.includes(`This needs ${BUYER_LEDGER_UNITS} of your studio requests, and only 3 are left.`), true);
  is("nothing more was counted, and nothing is said to have been used", [await used(), /This try (used|may)/.test(refused)], [allowanceFor(store, "studio") - 3, false]);

  part("With enough left");
  await redisPipeline([["SET", studioKey()!, "1"]]);
  stripeCalls = 0;
  await draw();
  is("control: Stripe is read", stripeCalls > 0, true);
  is("and the reading is counted as studio requests", await used(), 1 + BUYER_LEDGER_UNITS);
  is("control: its copy is kept", await forgetCopy(), 1);

  part("When Stripe fails after the reading was counted");
  await redisPipeline([["SET", studioKey()!, "1"]]);
  stripeDown = true;
  for (const [what, times] of [["one try", 1], ["the next one", 2]] as const) {
    stripeCalls = 0;
    const failed = await draw();
    is(`${what}: Stripe was asked, and its studio requests stay counted`, [stripeCalls > 0, await used()], [true, 1 + times * BUYER_LEDGER_UNITS]);
    is(`${what}: the page says so, in its status region`, /role="status">Your sales could not be read just now/.test(failed) && failed.includes(`This try used ${BUYER_LEDGER_UNITS} of your studio requests, and opening this page again can use as many or more.`), true);
  }
  stripeDown = false;

  part("When a large copy is counted but cannot be used, and too few are left to read Stripe");
  const large = [`nl:stats:${store.statsId}:ledger`, `{"old":"${"x".repeat(2_500_000)}"}`];
  await redisPipeline([["SET", studioKey()!, String(allowanceFor(store, "studio") - 10)], ["SET", ...large]]);
  stripeCalls = 0;
  const partly = await draw();
  is("the copy's 3 are counted, Stripe is not read, and both are said", [stripeCalls, await used(), partly.includes(`This needs ${BUYER_LEDGER_UNITS} of your studio requests, and only 7 are left.`), partly.includes("This try used at least 3 of your studio requests")], [0, allowanceFor(store, "studio") - 7, true, true]);
  await redisPipeline([["SET", studioKey()!, "1"], ["SET", ...large]]);
  stripeDown = true;
  const both = await draw();
  is("with enough left and Stripe failing, the two counts are said together", [await used(), both.includes(`This try used ${3 + BUYER_LEDGER_UNITS} of your studio requests`)], [1 + 3 + BUYER_LEDGER_UNITS, true]);
  stripeDown = false;
  await forgetCopy();

  part("When the count is made but its answer is lost");
  const whole = redis.pipeline;
  for (const [what, copy, took] of [["with no copy", [], "This try may still have used some of your studio requests."], ["after a large copy was counted", [["SET", ...large]], "This try used at least 3 of your studio requests, and opening this page again can use as many or more."]] as const) {
    await forgetCopy();
    await redisPipeline([["SET", studioKey()!, "1"], ...copy.map((c) => [...c])]);
    stripeCalls = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const answer = await whole.call(redis, commands);
      // The count of the reading from Stripe alone: the page's other counts are smaller.
      if (commands.some((c) => c.some((part) => String(part).startsWith("nl:allow:studio:")) && c.some((part) => String(part) === String(BUYER_LEDGER_UNITS)))) throw new Error("the answer was lost");
      return answer;
    }) as typeof redis.pipeline;
    const lost = await draw();
    redis.pipeline = whole;
    is(`${what}: Stripe is not read, the count stays, and what is not known is said`, [stripeCalls, await used(), lost.includes("This can&#x27;t be counted right now."), lost.includes(took)], [0, 1 + (copy.length ? 3 : 0) + BUYER_LEDGER_UNITS, true, true]);
  }
  await forgetCopy();

  part("When the size of the buyers' copy cannot be read, so nothing was counted");
  await redisPipeline([["SET", studioKey()!, "1"], ["HSET", `nl:stats:${store.statsId}:ledger`, "not", "a copy"]]);
  stripeCalls = 0;
  const unmeasured = await draw();
  is("Stripe is not read, nothing is counted, and nothing is said to have been used", [stripeCalls, await used(), unmeasured.includes("Your sales could not be read just now"), unmeasured.includes("This try used")], [0, 1, true, false]);

  part("With no deal, or none that names a person");
  for (const [what, none, says] of [["no deal", [], "No deals yet"], ["a deal with no person", [deal("")], "$50"]] as const) {
    deals = [...none];
    // With a copy kept, Stripe would not be read whatever the code does.
    await forgetCopy();
    await redisPipeline([["SET", studioKey()!, "1"]]);
    stripeCalls = 0;
    const drawn = await draw();
    is(`${what}: the table is drawn, Stripe is not read and nothing is counted`, [drawn.includes(says), stripeCalls, await used()], [true, 0, 1]);
  }

  part("What a studio page counts as, where the plan's figures are explained");
  const help = HELP_SECTIONS.flatMap((section) => section.items).find((item) => item.q === "What else does my plan cover each month?")!.a.join(" ");
  is("the help center: at least a page's, and more for one that reads the buyers", help.includes(`(each counts as at least ${STUDIO_PAGE_UNITS}, and one that has to read all your buyers from Stripe counts as at least ${BUYER_LEDGER_UNITS} more)`), true);
  is("the studio says the same, from the same figures", readFileSync("app/studio/page.tsx", "utf8").includes("A page of the studio counts as at least ${STUDIO_PAGE_UNITS} studio requests, and one that has to read all your buyers from Stripe counts as at least ${BUYER_LEDGER_UNITS} more."), true);
  is("and the Terms: at least a page's", readFileSync("app/terms/page.tsx", "utf8").includes("(each counts as at least {STUDIO_PAGE_UNITS})"), true);
  done();
}

main().catch((error) => {
  console.log("✗ crashed:", error);
  process.exit(1);
});
