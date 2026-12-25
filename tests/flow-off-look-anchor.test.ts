/**
 * Board #5285, row #3428: Claude 3's LOW of 6786137236 (the same as on #3416). A workflow step whose store is
 * switched off is looked at early, a day after the hold began, so a short switch-off holds it a day at most
 * (lib/flow-retry.ts, nextTry). That first look was anchored to when the step began to wait for ANY reason, so a step
 * that had already waited 2 days for the month's allowance, then found its store switched off, skipped the early look
 * and was held 8.25 days (16.5 with one more wait in the run). The run's record now keeps when this step was first
 * looked at while its store was switched off (offAt, lib/flow-runs.ts WAIT_IF_RUN v4), and the early look counts from
 * it; the step's day clock (since) still bounds the whole wait (MAX_WAIT_DAYS_PER_STEP).
 *
 * Synthetic run records; Redis is lib/redis-memory.ts.
 */
import { MAX_WAIT_DAYS_PER_STEP } from "@/lib/flow-limits";
import { SWITCHED_OFF_FIRST_LOOK_SECONDS, nextTry } from "@/lib/flow-retry";
import { countSesParks, countWaits, giveBackRuns, letGoWaitClock } from "@/lib/flow-runs";
import { openRuns } from "./open-runs";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const DAY = 86_400;
const FLOW = "a".repeat(12);
const now = Math.floor(Date.now() / 1000);

async function main(): Promise<void> {
  part("nextTry: the early look counts from the first switched-off look");
  const known = (since: number, offSince?: number) => ({ since, ...(offSince === undefined ? {} : { offSince }) }) as { since: number };
  is("control: a step that began to wait now looks a day later, as before", nextTry("switched_off", 1, now, known(now, now)), now + SWITCHED_OFF_FIRST_LOOK_SECONDS);
  is("a step that waited 2 days for the allowance, first looked at switched off now (n 3): a day later, not 8.25 days", nextTry("switched_off", 3, now, known(now - 2 * DAY, now)), now + SWITCHED_OFF_FIRST_LOOK_SECONDS);
  is("with one more wait in the run (n 5): still a day later, not 16.5 days", nextTry("switched_off", 5, now, known(now - 2 * DAY, now)), now + SWITCHED_OFF_FIRST_LOOK_SECONDS);
  const later = nextTry("switched_off", 4, now, known(now - 3 * DAY, now - DAY - 60));
  is("control: past its early look, the looks left share the step's own days, counted from since, as before", later, nextTry("switched_off", 4, now, known(now - 3 * DAY)));

  // Claude 1's LEVE 1 and Claude 2 upbeat's LEVE on #5347: the early look never goes past the step's own days.
  const lateSince = now - Math.round((MAX_WAIT_DAYS_PER_STEP - 0.5) * DAY);
  is("a step half a day from the end of its days, first looked at switched off now: looked at by its end, not a day on", nextTry("switched_off", 1, now, known(lateSince, now)) <= lateSince + MAX_WAIT_DAYS_PER_STEP * DAY, true);

  part("countWaits: the run's record keeps when this step was first looked at switched off");
  redis.clear();
  const email = "off-look@example.com";
  await openRuns(FLOW, [email], now - 2 * DAY);
  const whole = (await countWaits(FLOW, [email], 0, now - 2 * DAY)).get(email);
  is("control: a whole wait reads as before, with no switched-off look", whole, { waits: 1, offLooks: 0, since: now - 2 * DAY });
  const first = (await countWaits(FLOW, [email], 0, now, true)).get(email);
  is("the first switched-off look: the step's clock from its first wait, the switched-off one from now", [first?.since, (first as { offSince?: number } | null)?.offSince], [now - 2 * DAY, now]);
  const second = (await countWaits(FLOW, [email], 0, now + DAY, true)).get(email);
  is("the next look keeps both", [second?.since, (second as { offSince?: number } | null)?.offSince], [now - 2 * DAY, now]);
  const next = (await countWaits(FLOW, [email], 1, now + 2 * DAY, true)).get(email);
  is("a later step's first switched-off look starts its own", (next as { offSince?: number } | null)?.offSince, now + 2 * DAY);
  // Claude 1's NIT on #5347: switched off, back on (a whole wait of the same step counted), then off again: the second
  // switch-off gets its own early look, from its own first look.
  const again = "off-again@example.com";
  await openRuns(FLOW, [again], now);
  await countWaits(FLOW, [again], 0, now, true);
  await countWaits(FLOW, [again], 0, now + DAY);
  const offAgain = (await countWaits(FLOW, [again], 0, now + 3 * DAY, true)).get(again);
  is("a second switch-off on the same step, after a whole wait, starts its own clock", (offAgain as { offSince?: number } | null)?.offSince, now + 3 * DAY);
  // Switched off, back on with no room at Amazon SES (parked, which counts no wait), then off again: its own day too.
  for (const [how, letGo] of [
    ["a park for room at Amazon SES", (who: string) => countSesParks(FLOW, [who], 0, now + DAY)],
    ["a wait for that room that counts nothing", (who: string) => letGoWaitClock(FLOW, [who])],
  ] as [string, (who: string) => Promise<unknown>][]) {
    const parked = `off-${how.length}@example.com`;
    await openRuns(FLOW, [parked], now);
    await countWaits(FLOW, [parked], 0, now, true);
    await letGo(parked);
    const look = (await countWaits(FLOW, [parked], 0, now + 3 * DAY, true)).get(parked) as { since: number; offLooks: number; offSince?: number };
    is(`a second switch-off after ${how} starts its own clock`, [look.offSince, nextTry("switched_off", look.offLooks, now + 3 * DAY, look)], [now + 3 * DAY, now + 3 * DAY + SWITCHED_OFF_FIRST_LOOK_SECONDS]);
  }

  part("Places given back after the day's count went with its store still end by themselves");
  await giveBackRuns("l".repeat(16), 1, now);
  const days = redis.keys().filter((key) => key.startsWith("nl:wf:day:"));
  is("one count, with an end", [days.length, days.every((key) => Number(redis.run(["TTL", key])) > 0)], [1, true]);
  done();
}

void main();
