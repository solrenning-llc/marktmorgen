import type { NextRequest } from "next/server";
import { cronAllowed } from "@/lib/request-guard";
import { withCutoff } from "@/lib/fetch-timeout";
import { isRedisConfigured } from "@/lib/redis";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { isBillingConfigured } from "@/lib/billing";
import { sendFailedPlanNotices, sendReminders } from "@/lib/billing-reminders";
import { runBreaks } from "@/lib/plan-pause";
import { PLAN_BREAKS_ENABLED } from "@/lib/plan-pause-rules";
import { sendTrialNudges } from "@/lib/trial-nudges";
import { sendDueReminders } from "@/lib/payment-requests";
import { runStoreJob } from "@/lib/store-lock-wait";

/** Four passes over our subscriptions, one after another. */
export const maxDuration = 60;

/**
 * Run on a schedule by Vercel: warns every creator before a trial turns into
 * a charge, and before a yearly plan renews, and tells one whose payment
 * failed where to pay it. And ends the breaks creators chose: told a week
 * before, and the plan started again on the day (lib/plan-pause.ts). And
 * writes twice during a trial to a store that has not sold yet, with the one
 * step that would help it most (lib/trial-nudges.ts). And reminds the
 * people a creator sent a payment request, on the days the creator chose
 * (lib/payment-requests.ts).
 *
 * Safe to run more than once: each charge is warned of once, only to the person
 * paying it, and one run at a time.
 */
export async function GET(request: NextRequest) {
  // A scheduled job: every store write inside it waits the job's wait, not a person's (lib/store-lock-wait.ts, #5010 row 182).
  return runStoreJob(() => runJob(request));
}

async function runJob(request: NextRequest) {
  const started = Date.now();
  // Vercel sends the secret with every scheduled run, compared here in
  // constant time. Without one set, only a local development server runs the
  // job on request; in production that is a closed door, not an open one.
  if (!(await cronAllowed(request))) {
    return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!isRedisConfigured() || !isBillingConfigured()) {
    return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
  }
  // One run at a time, on an exact claim (lib/claim-mark.ts): held by another run is busy; an unknown answer
  // runs nothing this time, and the lock is let go at the end only while it still holds this run's own value.
  const lock = claimValue();
  const got = await claimMark("nl:remind:lock", 300, lock);
  if (got === "taken") return Response.json({ ok: true, busy: true });
  if (got !== "ours") return Response.json({ ok: false, error: "lock_unknown" }, { status: 503 });
  try {
    // Every request inside is given up by 55 s (lib/fetch-timeout.ts), so the run ends inside the sixty Vercel gives
    // it, and the lock is let go below, outside that cutoff, while it still holds this run's value.
    return await withCutoff(started + 55_000, () => passes(started));
  } finally {
    await releaseMark("nl:remind:lock", lock);
  }
}

async function passes(started: number): Promise<Response> {
  // Every pass that threw is named, the ones after it still run, and the run answers ok only when none did, as the
  // import job does (#4091).
  const failedPasses: string[] = [];
  try {
    // Null in the answer for a pass that threw (no field at all for the reminders' own counts), never a made-up
    // "nothing was due".
    const threw = (name: string) => (error: unknown) => {
      failedPasses.push(name);
      console.error(`${name} failed`, error);
      return null;
    };
    const counts = await sendReminders().catch(threw("sendReminders"));
    const failed = await sendFailedPlanNotices().catch(threw("sendFailedPlanNotices"));
    const breaks = PLAN_BREAKS_ENABLED ? await runBreaks().catch(threw("runBreaks")) : { told: 0, restarted: 0, failed: 0, dropped: 0 };
    // Trial nudges start no new nudge after 30 s, or 10 s after the passes before them when those ran late, never
    // after 40 s, and carry on the next day where they stopped (lib/trial-nudges.ts); a pass that fails is said,
    // and the payment request reminders still run.
    const nudges = await sendTrialNudges(undefined, Math.min(started + 40_000, Math.max(started + 30_000, Date.now() + 10_000))).catch((error) => {
      failedPasses.push("sendTrialNudges");
      console.error("sending trial nudges failed", error);
      return { error: "failed" as const };
    });
    // Creators' payment requests still unpaid, reminded on the day they asked for (lib/payment-requests.ts), in a
    // slice of their own after the nudges' deadline, and a few seconds even when the passes before ran late. A pass
    // that threw is said as such, never as "nothing was due" (#4278); the reminders stay on their list.
    const requests = await sendDueReminders(Math.min(started + 52_000, Math.max(started + 48_000, Date.now() + 5_000))).catch((error) => {
      failedPasses.push("sendDueReminders");
      console.error("sending payment request reminders failed", error);
      return null;
    });
    const ok = failedPasses.length === 0;
    return Response.json(
      { ok, ...counts, failedPayments: failed, breaks, nudges, requests, ...(requests === null ? { requestsFailed: true } : {}), failedPasses },
      { status: ok ? 200 : 500, headers: { "Cache-Control": "no-store" } },
    );
  } catch (error) {
    console.error("sending billing reminders failed", error);
    return Response.json({ ok: false, error: "server_error", failedPasses }, { status: 500 });
  }
}
