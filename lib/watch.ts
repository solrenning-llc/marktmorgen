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
 * Read by the hour, and only where somebody is watching. A lesson page that
 * frames a video says so (opened), and so does a hold (holdPlayback, which no
 * page asks for yet), in the step that makes it. Either puts the store in line
 * to be read ten minutes on and every hour after, until no token of its was
 * signed for longer than a player's token can last and an hour
 * (WATCHING_FOR_MS). A store nobody watches is never asked about.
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
import { STREAM_ID_PATTERN } from "@/lib/stream-rules";
import { HOLD_MIN_SECONDS, HOLD_SETTLE_MS, MEASURE_EVERY_MS, MEASURE_SOON_MS, PREVIEW_KEEP_BPS } from "@/lib/watch-rules";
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
 * The time a player token may be used for is held against the window's room before it is signed: a token cannot be
 * taken back (lib/stream.ts), and the meter above is read after the watching.
 *
 * What a hold bounds: the seconds of tokens out at once, with what was measured, never pass the plan's hours. What it
 * does not (lib/free-course-video-rules.ts, freePlayerGrant, says the same of a free student's): one signed address
 * opened on several devices, a player that goes on after its token ran out, and one that plays faster than the clock
 * watch more than was held. The next reading counts it, and the window then has that much less.
 *
 * One sorted set a store, a member a token, scored with the moment it runs out: `s:<mark>:<seconds>`, or for an
 * anonymous preview `p:<video>:<mark>:<seconds>:<of them, counted as watched>`. The hourly reading (measure) lets it
 * go HOLD_SETTLE_MS after that: what was watched is in the service's total by then, and the rest goes back.
 *
 * WATCH_HOLD reads the room and holds in it in one step, so nothing is held that was not granted, and two presses at
 * once are given one room between them. WATCH_READ adds what was watched, counts the previews' part of it and lets go
 * of what ran out in one step, every figure read before the first is written: all of it, or none. WATCH_LEAVE takes a
 * store out of the line only while nothing is held and no press came since its mark was read.
 *
 * The service says how long a video was watched, not by whom. So a video's growth is counted as its previews' first, as
 * far as they held it, also when it was a student who watched that video meanwhile: the previews can come to their own
 * figure early, and never pass it, and the students' part is never made less by it.
 */
export const WATCH_HOLD = `-- marktmorgen:watch-hold:v1
local function whole(v)
  if not v then return 0 end
  if #v > 15 or v ~= '0' and not string.match(v, '^[1-9]%d*$') then return nil end
  return tonumber(v)
end
local limit, wanted, least, now = tonumber(ARGV[1]), tonumber(ARGV[2]), tonumber(ARGV[3]), tonumber(ARGV[4])
local used = whole(redis.call('GET', KEYS[2]))
if not used then return {'unread'} end
local units = redis.call('ZRANGE', KEYS[1], 0, -1, 'WITHSCORES')
local held, previews = 0, 0
for i = 1, #units, 2 do
  local seconds, counted = string.match(units[i], '^s:%x+:(%d+)$'), nil
  if not seconds then
    seconds, counted = string.match(units[i], '^p:[%x%-]+:%x+:(%d+):(%d+)$')
    if not seconds then return {'unread'} end
    previews = previews + tonumber(seconds) - tonumber(counted)
  end
  held = held + tonumber(seconds)
end
local left = limit - used
local free = left - held
local open = free
local member = 's:' .. ARGV[8] .. ':'
local spent = false
if ARGV[9] ~= '' then
  local watched = whole(redis.call('GET', KEYS[5]))
  if not watched then return {'unread'} end
  local kept = math.ceil(math.max(0, left) * tonumber(ARGV[10]) / 10000)
  local most = math.floor(limit * (10000 - tonumber(ARGV[10])) / 10000)
  open = math.min(most - watched - previews, free - kept)
  spent = math.min(most - watched, left - kept) < least
  member = 'p:' .. ARGV[9] .. ':' .. ARGV[8] .. ':'
end
local granted = math.min(wanted, open)
if granted >= least then
  member = member .. string.format('%.0f', granted) .. (ARGV[9] ~= '' and ':0' or '')
  redis.call('ZADD', KEYS[4], 'NX', ARGV[6], ARGV[7])
  redis.call('ZADD', KEYS[1], string.format('%.0f', (math.ceil(now / 1000) + granted) * 1000), member)
  redis.call('SET', KEYS[3], ARGV[4], 'EX', ARGV[5])
  return {'play', granted}
end
if left < least then return {'paused'} end
if spent or free >= least then return {'kept'} end
redis.call('ZADD', KEYS[4], 'NX', ARGV[6], ARGV[7])
return {'busy', units[2]}`;

export const WATCH_READ = `-- marktmorgen:watch-read:v1
local function whole(v)
  if not v then return 0 end
  if #v > 15 or v ~= '0' and not string.match(v, '^[1-9]%d*$') then return nil end
  return tonumber(v)
end
local function each(command, key, list)
  for i = 1, #list, 1000 do redis.call(command, key, unpack(list, i, math.min(i + 999, #list))) end
end
local count = tonumber(ARGV[5])
local totals, grew, added = {}, {}, 0
for from = 1, count, 1000 do
  local ids = {}
  for i = from, math.min(from + 999, count) do ids[#ids + 1] = ARGV[1 + i * 5] end
  local now = redis.call('HMGET', KEYS[1], unpack(ids))
  for i = 1, #ids do
    local at = 1 + (from + i - 1) * 5
    local was = nil
    if ARGV[at + 1] == '1' then was = ARGV[at + 2] end
    if (now[i] or nil) ~= was then return 0 end
    totals[#totals + 1] = ids[i]
    totals[#totals + 1] = ARGV[at + 3]
    grew[ids[i]] = tonumber(ARGV[at + 4])
    added = added + grew[ids[i]]
  end
end
local gone = {}
for i = 6 + count * 5, #ARGV do gone[#gone + 1] = ARGV[i] end
if added > 0 then
  if not whole(redis.call('GET', KEYS[3])) or not whole(redis.call('GET', KEYS[4])) then return -1 end
  local units = redis.call('ZRANGE', KEYS[2], 0, -1, 'WITHSCORES')
  local before, after, previewed = {}, {}, 0
  for i = 1, #units, 2 do
    local name, video, seconds, counted = string.match(units[i], '^(p:([%x%-]+):%x+:(%d+):)(%d+)$')
    local took = video and math.min(grew[video] or 0, tonumber(seconds) - tonumber(counted)) or 0
    if took > 0 then
      grew[video] = grew[video] - took
      previewed = previewed + took
      before[#before + 1] = units[i]
      after[#after + 1] = units[i + 1]
      after[#after + 1] = name .. string.format('%.0f', tonumber(counted) + took)
    end
  end
  redis.call('SADD', KEYS[5], ARGV[4])
  redis.call('EXPIRE', KEYS[5], ARGV[2])
  redis.call('INCRBY', KEYS[3], string.format('%.0f', added))
  redis.call('EXPIRE', KEYS[3], ARGV[2])
  if previewed > 0 then
    redis.call('INCRBY', KEYS[4], string.format('%.0f', previewed))
    redis.call('EXPIRE', KEYS[4], ARGV[3])
    each('ZREM', KEYS[2], before)
    each('ZADD', KEYS[2], after)
  end
end
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', ARGV[1])
each('HSET', KEYS[1], totals)
each('HDEL', KEYS[1], gone)
return 1`;

export const WATCH_LEAVE = `-- marktmorgen:watch-leave:v1
if redis.call('ZCARD', KEYS[1]) > 0 or (redis.call('GET', KEYS[2]) or '') ~= ARGV[1] then
  redis.call('ZADD', KEYS[3], ARGV[2], ARGV[3])
  return 0
end
redis.call('ZREM', KEYS[3], ARGV[3])
return 1`;

/**
 * What a hold answers: the seconds the token may be good for; "paused" when what was measured leaves less than
 * HOLD_MIN_SECONDS; `busy` when tokens still out hold the room, with the moment the time they do not use is back by;
 * "kept" when an anonymous preview would take what is kept for the store's students; null when it is not known.
 */
export type HoldAnswer = number | "paused" | "kept" | { busy: number } | null;

/**
 * Holds up to `wanted` seconds of playback for a token about to be signed, in the store's window `month`, against
 * `limit` seconds. `previewOf` is the video of an anonymous preview: PREVIEW_KEEP_BPS of what is left stays for the
 * store's students, and what previews hold and what was watched under earlier ones is at most the rest of `limit`
 * over the window.
 *
 * Null signs nothing. When it is the answer that was lost, the time stays held until its token would have run out,
 * and the store was put in line, in the same step, for the reading that gives it back.
 */
export async function holdPlayback(folder: string, month: string, limit: number, wanted: number, now = Date.now(), previewOf: string | null = null): Promise<HoldAnswer> {
  if (!isRedisConfigured() || !FOLDER_PATTERN.test(folder) || !WINDOW_ID.test(month)) return null;
  if (!Number.isSafeInteger(limit) || limit < 0 || !Number.isSafeInteger(wanted) || wanted < HOLD_MIN_SECONDS) return null;
  if (previewOf !== null && !STREAM_ID_PATTERN.test(previewOf)) return null;
  let answer: unknown;
  try {
    answer = repliesFor(await redisPipeline([[
      "EVAL", WATCH_HOLD, 5, holdKey(folder), secondsKey(folder, month), openedKey(folder), DUE, anonKey(folder, month),
      limit, Math.min(wanted, PLAYER_SECONDS), HOLD_MIN_SECONDS, now, OPENED_KEEP_SECONDS, now + MEASURE_SOON_MS, folder,
      randomBytes(6).toString("hex"), previewOf ?? "", PREVIEW_KEEP_BPS,
    ]]), 1)?.[0];
  } catch (error) {
    console.error("could not hold a lesson video's playback; no player", error);
    return null;
  }
  const [what, figure] = repliesFor(answer, 2) ?? [repliesFor(answer, 1)?.[0], undefined];
  if (figure === undefined) return what === "paused" || what === "kept" ? what : null;
  const seconds = textCountOf(figure);
  if (typeof seconds !== "number") return null;
  if (what === "play") return seconds >= HOLD_MIN_SECONDS && seconds <= Math.min(wanted, PLAYER_SECONDS) ? seconds : null;
  return what === "busy" ? { busy: seconds + HOLD_SETTLE_MS + MEASURE_EVERY_MS + MEASURE_SOON_MS } : null;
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
  // As they are kept, to be written over only while they still are.
  const kept = new Map<string, string>();
  for (let i = 0; i < flat.length; i += 2) {
    kept.set(flat[i], flat[i + 1]);
    const seconds = textCountOf(flat[i + 1]);
    if (typeof seconds === "number") last.set(flat[i], seconds);
    else resync.add(flat[i]);
  }
  if (resync.size) console.error(`a store's last watch totals held ${resync.size} malformed entr${resync.size === 1 ? "y" : "ies"}; resynced without counting them (watch ${folder})`);

  let added = 0;
  // Each video whose total is written: its id, whether one was kept, that one as it was read, the new one and the growth.
  const totals: (string | number)[] = [];
  const there = new Set<string>();
  for (const video of videos) {
    there.add(video.id);
    const was = kept.get(video.id);
    // A video seen for the first time was put there since the reading before
    // (or before any reading was made): all of its watching is new. One whose last total was malformed adds nothing.
    const grew = resync.has(video.id) ? 0 : Math.max(0, video.seconds - (last.get(video.id) ?? 0));
    added += grew;
    if (was !== String(video.seconds)) totals.push(video.id, was === undefined ? 0 : 1, was ?? "", video.seconds, grew);
  }
  // A video that is gone is forgotten, so this does not grow for ever.
  const gone = [...kept.keys()].filter((id) => !there.has(id));

  let into: string[] = [];
  if (added > 0) {
    // Added to the store's window (lib/allowance-window.ts), where its video
    // stops; the line of stores is kept by the calendar month.
    const window = await windowOfFolder(folder, now);
    // Unknown: nothing is written, the last totals included, so the next
    // reading adds this growth to the right window, once.
    if (window === null) return null;
    into = [secondsKey(folder, window), anonKey(folder, window), foldersKey(calendarWindow(now).id)];
  }
  // In one step: all of it is written, or none (WATCH_READ). None when another reading moved a total meanwhile.
  const keys = [lastKey(folder), holdKey(folder), ...into];
  const done = repliesFor(await redisPipeline([["EVAL", WATCH_READ, keys.length, ...keys, now - HOLD_SETTLE_MS, KEEP_SECONDS, ANON_KEEP_SECONDS, folder, totals.length / 5, ...totals, ...gone]]), 1);
  return done?.[0] === 1 ? added : null;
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
    // its watching go unread (audit SG2, CX-123 rule 24).
    const openedAt = textCountOf(repliesFor(await redisPipeline([["GET", openedKey(folder)]]), 1)?.[0]);
    const still = openedAt === null || (openedAt !== "absent" && now - openedAt < WATCHING_FOR_MS);
    // Read once more after the last token has run out, and then left alone
    // until a lesson is opened again: in one step with a look for a press, or time held, since the mark was read.
    const next = now + MEASURE_EVERY_MS;
    await redisPipeline([still ? ["ZADD", DUE, next, folder] : ["EVAL", WATCH_LEAVE, 3, holdKey(folder), openedKey(folder), DUE, openedAt === "absent" ? "" : openedAt, next, folder]]);
  }
  return counts;
}
