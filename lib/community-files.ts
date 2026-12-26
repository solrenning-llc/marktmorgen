/**
 * The real file store behind lib/community-image.ts: Vercel Blob, private,
 * the same one product pictures and paid files live in. Kept apart from the
 * checks so they can be tried against a stand-in without a network.
 *
 * Since 18 October 2026 the pictures a community keeps have a figure
 * (lib/community-picture-rules.ts): each door given takes one place, at the
 * most a picture may weigh, before the picture can be sent; a picture taken
 * out of a post, a post deleted and a door never used (deleted a day on, by
 * the courses job) give it back.
 *
 *   nl:cimg:<hash of path>   who was given the door, for a day; once the picture is in a
 *                            post, a mark that it was taken, kept as long as the post keeps
 *                            it (taken from the store's data room with the post, PICTURE_MARK_BYTES)
 *   nl:cimg:n:<folder>       pictures the community keeps, doors not yet used included
 *   nl:cimg:doors            doors given and not yet used in a post, by when; and, as
 *                            ?<path>#<nonce>, a door whose note could not be confirmed
 */
import { createHash, randomBytes } from "node:crypto";
import { isProxy } from "node:util/types";
import { del, get, head } from "@/lib/blob";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import type { ImageStore } from "@/lib/community-image";
import { dataBytes } from "@/lib/store-data-rules";

async function firstBytes(path: string): Promise<Uint8Array | null> {
  const found = await get(path, { access: "private" });
  if (!found || found.statusCode !== 200 || !found.stream) return null;
  const reader = found.stream.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (length < 16) {
    const { done, value } = await reader.read();
    if (done || !value) break;
    chunks.push(value);
    length += value.length;
  }
  await reader.cancel().catch(() => {});
  const bytes = new Uint8Array(length);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.length;
  }
  return bytes;
}

export const blobImages: ImageStore = {
  async head(path) {
    const found = await head(path);
    return { size: found.size, contentType: found.contentType };
  },
  firstBytes,
  async del(path) {
    await del(path);
  },
};

/** A day: the door is open five minutes, the post can be written later. */
const UPLOAD_TTL_SECONDS = 24 * 60 * 60;

function uploadKey(path: string): string {
  return `nl:cimg:${createHash("sha256").update(path).digest("hex").slice(0, 32)}`;
}

/**
 * The key of a picture's note or mark, for the closing walk (lib/closed-store-data.ts, the follower of a community's
 * posts): a closing store's posts name their pictures, and their marks go with them.
 */
export const pictureNoteKey = (path: string): string => uploadKey(path);

/**
 * What a picture's note holds once a post took it (takeCommunityUpload), for as long as the post keeps it: no door can
 * be noted for its name, and the sweep never deletes it. Since the security reviews of #3414 (Claude 2 and Claude 6,
 * 9 November 2026) it is never let lapse: plan closing removes a community's files and keeps its posts, which print
 * each picture's name, so after it neither the file nor a short mark held the name. Only deleting the picture
 * (dropCommunityImage, when the post goes or never got it) takes the mark away. It names the member only by a short
 * hash of their key (markOf), so only the member whose post took it can give it back, and no key of theirs is kept.
 * A tab never appears in a member's key.
 */
const TAKEN = "\ttaken\t";
const markOf = (author: string) => `${TAKEN}${createHash("sha256").update(`nimbus-cimg-taken:${author}`).digest("hex").slice(0, 16)}`;
/**
 * What a picture's note holds once a post dropped it and its delete was not confirmed (dropCommunityImage), until the
 * daily sweep has deleted the file and given its place back (sweepCommunityUploads). The name stays held: no door can be
 * noted for it (NOTE_PICTURE's SET NX), no post can take it (TAKE_PICTURE wants the member's own note), and the sweep,
 * unlike for TAKEN, deletes it. Before (Codex X6's LOW on #3414), the mark was only deleted: a delete whose answer was
 * lost after the file store had deleted the file left the name free, a new door noted for it replaced the dropped
 * picture's listing, and that picture's place was never given back. Never a member's key (no tab in one) nor TAKEN.
 */
const DROPPED = "\tdropped\t";
/**
 * What a picture's mark keeps in the database, taken from the store's data room with the post that shows the picture
 * (lib/community.ts, postBytes): its key and its value, as one entry.
 */
export const PICTURE_MARK_BYTES = dataBytes([`nl:cimg:${"0".repeat(32)}`, markOf("")], 1);
/** How much longer than a door's day the sweep waits before it deletes the door's picture. */
const SWEEP_MARGIN_SECONDS = 60 * 60;

const countKey = (folder: string) => `nl:cimg:n:${folder}`;
/**
 * The mark of one take of a picture's place (TAKE_PLACE), kept an hour: what tells a take whose reply was not known
 * apart from one that never landed, so only a take that did is undone (UNDO_PLACE; issues #4020 and #4261). A place
 * given back marks itself the same way (GIVE_PLACE), so asking twice gives it back once. One for each request, by a random token, so two requests for the same path each count and are undone as before.
 */
const tookKey = (folder: string, token: string) => `nl:cimg:took:${folder}:${token}`;
/** How long a take's mark is kept: long past any request that could still be waiting on its reply. */
export const TOOK_SECONDS = 60 * 60;
/**
 * Takes a place in one step: the take's own mark set for TOOK_SECONDS, the count raised, and past the limit both
 * undone; 1 taken, 0 not (all taken). KEYS[1] the count, KEYS[2] the mark (a new token, so the NX never refuses a first
 * take); ARGV[1] the limit, ARGV[2] the mark's seconds. Modelled in lib/redis-memory.ts.
 */
export const TAKE_PLACE = `-- marktmorgen:community-picture-place:v1
if not redis.call('SET', KEYS[2], '1', 'NX', 'EX', tonumber(ARGV[2])) then return 0 end
if redis.call('INCR', KEYS[1]) <= tonumber(ARGV[1]) then return 1 end
redis.call('DECR', KEYS[1])
redis.call('DEL', KEYS[2])
return 0`;
/**
 * Undoes a take whose reply was not known, only if it landed: its mark gives its place back; no mark, no change. The
 * mark is left as "undone" for TOOK_SECONDS either way, so the same take arriving late, after this, is refused by its
 * NX and counts nothing. A count that would go under zero is deleted (none is zero): it was not there, its store erased.
 * 1 undone, 0 not. KEYS[1] the count, KEYS[2] the mark; ARGV[1] the mark's seconds. Modelled in
 * lib/redis-memory.ts.
 */
export const UNDO_PLACE = `-- marktmorgen:community-picture-place-undo:v1
local mark = redis.call('GET', KEYS[2])
redis.call('SET', KEYS[2], 'undone', 'EX', tonumber(ARGV[1]))
if mark ~= '1' then return 0 end
if redis.call('DECR', KEYS[1]) < 0 then redis.call('DEL', KEYS[1]) end
return 1`;
/**
 * Gives a place back once: the giving's own mark set for TOOK_SECONDS and the count lowered, one that would go under zero
 * deleted, as in UNDO_PLACE; 1. A
 * mark already there means this same giving landed before: no change; 0. KEYS[1] the count, KEYS[2] the mark; ARGV[1]
 * the mark's seconds. Modelled in lib/redis-memory.ts.
 */
export const GIVE_PLACE = `-- marktmorgen:community-picture-place-give:v1
if not redis.call('SET', KEYS[2], '1', 'NX', 'EX', tonumber(ARGV[1])) then return 0 end
if redis.call('DECR', KEYS[1]) < 0 then redis.call('DEL', KEYS[1]) end
return 1`;
const DOORS_KEY = "nl:cimg:doors";
/**
 * A door whose note could not be confirmed (openCommunityDoor), listed on the doors' list beside the paths: no door
 * was given for it, so no file was sent through it, and the sweep only gives its place back, never deletes a file.
 * One for each request, so two such requests for one path give two places back. It sorts before every path at the
 * same time ("?" before "c"), so the sweep always reads it before the path its note may have listed.
 */
const doubtOf = (path: string) => `?${path}#${randomBytes(8).toString("hex")}`;
const doubtPath = (member: string) => (member.startsWith("?") && member.includes("#") ? member.slice(1, member.lastIndexOf("#")) : "");
/** The community's folder a picture's path is in: community/<folder>/<file>. */
const folderOf = (path: string) => (/^community\/([0-9a-f]{24})\//.exec(path) ?? [])[1] ?? "";

/**
 * Takes one of the pictures a community may keep, before its door is given:
 * false when they are all taken, or cannot be counted.
 */
export async function takePicturePlace(path: string, limit: number): Promise<boolean> {
  const folder = folderOf(path);
  if (!folder || !Number.isSafeInteger(limit) || limit <= 0 || !isRedisConfigured()) return false;
  const took = tookKey(folder, randomBytes(16).toString("hex"));
  try {
    const reply = await redisPipeline([["EVAL", TAKE_PLACE, 2, countKey(folder), took, limit, TOOK_SECONDS]]);
    if (
      typeof reply !== "object" ||
      reply === null ||
      isProxy(reply) ||
      !Array.isArray(reply) ||
      Object.getPrototypeOf(reply) !== Array.prototype ||
      reply.length !== 1
    )
      throw new UnknownReplyError("a community picture's place");
    const keys = Reflect.ownKeys(reply);
    if (keys.length !== 2 || !keys.includes("0") || !keys.includes("length")) throw new UnknownReplyError("a community picture's place");
    const slot = Object.getOwnPropertyDescriptor(reply, "0");
    if (!slot || !Object.hasOwn(slot, "value")) throw new UnknownReplyError("a community picture's place");
    // Read exactly, without running anything the reply carries (Codex's evidence, tests/community-picture-place-evidence).
    const count = slot.value;
    if (count === 1) return true;
    if (count === 0) return false;
    throw new UnknownReplyError("a community picture's place");
  } catch (error) {
    // Not known whether it landed (a reply lost or in another shape): undone only if its mark shows it did, so a place
    // is never kept for good by a take nobody confirmed, nor given back for one that never landed (issue #4020). An
    // undo that fails too leaves the place counted, as before, and says so: never fewer counted than kept.
    console.error("could not count a community picture; a take that landed is undone", error);
    await redisPipeline([["EVAL", UNDO_PLACE, 2, countKey(folder), took, TOOK_SECONDS]]).catch((undoError: unknown) =>
      console.error("could not undo a community picture's place whose take was not confirmed; it stays counted", undoError),
    );
  }
  return false;
}

/**
 * Gives a picture's place back: it is deleted. Never throws. An answer that is not known is asked once more with the
 * same mark (GIVE_PLACE), so the place goes back once, whether or not the first one landed (issue #4020). Neither
 * known: it stays counted, never fewer counted than kept, and the log says so.
 */
async function givePicturePlace(path: string): Promise<void> {
  const folder = folderOf(path);
  if (!folder || !isRedisConfigured()) return;
  const given = tookKey(folder, randomBytes(16).toString("hex"));
  for (const said of ["could not confirm a community picture's place given back; asked once more", "could not give a community picture's place back; it stays counted"]) {
    try {
      const answered = repliesFor(await redisPipeline([["EVAL", GIVE_PLACE, 2, countKey(folder), given, TOOK_SECONDS]]), 1);
      const landed = answered ? countOf(answered[0]) : null;
      if (landed === 0 || landed === 1) return;
      throw new UnknownReplyError("a community picture's place given back");
    } catch (error) {
      console.error(said, error);
    }
  }
}

/**
 * The pictures a community keeps now, doors not yet used included, as the closing walk adds them to a store's bytes
 * (lib/plan-closing.ts). Read exactly (rule 24; #4260, Codex V): only an exact nil is no pictures and only a string of
 * digits is a count. Any other reply (none, two, another shape, a negative or a fraction) and a read that throws are
 * unknown, never zero: it throws, and the closing walk keeps the store held and looks at it again on its next run, so
 * a store is never saved as fitting, or taken on toward its closing day, on a figure nobody has.
 */
export async function picturesKept(communityFolder: string): Promise<number> {
  if (!/^[0-9a-f]{24}$/.test(communityFolder) || !isRedisConfigured()) return 0;
  const [raw] = repliesFor(await redisPipeline([["GET", countKey(communityFolder)]]), 1) ?? [undefined];
  if (raw === null) return 0;
  const n = typeof raw === "string" && /^[0-9]{1,15}$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(n)) throw new UnknownReplyError("a community's picture count");
  return n;
}

/** A community whose pictures were all removed (lib/plan-closing.ts) keeps none. */
export async function forgetPictures(communityFolder: string): Promise<void> {
  if (!/^[0-9a-f]{24}$/.test(communityFolder) || !isRedisConfigured()) return;
  await redisPipeline([["DEL", countKey(communityFolder)]]);
}

/**
 * The note and its listing, in one step (Claude 6 on #3414, 9 November 2026: done in two, the member's own post
 * taking the name between them made the door give its place back while the take kept it, and the sweep gave it back
 * again). Only a name with no note and no mark is noted for the member, for a day, and listed for the sweep at this
 * door's own time (a plain ZADD: a listing left from an earlier door never makes this one look older); 1. A name
 * with a note or a mark: nothing changes; 0.
 *
 * KEYS[1] the picture's note, KEYS[2] the doors' list; ARGV[1] the member, ARGV[2] the note's seconds, ARGV[3] the
 * door's time in seconds, ARGV[4] the path. Modelled in lib/redis-memory.ts; not yet run on a real Redis.
 */
export const NOTE_PICTURE = `-- marktmorgen:community-picture-note:v1
if not redis.call('SET', KEYS[1], ARGV[1], 'NX', 'EX', tonumber(ARGV[2])) then return 0 end
redis.call('ZADD', KEYS[2], tonumber(ARGV[3]), ARGV[4])
return 1`;

/**
 * Notes who was given the door for a picture's path, before it is given, and lists the path for the sweep, in one
 * script (NOTE_PICTURE): true only when this member's note is written and the path listed; false, with nothing
 * written, when the name already has a note (another door still open) or a mark (a picture a post took). Read
 * exactly (CX-123 rule 24): any other answer throws UnknownReplyError, and no door may be given then.
 */
export async function noteCommunityUpload(path: string, author: string, now = Date.now()): Promise<boolean> {
  const replies = repliesFor(
    await redisPipeline([["EVAL", NOTE_PICTURE, 2, uploadKey(path), DOORS_KEY, author, UPLOAD_TTL_SECONDS, Math.floor(now / 1000), path]]),
    1,
  );
  const noted = replies ? countOf(replies[0]) : null;
  if (noted !== 0 && noted !== 1) throw new UnknownReplyError("a community picture's door");
  return noted === 1;
}

/**
 * Notes a door for a picture's path before it is given (app/api/store/community/upload): true only when it is
 * noted for this member and listed for the sweep, so a file sent through it is deleted, and its place given back, if
 * it is never put in a post. The caller has taken the door's place (takePicturePlace) and gives no door otherwise.
 *
 * - The path already had a door: that one keeps its own place and listing; the place taken for this one goes back.
 * - The note answered in another shape, or threw: its doubt is listed (doubtOf), read exactly, so the sweep gives
 *   this request's place back once, a day on, unless the note's own listing of the path is there to give it back;
 *   never given back here, where that listing may already be there as well (NOTE_PICTURE writes the note and the
 *   listing together, or neither). The path itself is never listed here: it may be a picture already in a post (its
 *   door used, and no longer listed), which the sweep would delete (Codex Z on #3305). A doubt that cannot be
 *   confirmed either leaves the place counted: never fewer than kept. The note's error is thrown on, so no door is
 *   given.
 */
export async function openCommunityDoor(path: string, author: string, now = Date.now()): Promise<boolean> {
  let noted: boolean;
  try {
    noted = await noteCommunityUpload(path, author, now);
  } catch (error) {
    console.error("could not confirm a community picture's door; none given", error);
    const answered = await redisPipeline([["ZADD", DOORS_KEY, "NX", Math.floor(now / 1000), doubtOf(path)]]).then((replies) => repliesFor(replies, 1), () => null);
    if (!answered || countOf(answered[0]) !== 1) console.error("could not list an unconfirmed community picture door for the sweep; its place stays counted");
    throw error;
  }
  if (!noted) await givePicturePlace(path);
  return noted;
}

/**
 * The take, in one step (pre-review of 9 November 2026: done in two, a sweep reading the note between them found it
 * gone and deleted the picture the post was taking). Only the member whose note it is takes it: the note becomes
 * the picture's mark, kept with no end (TAKEN), and the path comes off the sweep's list, together; 1. Any other
 * note, none, or a mark already: nothing changes; 0.
 *
 * KEYS[1] the picture's note, KEYS[2] the doors' list; ARGV[1] the member, ARGV[2] the mark, ARGV[3] the path.
 * Modelled in lib/redis-memory.ts; not yet run on a real Redis.
 */
export const TAKE_PICTURE = `-- marktmorgen:community-picture-take:v2
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
redis.call('ZREM', KEYS[2], ARGV[3])
return 1`;

/**
 * Whether this picture was sent by this member and not used yet; it is then
 * theirs for this one post only. Somebody else's picture, or one already in
 * a post, is refused and left alone.
 *
 * One script (TAKE_PICTURE): its note becomes the picture's mark (no later door can be noted for the name, and the
 * sweep keeps the picture, for as long as the post keeps it) and the path comes off the sweep's list at once, read exactly: an answer in another shape throws
 * UnknownReplyError, and the post is not made.
 */
export async function takeCommunityUpload(path: string, author: string): Promise<boolean> {
  const replies = repliesFor(
    await redisPipeline([["EVAL", TAKE_PICTURE, 2, uploadKey(path), DOORS_KEY, author, markOf(author), path]]),
    1,
  );
  const took = replies ? countOf(replies[0]) : null;
  if (took !== 0 && took !== 1) throw new UnknownReplyError("a community picture taken into a post");
  return took === 1;
}

/**
 * Gives a picture back to the member whose post took it, in one step: only their own mark becomes their note again,
 * for a day, and the path is listed for the sweep at that time; 1. Anything else: nothing changes; 0.
 *
 * KEYS[1] the picture's note, KEYS[2] the doors' list; ARGV[1] the mark, ARGV[2] the member, ARGV[3] the note's
 * seconds, ARGV[4] the time in seconds, ARGV[5] the path. Modelled in lib/redis-memory.ts; not yet run on a real Redis.
 */
export const UNTAKE_PICTURE = `-- marktmorgen:community-picture-untake:v1
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', tonumber(ARGV[3]))
redis.call('ZADD', KEYS[2], tonumber(ARGV[4]), ARGV[5])
return 1`;

/**
 * Gives a picture this member's post took back to them, when the post could not use it (its file not there yet, or
 * not readable): theirs again, listed for the sweep, for when they send the form again, in one script
 * (UNTAKE_PICTURE), so the note is never written without its listing. Only the member whose post took it: any other
 * note or mark is left alone. Best effort.
 */
export async function untakeCommunityUpload(path: string, author: string, now = Date.now()): Promise<void> {
  await redisPipeline([["EVAL", UNTAKE_PICTURE, 2, uploadKey(path), DOORS_KEY, markOf(author), author, UPLOAD_TTL_SECONDS, Math.floor(now / 1000), path]]);
}

/**
 * Deletes a picture a post no longer needs, and gives its place back. Never throws. A delete that fails (a timeout of
 * the file store) is not lost: the path is listed for the daily sweep (sweepCommunityUploads), already past its day,
 * which deletes it and gives its place back once. Every caller has taken the path off that list before
 * (takeCommunityUpload), and its door is spent, so nobody can put it in a post again. Two people who delete the same
 * post at once both come here, so the picture goes even when the answer of the first one's press was lost; its place is
 * given back once (removeCommunityImage).
 */
export async function dropCommunityImage(path: string | undefined | null): Promise<void> {
  if (!path) return;
  if ((await removeImage(path, async () => true)) === "kept") await leaveToSweep(path);
}

/** Lists a picture nothing shows any more for the daily sweep, which deletes its file and gives its place back once. */
async function leaveToSweep(path: string): Promise<void> {
  console.error("a community picture whose delete was not finished is listed for the daily sweep");
  // Its mark becomes DROPPED (merge of main's 25c1b63df with this PR's mark: a picture marked TAKEN is kept by the
  // sweep, so a dropped picture listed with its mark would stay in storage for good, its place counted). No post keeps
  // it any more, and its name stays held until the sweep has given its place back: a delete whose answer was lost may
  // have deleted the file already, so the file store's head no longer refuses the name (Codex X6's LOW on #3414). The
  // same two commands as before, a SET in place of the DEL.
  await redisPipeline([["SET", uploadKey(path), DROPPED], ["ZADD", DOORS_KEY, 0, path]]).catch((listError: unknown) =>
    console.error("could not list a community picture whose delete failed; it and its place are kept", listError),
  );
}

/**
 * Deletes a picture, then, once the file is gone, lets `forget` take away what names it (a held post's line), and only
 * once that is confirmed gives its place back: a picture whose file could not be deleted keeps its name where an
 * erasure finds it again (Codex G on #3020, 6751455863). `forget` answers true when nothing names it any more, whoever
 * took the name away, and false when that is not confirmed. The one-time right to give the place back is the picture's
 * mark: only the call whose DEL took it away (1) gives it back, so a picture deleted by two callers at once is given
 * back once (Codex P on #3020), and one whose name went in an earlier try is still given back by the next. True when
 * the file, the name and the mark are all confirmed gone. When the file is gone and the rest is not confirmed, the
 * daily sweep has it too (leaveToSweep), so its place comes back even if nobody tries again. A picture posted before
 * marks were kept (9 November 2026) has none: its place stays counted, never fewer counted than kept. Never throws.
 */
export async function removeCommunityImage(path: string, forget: () => Promise<boolean> = async () => true): Promise<boolean> {
  return (await removeImage(path, forget)) === "gone";
}

/** removeCommunityImage, saying whether the file is still there ("kept") or the rest was left to the sweep ("swept"). */
async function removeImage(path: string, forget: () => Promise<boolean>): Promise<"gone" | "kept" | "swept"> {
  try {
    await del(path);
  } catch (error) {
    console.error("could not delete a community picture", error);
    return "kept";
  }
  const forgot = await forget().catch(() => false as const);
  // Its post still holds the name (or that is not known): the name stays held, so no door is opened again for it while
  // a post may show it (Claude 7 on #3414). The removal is tried again by its caller, or finished by the sweep.
  if (!forgot) {
    await leaveToSweep(path);
    return "swept";
  }
  let freed: number | null;
  try {
    // Its mark and any listing left for it go with the file (security reviews of #3414): the name is free again only
    // once nothing holds it, and a listing left behind can never give its place back a second time.
    freed = countOf(
      repliesFor(
        await redisPipeline([
          ["DEL", uploadKey(path)],
          ["ZREM", DOORS_KEY, path],
        ]),
        2,
      )?.[0],
    );
    if (freed !== 0 && freed !== 1) throw new UnknownReplyError("a community picture's name freed");
  } catch (error) {
    // The name is held again, the safe way, and the sweep gives its place back.
    console.error("could not free a community picture's name", error);
    await leaveToSweep(path);
    return "swept";
  }
  if (freed === 1) await givePicturePlace(path);
  return "gone";
}

/**
 * Gives back the place of a request whose note could not be confirmed (doubtOf), once its doubt is off the list:
 * only when the path is confirmed not listed (ZSCORE null), since a listed path gives the place back itself when it
 * is swept. Nothing is deleted: no door was given for it. A read in another shape leaves the place counted.
 */
async function giveDoubtedPlace(path: string): Promise<void> {
  const answered = await redisPipeline([["ZSCORE", DOORS_KEY, path]]).then((replies) => repliesFor(replies, 1), () => null);
  const score = answered ? answered[0] : undefined;
  if (score === null) return givePicturePlace(path);
  if (typeof score === "string" && /^\d+$/.test(score)) return;
  console.error("could not tell whether an unconfirmed community picture door is listed; its place stays counted");
}

/**
 * Pictures whose door was given more than a day ago and that were never put
 * in a post: deleted, and their places given back. A few hundred a run at
 * most, for the courses job.
 */
export async function sweepCommunityUploads(now = Date.now(), limit = 300): Promise<number> {
  if (!isRedisConfigured()) return 0;
  // A day and an hour after its door (pre-review of 9 November 2026): its note, which lives a day by the database's
  // clock, is gone by then whatever the skew between the app's clock and the database's.
  const before = Math.floor(now / 1000) - UPLOAD_TTL_SECONDS - SWEEP_MARGIN_SECONDS;
  // Read exactly (CX-123 rule 24): a list in another shape is unknown, never "none to sweep".
  const found = repliesFor(await redisPipeline([["ZRANGEBYSCORE", DOORS_KEY, 0, before, "LIMIT", 0, limit]]), 1);
  const paths = found ? stringList(found[0]) : null;
  if (!paths) throw new UnknownReplyError("the community pictures to sweep");
  let swept = 0;
  for (const path of paths) {
    // Taken off the list first, so a run that stops halfway never gives a place back twice.
    // A throw (a timeout after it was sent) may have taken it off as well: unknown, the same as an odd answer.
    const answered = await redisPipeline([["ZREM", DOORS_KEY, path]]).then((replies) => repliesFor(replies, 1), () => null);
    const removed = answered ? countOf(answered[0]) : null;
    if (removed === 0) continue;
    const doubted = doubtPath(path);
    if (doubted) {
      // A door whose note could not be confirmed: never re-listed when its removal is unknown, and the run stops here,
      // before the path its note may have listed (sorted after it) gives a place back: the next run reads it first.
      if (removed !== 1) {
        console.error("could not tell whether an unconfirmed community picture door was taken off the list; the sweep stops here");
        return swept;
      }
      await giveDoubtedPlace(doubted);
      continue;
    }
    if (removed !== 1) {
      // It may have been taken off the list: put back, so a later sweep deletes it and gives its place back once.
      // Its door ran out a day ago (UPLOAD_TTL_SECONDS), so nobody can have put it in a post since.
      console.error("could not tell whether an unused community picture was taken off the list; listed again");
      await redisPipeline([["ZADD", DOORS_KEY, before, path]]).catch(() => null);
      continue;
    }
    // Only a door's own picture that no post took is deleted (the audit of 9 November 2026): its note gone, read
    // exactly after the path came off the list, so no post can take it any more. A note that says a post took it
    // (TAKEN) keeps the file, and its place stays with the post; a note still open (its member may still post it) or
    // one that cannot be read is listed again for a later sweep. Unknown never deletes.
    const read = await redisPipeline([["GET", uploadKey(path)]]).then((replies) => repliesFor(replies, 1), () => null);
    const note = read ? read[0] : undefined;
    if (typeof note === "string" && note.startsWith(TAKEN)) {
      console.error("a community picture a post took was listed for the sweep; kept");
      continue;
    }
    if (note === DROPPED) {
      // A picture a post dropped whose delete was not confirmed (dropCommunityImage): deleted, then its name freed, and
      // only once that is known its place given back, once. An answer to the DEL that does not read may come after it ran:
      // the note is read back, and anything but DROPPED there (nothing, or a new door's own) means the name was freed. A
      // note still DROPPED, or one that cannot be read, lists the picture again for a later sweep (a second delete of a
      // file already gone is fine).
      try {
        await del(path);
        const freed = await redisPipeline([["DEL", uploadKey(path)]]).then((replies) => repliesFor(replies, 1), () => null);
        if (!freed || countOf(freed[0]) !== 1) {
          const after = repliesFor(await redisPipeline([["GET", uploadKey(path)]]), 1);
          if (!after || (after[0] !== null && typeof after[0] !== "string") || after[0] === DROPPED) throw new UnknownReplyError("a dropped community picture's name freed");
        }
      } catch (error) {
        console.error("could not finish a dropped community picture; listed again", error);
        await redisPipeline([["ZADD", DOORS_KEY, before, path]]).catch(() => null);
        continue;
      }
      await givePicturePlace(path);
      swept += 1;
      continue;
    }
    if (note !== null) {
      await redisPipeline([["ZADD", DOORS_KEY, before, path]]).catch(() => null);
      continue;
    }
    try {
      // A door never used may never have been sent a file: deleting nothing is fine.
      await del(path);
    } catch (error) {
      console.error("could not delete an unused community picture", error);
      await redisPipeline([["ZADD", DOORS_KEY, before, path]]).catch(() => null);
      continue;
    }
    await givePicturePlace(path);
    swept += 1;
  }
  return swept;
}
