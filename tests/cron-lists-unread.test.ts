/**
 * Issues #4038 and #4039: the list of payment requests to remind, and the list of courses whose modules open over
 * time, were taken as empty when Redis answered them in another shape, so the job sent nothing and said all was well.
 * Each now throws, which the job names as a failed pass (tests/cron-passes-said.test.ts). Synthetic only.
 */
import { sendDueReminders } from "@/lib/payment-requests";
import { sendDripEmails } from "@/lib/learn";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const LISTS = [
  ["payment request reminders", () => sendDueReminders(Date.now() + 10_000), { sent: 0, skipped: 0 }],
  ["course emails", () => sendDripEmails(async () => null, async () => null, "https://marktmorgen.test"), { sent: 0, courses: 0 }],
] as const;

async function main(): Promise<void> {
  const real = redis.pipeline.bind(redis);
  for (const [name, run, none] of LISTS) {
    part(name);
    redis.clear();
    is("control: an empty list is nothing to do", await run(), none);
    for (const [how, answer] of [["not a list", ["OK"]], ["a list with something that is not text", [["a|b", 7]]], ["no answer to it", []]] as const) {
      redis.pipeline = (async () => answer) as unknown as typeof redis.pipeline;
      is(`${how}: thrown, never nothing to do`, await run().then(() => "nothing to do", (error: unknown) => error instanceof UnknownReplyError), true);
      redis.pipeline = real;
    }
  }
  done();
}

void main();
