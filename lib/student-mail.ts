/**
 * Whether a student may still be emailed, asked right before the email is handed over: the answer to a comment of
 * theirs (lib/lesson-comment-notify.ts, #5173) and what the creator made of their work (lib/assignment-notify.ts,
 * #5194). Their address is read earlier in the request, and their deletion can begin, or finish, before it is sent.
 */
import { studentEmail } from "@/lib/learn";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { repliesFor } from "@/lib/redis-reply";
import type { Store } from "@/lib/store";
import { erasedWithinCommand } from "@/lib/suppression";

/**
 * How recent a deletion stops the email: as long as one may still be running (lib/waitlist.ts ERASURE_SECONDS) and,
 * again, as this request may have run. Not any deletion ever: somebody deleted who takes the course again is a student
 * like any other, and their print stays until they say yes to the store's news (lib/suppression.ts).
 */
export const STUDENT_ERASED_SECONDS = 2 * 15 * 60;

/** What the check is billed: the student's row, and their deletion's print against Redis's clock (ERASED_WITHIN, 1 + 2). */
export const STUDENT_MAIL_CHECK_COMMANDS = 4;

/**
 * The student's row still names the address, and no deletion of it has begun that recently. The row alone tells of a
 * finished deletion in a store that had no list, and so no print to read, when the request began. Anything but an exact
 * answer is "no": the comment or the work is kept, and nobody deleted is emailed.
 */
export async function studentMayBeEmailed(store: Pick<Store, "listId">, courseId: string, who: string, email: string): Promise<boolean> {
  if (!isRedisConfigured() || (await studentEmail(courseId, who)) !== email) return false;
  if (!store.listId) return true;
  return repliesFor(await redisPipeline([erasedWithinCommand(store.listId, email, STUDENT_ERASED_SECONDS)]), 1)?.[0] === 0;
}
