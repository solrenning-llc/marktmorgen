/**
 * The numeric limits of workflows (sequences), in one place, browser-safe, so
 * the studio shows exactly what the server enforces (added 17 October 2026).
 *
 *   - MAX_STEPS: steps in one workflow. Branches only ever jump forward
 *     (lib/flow-paths.ts), so one run visits each step at most once and its
 *     history has a fixed ceiling.
 *   - MAX_FLOWS: workflows a store may keep, paused or active.
 *   - Active workflows by plan: how many may be switched on at once.
 *   - Runs a day by plan: new runs a store may start in one UTC day, across
 *     all its workflows. A start past it is refused before anything is
 *     written for that person, and counted so the studio can say so.
 *
 * Every email a workflow sends is still drawn from the store's monthly email
 * allowance (lib/mail.ts, reserve), before it is sent, and since 17 October
 * 2026 so is its notice to the owner (lib/mail.ts, takeFromMonth). The daily run ceiling
 * bounds what is not email: the database commands each step and its history
 * cost and the webhooks a step queues (lib/webhooks.ts keeps its own retry
 * ceiling).
 *
 * Worst case per run, for the margin review: MAX_STEPS steps, each at most
 * HISTORY_COMMANDS_PER_STEP history commands, QUEUE_COMMANDS_PER_STEP queue
 * and contact commands and ACTION_COMMANDS_PER_STEP of its own, plus RUN_START_COMMANDS once. These are ceilings for
 * the review's arithmetic, not measured averages.
 */
import type { Tier } from "@/lib/plan";

export const MAX_STEPS = 20;
export const MAX_FLOWS = 20;

/** Active workflows at once. A store in its free trial has the trial's number. */
export const ACTIVE_FLOWS_BY_TIER: Record<Tier, number> = { creator: 0, pro: 10, scale: 20 };
export const TRIAL_ACTIVE_FLOWS = 3;

/**
 * New runs a store may start in one UTC day, all workflows together.
 *
 * 300 on Studio and 600 on Scale until 17 October 2026: at WORST_COMMANDS_PER_RUN
 * that is $5.73 and $11.46 of database commands a month, which neither plan
 * keeps the owner's 60% after tax with when paid by the year
 * (tests/plan-cost-registry.ts). 25 a day is 775 people a month started on
 * Studio and 40 a day 1,240 on Scale, about what each plan's monthly emails
 * reach at six emails a person. The free trial goes from 50 to 10.
 *
 * 25, 40 and 10 until 18 October 2026, when a run's waits and the creator's
 * "try it again" were bounded and counted in WORST_COMMANDS_PER_RUN (308 to
 * 419 commands, below): at the same plans' rooms that is 18 on Studio, 29 on
 * Scale and 7 during the free trial, so each plan's workflows cost no more
 * than before (18 x 419 < 25 x 308, 29 x 419 < 40 x 308, 7 x 419 < 10 x 308).
 * 18 a day is 558 people a month on Studio, 29 a day 899 on Scale.
 */
export const DAILY_RUNS_BY_TIER: Record<Tier, number> = { creator: 0, pro: 18, scale: 29 };
export const TRIAL_DAILY_RUNS = 7;

/** Events one run keeps in its history: a start, each step's attempt and outcome, and its end. */
export const MAX_RUN_EVENTS = 2 + MAX_STEPS * 3;
/** Runs listed per workflow in the studio, most recent first. */
export const RUNS_LISTED = 50;
/** How long a run and its history are kept: as long as the start itself is remembered. */
export const RUN_KEEP_SECONDS = 400 * 86_400;
/**
 * The most runs one workflow can keep: a person starts it at most once while
 * the start is remembered (RUN_KEEP_SECONDS), and a store starts at most its
 * plan's runs a day across all its workflows. A ceiling by construction, not
 * a trim (lib/flow-runs.ts), so every run in it can still be erased.
 */
export const MAX_RUNS_KEPT_PER_FLOW = Math.max(...Object.values(DAILY_RUNS_BY_TIER), TRIAL_DAILY_RUNS) * Math.ceil(RUN_KEEP_SECONDS / 86_400);

/**
 * Waits, bounded (18 October 2026). A step that cannot go yet (the month's
 * emails ran out, no room to send today, email to the list is paused, the
 * deals board could not be read) is tried again later, by itself, and that
 * is a retry like any other: it costs database commands each time. Until
 * this date nothing counted them, so a run could wait and be tried again
 * every few hours for as long as the cause lasted, and none of it was in
 * WORST_COMMANDS_PER_RUN.
 *
 *   - MAX_WAITS_PER_RUN: times one run may wait, all its steps together (a
 *     look while the store is switched off counts as half a wait, since
 *     9 November 2026: SWITCHED_OFF_LOOKS_PER_WAIT below). A
 *     wait for something with a known end (the month turning, the next UTC
 *     day, a pause's end) is tried once, at that end; anything else is tried
 *     again with a growing delay (lib/flow-retry.ts). One more wait past it
 *     and the run stops there, nothing done at that step, and its history
 *     says why.
 *   - MAX_WAIT_DAYS_PER_STEP: the longest one step may keep waiting, from its
 *     first wait.
 *   - MAX_RETRIES_BY_YOU: times the creator may choose "try it again" for a
 *     held run. Each runs the step again (it may arrive twice), so each is
 *     counted as one more step in the worst case.
 */
export const MAX_WAITS_PER_RUN = 3;
export const MAX_WAIT_DAYS_PER_STEP = 35;
export const MAX_RETRIES_BY_YOU = 1;

/** Ceilings for the margin review's per-run arithmetic. */
// Every figure below counts what Upstash bills: each command once, and for a script its EVAL and every command inside it
// (#3966). Until 26 December 2026 most scripts were counted as one command, so a step was priced at 17 and costs up to 74.
// A run's own start for one person (tests/flow-run-start-commands.test.ts): the store's workflows and the person read
// (2), which of the workflows they are in already, when the same moment starts more than one (1), the claim that the person starts it once (1), the day's runs counted (2), the store's data room
// (takeDataCommands of one slot: 10), the run's
// record with its index (FLOW_RUN_OPEN: 12), and its first step queued with the start's 400-day mark (FLOW_QUEUED, its
// EVAL and four inside: 5).
export const RUN_START_COMMANDS = 33;
/** One step's history: the attempt written down (CLAIM_IF_RUN, its EVAL and ten inside) and settled (SETTLE_IF_OPEN, its EVAL and eight inside). */
export const HISTORY_COMMANDS_PER_STEP = 20;
/**
 * The queue's own commands for one person's step (the dearest case: a batch shares most of them): the job's four scans, the
 * take from the queue (3), the store and its workflows (3), the person's row (1), their lease entry with their run's
 * generation (3), when their run last moved, for a workflow whose steps changed places (1), the product, the course and
 * where they are in it, for a condition on one (4), the lease read again (1), the next step queued while leased, with
 * its tally (4), and the lease let go (3).
 */
export const QUEUE_COMMANDS_PER_STEP = 27;
/**
 * What the step itself does, for the dearest action: a deal given to whoever on the team has the fewest (the lock taken,
 * extended and let go: 7, the pipelines and stages, the deals, the team and the deal read again: 5, the store's data
 * room: 10, and the deal's write: 5). An email's own sending is priced with the email, and a workflow that a step starts with that run's start.
 * A label that starts other workflows costs no more however many they are: who is in them is read in one command, and
 * once one is refused today the others are not tried (lib/flows.ts, startFlows).
 * tests/flow-step-commands.test.ts measures every kind of step but the email against the three together.
 */
export const ACTION_COMMANDS_PER_STEP = 27;
/**
 * The store's workflows at the most, in bytes, read whole at a run's start and once in every run of the job that has a
 * step of theirs due: they are kept as one record, and Upstash takes no request above 10 MB.
 */
export const FLOWS_READ_BYTES = 10_000_000;
/**
 * One wait, at the most, for a batch of one person (the dearest case; a
 * batch shares its reads): the job's queue scans, take and lease (6), the
 * store and its workflows (3), the person's row and their lease entry, read
 * together (2: a stop step of another workflow removes that entry), the
 * attempt claimed and written (2), what the send read before stopping (up to 9 when the
 * month's emails ran out: the pause, the day, the sender, the month's count
 * taken and given back), the wait counted (3), the attempt cleared and taken
 * back out of the history (4), the step put back in the queue only while
 * the lease entry is still there (1, one script: QUEUE_IF_LEASED in
 * lib/flows.ts), and the lease let go (1). Measured at 22 for a wait on the
 * day's room and 31 for the month's emails (tests/workflow-retries.test.ts,
 * 4 November 2026, with the lease read); 32 with room to spare. One more since
 * 14 November 2026: the run's last move, read with the row and the lease entry
 * for a workflow whose steps changed places (lib/flows.ts, Flow.layoutAt): 33.
 * Since 23 November 2026 the wait counted is priced as WAIT_COUNTED_COMMANDS, its
 * script's EVAL and every command inside it, not 3 (Claude 5 ibuF's LEVE on
 * #5347): measured so at 27 for a wait on the day's room and 34 for the
 * month's emails, and at 22 for a look while the store is switched off. A
 * look counts as half a wait (SWITCHED_OFF_LOOKS_PER_WAIT), so a wait is
 * priced at twice the look: 44. Since 26 December 2026 every other script
 * counts its inside too (#3966): measured at 53, 60 and, for the look, 30;
 * 62 with the run's last move read in either of the two looks. WORST_COMMANDS_PER_RUN
 * prices each counted wait at the dearer SES_COUNTED_WAIT_COMMANDS_PER_TRY.
 */
export const WAIT_COMMANDS_PER_TRY = 62;
/**
 * The wait counted on a run (countWaits, WAIT_IF_RUN in lib/flow-runs.ts): one EVAL and the nine commands its script
 * can send inside it (EXISTS, the generation's HGET, HINCRBY, the other field's HGET, offAt's HDEL or HGET and HSET,
 * waitAt's HGET and HSET). tests/flow-wait-inside.test.ts counts them in the script itself.
 */
export const WAIT_COUNTED_COMMANDS = 10;
/**
 * Waiting only for room at Amazon SES (ALL-160, 12 November 2026; the owner's
 * rule LC: email waits in the Amazon queue and is never discarded). Until this
 * date such a wait was counted like any other, so after MAX_WAITS_PER_RUN
 * waits (about two hours of growing delays) the run stopped and the email was
 * never sent. Now it is not counted against MAX_WAITS_PER_RUN or
 * MAX_WAIT_DAYS_PER_STEP: the step stays in the queue, parked
 * (SES_PARK_SCORE in lib/flows.ts), for as long as it takes, and costs no
 * command while it is parked. The scheduled job wakes parked steps only when
 * Amazon's room is confirmed, at most SES_WAKE_PER_JOB a job, oldest first.
 *
 *   - SES_WAIT_COMMANDS_PER_TRY: one try that meets no SES room, for a batch
 *     of one person (the dearest case): everything WAIT_COMMANDS_PER_TRY
 *     counts, with the send's own reads of Amazon's room (the account's state
 *     read and written back, the 25 hourly counts of the last 24 hours, the
 *     monthly notice's mark) instead of the wait counted, and the step's
 *     day clock let go (1). Measured in tests/flow-ses-wait-queue.test.ts.
 *     Since 15 November 2026 the try also reads whether Amazon is ready (a
 *     step parks without a bound only then) and counts the park on the run
 *     with the time it was first parked (lib/flow-runs.ts, countSesParks):
 *     measured at 61 with Amazon's 24 hours read in full; 64 with room.
 *     Since 17 November 2026 the park is one script counted only while the
 *     run is there (PARK_IF_RUN, Claude 3 local's HIGH on #4234), priced as
 *     its call and its six inside: three more than the four commands it
 *     replaced, so 67. Since 26 December 2026 every script counts its
 *     inside (#3966): three less than the counted wait below, 98.
 *   - SES_WAKE_COMMANDS_PER_TRY: the step woken (1).
 *   - SES_WAITS_PER_RUN: every try a run can make other than a woken one can
 *     meet no room once: each step's first try, each "try it again", each
 *     retry after an ordinary wait.
 *   - SES_PARKS_PER_RUN: a woken step meets no room again when room confirmed
 *     for it was taken in between by another send (nothing holds Amazon's room
 *     for it), and is parked again. Since 15 November 2026 every park is
 *     counted on the run (lib/flow-runs.ts, countSesParks), at most
 *     SES_PARKS_PER_RUN, the same number WORST_COMMANDS_PER_RUN prices; past
 *     it the step waits as any other wait does, counted against
 *     MAX_WAITS_PER_RUN, and the run stops with a note that says why. Until
 *     then such re-parks were uncounted (reviews of #4246, clouds F and G):
 *     a run's commands had no ceiling while Amazon stayed near full.
 *   - Parking without a bound only when Amazon SES is set up and its state is
 *     read (lib/flows.ts, waitOrStop): otherwise nothing could ever wake the
 *     step, and the wait is counted as before (review of #4246, cloud B).
 */
export const SES_WAIT_COMMANDS_PER_TRY = 98;
export const SES_WAKE_COMMANDS_PER_TRY = 1;
export const SES_WAITS_PER_RUN = MAX_STEPS + MAX_RETRIES_BY_YOU + MAX_WAITS_PER_RUN;
export const SES_PARKS_PER_RUN = SES_WAITS_PER_RUN;
/** Parked steps one scheduled job wakes at the most, and never more than Amazon's confirmed room. */
export const SES_WAKE_PER_JOB = 300;
/**
 * The job's own commands to look for parked steps (1) and, only when there
 * are some, to read Amazon's room (the state read and written back, 2, and
 * the 25 hourly counts): a company cost of the five-minute job, not a run's.
 */
export const SES_WAKE_JOB_COMMANDS = 1 + 2 + 25;
/**
 * The scheduled mail job's runs a day (vercel.json: /api/cron/mail every five minutes), each looking for parked steps
 * at SES_WAKE_JOB_COMMANDS at the most: priced, whole, on every plan's workflows line (tests/plan-cost-registry.ts).
 */
export const SES_WAKE_JOBS_PER_DAY = 288;
/**
 * One counted wait whose try was for room at Amazon SES, past SES_PARKS_PER_RUN or with SES not ready (lib/flows.ts,
 * waitOrStop): the try reads Amazon's state and its 24 hours as any SES try does, and the wait is counted as any other.
 * Measured at 65 in tests/flow-ses-over-cap.test.ts (15 November 2026, review of #4246 by Claude 4 cloud AA); 68 with
 * room; 71 since the park is one guarded script priced with its six inside (PARK_IF_RUN, #4234), three more than the
 * four commands it replaced. Since 23 November 2026 the tests count every command inside the wait's and the park's
 * scripts (tests/flow-wait-inside.ts): measured so at 72 (Claude 5 icFoe's LEVE on #5347), 75 with the same room of
 * three. Since 26 December 2026 every other script counts its inside too (#3966): measured at 98, 101 with that room. WORST_COMMANDS_PER_RUN prices each of the MAX_WAITS_PER_RUN counted waits at the dearer of this and
 * WAIT_COMMANDS_PER_TRY, since any of them may be such a try.
 */
export const SES_COUNTED_WAIT_COMMANDS_PER_TRY = 101;
/**
 * A look at a step waiting while its store is switched off (lib/flow-retry.ts) reads only the queue, the store, its
 * workflows and the run's count, and puts the step back: measured at 13 commands for a batch of one person, the step's
 * first wait included (tests/suspended-store-mail.test.ts, 9 November 2026); 22 since 23 November 2026, with the
 * commands inside the wait's script counted (WAIT_COUNTED_COMMANDS), and 30 with every script's (#3966), at most half of WAIT_COMMANDS_PER_TRY. So
 * it counts as half a wait against MAX_WAITS_PER_RUN: a run may look SWITCHED_OFF_LOOKS_PER_WAIT times for each wait
 * it has left, and its commands stay within MAX_WAITS_PER_RUN × WAIT_COMMANDS_PER_TRY below.
 */
export const SWITCHED_OFF_LOOKS_PER_WAIT = 2;
export const SWITCHED_OFF_LOOK_COMMANDS = WAIT_COMMANDS_PER_TRY / SWITCHED_OFF_LOOKS_PER_WAIT;
export const WORST_COMMANDS_PER_RUN =
  RUN_START_COMMANDS +
  (MAX_STEPS + MAX_RETRIES_BY_YOU) * (HISTORY_COMMANDS_PER_STEP + QUEUE_COMMANDS_PER_STEP + ACTION_COMMANDS_PER_STEP) +
  MAX_WAITS_PER_RUN * Math.max(WAIT_COMMANDS_PER_TRY, SES_COUNTED_WAIT_COMMANDS_PER_TRY) +
  SES_WAITS_PER_RUN * (SES_WAIT_COMMANDS_PER_TRY + SES_WAKE_COMMANDS_PER_TRY);

type PlanView = { tier: Tier; subscriptionActive: boolean; trialEnds: number };
const inTrial = (store: PlanView, nowSeconds: number) => store.trialEnds > nowSeconds;
const paid = (store: PlanView) => store.subscriptionActive && (store.tier === "pro" || store.tier === "scale");

/** How many workflows this store may have switched on at once. */
export function activeFlowLimit(store: PlanView, nowSeconds = Date.now() / 1000): number {
  if (!paid(store)) return 0;
  return inTrial(store, nowSeconds) ? TRIAL_ACTIVE_FLOWS : ACTIVE_FLOWS_BY_TIER[store.tier];
}

/** How many new runs this store may start in one UTC day. */
export function dailyRunLimit(store: PlanView, nowSeconds = Date.now() / 1000): number {
  if (!paid(store)) return 0;
  return inTrial(store, nowSeconds) ? TRIAL_DAILY_RUNS : DAILY_RUNS_BY_TIER[store.tier];
}

/**
 * The active workflows that may start new runs: the oldest switched on first,
 * up to the plan's number. A store that moved to a smaller plan keeps its
 * workflows; the newest of them simply start nobody new until fewer are on.
 */
export function startableFlows<F extends { active: boolean; createdAt: number; id: string }>(flows: readonly F[], limit: number): F[] {
  const on = flows.filter((f) => f.active).sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  const allowed = new Set(on.slice(0, Math.max(0, limit)).map((f) => f.id));
  return flows.filter((f) => allowed.has(f.id));
}

/** The limits as the commercial review captures them (lib/commercial-margin.ts). */
export const WORKFLOW_LIMITS = {
  maxSteps: MAX_STEPS,
  maxFlows: MAX_FLOWS,
  activeByTier: ACTIVE_FLOWS_BY_TIER,
  trialActive: TRIAL_ACTIVE_FLOWS,
  dailyRunsByTier: DAILY_RUNS_BY_TIER,
  trialDailyRuns: TRIAL_DAILY_RUNS,
  maxRunEvents: MAX_RUN_EVENTS,
  runKeepSeconds: RUN_KEEP_SECONDS,
  worstCommandsPerRun: WORST_COMMANDS_PER_RUN,
  maxWaitsPerRun: MAX_WAITS_PER_RUN,
  maxWaitDaysPerStep: MAX_WAIT_DAYS_PER_STEP,
  maxRetriesByYou: MAX_RETRIES_BY_YOU,
  emailsDrawFromMonthlyAllowance: true,
  ownerNoticesDrawFromMonthlyAllowance: true,
  webhooksUseStoreEndpointsAndRetryCeiling: true,
  uncertainOutcomesHoldTheRun: true,
} as const;

/** The limits in one sentence, for the help and feature pages. */
export function workflowLimitWords(): string {
  return `Up to ${MAX_FLOWS} workflows of up to ${MAX_STEPS} steps each, one condition per step. Switched on at once: ${ACTIVE_FLOWS_BY_TIER.pro} on Studio, ${ACTIVE_FLOWS_BY_TIER.scale} on Scale, ${TRIAL_ACTIVE_FLOWS} during the free trial. New runs a day, all workflows together: ${DAILY_RUNS_BY_TIER.pro.toLocaleString("en-US")} on Studio, ${DAILY_RUNS_BY_TIER.scale.toLocaleString("en-US")} on Scale, ${TRIAL_DAILY_RUNS} during the free trial; past that, nobody more is started that day (UTC), and your studio counts them.`;
}
