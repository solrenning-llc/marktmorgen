/**
 * Studio pictures let in through the picture door (lib/picture-door.ts) that nothing shows two days on: the editor was
 * closed, or the save that took the picture failed. Nobody sees them, yet they are kept and billed (issues #3950 and
 * #3990). The daily courses job (app/api/cron/courses) deletes them.
 *
 * A picture somebody sees is never deleted for being listed: every record of the store that can show one is read
 * exactly first (its links, its products, the page that claimed the picture), and a record that does not read keeps
 * the picture. No save can slip in between: a product or a link takes only a door a day old, and a page is refused a
 * listed picture an hour before the job may look at it (stillAttachable).
 */
import { productIds, readListings } from "@/lib/catalog";
import { deleteFile } from "@/lib/file-store";
import { forgetLoosePictures, laterLoosePictures, loosePictures } from "@/lib/picture-door";
import { dropMirroredPicture } from "@/lib/picture-r2-copy";
import { isRedisConfigured } from "@/lib/redis";
import { UnknownReplyError } from "@/lib/redis-reply";
import { letGoOfUnshown } from "@/lib/sales-page-store";
import { storeForIdExactly } from "@/lib/store-exact";

/** How many pictures one run looks at, how many of a store at a time, and how long it may go on: what is left waits for the next day's run. */
export const LOOSE_PICTURES_PER_RUN = 60_000;
const LOOSE_AT_ONCE = 1_000;
const LOOSE_RUN_MS = 60_000;

/** One store and the text of every record of it that can show a picture; null when it is gone. Throws when one does not read. */
async function shownBy(sid: string): Promise<{ statsId: string | null; text: string } | null> {
  const store = await storeForIdExactly(sid);
  if (store === "unknown") throw new UnknownReplyError("the store a loose picture belongs to");
  // No store any more: its closing deletes the whole folder (lib/closed-store-data.ts).
  if (store === "none") return null;
  // A hundred at a command (LISTINGS_PER_MGET); one of them that is not there, or does not read, may be the one.
  const listings = await readListings(store);
  if (listings.length !== productIds(store).length) throw new UnknownReplyError("the products a loose picture may be on");
  // Looked for in the records' whole text, so a picture kept in any part of them counts as shown.
  return { statsId: store.statsId ?? null, text: JSON.stringify([store.links, store.heldLinks, store.heldUnread, listings]) };
}

/** Deletes those of these pictures that nothing of their store shows: how many. Throws when that cannot be told or done. */
async function settle(shown: { statsId: string | null; text: string }, paths: string[]): Promise<number> {
  const unshown = paths.filter((path) => !shown.text.includes(path));
  const gone = shown.statsId ? await letGoOfUnshown(shown.statsId, unshown) : unshown;
  if (!gone.length) return 0;
  await deleteFile(gone, "site_cleanup");
  // One copied to the pictures' own bucket before its save failed goes from there too (#4237, item 4).
  await dropMirroredPicture(gone);
  return gone.length;
}

/**
 * Deletes the pictures let in more than two days ago that nothing of their store shows: how many. A store that could
 * not be settled goes to the back of the line. Throws when the list itself does not read.
 */
export async function sweepLoosePictures(now = Date.now(), limit = LOOSE_PICTURES_PER_RUN): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const started = Date.now();
  let swept = 0;
  for (const [sid, paths] of await loosePictures(limit, now)) {
    if (Date.now() - started > LOOSE_RUN_MS) break;
    // Read once a store a run, whatever pictures of it wait: its records are what this costs (loosePicturesMonthly).
    let shown: Awaited<ReturnType<typeof shownBy>> | "unread" = "unread";
    try {
      shown = await shownBy(sid);
    } catch (error) {
      console.error("a store with loose pictures could not be read; a later run tries again", error);
    }
    for (let i = 0; i < paths.length; i += LOOSE_AT_ONCE) {
      if (Date.now() - started > LOOSE_RUN_MS) break;
      const some = paths.slice(i, i + LOOSE_AT_ONCE);
      try {
        if (shown === "unread") {
          await laterLoosePictures(sid, some, now);
          continue;
        }
        if (shown) swept += await settle(shown, some);
        await forgetLoosePictures(sid, some);
      } catch (error) {
        console.error("a store's loose pictures could not be settled; a later run tries again", error);
        await laterLoosePictures(sid, some, now);
      }
    }
  }
  return swept;
}
