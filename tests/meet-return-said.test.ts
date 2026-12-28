/**
 * Somebody comes back from Google or Zoom and the connection they started cannot be read: it expired, or there were
 * too many returns. They were sent to the studio's first page, which says nothing about it. They now land on the page
 * that does: Video calls, or their own calendar for a team member who may not open that one.
 */
import { NextRequest } from "next/server";
import CalendarPage from "@/app/studio/calendar/page";
import MeetingsPage from "@/app/studio/meetings/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { arrivedForZoom } from "@/lib/meet-providers";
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
process.env.ZOOM_CLIENT_ID = "z-id";
process.env.ZOOM_CLIENT_SECRET = "z-secret";
process.env.ZOOM_WEBHOOK_SECRET_TOKEN = "z-word";

let session = "";
let lastQuery: Record<string, string> = {};
const request = (url: string) => new NextRequest(url, { headers: { host: "marktmorgen.com", cookie: `${SESSION_COOKIE}=${session}`, "x-forwarded-for": "203.0.113.9" } });
const backFrom = async (provider: "google" | "zoom" = "google") => (await finishConnect(request(`${HOST}/api/integrations/${provider}/callback?state=gone&code=abc`), provider)).headers.get("location") ?? "";

/** Opens an address as a browser would: the page it draws, after any redirect. */
async function opened(address: string, hops = 0): Promise<{ at: string; html: string }> {
  const url = new URL(address, HOST);
  const page = url.pathname === "/studio/meetings" ? MeetingsPage : url.pathname === "/studio/calendar" ? CalendarPage : null;
  if (!page || hops > 3) return { at: url.pathname, html: "" };
  try {
    answering(request(url.href));
    lastQuery = Object.fromEntries(url.searchParams);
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
    if (email === OWNER) is("and where to start again, whichever connection it was", /from the page where you started it: this one, or the one for your own calendar\./.test(page.html), true);
    for (let i = 0; i < 80; i += 1) await backFrom();
    page = await opened(await backFrom());
    is("and that there were too many", [page.at, /too many attempts in a few minutes/.test(page.html)], [at, true]);
  }

  part("From Zoom, which a member has no calendar of their own with, and which this store is not offered yet");
  const refreshed = () => redis.run(["DEL", "nl:rl:none", ...[...redis.keys()].filter((key) => key.startsWith("nl:rl:"))]);
  refreshed();
  is("a member is told they may not open it", (await opened(await backFrom("zoom"))).at, "/studio");
  session = await openSession(OWNER);
  const expired = await opened(await backFrom("zoom"));
  is("the owner is told that it expired, and Zoom is still there to try again", [expired.at, /connection attempt had expired/.test(expired.html), arrivedForZoom(lastQuery)], ["/studio/meetings", true, true]);
  is("and to start it again from this page, with nothing of a calendar", [/Start it again from this page\./.test(expired.html), /own calendar/.test(expired.html)], [true, false]);
  for (let i = 0; i < 80; i += 1) await backFrom("zoom");
  is("or that there were too many, the same", [/too many attempts/.test((await opened(await backFrom("zoom"))).html), arrivedForZoom(lastQuery)], [true, true]);
  is("(control) Google's return does not say Zoom", await backFrom().then((to) => /zoom/.test(to)), false);
  session = await openSession(HELPER);
  for (let i = 0; i < 80; i += 1) await backFrom("zoom");
  is("a member after too many, from Zoom: the same as before", (await opened(await backFrom("zoom"))).at, "/studio");

  part("Anything else a member may not open");
  is("still says so", (await opened("/studio/meetings?meet=connected")).at, "/studio");
  done();
}
void main();
