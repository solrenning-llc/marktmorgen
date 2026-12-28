/**
 * The buyer page's "delete this person" (app/api/store/person/route.ts), called as the studio calls it, when the
 * write over the search token is not answered (#4868): a press again answers the same without a second erasure, one
 * whose write never went through erases again, and a search that ran out is said as expired. The erasure itself is a stand-in that counts its runs.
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
  /** The write over the token is not answered: `written`, whether it went through. */
  const unanswered = async <T>(written: boolean, work: () => Promise<T>): Promise<T> => {
    redis.pipeline = (async (batch) => {
      const over = batch[0][0] === "SET" && String(batch[0][1]).startsWith("nl:person:find:");
      const replies = over && !written ? [] : await real(batch);
      if (over) throw new Error("the answer was lost");
      return replies;
    }) as typeof redis.pipeline;
    try {
      return await work();
    } finally {
      redis.pipeline = real;
    }
  };

  part("The write over the token answers");
  const first = await token();
  is("erased, with nothing to say about Discord", await press(first), [200, 7, [], null]);
  is("the same search pressed again: the same answer, and nothing more is run", [await press(first), erasure.runs], [[200, 7, [], null], [BUYER]]);
  await real([["DEL", `nl:person:find:${first}`]]);
  is("once it ran out: expired", [await press(first), erasure.runs], [[410, "expired"], [BUYER]]);

  part("The write over the token is not answered");
  erasure.runs = [];
  erasure.notes = ["discord-roles"];
  const second = await token();
  is("said as not finished", await unanswered(true, () => press(second)), [503, "incomplete"]);
  is("pressed again: the erasure's own answer, and Discord is said", await press(second), [200, 7, ["discord-roles"], "1"]);
  is("and the erasure ran once", erasure.runs, [BUYER]);

  part("Nor did it go through");
  erasure.runs = [];
  const third = await token();
  is("said as not finished", await unanswered(false, () => press(third)), [503, "incomplete"]);
  is("pressed again: erased, never expired", await press(third), [200, 7, ["discord-roles"], "1"]);
  is("by a second run, since the token still held the address", erasure.runs, [BUYER, BUYER]);
  done();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
