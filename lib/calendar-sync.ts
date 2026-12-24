/**
 * The creator's own calendars, both ways, without connecting any account.
 *
 * In: a creator pastes up to MAX_FEEDS private calendar addresses — Google
 * Calendar's "secret address in iCal format", an Outlook calendar published
 * as ICS, an iCloud public calendar — and the times they are busy there are
 * not offered as call times (lib/calls.ts). No OAuth and no password: the
 * address is the key, it opens a read-only copy of the calendar, and the
 * creator can stop it at any time by removing it here or resetting it in
 * their calendar app.
 *
 * Those addresses are secrets. They are kept in Redis, never sent back to
 * the browser once saved — the studio shows which service and when it was
 * added, never the address — and every fetch of one goes through
 * lib/safe-fetch.ts, so an address pointing inside our network is refused.
 * What is read is kept for ten minutes (CACHE_SECONDS), so a busy booking
 * page asks the calendar at most once in that time; only the busy times are
 * kept, never a title, a guest or a place. A calendar that fails to answer
 * keeps its last good reading for up to six hours (STALE_SECONDS); a file
 * that cannot be read (CalendarTooComplex), or a calendar with no good
 * reading left, closes its whole window, since its busy times are not known,
 * and the studio says what went wrong. A failure is kept CACHE_SECONDS, as a
 * reading is, and a refused file that has not changed is not parsed again.
 * Bookings never wait on it for more than FEED_TIMEOUT_MS.
 *
 * Out: every store gets a private address of its own,
 * /api/store/calendar/<token>.ics, that lists its upcoming booked calls and
 * dated sessions with the buyers' names, for the creator to subscribe to from
 * Google, Outlook or Apple. The token can be replaced, which turns the old
 * address off at once.
 *
 *   nl:cal:cfg:<statsId>       { handle, feeds, token, tokenAt }
 *   nl:cal:tok:<hash>          statsId, for the subscription address
 *   nl:cal:busy:<feed>         the last reading, ten minutes
 *   nl:cal:good:<feed>         the last good reading, six hours
 *   nl:cal:err:<feed>          the last failure, for the studio { at, message,
 *                              refused?, print?, printAt? }, six hours
 *   nl:cal:out:<statsId>       the last good copy of the subscription file,
 *                              { at, ics }, CALENDAR_COPY_SECONDS (40 days)
 *   nl:cal:pace:<statsId>:<h>  the feed's answers in hour h, an hour
 *   nl:cal:builds:<statsId>:<d> the file's makings on UTC day d, two days
 *   nl:cal:chg:<handle>        when the bookings last changed, ms (written by
 *                              lib/call-records.ts, bookingsChangedKey)
 */
import { placeIcsLines, placeLine } from "@/lib/call-place";
import { reservePaidResourceWindow } from "@/lib/contract-resource-window";
import { createHash, randomBytes } from "node:crypto";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { claimMark, claimValue } from "@/lib/claim-mark";
import { STORE_LIVE_LUA } from "@/lib/live-fence";
import { storeLiveFence } from "@/lib/store-live-cache";
import { UnknownReplyError, countOf, listSlots, repliesFor } from "@/lib/redis-reply";
import { suppressedAmong, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { type Busy, isTimeZone, roomFor, seatsAt } from "@/lib/call-setup";
import { SafeFetchError, checkUrl, problemWords, safeFetch } from "@/lib/safe-fetch";
import { CalendarTooComplex, type Interval, looksLikeCalendar, parseIcs } from "@/lib/ics-parse";
import { type Listing, type Store, handleLeadsToStore, storeHandleKey } from "@/lib/store";
import { idsOfKind, readListing, recordListings } from "@/lib/catalog";
import { type RoomAsk, VIDEO_ROOM_NOTE, isVideoRoom, roomsFor } from "@/lib/call-rooms";
import { SITE_URL } from "@/lib/site-url";
import { CACHE_SECONDS, LOOKAHEAD_DAYS, MAX_FEEDS, STALE_SECONDS } from "@/lib/calendar-limits";
import { CALENDAR_CREDITS_PER_DAY, CALENDAR_POLLS_PER_HOUR, CALENDAR_REFUSED_PER_HOUR, CALENDAR_RETRIES_PER_DAY } from "@/lib/calendar-limits";
import { fold, icsText, icsTime } from "@/lib/ics-write";
import { bookingCreditsKey, bookingsChangedKey } from "@/lib/call-records";
import { keepMeetStore } from "@/lib/meet-links";

/** Calendars one store may read, and how far ahead (lib/calendar-limits.ts, which the studio and the feature page read too). */
export { CACHE_SECONDS, LOOKAHEAD_DAYS, MAX_FEEDS, STALE_SECONDS };
/** The largest calendar file read. A busy calendar of ten years is well under it. */
export const FEED_MAX_BYTES = 2_000_000;
/** How long a calendar may take to answer, redirects included. */
export const FEED_TIMEOUT_MS = 8_000;
/**
 * Events the subscription file holds at the most (4 November 2026, C4-4): so
 * the file kept, read on every answer and sent on, has a size its feed's
 * ceiling can be priced at (lib/read-ceilings.ts). Those still to come are
 * kept first (keptSlots): past it, the oldest sessions already over (up to a
 * week back) are left out of the file, then the furthest ahead.
 */
export const CALENDAR_MAX_EVENTS = 1_000;
/** How long the last good copy of the subscription file is kept for the calendar app (bookedCalendarFeed). */
export const CALENDAR_COPY_SECONDS = 40 * 86_400;
/**
 * The copy is made again when a booking changed (lib/call-records.ts,
 * bookingsChangedKey: a booking made or moved, a time let go, or a call
 * refunded in full, a cancellation included, lib/call-meetings.ts, which
 * reads the refunds of every store whose feed is read, meeting rooms or not),
 * or once it is this old. What marks nothing yet (a live session the creator
 * adds: its path is another agent's file) shows at the next making: within
 * this, or up to a day when the UTC day's makings (CALENDAR_BUILDS_PER_DAY)
 * are spent. A
 * booking whose dispute was lost stays in the file: it reads the payment
 * (lib/calls.ts, callFromRow), which a lost dispute does not show refunded.
 */
export const CALENDAR_REFRESH_SECONDS = 12 * 3_600;
/** How long after a making the store's refunds are read for its feed (lib/call-meetings.ts, readRefunds). */
export const FEED_REFUNDS_SECONDS = 2 * 86_400;
/** Times a store's file may be made again in a UTC day, every reason together. */
export const CALENDAR_BUILDS_PER_DAY = 2;
/** More makings a UTC day, one for each booking made, moved or let go (lib/calendar-limits.ts, CALENDAR_CREDITS_PER_DAY). */
export { CALENDAR_CREDITS_PER_DAY, CALENDAR_RETRIES_PER_DAY };
/** Answers and refusals an hour (lib/calendar-limits.ts, where the studio's editor reads them too). */
export { CALENDAR_POLLS_PER_HOUR, CALENDAR_REFUSED_PER_HOUR };
/**
 * The largest copy kept and sent, in bytes: CALENDAR_MAX_EVENTS events at
 * 2 KB and the bookings of five Stripe pages (lib/calls.ts, MAX_PAGES) at
 * 512 bytes each. A review ceiling of the file's lines; larger is refused.
 */
export const CALENDAR_FILE_MAX_BYTES = CALENDAR_MAX_EVENTS * 2_048 + 5 * 100 * 512;
/** The longest address accepted. Google's secret addresses are about 150 characters. */
export const MAX_FEED_URL = 1000;
/** Stored writer format: URL percent encoding can take nine ASCII bytes per input code unit, plus fields/ids. */
export const FEED_READING_CONFIG_BYTES = 2_048 + MAX_FEEDS * (9 * MAX_FEED_URL + 256);

const TOKEN_PATTERN = /^[0-9a-f]{48}$/;
const FEED_ID_PATTERN = /^[0-9a-f]{16}$/;

type Feed = { id: string; url: string; addedAt: string };
/** `callsId`: the store's id for its calls (lib/store.ts), which its bookings' changed mark is kept by; written with the handle. */
type Config = { handle: string; feeds: Feed[]; token: string | null; tokenAt: string; callsId?: string | null; stoppedAt?: string };
export type Reading = { at: number; busy: [number, number][]; events: number; unsupported: number; truncated: boolean; unreadable?: number };

const cfgKey = (statsId: string) => `nl:cal:cfg:${statsId}`;
const tokenKey = (token: string) => `nl:cal:tok:${createHash("sha256").update(`nimbus-cal:${token}`).digest("hex").slice(0, 40)}`;
const busyKey = (feed: string) => `nl:cal:busy:${feed}`;
const goodKey = (feed: string) => `nl:cal:good:${feed}`;
const errKey = (feed: string) => `nl:cal:err:${feed}`;
const lockKey = (feed: string) => `nl:cal:lock:${feed}`;
/** One EVAL and one config GET for the whole refresh, beyond its writes and inner lock releases. */
export const FEED_READING_FENCE_COMMANDS = 2;
type FeedCommit = { id: string; lock: string; kind: "none" | "good" | "error"; text: string; fallback: string };
const KEEP_FEED_READINGS = `-- marktmorgen:calendar-readings-current:v1
if #KEYS < 5 or (#KEYS - 1) % 4 ~= 0 then return -1 end
local same = redis.call("GET", KEYS[1]) == ARGV[1]
local kept = same
for i = 0, (#KEYS - 1) / 4 - 1 do
  local k = 2 + 4 * i
  local a = 4 + 4 * i
  local mine = redis.call("GET", KEYS[k]) == ARGV[a]
  if not mine then kept = false end
  if same and mine and ARGV[a + 1] == "good" then
    redis.call("SET", KEYS[k + 1], ARGV[a + 2], "EX", ARGV[2])
    redis.call("SET", KEYS[k + 2], ARGV[a + 2], "EX", ARGV[3])
    redis.call("DEL", KEYS[k + 3])
  elseif same and mine and ARGV[a + 1] == "error" then
    redis.call("SET", KEYS[k + 3], ARGV[a + 2], "EX", ARGV[3])
    redis.call("SET", KEYS[k + 1], ARGV[a + 3], "EX", ARGV[2])
  end
  if mine then redis.call("DEL", KEYS[k]) end
end
return kept and 1 or 0`;

/**
 * A new feed's first reading (addFeed), written only while the store's settings still list that feed (Claude 5 on
 * #4983): a removeFeed or the store's erasure between the settings saved and this write leaves nothing behind. The
 * feed's id is 16 hex characters, and in the stored JSON a value's quotes are escaped, so `"id":"<id>"` appears
 * only as the feed's own id. Billed EVAL + GET + two SETs: NEW_FEED_READING_FENCE_COMMANDS more than the two SETs.
 */
const KEEP_NEW_FEED_READING = `-- marktmorgen:calendar-new-feed-reading:v1
local cfg = redis.call("GET", KEYS[1])
if not cfg or not string.find(cfg, ARGV[1], 1, true) then return 0 end
redis.call("SET", KEYS[2], ARGV[2], "EX", ARGV[3])
redis.call("SET", KEYS[3], ARGV[2], "EX", ARGV[4])
return 1`;
export const NEW_FEED_READING_FENCE_COMMANDS = 2;

/** Commit all refreshed feeds over the same config and release only their own marks, in one operation. */
async function keepFeedReadings(statsId: string, config: string, entries: FeedCommit[]): Promise<boolean> {
  const keys = [cfgKey(statsId), ...entries.flatMap(e => [lockKey(e.id), busyKey(e.id), goodKey(e.id), errKey(e.id)])];
  const reply = repliesFor(await redisPipeline([["EVAL", KEEP_FEED_READINGS, keys.length, ...keys,
    config, CACHE_SECONDS, STALE_SECONDS, ...entries.flatMap(e => [e.lock, e.kind, e.text, e.fallback]),
  ]]), 1);
  if (!reply || (reply[0] !== 0 && reply[0] !== 1)) throw new UnknownReplyError("a store's calendar readings write");
  return reply[0] === 1;
}
/** What a store's calendar keeps beside its settings, from them: for a closed store (lib/closed-store-data.ts). */
export function calendarKeys(raw: unknown): string[] {
  const value = (raw && typeof raw === "object" ? raw : {}) as { token?: unknown; feeds?: unknown };
  const feeds = Array.isArray(value.feeds) ? value.feeds.map((f) => (f && typeof f === "object" ? String((f as { id?: unknown }).id ?? "") : "")).filter((id) => /^[0-9a-f]{8,40}$/.test(id)) : [];
  return [...(typeof value.token === "string" && value.token ? [tokenKey(value.token)] : []), ...feeds.flatMap((id) => [busyKey(id), goodKey(id), errKey(id), lockKey(id)])];
}
const outKey = (statsId: string) => `nl:cal:out:${statsId}`;
/**
 * The feed's answers of the last hour (a sorted set of their times: a sliding
 * hour), the file's makings in one UTC day, and the makings used from its
 * bookings' credits that day, each the store's.
 */
const paceKey = (statsId: string) => `nl:cal:pace:${statsId}`;
const buildsKey = (statsId: string, day: string) => `nl:cal:builds:${statsId}:${day}`;
const creditsUsedKey = (statsId: string, day: string) => `nl:cal:builds:${statsId}:${day}:c`;
const retriesKey = (statsId: string, day: string) => `nl:cal:builds:${statsId}:${day}:r`;
/** Every try of a making a UTC day, made or failed: never more than the priced figure (inbox C4-53). */
export const calendarAttemptsKey = (statsId: string, day: string) => `nl:cal:builds:${statsId}:${day}:a`;

function parseConfig(raw: unknown): Config | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Config>;
    const feeds = Array.isArray(value.feeds)
      ? value.feeds.filter(
          (f): f is Feed => Boolean(f) && typeof f.id === "string" && FEED_ID_PATTERN.test(f.id) && typeof f.url === "string" && Boolean(f.url),
        )
      : [];
    return {
      handle: typeof value.handle === "string" ? value.handle : "",
      feeds: feeds.slice(0, MAX_FEEDS),
      token: typeof value.token === "string" && TOKEN_PATTERN.test(value.token) ? value.token : null,
      tokenAt: typeof value.tokenAt === "string" ? value.tokenAt : "",
      callsId: typeof value.callsId === "string" && /^[0-9a-f]{8,40}$/.test(value.callsId) ? value.callsId : null,
      ...(typeof value.stoppedAt === "string" && value.stoppedAt ? { stoppedAt: value.stoppedAt } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * The window a reading covers, as one busy stretch: what a calendar answers
 * while its busy times are not known, so no time it may hold is offered.
 */
function unknownWindow(now: number): [number, number][] {
  return [[now - 86_400_000, now + LOOKAHEAD_DAYS * 86_400_000]];
}

/** What a failure kept for the studio says; `print` and `printAt` name a refused file and when it was parsed. */
type Failure = { at: number; message: string; refused?: boolean; print?: string; printAt?: number };

/** A kept failure: null when there is none, "unknown" for any other shape than the one calendarBusy writes (rule 24). */
function failureOf(raw: unknown): Failure | null | "unknown" {
  if (raw === null) return null;
  if (typeof raw !== "string") return "unknown";
  try {
    const value = JSON.parse(raw) as Partial<Failure> | null;
    if (!value || typeof value !== "object" || typeof value.at !== "number" || typeof value.message !== "string") return "unknown";
    return {
      at: value.at,
      message: value.message,
      ...(value.refused === true ? { refused: true } : {}),
      ...(typeof value.print === "string" && typeof value.printAt === "number" ? { print: value.print, printAt: value.printAt } : {}),
    };
  } catch {
    return "unknown";
  }
}

/**
 * A calendar file's size and hash, with the zone it is read in: a refused file that has not changed is not parsed
 * again. A DTSTAMP line's value is left out: it names only when the file was made (calendar services stamp every
 * export with the time), lib/ics-parse.ts never reads it, and the line itself still counts.
 */
function feedPrint(text: string, fallbackTz: string): string {
  const kept = text.replace(/^DTSTAMP[;:][^\r\n]*/gim, "DTSTAMP:");
  return `${kept.length}:${createHash("sha256").update(fallbackTz).update("\0").update(kept).digest("hex").slice(0, 32)}`;
}

/** A calendar file refused as too complex, with its print; `parsed` is false when the same file's refusal was reused. */
export class FeedTooComplex extends CalendarTooComplex {
  readonly print: string;
  readonly parsed: boolean;
  constructor(print: string, parsed: boolean) {
    super();
    this.print = print;
    this.parsed = parsed;
  }
}

function parseReading(raw: unknown): Reading | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value = JSON.parse(raw) as Reading;
    if (!Array.isArray(value.busy) || typeof value.at !== "number") return null;
    return value;
  } catch {
    return null;
  }
}

/**
 * The store's calendar settings, or null only when Redis confirms there are none. Any other answer, or text that
 * is not the object changeConfig stores (with its list of calendars), throws (rule 24): read as none, the rewrite
 * that follows (ensureFeedToken, newFeedToken, addFeed) erased the creator's calendars.
 */
async function readConfig(store: Store, observed?: (raw: string) => void): Promise<Config | null> {
  if (!store.statsId || !isRedisConfigured()) return null;
  const reply = repliesFor(await redisPipeline([["GET", cfgKey(store.statsId)]]), 1);
  if (reply && reply[0] === null) return null;
  const raw = reply?.[0];
  let value: unknown;
  try {
    value = typeof raw === "string" ? JSON.parse(raw) : undefined;
  } catch {
    value = undefined;
  }
  const config = value && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as { feeds?: unknown }).feeds) ? parseConfig(raw) : null;
  if (!config) throw new UnknownReplyError("a store's calendar settings");
  if (typeof raw === "string") observed?.(raw);
  return config;
}

/** The zone for all-day and floating times, when a calendar names none. */
async function homeZone(store: Store): Promise<string> {
  const first = idsOfKind(store, "call")[0];
  const tz = first ? (await readListing(store, first))?.call?.tz : undefined;
  return tz && isTimeZone(tz) ? tz : "UTC";
}

/** Which service an address belongs to, in the words the creator knows it by. */
export function providerOf(url: string): string {
  let host = "";
  try {
    host = new URL(url.replace(/^webcals?:\/\//i, "https://")).hostname.toLowerCase();
  } catch {
    return "Calendar";
  }
  // The domain itself or a name under it: "evilicloud.com" is not iCloud.
  const on = (domain: string) => host === domain || host.endsWith(`.${domain}`);
  if (host === "calendar.google.com" || host.endsWith(".google.com")) return "Google Calendar";
  if (on("outlook.office365.com") || on("outlook.live.com") || on("outlook.office.com")) return "Outlook";
  if (on("icloud.com")) return "iCloud";
  if (on("fastmail.com")) return "Fastmail";
  if (on("calendly.com")) return "Calendly";
  return host.replace(/^www\./, "");
}

// ---- Reading a calendar -----------------------------------------------------

/**
 * Fetches and reads one calendar. Throws a SafeFetchError, or an Error with a
 * sentence for the creator, when it cannot be read; a file too complex to read
 * throws FeedTooComplex with its print. `refused`: the print of a file already
 * refused, which is then refused again without being parsed.
 */
export async function readFeed(url: string, fallbackTz: string, now: number, fetchOptions: FetchHooks = {}, refused: string | null = null): Promise<Reading> {
  const answer = await safeFetch(url, {
    maxBytes: FEED_MAX_BYTES,
    timeoutMs: FEED_TIMEOUT_MS,
    headers: { Accept: "text/calendar, text/plain;q=0.8, */*;q=0.1", "User-Agent": "Marktmorgen-Calendar/1.0 (+https://marktmorgen.com)" },
    ...fetchOptions,
  });
  if (answer.status === 401 || answer.status === 403 || answer.status === 404 || answer.status === 410) {
    throw new Error(`The calendar answered ${answer.status}: the address has been reset or is no longer public. Copy it again from your calendar's settings.`);
  }
  if (answer.status < 200 || answer.status >= 300) throw new Error(`The calendar answered ${answer.status}. It is tried again in a few minutes.`);
  const text = answer.body.toString("utf8");
  if (!looksLikeCalendar(text)) {
    throw new Error("That address answers with a web page, not a calendar file. Use the calendar's private iCal (.ics) address (Google calls it the secret address in iCal format).");
  }
  const print = feedPrint(text, fallbackTz);
  if (refused !== null && print === refused) throw new FeedTooComplex(print, false);
  let parsed: ReturnType<typeof parseIcs>;
  try {
    parsed = parseIcs(text, { from: now - 86_400_000, to: now + LOOKAHEAD_DAYS * 86_400_000, fallbackTz });
  } catch (error) {
    if (error instanceof CalendarTooComplex) throw new FeedTooComplex(print, true);
    throw error;
  }
  return {
    at: now,
    busy: parsed.busy.map((b) => [b.start, b.end]),
    events: parsed.events,
    unsupported: parsed.unsupported,
    truncated: parsed.truncated,
    ...(parsed.unreadable ? { unreadable: parsed.unreadable } : {}),
  };
}

/** Test seams for the fetch; production passes nothing. */
export type FetchHooks = Pick<Parameters<typeof safeFetch>[1], "resolve" | "agent">;

/**
 * The busy times from every calendar the creator added, never throwing: a
 * read that fails on the way (the settings, the zone of all-day times, the
 * kept readings, a lock) closes every window rather than reading as none. A
 * reading under CACHE_SECONDS old is used as it is; an older one is refreshed,
 * by one request at a time per calendar. A calendar whose busy times are not
 * known closes its whole window (unknownWindow): a file refused as too
 * complex, a calendar with no good reading left, or a reply read in no known
 * shape (rule 24); a calendar that stopped answering keeps its last good
 * reading for STALE_SECONDS.
 */
export async function calendarBusy(
  store: Store,
  now = Date.now(),
  hooks: FetchHooks = {},
): Promise<{ busy: Busy[]; failing: number }> {
  const asBusy = (lists: [number, number][][]): Busy[] => lists.flat().map(([start, end]) => ({ start, end }));
  let config: Config | null;
  let observed: string | null = null;
  try {
    config = await readConfig(store, (raw) => { observed = raw; });
  } catch {
    // Settings read in no known shape: whether calendars hold this store's times is not known.
    return { busy: asBusy([unknownWindow(now)]), failing: 1 };
  }
  if (!config || !config.feeds.length) return { busy: [], failing: 0 };
  const feeds = config.feeds;
  // Every calendar's window closed: what answers when a read on the way fails (rule 24), never "nothing busy".
  const allUnknown = () => ({ busy: asBusy(feeds.map(() => unknownWindow(now))), failing: feeds.length });
  // The zone of all-day and floating times, from the call listing: a failed read leaves those times unknown.
  const fallbackTz = await homeZone(store).catch(() => null);
  if (fallbackTz === null) return allUnknown();
  // One MGET (one command) for every calendar's reading, good reading and failure, read exactly (rule 24).
  const keys = feeds.flatMap((f) => [busyKey(f.id), goodKey(f.id), errKey(f.id)]);
  const reply = await redisPipeline([["MGET", ...keys]]).catch(() => null);
  const outer = repliesFor(reply, 1);
  const cached = outer ? listSlots(outer[0]) : null;
  if (!cached || cached.length !== keys.length) return allUnknown();
  let failing = 0;
  const commits: FeedCommit[] = [];
  // Wait for every admitted read, including failures, before the one atomic commit and release.
  const settled = await Promise.allSettled(
    feeds.map(async (feed, i): Promise<[number, number][]> => {
      const [busyRaw, goodRaw, errRaw] = [cached[i * 3], cached[i * 3 + 1], cached[i * 3 + 2]];
      const fresh = parseReading(busyRaw);
      if (fresh) return fresh.busy;
      const good = goodRaw === null ? null : parseReading(goodRaw);
      const failure = failureOf(errRaw);
      // A reading or a good reading in no known shape: this calendar's busy times are not known, and nothing is spent.
      if (busyRaw !== null || (goodRaw !== null && !good)) {
        failing += 1;
        return unknownWindow(now);
      }
      const closed = failure === "unknown" || failure?.refused === true || !good;
      // Somebody else is reading it right now: the last good reading will do, unless what was last read is not known.
      // Preserve confirmed read-back of an uncertain SET receipt; at most SET + GET for a claim.
      const lock = claimValue();
      if ((await claimMark(lockKey(feed.id), 20, lock)) !== "ours") return closed || !good ? unknownWindow(now) : good.busy;
      const commit: FeedCommit = { id: feed.id, lock, kind: "none", text: "", fallback: "" };
      commits.push(commit);
      // The print of a file refused within STALE_SECONDS: the same file is refused again without being parsed. A
      // failure read in no known shape gives none, and the file is parsed (inside the priced reading).
      const known = failure && failure !== "unknown" && failure.refused && failure.print && typeof failure.printAt === "number" && failure.printAt <= now && now - failure.printAt < STALE_SECONDS * 1000
        ? { print: failure.print, printAt: failure.printAt }
        : null;
      try {
        const reading = await readFeed(feed.url, fallbackTz, now, hooks, known?.print ?? null);
        commit.kind = "good";
        commit.text = JSON.stringify(reading);
        return reading.busy;
      } catch (error) {
        failing += 1;
        const refused = error instanceof CalendarTooComplex;
        const message = error instanceof SafeFetchError ? problemWords(error) : error instanceof Error ? error.message : "The calendar could not be read.";
        const print = error instanceof FeedTooComplex ? { print: error.print, printAt: error.parsed ? now : known?.printAt ?? now } : {};
        const busy = refused || !good ? unknownWindow(now) : good.busy;
        commit.kind = "error";
        commit.text = JSON.stringify({ at: now, message: message.slice(0, 300), ...(refused ? { refused: true } : {}), ...print });
        commit.fallback = JSON.stringify({ at: now, busy, events: 0, unsupported: 0, truncated: false });
        return busy;
      }
    }),
  );
  const lists = settled.map(read => {
    if (read.status === "fulfilled") return read.value;
    failing += 1;
    return unknownWindow(now);
  });
  if (commits.length) {
    // Unknown commit leaves marks to their original twenty-second expiry, with no second write attempt.
    const kept = observed !== null && await keepFeedReadings(store.statsId!, observed, commits).catch(() => false);
    if (!kept) return allUnknown();
  }
  return { busy: asBusy(lists), failing };
}

// ---- The studio --------------------------------------------------------------

export type FeedView = {
  id: string;
  provider: string;
  addedAt: string;
  /** "ok" with its reading, "error" with the sentence, or "waiting" before the first reading. */
  state: "ok" | "error" | "waiting";
  checkedAt: number;
  message: string;
  busyTimes: number;
  unsupported: number;
  /** Repeating events whose rule is too large to read: each blocks from its first time to the end of the window. */
  unreadable: number;
  /** "error" with no time of the window offered: the file cannot be read, or no good reading is left. */
  closed: boolean;
};

export type CalendarView = {
  feeds: FeedView[];
  /** The private subscription address, or null before one is made. */
  subscribeUrl: string | null;
  /** When the address before this one was stopped for being asked too often (CALENDAR_REFUSED_PER_HOUR), or null. */
  stoppedAt: string | null;
};

/** What the studio shows: the calendars, without their addresses, and how each last went. */
export async function calendarView(store: Store): Promise<CalendarView> {
  const config = await readConfig(store);
  if (!config) return { feeds: [], subscribeUrl: null, stoppedAt: null };
  const replies = config.feeds.length
    ? await redisPipeline(config.feeds.flatMap((f) => [["GET", goodKey(f.id)], ["GET", errKey(f.id)]]))
    : [];
  const feeds = config.feeds.map((feed, i): FeedView => {
    const good = parseReading(replies[i * 2]);
    let failure: { at: number; message: string; refused?: unknown } | null = null;
    try {
      failure = typeof replies[i * 2 + 1] === "string" ? (JSON.parse(replies[i * 2 + 1] as string) as { at: number; message: string; refused?: unknown }) : null;
    } catch {
      failure = null;
    }
    const failedLast = failure && (!good || failure.at >= good.at);
    // As calendarBusy answers: a file that cannot be read, or no good reading left, closes the window.
    const closed = Boolean(failedLast && failure && (failure.refused === true || !good));
    return {
      id: feed.id,
      provider: providerOf(feed.url),
      addedAt: feed.addedAt,
      state: failedLast ? "error" : good ? "ok" : "waiting",
      checkedAt: failedLast && failure ? failure.at : good?.at ?? 0,
      message: failedLast && failure ? failure.message : "",
      busyTimes: good?.busy.length ?? 0,
      unsupported: good?.unsupported ?? 0,
      unreadable: typeof good?.unreadable === "number" ? good.unreadable : 0,
      closed,
    };
  });
  return { feeds, subscribeUrl: config.token ? subscribeUrl(config.token) : null, stoppedAt: config.stoppedAt ?? null };
}

export function subscribeUrl(token: string): string {
  return `${SITE_URL}/api/store/calendar/${token}.ics`;
}

export type AddFeedResult =
  | { ok: true; view: CalendarView; busyTimes: number }
  | { ok: false; reason: "full" | "duplicate" | "long" | "invalid" | "unavailable" | "busy"; message: string };

/**
 * A store's calendar settings written only over the exact text they were read as (ARGV[1] "1", ARGV[2] that text),
 * or only while still absent when they were read absent (ARGV[1] "0"); ARGV[3] is what is written. 1: written; 0:
 * changed by someone else since, nothing written (issue #3984). Settings read absent are written only while the store
 * is live too (KEYS[2], KEYS[3] and ARGV[4] to ARGV[6], its fence in lib/live-fence.ts): one erased since they were
 * read has none, exactly as one that never had any, and gets no calendar's private address back (#5201). -1: gone or
 * being erased, or not known to be live, nothing written. Settings read as a text need no fence for themselves: an
 * erased store's are no longer that text. A new address does, in both modes: its key (KEYS[4], holding ARGV[7]) is
 * written in the same step, and the one it replaces (KEYS[5]) deleted, so neither is left with no settings naming it.
 * Billed as the script plus its GET and its SET: 3 commands written, 2 not; the fence's HGET and GET with the first
 * settings or a new address; and a new address's SET, and DEL for the one before.
 */
export const CALENDAR_CONFIG_SWAP = `-- marktmorgen:calendar-config-swap:v2
${STORE_LIVE_LUA}
local now = redis.call('GET', KEYS[1])
if ARGV[1] == '1' then
  if now ~= ARGV[2] then return 0 end
elseif now then
  return 0
elseif not KEYS[3] then
  return -1
end
if KEYS[3] and storeLive(KEYS[2], KEYS[3], ARGV[4], ARGV[5], ARGV[6]) ~= 1 then return -1 end
redis.call('SET', KEYS[1], ARGV[3])
if KEYS[4] then redis.call('SET', KEYS[4], ARGV[7]) end
if KEYS[5] then redis.call('DEL', KEYS[5]) end
return 1`;

/** How many times a change is read and made in all, when other changes keep writing the settings first, before "busy". */
const CONFIG_TRIES = 3;
/** What the studio shows when every try lost to another change: nothing was changed. */
const CALENDAR_CHANGE_BUSY = "Your calendars were being changed somewhere else at the same moment, so nothing was changed. Try again.";
/** Thrown by removeFeed and newFeedToken when every try lost to another change, with nothing changed: the route's "busy". */
export class CalendarChangeBusyError extends Error {
  constructor() {
    super(CALENDAR_CHANGE_BUSY);
    this.name = "CalendarChangeBusyError";
  }
}
/** Thrown when a store's first settings or new address were not written because it is erased, being erased or not known to be live (#5201). */
class CalendarStoreGoneError extends UnknownReplyError {
  constructor() {
    super("a live store for its calendar settings");
  }
}

/**
 * Changes a store's calendar settings without losing a change made at the same moment (issue #3984): reads them
 * exactly (rule 24, as readConfig: an unknown read throws), asks `change` what to write from what was read, and
 * writes it only over that exact text, or only while still absent (CALENDAR_CONFIG_SWAP). On a lost race the
 * settings are read and the change made again, CONFIG_TRIES times in all, then "busy" with nothing written.
 * `change` answers a null config to write nothing, and `address` when the config names a new address; its result comes back with "written" or "unchanged". Given a
 * store, what is written names its handle and calls, and the first settings or a new address of one erased or being
 * erased throw, as any unknown answer does; given only its id (the feed's stop), exactly what `change` gave.
 * `tries` is CONFIG_TRIES unless a writer that runs again on its own next time takes one (ensureFeedToken, stopFeedToken).
 */
async function changeConfig<T>(
  store: (Store & { statsId: string }) | { statsId: string },
  change: (config: Config | null) => { config: Config | null; result: T; address?: true },
  tries = CONFIG_TRIES,
): Promise<{ state: "written" | "unchanged"; result: T } | { state: "busy" }> {
  for (let attempt = 0; attempt < tries; attempt += 1) {
    const reply = repliesFor(await redisPipeline([["GET", cfgKey(store.statsId)]]), 1);
    const raw = reply?.[0];
    let config: Config | null = null;
    if (!(reply && raw === null)) {
      let value: unknown;
      try {
        value = typeof raw === "string" ? JSON.parse(raw) : undefined;
      } catch {
        value = undefined;
      }
      config = value && typeof value === "object" && !Array.isArray(value) && Array.isArray((value as { feeds?: unknown }).feeds) ? parseConfig(raw) : null;
      if (!config) throw new UnknownReplyError("a store's calendar settings");
    }
    const next = change(config);
    if (!next.config) return { state: "unchanged", result: next.result };
    const text = JSON.stringify("handle" in store ? { ...next.config, handle: store.handle, callsId: store.callsId ?? null } : next.config);
    const read = typeof raw === "string" ? ["1", raw] : ["0", ""];
    // The feed's stop names a store by its id alone and only ever changes settings already there.
    const fence = "handle" in store && (read[0] === "0" || next.address) ? await storeLiveFence(store) : null;
    const fenced = fence !== null && fence.statsId !== null;
    if (next.address && !fenced) throw new CalendarStoreGoneError();
    const addresses = next.address && next.config.token ? [tokenKey(next.config.token), ...(config?.token ? [tokenKey(config.token)] : [])] : [];
    const keyList = [cfgKey(store.statsId), ...(fenced ? [fence.live, fence.erasing] : []), ...addresses];
    const keys = [keyList.length, ...keyList];
    const named = fenced ? [fence.field, fence.statsId as string, fence.ref, ...(next.address ? [store.statsId] : [])] : [];
    const swapped = repliesFor(await redisPipeline([["EVAL", CALENDAR_CONFIG_SWAP, ...keys, ...read, text, ...named]]), 1);
    if (swapped?.[0] === 1) return { state: "written", result: next.result };
    if (swapped?.[0] === -1) throw new CalendarStoreGoneError();
    if (swapped?.[0] !== 0) throw new UnknownReplyError("a store's calendar settings written over what was read");
  }
  return { state: "busy" };
}

/**
 * Adds a calendar, after reading it once: an address that cannot be read is
 * refused with the reason, so a creator never leaves the studio believing a
 * calendar is blocking times when it is not. The remote read (up to
 * FEED_TIMEOUT_MS) comes before the settings are read for the write, so a
 * change made meanwhile is never written over (issue #3984).
 */
export async function addFeed(store: Store, raw: string, now = Date.now(), hooks: FetchHooks = {}): Promise<AddFeedResult> {
  const statsId = store.statsId;
  if (!statsId) return { ok: false, reason: "invalid", message: "Open the studio once more and try again." };
  const text = raw.trim();
  if (text.length > MAX_FEED_URL) return { ok: false, reason: "long", message: "That address is longer than any calendar address we know of." };
  const full: AddFeedResult = { ok: false, reason: "full", message: `A store can read ${MAX_FEEDS} calendars. Remove one first.` };
  const duplicate: AddFeedResult = { ok: false, reason: "duplicate", message: "That calendar is already added." };
  const config = (await readConfig(store)) ?? { handle: store.handle, feeds: [], token: null, tokenAt: "" };
  if (config.feeds.length >= MAX_FEEDS) return full;
  let url: string;
  try {
    url = checkUrl(text).toString();
  } catch (error) {
    return { ok: false, reason: "invalid", message: problemWords(error) };
  }
  if (config.feeds.some((f) => f.url === url)) return duplicate;
  if (store.period?.funded === true && !(await reservePaidResourceWindow(store))) return { ok: false, reason: "unavailable", message: "Calendar changes are temporarily unavailable. Try again later." };
  let reading: Reading;
  try {
    reading = await readFeed(url, await homeZone(store), now, hooks);
  } catch (error) {
    return { ok: false, reason: "invalid", message: error instanceof Error ? error.message : "The calendar could not be read." };
  }
  const feed: Feed = { id: randomBytes(8).toString("hex"), url, addedAt: new Date(now).toISOString() };
  // Read again for the write: a calendar removed or added while this one was read is kept as it now is.
  const changed = await changeConfig({ ...store, statsId }, (current): { config: Config | null; result: AddFeedResult | null } => {
    const base = current ?? { handle: store.handle, feeds: [], token: null, tokenAt: "" };
    if (base.feeds.length >= MAX_FEEDS) return { config: null, result: full };
    if (base.feeds.some((f) => f.url === url)) return { config: null, result: duplicate };
    return { config: { ...base, feeds: [...base.feeds, feed] }, result: null };
  });
  if (changed.state === "busy") return { ok: false, reason: "busy", message: CALENDAR_CHANGE_BUSY };
  if (changed.result) return changed.result;
  const saved = JSON.stringify(reading);
  // Kept only while the settings still list this feed: one removed or erased since is not written back. A reading
  // not kept is only a cache: the next calendarBusy reads the calendar again.
  await redisPipeline([["EVAL", KEEP_NEW_FEED_READING, 3, cfgKey(statsId), busyKey(feed.id), goodKey(feed.id), `"id":"${feed.id}"`, saved, CACHE_SECONDS, STALE_SECONDS]]);
  return { ok: true, view: await calendarView(store), busyTimes: reading.busy.length };
}

/**
 * Stops reading a calendar and forgets its address and everything read from it, written only over the settings it
 * read (issue #3984); CalendarChangeBusyError when other changes kept winning, with nothing changed.
 */
export async function removeFeed(store: Store, id: string): Promise<CalendarView> {
  const statsId = store.statsId;
  if (!statsId || !isRedisConfigured()) return calendarView(store);
  const changed = await changeConfig({ ...store, statsId }, (config) => ({
    config: config && config.feeds.some((f) => f.id === id) ? { ...config, feeds: config.feeds.filter((f) => f.id !== id) } : null,
    result: null,
  }));
  if (changed.state === "busy") throw new CalendarChangeBusyError();
  if (changed.state === "written") await redisPipeline([["DEL", busyKey(id), goodKey(id), errKey(id)]]);
  return calendarView(store);
}

/**
 * Makes the store's subscription address, or a new one in place of the old,
 * which stops answering at once. The settings are written only over what was
 * read (issue #3984), and in the same step the new address's key is written
 * and the replaced one's deleted (CALENDAR_CONFIG_SWAP);
 * CalendarChangeBusyError when other changes kept winning, or a throw when
 * the store was erased meanwhile, with nothing written.
 */
export async function newFeedToken(store: Store, keepStopped = false): Promise<CalendarView> {
  const statsId = store.statsId;
  if (!statsId || !isRedisConfigured()) return calendarView(store);
  const token = randomBytes(24).toString("hex");
  // A new address the creator asked for clears the note that the one before was stopped; one made in its place does not.
  const changed = await changeConfig({ ...store, statsId }, (read) => {
    const { stoppedAt, ...rest } = read ?? { handle: store.handle, feeds: [], token: null, tokenAt: "" };
    return { config: { ...rest, ...(keepStopped && stoppedAt ? { stoppedAt } : {}), token, tokenAt: new Date().toISOString() }, result: null, address: true };
  });
  if (changed.state === "busy") throw new CalendarChangeBusyError();
  // The last copy stays, so the new address answers at once even when the day's makings are spent; only a
  // tombstone (the store's handle once led elsewhere) goes, since this store is plainly its handle's own.
  const [kept] = await redisPipeline([["GET", outKey(statsId)]]);
  if (parseKept(kept).gone) await redisPipeline([["DEL", outKey(statsId)]]);
  return calendarView(store);
}

/**
 * Makes the subscription address the first time the studio needs one. Renamed, or written before the settings named
 * the store's calls: written again, so the feed reads its marks, only over the settings it read (review of #4007), so
 * a calendar removed meanwhile is never restored. One try: lost to another change, the refresh is left to the next
 * opening or making, which checks again (GET and the swap: 4 commands, lib/read-ceilings.ts).
 */
export async function ensureFeedToken(store: Store): Promise<void> {
  const statsId = store.statsId;
  if (!statsId || !isRedisConfigured()) return;
  const changed = await changeConfig(
    { ...store, statsId },
    (config) => ({
      config: config?.token && (config.handle !== store.handle || (config.callsId ?? null) !== (store.callsId ?? null)) ? config : null,
      result: Boolean(config?.token),
    }),
    1,
  );
  if (changed.state === "busy" || changed.result) return;
  await newFeedToken(store, true);
}

/** The store a subscription address belongs to, or null. */
export async function storeIdForToken(token: string): Promise<{ statsId: string; handle: string; callsId: string | null; token: string } | null> {
  if (!TOKEN_PATTERN.test(token) || !isRedisConfigured()) return null;
  const [statsId] = await redisPipeline([["GET", tokenKey(token)]]);
  if (typeof statsId !== "string" || !statsId) return null;
  const [raw] = await redisPipeline([["GET", cfgKey(statsId)]]);
  const config = parseConfig(raw);
  // A replaced token is deleted, and this second check covers a lookup that
  // raced the replacement.
  if (!config || config.token !== token) return null;
  return { statsId, handle: config.handle, callsId: config.callsId ?? null, token };
}

// ---- Clashes the studio points out -----------------------------------------

/** The busy stretches that overlap a time, for the dated sessions the studio lists. */
export function overlaps(busy: Interval[], start: number, end: number): boolean {
  return busy.some((b) => b.start < end && b.end > start);
}

// ---- The subscription file ----------------------------------------------------

export type BookedCall = {
  session: string;
  start: number;
  end: number;
  product: string;
  email: string | null;
  name: string | null;
  moves: number;
  /** The buyer deleted their details from the store (lib/suppression.ts): the time stays, the person is not named. */
  erased?: boolean;
  /** Not named, the store having no list to look a deleted person up in (app/api/store/calendar/[token]): "A buyer". */
  unnamed?: boolean;
};

/**
 * The booked calls with every buyer who deleted their details from the store
 * (their print in nl:erased, lib/suppression.ts) left unnamed: Stripe keeps
 * the booking, so the feed would name them again (review of #2111). One
 * HMGET; when it cannot be read, nothing is made (the caller's reading fails).
 */
export async function withoutErasedBookers(store: Pick<Store, "listId">, calls: BookedCall[]): Promise<BookedCall[]> {
  const emails = [...new Set(calls.map((c) => c.email).filter((e): e is string => Boolean(e)))];
  if (!emails.length) return calls;
  const gone = await suppressedAmong(store.listId, emails);
  return gone.size ? calls.map((c) => (c.email && gone.has(c.email) ? { ...c, email: null, name: null, erased: true } : c)) : calls;
}

/**
 * Every booked call and dated session still to come (and those of the last
 * week), as a calendar file. A one-to-one call is one event named after its
 * buyer; a group call or a session is one event with everybody booked into it
 * listed. Every event id ends in @marktmorgen.com, which is also how a
 * calendar read back in (above) knows these are ours and not busy time.
 */
export function bookedCalendar(
  store: Store,
  calls: BookedCall[],
  now = Date.now(),
  /** The store's calls, read by the caller (readKind); the store record's own when not given. */
  listings: Listing[] = recordListings(store),
  /** The room of each booked time (slotRooms), by "<product>|<start>". */
  rooms: Map<string, string | null> = new Map(),
): string {
  const since = now - 7 * 86_400_000;
  const slots = new Map<string, { product: string; start: number; end: number; people: BookedCall[] }>();
  for (const call of calls) {
    if (call.end <= since) continue;
    const key = `${call.product}|${call.start}`;
    const slot = slots.get(key) ?? { product: call.product, start: call.start, end: call.end, people: [] };
    slot.people.push(call);
    slots.set(key, slot);
  }
  for (const product of listings) {
    if (product.call?.kind !== "live") continue;
    for (const session of product.call.sessions) {
      const key = `${product.id}|${session.start}`;
      const end = session.start + session.minutes * 60_000;
      if (end > since && !slots.has(key)) slots.set(key, { product: product.id, start: session.start, end, people: [] });
    }
  }
  const who = (c: BookedCall) =>
    c.erased ? "A buyer whose details were deleted" : c.unnamed ? "A buyer" : c.name && c.email ? `${c.name} <${c.email}>` : c.name ?? c.email ?? "A buyer who gave no address";
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Marktmorgen//Bookings//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    `X-WR-CALNAME:${icsText(`${store.name} bookings`)}`,
    "REFRESH-INTERVAL;VALUE=DURATION:PT30M",
    "X-PUBLISHED-TTL:PT30M",
  ];
  for (const slot of keptSlots([...slots.values()], now)) {
    const product = listings.find((p) => p.id === slot.product);
    const title = product?.title ?? "A call that is no longer listed";
    const setup = product?.call ?? null;
    const seats = setup ? seatsAt(setup, slot.start) : 1;
    const group = setup !== null && (setup.kind === "live" || seats > 1);
    const key = `${slot.product}|${slot.start}`;
    // A booked time has the room its bookings were given; an empty session
    // that makes rooms gets one when somebody books it.
    // In person (lib/call-place.ts): the address, and no link, not even a room kept from when it was online.
    const place = setup?.place ?? null;
    const room = place ? null : rooms.has(key) ? rooms.get(key) ?? null : setup && !setup.video ? roomFor(setup, slot.start) : null;
    const video = isVideoRoom(room);
    const single = !group && slot.people.length === 1 ? slot.people[0] : null;
    const summary = single
      ? `${title} with ${single.name ?? single.email ?? "a buyer"}`
      : slot.people.length
        ? `${title} (${slot.people.length}${group ? ` of ${seats}` : ""} booked)`
        : `${title} (no one booked yet)`;
    const description = [
      ...(slot.people.length ? [slot.people.length === 1 ? "Booked by:" : "Booked:", ...slot.people.map(who)] : ["Nobody has booked this yet."]),
      // Unnamed for lack of a list (never a deleted person's booking): said, and that the names come back.
      ...(slot.people.some((p) => p.unnamed) ? ["", "Names show here once your store's details are up to date."] : []),
      ...(place ? ["", `In person, at: ${placeLine(place)}`] : room ? ["", `Join: ${room}`] : []),
      ...(video ? [VIDEO_ROOM_NOTE] : []),
      ...(!room && setup?.video ? ["", "A private video room is made for it when the first person books."] : []),
      "",
      "From your Marktmorgen studio.",
    ].join("\n");
    lines.push(
      "BEGIN:VEVENT",
      `UID:${single ? single.session : `${slot.product}-${slot.start}`}@marktmorgen.com`,
      `DTSTAMP:${icsTime(now)}`,
      `SEQUENCE:${single ? single.moves : 0}`,
      `DTSTART:${icsTime(slot.start)}`,
      `DTEND:${icsTime(slot.end)}`,
      `SUMMARY:${icsText(summary)}`,
      `DESCRIPTION:${icsText(description)}`,
      ...(place ? placeIcsLines(place) : room ? [`LOCATION:${icsText(room)}`] : []),
      "STATUS:CONFIRMED",
      "TRANSP:OPAQUE",
      "END:VEVENT",
    );
  }
  lines.push("END:VCALENDAR");
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

/**
 * The room of every booked time in a list of bookings, by "<product>|<start>",
 * for bookedCalendar: one question to Redis for all of them (lib/call-rooms.ts).
 */
export async function slotRooms(store: Store, calls: BookedCall[], listings: Listing[]): Promise<Map<string, string | null>> {
  const firsts = new Map<string, BookedCall>();
  for (const call of calls) {
    const key = `${call.product}|${call.start}`;
    if (!firsts.has(key)) firsts.set(key, call);
  }
  const asks: { key: string; ask: RoomAsk }[] = [];
  for (const [key, call] of firsts) {
    const setup = listings.find((p) => p.id === call.product)?.call;
    if (setup) asks.push({ key, ask: { product: call.product, setup, session: call.session, start: call.start, end: call.end } });
  }
  const rooms = await roomsFor(store.callsId, asks.map((a) => a.ask));
  return new Map(asks.map((a, i) => [a.key, rooms[i]]));
}

/**
 * The CALENDAR_MAX_EVENTS events the file holds, in time order: those still to
 * come first, the soonest first, then the latest of those over. A store past
 * it leaves out its oldest past sessions (up to a week back) before anything
 * still to come, and only then the furthest ahead.
 */
export function keptSlots<T extends { start: number; end: number }>(slots: T[], now: number): T[] {
  const ahead = slots.filter((s) => s.end > now).sort((a, b) => a.start - b.start);
  const over = slots.filter((s) => s.end <= now).sort((a, b) => b.start - a.start);
  return [...ahead, ...over].slice(0, CALENDAR_MAX_EVENTS).sort((a, b) => a.start - b.start);
}

/** The last good copy of a store's file, and when it was begun. */
/**
 * The last good copy of a store's file: when it was begun, the file, and what
 * the store's handle led to when it was made (`ref`, the handle's key as read),
 * so a copy is answered only while the handle still leads to the store that
 * made it. Or, once the handle was found to lead to another store, a
 * tombstone (`gone: true`, nothing of either store in it), so the feed
 * answers 404 at once without making anything again.
 */
type Copy = { at: number; ics: string; ref: string; sid: string };
type Kept = { copy: Copy | null; gone: boolean };
function parseKept(raw: unknown): Kept {
  if (typeof raw !== "string" || !raw) return { copy: null, gone: false };
  try {
    const value = JSON.parse(raw) as Partial<Copy> & { gone?: unknown };
    if (value.gone === true || typeof value.gone === "string") return { copy: null, gone: true };
    const copy = typeof value.at === "number" && typeof value.ics === "string" && value.ics
      ? { at: value.at, ics: value.ics, ref: typeof value.ref === "string" ? value.ref : "", sid: typeof value.sid === "string" ? value.sid : "" }
      : null;
    return { copy, gone: false };
  } catch {
    return { copy: null, gone: false };
  }
}

/**
 * A count with a ceiling, taken whole or not at all: SET NX with its expiry,
 * INCRBY, EXPIRE NX, and DECRBY when over. A count that cannot be made is a refusal.
 */
async function takeCounted(key: string, ceiling: number, seconds: number): Promise<boolean> {
  try {
    // The expiry is set after the count too (NX: only where there is none), so a count that lost it gets it back.
    const [, raw] = await redisPipeline([["SET", key, "0", "NX", "EX", seconds], ["INCRBY", key, 1], ["EXPIRE", key, seconds, "NX"]]);
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < 1) return false;
    if (n <= ceiling) return true;
    await redisPipeline([["DECRBY", key, 1]]).catch(() => {});
    return false;
  } catch {
    return false;
  }
}

/**
 * A count's unit given back: DECRBY, and a count found below zero (it had
 * expired) set back to zero with its expiry, so a day is counted higher,
 * never lower.
 */
async function giveCounted(key: string, seconds: number): Promise<void> {
  try {
    const [left] = await redisPipeline([["DECRBY", key, 1]]);
    const after = Number(left);
    if (Number.isSafeInteger(after) && after < 0) await redisPipeline([["INCRBY", key, -after], ["EXPIRE", key, seconds]]);
  } catch {
    // Counted higher, never lower.
  }
}

/**
 * The copy written only while the store's calendar settings exist (KEYS[1];
 * else 0) and nobody it names was deleted from the store (their prints,
 * ARGV[3..], in KEYS[3], nl:erased; one found: the copy goes, 2), in one step
 * with the write: SET with its expiry (KEYS[2]; 1). A person's erasure writes
 * their print and then deletes the copy, so a file made before it and kept
 * after it would name them again (review of #2111). lib/redis-memory.ts runs
 * it the same way. Billed 1 + EXISTS + HMGET + SET or DEL (lib/read-ceilings.ts).
 */
export const KEEP_COPY = `-- marktmorgen:calendar-copy:v2
if redis.call("EXISTS", KEYS[1]) == 0 then return 0 end
if #ARGV > 2 then
  local found = redis.call("HMGET", KEYS[3], unpack(ARGV, 3))
  for i = 1, #found do
    if found[i] then
      redis.call("DEL", KEYS[2])
      return 2
    end
  end
end
redis.call("SET", KEYS[2], ARGV[1], "EX", ARGV[2])
return 1`;

/**
 * A feed's file as `make` gives it: the file, the store's list (where its
 * deleted people's prints are) and the address of everyone the file may name,
 * checked again where the copy is written (KEEP_COPY).
 */
export type MadeFeed = { ics: string; listId: string | null; named: string[] };

/** Thrown by a feed's `make` when the store behind its token is not the one that kept it. */
export class FeedGone extends Error {}

/**
 * One more answer within the last sixty minutes, a sliding hour: its time
 * added to the store's set (ZADD), the older ones let go (ZREMRANGEBYSCORE),
 * the rest counted (ZCARD) and the set's expiry (EXPIRE); taken back (ZREM)
 * when past CALENDAR_POLLS_PER_HOUR. Never more than the pace, however late in
 * an hour an app asks. A count that cannot be made is a refusal.
 */
const refusedKey = (statsId: string) => `nl:cal:refused:${statsId}`;

/**
 * The address let go for being asked too often: its token deleted, the settings told when, so the studio says so;
 * the settings written only over what was read (review of #4007), so a calendar removed meanwhile is never restored.
 * One try (GET, the swap, DEL, DEL: 6 commands, within the one more refused answer that prices the stop): lost to
 * another change, nothing is deleted, so the studio never names a token already gone, and the refusal count left
 * in place stops it at the next refused answer.
 */
async function stopFeedToken(statsId: string, token: string, now: number): Promise<void> {
  const changed = await changeConfig(
    { statsId },
    (config) => ({ config: config?.token === token ? { ...config, token: null, stoppedAt: new Date(now).toISOString() } : null, result: null }),
    1,
  );
  if (changed.state === "busy") return;
  await redisPipeline([["DEL", tokenKey(token)], ["DEL", refusedKey(statsId)]]);
}

async function withinPace(statsId: string, now: number, token?: string): Promise<boolean> {
  const key = paceKey(statsId);
  // One answer's mark: its time and a few random bytes, nothing about who asked.
  const mark = `${now}:${randomBytes(4).toString("hex")}`;
  try {
    const [, , n] = await redisPipeline([
      ["ZADD", key, now, mark],
      ["ZREMRANGEBYSCORE", key, "-inf", now - 3_600_000],
      ["ZCARD", key],
      ["EXPIRE", key, 3_600],
    ]);
    const count = Number(n);
    if (!Number.isSafeInteger(count)) return false;
    if (count <= CALENDAR_POLLS_PER_HOUR) return true;
    // Refused: its mark goes, and it is counted; past CALENDAR_REFUSED_PER_HOUR in the hour the address stops.
    const [, refused] = await redisPipeline([["ZREM", key, mark], ["INCR", refusedKey(statsId)], ["EXPIRE", refusedKey(statsId), 3_600, "NX"]]).catch(() => [null, 0]);
    if (token && Number(refused) > CALENDAR_REFUSED_PER_HOUR) await stopFeedToken(statsId, token, now).catch(() => {});
    return false;
  } catch {
    return false;
  }
}

export type FeedAnswer = { state: "copy" | "made"; ics: string } | { state: "paced" | "none" | "gone" };

/**
 * What a store's private feed answers a calendar app (4 November 2026, C4-4;
 * owner's rule MR). An app asks on its own (every thirty minutes, as the file says), so asking
 * must never spend anything the creator sees counted (their studio's
 * requests): it is answered from the last good copy of the file, kept
 * CALENDAR_COPY_SECONDS, and the file is made again (`make`, which reads the
 * store and its Stripe account) only when a booking was made or moved, or a
 * time let go, since the copy was begun (lib/call-records.ts,
 * bookingsChangedKey), or the copy is CALENDAR_REFRESH_SECONDS old; at most
 * CALENDAR_BUILDS_PER_DAY times a store a UTC day, counted before it is made.
 * Past that, or when making it fails, the copy is answered as it is. One
 * feed is answered CALENDAR_POLLS_PER_HOUR times an hour, counted before its
 * copy is read; past them it is asked to come back ("paced"). A store
 * deleted or closed is "gone" at once, with the same read as its copy (its
 * handle is let go: lib/store.ts, handleLeadsToStore): its copy, which names
 * buyers, is never answered again. A file larger than CALENDAR_FILE_MAX_BYTES
 * is neither kept nor sent. All of it is one cost line of its own
 * (tests/plan-cost-registry.ts, calendar-feed). "none" when there is no copy
 * and none could be made.
 */
/**
 * Forgets a deleted store's feed at once (app/api/store/stores, its delete):
 * its settings, its subscription address, its feeds' readings and the last
 * copy of its file, which names its buyers, as a closed store's are
 * (lib/closed-store-data.ts, calendarKeys).
 */
/**
 * A person's erasure (lib/person-erasure.ts, a step of every door; review of
 * #2111): the feed's kept file goes, which names who booked, and one of the
 * day's own makings is given back, so the app's next check makes it again from
 * the store's bookings (which Stripe keeps) even when the day's makings were
 * used; the day's tries (calendarAttemptsKey) still bound what is read.
 */
export async function forgetFeedCopyPerson(statsId: string | null, now = Date.now()): Promise<number> {
  if (!statsId || !isRedisConfigured()) return 0;
  // DEL's own count only: any other answer throws (CX-123 rule 24), so the erasure is never reported done on it.
  const gone = countOf(repliesFor(await redisPipeline([["DEL", outKey(statsId)]]), 1)?.[0]);
  if (gone === null) throw new UnknownReplyError("the calendar feed copy deleted");
  if (gone > 0) await giveCounted(buildsKey(statsId, new Date(now).toISOString().slice(0, 10)), 2 * 86_400);
  return gone;
}

export async function forgetStoreCalendar(statsId: string | null | undefined): Promise<void> {
  if (!statsId || !isRedisConfigured()) return;
  const [raw] = await redisPipeline([["GET", cfgKey(statsId)]]);
  let parsed: unknown = null;
  try {
    parsed = typeof raw === "string" ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  const keys = [cfgKey(statsId), outKey(statsId), ...calendarKeys(parsed)];
  // Confirmed only on a count from 0 up to the keys named (as forgetRecentSales, #4752).
  const gone = countOf(repliesFor(await redisPipeline([["DEL", ...keys]]), 1)?.[0]);
  if (gone === null || gone > keys.length) throw new UnknownReplyError("the deletion of a store's calendar feeds");
}

export async function bookedCalendarFeed(owner: { statsId: string; handle: string; callsId?: string | null; token?: string }, make: () => Promise<MadeFeed>, now = Date.now()): Promise<FeedAnswer> {
  if (!(await withinPace(owner.statsId, now, owner.token))) return { state: "paced" };
  const day = new Date(now).toISOString().slice(0, 10);
  let raw: unknown[];
  try {
    // The changed mark and the day's credits are kept by the store's calls id (lib/call-records.ts), which a
    // rename does not change; settings written before they named it have neither, and the refresh stands.
    // The day's counts are read in the same MGET, so an answer with no making left takes no count at all (C4-53).
    const marks = owner.callsId ? [bookingsChangedKey(owner.callsId), bookingCreditsKey(owner.callsId, day)] : ["", ""];
    const counts = [calendarAttemptsKey(owner.statsId, day), buildsKey(owner.statsId, day), creditsUsedKey(owner.statsId, day)];
    raw = await redisPipeline([["MGET", outKey(owner.statsId), storeHandleKey(owner.handle), ...counts, ...marks.filter(Boolean)]]);
    // Read only when whole: one entry for each key asked, each nothing or text. A read that is not whole is nothing
    // answered, never a store taken for gone (its copy deleted and 404 answered; Codex E on #2111).
    const asked = 2 + counts.length + marks.filter(Boolean).length;
    if (!Array.isArray(raw) || raw.length !== 1 || !Array.isArray(raw[0]) || raw[0].length !== asked || !raw[0].every((v) => v === null || typeof v === "string")) return { state: "none" };
  } catch {
    return { state: "none" };
  }
  const values = raw[0] as unknown[];
  const [copyRaw, handleRaw, attemptsRaw, ownRaw, creditsUsedRaw, changedRaw, creditsRaw] = [0, 1, 2, 3, 4, 5, 6].map((i) => values[i] ?? null);
  // The store was deleted or closed (its handle let go): what it kept, which names its buyers, goes now.
  if (!handleLeadsToStore(handleRaw)) {
    await redisPipeline([["DEL", outKey(owner.statsId)]]).catch(() => {});
    return { state: "gone" };
  }
  const ref = handleRaw as string;
  const kept = parseKept(copyRaw);
  // Already found to lead to another store: 404 at once, nothing made, nothing of the old store's shown.
  if (kept.gone) return { state: "gone" };
  // A copy is answered only while the handle leads to the store that made it; otherwise the file is made again,
  // and `make` reads the store behind the handle and compares its id with the feed's (FeedGone when it is another store).
  // Both what the handle led to and the feed's own store id must match. A copy without them (none was ever kept
  // so: the copy carried both from its first release) or one made before the owner's account moved (lib/store.ts,
  // moveAccount: the handle then leads to the new address) is set aside once and made again.
  const copy = kept.copy && kept.copy.ref === ref && kept.copy.sid === owner.statsId ? kept.copy : null;
  // A count is read only in its own shape: digits (a counter INCR wrote), or nothing for one not taken yet. Any
  // other answer is unknown, never a number below a ceiling (rule 24 audit of Claude 4, C4-20261105-2000-C3-2).
  const countOf = (raw: unknown): number | null => {
    if (raw === null) return 0;
    if (typeof raw !== "string" || !/^\d{1,15}$/.test(raw)) return null;
    return Number(raw);
  };
  const changed = countOf(changedRaw) ?? 0;
  const changedSince = copy !== null && changed > copy.at;
  const fresh = copy !== null && !changedSince && now - copy.at < CALENDAR_REFRESH_SECONDS * 1000;
  if (fresh) return { state: "copy", ics: copy.ics };
  // A booking made, moved or let go since the copy: one of the day's credits, which bookings give, up to
  // CALENDAR_CREDITS_PER_DAY. Otherwise (or with none left) one of the day's own CALENDAR_BUILDS_PER_DAY.
  const credits = Math.min(countOf(creditsRaw) ?? 0, CALENDAR_CREDITS_PER_DAY);
  const creditKey = creditsUsedKey(owner.statsId, day);
  const ownKey = buildsKey(owner.statsId, day);
  const attemptsKey = calendarAttemptsKey(owner.statsId, day);
  const tries = CALENDAR_BUILDS_PER_DAY + CALENDAR_CREDITS_PER_DAY;
  // No making left by the counts just read: the copy, with no count taken (an answer's priced shape has none). Only
  // at the moment the day's last try is taken can an answer read room and lose the take (its SET NX, INCRBY, EXPIRE
  // NX and DECRBY): once a day, a few commands, inside the making's own shape (CALENDAR_BUILD_SHAPE counts 4 for it).
  // An unknown count is no room: nothing is made (the copy, or nothing).
  const roomFor = (used: unknown, ceiling: number) => {
    const count = countOf(used);
    return count !== null && count < ceiling;
  };
  if (!roomFor(attemptsRaw, tries) || !((changedSince && roomFor(creditsUsedRaw, credits)) || roomFor(ownRaw, CALENDAR_BUILDS_PER_DAY))) {
    return copy ? { state: "copy", ics: copy.ics } : { state: "none" };
  }
  // Every try of the day, made or failed, or refused by a making that ran at the same moment, is one of the priced
  // makings (inbox C4-53): a failure given back below tries again inside this figure, never past it.
  if (!(await takeCounted(attemptsKey, tries, 2 * 86_400))) {
    return copy ? { state: "copy", ics: copy.ics } : { state: "none" };
  }
  const taken =
    changedSince && credits > 0 && (await takeCounted(creditKey, credits, 2 * 86_400)) ? creditKey
    : (await takeCounted(ownKey, CALENDAR_BUILDS_PER_DAY, 2 * 86_400)) ? ownKey
    : null;
  // Refused by a making that ran at the same moment: the try stays counted, so its commands are priced.
  if (!taken) return copy ? { state: "copy", ics: copy.ics } : { state: "none" };
  let made: MadeFeed;
  try {
    made = await make();
  } catch (error) {
    // The handle leads to another store now: the old copy goes, a tombstone answers 404 from now on.
    if (error instanceof FeedGone) {
      await redisPipeline([["SET", outKey(owner.statsId), JSON.stringify({ gone: true }), "EX", CALENDAR_COPY_SECONDS]]).catch(() => {});
      return { state: "gone" };
    }
    // Stripe did not answer: the making is given back once a day, so the app's next check tries again; past that
    // one it stays counted. The try itself stays counted either way (calendarAttemptsKey), so what it read is priced
    // (inbox C4-53). The copy stands.
    if (await takeCounted(retriesKey(owner.statsId, day), CALENDAR_RETRIES_PER_DAY, 2 * 86_400)) await giveCounted(taken, 2 * 86_400);
    if (copy) return { state: "copy", ics: copy.ics };
    throw error;
  }
  const { ics } = made;
  const file = JSON.stringify({ at: now, ics, ref, sid: owner.statsId });
  if (Buffer.byteLength(file, "utf8") > CALENDAR_FILE_MAX_BYTES) {
    console.error("a booking calendar file is larger than its ceiling, so it is neither kept nor sent", owner.statsId);
    return copy ? { state: "copy", ics: copy.ics } : { state: "none" };
  }
  // Kept only while the store's settings are still there: a deletion that ran while this was being made
  // (forgetStoreCalendar) is not undone by a copy written after it, with its buyers' names; and what was made is
  // not answered either (inbox C4-48, medium 1). When the step cannot be run, the old copy is answered if there is
  // one, otherwise nothing: the app asks again. Nor is a file kept or answered that names someone deleted from the
  // store since `make` looked (review of #2111): their prints are checked in the same step (2), the old copy goes
  // with it, and nothing is answered; the next making leaves them out. The making stays counted.
  // A file that names someone with no list to look them up in (a store from before lists, whose list could not be
  // made: the route makes it first) is answered while the settings exist, but never kept: its check cannot be made.
  const listId = made.listId;
  const named = [...new Set(made.named)];
  // Each reply read only when it is one of the answers its step gives (0, 1 or 2): one that cannot be run or answers
  // anything else is neither "gone" (Number(null) is 0, which answered 404) nor kept (Codex E on #2111).
  let written: unknown;
  if (!listId && named.length) {
    const [settings] = await redisPipeline([["EXISTS", cfgKey(owner.statsId)]]).catch(() => [null]);
    written = settings === 0 || settings === 1 ? settings : null;
  } else {
    const prints = listId ? named.map((email) => suppressionPrint(listId, email)) : [];
    const erased = listId ? suppressedKey(listId) : "nl:none";
    [written] = await redisPipeline([["EVAL", KEEP_COPY, 3, cfgKey(owner.statsId), outKey(owner.statsId), erased, file, CALENDAR_COPY_SECONDS, ...prints]]).catch(() => [null]);
  }
  if (written !== 0 && written !== 1 && written !== 2) return copy ? { state: "copy", ics: copy.ics } : { state: "none" };
  if (written === 0) return { state: "gone" };
  if (written === 2) {
    // Its copy gone with nothing kept in its place, the erasure's own DEL may find none and give no making back
    // (review of fe4cb5e56): this one is given back, so the app's next check makes the file again without them.
    // The try stays counted (calendarAttemptsKey), so what it read stays inside the priced figure.
    await giveCounted(taken, 2 * 86_400);
    return { state: "none" };
  }

  // A store whose feed is read has its refunds read by the five-minute job, meeting rooms or not, so a call refunded
  // or cancelled marks its bookings changed and the feed is made again at the app's next check (inbox C4-33, M3):
  // for FEED_REFUNDS_SECONDS after each making, which a feed that is read makes at least every CALENDAR_REFRESH_SECONDS.
  // Never lowered: a meeting further ahead keeps the score its booking gave, in one ZADD GT (lib/meet-links.ts,
  // keepMeetStore), where a ZSCORE then a ZADD could lower it when a booking came in between (pre-review of
  // claude5/call-refund-stores-cursor).
  if (owner.callsId) await keepMeetStore({ callsId: owner.callsId, handle: owner.handle }, now + FEED_REFUNDS_SECONDS * 1000);
  return { state: "made", ics };
}
