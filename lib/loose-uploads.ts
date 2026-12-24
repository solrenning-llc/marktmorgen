/**
 * Files sent to the vault (lib/vault.ts) and never put on a product, a price option, a lesson or an episode: the tab
 * was closed, the connection dropped, the file store did not answer, or the attach was refused. Nothing points at
 * them, so the creator never sees them, yet they count against the store's storage and are billed (issue #3936).
 *
 * Every path the studio's door opens is listed before the browser is given it, and comes off the list once its file
 * is on something. Two days on, the daily courses job (app/api/cron/courses) deletes what is still listed and that
 * the store does not use, and has an upload session left open there canceled.
 *
 *   nl:vault:loose    paths opened and not yet on anything, by when (seconds)
 *
 * A file somebody bought is never deleted for being listed: before a deletion the store's own record is read exactly
 * (usedBy), and a path it names, or a record that cannot be read, keeps the file. An attach cannot slip between that
 * read and the deletion: a path listed for more than ATTACH_SECONDS is refused (attachable), an hour before the job
 * may delete it, longer than any request lives.
 */
import { storeKeysOf } from "@/lib/delivery";
import { audioPlayedBy } from "@/lib/podcast";
import { idsOfKind, productIdFor, readListingExactly, readListings } from "@/lib/catalog";
import { filesInCourse, readCoursesExact } from "@/lib/course";
import { deleteFile } from "@/lib/file-store";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { type Store, storeForRefExact, storeRef } from "@/lib/store";
import { storeLiveFence } from "@/lib/store-live-cache";
import { retireOneSession } from "@/lib/vault-storage";
import { isVaultPath, readVaultPath } from "@/lib/vault-rules";

const LOOSE_KEY = "nl:vault:loose";
/** How long a file may wait to be put on something before the daily job deletes it. */
export const LOOSE_SECONDS = 2 * 86_400;
/** How long after its upload was opened a file may still be put on something: an hour less, so no attach meets the job. */
export const ATTACH_SECONDS = LOOSE_SECONDS - 3_600;
/** How many paths are read at a time, and how long one run may go on: what is left waits for the next day's run. */
export const LOOSE_PAGE = 300;
const LOOSE_RUN_MS = 60_000;

const seconds = (now: number) => Math.floor(now / 1000);

/** Lists a path the door opened, before the browser is given it. Throws when Redis does not say it is listed. */
export async function noteLooseUpload(path: string, now = Date.now()): Promise<void> {
  const added = countOf(repliesFor(await redisPipeline([["ZADD", LOOSE_KEY, seconds(now), path]]), 1)?.[0]);
  if (added !== 0 && added !== 1) throw new UnknownReplyError("an opened upload's listing");
}

/**
 * Whether this path may still be put on something: always when it is not listed (a file of the host's own store, one
 * uploaded before the list was kept, or one already on something), and for ATTACH_SECONDS when it is. A reply in any
 * other shape throws, and nothing is attached.
 */
export async function attachable(path: string, now = Date.now()): Promise<boolean> {
  if (!isVaultPath(path)) return true;
  const replies = repliesFor(await redisPipeline([["ZSCORE", LOOSE_KEY, path]]), 1);
  const score = replies?.[0];
  if (replies && score === null) return true;
  const at = typeof score === "string" || typeof score === "number" ? Number(score) : NaN;
  if (score === "" || !Number.isSafeInteger(at) || at < 0) throw new UnknownReplyError("when an upload was opened");
  return seconds(now) - at <= ATTACH_SECONDS;
}

/**
 * Takes a path off the list: its file is on something now, or its upload was canceled. After the record that names it
 * is saved, never before, or a save that failed would leave the file listed nowhere. Best effort: the job reads the
 * store's record before it deletes anything. Whether it is known to be off the list.
 */
export async function forgetLooseUpload(path: string): Promise<boolean> {
  if (!isVaultPath(path) || !isRedisConfigured()) return true;
  const gone = await redisPipeline([["ZREM", LOOSE_KEY, path]]).then(
    (replies) => countOf(repliesFor(replies, 1)?.[0]),
    (error: unknown) => (console.error("an attached file stayed on the list of loose uploads", error), null),
  );
  return gone !== null;
}

/** The files on the lessons of every course of a store. A course of its list that is not there, or does not read, throws: it may name one. */
async function lessonFiles(store: Store): Promise<Set<string>> {
  const ids = idsOfKind(store, "course");
  // A hundred at a command (LISTINGS_PER_MGET), and the courses after them the same.
  const courses = (await readListings(store, ids)).flatMap((product) => (product.course ? [product.course.id] : []));
  const read = await readCoursesExact(courses, "the courses a loose upload may be in");
  if (courses.length !== ids.length || courses.some((id) => !read.has(id))) throw new UnknownReplyError("a course a loose upload may be in");
  return new Set([...read.values()].flatMap((course) => filesInCourse(course).map((file) => file.pathname)));
}

/** Whether anything of this store names the file, read exactly: a record that does not read throws, never "no". */
async function usedBy(store: Store, ownerId: string, path: string, lessons: Map<string, Set<string>>): Promise<boolean> {
  const productId = productIdFor(store, ownerId);
  if (productId) {
    const product = await readListingExactly(store, productId);
    const audio = product && product !== "unknown" ? await audioPlayedBy(product) : null;
    // The store lists the product: a record that is not there is not one that names no file.
    if (!product || product === "unknown" || !audio) throw new UnknownReplyError("the product a loose upload may be on");
    return [product.file, ...product.options.map((option) => option.file)].some((file) => file?.pathname === path) || audio.has(path);
  }
  // Not a product's or an option's of this store: a lesson's, or that of something the creator has removed since.
  // Read once a run: no path the run may delete can be put on a lesson any more (ATTACH_SECONDS).
  const files = lessons.get(storeRef(store)) ?? (await lessonFiles(store));
  lessons.set(storeRef(store), files);
  return files.has(path);
}

/** Deletes one listed path's file unless the store uses it: whether it did. Throws when that cannot be told or done. */
async function settle(path: string, lessons: Map<string, Set<string>>): Promise<boolean> {
  const parts = readVaultPath(path);
  const ref = parts ? (await storeKeysOf([parts.folder]))[0] : null;
  const store = ref ? await storeForRefExact(ref) : null;
  // No store behind the folder any more: its closing deletes the whole folder (lib/closed-store-data.ts).
  if (!parts || !store || (await usedBy(store, parts.ownerId, path, lessons))) return false;
  await deleteFile(path, "site_cleanup");
  // The parts of an upload that never finished are kept, and billed, apart from the files (issue #4237, item 2).
  await retireOneSession(parts.folder, await storeLiveFence(store)).catch((error: unknown) => console.error("an upload session left open could not be canceled; the store's next upload tries again", error));
  return true;
}

/**
 * Deletes the files opened more than LOOSE_SECONDS ago that nothing of their store uses, for the daily courses job:
 * how many paths it deleted. One that could not be settled goes to the back of the line, still listed, so a store
 * whose record does not read never keeps the others waiting. Throws when the list itself does not read.
 */
export async function sweepLooseUploads(now = Date.now(), page = LOOSE_PAGE): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const started = Date.now();
  const lessons = new Map<string, Set<string>>();
  let swept = 0;
  for (;;) {
    // Every path read leaves the front of the line, off the list or to its back, so the next page is new ones.
    const paths = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", LOOSE_KEY, 0, seconds(now) - LOOSE_SECONDS, "LIMIT", 0, page]]), 1)?.[0]);
    if (!paths) throw new UnknownReplyError("the loose uploads to sweep");
    for (const path of paths) {
      if (Date.now() - started > LOOSE_RUN_MS) return swept;
      try {
        if (await settle(path, lessons)) swept += 1;
        // Still at the front of the line, it would be read again and again: the rest waits for the next run.
        if (!(await forgetLooseUpload(path))) return swept;
      } catch (error) {
        console.error("a loose upload could not be settled; a later run tries again", error);
        const moved = await redisPipeline([["ZADD", LOOSE_KEY, "XX", seconds(now), path]]).then((replies) => countOf(repliesFor(replies, 1)?.[0]), () => null);
        if (moved === null) return swept;
      }
    }
    if (paths.length < page) return swept;
  }
}
