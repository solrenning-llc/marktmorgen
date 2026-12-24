/**
 * The cost of noteBoughtAgain (lib/learn.ts), the mark a paid checkout leaves for the daily drip job when a student
 * whose row holds an earlier day bought a course again (PR #3369). It runs on every confirmed paid checkout with a
 * course in it (lib/purchase-email.ts, confirmOnce): one HGET of the student's row for each course the order hands
 * over, then one script with one SADD for each course bought again, one DEL of the buyer's kept answer and the SET of
 * the order's mark (issue #5675). An order hands over at most
 * MAX_DELIVERED products (lib/bundle-rules.ts), so every one may be a course. Until this line it had no price in the
 * registry (the Claude 4 AA finding of 21 November 2026, relayed by Claude 4 3rC): unknown is never zero.
 *
 * Holds: at its worst (every product of the order a course, every course bought again) the commands it sends and the
 * rows it reads stay within ORDER_BOUGHT_AGAIN_COMMANDS and ORDER_BOUGHT_AGAIN_BYTES, and the registry prices them on
 * every order of each plan's figure (COST_LINES "order-bought-again") and on the trial's orders (nonPayingWorst).
 * Synthetic: the Redis stand-in only.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MAX_DELIVERED } from "@/lib/bundle-rules";
import { emailKey, noteBoughtAgain } from "@/lib/learn";
import { ORDERS_INCLUDED } from "@/lib/order-rules";
import { NOTE_MARK_SECONDS } from "@/lib/purchase-email";
import type { Store } from "@/lib/store";
import * as registry from "./plan-cost-registry";
import { FAMILIES } from "./store-data-registry";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const { COMMAND, DB_BYTE } = registry;
// Read by name, so this test fails (not the build) while the line is missing.
const commands = (registry as Record<string, unknown>).ORDER_BOUGHT_AGAIN_COMMANDS;
const bytes = (registry as Record<string, unknown>).ORDER_BOUGHT_AGAIN_BYTES;
const perOrder = (registry as Record<string, unknown>).ORDER_BOUGHT_AGAIN;

const store = { handle: "again-school", previousHandles: [], statsId: "7".repeat(32), sid: "8".repeat(32), email: "owner@example.test" } as unknown as Store;
const buyer = "again-buyer@example.test";
const paid = Math.floor(Date.UTC(2026, 5, 1) / 1000);

async function main(): Promise<void> {
  part("An order of MAX_DELIVERED courses, every one bought again");
  redis.clear();
  const courseIds = Array.from({ length: MAX_DELIVERED }, (_, i) => String(i).padStart(32, "c"));
  // The row each course keeps for this student, from an earlier day, at the widest a row is read back.
  const row = JSON.stringify({ e: buyer, s: paid - 400 * 86_400, l: paid - 300 * 86_400, x: paid + 900 * 86_400 });
  await redis.pipeline(courseIds.map((id) => ["HSET", `nl:course:${id}:students`, emailKey(buyer), row]));
  let sent = 0;
  let read = 0;
  const real = redis.pipeline.bind(redis);
  // The script's EVAL and each command it runs are billed; it runs one for each of its keys (held below).
  redis.pipeline = async (list) => {
    for (const command of list) sent += command[0] === "EVAL" ? 1 + Number(command[2]) : 1;
    const replies = await real(list);
    for (const reply of replies) if (typeof reply === "string") read += Buffer.byteLength(reply);
    return replies;
  };
  let known: boolean;
  try {
    known = await noteBoughtAgain(store, courseIds, buyer, paid, { key: "nl:confirm:cs_test_cost:noted", seconds: 600 });
  } finally {
    redis.pipeline = real;
  }
  is("it is noted for every course", known, true);
  console.log(`  at that worst: ${sent} commands and ${read} bytes read back, against ${String(commands)} and ${String(bytes)}`);
  is("it is the worst: every course read, then one script that notes each, lets the kept answer go and writes the mark", sent, 2 * MAX_DELIVERED + 3);
  is("with the note mark's GET before it (lib/purchase-email.ts), the line's commands", commands, sent + 1);
  const markPart = (FAMILIES["nl:confirm:@lib/purchase-email.ts"]?.parts ?? []).find((p) => "per" in p && /noteMarkKey/.test(p.what));
  is("the mark is priced, with the data room, for as long as it is kept", markPart && "per" in markPart ? markPart.days * 86_400 >= NOTE_MARK_SECONDS : false, true);
  is("ORDER_BOUGHT_AGAIN_COMMANDS covers every command it sends", typeof commands === "number" && sent <= commands, true);
  is("ORDER_BOUGHT_AGAIN_BYTES covers every row it reads back", typeof bytes === "number" && read <= bytes, true);

  const { TAKE_SCRIPTS } = await import("@/lib/redis-memory-take");
  let ran = 0;
  TAKE_SCRIPTS["note-bought-again:v1"](() => ((ran += 1), 1), Array.from({ length: MAX_DELIVERED + 2 }, (_, i) => `k${i}`), ["s", "600"]);
  is("the script runs one command for each of its keys, as counted above", ran, MAX_DELIVERED + 2);

  part("The registry prices it on every order");
  is("one order at its worst, its commands and its bytes", typeof perOrder === "number" && typeof commands === "number" && typeof bytes === "number" && perOrder >= commands * COMMAND + bytes * DB_BYTE - 1e-15, true);
  const lines = registry.COST_LINES as unknown as readonly { id: string; monthlyUsd: (tier: "creator" | "pro" | "scale") => number }[];
  const line = lines.find((l) => l.id === "order-bought-again");
  is("the line order-bought-again is in the registry", Boolean(line), true);
  for (const tier of ["creator", "pro", "scale"] as const) {
    is(`${tier}: every order of the plan's figure at that worst`, line && typeof perOrder === "number" ? line.monthlyUsd(tier) >= ORDERS_INCLUDED[tier] * perOrder - 1e-12 : false, true);
  }
  const source = readFileSync(join(process.cwd(), "tests/plan-cost-registry.ts"), "utf8");
  is("the trial's orders pay for it too (nonPayingWorst)", /TRIAL_ORDERS \* \(ORDER_COST \+ ORDER_BOUGHT_AGAIN\)/.test(source), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
