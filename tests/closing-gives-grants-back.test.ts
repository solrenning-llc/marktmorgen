/**
 * Issue #4012: a closing store's walk deleted its meeting and Meta connections (`nl:meet:conn:`, `nl:metaads:conn:`)
 * without giving their access back, so Google Calendar, Zoom and Meta stayed open to us at the provider with no token
 * left here to end it.
 *
 * Now the closing store gives each back before its keys go, only when nothing else here uses the same account
 * (the account's index, as a disconnect does since #4011), and leaves that index.
 *
 * Synthetic only: fetch is mocked, no provider is called, every token is made up here.
 */
import { createHash } from "node:crypto";
import { BATCH_KEY, GIVE_BACK_ROOM_MS, WALK_GAP_MS, eraseClosed, markDue, queueDeleted } from "@/lib/closed-store-data";
import { withCutoff } from "@/lib/fetch-timeout";
import { ERASING_KEY, claimHandle, createStore, deleteStore, ensureStatsId, ensureStoreId, erasingField, moveAccount, storeForEmail, storeRef } from "@/lib/store";
import { hostCalendarKeys } from "@/lib/host-calendar";
import { hostId } from "@/lib/host-claims";
import { NotConnected, accessFor } from "@/lib/meet-connect";
import { seal } from "@/lib/secret-box";
import { store as redis } from "./redis-stub";
import { closeForErasure } from "./closed-for-erasure";
import { CLOSING_GIVE_BACK_COMMANDS, END_HOSTS_COMMANDS } from "./plan-cost-registry";
import { dropTeam, putMember } from "@/lib/team";
import { done, is, part } from "./check";

process.env.META_APP_ID ??= "tests-only-meta-app";
process.env.META_APP_SECRET ??= "tests-only-meta-secret";
process.env.GOOGLE_OAUTH_CLIENT_ID ??= "tests-only-google";
process.env.GOOGLE_OAUTH_CLIENT_SECRET ??= "tests-only-google-secret";
process.env.ZOOM_CLIENT_ID ??= "tests-only-zoom";
process.env.ZOOM_CLIENT_SECRET ??= "tests-only-zoom-secret";
process.env.ZOOM_WEBHOOK_SECRET_TOKEN ??= "tests-only-zoom-webhook";

const X = "closing-grants@example.com";
const OTHER = "s0000000000000000-otherstore1";
const META_USER = "10150000000004012";
const hash = (value: string) => createHash("sha256").update(value).digest("hex").slice(0, 40);
const meetUser = (provider: string) => `nl:meet:user:${provider}:${hash(`meet-user:${provider}:acct-${provider}`)}`;
const metaUser = `nl:metaads:user:${hash(`metaads-user:${META_USER}`)}`;

/** What each provider was asked, in order, with the token it was asked about. */
let asked: string[] = [];
/** How long each provider takes to answer, on the test clock (the store lock's time runs with it). */
let answerMs = 0;
let refuse = false;
let unreachable = false;
/** Done while Google or Zoom renews a token, before it answers. */
let whileRenewing: () => unknown = () => {};
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(String(input));
  if (answerMs) redis.advance(answerMs);
  const body = new URLSearchParams(String(init?.body ?? ""));
  const said = (what: string, answer: unknown) => {
    asked.push(what);
    if (unreachable) throw new TypeError("synthetic: fetch failed");
    return refuse ? new Response(JSON.stringify({ error: "server_error" }), { status: 503 }) : new Response(JSON.stringify(answer), { status: 200 });
  };
  if (u.pathname.endsWith("/revoke") && u.hostname.includes("zoom")) return said(`zoom revoke ${u.searchParams.get("token")}`, { status: "success" });
  if (u.pathname.endsWith("/token") && !u.hostname.includes("zoom")) {
    await whileRenewing();
    return said(`google renew ${body.get("refresh_token")}`, { access_token: "google-new", expires_in: 3600, scope: "" });
  }
  if (u.pathname.endsWith("/revoke")) return said(`google revoke ${body.get("token")}`, {});
  if (u.pathname.endsWith("/token") && u.hostname.includes("zoom")) {
    await whileRenewing();
    return said(`zoom renew ${body.get("refresh_token")}`, { access_token: "zoom-new", refresh_token: "zoom-next", expires_in: 3600, scope: "" });
  }
  if (init?.method === "DELETE" && u.pathname.endsWith("/me/permissions")) return said(`meta ${u.searchParams.get("access_token")}`, { success: true });
  throw Error(`Unexpected synthetic provider request: ${init?.method ?? "GET"} ${u.hostname}${u.pathname}`);
}) as typeof fetch;
const ALL = ["google revoke google-refresh", "zoom renew zoom-refresh", "zoom revoke zoom-new", "meta meta-token"];

function meetConnection(space: string, provider: string, expires = 0, host = ""): string {
  const slot = host ? `|h:${host}` : "";
  const ctx = (which: string) => `meet|${space}|${provider}${slot}|${which}`;
  return JSON.stringify({
    provider,
    account: { id: `acct-${provider}`, email: "creator@example.test", name: "" },
    refresh: seal(`${provider}-refresh`, ctx("refresh")),
    access: seal(`${provider}-access`, ctx("access")),
    expires,
    scope: "",
    connectedAt: 1,
    by: "creator@example.test",
    owner: { email: "creator@example.test", handle: "fixture" },
    broken: "",
    brokenAt: 0,
  });
}
function metaConnection(statsId: string): string {
  return JSON.stringify({
    user: META_USER,
    token: seal("meta-token", `metaads|${statsId}|token`),
    expires: 0,
    accounts: [],
    account: "",
    connectedAt: 1,
    by: "creator@example.test",
    sid: "",
    owner: { email: "creator@example.test", handle: "fixture" },
    broken: "",
  });
}
function connect(statsId: string, zoomExpires = 0): void {
  for (const provider of ["google", "zoom"]) {
    redis.run(["SET", `nl:meet:conn:${statsId}:${provider}`, meetConnection(statsId, provider, zoomExpires)]);
    redis.run(["SADD", meetUser(provider), statsId]);
  }
  redis.run(["SET", `nl:metaads:conn:${statsId}`, metaConnection(statsId)]);
  redis.run(["SADD", metaUser, statsId]);
  redis.run(["SADD", "nl:metaads:stores", statsId]);
}

/** A store connected to all three, closed and due for its erasure. */
async function closing(zoomExpires = 0): Promise<{ statsId: string; at: number }> {
  redis.clear();
  asked = [];
  await claimHandle(X, "closinggrants", "Closing Grants", "");
  await ensureStatsId(X);
  await ensureStoreId(X);
  const statsId = (await storeForEmail(X))?.statsId;
  if (!statsId) throw new Error("setup: no store");
  connect(statsId, zoomExpires);
  await closeForErasure(X);
  const at = Date.now();
  await markDue(X, at - 1000);
  return { statsId, at };
}
const erase = (at: number, ms = 30_000) => eraseClosed(Date.now() + ms, async () => {}, at);
const gone = async () => (await storeForEmail(X)) === null;
const listed = (statsId: string) => [meetUser("google"), meetUser("zoom"), metaUser].map((key) => redis.run(["SISMEMBER", key, statsId]));

/** Runs `work` with some commands answered by `answer` instead of the database; undefined leaves one alone. */
async function answering<T>(answer: (commands: (string | number)[][]) => unknown[] | undefined, work: () => Promise<T>): Promise<T> {
  const real = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => answer(commands) ?? real.call(redis, commands)) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = real;
  }
}

async function main(): Promise<void> {
  part("A closing store that alone uses its accounts gives all three back");
  {
    const { statsId, at } = await closing();
    let sent = 0;
    const run = await answering((commands) => {
      const text = JSON.stringify(commands);
      if (/nl:meet:(conn|user):|nl:metaads:(conn|user):/.test(text)) sent += commands.length;
      return undefined;
    }, () => erase(at));
    is("the store was prepared and its record is gone", [run.stores, await gone()], [1, true]);
    is("Google by its refresh token, Zoom by an access token renewed first, Meta by its token", asked, ALL);
    is("and it is out of every account's index", listed(statsId), [0, 0, 0]);
    is("within what the closing is priced at", sent <= CLOSING_GIVE_BACK_COMMANDS, true);
    await erase(at + WALK_GAP_MS + 1);
    is("the walk's next run gives nothing back twice", asked, ALL);
  }

  part("A Zoom access token that still works is used as it is");
  {
    const { at } = await closing(Date.now() + 3_600_000);
    await erase(at);
    is("no renewal", asked, ["google revoke google-refresh", "zoom revoke zoom-access", "meta meta-token"]);
  }

  part("Another store here uses the same accounts");
  {
    const { statsId, at } = await closing();
    connect(OTHER);
    await erase(at);
    is("nothing is given back", [asked, await gone()], [[], true]);
    is("the other store is still connected", ["meet:conn:X:google", "meet:conn:X:zoom", "metaads:conn:X"].map((key) => typeof redis.run(["GET", `nl:${key.replace("X", OTHER)}`])), ["string", "string", "string"]);
    is("the closing store left the indexes, the other did not", [listed(statsId), listed(OTHER)], [[0, 0, 0], [1, 1, 1]]);
  }

  part("A team host's own calendar on the same Google account");
  {
    const { at } = await closing();
    const host = hostId("teammate@example.com");
    redis.run(["SET", `nl:meet:conn:hosts:google:h:${host}`, meetConnection("hosts", "google", 0, host)]);
    redis.run(["SADD", meetUser("google"), `h:${host}`]);
    await erase(at);
    is("Google is kept; the others go back", asked, ALL.slice(1));
  }

  part("Providers that take nine seconds each, within the lock's fifteen");
  {
    const { at } = await closing();
    answerMs = 9_000;
    const run = await erase(at, 120_000);
    answerMs = 0;
    is("all are given back and the store is still erased on this run", [asked, run.stores, await gone()], [ALL, 1, true]);
  }

  part("Meta takes nine seconds and the database seven more after it");
  {
    const { at } = await closing();
    answerMs = 9_000;
    let after = 0;
    const run = await answering(() => {
      if (asked.length === ALL.length && ++after === 2) redis.advance(7_000);
      return undefined;
    }, () => erase(at, 120_000));
    answerMs = 0;
    is("the lock was made to last after Meta too", [after > 2, run.stores, await gone()], [true, 1, true]);
  }

  part("Providers that refuse");
  {
    const { at } = await closing();
    refuse = true;
    const run = await erase(at);
    refuse = false;
    is("each was asked, and none keeps the store's data", [asked, run.stores, await gone()], [["google revoke google-refresh", "zoom renew zoom-refresh", "meta meta-token"], 1, true]);
  }

  part("An account index that does not read");
  {
    for (const [what, index, before] of [["Google's", /^nl:meet:user:google:/, []], ["Meta's", /^nl:metaads:user:/, ALL.slice(0, 3)]] as const) {
      const { statsId, at } = await closing();
      await answering((commands) => (commands[0][0] === "SMEMBERS" && index.test(String(commands[0][1])) ? [{ unexpected: true }] : undefined), () => erase(at).catch(() => null));
      const kept = [`nl:meet:conn:${statsId}:google`, `nl:metaads:conn:${statsId}`].map((key) => typeof redis.run(["GET", key]));
      is(`${what}: nothing more is given back, and the store waits with its tokens`, [asked, await gone(), kept], [before, false, ["string", "string"]]);
      asked = [];
      await erase(at + WALK_GAP_MS + 1);
      is("a later run that reads it gives them back and erases the store", [asked, await gone()], [ALL, true]);
    }
    const { statsId, at } = await closing();
    redis.run(["SET", `nl:meet:conn:${OTHER}:google`, "{"]);
    redis.run(["SADD", meetUser("google"), OTHER]);
    redis.run(["SET", `nl:metaads:conn:${OTHER}`, "{"]);
    redis.run(["SADD", metaUser, OTHER]);
    await erase(at);
    is("another store's damaged connection on the account never keeps this one from closing", [asked, await gone(), listed(statsId)], [ALL.slice(1, 3), true, [0, 0, 0]]);
  }

  part("The lock runs out while Zoom renews the token");
  {
    const { at } = await closing();
    whileRenewing = () => redis.advance(60_000);
    await erase(at).catch(() => null);
    whileRenewing = () => {};
    is("the renewed token is given back, since the one kept stopped working, and the store waits", [asked, await gone()], [ALL.slice(0, 3), false]);
  }

  part("Another store connects the closing store's Zoom account while Zoom answers the renewal");
  {
    const { at } = await closing();
    whileRenewing = () => {
      redis.run(["SET", `nl:meet:conn:${OTHER}:zoom`, meetConnection(OTHER, "zoom")]);
      redis.run(["SADD", meetUser("zoom"), OTHER]);
    };
    await erase(at);
    whileRenewing = () => {};
    is("its access is not ended, and the store goes", [asked, await gone()], [[ALL[0], ALL[1], ALL[3]], true]);
    const unread = await closing();
    let looks = 0;
    await answering((commands) => (commands[0][0] === "SMEMBERS" && String(commands[0][1]) === meetUser("zoom") && (looks += 1) === 2 ? [{ unexpected: true }] : undefined), () => erase(unread.at));
    is("nor when who uses the account does not read then: the store goes all the same", [looks, asked, await gone()], [2, [ALL[0], ALL[1], ALL[3]], true]);
  }

  part("A renewal answered after the store began to go");
  {
    const { statsId } = await closing();
    const store = (await storeForEmail(X))!;
    whileRenewing = async () => redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]);
    const said = await accessFor(statsId, "zoom", async () => {}, "", store).then(() => "let in", (error: unknown) => (error instanceof NotConnected ? "not connected" : String(error)));
    whileRenewing = () => {};
    is("the renewed token is given back, since the store's closing can no longer use the one it read", [said, asked], ["not connected", ["zoom renew zoom-refresh", "zoom revoke zoom-new"]]);
    asked = [];
    redis.run(["SET", `nl:meet:conn:${OTHER}:zoom`, meetConnection(OTHER, "zoom")]);
    redis.run(["SADD", meetUser("zoom"), OTHER]);
    redis.run(["HDEL", ERASING_KEY, await erasingField(storeRef(store))]);
    whileRenewing = async () => redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]);
    await accessFor(statsId, "zoom", async () => {}, "", store).catch(() => null);
    whileRenewing = () => {};
    is("not while another store uses the account", asked, ["zoom renew zoom-refresh"]);
  }

  part("The owner moves to another address while a provider renews: the store only moved");
  for (const provider of ["google", "zoom"] as const) {
    redis.clear();
    asked = [];
    await claimHandle(X, "closinggrants", "Closing Grants", "");
    await ensureStatsId(X);
    await ensureStoreId(X);
    const store = (await storeForEmail(X))!;
    connect(store.statsId!);
    let moved = false;
    whileRenewing = async () => {
      moved = (await moveAccount(X, "moved-grants@example.com")).ok;
    };
    const said = await accessFor(store.statsId!, provider, async () => {}, "", store).then(() => "let in", String);
    whileRenewing = () => {};
    is(`${provider}: it goes on, and nothing is given back`, [moved, said, asked], [true, "let in", [`${provider} renew ${provider}-refresh`]]);
    const now = (await storeForEmail("moved-grants@example.com"))!;
    is("the next use, at the new address, asks nobody", [await accessFor(now.statsId!, provider, async () => {}, "", now).then(() => "let in", String), asked.length], ["let in", 1]);
  }

  part("A connection whose reply does not read");
  for (const key of ["nl:meet:conn:", "nl:metaads:conn:"]) {
    const { statsId, at } = await closing();
    await answering((commands) => (commands.length === 1 && commands[0][0] === "GET" && String(commands[0][1]).startsWith(key) ? [{ unexpected: true }] : undefined), () => erase(at).catch(() => null));
    is(`${key} the store waits, its connection still there`, [await gone(), typeof redis.run(["GET", `${key}${statsId}${key.includes("meet") ? ":google" : ""}`])], [false, "string"]);
  }

  part("Damaged connections never keep a store from closing");
  {
    const { statsId, at } = await closing();
    redis.run(["SET", `nl:meet:conn:${statsId}:google`, JSON.stringify({ ...JSON.parse(meetConnection(statsId, "google")), provider: "neither" })]);
    redis.run(["SET", `nl:meet:conn:${statsId}:zoom`, "{"]);
    redis.run(["SET", `nl:metaads:conn:${statsId}`, "{"]);
    const run = await erase(at);
    is("the token still inside goes back; the rest is let go", [asked, run.stores, await gone()], [["google revoke google-refresh"], 1, true]);
  }

  part("A run with too little time left to hear a provider out");
  {
    const { statsId, at } = await closing();
    await withCutoff(Date.now() + GIVE_BACK_ROOM_MS - 1_000, () => erase(at));
    is("nobody is asked, and the store waits with its tokens", [asked, await gone(), typeof redis.run(["GET", `nl:meet:conn:${statsId}:google`])], [[], false, "string"]);
    await erase(at + WALK_GAP_MS + 1);
    is("a later run gives them back and erases it", [asked, await gone()], [ALL, true]);
    const only = await closing();
    for (const provider of ["google", "zoom"]) redis.run(["DEL", `nl:meet:conn:${only.statsId}:${provider}`]);
    await withCutoff(Date.now() + GIVE_BACK_ROOM_MS - 1_000, () => erase(only.at));
    is("the same with Meta alone", [asked, await gone()], [[], false]);
  }

  const deleted = async () => {
    redis.clear();
    asked = [];
    await claimHandle(X, "closinggrants", "Closing Grants", "");
    const made = await createStore(X, "secondgrants", "Second Grants", "");
    if (!made.ok) throw new Error("setup: no second store");
    const ref = storeRef(made.store);
    await ensureStatsId(ref);
    const statsId = (await storeForEmail(ref))?.statsId as string;
    connect(statsId);
    is("set-up: it is deleted", (await deleteStore(ref, queueDeleted)).ok, true);
    return { ref, statsId, at: Date.now() };
  };
  part("A store its owner deleted from the studio, before its walk");
  {
    const { ref, statsId, at } = await deleted();
    const waiting = () => JSON.parse(String(redis.run(["HGET", BATCH_KEY, ref]) ?? "{}")).queued === true;
    const tokens = () => typeof redis.run(["GET", `nl:meet:conn:${statsId}:google`]);
    await withCutoff(Date.now() + GIVE_BACK_ROOM_MS - 1_000, () => erase(at));
    is("a run with too little time left leaves it waiting, its tokens kept", [asked, waiting(), tokens()], [[], true, "string"]);
    await answering((commands) => (commands[0][0] === "GET" && String(commands[0][1]).startsWith("nl:metaads:conn:") ? [{ unexpected: true }] : undefined), () => erase(at));
    is("a connection that does not read does too", [waiting(), tokens()], [true, "string"]);
    asked = [];
    await erase(at);
    is("then all three go back, and it is walked", [asked, waiting(), listed(statsId)], [ALL, false, [0, 0, 0]]);
  }

  part("Its place in an account's index that was not known to go: its own connection is nobody else's use");
  for (const [name, key] of [["Google", meetUser("google")], ["Zoom", meetUser("zoom")], ["Meta", metaUser]]) {
    const { at } = await deleted();
    await answering((commands) => (commands[0][0] === "SREM" && commands[0][1] === key ? [{ unexpected: true }] : undefined), () => erase(at));
    is(`${name}: all three go back`, asked, ALL);
  }

  // Issue #6026: a person's own Google Calendar connection is kept by the person, and nothing ended it when the last
  // store they served went.
  const HOST = hostId(X);
  const hostConn = `nl:meet:conn:hosts:google:h:${HOST}`;
  const settings = hostCalendarKeys(HOST)[0]!;
  const waitingFor = () => (JSON.parse(String(redis.run(["HGET", BATCH_KEY, X]) ?? "{}")) as { calendars?: string[] }).calendars ?? [];
  const personal = () => [redis.run(["EXISTS", hostConn]), redis.run(["EXISTS", settings]), redis.run(["SISMEMBER", meetUser("google"), `h:${HOST}`])];
  /** A closing store with no connection of its own, whose owner connected their own Google Calendar. */
  const withPersonal = async () => {
    const made = await closing();
    redis.run(["DEL", ...["google", "zoom"].map((p) => `nl:meet:conn:${made.statsId}:${p}`), `nl:metaads:conn:${made.statsId}`]);
    redis.run(["SREM", meetUser("google"), made.statsId]);
    redis.run(["SET", hostConn, meetConnection("hosts", "google", 0, HOST)]);
    redis.run(["SADD", meetUser("google"), `h:${HOST}`]);
    redis.run(["SET", settings, "{}"]);
    return made;
  };
  /** The walk to its end: the runs it takes, a gap apart. */
  const walked = async (at: number, runs = 3) => {
    for (let i = 0; i < runs; i += 1) await erase(at + i * (WALK_GAP_MS + 1)).catch(() => null);
  };

  part("The last store a person serves goes: their own Google Calendar connection");
  {
    const { at } = await withPersonal();
    let sent = 0;
    await answering((commands) => {
      if (/nl:meet:(conn|user|refresh):/.test(JSON.stringify(commands))) sent += commands.length;
      return undefined;
    }, () => walked(at));
    is("its access goes back, once, and it is deleted with their calendar", [asked, personal(), waitingFor()], [["google revoke google-refresh"], [0, 0, 0], []]);
    is("within what a closing store is priced at", sent <= END_HOSTS_COMMANDS, true);
  }

  part("A person with no connection of their own");
  {
    const { at } = await withPersonal();
    redis.run(["DEL", hostConn]);
    redis.run(["SREM", meetUser("google"), `h:${HOST}`]);
    await walked(at);
    is("their calendar goes with the store, and Google is asked nothing", [asked, personal(), waitingFor()], [[], [0, 0, 0], []]);
  }

  part("A consent at Google that finishes while the store is being closed");
  {
    const { at } = await withPersonal();
    redis.run(["DEL", hostConn]);
    let finished = false;
    await answering((commands) => {
      if (!finished && commands.some((c) => c[0] === "HSET" && c[1] === BATCH_KEY)) {
        finished = true;
        redis.run(["SET", hostConn, meetConnection("hosts", "google", 0, HOST)]);
      }
      return undefined;
    }, () => walked(at));
    is("set-up: the connection was written after the closing looked at the person", finished, true);
    is("it is ended too", [asked, personal(), waitingFor()], [["google revoke google-refresh"], [0, 0, 0], []]);
  }

  part("The last store a person serves is deleted from the studio");
  {
    redis.clear();
    asked = [];
    await claimHandle(X, "closinggrants", "Closing Grants", "");
    const made = await createStore(X, "secondgrants", "Second Grants", "");
    if (!made.ok) throw new Error("setup: no second store");
    const ref = storeRef(made.store);
    await ensureStatsId(ref);
    const MATE = "mate@example.com";
    const mate = hostId(MATE);
    const owned = (await storeForEmail(ref))!;
    if (!(await putMember(owned, MATE, "admin"))) throw new Error("setup: no teammate");
    const theirs = (host: string) => [`nl:meet:conn:hosts:google:h:${host}`, hostCalendarKeys(host)[0]!];
    for (const host of [mate, HOST]) {
      redis.run(["SET", theirs(host)[0], meetConnection("hosts", "google", 0, host)]);
      redis.run(["SET", theirs(host)[1], "{}"]);
      redis.run(["SADD", meetUser("google"), `h:${host}`]);
    }
    await answering((commands) => (commands[0][0] === "GET" && commands[0][1] === `nl:team:${made.store.sid}` ? [{ unexpected: true }] : undefined), async () => {
      is("a team that does not read: the store is not deleted", await deleteStore(ref, queueDeleted).then((r) => r.ok, () => false), false);
    });
    is("deleted", (await deleteStore(ref, queueDeleted)).ok, true);
    // The team's own list goes before the store is finished: who was on it is read from what the deletion kept.
    await dropTeam(owned);
    const left = (host: string) => theirs(host).map((key) => redis.run(["EXISTS", key]));
    await walked(Date.now() + 1);
    is("the teammate's connection and calendar are gone, and the owner's stay with their other store", [left(mate), left(HOST)], [[0, 0], [1, 1]]);
    is("the owner still uses that Google account, so its access stays", [asked, redis.run(["SMEMBERS", meetUser("google")])], [[], [`h:${HOST}`]]);
    is("and nothing is left to decide", redis.run(["HGET", BATCH_KEY, ref]), null);
  }

  part("A closing that stops after the team's step: its teammate is still known on the next run");
  for (const [how, lost] of [["the step's own answer is lost", true], ["the next step fails", false]] as const) {
    const { statsId, at } = await withPersonal();
    const store = (await storeForEmail(X))!;
    const MATE = "mate@example.com";
    const mate = hostId(MATE);
    const theirs = [`nl:meet:conn:hosts:google:h:${mate}`, hostCalendarKeys(mate)[0]!];
    if (!(await putMember(store, MATE, "admin"))) throw new Error("setup: no teammate");
    redis.run(["DEL", hostConn]);
    redis.run(["SREM", meetUser("google"), `h:${HOST}`]);
    redis.run(["SET", theirs[0], meetConnection("hosts", "google", 0, mate)]);
    redis.run(["SET", theirs[1], "{}"]);
    redis.run(["SADD", meetUser("google"), `h:${mate}`]);
    let stopped = 0;
    await answering((commands) => {
      const team = commands.some((c) => c[0] === "EVAL" && c.some((v) => String(v).includes(`nl:team:log:${store.sid}`)));
      if (lost ? team && !stopped : stopped === 1) {
        if (team) for (const command of commands) redis.run(command);
        stopped = 2;
        return [null];
      }
      if (team && !stopped) stopped = 1;
      return undefined;
    }, () => walked(at, 1));
    is(`${how}: set-up: it stopped, with the store still there`, [stopped, await gone(), theirs.map((key) => redis.run(["EXISTS", key]))], [2, false, [1, 1]]);
    await markDue(X, at - 1000);
    await walked(at + WALK_GAP_MS + 1, 4);
    is("their connection and calendar go, the access goes back, and the team's record goes with the store", [await gone(), asked, theirs.map((key) => redis.run(["EXISTS", key])), redis.run(["EXISTS", `nl:team:${store.sid}`])], [true, ["google revoke google-refresh"], [0, 0], 0]);
    is("nothing of it waits", [redis.run(["HGET", BATCH_KEY, X]), statsId === store.statsId], [null, true]);
  }

  part("Too little time, with somebody else on the account");
  {
    const { at } = await withPersonal();
    redis.run(["SET", `nl:meet:conn:${OTHER}:google`, meetConnection(OTHER, "google")]);
    redis.run(["SADD", meetUser("google"), OTHER]);
    await withCutoff(Date.now() + GIVE_BACK_ROOM_MS - 1_000, () => walked(at));
    is("theirs is kept, and still to decide", [asked, personal(), waitingFor()], [[], [1, 1, 1], [X]]);
  }

  part("Another store of theirs is still open");
  {
    const { at } = await withPersonal();
    const made = await createStore(X, "stillopen", "Still Open", "");
    await walked(at);
    is("set-up: it is", made.ok, true);
    is("their connection and their calendar stay", [asked, personal(), waitingFor()], [[], [1, 1, 1], []]);
  }

  part("Another store here uses the same Google account");
  {
    const { at } = await withPersonal();
    redis.run(["SET", `nl:meet:conn:${OTHER}:google`, meetConnection(OTHER, "google")]);
    redis.run(["SADD", meetUser("google"), OTHER]);
    await walked(at);
    is("the access is kept for it, and theirs is deleted here", [asked, personal()], [[], [0, 0, 0]]);
  }

  part("Another store here on the same Google account disconnects at the same moment");
  {
    const { at } = await withPersonal();
    redis.run(["SET", `nl:meet:conn:${OTHER}:google`, meetConnection(OTHER, "google")]);
    redis.run(["SADD", meetUser("google"), OTHER]);
    let left = false;
    await answering((commands) => {
      if (!left && commands[0][0] === "DEL" && commands[0][1] === hostConn) {
        left = true;
        redis.run(["DEL", `nl:meet:conn:${OTHER}:google`]);
        redis.run(["SREM", meetUser("google"), OTHER]);
      }
      return undefined;
    }, () => walked(at));
    is("each found the other, so the last to go gives the access back", [left, asked, personal()], [true, ["google revoke google-refresh"], [0, 0, 0]]);
  }

  for (const how of ["Google refuses", "Google cannot be reached"]) {
    part(how);
    const { at } = await withPersonal();
    refuse = how === "Google refuses";
    unreachable = !refuse;
    await walked(at);
    refuse = unreachable = false;
    is("it is asked once, and nothing of the person is kept for it", [asked, personal(), waitingFor()], [["google revoke google-refresh"], [0, 0, 0], []]);
  }

  part("A personal connection that is damaged");
  {
    const { at } = await withPersonal();
    redis.run(["SET", hostConn, JSON.stringify({ ...JSON.parse(meetConnection("hosts", "google", 0, HOST)), provider: "neither" })]);
    await walked(at);
    is("the token still inside goes back, and it is deleted", [asked, personal()], [["google revoke google-refresh"], [0, 0, 0]]);
    const unread = await withPersonal();
    redis.run(["SET", hostConn, "{"]);
    await walked(unread.at);
    is("one with nothing left inside is deleted", [asked, personal().slice(0, 2)], [[], [0, 0]]);
  }

  part("What does not read, and a run with too little time: they wait, and nothing is lost");
  {
    const cases: [string, (commands: (string | number)[][]) => unknown[] | undefined, number][] = [
      ["whether they are connected", (c) => (c[0][0] === "MGET" && c[0].includes(hostConn) && c[0].length === 2 ? [{ unexpected: true }] : c[0][0] === "GET" && c[0][1] === hostConn ? [{ unexpected: true }] : undefined), 30_000],
      ["the connection", (c) => (c[0][0] === "GET" && c[0][1] === hostConn ? [{ unexpected: true }] : undefined), 30_000],
      ["who else uses the account", (c) => (c[0][0] === "SMEMBERS" && String(c[0][1]) === meetUser("google") ? [{ unexpected: true }] : undefined), 30_000],
      ["the deletion's answer", (c) => (c[0][0] === "DEL" && c[0][1] === hostConn ? [null, null] : undefined), 30_000],
      ["too little time", () => undefined, GIVE_BACK_ROOM_MS - 1_000],
    ];
    for (const [what, answer, ms] of cases) {
      const { at } = await withPersonal();
      await answering(answer, () => withCutoff(Date.now() + ms, () => walked(at)));
      is(`${what}: kept, and still to decide`, [personal(), waitingFor()], [[1, 1, 1], [X]]);
      asked = [];
      await walked(at + 4 * (WALK_GAP_MS + 1), 1);
      is("a later run ends it", [asked, personal(), waitingFor()], [["google revoke google-refresh"], [0, 0, 0], []]);
    }
  }

  done();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
