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
 *   nl:watch:opened:<folder>        when a lesson video of theirs last opened
 *
 * Read by the hour, and only where somebody is watching. A lesson page that
 * frames a video says so (opened), which puts the store in line to be read
 * ten minutes on and every hour after, until nothing of its has been opened
 * for longer than a player's token lasts. A store nobody watches is never
 * asked about.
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
import { folderOwnerKey, storeKeysOf } from "@/lib/delivery";
import { WINDOW_ID, allowanceWindow, calendarWindow } from "@/lib/allowance-window";
import { ERASING_KEY, storeFolder, storeRef } from "@/lib/store";
import { storeForRefExactly } from "@/lib/store-exact";
import { storeLiveFence } from "@/lib/store-live-cache";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { textCountOf } from "@/lib/redis-count";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { PLAYER_SECONDS, isStreamConfigured, streamWatched } from "@/lib/stream";
import { MEASURE_EVERY_MS, MEASURE_SOON_MS } from "@/lib/watch-rules";

const lastKey = (folder: string) => `nl:watch:last:${folder}`;
const secondsKey = (folder: string, month: string) => `nl:watch:sec:${folder}:${month}`;
const foldersKey = (month: string) => `nl:watch:folders:${month}`;
const openedKey = (folder: string) => `nl:watch:opened:${folder}`;
const DUE = "nl:watch:due";
/**
 * The stores whose data the walk is deleting, by their owner key: BATCH_KEY of lib/closed-store-data.ts, which reaches
 * this file through the courses. A store is in it before its record goes and until its last key is gone.
 */
const DELETING = "nl:closed:batch";

/**
 * Applies one measurement only while the store identity resolved before the
 * video-service request is still live, by the rule of lib/live-fence.ts: its id key still names this store or, for a
 * store kept from before ids (sid "", ARGV[1] empty; Claude 6's MEDIUM on #4888), its owner record is still there and
 * is this store's by its statsId (ARGV[3], empty when it has none: then the record being there is all that can be
 * asked), and KEYS[2] is the erasing index with its field in ARGV[2]. A deletion removes the record and the id key first,
 * so neither a stale service answer nor a stale due snapshot can recreate usage after it. For a folder with no store
 * under the address it is noted with (scopeOfFolder), KEYS[1] is that note, which a deletion takes too, and KEYS[2] the
 * stores being deleted (DELETING), where such a store stays until all its keys are gone. KEYS[3..] the keys written; then each write as its command, its key's place
 * in KEYS, how many words follow, and the words, as they were given: no number changes its form. 1 written, 0 not live,
 * -1 a record that does not read.
 */
export const WATCH_WRITE_IF_LIVE = `-- marktmorgen:watch-write-live:v1
local held = redis.call('GET', KEYS[1])
local live = held and held == ARGV[1]
if held and ARGV[1] == '' then
  local ok, record = pcall(cjson.decode, held)
  if not ok or type(record) ~= 'table' then return -1 end
  live = ARGV[3] == '' or record['statsId'] == ARGV[3]
end
if not live or redis.call('HEXISTS', KEYS[2], ARGV[2]) == 1 then return 0 end
local at = 4
while at <= #ARGV do
  local words = tonumber(ARGV[at + 2])
  redis.call(ARGV[at], KEYS[tonumber(ARGV[at + 1])], unpack(ARGV, at + 3, at + 2 + words))
  at = at + 3 + words
end
return 1`;
/** The words of one HDEL at most: Redis's Lua hands a call about 8,000 values, and a store's videos can be more. */
const WATCH_FORGET_AT_ONCE = 1_000;
/** WATCH_WRITE_IF_LIVE for these writes, every key it writes declared. */
function watchWriteCommand(live: WatchLive, writes: (string | number)[][]): (string | number)[] {
  const keys = [...new Set(writes.map((write) => String(write[1])))];
  return ["EVAL", WATCH_WRITE_IF_LIVE, 2 + keys.length, live.key, live.index, ...keys, live.match, live.field, live.statsId,
    ...writes.flatMap(([op, key, ...words]) => [op, 3 + keys.indexOf(String(key)), words.length, ...words])];
}
/**
 * What a reading sends more than it did with plain writes, at its most: whose the folder is and that store, asked on
 * every reading and not only when something was watched, one more look when there is none under that address, and the
 * EVAL with its two guard reads (tests/watch-legacy-store-fence.test.ts measures each kind of reading).
 */
export const WATCH_WRITE_FENCE_EXTRA_COMMANDS = 6;
/** A billing window can touch parts of 32 UTC days, with at most one scheduled read an hour. */
export const WATCH_MEASURE_RUNS_PER_WINDOW = 32 * 24;

/** A month's figures are kept long enough to be billed, asked about and answered for. */
const KEEP_SECONDS = 400 * 24 * 60 * 60;
/** After a lesson was last opened, how long its store goes on being read: a token's life, and an hour over. */
const WATCHING_FOR_MS = (PLAYER_SECONDS + 3600) * 1000;
/** A reading that failed is made again this soon. */
const AGAIN_MS = 15 * 60 * 1000;

const FOLDER_PATTERN = /^[0-9a-f]{32}$/;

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
      ["SET", openedKey(folder), String(now), "EX", 7 * 24 * 60 * 60],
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
type WatchLive = { key: string; match: string; index: string; field: string; statsId: string };
type WatchScope = { window: string; live?: WatchLive };

async function scopeOfFolder(folder: string, now: number): Promise<WatchScope | null> {
  try {
    const [key] = await storeKeysOf([folder]);
    const store = key ? await storeForRefExactly(key) : "none";
    // An owner mapping whose store does not read is unknown, not an orphan.
    if (store === "unknown") return null;
    if (store !== "none") {
      const ref = storeRef(store);
      if ((await storeFolder(ref)) !== folder) return null;
      const window = allowanceWindow(store, now)?.id;
      if (!window) return null;
      const fence = await storeLiveFence(store);
      // A store kept from before ids has no id key: an empty match tells the script to read its record (statsId "" is a
      // store with an id, null one from before ids with none).
      return { window, live: { key: fence.live, match: fence.statsId === "" ? ref : "", index: ERASING_KEY, field: fence.field, statsId: fence.statsId ?? "" } };
    }
    // Read exactly as no store under the address the folder is noted with: its owner moved to another sign-in address
    // and the videos stayed in this folder, or the store was deleted. The first goes on being counted, by the calendar
    // month as before. The second is among the stores being deleted (DELETING) until the note is gone with the rest,
    // so it writes nothing.
    if (key) return { window: calendarWindow(now).id, live: { key: folderOwnerKey(folder), match: key, index: DELETING, field: key, statsId: "" } };
    // No note: one that was never made, or one that a deletion still under way has taken already. Then the folder is
    // among that store's ids, and it is read again once the deletion is over, which takes it off the line.
    const deleting = stringList(repliesFor(await redisPipeline([["HGETALL", DELETING]]), 1)?.[0]);
    if (!deleting || deleting.some((entry) => entry.includes(folder))) return null;
  } catch (error) {
    console.error("could not read whose video was watched; measured again soon", error);
    return null;
  }
  return { window: calendarWindow(now).id };
}

/**
 * Reads one store at the video service and adds what was watched since the
 * reading before. Answers the seconds added; null when the service, or the
 * last totals kept here, or whose store it is, could not be read, and then
 * nothing was changed.
 */
type MeasureResult = { added: number; live: boolean };

async function measureOne(folder: string, now: number): Promise<MeasureResult | null> {
  if (!isRedisConfigured() || !FOLDER_PATTERN.test(folder)) return { added: 0, live: true };
  // Resolve before the provider call. If erasure starts while that call is in
  // flight, the atomic write below observes the missing id or erasing field.
  const scope = await scopeOfFolder(folder, now);
  if (scope === null) return null;
  const videos = await streamWatched(folder);
  if (videos === null) return null;

  // Each video's last total, only in its exact shape (audit SG2, CX-123 rule
  // 24). A total read as 0 would count the whole video again, so a reply
  // that is not a list of text fields and values measures nothing this
  // round: null, read again soon, as when the service could not be read.
  const flat = stringList(repliesFor(await redisPipeline([["HGETALL", lastKey(folder)]]), 1)?.[0]);
  if (flat === null || flat.length % 2 !== 0) return null;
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
    if (video.seconds > (before ?? 0)) added += video.seconds - (before ?? 0);
    if (before === undefined || video.seconds !== before) writes.push(["HSET", lastKey(folder), video.id, video.seconds]);
  }
  // A video that is gone is forgotten, so this does not grow for ever.
  const gone = [...last.keys(), ...resync].filter((id) => !there.has(id));
  for (let i = 0; i < gone.length; i += WATCH_FORGET_AT_ONCE) writes.push(["HDEL", lastKey(folder), ...gone.slice(i, i + WATCH_FORGET_AT_ONCE)]);

  if (added > 0) {
    // Added to the store's window (lib/allowance-window.ts), where its video
    // stops; the line of stores is kept by the calendar month.
    const month = calendarWindow(now).id;
    writes.push(
      ["INCRBY", secondsKey(folder, scope.window), added],
      ["EXPIRE", secondsKey(folder, scope.window), KEEP_SECONDS],
      ["SADD", foldersKey(month), folder],
      ["EXPIRE", foldersKey(month), KEEP_SECONDS],
    );
  }
  if (writes.length) {
    if (!scope.live) await redisPipeline(writes);
    else {
      const read = repliesFor(await redisPipeline([watchWriteCommand(scope.live, writes)]), 1);
      const kept = read ? countOf(read[0]) : null;
      if (kept === 0) {
        // Gone, unless whose it is changed while the service answered (its owner moved to another address): then what
        // was watched is still to be counted, so it is read again soon.
        const live = (await scopeOfFolder(folder, now))?.live;
        return live && live.key === scope.live.key && live.match === scope.live.match ? { added: 0, live: false } : null;
      }
      if (kept !== 1) return null;
    }
  }
  // A folder that no address is noted for remains the historical, deliberate calendar-window case, with no fence.
  // Only one whose fence was refused is an erased stale snapshot.
  return { added, live: true };
}

export async function measure(folder: string, now = Date.now()): Promise<number | null> {
  const result = await measureOne(folder, now);
  return result?.added ?? null;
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
    const measured = await measureOne(folder, now);
    if (measured === null) {
      // A retry updates only a member still queued; an erasure may have removed it during the read (Codex P on #4888).
      await redisPipeline([["ZADD", DUE, "XX", now + AGAIN_MS, folder]]);
      continue;
    }
    if (!measured.live) {
      // Erasure may have removed the due member before this stale snapshot
      // reached the service. Never put it back from an old opened marker.
      await redisPipeline([["ZREM", DUE, folder]]);
      continue;
    }
    const added = measured.added;
    counts.read += 1;
    counts.seconds += added;
    // No key: no lesson of theirs opened for a week. A reply of any other
    // shape is unknown, and keeps the store in line rather than letting
    // its watching go unread (audit SG2, CX-123 rule 24).
    const openedAt = textCountOf(repliesFor(await redisPipeline([["GET", openedKey(folder)]]), 1)?.[0]);
    const still = openedAt === null || (openedAt !== "absent" && now - openedAt < WATCHING_FOR_MS);
    // Read once more after the last token has run out, and then left alone
    // until a lesson is opened again.
    // XX: only a member still queued is moved on, so an erasure during this pass is never undone (Codex P on #4888).
    await redisPipeline([still ? ["ZADD", DUE, "XX", now + MEASURE_EVERY_MS, folder] : ["ZREM", DUE, folder]]);
  }
  return counts;
}
