/**
 * #5010 rows 54, 55, 56 (Codex L-20261121-0242, -0338 and -0431, HIGH) and 179, and row 150 (b): a team host's
 * calendar settings are the person's across stores, but each change is authorized by one store, and addHostIcs,
 * setHostSource, setHostCalendars, removeHostIcs and disconnectHostGoogle each wait (on the private calendar, on Google's calendar list, on their own read)
 * before they write. The last store's closing walk deletes hostCalendarKeys(host) meanwhile; a plain SET then wrote
 * the sealed private iCal address, the busy times, the Google calendar ids and the address back after the walk.
 * Now each writes in one EVAL fenced on the store that asked (lib/host-calendar.ts, HOST_CONFIG_IF_STORE_LIVE).
 *
 * For each: the erasure lands inside the wait (its erasing mark set and its id key deleted, the four calendar keys
 * gone), the erasing mark alone, the id key moved to another ref; nothing is written back and nobody is told it was.
 * Controls on a live store keep the old behaviour. Then the whole route of ics-add and check is measured against one
 * integration unit (coordinator 964c, row 150 (b)).
 *
 * Synthetic store, the in-memory Redis, a fake calendar (tests/host-calendar-late-refresh-world.ts) and a fake Google;
 * nothing real is called.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/host-calendar/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { addHostIcs, disconnectHostGoogle, hostCalendarKeys, removeHostIcs, setHostCalendars, setHostSource } from "@/lib/host-calendar";
import { hostId } from "@/lib/host-claims";
import { UnknownReplyError } from "@/lib/redis-reply";
import { beginConsent, finishConsent, takeConsent } from "@/lib/meet-connect";
import { GOOGLE_HOST_SCOPES } from "@/lib/meet-providers";
import { seal } from "@/lib/secret-box";
import { ERASING_KEY, type Store, claimHandle, ensureStatsId, ensureStoreId, erasingField, setSubscription, storeForEmail, storeIdCommand, storeRef } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { HOST_CALENDAR_ROUTE_EXTRA_COMMANDS, TAKE_COMMANDS } from "./plan-cost-registry";
import { inviteMember, spendInvite } from "@/lib/team";
import { store as redis } from "./redis-stub";
import { state } from "./host-calendar-late-refresh-world";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
process.env.GOOGLE_OAUTH_CLIENT_ID = "client-id.apps.googleusercontent.com";
process.env.GOOGLE_OAUTH_CLIENT_SECRET = "secret-for-tests";
process.env.GOOGLE_API_BASE = "http://127.0.0.1:9";
process.env.GOOGLE_CALENDAR_SYNC_SCOPES = "1";

const OWNER = "fenced-host@example.com";
const HOST = hostId(OWNER);
const [CFG, GOOD, ERR] = hostCalendarKeys(HOST);
const ICS = "https://calendar.example.com/private-fenced.ics";
const ORIGIN = "https://marktmorgen.com";

/** What happens while Google lists the host's calendars (setHostCalendars's wait). */
let duringList: () => Promise<void> = async () => {};
function idToken(email: string): string {
  const part64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
  return `${part64({ alg: "none" })}.${part64({ iss: "https://accounts.google.com", aud: "client-id.apps.googleusercontent.com", exp: Math.floor(Date.now() / 1000) + 3600, sub: `sub-${email}`, email, email_verified: true })}.sig`;
}
/** How long a token Google gives lives, in seconds, and whose account it is. */
let tokenLives = 3600;
let tokenOf = OWNER;
/** The last email sent. */
let mail = "";
process.env.RESEND_API_KEY = "re_test_invite_two_step_only_a_stand_in";
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const answer = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.pathname === "/google/token") return answer({ access_token: "at-host", refresh_token: "rt-host", expires_in: tokenLives, scope: GOOGLE_HOST_SCOPES.join(" "), id_token: idToken(tokenOf) });
  if (url.hostname === "api.resend.com") {
    mail = String(init?.body ?? "");
    return answer({ id: "email_1" });
  }
  if (url.pathname === "/google/calendar/v3/users/me/calendarList") {
    await duringList();
    return answer({ items: [{ id: OWNER, summary: "Mine", primary: true, accessRole: "owner" }, { id: "team@group.calendar.google.com", summary: "Team", accessRole: "writer" }] });
  }
  // Google's free/busy for a check with Google as the source (row 150 (b), Claude 2's LEVE on eb475eee2d): nothing busy.
  if (url.pathname === "/google/calendar/v3/freeBusy") return answer({ calendars: { [OWNER]: { busy: [] }, "team@group.calendar.google.com": { busy: [] } } });
  throw new Error(`Unexpected external request in a synthetic test: ${url.href}`);
}) as typeof fetch;

type Erasure = "erased" | "erasing" | "moved";
/** What the closing walk leaves when it reaches the store during the wait: by `how`. */
async function erase(shop: Store, how: Erasure): Promise<void> {
  const field = await erasingField(storeRef(shop));
  const idKey = storeIdCommand(shop.sid)[1];
  if (how === "erasing") await redis.pipeline([["HSET", ERASING_KEY, field, String(Date.now())]]);
  if (how === "erased") await redis.pipeline([["HSET", ERASING_KEY, field, String(Date.now())], ["DEL", idKey, ...hostCalendarKeys(HOST)]]);
  // moveAccount repoints the id key to the new ref: a fence built under the old one must not write.
  if (how === "moved") await redis.pipeline([["SET", idKey, "someone-else@example.test"]]);
}

async function shopWithHost(): Promise<Store> {
  redis.clear();
  state.fails = false;
  state.during = async () => {};
  duringList = async () => {};
  await claimHandle(OWNER, "fencedhostshop", "Fenced host", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  return (await storeForEmail(OWNER))!;
}

const cfg = async () => (await redis.pipeline([["GET", CFG]]))[0] as string | null;
const readings = async () => redis.pipeline([["GET", GOOD], ["GET", ERR]]);
const seedIcs = () => redis.pipeline([
  ["SET", CFG, JSON.stringify({ email: OWNER, source: "ics", read: ["private-google-calendar-id"], write: "private-write-calendar-id", ics: seal(ICS, `hostcal|${HOST}|ics`), icsAddedAt: "2026-11-20T00:00:00.000Z" })],
  ["SET", GOOD, JSON.stringify({ at: Date.now(), busy: [[1, 2]], source: "ics" }), "EX", 600],
  ["SET", ERR, JSON.stringify({ at: Date.now(), message: "synthetic" }), "EX", 600],
]);

async function connectGoogle(shop: Store, email = OWNER): Promise<void> {
  tokenOf = email;
  const HOST = hostId(email);
  const session = await openSession(email);
  const url = await beginConsent("google", { statsId: shop.statsId!, sid: shop.sid!, sessionCookie: session, email, host: HOST, scopes: GOOGLE_HOST_SCOPES });
  const taken = await takeConsent("google", new URL(url).searchParams.get("state") ?? "", { sessionCookie: session, email });
  assert.ok(taken, "consent taken");
  const done = await finishConsent("google", { statsId: taken.statsId, code: "good", verifier: taken.verifier, by: email, owner: { email: shop.email, handle: shop.handle }, host: taken.host, startedAt: taken.at });
  assert.equal(done.ok, true, "the host's Google Calendar is connected");
}

// ---- Row 54: addHostIcs ------------------------------------------------------------------------------------------

for (const how of ["erased", "erasing", "moved"] as const) {
  test(`row 54: addHostIcs with the store ${how} while the private calendar is read writes nothing back`, async () => {
    const shop = await shopWithHost();
    let read = 0;
    state.during = async () => { read += 1; await erase(shop, how); };
    const added = await addHostIcs(shop, OWNER, ICS, "UTC", {}, state.now);
    assert.equal(read, 1, "the private calendar was read, and the store erased during that read");
    assert.deepEqual(added, { ok: false, message: "This store changed while the calendar was being read, so nothing was added." }, "never told the address was added");
    assert.equal(await cfg(), null, "the sealed private address is not written back");
    assert.deepEqual(await readings(), [null, null], "nor the busy times read from it");
  });
}

test("row 54 control: a live store keeps the sealed address and the busy times, and forgets the last failure", async () => {
  const shop = await shopWithHost();
  await redis.pipeline([["SET", ERR, JSON.stringify({ at: 1, message: "old" }), "EX", 600]]);
  const added = await addHostIcs(shop, OWNER, ICS, "UTC", {}, state.now);
  assert.deepEqual(added, { ok: true });
  const kept = JSON.parse(String(await cfg())) as { source: string; ics: string; email: string };
  assert.equal(kept.source, "ics");
  assert.ok(kept.ics.length > 0 && !kept.ics.includes("private-fenced"), "kept sealed");
  const [good, err] = await readings();
  assert.equal(JSON.parse(String(good)).busy.length, 1, "the busy times read are kept");
  assert.equal(err, null, "the last failure is forgotten");
});

// ---- Row 55: setHostCalendars ------------------------------------------------------------------------------------

for (const how of ["erased", "erasing", "moved"] as const) {
  test(`row 55: setHostCalendars with the store ${how} while Google lists the calendars writes nothing back`, async () => {
    const shop = await shopWithHost();
    await connectGoogle(shop);
    duringList = () => erase(shop, how);
    const problem = await setHostCalendars(shop, OWNER, ["team@group.calendar.google.com"], "team@group.calendar.google.com");
    assert.equal(problem, "unavailable", "never told the choice was kept");
    assert.equal(await cfg(), null, "the address and the Google calendar ids are not written back");
  });
}

test("row 55 control: a live store keeps the choice and forgets the last reading", async () => {
  const shop = await shopWithHost();
  await connectGoogle(shop);
  await redis.pipeline([["SET", GOOD, JSON.stringify({ at: 1, busy: [], source: "google" }), "EX", 600]]);
  assert.equal(await setHostCalendars(shop, OWNER, ["team@group.calendar.google.com"], "team@group.calendar.google.com"), null);
  const kept = JSON.parse(String(await cfg())) as { read: string[]; write: string };
  assert.deepEqual([kept.read, kept.write], [["team@group.calendar.google.com"], "team@group.calendar.google.com"]);
  assert.equal((await readings())[0], null, "the last reading is forgotten, so the next look reads the new choice");
});

// ---- Row 56: removeHostIcs ---------------------------------------------------------------------------------------

for (const how of ["erased", "erasing", "moved"] as const) {
  test(`row 56: removeHostIcs with the store ${how} after its read never writes the old settings back`, async () => {
    const shop = await shopWithHost();
    await seedIcs();
    const real = redis.pipeline.bind(redis);
    let struck = false;
    // The walk lands right after removeHostIcs read the settings, before its write.
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const answer = await real(commands);
      if (!struck && commands.some((c) => c[0] === "GET" && c[1] === CFG)) {
        struck = true;
        await erase(shop, how);
        if (how !== "erased") await real([["DEL", ...hostCalendarKeys(HOST)]]);
      }
      return answer;
    }) as typeof redis.pipeline;
    try {
      await removeHostIcs(shop, OWNER);
    } finally {
      redis.pipeline = real;
    }
    assert.equal(struck, true);
    assert.equal(await cfg(), null, "the address and the Google calendar ids stay erased");
    assert.deepEqual(await readings(), [null, null]);
  });
}

test("row 56 control: a live store forgets the address and what was read from it, and keeps the Google choice", async () => {
  const shop = await shopWithHost();
  await seedIcs();
  await removeHostIcs(shop, OWNER);
  const kept = JSON.parse(String(await cfg())) as { source: string; ics: string; read: string[] };
  assert.deepEqual([kept.source, kept.ics, kept.read], ["none", "", ["private-google-calendar-id"]]);
  assert.deepEqual(await readings(), [null, null]);
});

// ---- Row 179: setHostSource and disconnectHostGoogle --------------------------------------------------------------

/** Runs `action` with the closing walk landing right after it read the settings, before its write. */
async function struckAfterRead(shop: Store, how: Erasure, action: () => Promise<unknown>): Promise<unknown> {
  const real = redis.pipeline.bind(redis);
  let struck = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const answer = await real(commands);
    if (!struck && commands.some((c) => c[0] === "GET" && c[1] === CFG)) {
      struck = true;
      await erase(shop, how);
      if (how !== "erased") await real([["DEL", ...hostCalendarKeys(HOST)]]);
    }
    return answer;
  }) as typeof redis.pipeline;
  try {
    return await action();
  } finally {
    redis.pipeline = real;
    assert.equal(struck, true, "the store was erased between the read and the write");
  }
}

for (const how of ["erased", "erasing", "moved"] as const) {
  test(`row 179: setHostSource with the store ${how} after its read never writes the old settings back`, async () => {
    const shop = await shopWithHost();
    await seedIcs();
    assert.equal(await struckAfterRead(shop, how, () => setHostSource(shop, OWNER, "none")), "unavailable", "never told the source was changed");
    assert.equal(await cfg(), null, "the sealed private address and the Google calendar ids stay erased");
    assert.deepEqual(await readings(), [null, null]);
  });
  test(`row 179: disconnectHostGoogle with the store ${how} after its read never writes the old settings back`, async () => {
    const shop = await shopWithHost();
    await seedIcs();
    await struckAfterRead(shop, how, () => disconnectHostGoogle(shop, OWNER));
    assert.equal(await cfg(), null, "the sealed private address stays erased");
    assert.deepEqual(await readings(), [null, null]);
  });
}

test("row 179 control: a live store changes the source and leaves the rest", async () => {
  const shop = await shopWithHost();
  await seedIcs();
  assert.equal(await setHostSource(shop, OWNER, "none"), null);
  const kept = JSON.parse(String(await cfg())) as { source: string; ics: string; read: string[]; write: string };
  assert.deepEqual([kept.source, kept.ics.length > 0, kept.read, kept.write], ["none", true, ["private-google-calendar-id"], "private-write-calendar-id"]);
});

test("row 179 control: a live store's disconnect forgets the Google choice and what was read, and keeps the iCal address", async () => {
  const shop = await shopWithHost();
  await seedIcs();
  await disconnectHostGoogle(shop, OWNER);
  const kept = JSON.parse(String(await cfg())) as { source: string; ics: string; read: string[]; write: string };
  assert.deepEqual([kept.source, kept.ics.length > 0, kept.read, kept.write], ["ics", true, [], ""]);
  assert.deepEqual(await readings(), [null, null]);
});

test("a store from before ids is told by its owner's record", async () => {
  const shop = await shopWithHost();
  const old = { ...shop, sid: "" } as Store;
  const record = storeIdCommand(shop.sid);
  assert.ok(record);
  await seedIcs();
  await removeHostIcs(old, OWNER);
  assert.equal(JSON.parse(String(await cfg())).ics, "", "its own record: written");
  await seedIcs();
  assert.equal(await setHostSource(old, OWNER, "none"), null);
  assert.equal(JSON.parse(String(await cfg())).source, "none", "its own record: written");
  await seedIcs();
  assert.equal(await setHostSource({ ...old, statsId: "s0000000000000000-another" } as Store, OWNER, "none"), "unavailable");
  assert.equal(JSON.parse(String(await cfg())).source, "ics", "a record that names another store: nothing written");
});

for (const how of ["erasing", "moved"] as const) {
  test(`what a host takes away from a store ${how} is taken away, since their calendar may serve another store`, async () => {
    const shop = await shopWithHost();
    await erase(shop, how);
    await seedIcs();
    await disconnectHostGoogle(shop, OWNER);
    const left = JSON.parse(String(await cfg())) as { ics: string; read: string[]; write: string };
    assert.deepEqual([left.ics.length > 0, left.read, left.write, await readings()], [true, [], "", [null, null]], "Google's calendars, and what was read");
    await seedIcs();
    await removeHostIcs(shop, OWNER);
    assert.deepEqual([JSON.parse(String(await cfg())).ics, await readings()], ["", [null, null]], "the private address, and what was read");
  });
}

/** Runs `ask`, with `other` landing after what `ask` read and before what it writes. */
async function between<T>(other: () => Promise<unknown>, ask: () => Promise<T>): Promise<T> {
  const real = redis.pipeline.bind(redis);
  let waiting = true;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (waiting && String(commands[0]?.[1]).startsWith("-- marktmorgen:host-config-live:v1\n")) {
      waiting = false;
      await other();
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    return await ask();
  } finally {
    redis.pipeline = real;
    assert.equal(waiting, false, "control: the other change landed in between");
  }
}

test("with no settings kept, disconnecting Google still forgets what was read", async () => {
  const shop = await shopWithHost();
  await seedIcs();
  redis.run(["DEL", CFG]);
  await disconnectHostGoogle(shop, OWNER);
  assert.deepEqual([await cfg(), await readings()], [null, [null, null]]);
});

test("a private address taken away is never put back by a change that read the settings before", async () => {
  const shop = await shopWithHost();
  await connectGoogle(shop);
  const team = "team@group.calendar.google.com";
  for (const [words, ask, answered] of [
    ["the source", () => setHostSource(shop, OWNER, "google"), "unavailable"],
    ["the calendars", () => setHostCalendars(shop, OWNER, [team], team), "unavailable"],
  ] as const) {
    await seedIcs();
    assert.equal(await between(() => removeHostIcs(shop, OWNER), ask), answered, `${words}: not said to be done`);
    assert.equal(JSON.parse(String(await cfg())).ics, "", `${words}: the address stays away`);
    assert.equal(await ask(), null, `${words}: asked again, it is done`);
    assert.equal(JSON.parse(String(await cfg())).ics, "");
  }
});

test("a change that landed first is never undone, and what was asked is never said to be done", async () => {
  const shop = await shopWithHost();
  await connectGoogle(shop);
  await seedIcs();
  const added = await between(() => setHostSource(shop, OWNER, "none"), () => addHostIcs(shop, OWNER, ICS, "UTC", {}, state.now));
  assert.ok(!added.ok && /changed somewhere else/.test(added.message));
  assert.equal(JSON.parse(String(await cfg())).source, "none");
  // What takes something away is taken from the settings as the other change left them.
  await connectGoogle(shop);
  const team = "team@group.calendar.google.com";
  await seedIcs();
  await between(() => setHostCalendars(shop, OWNER, [team], team), () => removeHostIcs(shop, OWNER));
  const without = JSON.parse(String(await cfg())) as { ics: string; read: string[]; write: string };
  assert.deepEqual([without.ics, without.read, without.write], ["", [team], team]);
  await seedIcs();
  await between(() => setHostSource(shop, OWNER, "none"), () => disconnectHostGoogle(shop, OWNER));
  const off = JSON.parse(String(await cfg())) as { source: string; ics: string; read: string[]; write: string };
  assert.deepEqual([off.source, off.ics.length > 0, off.read, off.write], ["none", true, [], ""], "disconnecting Google leaves the address");
  // Changed again before the second try: said as not done, and nothing of either change is lost.
  await seedIcs();
  let turns = 0;
  const real = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (String(commands[0]?.[1]).startsWith("-- marktmorgen:host-config-live:v1\n")) {
      turns += 1;
      await real([["SET", CFG, JSON.stringify({ ...JSON.parse(String((await real([["GET", CFG]]))[0])), write: `turn-${turns}` })]]);
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    await assert.rejects(() => removeHostIcs(shop, OWNER), UnknownReplyError);
  } finally {
    redis.pipeline = real;
  }
  const last = JSON.parse(String(await cfg())) as { ics: string; write: string };
  assert.deepEqual([turns, last.ics.length > 0, last.write], [2, true, "turn-2"]);
});

test("the first settings of a host, made twice at once, keep the one that landed", async () => {
  const shop = await shopWithHost();
  redis.run(["DEL", `nl:hostcal:cfg:${hostId(OWNER)}`]);
  assert.equal(await between(() => addHostIcs(shop, OWNER, ICS, "UTC", {}, state.now), () => setHostSource(shop, OWNER, "none")), "unavailable");
  assert.equal(JSON.parse(String(await cfg())).source, "ics");
});

test("an unknown answer from the fenced write is never told as done", async () => {
  for (const reply of [[], [null], [-1], [2], ["1"]]) {
    const shop = await shopWithHost();
    const real = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) =>
      commands[0]?.[0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:host-config-live:v1\n") ? reply : real(commands)) as typeof redis.pipeline;
    try {
      await assert.rejects(() => addHostIcs(shop, OWNER, ICS, "UTC", {}, state.now), /fenced on its store/, `${JSON.stringify(reply)}: addHostIcs`);
      await seedIcs();
      await assert.rejects(() => removeHostIcs(shop, OWNER), /fenced on its store/, `${JSON.stringify(reply)}: removeHostIcs`);
      await assert.rejects(() => setHostSource(shop, OWNER, "none"), /fenced on its store/, `${JSON.stringify(reply)}: setHostSource`);
      await assert.rejects(() => disconnectHostGoogle(shop, OWNER), /fenced on its store/, `${JSON.stringify(reply)}: disconnectHostGoogle`);
    } finally {
      redis.pipeline = real;
    }
  }
});

// ---- Row 150 (b): the whole route against one integration unit ---------------------------------------------------

/** Billed as Upstash bills it: a plain command is one; a script is one plus every redis.call written in it. */
const billed = (command: (string | number)[]): number =>
  command[0] === "EVAL" ? 1 + (String(command[1]).match(/redis\.call\(/g) ?? []).length : 1;
/** One of the day's essential studio requests as tests/plan-cost-registry.ts prices it: every action here takes one ("member"). */
const ESSENTIAL = 40;
/** One integration unit as tests/plan-cost-registry.ts prices it, with the host calendar route's measured extra. */
const UNIT = 10 + TAKE_COMMANDS + HOST_CALENDAR_ROUTE_EXTRA_COMMANDS;

test("row 150 (b): every action of the route, iCal and Google, measured against one integration unit", async () => {
  await shopWithHost();
  // A paying store, the plan whose worst month the registry prices. Its period is not funded: a funded one also reserves
  // the paid resource window (lib/contract-resource-window.ts), which refuses while the commercial review is absent.
  await setSubscription(OWNER, { customerId: "cus_FencedHost0001", subscriptionId: "sub_FencedHost0001", active: true, tier: "creator", cycle: "month", period: paidPeriod() });
  const shop = (await storeForEmail(OWNER))!;
  const session = await openSession(OWNER);
  const real = redis.pipeline.bind(redis);
  const measured = async (body: Record<string, unknown>) => {
    let commands = 0;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      for (const command of batch) {
        commands += billed(command);
        if (process.env.LIST_COMMANDS) console.log("CMD", billed(command), String(command[0]), String(command[0] === "EVAL" ? String(command[1]).split("\n")[0] : command[1]).slice(0, 70));
      }
      return real(batch);
    }) as typeof redis.pipeline;
    try {
      const response = await POST(new NextRequest(`${ORIGIN}/api/store/host-calendar?store=${shop.sid}`, {
        method: "POST",
        headers: { host: "marktmorgen.com", origin: ORIGIN, cookie: `${SESSION_COOKIE}=${session}`, "content-type": "application/json" },
        body: JSON.stringify({ tz: "UTC", ...body }),
      }));
      return { status: response.status, commands };
    } finally {
      redis.pipeline = real;
    }
  };
  const add = await measured({ action: "ics-add", url: ICS });
  assert.equal(add.status, 200);
  const check = await measured({ action: "check" });
  assert.equal(check.status, 200);
  console.log(`MEASURED ics-add=${add.commands} check=${check.commands} unit=${UNIT}`);
  assert.ok(add.commands > 0 && add.commands <= UNIT, `ics-add bills ${add.commands}, over one priced integration unit's ${UNIT}`);
  assert.ok(check.commands > 0 && check.commands <= UNIT, `check bills ${check.commands}, over one priced integration unit's ${UNIT}`);
  // The Google paths (Claude 2's LEVE on eb475eee2d): with Google connected, choosing calendars reads Google's list and the
  // connection, and a check with Google as the source reads the connection and free/busy; every other action too.
  const remove = await measured({ action: "ics-remove" });
  assert.equal(remove.status, 200);
  await connectGoogle(shop);
  const google: [string, Record<string, unknown>][] = [
    ["source google", { action: "source", source: "google" }],
    ["calendars", { action: "calendars", read: ["team@group.calendar.google.com"], write: "team@group.calendar.google.com" }],
    ["check (Google)", { action: "check" }],
    ["source none", { action: "source", source: "none" }],
    ["disconnect", { action: "disconnect" }],
  ];
  for (const [words, body] of google) {
    const run = await measured(body);
    console.log(`MEASURED ${words}=${run.commands} unit=${UNIT}`);
    assert.equal(run.status, 200, `${words} answered ${run.status}`);
    assert.ok(run.commands > 0 && run.commands <= UNIT, `${words} bills ${run.commands}, over one priced integration unit's ${UNIT}`);
  }
  console.log(`MEASURED ics-remove=${remove.commands} unit=${UNIT}`);
  assert.ok(remove.commands > 0 && remove.commands <= UNIT, `ics-remove bills ${remove.commands}, over one priced integration unit's ${UNIT}`);
});

test("the same by a member of the team whose Google token is renewed each time: inside what each action takes", async () => {
  const MEMBER = "host-on-the-team@example.com";
  await shopWithHost();
  await setSubscription(OWNER, { customerId: "cus_FencedHost0001", subscriptionId: "sub_FencedHost0001", active: true, tier: "pro", cycle: "month", period: paidPeriod() });
  const shop = (await storeForEmail(OWNER))!;
  const invited = await inviteMember(shop, MEMBER, "editor", ORIGIN);
  assert.ok(invited.ok, JSON.stringify(invited));
  const joined = await spendInvite(/token=([0-9a-f]{64})/.exec(mail)?.[1] ?? "");
  assert.ok(joined.ok, JSON.stringify(joined));
  tokenLives = 1;
  try {
    const session = await openSession(MEMBER);
    await connectGoogle(shop, MEMBER);
    const team = "team@group.calendar.google.com";
    const actions: [string, Record<string, unknown>, number][] = [
      ["source google", { action: "source", source: "google" }, ESSENTIAL + UNIT],
      ["calendars", { action: "calendars", read: [team], write: team }, ESSENTIAL + UNIT],
      ["check", { action: "check" }, ESSENTIAL + UNIT],
      ["ics-add", { action: "ics-add", url: ICS }, ESSENTIAL + UNIT],
      ["ics-remove", { action: "ics-remove" }, ESSENTIAL],
      ["source none", { action: "source", source: "none" }, ESSENTIAL + UNIT],
      ["disconnect", { action: "disconnect" }, ESSENTIAL],
    ];
    const real = redis.pipeline.bind(redis);
    for (const [words, body, room] of actions) {
      for (const key of redis.keys().filter((k) => k.startsWith("nl:rl:"))) redis.run(["DEL", key]);
      let commands = 0;
      redis.pipeline = (async (batch: (string | number)[][]) => {
        for (const command of batch) commands += billed(command);
        return real(batch);
      }) as typeof redis.pipeline;
      try {
        const response = await POST(new NextRequest(`${ORIGIN}/api/store/host-calendar?store=${shop.sid}`, {
          method: "POST",
          headers: { host: "marktmorgen.com", origin: ORIGIN, cookie: `${SESSION_COOKIE}=${session}`, "content-type": "application/json" },
          body: JSON.stringify({ tz: "UTC", ...body }),
        }));
        assert.equal(response.status, 200, `${words} answered ${response.status}`);
      } finally {
        redis.pipeline = real;
      }
      console.log(`MEASURED member ${words}=${commands} room=${room}`);
      assert.ok(commands > 0 && commands <= room, `${words} bills ${commands}, over the ${room} it takes`);
    }
  } finally {
    tokenLives = 3600;
  }
});
