/**
 * Issue #3940: a session let in without its second step may change no setting of the store until it is unlocked
 * (lib/two-step.ts, LOCKED_NEEDS), and each trip to a provider refuses it where it begins. The pages the providers send
 * the person back to did not ask: a trip begun before the session was locked could still connect an account.
 *
 * Search Console, Google Calendar, Zoom, Meta and a creator's Discord server, on their real return routes: a locked
 * session, and one whose lock does not read, spend no code and keep nothing; a free session connects as before. A team
 * host's own calendar and a buyer joining Discord wait for no lock, and still do not.
 *
 * Synthetic only: in-memory Redis, fetch mocked, no provider is called.
 */
import { NextRequest } from "next/server";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { openLockedSession } from "@/lib/two-step";
import { beginConsent } from "@/lib/meet-connect";
import { GOOGLE_HOST_SCOPES } from "@/lib/meet-providers";
import { hostId } from "@/lib/host-claims";
import { beginMeta } from "@/lib/meta-ads";
import { beginSearchConsole } from "@/lib/search-console";
import { startTrip } from "@/lib/discord-store";
import { claimHandle, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { GET as googleBack } from "@/app/api/integrations/google/callback/route";
import { GET as zoomBack } from "@/app/api/integrations/zoom/callback/route";
import { GET as metaBack } from "@/app/api/integrations/meta/callback/route";
import { GET as discordBack } from "@/app/api/discord/callback/route";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.GOOGLE_OAUTH_CLIENT_ID = "g-id";
process.env.GOOGLE_OAUTH_CLIENT_SECRET = "g-secret";
process.env.GOOGLE_CALENDAR_SYNC_SCOPES = "1";
process.env.ZOOM_CLIENT_ID = "z-id";
process.env.ZOOM_CLIENT_SECRET = "z-secret";
process.env.ZOOM_WEBHOOK_SECRET_TOKEN = "z-token";
process.env.ZOOM_LIVE = "1";
process.env.META_APP_ID = "123456789012345";
process.env.META_APP_SECRET = "meta-app-secret-for-tests-0123456789";
process.env.DISCORD_CLIENT_ID = "400000000000000011";
process.env.DISCORD_CLIENT_SECRET = "secret";
process.env.DISCORD_BOT_TOKEN = "bot";

// tests/test-config.mjs testEnvironment sets DEMO_STUDIO_ADMIN to this address.
const OWNER = "operator@example.test";
const ORIGIN = "https://marktmorgen.com";

/** Every address a provider was asked at. Each answers that it could not: what counts is whether a code was sent. */
let asked: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  asked.push(url.hostname);
  return new Response(JSON.stringify({ error: "not in this test" }), { status: 400 });
}) as typeof fetch;

/** The last address a person was sent back to, to open it once more. */
let last = { path: "", state: "", session: "" };
type Back = { name: string; host: string; go: (session: string) => Promise<Response> };

async function backs(): Promise<Back[]> {
  redis.clear();
  await claimHandle(OWNER, "returnlock", "Return Lock", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_ReturnLock0001", subscriptionId: "sub_ReturnLock0001", active: true, tier: "pro", cycle: "month", period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const { sid, statsId } = store as { sid: string; statsId: string };
  const stateOf = (url: string | null) => new URL(String(url)).searchParams.get("state") ?? "";
  const ask = (path: string, state: string, session: string) =>
    (last = { path, state, session }) && new NextRequest(`${ORIGIN}${path}?state=${encodeURIComponent(state)}&code=synthetic-code`, { headers: { host: "marktmorgen.com", cookie: `${SESSION_COOKIE}=${session}` } });
  const consent = (session: string) => ({ statsId, sid, sessionCookie: session, email: OWNER });
  return [
    { name: "Search Console", host: "oauth2.googleapis.com", go: async (session) => googleBack(ask("/api/integrations/google/callback", stateOf(await beginSearchConsole(OWNER)), session)) },
    { name: "Google Calendar", host: "oauth2.googleapis.com", go: async (session) => googleBack(ask("/api/integrations/google/callback", stateOf(await beginConsent("google", consent(session))), session)) },
    { name: "Zoom", host: "zoom.us", go: async (session) => zoomBack(ask("/api/integrations/zoom/callback", stateOf(await beginConsent("zoom", consent(session))), session)) },
    { name: "Meta", host: "graph.facebook.com", go: async (session) => metaBack(ask("/api/integrations/meta/callback", stateOf(await beginMeta({ ...consent(session), redirect: `${ORIGIN}/api/integrations/meta/callback` })), session)) },
    { name: "Discord", host: "discord.com", go: async (session) => discordBack(ask("/api/discord/callback", await startTrip({ k: "install", sid, by: OWNER, redirect: `${ORIGIN}/api/discord/callback` }), session)) },
    { name: "A team host's own calendar", host: "oauth2.googleapis.com", go: async (session) => googleBack(ask("/api/integrations/google/callback", stateOf(await beginConsent("google", { ...consent(session), host: hostId(OWNER), scopes: GOOGLE_HOST_SCOPES })), session)) },
    { name: "A buyer joining Discord", host: "discord.com", go: async (session) => discordBack(ask("/api/discord/callback", await startTrip({ k: "join", sid, email: "ana@example.com", redirect: `${ORIGIN}/api/discord/callback`, back: "" }), session)) },
  ];
}
const place = (res: Response) => (res.headers.get("location") ?? "").replace(ORIGIN, "");

async function main(): Promise<void> {
  const all = await backs();
  const settings = all.slice(0, 5);

  part("A free session: the code is sent to the provider, as before");
  const free = await openSession(OWNER);
  for (const back of settings) {
    asked = [];
    await back.go(free);
    is(back.name, asked[0], back.host);
  }

  part("A locked session: back to the studio with the reason, and no code is sent");
  const locked = await openLockedSession(OWNER, Date.now() + 7 * 86_400_000);
  for (const back of settings) {
    asked = [];
    is(back.name, [place(await back.go(locked)), asked], ["/studio?two-step=locked", []]);
  }

  part("A lock that does not read: said as such, and no code is sent");
  const real = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0][0] === "MGET" && String(commands[0][1]).includes(":lock")) throw new Error("synthetic Redis failure");
    return real.call(redis, commands);
  }) as typeof redis.pipeline;
  for (const back of settings) {
    asked = [];
    const res = await back.go(free);
    const said = await res.text();
    is(back.name, [res.status, said.includes("Nothing was changed."), said.includes("To finish what you started, reload this page in a minute."), asked], [503, true, true, []]);
    is(`${back.name}: the way back`, /href="([^"]*)">Back to ([^<]*)</.exec(said)?.slice(1), back.name === "Discord" ? [`${ORIGIN}/`, "Marktmorgen"] : [`${ORIGIN}/studio`, "your studio"]);
    // The state was not spent: the same address, opened again once the lock reads, sends the code.
    const failing = redis.pipeline;
    redis.pipeline = real;
    const request = new NextRequest(`${ORIGIN}${last.path}?state=${encodeURIComponent(last.state)}&code=synthetic-code`, { headers: { host: "marktmorgen.com", cookie: `${SESSION_COOKIE}=${last.session}` } });
    const door = { "/api/integrations/google/callback": googleBack, "/api/integrations/zoom/callback": zoomBack, "/api/integrations/meta/callback": metaBack, "/api/discord/callback": discordBack }[last.path]!;
    await door(request);
    is(`${back.name}: the same address works once the lock reads`, asked[0], back.host);
    redis.pipeline = failing;
  }
  redis.pipeline = real;

  part("What waits for no lock still does not");
  for (const back of all.slice(5)) {
    asked = [];
    await back.go(locked);
    is(back.name, asked[0], back.host);
  }
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
