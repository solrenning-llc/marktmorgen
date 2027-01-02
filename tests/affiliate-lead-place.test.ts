/**
 * A lead is kept under its own id. One read under another's was decided by the id written inside it, so the decision
 * made a second record and left the first as it was (#5165). Synthetic records on the in-memory Redis.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type LeadRecord, leadsKey } from "@/lib/affiliate-lead-rules";
import { decideLeads, leadId, readLeads } from "@/lib/affiliate-leads";
import { UnknownReplyError } from "@/lib/redis-reply";
import { claimHandle, ensureStatsId, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";

test("a lead under another's place is not read, and no decision on it writes anything", async () => {
  redis.clear();
  await claimHandle("owner@leadplace.example", "leadplace", "Lead Place", "");
  await ensureStatsId("owner@leadplace.example");
  const store = (await storeForEmail("owner@leadplace.example"))!;
  const key = leadsKey(store.statsId!);
  const [own, other] = ["ana@leadplace.example", "ben@leadplace.example"].map((email) => leadId(store.statsId!, email));
  const lead: LeadRecord = {
    id: own, aff: "aaaaaaaaaaaa", kind: "signup", at: Math.floor(Date.now() / 1000) - 86_400, end: 0, ref: "", pi: "", paid: 0, title: "",
    email: "ana@leadplace.example", cents: 500, currency: "usd", hold: 0, daily: 10, budget: 10_000, state: "open", d: 0, why: "",
  };
  redis.run(["HSET", key, other, JSON.stringify(lead)]);
  await assert.rejects(() => readLeads(store), UnknownReplyError);
  await assert.rejects(() => decideLeads(store, [own], "approve"), UnknownReplyError);
  assert.deepEqual(redis.run(["HGETALL", key]), [other, JSON.stringify(lead)]);

  redis.run(["DEL", key]);
  redis.run(["HSET", key, own, JSON.stringify(lead)]);
  assert.deepEqual(await decideLeads(store, [own], "approve"), { ok: true, changed: 1 });
  assert.equal((await readLeads(store))[0].state, "approved");
});
