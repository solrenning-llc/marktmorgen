/**
 * Issues #4038 and #4039 (Codex U): a scheduled job one of whose passes threw answered `ok: true` with HTTP 200, so
 * nothing that watches the schedule saw it. The reminders and the courses jobs said it only in a field of their own,
 * and the closing job, which returns plans paid for closing stores and finishes plan refunds, only in its log.
 *
 * As the import job does since #4091, each now names what threw in `failedPasses` and answers HTTP 500, and the passes
 * after it still run. A list one of them works from that does not read throws too, never "nothing to do". Every pass is a stand-in (tests/cron-passes-said-world.ts); the locks are in memory.
 */
import type { NextRequest } from "next/server";
import { GET as closing } from "@/app/api/cron/closing/route";
import { GET as courses } from "@/app/api/cron/courses/route";
import { GET as reminders } from "@/app/api/cron/reminders/route";
import { world } from "./cron-passes-said-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const JOBS = {
  reminders: { run: reminders, passes: ["sendReminders", "sendFailedPlanNotices", "sendTrialNudges", "sendDueReminders"], last: "sendDueReminders" },
  courses: { run: courses, passes: ["sendDripEmails", "sweepTaskUploads", "sweepCommunityUploads", "sweepSubmissions", "settleSubmissionSlots", "noticeHeldStores"], last: "noticeHeldStores" },
  closing: { run: closing, passes: ["releaseRestarted", "retryPlanUndos", "finishPlanRefunds", "retryStoreForgets", "closeEnded"], last: "closeEnded" },
} as const;

async function main(): Promise<void> {
  console.error = () => {};
  const ask = async (name: keyof typeof JOBS, fails: readonly string[]) => {
    redis.clear();
    world.fails = new Set(fails);
    world.ran = [];
    const response = await JOBS[name].run(new Request(`https://marktmorgen.com/api/cron/${name}`) as unknown as NextRequest);
    const body = (await response.json()) as { ok?: boolean; failedPasses?: string[] };
    return [response.status, body.ok, body.failedPasses, world.ran.includes(JOBS[name].last)];
  };
  for (const name of Object.keys(JOBS) as (keyof typeof JOBS)[]) {
    part(`The ${name} job`);
    is("every pass answered: ok", await ask(name, []), [200, true, [], true]);
    for (const pass of JOBS[name].passes) is(`${pass} threw: a failed run that names it, and the last pass still ran`, await ask(name, [pass]), [500, false, [pass], true]);
    is("all of them threw", await ask(name, JOBS[name].passes), [500, false, [...JOBS[name].passes], true]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
