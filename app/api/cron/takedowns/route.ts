import type { NextRequest } from "next/server";
import { cronAllowed } from "@/lib/request-guard";
import { isRedisConfigured } from "@/lib/redis";
import { settleHeld } from "@/lib/takedown";
import { watchDomains } from "@/lib/domain-watch";
import { runStoreJob } from "@/lib/store-lock-wait";

export const maxDuration = 300;
/** The domains' check has this long of its own, however long the links took, up to this long after the run began: the stores in hand still end inside maxDuration. */
const DOMAINS_MS = 90_000;
const DOMAINS_UNTIL_MS = 240_000;

/**
 * Run every day by Vercel: links held after a copyright notice (lib/takedown-hold.ts) go back once their
 * counter-notice is 12 full weekdays old, and are deleted when their window ends without one, or after the sender
 * said they went to court (lib/takedown.ts, settleHeld). One run at a time; what cannot be read is left as it is and
 * looked at again. Then the TXT record of every store's own domain is looked for again (lib/domain-watch.ts), whatever
 * came of the links. Nobody else can start it: only Vercel's scheduled call carries the secret.
 */
export async function GET(request: NextRequest) {
  // A scheduled job: every store write inside it waits the job's wait, not a person's (lib/store-lock-wait.ts, #5010 row 182).
  return runStoreJob(() => runJob(request));
}

async function runJob(request: NextRequest) {
  if (!(await cronAllowed(request))) {
    return new Response("Unauthorized", { status: 401, headers: { "Cache-Control": "no-store" } });
  }
  if (!isRedisConfigured()) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
  const started = Date.now();
  const counts = await settleHeld(started).catch((error) => {
    console.error("settling held links failed", error);
    return null;
  });
  const domains = await watchDomains(Math.min(Date.now() + DOMAINS_MS, started + DOMAINS_UNTIL_MS)).catch((error) => {
    console.error("looking for the domains' proofs again failed", error);
    return null;
  });
  console.log(`takedowns: ${JSON.stringify(counts)}; domains: ${JSON.stringify(domains)}`);
  const ok = counts?.failed === 0 && domains?.failed === 0;
  return Response.json({ ok, counts, domains }, { status: ok ? 200 : 500, headers: { "Cache-Control": "no-store" } });
}
