/**
 * Whether a student may still be emailed, asked right before the email is handed over: the answer to a comment of
 * theirs (lib/lesson-comment-notify.ts, #5173) and what the creator made of their work (lib/assignment-notify.ts,
 * #5194). Their address is read earlier in the request, and their deletion can begin, or finish, before it is sent.
 */
import { studentSeen } from "@/lib/learn";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { repliesFor } from "@/lib/redis-reply";
import { type Store, storeForRefExact, storeRef } from "@/lib/store";
import { erasedWithinCommand, suppressedAtCommand } from "@/lib/suppression";

/**
 * How recent a deletion stops the email: as long as one may still be running (lib/waitlist.ts ERASURE_SECONDS) and,
 * again, as this request may have run. Not any deletion ever: somebody deleted who takes the course again is a student
 * like any other, and their print stays until they say yes to the store's news (lib/suppression.ts).
 */
export const STUDENT_ERASED_SECONDS = 2 * 15 * 60;

/**
 * What the check is billed at most: the student's row, their deletion's print against Redis's clock (ERASED_WITHIN,
 * 1 + 2) and the print itself; and the store read again, for one that had no list.
 */
export const STUDENT_MAIL_CHECK_COMMANDS = 6;

/**
 * The student's row still names the address, no deletion of it has begun that recently, and none began after they last
 * opened the course: a deletion that stopped halfway leaves the row until it is asked for again. A store that had no
 * list when the request began is read again, since a deletion makes one for its print. Anything but an exact answer is
 * "no", and never thrown: the comment or the work is kept, and nobody deleted is emailed.
 */
export async function studentMayBeEmailed(store: Pick<Store, "email" | "sid" | "extra" | "listId">, courseId: string, who: string, email: string): Promise<boolean> {
  if (!isRedisConfigured()) return false;
  try {
    const listId = store.listId || (await listNow(store));
    if (listId === false) return false;
    const seen = await studentSeen(courseId, who);
    if (seen?.email !== email) return false;
    if (!listId) return true;
    const read = repliesFor(await redisPipeline([erasedWithinCommand(listId, email, STUDENT_ERASED_SECONDS), suppressedAtCommand(listId, email)]), 2);
    if (read?.[0] !== 0) return false;
    return read[1] === null || (typeof read[1] === "string" && /^\d+$/.test(read[1]) && Number(read[1]) < seen.at);
  } catch (error) {
    console.error("asking whether a student may be emailed failed", error);
    return false;
  }
}

/** The store's list as its record says now; null when it still has none, false when the store is gone. */
async function listNow(store: Pick<Store, "email" | "sid" | "extra">): Promise<string | null | false> {
  const now = await storeForRefExact(storeRef(store));
  return now !== null && now.sid === store.sid && (now.listId || null);
}
