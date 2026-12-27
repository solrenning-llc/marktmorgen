/**
 * How long a store's lesson videos were watched this month.
 *
 * lib/watch-rules.ts says why this is the measure a plan covers and a bill
 * is made from. This file keeps it.
 *
 * The video service counts, for every video, the seconds it has been watched
 * since it was put there (lib/stream.ts, streamWatched). That is a running
 * total and not a month's, so what is kept here is the last total seen for
 * each video, and each reading adds what a video grew by since the one
 * before to the month it is read in:
 *
 *   nl:watch:last:<folder>          each video's total when last read
 *   nl:watch:sec:<folder>:<month>   seconds watched, added up, that month
 *   nl:watch:folders:<month>        the stores that had any, that month
 *   nl:watch:due                    which stores to read, and when
 *   nl:watch:opened:<folder>        when a lesson video of theirs last got a token
 *   nl:watch:hold:<folder>          the time player tokens still out may be watched for
 *   nl:watch:anon:<folder>:<month>  the seconds watched that month counted against anonymous previews
 *
 * Read by the hour, and only where somebody is watching. A press of Play
 * that gets a token says so (the opened mark, written with its hold), which
 * puts the store in line to be read ten minutes on and every hour after,
 * until no token of its was signed for longer than a player's token can last
 * and an hour (WATCHING_FOR_MS). A store nobody watches is never asked about.
 *
 * What this errs toward. A video that is deleted takes with it whatever was
 * watched since its last reading, at most an hour's worth: never counted,
 * never charged. A total that goes down, which the service does not do, adds
 * nothing. A reading that fails adds nothing and is made again. Every one of
 * those is in the creator's favor, which is the way round a figure that is
 * billed from has to err.
 *
 * So does the player's own count, as it was seen on the live library on
 * October 7, 2026. A lesson played once from start to end, 24 seconds, was
 * counted as 24 seconds, and this file read the service's total to the
 * second. A sitting that began where the viewer had stopped the time
 * before, a second from the end, and then played the video three times
 * over, was counted as 10: the player stops counting once a video has
 * reached its end. What it counts is watching, never more than there was.
 *
 * A reading belongs to the month it is made in, so the last hour of a month
 * can land in the next. It is still counted once.
 */
import { storeKeysOf } from "@/lib/delivery";
import { WINDOW_ID, allowanceWindow, calendarWindow } from "@/lib/allowance-window";
import { storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { textCountOf } from "@/lib/redis-count";
import { UnknownReplyError, repliesFor, stringList } from "@/lib/redis-reply";
import { PLAYER_SECONDS, isStreamConfigured, streamWatched } from "@/lib/stream";
import { HOLD_MIN_SECONDS, HOLD_SETTLE_MS, HOLD_UNITS_MOST, HOLD_UNIT_SECONDS, MEASURE_EVERY_MS, MEASURE_SOON_MS, PREVIEW_KEEP_BPS } from "@/lib/watch-rules";
import { randomBytes } from "node:crypto";

const lastKey = (folder: string) => `nl:watch:last:${folder}`;
const secondsKey = (folder: string, month: string) => `nl:watch:sec:${folder}:${month}`;
const foldersKey = (month: string) => `nl:watch:folders:${month}`;
const openedKey = (folder: string) => `nl:watch:opened:${folder}`;
const holdKey = (folder: string) => `nl:watch:hold:${folder}`;
const anonKey = (folder: string, month: string) => `nl:watch:anon:${folder}:${month}`;
const DUE = "nl:watch:due";

/** A month's figures are kept long enough to be billed, asked about and answered for. */
const KEEP_SECONDS = 400 * 24 * 60 * 60;
/**
 * After a lesson's token was last signed, how long its store goes on being read: the longest a token is ever good
 * for, and an hour over. Whether the service stops a video already playing when its token runs out is not known
 * (tests/plan-cost-registry.ts, line "video"), so watching past a shorter token is read too.
 */
const WATCHING_FOR_MS = (PLAYER_SECONDS + 3600) * 1000;
/** How long the opened mark is kept: past WATCHING_FOR_MS, so its absence means no token for that long. */
const OPENED_KEEP_SECONDS = 7 * 24 * 60 * 60;
/** How long a window's anonymous seconds are kept: past the longest window (31 days), refreshed as they grow. */
const ANON_KEEP_SECONDS = 40 * 24 * 60 * 60;
/** A reading that failed is made again this soon. */
const AGAIN_MS = 15 * 60 * 1000;

const FOLDER_PATTERN = /^[0-9a-f]{32}$/;
/** A unit held for an anonymous preview names its video by its id's first eight characters: two alike count both. */
const previewUnit = (video: string) => `p:${video.slice(0, 8)}:`;
/** In the ms of a preview's unit, whose end is a whole second: that its token is not signed yet, or the seconds counted of it (measure). */
const UNSIGNED = 999;
const unsigned = (score: number) => score % 1000 > HOLD_UNIT_SECONDS;
/** What of a preview's unit was not counted yet: all of it while its token is not signed. */
const previewLeft = (score: number) => HOLD_UNIT_SECONDS - (unsigned(score) ? 0 : score % 1000);

/** The units held, each with its end; null when one could not be read in its exact shape. */
function unitsOf(reply: unknown): { unit: string; score: number; took: number }[] | null {
  const flat = stringList(reply);
  if (flat === null) return null;
  const units = flat.flatMap((unit, i) => (i % 2 ? [] : [{ unit, score: textCountOf(flat[i + 1]), took: 0 }]));
  return units.every((held): held is typeof held & { score: number } => typeof held.score === "number") ? units : null;
}

/**
 * A lesson video of this store was just framed for somebody. Puts the store
 * in line to be read, if it is not in line already.
 *
 * Never throws: a line that cannot be written must not cost a student the
 * lesson they opened.
 */
export async function opened(folder: string, now = Date.now()): Promise<void> {
  if (!isRedisConfigured() || !FOLDER_PATTERN.test(folder)) return;
  try {
    await redisPipeline([
      ["SET", openedKey(folder), String(now), "EX", OPENED_KEEP_SECONDS],
      // NX: a store already in line keeps its place.
      ["ZADD", DUE, "NX", now + MEASURE_SOON_MS, folder],
    ]);
  } catch (error) {
    console.error("could not put a store in line to be measured", error);
  }
}

/**
 * The seconds of video a store's students watched in a month ("2026-10");
 * this month by default. Throws (UnknownReplyError, or the database's own
 * error) when the count cannot be read in its exact shape: an unknown month
 * is never 0 seconds (audit SG2, CX-123 rule 24). The hourly job's loop over
 * stores catches it and leaves that store for the next round.
 */
export async function watchedIn(folder: string, month = calendarWindow().id): Promise<number> {
  if (!isRedisConfigured() || !folder) return 0;
  const seconds = textCountOf(repliesFor(await redisPipeline([["GET", secondsKey(folder, month)]]), 1)?.[0]);
  if (seconds === null) throw new UnknownReplyError("a month's video seconds");
  // No key is the meter's way of saying nothing was watched that month yet.
  return seconds === "absent" ? 0 : seconds;
}

/** Admission reads must distinguish an acknowledged unused month from a failed
 * lookup. The watchedIn reader (the hourly job's notices, billing history)
 * throws on a failed lookup and is never permission to issue a limited
 * playback token; this one answers null instead.
 * A missing monthly key is the existing meter's representation of no recorded
 * usage; this reader does not prove meter freshness or protect against key loss.
 */
export async function watchedForAdmission(folder: string, month = calendarWindow().id): Promise<number | null> {
  if (!isRedisConfigured() || !FOLDER_PATTERN.test(folder) || !WINDOW_ID.test(month)) return null;
  try {
    const results = await redisPipeline([["GET", secondsKey(folder, month)]]);
    if (results.length !== 1) return null;
    const raw = results[0];
    if (raw === null) return 0;
    if (typeof raw !== "string" && typeof raw !== "number") return null;
    if (typeof raw === "string" && !/^(0|[1-9][0-9]*)$/.test(raw)) return null;
    const seconds = Number(raw);
    return Number.isSafeInteger(seconds) && seconds >= 0 ? seconds : null;
  } catch { return null; }
}

/**
 * The plan's hours are a ceiling. The meter above is read after the watching, and a player token cannot be taken back
 * once signed (lib/stream.ts): so before one is signed, the time it lets anyone watch is held against the window's room.
 *
 * Held in units of HOLD_UNIT_SECONDS, one sorted-set member a unit, scored with the second its token runs out. The
 * room is the plan's seconds, less those measured, less every unit still held. The hourly reading (measure) lets a
 * unit go HOLD_SETTLE_MS after it ran out: what was watched is in the service's total by then, the rest goes back.
 *
 * What a hold answers (holdPlayback): the seconds the token may be good for; "paused" when what was measured leaves
 * less than HOLD_MIN_SECONDS; `busy` when tokens still out hold the room, with the moment the time they do not use is
 * back by; "kept" when an anonymous preview would take the window below PREVIEW_KEEP_BPS of what it has left; null
 * when anything could not be read.
 */
export type HoldAnswer = number | "paused" | "kept" | { busy: number } | null;

/**
 * Holds up to `wanted` seconds of playback for a token about to be signed, in the store's window `month`, against
 * `limit` seconds, and answers a HoldAnswer. `previewOf` is the video of an anonymous preview: PREVIEW_KEEP_BPS of
 * what is left stays for the store's students, and what previews hold and what was watched under earlier ones
 * (measure) is at most the rest of `limit` over the window.
 *
 * The units are added and counted first and what does not fit is taken back, so two presses at once can only both
 * fall short, never both get in. The measured figure is read after them, and the reading adds what was watched before
 * it lets units go: however the two interleave, a unit's time is in the count, in the figure, or in both.
 *
 * Anything that could not be read or written for certain signs nothing, and what may have been written stays held
 * until a reading, so the store is put in line for one; a hold nobody reads would keep the room for good.
 */
export async function holdPlayback(folder: string, month: string, limit: number, wanted: number, now = Date.now(), previewOf: string | null = null): Promise<HoldAnswer> {
  if (!isRedisConfigured() || !FOLDER_PATTERN.test(folder) || !WINDOW_ID.test(month)) return null;
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(wanted) || wanted < HOLD_MIN_SECONDS) return null;
  if (previewOf !== null && !/^[0-9a-f]{8}/.test(previewOf)) return null;
  const units = Math.min(Math.ceil(wanted / HOLD_UNIT_SECONDS), Math.floor(PLAYER_SECONDS / HOLD_UNIT_SECONDS), HOLD_UNITS_MOST);
  const asked = Math.min(wanted, units * HOLD_UNIT_SECONDS);
  const anonymous = previewOf !== null;
  const second = Math.ceil(now / 1000) * 1000, runsOut = second + asked * 1000;
  const mark = randomBytes(6).toString("hex");
  const slots = Array.from({ length: units }, (_, i) => `${anonymous ? previewUnit(previewOf) : ""}${mark}:${i}`);
  // In line to be read whenever a unit may stay held, an answer lost or unreadable included. NX: a place in line stays.
  const join = ["ZADD", DUE, "NX", now + MEASURE_SOON_MS, folder];
  const unread = () => redisPipeline([join]).then(() => null, () => null);
  let replies: unknown[];
  try {
    // Added and counted first, the measured figure read last (see above).
    replies = await redisPipeline([
      ["ZADD", holdKey(folder), ...slots.flatMap((slot) => [anonymous ? runsOut + UNSIGNED : runsOut, slot])],
      ...(anonymous ? [["ZRANGE", holdKey(folder), 0, -1, "WITHSCORES"], ["GET", anonKey(folder, month)]] : [["ZCARD", holdKey(folder)]]),
      ["GET", secondsKey(folder, month)],
    ]);
  } catch (error) {
    console.error("could not hold a lesson video's playback; no player", error);
    return unread();
  }
  if (!Array.isArray(replies) || replies.length !== (anonymous ? 4 : 3)) return unread();
  const added = replies[0];
  const held = anonymous ? unitsOf(replies[1]) : [];
  const count = anonymous ? held?.length : replies[1];
  const anonBefore = anonymous ? textCountOf(replies[2]) : "absent";
  const measured = textCountOf(replies[replies.length - 1]);
  if (measured === null || held === null || anonBefore === null || added !== units || typeof count !== "number" || !Number.isSafeInteger(count) || count < units) return unread();
  const used = measured === "absent" ? 0 : measured;
  // What this window has left by what was measured, and what other tokens still out leave of it, their units whole.
  const left = limit - used;
  const free = left - (count - units) * HOLD_UNIT_SECONDS;
  // What this opening may take: an anonymous preview leaves its share to the store's students.
  const previews = held.reduce((sum, { unit, score }) => sum + (unit.startsWith("p:") ? previewLeft(score) : 0), 0);
  const anonRoom = Math.floor((limit * (10_000 - PREVIEW_KEEP_BPS)) / 10_000) - (anonBefore === "absent" ? 0 : anonBefore) - (previews - units * HOLD_UNIT_SECONDS);
  const open = anonymous ? Math.min(anonRoom, free - Math.ceil((Math.max(0, left) * PREVIEW_KEEP_BPS) / 10_000)) : free;
  const granted = open >= HOLD_MIN_SECONDS ? Math.min(asked, open) : 0;
  const keep = Math.ceil(granted / HOLD_UNIT_SECONDS);
  const back = slots.slice(keep);
  const writes: (string | number)[][] = [];
  const write = (command: (string | number)[]) => writes.push(command) - 1;
  const backAt = back.length ? write(["ZREM", holdKey(folder), ...back]) : -1;
  // A part grant's units run out with its token, not with the time first asked for, so they go back on time. A
  // preview's are marked as signed: until then a reading counts nothing of them, so nothing it wrote is lost here.
  const rescore = keep > 0 && (anonymous || granted < asked);
  const movedAt = rescore ? write(["ZADD", holdKey(folder), "XX", ...slots.slice(0, keep).flatMap((slot) => [second + granted * 1000, slot])]) : -1;
  // A token about to be signed keeps the store in line for WATCHING_FOR_MS (measureDue), whatever its units.
  const openedAt = keep > 0 ? write(["SET", openedKey(folder), String(now), "EX", OPENED_KEEP_SECONDS]) : -1;
  // Refused because other tokens hold the room: when the earliest of them is read back.
  const busy = keep === 0 && left >= HOLD_MIN_SECONDS && free < HOLD_MIN_SECONDS;
  const joinAt = keep > 0 || busy ? write(join) : -1;
  if (busy) write(["ZRANGEBYSCORE", holdKey(folder), "-inf", "+inf", "WITHSCORES", "LIMIT", 0, 1]);
  let done: unknown[] = [];
  if (writes.length) {
    try {
      done = await redisPipeline(writes);
    } catch (error) {
      console.error("could not give back a lesson video's held playback, or put its store in line; held until a reading", error);
      return unread();
    }
    // Units not taken back or moved for certain stay held; no token without the opened mark and its store in line.
    if (!Array.isArray(done) || done.length !== writes.length || (backAt >= 0 && done[backAt] !== back.length)) return unread();
    if ((movedAt >= 0 && !Number.isSafeInteger(done[movedAt])) || (openedAt >= 0 && done[openedAt] !== "OK") || (joinAt >= 0 && done[joinAt] !== 0 && done[joinAt] !== 1)) return unread();
  }
  if (keep > 0) return granted;
  if (left < HOLD_MIN_SECONDS) return "paused";
  if (!busy) return "kept";
  // Nothing taken: tokens still out hold the rest for now. The earliest's end, read in its exact shape, or unknown.
  const first = stringList(done[done.length - 1]);
  const ends = first !== null && first.length === 2 ? textCountOf(first[1]) : null;
  if (typeof ends !== "number") return null;
  return { busy: ends + HOLD_SETTLE_MS + MEASURE_EVERY_MS + MEASURE_SOON_MS };
}

/** The stores whose video was watched at all in a month. */
export async function watchedFolders(month = calendarWindow().id): Promise<string[]> {
  if (!isRedisConfigured()) return [];
  // Read exactly (rule 24; Claude 3 ykH on #5466, issue #4145): a reply in another shape is unknown, never "no store
  // watched any video", which would settle nobody and tell nobody while the usage watch answered ok.
  const list = stringList(repliesFor(await redisPipeline([["SMEMBERS", foldersKey(month)]]), 1)?.[0]);
  if (!list) throw new UnknownReplyError("the stores whose video was watched in a month");
  return list.filter((f) => FOLDER_PATTERN.test(f)).sort();
}

/**
 * The window a folder's store counts its video in: the store's own window
 * (its billing month when it pays, the calendar month when it does not), the
 * calendar month when the folder is known to belong to no store (watching
 * that happened is counted somewhere, never nowhere). Null when whose it is
 * could not be read, or when the store pays and its window is unknown (CX-123
 * rule 24): the calendar month then would put the seconds where the store's
 * own window, which the video admission reads, never sees them.
 */
async function windowOfFolder(folder: string, now: number): Promise<string | null> {
  try {
    const [key] = await storeKeysOf([folder]);
    const store = key ? await storeForEmail(key) : null;
    if (store && (await storeFolder(storeRef(store))) === folder) return allowanceWindow(store, now)?.id ?? null;
  } catch (error) {
    console.error("could not read whose video was watched; measured again soon", error);
    return null;
  }
  return calendarWindow(now).id;
}

/**
 * Reads one store at the video service and adds what was watched since the
 * reading before. Answers the seconds added; null when the service, or the
 * last totals kept here, or whose store it is, could not be read, and then
 * nothing was changed.
 */
export async function measure(folder: string, now = Date.now()): Promise<number | null> {
  if (!isRedisConfigured() || !FOLDER_PATTERN.test(folder)) return 0;
  const videos = await streamWatched(folder);
  if (videos === null) return null;

  // Each video's last total, only in its exact shape (audit SG2, CX-123 rule
  // 24). A total read as 0 would count the whole video again, so a reply
  // that is not a list of text fields and values measures nothing this
  // round: null, read again soon, as when the service could not be read.
  const read = repliesFor(await redisPipeline([["HGETALL", lastKey(folder)], ["ZRANGE", holdKey(folder), 0, -1, "WITHSCORES"]]), 2);
  const flat = stringList(read?.[0]);
  const units = unitsOf(read?.[1]);
  if (flat === null || flat.length % 2 !== 0 || units === null) return null;
  const last = new Map<string, number>();
  // A well-formed reply can still hold one entry that is not a whole number
  // ("12.5", an old format, a deleted video's). It is persisted and never
  // expires, so refusing the whole store on it would stop the metering for
  // good (review 1 of SG2 L8). That entry alone is dropped: its previous
  // total is not known, so nothing is added for it this round (never counted
  // from 0) and it is rewritten with the current total below, or let go with
  // the videos that are gone. At most one interval of one video goes uncounted.
  const resync = new Set<string>();
  for (let i = 0; i < flat.length; i += 2) {
    const seconds = textCountOf(flat[i + 1]);
    if (typeof seconds === "number") last.set(flat[i], seconds);
    else resync.add(flat[i]);
  }
  if (resync.size) console.error(`a store's last watch totals held ${resync.size} malformed entr${resync.size === 1 ? "y" : "ies"}; resynced without counting them (watch ${folder})`);

  let added = 0;
  // What a video grew by while a preview of it was held, at most what was held, counts against the previews' share: the
  // service does not say who watched. Each unit keeps, in its score, what of it was counted (previewLeft).
  let previewed = 0;
  const writes: (string | number)[][] = [];
  const there = new Set<string>();
  for (const video of videos) {
    there.add(video.id);
    if (resync.has(video.id)) {
      writes.push(["HSET", lastKey(folder), video.id, video.seconds]);
      continue;
    }
    const before = last.get(video.id);
    // A video seen for the first time was put there since the reading before
    // (or before any reading was made): all of its watching is new.
    if (video.seconds > (before ?? 0)) {
      const grew = video.seconds - (before ?? 0);
      added += grew;
      let rest = grew;
      for (const held of units.filter(({ unit, score }) => unit.startsWith(previewUnit(video.id)) && !unsigned(score))) {
        const took = Math.min(rest, previewLeft(held.score + held.took));
        held.took += took;
        previewed += took;
        rest -= took;
      }
    }
    if (before === undefined || video.seconds !== before) writes.push(["HSET", lastKey(folder), video.id, video.seconds]);
  }
  // A video that is gone is forgotten, so this does not grow for ever.
  const gone = [...last.keys(), ...resync].filter((id) => !there.has(id));
  if (gone.length) writes.push(["HDEL", lastKey(folder), ...gone]);

  if (added > 0) {
    // Added to the store's window (lib/allowance-window.ts), where its video
    // stops; the line of stores is kept by the calendar month.
    const window = await windowOfFolder(folder, now);
    // Unknown: nothing is written, the last totals included, so the next
    // reading adds this growth to the right window, once.
    if (window === null) return null;
    const month = calendarWindow(now).id;
    writes.push(
      ["INCRBY", secondsKey(folder, window), added],
      ["EXPIRE", secondsKey(folder, window), KEEP_SECONDS],
      ["SADD", foldersKey(month), folder],
      ["EXPIRE", foldersKey(month), KEEP_SECONDS],
    );
    if (previewed > 0) writes.push(["INCRBY", anonKey(folder, window), previewed], ["EXPIRE", anonKey(folder, window), ANON_KEEP_SECONDS]);
    // Only units still held (XX), under the same names: what a hold gives back meanwhile is not put there again.
    if (previewed > 0) writes.push(["ZADD", holdKey(folder), "XX", ...units.flatMap(({ unit, score, took }) => (took > 0 ? [score + took, unit] : []))]);
  }
  // Units of tokens that ran out a reading's interval ago are in the service's total now: given back after what was
  // watched is added (holdPlayback), so a hold that interleaves never sees them gone before it.
  writes.push(["ZREMRANGEBYSCORE", holdKey(folder), "-inf", now - HOLD_SETTLE_MS]);
  if (writes.length) await redisPipeline(writes);
  return added;
}

/**
 * The hourly reading, run from the five-minute video job: reads each store
 * that is due, the longest-waiting first. Stops at `deadline`; what is left
 * is still due, and is first in line next time. Throws UnknownReplyError
 * when the line itself cannot be read: never "nobody due".
 */
export async function measureDue(deadline: number, now = Date.now()): Promise<{ read: number; seconds: number }> {
  const counts = { read: 0, seconds: 0 };
  if (!isRedisConfigured() || !isStreamConfigured()) return counts;
  // Read exactly (CX-123 rule 24; audit R24, finding 7.3): a list of strings, [] when nobody is due. A reply of any
  // other shape is unknown and throws, so the video job answers 500 rather than "nothing to measure": the stores stay
  // in line and the next run reads them, so the watching reaches the window the video admission reads.
  const due = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", DUE, 0, now, "LIMIT", 0, 60]]), 1)?.[0]);
  if (!due) throw new UnknownReplyError("the stores due to have their video measured");
  for (const folder of due) {
    if (Date.now() > deadline) return counts;
    const added = await measure(folder, now);
    if (added === null) {
      await redisPipeline([["ZADD", DUE, now + AGAIN_MS, folder]]);
      continue;
    }
    counts.read += 1;
    counts.seconds += added;
    // No key: no lesson of theirs opened for a week. A reply of any other
    // shape is unknown, and keeps the store in line rather than letting
    // its watching go unread (audit SG2, CX-123 rule 24). Read too while time is held: only a reading gives it back.
    const [openedReply, heldReply] = repliesFor(await redisPipeline([["GET", openedKey(folder)], ["ZCARD", holdKey(folder)]]), 2) ?? [];
    const openedAt = textCountOf(openedReply);
    const held = textCountOf(heldReply);
    const still = openedAt === null || (openedAt !== "absent" && now - openedAt < WATCHING_FOR_MS) || held === null || (held !== "absent" && held > 0);
    // Read once more after the last token has run out, and then left alone
    // until a lesson is opened again.
    if (still) await redisPipeline([["ZADD", DUE, now + MEASURE_EVERY_MS, folder]]);
    // A press that held time since, while the store was still in line, joined nothing: looked at once it is out.
    else if ((await redisPipeline([["ZREM", DUE, folder], ["ZCARD", holdKey(folder)]]))[1] !== 0) await redisPipeline([["ZADD", DUE, "NX", now + MEASURE_SOON_MS, folder]]);
  }
  return counts;
}
