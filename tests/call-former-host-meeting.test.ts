/**
 * The meeting of a team call when one of its hosts leaves the store's team and the buyer then moves it (#5484, Claude 5's
 * LEVE and Codex N1's LOW). A collective call's Google event has every host as a guest, with the buyer. Moved as it was,
 * it showed the new time, with the buyer's address, in the calendar of somebody no longer on the team. Now a former
 * host is taken off it first. tests/call-team-former-host.test.ts has the emails.
 *
 * Synthetic: Google's calendar is a stand-in that keeps one event, Redis is in memory.
 */
import { addProduct, claimHandle, ensureStatsId, setProductCall, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import type { Product, Store } from "@/lib/store";
import { readListing, readProduct } from "@/lib/catalog";
import { type CallListing, confirmBooking, holdAndCheckout, moveBooking } from "@/lib/calls";
import type { CallSetup } from "@/lib/call-setup";
import { hostId } from "@/lib/host-claims";
import { hostSync, setHostCalendars, setHostSource } from "@/lib/host-calendar";
import { beginConsent, finishConsent, takeConsent } from "@/lib/meet-connect";
import { retryRecord } from "@/lib/meet-links";
import { GOOGLE_HOST_SCOPES } from "@/lib/meet-providers";
import { callScope, readRecord } from "@/lib/meet-records";
import { putMember, removeMember } from "@/lib/team";
import { readTeams, writeTeam } from "@/lib/team-booking";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { weekdayAt } from "./weekday";
import { paidPeriod } from "./billing-period-fixture";

const HOUR = 3_600_000;
const NY = "America/New_York";
const OWNER = "meeting-owner@example.com";
const LEFT = "meeting-left@example.com";
const STAYS = "meeting-stays@example.com";
const BUYER = "meeting-buyer@example.com";
let offset = 0;
const realNow = Date.now;
Date.now = () => realNow() + offset;

/** The one event the calendar has, and who was on it each time its start changed. */
let event: { start: string; attendees: string[] } = { start: "", attendees: [] };
let shownTo: string[][] = [];
/** Changes Google does not answer: to the guest list (always, or the first time only), or to the guest list and the time. */
let failing: "none" | "guests" | "once" | "all" = "none";
let sessions = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") return answer({ id: "e" });
  if (url.hostname === "127.0.0.1") {
    if (url.pathname === "/google/token") {
      const part64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
      const claims = { iss: "https://accounts.google.com", aud: "client-id.apps.googleusercontent.com", exp: Math.floor(Date.now() / 1000) + 3600, sub: "sub-owner", email: OWNER, email_verified: true };
      return answer({ access_token: "at-owner", refresh_token: "rt-owner", expires_in: 3600, scope: GOOGLE_HOST_SCOPES.join(" "), id_token: `${part64({ alg: "none" })}.${part64(claims)}.sig` });
    }
    if (url.pathname.endsWith("/calendarList")) return answer({ items: [{ id: OWNER, summary: "Owner", primary: true, accessRole: "owner" }] });
    if (url.pathname.endsWith("/freeBusy")) {
      const asked = (JSON.parse(String(init?.body)) as { items: { id: string }[] }).items;
      return answer({ kind: "calendar#freeBusy", calendars: Object.fromEntries(asked.map(({ id }) => [id, { busy: [] }])) });
    }
    const body = init?.body ? (JSON.parse(String(init.body)) as { id?: string; start?: { dateTime: string }; attendees?: { email: string }[] }) : {};
    const changes = method === "PATCH";
    if (changes && failing === "once" && body.attendees) {
      failing = "none";
      return answer({ error: { message: "backend" } }, 503);
    }
    if (changes && (failing === "all" || (failing === "guests" && body.attendees))) return answer({ error: { message: "backend" } }, 503);
    if (body.attendees) event.attendees = body.attendees.map((a) => a.email);
    if (body.start) {
      event.start = body.start.dateTime;
      if (changes) shownTo.push([...event.attendees].sort());
    }
    return answer({ id: body.id ?? url.pathname.split("/").pop(), status: "confirmed", hangoutLink: "https://meet.google.com/abc-defg-hij", attendees: event.attendees.map((email) => ({ email })) });
  }
  if (method === "POST" && url.pathname === "/v1/checkout/sessions") {
    const id = `cs_test_hostmeeting${String((sessions += 1)).padStart(8, "0")}`;
    return answer({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }
  return answer({ object: "list", data: [], has_more: false });
}) as typeof fetch;

const WEEKDAYS: [number, number][][] = [[], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], []];
const weekly = { kind: "weekly", minutes: 60, tz: NY, weekly: WEEKDAYS, noticeHours: 1, horizonDays: 30, bufferMinutes: 0, room: "https://example.com/private-room", video: false, meet: null, seats: 1, sessions: [] } as unknown as CallSetup;

/** A collective call of the owner and two colleagues, booked and paid, its event on the owner's own calendar. */
async function booked(confirm: (now: () => Promise<void>) => Promise<void> = (now) => now()): Promise<{ store: Store; call: CallListing; session: string; start: number; scope: string }> {
  redis.clear();
  event = { start: "", attendees: [] };
  shownTo = [];
  failing = "none";
  await claimHandle(OWNER, "host-meeting", "Host Meeting Studio", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestHostMeet01", true);
  await setSubscription(OWNER, { customerId: "cus_HostMeeting001", subscriptionId: "sub_HostMeeting001", active: true, tier: "scale", period: paidPeriod() });
  const made = await addProduct(OWNER, "Strategy call", "", "120", null);
  if (!made.ok) throw new Error("no product");
  await setProductCall(OWNER, made.product.id, weekly);
  let store = (await storeForEmail(OWNER)) as Store;
  for (const email of [LEFT, STAYS]) await putMember(store, email, "support");
  const url = new URL(await beginConsent("google", { statsId: store.statsId as string, sid: store.sid, sessionCookie: "cookie", email: OWNER, host: hostId(OWNER), scopes: GOOGLE_HOST_SCOPES }));
  const taken = await takeConsent("google", url.searchParams.get("state") ?? "", { sessionCookie: "cookie", email: OWNER });
  if (!taken) throw new Error("no consent");
  const connected = await finishConsent("google", { statsId: taken.statsId, code: OWNER, verifier: taken.verifier, by: OWNER, owner: { email: store.email, handle: store.handle }, host: taken.host, startedAt: taken.at });
  if (!connected.ok || (await setHostSource(store, OWNER, "google")) || (await setHostCalendars(store, OWNER, [OWNER], OWNER))) throw new Error("the calendar was not connected");
  const read = await hostSync(store, OWNER, NY, { refresh: true });
  if (read.state !== "ok") throw new Error(`the calendar was not read: ${read.state} ${read.message}`);
  const call = (await readListing(store, made.product.id)) as CallListing;
  const hosts = [OWNER, LEFT, STAYS].map((email) => ({ email, tz: NY, weekly: WEEKDAYS, bufferMinutes: 0, noticeHours: 1, dailyCap: 8 }));
  await writeTeam(store, call.id, { mode: "collective", hosts, createdAt: "2026-10-06T00:00:00.000Z" });
  store = (await storeForEmail(OWNER)) as Store;
  const start = weekdayAt(9, 600);
  const held = await holdAndCheckout({ store, product: (await readProduct(store, call.id)) as Product & { call: CallSetup }, start, buyerTz: NY, origin: "https://marktmorgen.com" });
  if (!held.ok) throw new Error(`no hold: ${held.reason}`);
  await confirm(() => confirmBooking({ store, product: call, session: held.session, start, end: start + HOUR, buyerEmail: BUYER, buyerTz: NY, cancel: null, amountCents: 12000, currency: "usd", origin: "https://marktmorgen.com" }));
  return { store, call, session: held.session, start, scope: callScope(store.callsId as string, { group: false, session: held.session, product: call.id, start }) };
}
const move = async (b: Awaited<ReturnType<typeof booked>>) => {
  const moved = await moveBooking({ store: (await storeForEmail(OWNER)) as Store, product: b.call, session: b.session, booked: { start: b.start, end: b.start + HOUR, email: BUYER, buyerTz: NY }, start: b.start + 2 * HOUR, origin: "https://marktmorgen.com" });
  return moved.ok;
};
const guests = () => [...event.attendees].sort();
const ALL = [BUYER, LEFT, STAYS].sort();
const REST = [BUYER, STAYS].sort();

async function main(): Promise<void> {
  console.error = () => {};
  process.env.STRIPE_SECRET_KEY = "sk_test_host_meeting_only";
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  process.env.GOOGLE_OAUTH_CLIENT_ID = "client-id.apps.googleusercontent.com";
  process.env.GOOGLE_OAUTH_CLIENT_SECRET = "secret-for-tests";
  process.env.GOOGLE_API_BASE = "http://127.0.0.1:9";
  process.env.GOOGLE_CALENDAR_SYNC_SCOPES = "1";

  part("Everybody still on the team");
  let b = await booked();
  is("(setup) the event has the buyer and both colleagues", guests(), ALL);
  is("moved, all of them see the new time", [await move(b), shownTo], [true, [ALL]]);

  part("Was RED: one left the team before the buyer moved it");
  b = await booked();
  await removeMember(b.store, LEFT);
  is("only the buyer and who is still on the team see the new time", [await move(b), shownTo], [true, [REST]]);
  is("and the record says the same", [(await readRecord(b.scope))?.guests.slice().sort(), (await readRecord(b.scope))?.todo], [REST, ""]);

  const moveUnknown = async () => {
    await moveBooking({ store: (await storeForEmail(OWNER)) as Store, product: b.call, session: b.session, booked: { start: b.start, end: b.start + HOUR, email: "another@example.com", buyerTz: NY }, start: b.start + 2 * HOUR, origin: "https://marktmorgen.com" });
  };
  part("The call is no longer a team call: who left is still taken off");
  b = await booked();
  await removeMember(b.store, LEFT);
  redis.run(["DEL", `nl:callteam:${b.store.callsId}`]);
  is("(setup) the setup is gone", (await readTeams(b.store)).size, 0);
  is("only the buyer and who is still on the team see the new time", [await move(b), shownTo], [true, [REST]]);

  part("The buyer's address is not among the guests: only a host the setup names is taken off");
  b = await booked();
  await removeMember(b.store, LEFT);
  await moveUnknown();
  is("the host who left is taken off, the buyer is not", guests(), REST);
  b = await booked();
  await removeMember(b.store, LEFT);
  redis.run(["DEL", `nl:callteam:${b.store.callsId}`]);
  await moveUnknown();
  is("with no setup, the guests stay as they were", guests(), ALL);

  part("The team cannot be read: nobody is taken off on a guess");
  b = await booked();
  await removeMember(b.store, LEFT);
  const real = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await real.call(redis, commands);
    return commands.map((c, i) => (c[0] === "GET" && c[1] === `nl:team:${b.store.sid}` ? 42 : replies[i]));
  }) as typeof redis.pipeline;
  await move(b);
  redis.pipeline = real;
  is("the guests stay as they were", guests(), ALL);

  part("Google does not answer");
  b = await booked();
  await removeMember(b.store, LEFT);
  failing = "guests";
  await move(b);
  is("the guest list alone: the event is not moved, so nobody is shown the new time yet", [(await readRecord(b.scope))?.todo, guests(), shownTo], ["patch", ALL, []]);
  failing = "none";
  offset += 30 * 60_000;
  await retryRecord(b.store, b.scope, async () => 1);
  is("the next try takes them off, then moves it", [(await readRecord(b.scope))?.todo, guests(), shownTo], ["", REST, [REST]]);

  b = await booked();
  await removeMember(b.store, LEFT);
  failing = "once";
  await move(b);
  const after = await readRecord(b.scope);
  is("not answered once, then answered: off the list, then moved, with nothing left to do", [shownTo, after?.todo, after?.error, after?.added.slice().sort()], [[REST], "", "", REST]);

  // The first move's try is still owed when the buyer moves again.
  b = await booked();
  await removeMember(b.store, LEFT);
  failing = "guests";
  await move(b);
  failing = "none";
  const later = { ...b, start: b.start + 2 * HOUR };
  is("moved again before that try: off the list first, too", [await move(later), shownTo, (await readRecord(b.scope))?.todo], [true, [REST], ""]);

  b = await booked();
  await removeMember(b.store, LEFT);
  failing = "all";
  await move(b);
  is("neither the list nor the time: nothing changed there", [guests(), shownTo], [ALL, []]);
  failing = "none";
  offset += 30 * 60_000;
  await retryRecord(b.store, b.scope, async () => 1);
  is("the next try takes them off before it moves it", [shownTo, (await readRecord(b.scope))?.todo], [[REST], ""]);
  is("and keeps who was taken off out of the record", (await readRecord(b.scope))?.added.slice().sort(), REST);

  part("The team could not be asked for when the booking was confirmed");
  const teamAnswers = (what: "nothing" | "an odd shape") => {
    const whole = redis.pipeline;
    let begun = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const team = commands.some((c) => c[0] === "GET" && String(c[1]).startsWith("nl:team:"));
      // Only what is read once the booking's own work is done and its emails are about to go.
      if (commands.some((c) => c.includes("booked"))) begun = true;
      if (team && begun && what === "nothing") throw new Error("synthetic: nothing answers");
      const replies = await whole.call(redis, commands);
      return team && begun ? commands.map(() => 42) : replies;
    }) as typeof redis.pipeline;
    return () => void (redis.pipeline = whole);
  };
  let outcome = "";
  b = await booked(async (now) => {
    const back = teamAnswers("nothing");
    outcome = await now().then(() => "confirmed", (error: Error) => error.message);
    back();
    is("nothing answered: left for the next try, with no event made without its host", [outcome, event.start], ["reading who hosts a team booking failed; confirmed later", ""]);
    await now();
  });
  is("the next try makes the event on the host's calendar", [guests(), (await readRecord(b.scope))?.made], [ALL, true]);
  await booked(async (now) => {
    const back = teamAnswers("an odd shape");
    outcome = await now().then(() => "confirmed", (error: Error) => error.message);
    back();
  });
  is("a record that is not a team would answer the same later: confirmed now, with no event", [outcome, event.start], ["confirmed", ""]);

  done();
}
main().catch((error) => {
  console.log(error);
  process.exit(1);
});
