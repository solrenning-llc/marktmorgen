/**
 * Each team host's own calendar, both ways: their busy times read in, their
 * team bookings written out.
 *
 * A host picks where their busy times come from, once, for every store they
 * host on (it is theirs, not a store's, like their claims, lib/host-claims.ts):
 *
 *   - "google": their own Google Calendar, connected by them with OAuth
 *     (lib/meet-connect.ts, a connection of their own beside the store's).
 *     Busy times are read with Google's free/busy query from the calendars
 *     they tick, never what the events are; team bookings they host are
 *     written as events with a Google Meet link on the one calendar they
 *     choose, moved when the buyer moves and deleted on a full refund
 *     (lib/meet-links.ts). Only offered once the deployment has the extra
 *     scopes on its Google consent screen (hostSyncOn);
 *   - "ics": the private iCal address of any calendar, read the way the
 *     store's own calendars are (lib/calendar-sync.ts readFeed). The fallback
 *     when Google sync is not switched on, or for Outlook and iCloud;
 *   - "none": nothing is read. Only their Marktmorgen bookings block them.
 *
 * Each reading is kept, and asked again only after SYNC_SECONDS, by one
 * request at a time per host, and only when somebody is looking at a booking
 * page or the host presses Check now. A reading older than STALE_SECONDS, or
 * a calendar that cannot be read at all, blocks that host and only that
 * host: their times are not offered, while the other hosts' still are, and
 * the studio says what went wrong and when the last good reading was.
 *
 *   nl:hostcal:cfg:<host id>    { email, source, read, write, ics (sealed), icsAddedAt }
 *   nl:hostcal:good:<host id>   the last successful reading { at, busy, source }, seven days
 *   nl:hostcal:err:<host id>    the last failure { at, message }, seven days
 *   nl:hostcal:lock:<host id>   one reading at a time, twenty seconds
 *
 * Changing any of it takes a signed-in session of that very person on a
 * store they are on (app/api/store/host-calendar), never a store's owner.
 */
import { createHash } from "node:crypto";
import { CALENDAR_LIST_PAUSED, integrationPauseWord } from "@/lib/integration-pause";
import { reservePaidResourceWindow } from "@/lib/contract-resource-window";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { claimValue, releaseMark } from "@/lib/claim-mark";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import type { Busy } from "@/lib/call-setup";
import { readFeed, providerOf } from "@/lib/calendar-sync";
import { checkUrl, problemWords as fetchProblemWords, SafeFetchError } from "@/lib/safe-fetch";
import { canSeal, seal, unseal } from "@/lib/secret-box";
import { type MeetStore, NotConnected, accessFor, disconnectFor, hostConnectionFrom, hostConnectionKey, hostConnectionView } from "@/lib/meet-connect";
import { type GoogleCalendar, MAX_READ_CALENDARS, ProviderError, googleCalendars, googleFreeBusy, grantedParts, hostSyncOn } from "@/lib/meet-providers";
import { HOST_STALE_MINUTES, HOST_SYNC_MINUTES } from "@/lib/team-scheduling-rules";
import { hostId } from "@/lib/host-claims";
import type { Store } from "@/lib/store";
import { storeLiveFence } from "@/lib/store-live-cache";

/**
 * How long a reading is used before the calendar is asked again: fifteen
 * minutes since 17 October 2026 (five before). Each reading of each host is
 * part of every plan's worst month (tests/plan-cost-registry.ts); a time a
 * host's calendar filled in the meantime is still never booked twice through
 * us, because every hold is claimed on each host's own list (lib/host-claims.ts).
 */
export const SYNC_SECONDS = HOST_SYNC_MINUTES * 60;
/** How old the last good reading may be before the host is blocked: three readings missed. */
export const STALE_SECONDS = HOST_STALE_MINUTES * 60;
/** How far ahead busy times are read: past the longest booking horizon. */
export const HOST_LOOKAHEAD_DAYS = 92;
/** How long the last reading and the last failure are kept, for the studio. */
const KEEP_SECONDS = 7 * 86_400;
/** EVAL and the config GET added to the former reading write; inner writes retain their former count. */
export const HOST_READING_FENCE_COMMANDS = 2;
const KEEP_READING_IF_CURRENT = `-- marktmorgen:host-reading-current:v1
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
if ARGV[4] == "good" then redis.call("DEL", KEYS[3]) end
return 1`;

/** No result of a removed/replaced calendar can restore its private reading or error. */
async function keepReading(host: string, config: string, value: string, kind: "good" | "error"): Promise<boolean> {
  const reply = repliesFor(await redisPipeline([["EVAL", KEEP_READING_IF_CURRENT, 3,
    cfgKey(host), kind === "good" ? goodKey(host) : errKey(host), errKey(host),
    config, value, KEEP_SECONDS, kind,
  ]]), 1);
  if (!reply || (reply[0] !== 0 && reply[0] !== 1)) throw new UnknownReplyError("a host's calendar reading write");
  return reply[0] === 1;
}
export const MAX_ICS_URL = 1000;
/** Writer-format bound: escaped email/calendar ids plus a sealed UTF-8 ICS URL and record overhead. */
export const HOST_READING_CONFIG_BYTES = 2_048 + 6 * (320 + MAX_READ_CALENDARS * 300 + 300) + 4 * MAX_ICS_URL;
/** The exact config is sent again, alongside the short script, keys and command envelope. */
export const HOST_READING_FENCE_BYTES = HOST_READING_CONFIG_BYTES + 2_048;

export type HostSource = "google" | "ics" | "none";

type Config = { email: string; source: HostSource; read: string[]; write: string; ics: string; icsAddedAt: string };
type Good = { at: number; busy: [number, number][]; source: HostSource };

const cfgKey = (host: string) => `nl:hostcal:cfg:${host}`;
const goodKey = (host: string) => `nl:hostcal:good:${host}`;
const errKey = (host: string) => `nl:hostcal:err:${host}`;
const lockKey = (host: string) => `nl:hostcal:lock:${host}`;
/** How long a host's reading holds its lock. */
const HOST_LOCK_SECONDS = 20;
/**
 * What the lock costs beyond the plain SET NX and DEL it was: the compare-and-delete script's EVAL and GET
 * (releaseMark) in place of the DEL. The SET NX is the same one command, under a value of its own.
 */
export const HOST_LOCK_OWNER_COMMANDS = 2;
/** Every key a host's calendar keeps, by the host: for a store that closes, when it was the host's last (lib/closed-store-data.ts). */
export const hostCalendarKeys = (host: string): string[] => [cfgKey(host), goodKey(host), errKey(host), lockKey(host)];
const icsContext = (host: string) => `hostcal|${host}|ics`;

const unreadable = () => new Error("the hosts' calendars could not be read");

/** Only an explicit null proves that a stored value is absent. */
function storedValues(raw: unknown, count: number): (string | null)[] {
  if (!Array.isArray(raw) || raw.length !== count) throw unreadable();
  const values: (string | null)[] = [];
  for (let i = 0; i < count; i += 1) {
    const slot = Object.getOwnPropertyDescriptor(raw, String(i));
    if (!slot || !("value" in slot) || (slot.value !== null && typeof slot.value !== "string")) throw unreadable();
    values.push(slot.value);
  }
  return values;
}

function storedReply(reply: unknown, count: number): (string | null)[] {
  if (!Array.isArray(reply) || reply.length !== 1) throw unreadable();
  const slot = Object.getOwnPropertyDescriptor(reply, "0");
  if (!slot || !("value" in slot)) throw unreadable();
  return storedValues(slot.value, count);
}

function parseConfig(raw: unknown): Config | null {
  if (raw === null) return null;
  if (typeof raw !== "string" || raw.length > HOST_READING_CONFIG_BYTES || new TextEncoder().encode(raw).byteLength > HOST_READING_CONFIG_BYTES) throw unreadable();
  try {
    const v = JSON.parse(raw) as Partial<Config>;
    if (!v || (v.source !== "google" && v.source !== "ics" && v.source !== "none") ||
      typeof v.email !== "string" || !Array.isArray(v.read) || v.read.length > MAX_READ_CALENDARS ||
      !v.read.every((id) => typeof id === "string" && id.length > 0 && id.length <= 300) ||
      typeof v.write !== "string" || v.write.length > 300 || typeof v.ics !== "string" || typeof v.icsAddedAt !== "string") throw unreadable();
    return {
      email: v.email, source: v.source, read: v.read, write: v.write, ics: v.ics, icsAddedAt: v.icsAddedAt,
    };
  } catch {
    throw unreadable();
  }
}

function parseGood(raw: unknown): Good | null {
  if (raw === null) return null;
  if (typeof raw !== "string") throw unreadable();
  try {
    const v = JSON.parse(raw) as Good;
    if (!v || !Number.isSafeInteger(v.at) || v.at < 0 || (v.source !== "google" && v.source !== "ics") ||
      !Array.isArray(v.busy) || !v.busy.every((pair) => Array.isArray(pair) && pair.length === 2 &&
        Number.isSafeInteger(pair[0]) && Number.isSafeInteger(pair[1]) && pair[1] > pair[0])) throw unreadable();
    return v;
  } catch {
    throw unreadable();
  }
}

function parseError(raw: unknown): { at: number; message: string } | null {
  if (raw === null) return null;
  if (typeof raw !== "string") throw unreadable();
  try {
    const v = JSON.parse(raw) as { at?: unknown; message?: unknown };
    if (!v || typeof v.at !== "number" || !Number.isSafeInteger(v.at) || v.at < 0 || typeof v.message !== "string") throw unreadable();
    return { at: v.at, message: v.message };
  } catch {
    throw unreadable();
  }
}

/** The settings as they stood when they were read: the text itself, which the write that follows compares. */
type HeldConfig = { raw: string | null; config: Config | null };

async function readHeld(host: string): Promise<HeldConfig> {
  const [raw] = storedValues(await redisPipeline([["GET", cfgKey(host)]]), 1);
  return { raw, config: parseConfig(raw) };
}

const readConfig = async (host: string): Promise<Config | null> => (await readHeld(host)).config;

/**
 * A host's settings written for a store's request, only while that store is live (Codex L-20261121-0242, -0338 and
 * -0431; #5010 rows 54 to 56 and 179). The settings are the person's across stores, but the request was authorized by
 * one store, and addHostIcs, setHostSource, setHostCalendars, removeHostIcs and disconnectHostGoogle each wait on a
 * calendar, on Google or on their own read before they write: the last store's closing walk may delete hostCalendarKeys(host) meanwhile, and a plain SET then
 * wrote the sealed private iCal address, the busy times, the Google calendar ids and the address back after the walk.
 * One EVAL proves the store's fence (lib/live-fence.ts: its erasing mark absent, and its id key still holding its own
 * ref, or, for a store from before ids, its owner's record still carrying its statsId) and writes in the same step:
 * the settings, then, by ARGV[5], the new reading kept and the last failure forgotten ("ics"), the last reading
 * forgotten ("choices"), both forgotten ("remove"), or neither touched ("source"). 1: written; 0: the store is gone, moved or being erased, and
 * nothing was written; -1: the owner's record does not parse (unknown); -2: the settings are no longer the ones the
 * change was made from (ARGV[8], the SHA-1 of the text read, "" for none), and nothing was written. The whole record is
 * written, so without that a change made from an older reading would put back what another change had just taken away,
 * a removed private calendar address among it. A person who still serves another store may
 * repeat the change from that store; a request from the erased one never writes again, except to take something away
 * ("remove"): that asks nothing of the store, because it writes only over the very text it read, which a closing walk
 * has deleted or has yet to, and so never puts anything back. Refused with the store, the address of a host who also
 * serves another store would stay, and be said to be removed.
 */
const HOST_CONFIG_IF_STORE_LIVE = `-- marktmorgen:host-config-live:v1
if ARGV[5] ~= "remove" then
  if redis.call("HGET", KEYS[2], ARGV[1]) then return 0 end
  if ARGV[2] == "" then
    if redis.call("GET", KEYS[1]) ~= ARGV[3] then return 0 end
  else
    local raw = redis.call("GET", KEYS[1])
    if not raw then return 0 end
    local ok, record = pcall(cjson.decode, raw)
    if not ok or type(record) ~= "table" then return -1 end
    if record["statsId"] ~= ARGV[2] then return 0 end
  end
end
local held = redis.call("GET", KEYS[3])
if (held and redis.sha1hex(held) or "") ~= ARGV[8] then return -2 end
redis.call("SET", KEYS[3], ARGV[4])
if ARGV[5] == "ics" then
  redis.call("SET", KEYS[4], ARGV[6], "EX", ARGV[7])
  redis.call("DEL", KEYS[5])
elseif ARGV[5] == "choices" then
  redis.call("DEL", KEYS[4])
elseif ARGV[5] == "remove" then
  redis.call("DEL", KEYS[4], KEYS[5])
end
return 1`;

type FencedWrite = { kind: "ics"; reading: string } | { kind: "choices" } | { kind: "source" } | { kind: "remove" };

/**
 * Writes `config`, made from `held`, for `host`, fenced on `store` unless it only takes away (HOST_CONFIG_IF_STORE_LIVE): "kept"; "gone"; "changed"
 * when another change landed since `held` was read, with nothing written; or throws when unknown.
 */
async function writeConfigWhileLive(
  store: Pick<Store, "email" | "sid" | "extra" | "statsId">,
  host: string,
  held: HeldConfig,
  config: Config,
  write: FencedWrite,
): Promise<"kept" | "gone" | "changed"> {
  const what = "a host's calendar settings write, fenced on its store";
  const fence = await storeLiveFence(store);
  // A store from before ids with no statsId cannot be told from its owner's next store: nothing is written.
  if (fence.statsId === null) throw new UnknownReplyError(what);
  const reply = repliesFor(await redisPipeline([[
    "EVAL", HOST_CONFIG_IF_STORE_LIVE, 5, fence.live, fence.erasing, cfgKey(host), goodKey(host), errKey(host),
    fence.field, fence.statsId, fence.ref, JSON.stringify(config), write.kind, write.kind === "ics" ? write.reading : "", KEEP_SECONDS,
    held.raw === null ? "" : createHash("sha1").update(held.raw).digest("hex"),
  ]]), 1);
  const answer = reply?.[0];
  if (answer === 1) return "kept";
  if (answer === 0) return "gone";
  if (answer === -2) return "changed";
  throw new UnknownReplyError(what);
}

/** Another change of this host's settings landed first: what was asked was not done, and asking again does it. */
const changedMeanwhile = () => new UnknownReplyError("a host's calendar settings, changed by another request meanwhile");

/** Forgets a host's last reading and last failure, only on a count Redis answered for it. */
async function forgetReadings(host: string): Promise<void> {
  const [gone] = repliesFor(await redisPipeline([["DEL", goodKey(host), errKey(host)]]), 1) ?? [];
  // One DEL of the two keys above answers 0, 1 or 2: a bigger count is not this command's (Codex G, G-20261119-0442).
  const count = countOf(gone);
  if (count === null || count > 2) throw new UnknownReplyError("forgetting a host's calendar readings");
}

function emptyConfig(email: string): Config {
  return { email: email.toLowerCase(), source: "none", read: [], write: "", ics: "", icsAddedAt: "" };
}

/**
 * Where a host's busy times stand: "none" (nothing read), "ok" (a reading
 * young enough), "stale" (the last good reading is too old), "failed" (it
 * could not be read), "scope" (Google was connected without the permission
 * to read free/busy), "off" (Google sync is not switched on here).
 */
export type SyncState = "none" | "ok" | "stale" | "failed" | "scope" | "off";

export type HostSync = {
  source: HostSource;
  state: SyncState;
  /** Whether none of this host's times may be offered right now. */
  blocked: boolean;
  busy: Busy[];
  /** When the last successful reading was made, in milliseconds; 0 for never. */
  lastSuccess: number;
  /** The last problem, in words for the studio; empty when there is none. */
  message: string;
};

export function isBlocking(state: SyncState): boolean {
  return state === "stale" || state === "failed" || state === "scope" || state === "off";
}

function result(source: HostSource, state: SyncState, good: Good | null, message = ""): HostSync {
  const usable = state === "ok" && good;
  return {
    source,
    state,
    blocked: isBlocking(state),
    busy: usable ? good.busy.map(([start, end]) => ({ start, end })) : [],
    lastSuccess: good?.at ?? 0,
    message,
  };
}

/** Test seams: a stand-in for the calendar feed fetch; production passes nothing. */
export type SyncHooks = { feed?: Parameters<typeof readFeed>[3] };

async function readBusyNow(store: MeetStore, host: string, config: Config, tz: string, now: number, hooks: SyncHooks): Promise<[number, number][]> {
  if (config.source === "google") {
    const access = await accessFor(store.statsId ?? "", "google", undefined, host, store);
    return googleFreeBusy(access.token, config.read, now - 86_400_000, now + HOST_LOOKAHEAD_DAYS * 86_400_000);
  }
  const opened = unseal(config.ics, icsContext(host));
  if (!opened.ok) throw new Error("The calendar address we kept cannot be read any more. Add it again.");
  const reading = await readFeed(opened.value, tz, now, hooks.feed ?? {});
  return reading.busy;
}

function syncWords(error: unknown): string {
  if (error instanceof NotConnected) return error.message;
  if (error instanceof ProviderError) {
    if (error.kind === "auth") return "Google Calendar needs connecting again.";
    if (error.kind === "scope") return "Google did not give permission to read your free/busy times. Connect again and allow it.";
    if (error.kind === "limit") return "Google asked us to slow down. Trying again in a few minutes.";
    return `Google Calendar could not be read: ${error.message.slice(0, 160)}`;
  }
  if (error instanceof SafeFetchError) return fetchProblemWords(error);
  return error instanceof Error ? error.message.slice(0, 300) : "Your calendar could not be read.";
}

/** What prefetchHosts read for one host: their settings, last reading, last failure and Google connection, as stored. */
export type HostPrefetch = { cfg: unknown; good: unknown; err: unknown; conn: unknown };

/**
 * Every host's kept state for a team call's page in one command (added 17
 * October 2026), instead of two for each host on every view: each view's
 * commands are part of every plan's worst month (tests/plan-cost-registry.ts).
 * Throws when it cannot be read, like the per-host reads it stands for.
 */
export async function prefetchHosts(store: Pick<Store, "statsId">, emails: string[]): Promise<Map<string, HostPrefetch>> {
  const out = new Map<string, HostPrefetch>();
  if (!store.statsId || !emails.length || !isRedisConfigured()) return out;
  const statsId = store.statsId;
  const keys = emails.flatMap((email) => {
    const host = hostId(email);
    return [cfgKey(host), goodKey(host), errKey(host), hostConnectionKey(statsId, host)];
  });
  const raw = storedReply(await redisPipeline([["MGET", ...keys]]), keys.length);
  emails.forEach((email, i) => out.set(email, { cfg: raw[4 * i], good: raw[4 * i + 1], err: raw[4 * i + 2], conn: raw[4 * i + 3] }));
  return out;
}

/**
 * A host's busy times for booking, reading their calendar again when the
 * last reading is older than SYNC_SECONDS (`refresh`), never throwing: what
 * cannot be known blocks the host.
 */
export async function hostSync(
  store: MeetStore,
  email: string,
  tz: string,
  options: { now?: number; refresh?: boolean; force?: boolean; hooks?: SyncHooks; known?: HostPrefetch } = {},
): Promise<HostSync> {
  const now = options.now ?? Date.now();
  if (!store.statsId || !isRedisConfigured()) return result("none", "none", null);
  const host = hostId(email);
  let config: Config | null;
  let configRead: string | null = null;
  let good: Good | null;
  let failure: { at: number; message: string } | null;
  try {
    // One command, not three: this runs for every host on every view of a team call's page
    // (tests/plan-cost-registry.ts, line team-scheduling).
    const [c, g, e] = options.known
      ? storedValues([options.known.cfg, options.known.good, options.known.err], 3)
      : storedReply(await redisPipeline([["MGET", cfgKey(host), goodKey(host), errKey(host)]]), 3);
    config = parseConfig(c);
    configRead = c;
    good = parseGood(g);
    failure = parseError(e);
    if (good && good.at > now) throw unreadable();
  } catch {
    // Not knowing whether a host has a calendar is not knowing whether they are free.
    return result("none", "failed", null, "Your calendar settings could not be read just now.");
  }
  if (!config || config.source === "none") return result("none", "none", null);
  const source = config.source;
  if (good && good.source !== source) good = null;
  if (source === "google") {
    if (!hostSyncOn()) return result(source, "off", good, "Google Calendar sync is not switched on for hosts yet. Add your calendar's private iCal address instead.");
    let conn: Awaited<ReturnType<typeof hostConnectionView>>;
    try {
      // A prefetch with no connection in it (hostCalendarView's, conn undefined) reads the connection here, as before.
      conn = options.known && options.known.conn !== undefined ? hostConnectionFrom(options.known.conn) : await hostConnectionView(store.statsId, host);
    } catch {
      // A connection that could not be read is not a missing one: the host stays blocked, told the truth.
      return result(source, "failed", good, "Your Google Calendar connection could not be checked just now.");
    }
    if (!conn) return result(source, "failed", good, "Google Calendar is not connected.");
    if (conn.broken) return result(source, "failed", good, `Google Calendar needs connecting again: ${conn.broken}`);
    if (!grantedParts(conn.scope).freebusy) return result(source, "scope", good, "Google was connected without permission to see your free/busy times. Connect again and allow it.");
  } else if (!config.ics) {
    return result(source, "failed", null, "No calendar address is added.");
  }
  const age = good ? now - good.at : Number.POSITIVE_INFINITY;
  const lastWords = failure && (!good || failure.at >= good.at) ? failure.message : "";
  if (!options.force && age < SYNC_SECONDS * 1000) return result(source, "ok", good, lastWords);
  const fallback = () => (age < STALE_SECONDS * 1000 ? result(source, "ok", good, lastWords) : result(source, good ? "stale" : "failed", good, lastWords || "Your calendar has not been read recently enough."));
  if (!options.refresh && !options.force) return fallback();
  // Failed automatic reads share the same host-wide retry interval as good reads.
  // A kept failure must not turn each booking-page view into another provider call.
  if (!options.force && failure && Number.isFinite(failure.at) && failure.at <= now && now - failure.at < SYNC_SECONDS * 1000) return fallback();
  // The lock under a value only this reading writes (claimValue, lib/claim-mark.ts), let go only while it still holds it: a
  // reading that outlived its twenty seconds never deletes the lock a later reading took (Claude 4, 20/11).
  // Only an exact "OK" is the lock; any other reply sends nothing more (tests/host-calendar-read-evidence.test.ts).
  const lock = claimValue();
  let mine: string | null;
  try {
    [mine] = storedValues(await redisPipeline([["SET", lockKey(host), lock, "NX", "EX", HOST_LOCK_SECONDS]]), 1);
  } catch {
    return fallback();
  }
  if (mine !== "OK") return fallback();
  try {
    let busy: [number, number][];
    try {
      busy = await readBusyNow(store, host, config, tz, now, options.hooks ?? {});
    } catch (error) {
      const message = syncWords(error);
      const kept = configRead !== null && await keepReading(host, configRead, JSON.stringify({ at: now, message }), "error").catch(() => false);
      if (!kept) return result(source, "failed", null, "Your calendar settings could not be read just now.");
      if (age < STALE_SECONDS * 1000) return result(source, "ok", good, message);
      return result(source, good ? "stale" : "failed", good, message);
    }
    const reading: Good = { at: now, busy, source };
    // A failed/unconfirmed commit never starts a second write to keep an error about that write.
    const kept = configRead !== null && await keepReading(host, configRead, JSON.stringify(reading), "good").catch(() => false);
    if (!kept) return result(source, "failed", null, "Your calendar settings could not be read just now.");
    return result(source, "ok", reading);
  } finally {
    await releaseMark(lockKey(host), lock);
  }
}

/** An explicit new studio refresh, separate from already owed booking refreshes. */
export async function checkHostCalendar(store: Store, email: string, tz: string): Promise<HostSync | null> {
  if (store.period?.funded === true && !(await reservePaidResourceWindow(store))) return null;
  return hostSync(store, email, tz, { force: true });
}

// ---- The host's own page -----------------------------------------------------

export type HostCalendarView = {
  email: string;
  source: HostSource;
  /** Whether hosts may connect Google Calendar here at all (hostSyncOn). */
  googleOffered: boolean;
  google: { account: string; connectedAt: number; broken: string; events: boolean; freebusy: boolean; calendars: boolean } | null;
  /** True when the host's Google connection could not be read just now: `google` is then null, but not because none exists. */
  googleUnread: boolean;
  /** Their calendars, read live from Google, when connected with the permission to list them. */
  calendars: GoogleCalendar[] | null;
  calendarsError: string;
  read: string[];
  write: string;
  ics: { provider: string; addedAt: string } | null;
  sync: { state: SyncState; lastSuccess: number; message: string; blocked: boolean };
};

/** What a host's calendar page shows. Reads Google's calendar list when it may; never reads busy times. */
export async function hostCalendarView(store: Store, email: string, tz: string): Promise<HostCalendarView> {
  const host = hostId(email);
  const statsId = store.statsId ?? "";
  // The settings, last reading and last failure in one command, read once for the page and handed to hostSync below,
  // which read the settings again (#5010 row 150 (b): the route's whole request, measured against its unit).
  const kept = statsId && isRedisConfigured()
    ? storedReply(await redisPipeline([["MGET", cfgKey(host), goodKey(host), errKey(host)]]), 3)
    : null;
  const config = (kept ? parseConfig(kept[0]) : null) ?? emptyConfig(email);
  let conn: Awaited<ReturnType<typeof hostConnectionView>> = null;
  let googleUnread = false;
  if (statsId) {
    try {
      conn = await hostConnectionView(statsId, host);
    } catch (error) {
      // Not knowing is not "not connected": the page must not send the host to connect again for nothing.
      console.error("reading a host's Google connection failed", error);
      googleUnread = true;
    }
  }
  const parts = conn ? grantedParts(conn.scope) : null;
  let calendars: GoogleCalendar[] | null = null;
  let calendarsError = "";
  if (conn && !conn.broken && parts?.calendars && hostSyncOn()) {
    // 232 [CA1] 4b4a: Google's list is not read while the plan's costs are paused.
    if (integrationPauseWord(store)) {
      calendarsError = CALENDAR_LIST_PAUSED;
    } else if (store.period?.funded === true && !(await reservePaidResourceWindow(store))) {
      calendarsError = "Calendar choices are temporarily unavailable. Try again later.";
    } else {
      try {
        const access = await accessFor(statsId, "google", undefined, host, store);
        calendars = await googleCalendars(access.token);
      } catch (error) {
        calendarsError = syncWords(error);
      }
    }
  }
  let ics: HostCalendarView["ics"] = null;
  if (config.ics) {
    const opened = unseal(config.ics, icsContext(host));
    ics = { provider: opened.ok ? providerOf(opened.value) : "Calendar", addedAt: config.icsAddedAt };
  }
  const sync = await hostSync(store, email, tz, { refresh: false, ...(kept ? { known: { cfg: kept[0], good: kept[1], err: kept[2], conn: undefined } } : {}) });
  return {
    email: config.email || email.toLowerCase(),
    source: config.source,
    googleOffered: hostSyncOn(),
    google: conn
      ? { account: conn.account, connectedAt: conn.connectedAt, broken: conn.broken, events: parts?.events ?? false, freebusy: parts?.freebusy ?? false, calendars: parts?.calendars ?? false }
      : null,
    googleUnread,
    calendars,
    calendarsError,
    read: config.read,
    write: config.write,
    ics,
    sync: { state: sync.state, lastSuccess: sync.lastSuccess, message: sync.message, blocked: sync.blocked },
  };
}

/** The host's Google connection, null when confirmed absent, "unread" when it could not be read just now. */
async function connectionOrUnread(statsId: string, host: string): Promise<Awaited<ReturnType<typeof hostConnectionView>> | "unread"> {
  try {
    return await hostConnectionView(statsId, host);
  } catch {
    return "unread";
  }
}

/**
 * What a busy-time source change can be refused for. "unavailable": nothing
 * was changed because something could not be checked or reserved just now.
 */
export type HostChangeProblem = "google_off" | "google_none" | "ics_none" | "calendars" | "write" | "invalid" | "unavailable";

/** Picks where a host's busy times come from. A new source is read at the next look. */
export async function setHostSource(store: Store, email: string, source: HostSource): Promise<HostChangeProblem | null> {
  if (!store.statsId) return "invalid";
  const host = hostId(email);
  const held = await readHeld(host);
  const config = held.config ?? emptyConfig(email);
  if (source === "google") {
    if (!hostSyncOn()) return "google_off";
    const conn = await connectionOrUnread(store.statsId, host);
    if (conn === "unread") return "unavailable";
    if (!conn) return "google_none";
  }
  if (source === "ics" && !config.ics) return "ics_none";
  if (source !== "none" && store.period?.funded === true && !(await reservePaidResourceWindow(store))) return "unavailable";
  const kept = await writeConfigWhileLive(store, host, held, { ...config, email: email.toLowerCase(), source }, { kind: "source" });
  return kept === "kept" ? null : "unavailable";
}

/**
 * Picks which of the host's Google calendars are read for busy times (none
 * ticked reads the primary one) and which one bookings are written to, each
 * checked against the list Google gives now.
 */
export async function setHostCalendars(store: Store, email: string, read: string[], write: string): Promise<HostChangeProblem | null> {
  if (!store.statsId || !hostSyncOn()) return "google_off";
  const host = hostId(email);
  const conn = await connectionOrUnread(store.statsId, host);
  if (conn === "unread") return "unavailable";
  if (!conn || conn.broken) return "google_none";
  if (store.period?.funded === true && !(await reservePaidResourceWindow(store))) return "unavailable";
  let listed: GoogleCalendar[];
  try {
    const access = await accessFor(store.statsId, "google", undefined, host, store);
    listed = await googleCalendars(access.token);
  } catch (error) {
    // Only a connection that no longer works is fixed by connecting again; anything else is a passing failure.
    return error instanceof NotConnected || (error instanceof ProviderError && (error.kind === "auth" || error.kind === "scope")) ? "google_none" : "unavailable";
  }
  const ids = new Set(listed.map((c) => c.id));
  const chosen = [...new Set(read)].slice(0, MAX_READ_CALENDARS + 1);
  if (chosen.length > MAX_READ_CALENDARS || chosen.some((id) => !ids.has(id))) return "calendars";
  if (write && !listed.some((c) => c.id === write && c.writable)) return "write";
  const held = await readHeld(host);
  const config = held.config ?? emptyConfig(email);
  // Kept, and the last reading forgotten so the next look reads the new choice, only while the store is live.
  const kept = await writeConfigWhileLive(store, host, held, { ...config, email: email.toLowerCase(), read: chosen, write }, { kind: "choices" });
  return kept === "kept" ? null : "unavailable";
}

export type AddIcsResult = { ok: true } | { ok: false; message: string };

/** Adds a host's private iCal address, after reading it once, sealed at rest, and makes it their source. */
export async function addHostIcs(store: Store, email: string, raw: string, tz: string, hooks: SyncHooks = {}, now = Date.now()): Promise<AddIcsResult> {
  if (!store.statsId) return { ok: false, message: "Open the studio once more and try again." };
  if (!canSeal()) return { ok: false, message: "Calendar addresses cannot be stored safely on this deployment yet, so nothing was added." };
  const text = raw.trim();
  if (text.length > MAX_ICS_URL) return { ok: false, message: "That address is longer than any calendar address we know of." };
  let url: string;
  try {
    url = checkUrl(text).toString();
  } catch (error) {
    return { ok: false, message: fetchProblemWords(error) };
  }
  if (store.period?.funded === true && !(await reservePaidResourceWindow(store))) return { ok: false, message: "Calendar changes are temporarily unavailable. Try again later." };
  let busy: [number, number][];
  try {
    busy = (await readFeed(url, tz, now, hooks.feed ?? {})).busy;
  } catch (error) {
    return { ok: false, message: syncWords(error) };
  }
  const host = hostId(email);
  const held = await readHeld(host);
  const config = held.config ?? emptyConfig(email);
  const reading: Good = { at: now, busy, source: "ics" };
  // The sealed address, the busy times read and the forgotten failure, in one step, only while the store is live.
  const kept = await writeConfigWhileLive(store, host, held, {
    ...config,
    email: email.toLowerCase(),
    source: "ics",
    ics: seal(url, icsContext(host)),
    icsAddedAt: new Date(now).toISOString(),
  }, { kind: "ics", reading: JSON.stringify(reading) });
  if (kept === "gone") return { ok: false, message: "This store changed while the calendar was being read, so nothing was added." };
  if (kept === "changed") return { ok: false, message: "Your calendar settings were changed somewhere else at the same moment, so nothing was added. Add it again." };
  return { ok: true };
}

/**
 * Writes what `less` leaves of a host's settings, and forgets what was read from their calendars. Another change that
 * landed after the reading is read, and `less` taken from it, once more; a second one is said as not done. True when
 * there were settings: none kept, or none left after a closing walk, is nothing to take away from.
 */
async function takeAway(store: Pick<Store, "email" | "sid" | "extra" | "statsId">, host: string, less: (config: Config) => Config): Promise<boolean> {
  for (let tries = 2; tries > 0; tries -= 1) {
    const held = await readHeld(host);
    if (!held.config) return false;
    if ((await writeConfigWhileLive(store, host, held, less(held.config), { kind: "remove" })) === "kept") return true;
  }
  throw changedMeanwhile();
}

/** Forgets a host's iCal address and what was read from it, in one step, whatever became of the store it is asked from. */
export async function removeHostIcs(store: Pick<Store, "email" | "sid" | "extra" | "statsId">, email: string): Promise<void> {
  if (!store.statsId) return;
  await takeAway(store, hostId(email), (config) => ({ ...config, ics: "", icsAddedAt: "", source: config.source === "ics" ? "none" : config.source }));
}

/**
 * Disconnects a host's own Google Calendar: access given back to Google, everything kept here forgotten.
 * True only when Google confirmed the give-back in this request. False when it did not, and when the
 * connection was already gone: a try that stopped below after forgetting it (its error answered as
 * "try again") leaves the retry nothing to ask Google, so the page says how to remove the access there
 * rather than that it was given back (G review 5815599962). The cleanup below still throws, so that
 * retry also finishes it.
 */
export async function disconnectHostGoogle(store: Pick<Store, "email" | "sid" | "extra" | "statsId">, email: string): Promise<boolean> {
  if (!store.statsId) return true;
  const host = hostId(email);
  const { providerAccessRemoved } = await disconnectFor(store.statsId, "google", host);
  // The settings and what was read, in one step (takeAway). With no settings kept there is only what was read to forget.
  if (!(await takeAway(store, host, (config) => ({ ...config, read: [], write: "", source: config.source === "google" ? "none" : config.source })))) await forgetReadings(host);
  return providerAccessRemoved;
}

/** Where a host's team bookings are written, when they connected Google Calendar for it: the calendar id ("" is primary). */
export async function hostWriteTarget(store: Pick<Store, "statsId">, email: string): Promise<{ host: string; calendar: string } | null> {
  if (!store.statsId || !hostSyncOn()) return null;
  const host = hostId(email);
  const [config, conn] = await Promise.all([readConfig(host), hostConnectionView(store.statsId, host)]);
  if (!config || config.source !== "google" || !conn || conn.broken || !grantedParts(conn.scope).events) return null;
  return { host, calendar: config.write };
}
