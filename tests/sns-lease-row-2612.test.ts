/**
 * Board #5285, row #2612 (a Codex PR whose review findings stayed open when it merged; released by Claude 3, taken by
 * Claude 5 Jt9). Codex X5's LOWs (with Claude 1's LEVEs) still on main:
 *
 *   - takeSnsReceipt compared the pending value's time with Math.abs. A run that ended midway on a clock 26 to 55
 *     seconds fast was still taken as live at each of SNS's three tries (its policy when none is set), and the notice was
 *     lost. One further ahead was taken over while it could still be acting, which is harmless: that stays.
 *   - docs/ses-delivery-events.md said the calculator charges "all eleven" commands on every retry, where the line
 *     right before it counts eighteen (MAIL_CALLBACK_COMMANDS_PER_ATTEMPT).
 *
 * Synthetic SNS keys; the in-memory Redis of tests/ses-dedup-ack-world.ts.
 */
import { readFileSync } from "node:fs";
import { SNS_CLOCK_SKEW_MS, SNS_RECEIPT_LEASE_MS, SNS_RECEIPT_SECONDS, takeSnsReceipt } from "@/lib/sns-receipt";
import { reset, world } from "./ses-dedup-ack-world";
import { done, is, part } from "./check";

const KEY = "nl:sns:seen:synthetic-sns-lease-2612";
const NOW = Date.UTC(2026, 10, 23, 15, 0, 0);
const pendingAt = (ms: number) => `${ms}.000000001`;
const held = () => world.redis.run(["GET", KEY]);

async function main(): Promise<void> {
  part("Another run's pending value whose time is ahead of our clock by a little is busy, never taken over");
  for (const [label, ahead] of [["2 s ahead", 2_000], ["the most a clock may be fast", SNS_CLOCK_SKEW_MS]] as const) {
    reset();
    const other = pendingAt(NOW + ahead);
    world.redis.run(["SET", KEY, other, "EX", SNS_RECEIPT_SECONDS]);
    is(`${label}: busy`, (await takeSnsReceipt(KEY, NOW)).state, "busy");
    is(`${label}: the other run's value stays`, held(), other);
  }

  part("Control: a pending value past its lease is still taken over");
  reset();
  world.redis.run(["SET", KEY, pendingAt(NOW - SNS_RECEIPT_LEASE_MS - 1_000), "EX", SNS_RECEIPT_SECONDS]);
  is("a value 36 s old is taken over", (await takeSnsReceipt(KEY, NOW)).state, "ours");
  reset();
  world.redis.run(["SET", KEY, pendingAt(NOW - 1_000), "EX", SNS_RECEIPT_SECONDS]);
  is("a value 1 s old is busy", (await takeSnsReceipt(KEY, NOW)).state, "busy");

  part("A time further ahead than a clock may be fast is taken over, so a notice is never held past SNS's retries");
  for (const [label, ahead] of [["just past the most", SNS_CLOCK_SKEW_MS + 1], ["an hour ahead", 3_600_000], ["more than a day ahead", SNS_RECEIPT_SECONDS * 1000 + 60_000]] as const) {
    reset();
    world.redis.run(["SET", KEY, pendingAt(NOW + ahead), "EX", SNS_RECEIPT_SECONDS]);
    is(`${label}: taken over`, (await takeSnsReceipt(KEY, NOW)).state, "ours");
  }

  part("A run that ended midway, on a clock however fast: one of SNS's three tries, 20 s apart, takes the notice");
  const lost: number[] = [];
  const early: number[] = [];
  for (let fast = 0; fast <= 200; fast += 1) {
    reset();
    world.redis.run(["SET", KEY, pendingAt(NOW + fast * 1000), "EX", SNS_RECEIPT_SECONDS]);
    const answers: string[] = [];
    for (const later of [20, 40, 60]) {
      if (answers.at(-1) !== "ours") answers.push((await takeSnsReceipt(KEY, NOW + later * 1000)).state);
    }
    if (answers.at(-1) !== "ours") lost.push(fast);
    if (fast <= 5 && answers[0] === "ours") early.push(fast);
  }
  is("lost on none of them", lost, []);
  is("and a clock that is right, or nearly, is waited for", early, []);

  part("The delivery-events note counts the commands the line before it counts");
  const doc = readFileSync("docs/ses-delivery-events.md", "utf8");
  is("no 'all eleven on every retry'", doc.includes("charges all eleven on every retry"), false);
  is("'all eighteen on every retry'", doc.includes("charges all eighteen on every retry"), true);

  done();
}

void main();
