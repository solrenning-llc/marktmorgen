/**
 * Live events inside a store's community: a workshop, a Q&A, a coworking
 * hour, put on the community's calendar by the creator for its members.
 *
 * An event has a title, a few words about it, a start in the creator's time
 * zone, a length, and optionally a cap on how many may come and a list of
 * the community's products whose buyers alone it is for. It happens in one of
 * three places:
 *
 *   - a private video room made for it, by the rules of lib/call-rooms.ts: a
 *     Jitsi Meet address with 24 random letters and digits, made when the
 *     event is, and kept by it whatever happens after;
 *   - the creator's own meeting link — Zoom, Google Meet, anything https;
 *   - or, when the store has connected Google Calendar or Zoom
 *     (lib/meet-connect.ts), a Google Meet or Zoom meeting made on that
 *     account for the event (lib/event-meetings.ts), with the same fallback
 *     a call has: when it cannot be made, the event's own private room.
 *
 * Who sees what is decided on every request, never from anything a page was
 * shown earlier:
 *
 *   - the community's own door first (lib/community-access.ts): a membership
 *     that lapsed, a refund, a member taken out, and the events are gone
 *     with the rest of it;
 *   - then, for an event kept for the buyers of some products, whether this
 *     address holds one of those — asked of the creator's Stripe account and
 *     kept five minutes (one while the answer is no), under a key of its own;
 *   - the way in — the room or the link — is written into a page only from
 *     JOIN_EARLY_MINUTES before the start until the end, only to somebody
 *     let into the event, and, when the event has a cap, only to those who
 *     have a place. Emails, calendar files and the feed never carry it: they
 *     point at the event's page, which asks all of this again.
 *
 * A place is taken with one click (RSVP) and given back with another. A cap
 * holds when many press at once: taking a place writes the member down and
 * reads how many are on the list in the same trip to Redis, and a list
 * longer than the cap takes that member back out. Whoever stays saw a list no
 * longer than the cap after writing themselves down, so however the requests
 * interleave, the list can never settle above the cap. The list is its own
 * count: there is no second number to drift from it.
 *
 * Kept under the community's own id, so nothing here reaches another store:
 *
 *   nl:cm:<id>:ev:<event>            one event (JSON)
 *   nl:cm:<id>:evs                   every event kept, by start (sorted set)
 *   nl:cm:<id>:ev:<event>:r          who is coming: member key -> when (hash)
 *   nl:cm:<id>:ev:<event>:n          (older events only) a count kept beside the list; unused now
 *   nl:cm:<id>:ev:<event>:ok:<addr>  Stripe's answer for an event kept for some products
 *   nl:cm:<id>:evlock:<event>        held while the creator changes the event
 *   nl:cm:evq                        reminders and notices due, by when (sorted set;
 *                                    lib/community-event-mail.ts sends them)
 *
 * At most MAX_UPCOMING_EVENTS are coming up at once; the ones that are over
 * are kept, replays and all, up to MAX_KEPT_EVENTS in all, after which the
 * oldest one that is over makes room for a new one. Every limit is in
 * lib/community-text.ts, where the studio reads it too.
 */
import { createHash, randomBytes } from "node:crypto";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, scanPage, stringList } from "@/lib/redis-reply";
import { emailKey } from "@/lib/learn";
import { SITE_URL } from "@/lib/site-url";
import type { Store } from "@/lib/store";
import { type MeetProvider, cleanRoom, isMeetProvider, isTimeZone, partsIn, readableTime, zoneName, zonedToUtc } from "@/lib/call-setup";
import { isVideoRoom, newVideoRoom } from "@/lib/call-rooms";
import { type Video, parseVideo, readVideo } from "@/lib/sales-page";
import { fold, icsText, icsTime } from "@/lib/ics-write";
import { type Holdings, type Ticket, doorAnswer, holdingsOf, holdsAnyOf } from "@/lib/community-access";
import { type CommunityConfig, newItemId } from "@/lib/community";
import { LockBusyError, setIfHeld, withLock } from "@/lib/redis-lock";
import { indexEvent, unindexEvent } from "@/lib/community-index";
import { indexBytes } from "@/lib/community-search";
import { type DataStore, giveData, needData } from "@/lib/store-data";
import { dataBytes } from "@/lib/store-data-rules";
import { fencedBy } from "@/lib/suppression";
import { communityWords } from "@/lib/buyer-words/community";
import { eventFileWords } from "@/lib/buyer-words/event-file";
import { LANGUAGES } from "@/lib/store-language";
import {
  EVENT_LENGTHS,
  EVENT_WRITES_PER_HOUR,
  ITEM_ID,
  JOIN_EARLY_MINUTES,
  MAX_EVENT_ABOUT,
  MAX_EVENT_AHEAD_DAYS,
  MAX_EVENT_CAP,
  MAX_EVENT_TITLE,
  MAX_KEPT_EVENTS,
  MAX_LINKS_IN_POST,
  MAX_UPCOMING_EVENTS,
  cleanLine,
  cleanText,
  linkCount,
} from "@/lib/community-text";

export type CommunityEvent = {
  id: string;
  title: string;
  about: string;
  /** When it starts, in milliseconds. */
  start: number;
  minutes: number;
  /** The creator's time zone, the one it was put in and is shown in. */
  tz: string;
  /** The most who may come; 0 for anyone let in. */
  cap: number;
  /**
   * Where it happens: the private room made for it, the creator's own link,
   * or a Google Meet or Zoom meeting made on the store's connected account
   * (lib/event-meetings.ts), which falls back to the private room.
   */
  where: "room" | "link" | "meet";
  /** Which of the two, when `where` is "meet"; null otherwise and for every event saved before. */
  meet: MeetProvider | null;
  /** The private room, made with the event and kept whatever `where` says. */
  room: string;
  /** The creator's own meeting link, when `where` is "link". */
  link: string;
  /** Only the buyers of these of the community's products; empty for every member. */
  only: string[];
  replay: Video | null;
  cancelled: boolean;
  /** The announcement made for it in the feed, if one was. */
  post: string;
  /** When it was made, in seconds. */
  at: number;
  /** How many times it was moved: each move is emailed once, and is the calendar file's sequence. */
  moves: number;
  /** Goes up whenever `only` changes, so no answer about it outlives it. */
  v: number;
};

const base = (id: string) => `nl:cm:${id}`;
const eventKey = (id: string, event: string) => `${base(id)}:ev:${event}`;
const indexKey = (id: string) => `${base(id)}:evs`;
const rsvpKey = (id: string, event: string) => `${base(id)}:ev:${event}:r`;
const countKey = (id: string, event: string) => `${base(id)}:ev:${event}:n`;
const lockKey = (id: string, event: string) => `${base(id)}:evlock:${event}`;
const accessKey = (id: string, event: string, email: string) => `${base(id)}:ev:${event}:ok:${emailKey(email)}`;
const writesKey = (id: string) => `nl:rl:cm:ev:${id}`;
export const EVENT_QUEUE = "nl:cm:evq";

/** The longest an event lasts, for reading the ones that may still be on. */
const LONGEST_MS = Math.max(...EVENT_LENGTHS) * 60_000;
const JOIN_EARLY_MS = JOIN_EARLY_MINUTES * 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** The moment a page about events is drawn at: one reading, shared by everything on it. */
export function eventClock(): number {
  return Date.now();
}

export function eventEnd(event: Pick<CommunityEvent, "start" | "minutes">): number {
  return event.start + event.minutes * 60_000;
}

/** Whether it is over: past its end. A cancelled event that has not reached its time is not. */
export function isOver(event: CommunityEvent, now = Date.now()): boolean {
  return eventEnd(event) <= now;
}

/** Whether it counts as coming up: not cancelled and not over. */
export function isUpcoming(event: CommunityEvent, now = Date.now()): boolean {
  return !event.cancelled && !isOver(event, now);
}

// ------------------------------------------------------------------ records

/** An event's product list as the code writes it (ids of 1 to 40 characters), or null for anything else. */
function productList(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((x) => typeof x === "string" && x.length >= 1 && x.length <= 40)) return null;
  return [...new Set(value as string[])].slice(0, 200);
}

function parseEvent(raw: unknown): CommunityEvent | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<CommunityEvent>;
    if (typeof v.id !== "string" || !ITEM_ID.test(v.id)) return null;
    if (typeof v.start !== "number" || !Number.isFinite(v.start)) return null;
    const minutes = (EVENT_LENGTHS as readonly number[]).includes(Number(v.minutes)) ? Number(v.minutes) : 60;
    const link = typeof v.link === "string" ? cleanRoom(v.link) : null;
    const room = typeof v.room === "string" && isVideoRoom(v.room) ? v.room : "";
    const ownLink = typeof link === "string" ? link : "";
    // Who may come, read exactly (CX-123 rule 24): no list is an event for every member, as the code writes one; a
    // list in another shape, or holding an id this code never writes, is not "for everyone", so the record is not
    // read at all and nobody is let in on it (mayAttend), rather than every member.
    const only = v.only === undefined ? [] : productList(v.only);
    if (only === null) return null;
    return {
      id: v.id,
      title: cleanLine(v.title, MAX_EVENT_TITLE) || "Live event",
      about: typeof v.about === "string" ? v.about.slice(0, MAX_EVENT_ABOUT) : "",
      start: v.start,
      minutes,
      tz: isTimeZone(v.tz) ? v.tz : "UTC",
      cap: typeof v.cap === "number" && Number.isInteger(v.cap) && v.cap > 0 ? Math.min(v.cap, MAX_EVENT_CAP) : 0,
      // A room that is somehow missing, or a link that no longer reads, is
      // never replaced by a guess: the event then says it has no way in yet.
      where: v.where === "link" ? "link" : v.where === "meet" && isMeetProvider(v.meet) ? "meet" : "room",
      meet: v.where === "meet" && isMeetProvider(v.meet) ? v.meet : null,
      room,
      link: ownLink,
      only,
      replay: parseVideo(v.replay),
      cancelled: v.cancelled === true,
      post: typeof v.post === "string" && ITEM_ID.test(v.post) ? v.post : "",
      at: typeof v.at === "number" ? v.at : 0,
      moves: typeof v.moves === "number" && Number.isInteger(v.moves) && v.moves >= 0 ? v.moves : 0,
      v: typeof v.v === "number" && Number.isInteger(v.v) && v.v > 0 ? v.v : 1,
    };
  } catch {
    return null;
  }
}

export async function readEvent(id: string, event: string): Promise<CommunityEvent | null> {
  if (!ITEM_ID.test(event) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", eventKey(id, event)]]);
  return parseEvent(raw);
}

/**
 * The event, read exactly (rules 24 and 30): null only when its GET answered exactly nil, so the event is gone (or
 * its id names none). A lost reply, one in another shape or a value that does not parse throws UnknownReplyError:
 * an event that did not read is not one that is gone, so what would be closed because it is gone is kept.
 */
export async function readEventExact(id: string, event: string): Promise<CommunityEvent | null> {
  if (!ITEM_ID.test(event)) return null;
  const replies = repliesFor(await redisPipeline([["GET", eventKey(id, event)]]), 1);
  if (!replies) throw new UnknownReplyError("a live event");
  if (replies[0] === null) return null;
  const parsed = parseEvent(replies[0]);
  if (!parsed) throw new UnknownReplyError("a live event");
  return parsed;
}

export async function readEvents(id: string, ids: string[]): Promise<CommunityEvent[]> {
  const wanted = ids.filter((e) => ITEM_ID.test(e));
  if (!wanted.length) return [];
  const rows = await redisPipeline(wanted.map((e) => ["GET", eventKey(id, e)]));
  return rows.map(parseEvent).filter((e): e is CommunityEvent => e !== null);
}

function flatIds(raw: unknown): { ids: string[]; scores: number[] } {
  const flat = Array.isArray(raw) ? (raw as unknown[]).map(String) : [];
  const ids: string[] = [];
  const scores: number[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) {
    ids.push(flat[i]);
    scores.push(Number(flat[i + 1]));
  }
  return { ids, scores };
}

/**
 * Every event that may still be on or coming up — cancelled ones too, until
 * their time has passed, so a member who planned on one sees what became of
 * it — soonest first.
 */
export async function upcomingEvents(id: string, now = Date.now()): Promise<CommunityEvent[]> {
  if (!isRedisConfigured()) return [];
  const [raw] = await redisPipeline([["ZRANGEBYSCORE", indexKey(id), now - LONGEST_MS, "+inf", "WITHSCORES", "LIMIT", 0, MAX_KEPT_EVENTS]]);
  const { ids } = flatIds(raw);
  const events = await readEvents(id, ids);
  return events.filter((e) => !isOver(e, now)).sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
}

/**
 * Every event a community holds, soonest first, for the one-time walk that
 * puts what already exists into the search index (lib/community-walk.ts).
 * Bounded by what a community keeps, which is what the index holds anyway.
 *
 * Read exactly (CX-123 rule 24, Claude 4 on #3263): the walk is marked done once, ever, so an unread calendar must
 * never pass for an empty one. Only a list confirmed empty is no events, and only an event whose GET answered nil is
 * one that is gone. A list or a row in any other shape (an id that is not an event's, text that is not an event)
 * throws UnknownReplyError, and the walk stops unmarked. The walk is its only caller.
 */
export async function allEvents(id: string): Promise<CommunityEvent[]> {
  if (!isRedisConfigured()) return [];
  const what = "a community's calendar";
  const flat = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", indexKey(id), "-inf", "+inf", "WITHSCORES", "LIMIT", 0, MAX_KEPT_EVENTS]]), 1)?.[0]);
  // Member and score in pairs.
  if (!flat || flat.length % 2 !== 0) throw new UnknownReplyError(what);
  const ids = flat.filter((_, i) => i % 2 === 0);
  if (!ids.length) return [];
  if (ids.some((e) => !ITEM_ID.test(e))) throw new UnknownReplyError(what);
  const rows = repliesFor(await redisPipeline(ids.map((e) => ["GET", eventKey(id, e)])), ids.length);
  if (!rows) throw new UnknownReplyError(what);
  return rows.flatMap((raw) => {
    if (raw === null) return [];
    const event = parseEvent(raw);
    if (!event) throw new UnknownReplyError(what);
    return [event];
  });
}

/**
 * How many events the walk of the archive reads, and pays for before it reads them (lib/community-walk.ts), read
 * exactly (CX-123 rule 24, Claude 4 on #3263): ZCARD's own count, or UnknownReplyError, never 0 from an unknown answer.
 */
export async function eventCountExact(id: string): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const n = countOf(repliesFor(await redisPipeline([["ZCARD", indexKey(id)]]), 1)?.[0]);
  if (n === null) throw new UnknownReplyError("the community's events count");
  return Math.min(n, MAX_KEPT_EVENTS);
}

export type PastPage = { events: CommunityEvent[]; next: number | null };

/**
 * One page of the events that are over, the most recent first. `before` is
 * the start of the last one on the page before.
 */
export async function pastEvents(id: string, before: number | null, page: number, now = Date.now()): Promise<PastPage> {
  if (!isRedisConfigured()) return { events: [], next: null };
  const max = before === null ? String(now) : `(${before}`;
  // A few more than a page: an event that started but is still on is read
  // here too, and left out.
  const [raw] = await redisPipeline([["ZREVRANGEBYSCORE", indexKey(id), max, "-inf", "WITHSCORES", "LIMIT", 0, page + MAX_UPCOMING_EVENTS + 1]]);
  const { ids } = flatIds(raw);
  const events = (await readEvents(id, ids)).filter((e) => isOver(e, now)).sort((a, b) => b.start - a.start || a.id.localeCompare(b.id));
  const shown = events.slice(0, page);
  return { events: shown, next: events.length > page ? shown[shown.length - 1].start : null };
}

/** How many events are coming up now, cancelled ones not counted. */
export async function upcomingCount(id: string, now = Date.now()): Promise<number> {
  return (await upcomingEvents(id, now)).filter((e) => !e.cancelled).length;
}

// ------------------------------------------------------------------ what the creator sends

export type EventInput = {
  title: string;
  about: string;
  start: number;
  minutes: number;
  tz: string;
  cap: number;
  where: "room" | "link" | "meet";
  link: string;
  meet: MeetProvider | null;
  only: string[];
};

export type InputProblem =
  | "title"
  | "about_links"
  | "when"
  | "no_such_time"
  | "past"
  | "too_far"
  | "length"
  | "cap"
  | "link"
  | "meet"
  | "only";

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2})$/;

/**
 * What the studio sent, checked and cleaned: a date and a time on the clock
 * of the time zone chosen, read as that zone's clock shows them — so an event
 * put at 6 PM in New York is at 6 PM there, summer or winter.
 */
export function readEventInput(
  body: Record<string, unknown>,
  config: CommunityConfig,
  now = Date.now(),
  /** The event being edited: its own start is accepted as it is, even once it has begun. */
  current?: Pick<CommunityEvent, "start" | "minutes"> | null,
): EventInput | InputProblem {
  const title = cleanLine(body.title, MAX_EVENT_TITLE);
  if (!title) return "title";
  const about = cleanText(body.about, MAX_EVENT_ABOUT);
  if (linkCount(`${title}\n${about}`) > MAX_LINKS_IN_POST) return "about_links";
  const tz = typeof body.tz === "string" && isTimeZone(body.tz) ? body.tz : "";
  const date = DATE.exec(typeof body.date === "string" ? body.date : "");
  const time = TIME.exec(typeof body.time === "string" ? body.time : "");
  if (!tz || !date || !time) return "when";
  const hour = Number(time[1]);
  const minute = Number(time[2]);
  if (hour > 23 || minute > 59) return "when";
  const start = zonedToUtc(Number(date[1]), Number(date[2]), Number(date[3]), hour * 60 + minute, tz);
  if (start === null) return "no_such_time";
  const minutes = Number(body.minutes);
  if (!(EVENT_LENGTHS as readonly number[]).includes(minutes)) return "length";
  const unmoved = Boolean(current && current.start === start && current.minutes === minutes);
  if (!unmoved && start <= now) return "past";
  if (start > now + MAX_EVENT_AHEAD_DAYS * DAY) return "too_far";
  const capText = typeof body.cap === "string" ? body.cap.trim() : typeof body.cap === "number" ? String(body.cap) : "";
  let cap = 0;
  if (capText && capText !== "0") {
    if (!/^\d{1,6}$/.test(capText)) return "cap";
    cap = Number(capText);
    if (cap < 1 || cap > MAX_EVENT_CAP) return "cap";
  }
  const where = body.where === "link" ? "link" : body.where === "meet" ? "meet" : "room";
  let link = "";
  if (where === "link") {
    const cleaned = cleanRoom(body.link);
    if (typeof cleaned !== "string" || cleaned === "bad") return "link";
    link = cleaned;
  }
  // Which account is connected and working is the route's to ask
  // (lib/meet-connect.ts); here only that one of the two was named.
  const meet = where === "meet" ? (isMeetProvider(body.meet) ? body.meet : null) : null;
  if (where === "meet" && !meet) return "meet";
  const asked = Array.isArray(body.only) ? body.only.filter((x): x is string => typeof x === "string") : [];
  const only = [...new Set(asked)];
  // Only a narrower door than the community's own: a product that does not
  // open the community cannot open one of its events.
  if (only.some((p) => !config.access.includes(p))) return "only";
  return { title, about, start, minutes, tz, cap, where, link, meet, only };
}

/**
 * Counts one more change by the creator, and says whether it is allowed.
 * The count is read only in its exact shape (CX-123 rule 24): a reply that
 * is missing, cut short or of another shape throws UnknownReplyError, so
 * nothing is changed and the studio says something went wrong (the route's
 * "server_error"), never that there were too many changes.
 */
export async function withinEventWrites(id: string): Promise<boolean> {
  const replies = repliesFor(await redisPipeline([
    ["SET", writesKey(id), "0", "EX", 3_600, "NX"],
    ["INCR", writesKey(id)],
  ]), 2);
  const count = replies && (replies[0] === "OK" || replies[0] === null) ? countOf(replies[1]) : null;
  if (count === null || count < 1) throw new UnknownReplyError("a count of changes to live events");
  return count <= EVENT_WRITES_PER_HOUR;
}

/** Where the reminders for an event stand in the queue: one entry per moment, for this start. */
function queueEntries(community: string, handle: string, event: CommunityEvent, now: number): (string | number)[] {
  const out: (string | number)[] = [];
  const plan = (mark: "24" | "1" | "p", at: number) => {
    if (at > now) out.push(at, `${community}|${handle}|${event.id}|${mark}|${event.start}`);
  };
  plan("24", event.start - DAY);
  plan("1", event.start - HOUR);
  plan("p", event.start - JOIN_EARLY_MS);
  return out;
}

export type CreateResult = { ok: true; event: CommunityEvent } | { ok: false; reason: "full" };

/**
 * The slot an event and everyone coming to it is counted in, in the store's
 * data room (lib/store-data.ts): its record, its place in the calendar, its
 * three reminders in the queue, the words it is found by, and each place
 * taken (RSVP_BYTES: 96 until a place's value carried its attempt mark, 17 bytes more, ":" and 16 hex; Codex V on
 * #2992).
 */
const EVENT_SLOT = (event: string) => `cm:e:${event}`;
export const RSVP_BYTES = 113;
function eventBytes(event: CommunityEvent): number {
  return dataBytes([JSON.stringify(event)], 5) + indexBytes([event.title, event.about]);
}

/**
 * Lets the oldest events that are over leave the calendar, `need` of them, and answers how many left (rules 24 and 30;
 * Claude 5 on #3845, 6908545844). Each entry is read exactly: one whose event answered exactly nil leaves the index
 * with its keys (an orphan a half-run pipeline left behind); one that is not an event id leaves the index only; one
 * in an unknown shape stays and is not counted. A prune that could not make the room never lets a new event in, so
 * the index never passes MAX_KEPT_EVENTS and no member's erasure is held by it.
 */
async function pruneOldest(id: string, need: number, now: number, room: DataStore): Promise<number> {
  const listed = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", indexKey(id), "-inf", now - LONGEST_MS, "LIMIT", 0, need]]), 1)?.[0]);
  if (!listed) return 0;
  let left = 0;
  const strays = listed.filter((e) => !ITEM_ID.test(e));
  if (strays.length) left += countOf(repliesFor(await redisPipeline([["ZREM", indexKey(id), ...strays]]), 1)?.[0]) ?? 0;
  const ids = listed.filter((e) => ITEM_ID.test(e));
  if (!ids.length) return left;
  const replies = repliesFor(await redisPipeline(ids.map((e) => ["GET", eventKey(id, e)])), ids.length);
  if (!replies) return left;
  for (let i = 0; i < ids.length; i++) {
    const event = replies[i] === null ? ids[i] : parseEvent(replies[i])?.id === ids[i] ? ids[i] : null;
    if (event && (await forgetEventId(id, event, room))) left++;
  }
  return left;
}

/**
 * Puts a new event on the calendar, with its room, and plans its reminders.
 * Refused past MAX_UPCOMING_EVENTS coming up; past MAX_KEPT_EVENTS kept, the
 * oldest that is over is let go to make room.
 */
export async function createEvent(store: Store, input: EventInput, now = Date.now()): Promise<CreateResult> {
  const id = store.community?.id as string;
  if ((await upcomingCount(id, now)) >= MAX_UPCOMING_EVENTS) return { ok: false, reason: "full" };
  // Read exactly (rule 24; Claude 5 on #3845): an unreadable count is unknown, so nothing is made, never an event past the cap.
  const kept = countOf(repliesFor(await redisPipeline([["ZCARD", indexKey(id)]]), 1)?.[0]);
  if (kept === null) throw new UnknownReplyError("the events a community keeps");
  if (kept >= MAX_KEPT_EVENTS) {
    if ((await pruneOldest(id, kept - MAX_KEPT_EVENTS + 1, now, store)) < kept - MAX_KEPT_EVENTS + 1) return { ok: false, reason: "full" };
  }
  const event: CommunityEvent = {
    id: newItemId(),
    ...input,
    link: input.where === "link" ? input.link : "",
    meet: input.where === "meet" ? input.meet : null,
    room: newVideoRoom(),
    replay: null,
    cancelled: false,
    post: "",
    at: Math.floor(now / 1000),
    moves: 0,
    v: 1,
  };
  const entries = queueEntries(id, store.handle, event, now);
  // Its room first (DataRoomError when it does not fit): nothing is written without it.
  await needData(store, [{ slot: EVENT_SLOT(event.id), bytes: eventBytes(event), set: true }]);
  await redisPipeline([
    ["SET", eventKey(id, event.id), JSON.stringify(event)],
    ["ZADD", indexKey(id), event.start, event.id],
    ...(entries.length ? [["ZADD", EVENT_QUEUE, ...entries]] : []),
  ]);
  // Findable from the search box as soon as it exists. Never allowed to stop
  // an event being made.
  await indexEvent(id, event).catch(() => {});
  return { ok: true, event };
}

export type ChangeResult =
  | { ok: true; event: CommunityEvent; before: CommunityEvent; moved: boolean }
  | { ok: false; reason: "gone" | "busy" | "cancelled" | "started" | "over" | "early" };

/**
 * Changes an event, under its lock, so two tabs of the studio saving at once
 * never write back each other's old copy. `change` gets the event as it is
 * now and answers the next one, or a reason to refuse.
 */
async function changeEvent(
  store: Store,
  eventId: string,
  change: (event: CommunityEvent) => CommunityEvent | "cancelled" | "started" | "over" | "early",
  now = Date.now(),
): Promise<ChangeResult> {
  const id = store.community?.id as string;
  try {
    return await withLock(lockKey(id, eventId), 20, 5_000, async (held) => {
      const before = await readEvent(id, eventId);
      if (!before) return { ok: false as const, reason: "gone" as const };
      const next = change(before);
      if (typeof next === "string") return { ok: false as const, reason: next };
      const moved = next.start !== before.start || next.minutes !== before.minutes;
      const event = moved ? { ...next, moves: before.moves + 1 } : next;
      // What it grows by takes room first; what it shrinks by is given back after.
      const grown = eventBytes(event) - eventBytes(before);
      if (grown > 0) await needData(store, [{ slot: EVENT_SLOT(eventId), bytes: grown }]);
      if (!(await setIfHeld(held, eventKey(id, eventId), JSON.stringify(event)))) {
        if (grown > 0) await giveData(store, [{ slot: EVENT_SLOT(eventId), bytes: grown }]);
        return { ok: false as const, reason: "busy" as const };
      }
      if (grown < 0) await giveData(store, [{ slot: EVENT_SLOT(eventId), bytes: -grown }]);
      if (moved) {
        const entries = queueEntries(id, store.handle, event, now);
        await redisPipeline([
          ["ZADD", indexKey(id), event.start, event.id],
          ...(entries.length ? [["ZADD", EVENT_QUEUE, ...entries]] : []),
        ]);
      }
      // Its title and its description can change without it moving an inch,
      // so the index is rewritten on every change rather than only on a move.
      await indexEvent(id, event).catch(() => {});
      return { ok: true as const, event, before, moved };
    });
  } catch (error) {
    if (error instanceof LockBusyError) return { ok: false, reason: "busy" };
    throw error;
  }
}

/**
 * The creator's edit: everything, the time included. An event that has
 * started can still be renamed and described, and have its link or cap
 * changed, but not be moved.
 */
export async function editEvent(store: Store, eventId: string, input: EventInput, now = Date.now()): Promise<ChangeResult> {
  return changeEvent(store, eventId, (event) => {
    if (event.cancelled) return "cancelled";
    if (isOver(event, now)) return "over";
    const moving = input.start !== event.start || input.minutes !== event.minutes;
    if (moving && event.start <= now) return "started";
    const narrowed = input.only.length !== event.only.length || input.only.some((p) => !event.only.includes(p));
    return {
      ...event,
      title: input.title,
      about: input.about,
      start: moving ? input.start : event.start,
      minutes: moving ? input.minutes : event.minutes,
      tz: input.tz,
      cap: input.cap,
      where: input.where,
      link: input.where === "link" ? input.link : event.link,
      meet: input.where === "meet" ? input.meet : null,
      only: input.only,
      v: narrowed ? event.v + 1 : event.v,
    };
  }, now);
}

/** Calls it off. Kept, labelled cancelled, and emailed once to everyone coming. */
export async function cancelEvent(store: Store, eventId: string, now = Date.now()): Promise<ChangeResult> {
  return changeEvent(store, eventId, (event) => {
    if (event.cancelled) return "cancelled";
    if (isOver(event, now)) return "over";
    return { ...event, cancelled: true };
  }, now);
}

/** The recording, after it is over: a YouTube, Vimeo or Loom address, or none. */
export async function setReplay(store: Store, eventId: string, replay: Video | null, now = Date.now()): Promise<ChangeResult> {
  return changeEvent(store, eventId, (event) => {
    if (event.cancelled) return "cancelled";
    if (event.start > now) return "early";
    return { ...event, replay };
  }, now);
}

/** Notes the feed post that announced it. */
export async function setEventPost(store: Store, eventId: string, post: string): Promise<void> {
  await changeEvent(store, eventId, (event) => ({ ...event, post }));
}

/** Reads a replay address; null when it is not one of the three players. */
export function readReplay(raw: unknown): Video | null {
  return typeof raw === "string" ? readVideo(raw) : null;
}

async function forgetEvent(id: string, event: CommunityEvent, room: DataStore): Promise<void> {
  await forgetEventId(id, event.id, room);
}

/** An event's keys and its place in the calendar let go; true only when the ZREM answered exactly that it left. */
async function forgetEventId(id: string, event: string, room: DataStore): Promise<boolean> {
  const replies = repliesFor(await redisPipeline([
    ["DEL", eventKey(id, event), rsvpKey(id, event), countKey(id, event)],
    ["ZREM", indexKey(id), event],
  ]), 2);
  await unindexEvent(id, event).catch(() => {});
  await giveData(room, [{ slot: EVENT_SLOT(event), bytes: 0, set: true }]);
  return countOf(replies?.[1]) === 1;
}

/** Takes an event away for good: only one that is cancelled or over, so nobody coming is left without word. */
export async function deleteEvent(store: Store, eventId: string, now = Date.now()): Promise<"deleted" | "gone" | "upcoming"> {
  const id = store.community?.id as string;
  const event = await readEvent(id, eventId);
  if (!event) return "gone";
  if (!event.cancelled && !isOver(event, now)) return "upcoming";
  await forgetEvent(id, event, store);
  return "deleted";
}

// ------------------------------------------------------------------ who may come

/**
 * Whether somebody the community let in may come to this event: the creator
 * always; a member when the event is for everyone, or when their address
 * holds one of its products — among those that still open the community.
 *
 * "unknown" when what they hold could not be read (CX-123 rule 24; the
 * pre-review of 9 November 2026, P4): never let in on it, and never told the
 * event is not for them. Answered from the one reading the community's doors
 * share (holdingsOf), or the viewer's own, so a page of twenty events asks
 * Stripe once. `strict`, for deciding who a reminder goes to
 * (lib/community-event-mail.ts), keeps its own answer: one not had throws.
 */
export async function mayAttend(
  store: Store,
  config: CommunityConfig,
  event: CommunityEvent,
  viewer: { owner: boolean; email: string; holdings?: Holdings | null; pay?: () => Promise<boolean> },
  options: { strict: true },
): Promise<boolean>;
export async function mayAttend(
  store: Store,
  config: CommunityConfig,
  event: CommunityEvent,
  viewer: { owner: boolean; email: string; holdings?: Holdings | null; pay?: () => Promise<boolean> },
  options?: { strict?: false },
): Promise<Ticket>;
export async function mayAttend(
  store: Store,
  config: CommunityConfig,
  event: CommunityEvent,
  viewer: { owner: boolean; email: string; holdings?: Holdings | null; pay?: () => Promise<boolean> },
  options: { strict?: boolean } = {},
): Promise<Ticket> {
  if (viewer.owner) return true;
  if (!event.only.length) return true;
  const ids = event.only.filter((p) => config.access.includes(p));
  if (!ids.length) return false;
  const id = store.community?.id as string;
  if (options.strict) return holdsAnyOf(store, ids, viewer.email, accessKey(id, event.id, viewer.email), `${config.v}.${event.v}`, options);
  // The event's own key when the shared reading ran out of refund questions for its products (doorAnswer).
  const holdings = viewer.holdings ?? (await holdingsOf(store, config, viewer.email));
  return doorAnswer(store, holdings, ids, viewer.email, accessKey(id, event.id, viewer.email), `${config.v}.${event.v}`, viewer.pay);
}

export type JoinWindow = {
  /** The way in is showing now. */
  open: boolean;
  opensAt: number;
  closesAt: number;
};

/** When the way in shows: JOIN_EARLY_MINUTES before the start, until the end. Never for a cancelled event. */
export function joinWindow(event: CommunityEvent, now = Date.now()): JoinWindow {
  const opensAt = event.start - JOIN_EARLY_MS;
  const closesAt = eventEnd(event);
  return { open: !event.cancelled && now >= opensAt && now < closesAt, opensAt, closesAt };
}

/**
 * Where to join, as it is written into the page: the room, or the creator's
 * link, or none. For a Google Meet or Zoom event, `meeting` is the link its
 * record says was given (lib/event-meetings.ts) — the meeting's own, or the
 * private room when it could not be made — and the room when there is none.
 */
export function wayIn(event: CommunityEvent, meeting: string | null = null): string | null {
  if (event.where === "link") return event.link || null;
  if (event.where === "meet") return meeting || event.room || null;
  return event.room || null;
}

/**
 * The way in, for this viewer, now, or null: only while the door is open,
 * only to somebody who may come, and for an event with a cap only to those
 * who took a place. The creator sees it whenever the event is not over, to
 * open the room first.
 */
export function wayInFor(
  event: CommunityEvent,
  who: { owner: boolean; mayAttend: boolean; going: boolean },
  now = Date.now(),
  meeting: string | null = null,
): string | null {
  if (event.cancelled || isOver(event, now)) return null;
  if (who.owner) return wayIn(event, meeting);
  if (!who.mayAttend || !joinWindow(event, now).open) return null;
  if (event.cap > 0 && !who.going) return null;
  return wayIn(event, meeting);
}

// ------------------------------------------------------------------ places

export type RsvpResult = "added" | "already" | "full" | "closed";

/**
 * Takes a place for a member. The member is written down and the list's
 * length read in the same trip; a list longer than the cap takes them back
 * out. Two people pressing for the last place at once: both are written, at
 * least one of them reads a list one too long and is taken out again, and
 * the list never stays above the cap. Nothing is counted apart from the list
 * itself, so a request that dies halfway cannot leave a count that says
 * "full" when it is not.
 */
/**
 * A place's value is "seconds:attempt": when it was taken, and a random mark of the request that wrote it. A place
 * taken back (an unknown answer, a list over the cap) is deleted only while it still holds that request's own mark,
 * so a concurrent request's place for the same member is never deleted (Codex V on #2992). One EVAL, as the HDEL was.
 */
export const RELEASE_RSVP = `-- marktmorgen:event-rsvp-release:v1
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then return redis.call('HDEL', KEYS[1], ARGV[1]) end
return 0`;
/**
 * Takes a place only while this address was not just erased from the store, in the same Redis step as the write
 * (Codex L, L-20261120-1245): an RSVP that passed its first checks before the person's erasure cannot write them back after the
 * eraser ran, since erasePerson writes the store's one-way erasure print before any eraser.
 * KEYS: the event's RSVP hash and the store's erased-address hash. ARGV: member key, one-way erasure print, mark, for
 * how many seconds an erasure still counts. The print stays for good; an erasure that is over stops nobody who joined again.
 * Returns {-1, 0} when erased that recently, {-2, 0} when the print is not whole seconds (nothing written in either), or
 * {HSETNX, HLEN}; malformed/lost replies are unknown and keep no unconfirmed place.
 * Billed 1 + 3 on the healthy path, and 1 more (TIME) for a member who has a print. MemoryRedis runs and counts the same calls.
 */
export const KEEP_RSVP_IF_NOT_ERASED = `-- marktmorgen:event-rsvp-add:v2
local at = redis.call('HGET', KEYS[2], ARGV[2])
if at then
  if not string.match(at, '^%d+$') then return {-2, 0} end
  if tonumber(at) >= tonumber(redis.call('TIME')[1]) - tonumber(ARGV[4]) then return {-1, 0} end
end
local added = redis.call('HSETNX', KEYS[1], ARGV[1], ARGV[3])
return {added, redis.call('HLEN', KEYS[1])}`;

/** The store's stable list id, the member's address and when the request began, for the erasure fence of an RSVP write. */
export type RsvpErasureGuard = { listId: string; email: string; startedAt?: number };
/**
 * Deletes this request's own place, never another request's for the same member. True only when it deleted it now: the
 * room is given back only then, since a deletion in between (a cancel) gave it back already. An unknown reply keeps
 * the room taken, never given back twice.
 */
async function releaseOwnRsvp(list: string, member: string, mark: string): Promise<boolean> {
  return repliesFor(await redisPipeline([["EVAL", RELEASE_RSVP, 1, list, member, mark]]), 1)?.[0] === 1;
}
/** When a place was taken, from its value: plain seconds (before the attempt mark) or "seconds:attempt". */
export function rsvpSeconds(value: unknown): number {
  return Number(String(value ?? "").split(":", 1)[0]) || 0;
}

export async function rsvp(
  id: string,
  event: CommunityEvent,
  member: string,
  room: DataStore,
  now = Date.now(),
  guard?: RsvpErasureGuard,
): Promise<RsvpResult> {
  if (event.cancelled || isOver(event, now)) return "closed";
  // Each answer read exactly (sweep app5, finding 2; CX-123 rules 24 and 30): an unknown one fails (the page says the
  // RSVP did not go through), never "already going", and never leaves somebody over the cap.
  const already = repliesFor(await redisPipeline([["HEXISTS", rsvpKey(id, event.id), member]]), 1)?.[0];
  if (already !== 0 && already !== 1) throw new UnknownReplyError("whether a member has a place");
  if (already === 1) return "already";
  // A place takes room first (DataRoomError when it does not fit), and gives it back when it is not kept.
  await needData(room, [{ slot: EVENT_SLOT(event.id), bytes: RSVP_BYTES }], now);
  const mark = `${Math.floor(now / 1000)}:${randomBytes(8).toString("hex")}`;
  // With the guard, the erasure print is read in the same step as the write (KEEP_RSVP_IF_NOT_ERASED).
  const gate = guard && fencedBy({ listId: guard.listId, emails: [guard.email], ranSeconds: (Date.now() - (guard.startedAt ?? Date.now())) / 1000 });
  const outer = gate
    ? repliesFor(
        await redisPipeline([
          ["EVAL", KEEP_RSVP_IF_NOT_ERASED, 2, rsvpKey(id, event.id), gate.key, member, gate.print, mark, gate.seconds],
        ]),
        1,
      )
    : repliesFor(
        await redisPipeline([
          ["HSETNX", rsvpKey(id, event.id), member, mark],
          ["HLEN", rsvpKey(id, event.id)],
        ]),
        2,
      );
  const replies = guard ? (outer ? repliesFor(outer[0], 2) : null) : outer;
  const added = replies?.[0];
  const length = countOf(replies?.[1]);
  if (added === -1 || added === -2) {
    // Just erased from the store, or a print that does not read: nothing was written, and the room taken for it is given back.
    await giveData(room, [{ slot: EVENT_SLOT(event.id), bytes: RSVP_BYTES }], now);
    if (added === -2) throw new UnknownReplyError("whether a member was just deleted");
    return "closed";
  }
  if (added === 0) {
    await giveData(room, [{ slot: EVENT_SLOT(event.id), bytes: RSVP_BYTES }], now);
    return "already";
  }
  if (added !== 1 || length === null) {
    // Whether the place was written, or how many now hold one, is unknown: it is taken back, never kept over the cap,
    // and only if it is this request's own (another request's place for the same member is kept). Its room is given
    // back only when this deleted it.
    if (await releaseOwnRsvp(rsvpKey(id, event.id), member, mark)) await giveData(room, [{ slot: EVENT_SLOT(event.id), bytes: RSVP_BYTES }], now);
    throw new UnknownReplyError("a place taken at an event");
  }
  if (event.cap > 0 && length > event.cap) {
    // Given back only when this took the place away: a deletion of the member in between gave it back already.
    if (await releaseOwnRsvp(rsvpKey(id, event.id), member, mark)) await giveData(room, [{ slot: EVENT_SLOT(event.id), bytes: RSVP_BYTES }], now);
    return "full";
  }
  return "added";
}

/** Gives a place back. Safe to press twice. */
export async function cancelRsvp(id: string, event: CommunityEvent, member: string, room: DataStore): Promise<boolean> {
  const [removed] = await redisPipeline([["HDEL", rsvpKey(id, event.id), member]]);
  if (Number(removed) === 1) await giveData(room, [{ slot: EVENT_SLOT(event.id), bytes: RSVP_BYTES }]);
  return Number(removed) === 1;
}

/**
 * How many are coming to an event, and whether this member is; null where it could not be read.
 * Each is read exactly and on its own (sweep app5, finding 2; CX-123 rules 24 and 30): a count in another shape is
 * unknown, never "nobody is coming" with places left, and the member's own place is read apart from the count, so an
 * unknown count never hides a place they hold nor withholds the way in, and an unknown place is never "not going".
 */
export type RsvpNumbers = { going: number | null; mine: boolean | null };

/** How many are coming to each event, and whether this member is, each null when unknown; an unreachable Redis is all unknown. */
export async function rsvpNumbers(id: string, events: CommunityEvent[], member: string | null): Promise<Map<string, RsvpNumbers>> {
  const out = new Map<string, RsvpNumbers>();
  if (!events.length) return out;
  const commands = events.flatMap((e) => [["HLEN", rsvpKey(id, e.id)], ["HEXISTS", rsvpKey(id, e.id), member ?? "-"]]);
  const rows = repliesFor(
    await redisPipeline(commands).catch((error: unknown) => {
      console.error("reading an event's places failed", error);
      return null;
    }),
    commands.length,
  );
  events.forEach((e, i) => {
    const there = rows?.[i * 2 + 1];
    out.set(e.id, { going: countOf(rows?.[i * 2]), mine: there === 1 ? true : there === 0 ? false : null });
  });
  return out;
}

/** The most pages of who is coming one read takes (a thousand asked for a page). */
const RSVP_PAGES = 200;

/**
 * Everyone coming, as member keys with when they said so (seconds), a page of Redis's at a time.
 *
 * Everyone or not at all (rules 24 and 30, review of #2921): a page that does not read, or a walk not at its end
 * after RSVP_PAGES before `limit` is reached, throws UnknownReplyError, never fewer people coming. A reminder, move
 * or cancellation is then not sent to a short list as if it were everyone (lib/community-event-mail.ts, startJob).
 */
export async function rsvpList(id: string, eventId: string, limit = 100_000): Promise<{ key: string; at: number }[]> {
  // By member: HSCAN may hand the same field back twice during a walk, and a person coming is one person, counted
  // once and emailed once (a send's readers must not repeat, lib/community-event-mail.ts recipientBatch). The latest
  // reading of the field is kept.
  const seen = new Map<string, number>();
  let cursor = "0";
  for (let page = 0; ; page += 1) {
    if (page >= RSVP_PAGES) throw new UnknownReplyError(`an event's HSCAN, not at its end after ${RSVP_PAGES} pages,`);
    const read = scanPage(await redisPipeline([["HSCAN", rsvpKey(id, eventId), cursor, "COUNT", 1000]]));
    // A hash answers field and value: an odd page is not one.
    if (!read || read.items.length % 2 !== 0) throw new UnknownReplyError("an event's HSCAN");
    const flat = read.items;
    for (let i = 0; i + 1 < flat.length; i += 2) seen.set(flat[i], rsvpSeconds(flat[i + 1]));
    cursor = read.next;
    if (cursor === "0" || seen.size >= limit) break;
  }
  return [...seen]
    .slice(0, limit)
    .map(([key, at]) => ({ key, at }))
    .sort((a, b) => a.at - b.at || a.key.localeCompare(b.key));
}

/**
 * Which of these members are still coming, asked when an email to them goes out, read exactly (rules 24 and 30): one
 * is not coming only when its field answered exactly nil. A reply lost, cut short or in another shape, or a field that
 * is not a string, throws UnknownReplyError: a list that did not read is not a list of nobody coming.
 */
export async function stillGoing(id: string, eventId: string, members: string[]): Promise<Set<string>> {
  if (!members.length) return new Set();
  const replies = repliesFor(await redisPipeline([["HMGET", rsvpKey(id, eventId), ...members]]), 1);
  const rows = replies && repliesFor(replies[0], members.length);
  if (!rows || rows.some((row) => row !== null && typeof row !== "string")) throw new UnknownReplyError("who is coming to an event");
  return new Set(members.filter((_, i) => rows[i] !== null));
}

// ------------------------------------------------------------------ words and files

/** Where an event is read, on the address that always works. */
export function eventAddress(store: Pick<Store, "handle">, eventId: string): string {
  return `${SITE_URL}/@${store.handle}/community/events/${eventId}`;
}

/** "Tuesday, October 6, 6:00 PM (EDT)" in the event's own time zone. */
export function eventTime(event: Pick<CommunityEvent, "start" | "tz">): string {
  return `${readableTime(event.start, event.tz)} (${zoneName(event.start, event.tz)})`;
}

/** "Tuesday, October 6 at 3:00 PM (EDT)", in the event's zone and the store's language. */
export function eventTimeIn(store: Pick<Store, "language">, event: Pick<CommunityEvent, "start" | "tz">): string {
  const locale = LANGUAGES[store.language].locale;
  return `${readableTime(event.start, event.tz, locale)} (${zoneName(event.start, event.tz, locale)})`;
}

/** Its length, as people say it: "45 minutes", "1 hour", "1 h 30 min", in the store's language. */
export function lengthIn(store: Pick<Store, "language">, minutes: number): string {
  const w = communityWords(store.language);
  if (minutes < 60) return w.lengthMinutes(minutes);
  if (minutes % 60 === 0) return w.lengthHours(minutes / 60);
  return w.lengthHoursMinutes(Math.floor(minutes / 60), minutes % 60);
}

/** The date and time fields the studio's form starts from, for an event. */
export function eventFields(event: Pick<CommunityEvent, "start" | "tz">): { date: string; time: string } {
  const p = partsIn(event.start, event.tz);
  const two = (n: number) => String(n).padStart(2, "0");
  return { date: `${p.year}-${two(p.month)}-${two(p.day)}`, time: `${two(p.hour)}:${two(p.minute)}` };
}

/** "Starts in 3 days", "Starts in 40 minutes", "On now", "Ended". */
export function eventWhenWords(event: CommunityEvent, now = Date.now()): string {
  if (event.cancelled) return "Canceled";
  if (isOver(event, now)) return "Ended";
  if (event.start <= now) return "On now";
  const ms = event.start - now;
  if (ms < HOUR) {
    const m = Math.max(1, Math.round(ms / 60_000));
    return `Starts in ${m} ${m === 1 ? "minute" : "minutes"}`;
  }
  if (ms < DAY) {
    const h = Math.round(ms / HOUR);
    return `Starts in ${h} ${h === 1 ? "hour" : "hours"}`;
  }
  const d = Math.round(ms / DAY);
  return `Starts in ${d} ${d === 1 ? "day" : "days"}`;
}

/** Its length, as people say it: "45 minutes", "1 hour", "1 h 30 min". */
export function lengthWords(minutes: number): string {
  if (minutes < 60) return `${minutes} minutes`;
  if (minutes % 60 === 0) return `${minutes / 60} ${minutes === 60 ? "hour" : "hours"}`;
  return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/**
 * The calendar file for an event: the page to join from, never the room —
 * the page asks who is opening it, a calendar cannot. Same UID for every
 * version, and a sequence that goes up with each move, so a calendar that
 * imports it again moves the event rather than adding a second one. Its
 * words are the store's language (lib/buyer-words/event-file.ts).
 */
export function eventIcs(store: Pick<Store, "handle" | "name" | "language">, event: CommunityEvent, communityName: string): string {
  const page = eventAddress(store, event.id);
  const w = eventFileWords(store.language);
  const description = [
    event.about,
    "",
    w.joinFrom(page),
    w.wayIn(JOIN_EARLY_MINUTES),
  ].join("\n").trim();
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Marktmorgen//Community events//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${createHash("sha256").update(`event|${event.id}`).digest("hex").slice(0, 32)}@marktmorgen.com`,
    `DTSTAMP:${icsTime(Date.now())}`,
    `SEQUENCE:${event.moves + (event.cancelled ? 1 : 0)}`,
    `DTSTART:${icsTime(event.start)}`,
    `DTEND:${icsTime(eventEnd(event))}`,
    `SUMMARY:${icsText(`${event.title} (${communityName})`)}`,
    `DESCRIPTION:${icsText(description)}`,
    `LOCATION:${icsText(page)}`,
    `URL:${page}`,
    `STATUS:${event.cancelled ? "CANCELLED" : "CONFIRMED"}`,
    ...(event.cancelled
      ? []
      : ["BEGIN:VALARM", "TRIGGER:-PT15M", "ACTION:DISPLAY", `DESCRIPTION:${icsText(w.alarm(event.title, 15))}`, "END:VALARM"]),
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

/** The words for the feed post that announces an event, with the link to it, in the store's language. */
export function announcementText(store: Pick<Store, "handle" | "language">, event: CommunityEvent): { title: string; text: string } {
  const about = event.about.length > 600 ? `${event.about.slice(0, 600).replace(/\s+\S*$/, "")}…` : event.about;
  const w = eventFileWords(store.language);
  // A length that already ends in a period ("1 Std. 30 Min.") takes no second one.
  const length = lengthIn(store, event.minutes);
  return {
    title: cleanLine(w.liveTitle(event.title), 120),
    text: [
      `${eventTimeIn(store, event)}, ${length}${length.endsWith(".") ? "" : "."}`,
      about,
      w.rsvpJoin(eventAddress(store, event.id)),
    ].filter(Boolean).join("\n\n"),
  };
}

/**
 * Takes one member off every live event of the community they said they
 * were coming to, and forgets each event's answer about whether they may
 * come in (lib/community-erasure.ts).
 */
export async function forgetRsvpsPerson(id: string, who: string, email: string, room?: DataStore): Promise<number> {
  if (!isRedisConfigured()) return 0;
  // Each reply in its own exact shape (CX-123 rule 24): an unknown event list
  // is not "no events", and an unknown HDEL or DEL is not "nothing removed",
  // so the member's deletion is never reported done on it.
  const what = "a member's RSVPs forgotten";
  // At most one more than the cap is read (a bounded read; Claude 5 on #3845). Past MAX_KEPT_EVENTS (two events made at
  // once, each counting before its ZADD; Claude 5 on #2957), a cut would leave out the newest events with the member's
  // answers still kept; eventCount pays for MAX_KEPT_EVENTS at most, so the deletion is never reported done on it.
  const listed = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", indexKey(id), "-inf", "+inf", "LIMIT", 0, MAX_KEPT_EVENTS + 1]]), 1)?.[0]);
  if (!listed) throw new UnknownReplyError(what);
  if (listed.length > MAX_KEPT_EVENTS) throw new UnknownReplyError(what);
  const events = listed;
  if (!events.length) return 0;
  const replies = repliesFor(await redisPipeline([...events.map((e) => ["HDEL", rsvpKey(id, e), who]), ["DEL", ...events.map((e) => accessKey(id, e, email))]]), events.length + 1);
  if (!replies) throw new UnknownReplyError(what);
  const counts = replies.map(countOf);
  if (counts.some((n) => n === null)) throw new UnknownReplyError(what);
  // Each place's room comes back only where this deletion removed it (an exact 1), as cancelRsvp gives it.
  const gone = events.filter((_, i) => counts[i] === 1);
  if (room && gone.length) await giveData(room, gone.map((e) => ({ slot: EVENT_SLOT(e), bytes: RSVP_BYTES })));
  return (counts.slice(0, events.length) as number[]).reduce((sum, n) => sum + n, 0);
}

/** The live events one member said they are coming to, and when they said it, for the copy of their data (619 [SZ3]). Only reads. */
export async function rsvpsOf(id: string, who: string): Promise<{ event: string; at: number }[]> {
  if (!isRedisConfigured()) return [];
  // Read exactly (CX-123 rule 24, Claude 6 on #2957): a reply in another shape is not "no RSVPs" or "at 0", so the
  // copy of their data says it could not be read instead of coming out without them.
  const what = "a member's RSVPs";
  const listed = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", indexKey(id), "-inf", "+inf"]]), 1)?.[0]);
  if (!listed) throw new UnknownReplyError(what);
  // Past MAX_KEPT_EVENTS, a cut would leave the newest events out of the copy (Claude 5 on #2957): it says it could
  // not be read instead.
  if (listed.length > MAX_KEPT_EVENTS) throw new UnknownReplyError(what);
  const events = listed;
  if (!events.length) return [];
  const replies = repliesFor(await redisPipeline(events.map((e) => ["HGET", rsvpKey(id, e), who])), events.length);
  if (!replies) throw new UnknownReplyError(what);
  return events.flatMap((event, i) => {
    const reply = replies[i];
    if (reply === null) return [];
    // Written as whole seconds (HSETNX above), with the attempt mark since #2992 ("seconds:attempt", RELEASE_RSVP).
    if (typeof reply !== "string" || !/^\d{1,15}(:[0-9a-f]{16})?$/.test(reply)) throw new UnknownReplyError(what);
    return [{ event, at: rsvpSeconds(reply) }];
  });
}

/** How many live events the community keeps: what deleting a member goes through (lib/community-erasure.ts), and what the walk of its archive reads (lib/community-walk.ts). */
export async function eventCount(id: string): Promise<number> {
  // Read exactly (rule 24; Claude 4 nuvem R): an unknown count throws, and the erasure answers "unavailable" instead
  // of paying for fewer units than it goes through.
  return eventCountExact(id);
}
