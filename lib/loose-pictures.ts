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
import { productIds, readListingsExact } from "@/lib/catalog";
import { deleteFile } from "@/lib/file-store";
import { forgetLoosePictures, laterLoosePictures, loosePictures } from "@/lib/picture-door";
import { dropMirroredPicture } from "@/lib/picture-r2-copy";
import { isRedisConfigured } from "@/lib/redis";
import { UnknownReplyError } from "@/lib/redis-reply";
import { letGoOfUnshown } from "@/lib/sales-page-store";
import { storeForIdExactly } from "@/lib/store-exact";

/** How many pictures one run reads, and how long it may go on: what is left waits for the next day's run. */
export const LOOSE_PICTURES_PER_RUN = 3_000;
const LOOSE_RUN_MS = 60_000;

/** Deletes those of one store's listed pictures that nothing of it shows: how many. Throws when that cannot be told or done. */
async function settle(sid: string, paths: string[]): Promise<number> {
  const store = await storeForIdExactly(sid);
  if (store === "unknown") throw new UnknownReplyError("the store a loose picture belongs to");
  // No store any more: its closing deletes the whole folder (lib/closed-store-data.ts).
  if (store === "none") return 0;
  const listings = await readListingsExact(store);
  if (listings.length !== productIds(store).length) throw new UnknownReplyError("the products a loose picture may be on");
  // Looked for in the records' whole text, so a picture kept in any part of them counts as shown.
  const shown = JSON.stringify([store.links, store.heldLinks, store.heldUnread, listings]);
  const unshown = paths.filter((path) => !shown.includes(path));
  const gone = store.statsId ? await letGoOfUnshown(store.statsId, unshown) : unshown;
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
    try {
      swept += await settle(sid, paths);
      await forgetLoosePictures(sid, paths);
    } catch (error) {
      console.error("a store's loose pictures could not be settled; a later run tries again", error);
      await laterLoosePictures(sid, paths, now);
    }
  }
  return swept;
}
