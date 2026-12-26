import { type Store, ensureListId, storeForIdExact, storeRef } from "@/lib/store";
import { listForNaming } from "@/lib/store-readings";
import { redisPipeline } from "@/lib/redis";
import { UnknownReplyError, repliesFor } from "@/lib/redis-reply";
import { DELETION_RUN_SECONDS, type MembersFence, erasedWithinCommand, keepUnlessJustErased, suppressedAmongCommand, wholeErasedReply } from "@/lib/suppression";

/** The store has no list of deleted people to ask today: nothing was written, and a route answers 503 (limitUnknownResponse). */
export class NoDeletedList extends Error {
  constructor() {
    super("what somebody wrote has no list of deleted people to be written against");
  }
}

/** Times a store whose list another request may be making is read again. */
const LIST_LOOKS = 3;
/** Between two looks, in milliseconds: a list is one locked write of the record. */
const LIST_LOOK_WAIT_MS = 250;

/**
 * What a member's message is written against, in the room or in private (CHAT_SAY_UNLESS_ERASED, lib/community-chat.ts;
 * DM_SEND_UNLESS_ERASED, lib/community-dm.ts), a form's answers (KEEP_FORM_RESPONSE, lib/form-store.ts), a student's comment
 * under a lesson (ADD_LESSON_COMMENT, lib/lesson-comments.ts), their try of a quiz (QUIZ_TRY, lib/quiz.ts) and the mark
 * that they opened or finished a course (CLAIM_COURSE_MOMENT, lib/course-finish.ts): the store's list of deleted people, the addresses of the people in it and
 * how long the request has run. The store was read when the request
 * began, so its copy can say "no list" while an erasure that runs alongside gives the store one first
 * (lib/person-erasure.ts asks ensureListId) and then writes the person's print in it: a copy with no list asks the
 * store for its list the erasure's way, at its one try of the UTC day (lib/store-readings.ts, listForNaming, the mark
 * shared with the sales readings and the calendar feed and priced once a day in the store-readings line), so that
 * erasure is always the one asked (Codex L on #5495). When the day's try is another request's, which may be making the
 * list right now, the store's record is read again, LIST_LOOKS times at the most, two commands a look. With no list to
 * ask even then, it throws before anything is written: the route says it could not be done (503, or the form's own words), never an ordinary write that could put a
 * deleted person's words back; a try that failed is made again the next UTC day.
 * null only when it names nobody (the creator has no print).
 */
export async function membersFence(store: Store, emails: string[], startedAt: number, now = Date.now()): Promise<MembersFence | null> {
  const named = emails.filter((email) => email !== "");
  if (!named.length) return null;
  // One from before stats or product records, which has no try of the day, is given its list here: once, for good. One that
  // could not be now (another save holds the store) is looked for below as any other.
  const early = !store.listId && (!store.statsId || !store.catalog.id);
  let listId = early ? ((await ensureListId(storeRef(store)).catch(() => null))?.listId ?? null) : (store.listId ?? (await listForNaming(store, now)));
  for (let look = 0; !listId && look < LIST_LOOKS; look += 1) {
    if (look) await new Promise((resolve) => setTimeout(resolve, LIST_LOOK_WAIT_MS));
    listId = (await storeForIdExact(store.sid))?.listId ?? null;
  }
  if (!listId) throw new NoDeletedList();
  return { listId, emails: named, ranSeconds: (Date.now() - startedAt) / 1000 };
}

/**
 * The same, for a way into what somebody bought. That is owed to them today, so a store with no list whose one try of
 * the day is spent (membersFence) has its list made here rather than leaving a buyer outside until the next day. When
 * it cannot be made, NoDeletedList is thrown as there.
 */
export async function accessFence(store: Store, email: string, startedAt: number): Promise<MembersFence> {
  const ask = async (of: Store) => {
    const fence = await membersFence(of, [email], startedAt);
    if (!fence) throw new Error("no address to let in");
    return fence;
  };
  try {
    return await ask(store);
  } catch (error) {
    const listId = error instanceof NoDeletedList ? (await ensureListId(storeRef(store)))?.listId : null;
    if (!listId) throw error;
    return ask({ ...store, listId });
  }
}

/**
 * Keeps an emailed link's record, which holds the address it is for, only while that address was not deleted from the
 * store since the request began at `startedAt`, in one step (lib/suppression.ts, keepUnlessJustErased; #4769, #4772).
 * False when it was: no link was kept, and the caller emails nothing. Anything unknown is thrown.
 */
export async function keepLink(store: Store, email: string, startedAt: number, key: string, record: object, seconds: number): Promise<boolean> {
  const fence = await accessFence(store, email, startedAt);
  return keepUnlessJustErased(fence, key, JSON.stringify(record), seconds);
}

/**
 * When an emailed link that lets a browser in was asked for, which its record keeps as `t`: opened later, it lets in
 * nobody deleted from the store since then, not only since it was opened. For an order just paid it is boughtSince, which
 * may be up to DELETION_RUN_SECONDS ahead. A record without it (one written before this, or one that does not read) may
 * be as old as such a link lives.
 */
export function linkAskedAt(t: unknown, lifeSeconds: number, now = Date.now()): number {
  return typeof t === "number" && Number.isSafeInteger(t) && t > 0 && t <= now + DELETION_RUN_SECONDS * 1000 ? t : now - lifeSeconds * 1000;
}

/**
 * From when a deletion counts for somebody let into an order they paid for, as `startedAt` of the fences above: since
 * the request began, or, when it is later, since the order was opened (`createdSeconds`). Somebody deleted who then buys
 * again is let into what they bought at once, not after the time a deletion may run; one deleted after their order is not.
 */
export function boughtSince(startedAt: number, createdSeconds: number): number {
  return Math.max(startedAt, (createdSeconds + DELETION_RUN_SECONDS) * 1000);
}

/**
 * Whether somebody of the fence was deleted from the store as recently as the write against it refuses: asked before
 * something is sent that the write alone would be too late for (a form's email, app/api/store/form/route.ts). One
 * command for all of them, and three more when somebody has a print: only the newest is weighed, on Redis's own clock.
 * An answer that does not read is not "no": it throws.
 */
export async function justDeleted(fence: MembersFence | null): Promise<boolean> {
  if (!fence) return false;
  const seconds = DELETION_RUN_SECONDS + Math.max(0, Math.ceil(fence.ranSeconds));
  const unread = () => new UnknownReplyError("whether somebody was just deleted from a store");
  const prints = wholeErasedReply(repliesFor(await redisPipeline([suppressedAmongCommand(fence.listId, fence.emails)]), 1)?.[0], fence.emails.length);
  let newest = -1;
  prints.forEach((at, i) => {
    if (at === null) return;
    if (!/^\d+$/.test(String(at))) throw unread();
    if (newest < 0 || Number(at) > Number(prints[newest])) newest = i;
  });
  if (newest < 0) return false;
  const gone = repliesFor(await redisPipeline([erasedWithinCommand(fence.listId, fence.emails[newest], seconds)]), 1)?.[0];
  if (gone !== 0 && gone !== 1) throw unread();
  return gone === 1;
}
