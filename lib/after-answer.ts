/**
 * What a public form must not tell: whether it knows the address somebody typed. A form that emails a link to a known
 * address and answers "sent" to every one still tells them apart when the email goes first: a known address waits for
 * it, and hears "error" when it fails. So what depends on the address runs here, after the answer is sent, and what
 * fails goes to the server's log.
 */
import { after } from "next/server";

/**
 * Runs `task` once the answer is sent, inside the route's time, or at once and unwaited when there is no request to
 * wait for. Never throws, nor lets out what the task throws, before it answers a promise or after; `what` begins the
 * log's line when the task fails, and never names the address.
 */
export function afterAnswer(what: string, task: () => Promise<void>): void {
  const run = async () => {
    try {
      await task();
    } catch (error) {
      console.error(`${what} failed`, error);
    }
  };
  try {
    after(run);
  } catch {
    void run();
  }
}
