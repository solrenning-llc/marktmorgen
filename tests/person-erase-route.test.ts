/**
 * The buyer page's "delete this person" (app/api/store/person/route.ts), called as the studio calls it, when the
 * search token's own delete is not answered (#4868): the erasure runs once, a press again answers the same, and a
 * search that is really gone is said as expired. The erasure itself is a stand-in that counts its runs.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/person/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { findToken } from "@/lib/buyer-profile";
import { claimHandle, ensureStatsId, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { erasure } from "./person-erase-route-world";
import { store as redis } from "./redis-stub";

const OWNER = "erase-route@example.com";
const BUYER = "find-me@example.test";
const real = redis.pipeline.bind(redis);

async function main(): Promise<void> {
  await claimHandle(OWNER, "eraseroute", "Erase Route", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_eraseroute01", subscriptionId: "sub_eraseroute01", active: true, tier: "creator", period: paidPeriod() });
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const token = async () => (await findToken((await storeForEmail(OWNER))!, BUYER))!;
  const press = async (of: string) => {
    const answer = await POST(new NextRequest("https://marktmorgen.com/api/store/person", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://marktmorgen.com", host: "marktmorgen.com", cookie },
      body: JSON.stringify({ action: "erase", token: of, confirm: "DELETE" }),
    }));
    const { ok, error, records, notes, href } = (await answer.json()) as Record<string, unknown>;
    return ok ? [answer.status, records, notes, new URL(String(href), "https://marktmorgen.com").searchParams.get("discord")] : [answer.status, error];
  };
  const unanswered = async <T>(work: () => Promise<T>): Promise<T> => {
    redis.pipeline = (async (batch) => {
      const replies = await real(batch);
      if (batch[0][0] === "DEL" && String(batch[0][1]).startsWith("nl:person:find:")) throw new Error("the answer was lost");
      return replies;
    }) as typeof redis.pipeline;
    try {
      return await work();
    } finally {
      redis.pipeline = real;
    }
  };

  part("The token's delete answers");
  const first = await token();
  is("erased, with nothing to say about Discord", await press(first), [200, 7, [], null]);
  is("the same search pressed again has expired, and nothing more is run", [await press(first), erasure.runs], [[410, "expired"], [BUYER]]);

  part("The token's delete is not answered");
  erasure.runs = [];
  erasure.notes = ["discord-roles"];
  const second = await token();
  is("erased, and Discord is said", await unanswered(() => press(second)), [200, 7, ["discord-roles"], "1"]);
  is("pressed again: the same answer", await press(second), [200, 7, ["discord-roles"], "1"]);
  is("and the erasure ran once", erasure.runs, [BUYER]);
  done();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
