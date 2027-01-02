import { redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countWithin, repliesFor } from "@/lib/redis-reply";

/**
 * Whether Redis itself said that it has no such command: then it did nothing, and another way may be tried. A body that
 * is not JSON (SyntaxError) is not its answer, though the error can repeat such words from it.
 */
const notServed = (error: unknown): boolean => error instanceof Error && !(error instanceof SyntaxError) && /\bunknown command\b/i.test(error.message);

/**
 * Reads a one-time value and deletes it, so two takers can never both have it (a move link, Google's sign-in state,
 * a team invitation, a passkey challenge, a rescue link, a lost-inbox link; #4055, #4057, #4060, #4061): GETDEL, or, on
 * a Redis that says it has no such command, GET then DEL, the value kept only when the DEL removed exactly that one key.
 * Every answer is read in its exact shape (CX-123 rule 24): a GETDEL, GET or DEL answer that is not exactly one reply
 * (one more, one less, another shape) proves nothing, and is thrown as unknown. So is any other failure (no answer, a
 * status that is not OK, a body nobody can read), and a value that is not the text every writer keeps: the GETDEL may have run, so nothing else is asked.
 * Null: nothing there, or another taker had it. A caller opens nothing on either, and never says that a link expired
 * when it is the answer that was not known.
 */
export async function takeOnce(key: string): Promise<string | null> {
  const one = async (command: string) => {
    const replies = repliesFor(await redisPipeline([[command, key]]), 1);
    if (!replies) throw new UnknownReplyError("a one-time value");
    return replies[0];
  };
  const text = (value: unknown): string | null => {
    if (value === null || (typeof value === "string" && value)) return value;
    throw new UnknownReplyError("a one-time value");
  };
  try {
    return text(await one("GETDEL"));
  } catch (error) {
    if (!notServed(error)) throw error;
  }
  const read = text(await one("GET"));
  const removed = countWithin(await one("DEL"), ["DEL", key]);
  if (removed === null) throw new UnknownReplyError("a one-time value");
  return removed === 1 ? read : null;
}
