/**
 * Runs opened as lib/flows.ts startFlows opens them (lib/flow-runs.ts openRuns), for tests that begin with a run
 * already there: each person's start is claimed first, and none of them was deleted.
 */
import * as flowRuns from "@/lib/flow-runs";
import { redisPipeline } from "@/lib/redis";

export async function openRuns(flowId: string, emails: string[], nowSeconds?: number, listId = "a".repeat(32)): Promise<void> {
  const people = emails.map((email) => ({ email, claimKey: `test:start:${flowId}:${email}` }));
  await redisPipeline(people.map(({ claimKey }) => ["SET", claimKey, "pending"]));
  const opened = await flowRuns.openRuns(flowId, listId, people, { claim: "pending", erasedWithin: 900 }, nowSeconds);
  if (opened.some((yes) => !yes)) throw new Error("a test's run did not open");
  await redisPipeline(people.map(({ claimKey }) => ["DEL", claimKey]));
}
