import type { NextRequest } from "next/server";
import { cronAllowed } from "@/lib/request-guard";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, repliesFor } from "@/lib/redis-reply";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { isSenderConfigured } from "@/lib/email";
import { sendPaydayEmails } from "@/lib/affiliate-payday";
import { settleAllPayPal } from "@/lib/paypal-payouts";
import { idleSweep } from "@/lib/affiliates";
import { readIdleDays } from "@/lib/affiliate-idle-rules";
import { storesAfter } from "@/lib/store";
import { runStoreJob } from "@/lib/store-lock-wait";

/** Long enough to walk every store, short enough to end before the platform does. */
const RUN_MS = 50_000;

/** The most of a run one store's sweep of idle affiliates takes, its creator's Stripe account waited on: a slow one never keeps the stores after it waiting day after day. */
const IDLE_STORE_MS = 15_000;

/**
 * Where the last sweep of idle affiliates stopped, from the start with none: a page of stores (its cursor), and which
 * of its stores were swept, each by its own id. Never by how many: the page is read again, and a store deleted or
 * come meanwhile moves the others in it.
 */
const IDLE_CURSOR_KEY = "nl:aff:idle:cursor";
type IdlePlace = { cursor: string; swept: string[] };

/** That place as kept, or null for anything else. */
function idlePlace(saved: unknown): IdlePlace | null {
  if (saved === null) return { cursor: "0", swept: [] };
  if (typeof saved !== "string") return null;
  try {
    const { cursor, swept } = JSON.parse(saved) as { cursor?: unknown; swept?: unknown };
    if (typeof cursor !== "string" || !/^(0|[1-9]\d{0,19})$/.test(cursor)) return null;
    return Array.isArray(swept) && swept.every((id) => typeof id === "string") ? { cursor, swept: swept as string[] } : null;
  } catch {
    return null;
  }
}

/** The platform stops the function past this, so RUN_MS stays under it. */
export const maxDuration = 60;

/**
 * Run on a schedule by Vercel: first writes into each book what PayPal says
 * it paid from creators' own PayPal (lib/paypal-payouts.ts); then, on the
 * day a creator told their affiliates they pay, sends the batch that is due
 * — or, for a creator who asked, pays it from their PayPal by itself.
 *
 * Last, for a creator who asked for it, warns and later removes affiliates
 * who brought no sale and no lead for the days they chose (630 [HN6](3),
 * lib/affiliates.ts idleSweep), with what is left of the run.
 *
 * Safe to run more than once: each store's month is claimed before its email
 * goes out, a warning is written down on the affiliate once it is sent, and
 * one run at a time.
 */
export async function GET(request: NextRequest) {
  // A scheduled job: every store write inside it waits the job's wait, not a person's (lib/store-lock-wait.ts, #5010 row 182).
  return runStoreJob(() => runJob(request));
}

async function runJob(request: NextRequest) {
  if (!(await cronAllowed(request))) {
    return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!isRedisConfigured() || !isSenderConfigured()) {
    return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
  }
  // One run at a time, on an exact claim (lib/claim-mark.ts, CX-123 rule 24): held by another run is busy; an unknown
  // answer runs nothing this time, and the lock is let go at the end only while it still holds this run's own value.
  const lock = claimValue();
  const got = await claimMark("nl:aff:payday:lock", 300, lock);
  if (got === "taken") return Response.json({ ok: true, busy: true });
  if (got !== "ours") return Response.json({ ok: false, error: "lock_unknown" }, { status: 503 });
  try {
    const started = Date.now();
    const settled = await settleAllPayPal(started + RUN_MS / 3);
    const counts = await sendPaydayEmails(started + RUN_MS);
    // Only with what the payday left: a payment day is never cut short for this, which can wait for tomorrow.
    const idle = counts.complete ? await idleAll(started + RUN_MS) : { warned: 0, removed: 0, complete: false, failed: 0, waiting: 0 };
    // A store whose sweep failed is a failed run, said as the weekly and monthly jobs say it (#4092): its counts kept.
    if (idle.failed > 0) {
      return Response.json({ ok: false, error: "failed", settled, ...counts, idle }, { status: 500, headers: { "Cache-Control": "no-store" } });
    }
    return Response.json({ ok: true, settled, ...counts, idle }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    console.error("sending affiliate payday emails failed", error);
    return Response.json({ ok: false, error: "server_error" }, { status: 500 });
  } finally {
    await releaseMark("nl:aff:payday:lock", lock);
  }
}

/**
 * Every store that asked for idle affiliates to be removed, from where the last run stopped until the deadline, each
 * for IDLE_STORE_MS at the most; the next run goes on from there, and starts again once the last store was reached. One
 * that the end of the run left less than that, and with somebody to look at again, is the next run's first store,
 * unless it was this run's first. A
 * store whose sweep throws is counted in `failed`, one left with somebody to look at again in `waiting`, and the
 * others are still swept; the walk is complete only when it reached the last store with neither (#4092), never when
 * one was only logged.
 */
async function idleAll(deadline: number): Promise<{ warned: number; removed: number; complete: boolean; failed: number; waiting: number }> {
  const out = { warned: 0, removed: 0, complete: false, failed: 0, waiting: 0 };
  // Read exactly: a place that does not read throws, and is not written over with one counted from the start (rule 24).
  const read = repliesFor(await redisPipeline([["GET", IDLE_CURSOR_KEY]]), 1);
  const place = read ? idlePlace(read[0]) : null;
  if (!place) throw new UnknownReplyError("where the last sweep of idle affiliates stopped");
  // Kept before each store it sweeps, so a run the platform cuts short goes on too.
  const keep = async () => {
    const wrote = repliesFor(await redisPipeline([["SET", IDLE_CURSOR_KEY, JSON.stringify(place)]]), 1);
    if (!wrote || wrote[0] !== "OK") throw new UnknownReplyError("where the sweep of idle affiliates stopped");
  };
  let turns = 0;
  for (let step = 0; step < 10_000; step += 1) {
    if (Date.now() >= deadline) return out;
    const { stores, next } = await storesAfter(place.cursor);
    for (const store of stores) {
      if (readIdleDays(store.affiliates.idle) === 0 || !store.statsId || place.swept.includes(store.statsId)) continue;
      if (Date.now() >= deadline) return out;
      // Past this store before it is swept: one that never ends its turn is not the first of every run.
      place.swept.push(store.statsId);
      await keep();
      const left = deadline - Date.now();
      turns += 1;
      try {
        const done = await idleSweep(store, Date.now(), Math.min(deadline, Date.now() + IDLE_STORE_MS));
        out.warned += done.warned;
        out.removed += done.removed;
        if (done.waiting) out.waiting += 1;
        // Cut by the run's end, not by its own share: its turn is not taken as had, or it would be passed over in every
        // run that ends at the same store. The first store of a run keeps its place, so a run always goes on.
        if (done.waiting && turns > 1 && left < IDLE_STORE_MS) {
          place.swept.pop();
          await keep();
          return out;
        }
      } catch (error) {
        out.failed += 1;
        console.error("sweeping idle affiliates failed", error);
      }
    }
    place.cursor = next;
    place.swept = [];
    await keep();
    if (next === "0") break;
  }
  out.complete = out.failed === 0 && out.waiting === 0;
  return out;
}
