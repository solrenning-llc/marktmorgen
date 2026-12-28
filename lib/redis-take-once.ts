import { redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";

/** Whether Redis itself said that it has no such command: then it did nothing, and another way may be tried. */
export const notServed = (error: unknown): boolean => error instanceof Error && /\bunknown command\b/i.test(error.message);

/**
 * Reads a one-time value and deletes it, so two takers can never both have it (a move link, Google's sign-in state,
 * a team invitation, a passkey challenge, a rescue link, a lost-inbox link; #4055, #4057, #4060, #4061): GETDEL, or, on
 * a Redis that says it has no such command, GET then DEL, the value kept only when the DEL removed exactly that one key.
 * Every answer is read in its exact shape (CX-123 rule 24): a GETDEL, GET or DEL answer that is not exactly one reply
 * (one more, one less, another shape) proves nothing, and nothing is taken. After any other failure (no answer, a status
 * that is not OK, a body nobody can read) the GETDEL may have run, so nothing else is asked and the failure is thrown.
 * Null: nothing there, or nothing proven taken; the caller opens nothing on it.
 */
export async function takeOnce(key: string): Promise<unknown> {
  let replies: unknown[] | null;
  try {
    replies = repliesFor(await redisPipeline([["GETDEL", key]]), 1);
  } catch (error) {
    if (error instanceof UnknownReplyError) return null;
    if (!notServed(error)) throw error;
    const read = repliesFor(await redisPipeline([["GET", key]]), 1);
    const removed = repliesFor(await redisPipeline([["DEL", key]]), 1);
    replies = read && removed && countOf(removed[0]) === 1 ? read : null;
  }
  return replies ? replies[0] : null;
}
