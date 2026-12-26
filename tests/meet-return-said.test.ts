/**
 * Somebody comes back from Google or Zoom and the connection they started cannot be read: it expired, or there were
 * too many returns. They were sent to the studio's first page, which says nothing about it. They now land on the page
 * that does: Video calls, or their own calendar for a team member who may not open that one.
 */
import { NextRequest } from "next/server";
import CalendarPage from "@/app/studio/calendar/page";
import MeetingsPage from "@/app/studio/meetings/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { finishConnect } from "@/lib/meet-routes";
import { claimHandle, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { putMember } from "@/lib/team";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { done, is, part } from "./check";
import { texts } from "./client-hooks";

const HOST = "https://marktmorgen.com";
const OWNER = "owner@example.com";
const HELPER = "helper@example.com";
process.env.GOOGLE_OAUTH_CLIENT_ID = "g-id";
process.env.GOOGLE_OAUTH_CLIENT_SECRET = "g-secret";

let session = "";
const request = (url: string) => new NextRequest(url, { headers: { host: "marktmorgen.com", cookie: `${SESSION_COOKIE}=${session}`, "x-forwarded-for": "203.0.113.9" } });
const backFrom = async () => (await finishConnect(request(`${HOST}/api/integrations/google/callback?state=gone&code=abc`), "google")).headers.get("location") ?? "";

/** Opens an address as a browser would: the page it draws, after any redirect. */
async function opened(address: string, hops = 0): Promise<{ at: string; html: string }> {
  const url = new URL(address, HOST);
  const page = url.pathname === "/studio/meetings" ? MeetingsPage : url.pathname === "/studio/calendar" ? CalendarPage : null;
  if (!page || hops > 3) return { at: url.pathname, html: "" };
  try {
    answering(request(url.href));
    const drawn = await page({ searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) } as never);
    return { at: url.pathname, html: texts(drawn).join(" ") };
  } catch (error) {
    const to = /NEXT_REDIRECT;[a-z]+;([^;]+);/.exec(String((error as { digest?: string }).digest ?? ""))?.[1] ?? /\/[^\s]*$/.exec(String((error as Error).message))?.[0];
    if (!to) throw error;
    return opened(to, hops + 1);
  }
}

async function main() {
  redis.clear();
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_meet_return_said", subscriptionId: "sub_meet_return_said", active: true, tier: "scale", period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  await putMember(store, HELPER, "support");

  for (const [who, email, at] of [["The owner", OWNER, "/studio/meetings"], ["A team member with no access to settings", HELPER, "/studio/calendar"]] as const) {
    part(who);
    session = await openSession(email);
    redis.run(["DEL", "nl:rl:none", ...[...redis.keys()].filter((key) => key.startsWith("nl:rl:"))]);
    let page = await opened(await backFrom());
    is("is told that the attempt expired", [page.at, /connection attempt had expired/.test(page.html)], [at, true]);
    if (email === OWNER) is("and where to start again, whichever connection it was", /from this page or, for the calendar of your own busy times, from Your calendar in the studio/.test(page.html), true);
    for (let i = 0; i < 80; i += 1) await backFrom();
    page = await opened(await backFrom());
    is("and that there were too many", [page.at, /too many attempts in a few minutes/.test(page.html)], [at, true]);
  }

  part("Anything else a member may not open");
  is("still says so", (await opened("/studio/meetings?meet=connected")).at, "/studio");
  done();
}
void main();
