/**
 * The studio's affiliates page asks twice about the PayPal payments on their way: who they are for, and which of them
 * PayPal's answer left in doubt. When the second does not read, a warning not to pay somebody again may be missing, so
 * the page says that pending payments could not be checked, as it does for the first, and offers no payment. Synthetic.
 */
import { NextRequest } from "next/server";
import StudioAffiliatesPage from "@/app/studio/affiliates/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId } from "@/lib/store";
import { find } from "./client-hooks";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { done, is, part } from "./check";

const OWNER = "affiliates-unread@example.test";

async function checked(failingRead: number): Promise<unknown> {
  const headers = { cookie: `${SESSION_COOKIE}=${await openSession(OWNER)}` };
  const real = redis.pipeline.bind(redis);
  let reads = 0;
  redis.pipeline = async (commands) => {
    if (commands.some((c) => c[0] === "HGETALL" && /^nl:pp:open:/.test(String(c[1]))) && (reads += 1) === failingRead) throw new Error("synthetic: no reply");
    return real(commands);
  };
  answering(new NextRequest("https://marktmorgen.com/studio/affiliates", { headers }));
  try {
    const page = await StudioAffiliatesPage({ searchParams: Promise.resolve({}) } as never);
    const studio = find(page, (n) => typeof n.type === "function" && (n.type as { name?: string }).name === "AffiliateStudio")[0];
    return [reads, studio?.props?.pendingPayoutsChecked];
  } finally {
    redis.pipeline = real;
    answering(null);
  }
}

async function main() {
  redis.clear();
  await claimHandle(OWNER, "affiliatesunread", "Synthetic shop", "");
  for (const ensure of [ensureStatsId, ensureStoreId, ensureListId]) await ensure(OWNER);
  part("The payments on their way, read by the page after the settling's own reading");
  is("(control) each reads", await checked(0), [3, true]);
  is("who they are for does not read: said as not checked", await checked(2), [3, false]);
  is("which are in doubt does not read: said as not checked too", await checked(3), [3, false]);
  done();
}
void main();
