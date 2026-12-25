/**
 * Retained LOW on #5348 (7114073426): both gift and group copiers share the existing 200-command ceiling
 * across purchases and received grants. Over it, no record GET is sent and the copy fails, never silently truncates.
 * Synthetic Redis only. Proposed regression; not executed by Codex L.
 */
import { COPIERS, CALL_PACKAGE_COPY_READS_MAX } from "@/lib/person-copy";
import { buyerField, buyerGiftsKey } from "@/lib/gifts";
import { buyerGroupsKey } from "@/lib/group-buy";
import { importedKey } from "@/lib/imported-purchases";
import { UnknownReplyError } from "@/lib/redis-reply";
import type { ErasureScope } from "@/lib/erasure-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "a-local-key-for-tests-only-0123456789abcdef";
const SID = "a".repeat(32);
const PERSON = "copy-bound@example.test";
// These two copiers use only statsId and email; no other copier runs in this fixture.
const SCOPE = { statsId: SID, email: PERSON } as unknown as ErasureScope;
type Kind = {
  module: "lib/gifts.ts" | "lib/group-buy.ts";
  prefix: string;
  family: string;
  job: string;
  index: (sid: string, field: string) => string;
};
const KINDS: Kind[] = [
  { module: "lib/gifts.ts", prefix: "gft_", family: "gift", job: "gift:", index: buyerGiftsKey },
  { module: "lib/group-buy.ts", prefix: "grp_", family: "grp", job: "group:", index: buyerGroupsKey },
];

function seed(kind: Kind, bought: number, received: number): void {
  redis.clear();
  const id = (n: number) => kind.prefix + n.toString(16).padStart(24, "0");
  const own = Array.from({ length: bought }, (_, i) => id(i + 1));
  const got = Array.from({ length: received }, (_, i) => id(10_001 + i));
  for (const recordId of [...own, ...got]) {
    redis.run(["SET", `nl:${kind.family}:${recordId}`, JSON.stringify({
      id: recordId, s: SID, p: "prod000001", b: buyerField(PERSON),
      to: PERSON, from: "Synthetic", message: "A gift", people: 3, at: 1_790_000_000,
    })]);
  }
  if (own.length) redis.run(["SADD", kind.index(SID, buyerField(PERSON)), ...own]);
  got.forEach((recordId, i) => redis.run(["HSET", importedKey(SID, PERSON), `prod${String(i).padStart(8, "0")}`, JSON.stringify({
    at: 1_790_000_000, job: kind.job + recordId, items: null,
  })]));
}

async function watched(kind: Kind) {
  const real = redis.pipeline.bind(redis);
  const sent: unknown[][] = [];
  redis.pipeline = async (batch) => { sent.push(...batch); return real(batch); };
  try {
    return { rows: await COPIERS[kind.module](SCOPE), error: null, sent };
  } catch (error) {
    return { rows: null, error, sent };
  } finally {
    redis.pipeline = real;
  }
}

async function main(): Promise<void> {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => { throw new Error("unexpected network request"); }) as typeof fetch;
  try {
    const budget = CALL_PACKAGE_COPY_READS_MAX;
    const records = budget - 2; // One SMEMBERS and one HGETALL precede the per-record GETs.
    for (const kind of KINDS) {
      part(`${kind.module}: complete copies at the boundary`);
      for (const [label, bought, received] of [
        ["empty", 0, 0],
        ["only purchases", records, 0],
        ["only received grants", 0, records],
        ["mixed purchases and grants", Math.floor(records / 2), records - Math.floor(records / 2)],
      ] as const) {
        seed(kind, bought, received);
        const run = await watched(kind);
        is(`${label}: no read failure`, run.error, null);
        is(`${label}: every requested record is copied`, run.rows?.length, bought + received);
        is(`${label}: all command reads accounted for`, run.sent.length, 2 + bought + received);
        is(`${label}: within the existing ceiling`, run.sent.length <= budget, true);
      }

      part(`${kind.module}: one record past the boundary never starts record reads`);
      for (const [label, bought, received] of [
        ["purchases", records + 1, 0],
        ["received grants", 0, records + 1],
        ["mixed", Math.floor(records / 2), records - Math.floor(records / 2) + 1],
      ] as const) {
        seed(kind, bought, received);
        const run = await watched(kind);
        is(`${label}: the whole copy fails rather than being cut short`, run.error instanceof UnknownReplyError, true);
        is(`${label}: no gift/group record was read`, run.sent.filter((c) => c[0] === "GET").length, 0);
        is(`${label}: only the buyer-index and grants were read`, run.sent.length, 2);
      }
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
