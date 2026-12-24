import { type Store, storeForIdExact } from "@/lib/store";
import { listForNaming } from "@/lib/store-readings";
import { redisPipeline } from "@/lib/redis";
import { repliesFor } from "@/lib/redis-reply";
import { DELETION_RUN_SECONDS, type MembersFence, erasedWithinCommand } from "@/lib/suppression";

/** Times a store whose list another request may be making is read again. */
const LIST_LOOKS = 3;
/** Between two looks, in milliseconds: a list is one locked write of the record. */
const LIST_LOOK_WAIT_MS = 250;

/**
 * What a member's message is written against, in the room or in private (CHAT_SAY_UNLESS_ERASED, lib/community-chat.ts;
 * DM_SEND_UNLESS_ERASED, lib/community-dm.ts): the store's list of deleted people, the addresses of the members in it and
 * how long the request has run. The store was read when the request
 * began, so its copy can say "no list" while an erasure that runs alongside gives the store one first
 * (lib/person-erasure.ts asks ensureListId) and then writes the person's print in it: a copy with no list asks the
 * store for its list the erasure's way, at its one try of the UTC day (lib/store-readings.ts, listForNaming, the mark
 * shared with the sales readings and the calendar feed and priced once a day in the store-readings line), so that
 * erasure is always the one asked (Codex L on #5495). When the day's try is another request's, which may be making the
 * list right now, the store's record is read again, LIST_LOOKS times at the most, two commands a look. With no list to
 * ask even then, it throws before anything is written: the route answers 503, never an ordinary write that could put a
 * deleted person's words back; a try that failed is made again the next UTC day.
 * null only when the message names nobody (the creator has no print).
 */
export async function membersFence(store: Store, emails: string[], startedAt: number, now = Date.now()): Promise<MembersFence | null> {
  const named = emails.filter((email) => email !== "");
  if (!named.length) return null;
  let listId = store.listId ?? (await listForNaming(store, now));
  for (let look = 0; !listId && look < LIST_LOOKS; look += 1) {
    if (look) await new Promise((resolve) => setTimeout(resolve, LIST_LOOK_WAIT_MS));
    listId = (await storeForIdExact(store.sid))?.listId ?? null;
  }
  if (!listId) throw new Error("a member's message has no list of deleted people to be written against");
  return { listId, emails: named, ranSeconds: (Date.now() - startedAt) / 1000 };
}

/**
 * Whether the store deleted this person while a request ran, or shortly before it, asked right after it wrote something
 * of theirs, so that it is taken back. Not known is yes: what was written is made again the next time they come. A copy
 * of the store with no list asks its record once, since a deletion makes the list before its mark; with none, nobody
 * was deleted.
 */
export async function deletedDuring(store: Store, email: string, startedAt: number): Promise<boolean> {
  try {
    const listId = store.listId ?? (await storeForIdExact(store.sid))?.listId;
    if (!listId) return false;
    const seconds = DELETION_RUN_SECONDS + Math.ceil((Date.now() - startedAt) / 1000);
    return repliesFor(await redisPipeline([erasedWithinCommand(listId, email, seconds)]), 1)?.[0] !== 0;
  } catch {
    return true;
  }
}
