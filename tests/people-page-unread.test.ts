/**
 * A person's page in the studio (app/studio/people/page.tsx), drawn while what the store keeps in its own fields could
 * not be read (#5285 row #2901): the page opens and says so, never the site's error page, and never "Make your first
 * field" over fields that are not known. The page and its reads are the real ones; only the session and the studio's
 * header are stand-ins. Synthetic records only.
 */
import { renderToReadableStream } from "react-dom/server";
import StudioPeoplePage from "@/app/studio/people/page";
import { findToken } from "@/lib/buyer-profile";
import { writeFields } from "@/lib/crm";
import { personKey } from "@/lib/person-key";
import { type Store, claimHandle, ensureStatsId, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { who } from "./plan-refund-route-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "people-page@example.com";
const BUYER = "person@example.test";
const UNREAD = "Your fields could not be read just now. Open this page again in a moment.";

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "peoplepage", "Synthetic store", "");
  const statsId = (await ensureStatsId(OWNER))!.statsId!;
  await setSubscription(OWNER, { customerId: "cus_PeoplePage", subscriptionId: "sub_PeoplePage", active: true, tier: "pro", period: paidPeriod() });
  who.store = (await storeForEmail(OWNER)) as Store;
  who.role = "owner";
  await writeFields(statsId, [{ id: "lvl001", name: "Synthetic level", type: "text", options: [] }]);
  await redis.pipeline([["HSET", `nl:crm:v:${statsId}:lvl001`, personKey(statsId, BUYER), "Synthetic answer"]]);
  const token = (await findToken(who.store, BUYER)) as string;
  const page = async (query: Record<string, string>) => {
    const stream = await renderToReadableStream(await StudioPeoplePage({ searchParams: Promise.resolve(query) }));
    await stream.allReady;
    const html = await new Response(stream).text();
    return { person: html.includes(BUYER), answer: html.includes("Synthetic answer"), change: html.includes("Change the fields"), first: html.includes("Make your first field"), unread: html.includes(UNREAD) };
  };
  const real = redis.pipeline.bind(redis);
  const failing = async (which: (key: string) => boolean) => {
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => which(String(c[1])))) throw new Error("Redis request failed with status 503 (synthetic)");
      return real(commands);
    }) as typeof redis.pipeline;
    const quiet = console.error;
    console.error = () => {};
    try {
      return await page({ p: token });
    } finally {
      redis.pipeline = real;
      console.error = quiet;
    }
  };
  const read = { person: true, answer: true, change: true, first: false, unread: false };

  part("Read in its shape");
  is("the page shows the store's field and this person's answer", await page({ p: token }), read);
  const search = await page({});
  is("the search, with no person, opens too", [search.person, search.unread], [false, false]);

  part("What could not be read is said, and the page still opens");
  const unread = { person: true, answer: false, change: true, first: false, unread: true };
  is("the store's fields", await failing((key) => key === `nl:crm:fields:${statsId}`), unread);
  is("the person's answers", await failing((key) => key.startsWith("nl:crm:v:")), unread);
  is("everything the store keeps about people", await failing((key) => key.startsWith("nl:crm:")), unread);
  is("the mark of a deletion alone: the fields are shown", await failing((key) => key.startsWith("nl:crm:gen:")), read);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
