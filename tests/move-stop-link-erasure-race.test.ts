/**
 * A moved member's stop link is written only while its erasure note is still there (#5010 row 103, issue #5203;
 * Codex G, G-20261119-0934-defect-move-stop-erasure-race-fix). moveStopLink notes the link for erasure first and wrote
 * the grant, which holds the member's address, in a separate SET afterwards; an erasure of that address finishing in
 * between (forgetNoted) took the note away and the late SET put the grant back for 400 days with no note left, so no
 * later erasure could find it. Synthetic only: Redis is lib/redis-memory.ts, the address is made up.
 */
import { moveStopLink } from "@/lib/checkout-recovery";
import { listFor } from "@/lib/imports";
import { claimHandle, ensureStatsId, storeForEmail } from "@/lib/store";
import { forgetNoted } from "@/lib/erasure-index";
import type { Store } from "@/lib/store";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const STATS = "c".repeat(32);
const LIST = "d".repeat(32);
const store = { statsId: STATS, listId: LIST, handle: "race-shop", name: "Race Shop" } as unknown as Store;
const member = "moved-member@example.test";

/** Runs moveStopLink with `between` run right after the pipeline that writes the erasure notes. */
async function withBetween(between: () => Promise<void>): Promise<{ threw: boolean; error: string; sent: (string | number)[][] }> {
  const original = redis.pipeline.bind(redis);
  const sent: (string | number)[][] = [];
  let noted = false;
  redis.pipeline = async (batch: (string | number)[][]) => {
    sent.push(...batch);
    const replies = await original(batch);
    if (!noted && batch.some((c) => c[0] === "ZADD" && String(c[1]).startsWith("nl:erase:ix:"))) {
      noted = true;
      redis.pipeline = original;
      await between();
      redis.pipeline = async (next: (string | number)[][]) => {
        sent.push(...next);
        return original(next);
      };
    }
    return replies;
  };
  try {
    await moveStopLink(store, member, LIST);
    return { threw: false, error: "", sent };
  } catch (error) {
    return { threw: true, error: String((error as Error)?.message ?? error), sent };
  } finally {
    redis.pipeline = original;
  }
}

/** Every stop-link grant kept, read the way Redis lists keys. */
const linkKeys = () => (redis.run(["SCAN", 0, "MATCH", "nl:recover:link:*", "COUNT", 10_000]) as [string, string[]])[1];

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_move_stop_race_only_a_stand_in";

  part("An erasure of the address that finishes between the note and the link leaves no link behind");
  {
    redis.clear();
    const got = await withBetween(async () => {
      await forgetNoted(STATS, member);
    });
    is("the link is refused, and why is said: nothing is sent with it", [got.threw, got.error.includes("address was erased")], [true, true]);
    is("and no grant holding the address is written", linkKeys(), []);
    is("the write is one step that checks the note (no plain SET of the grant)", got.sent.some((c) => c[0] === "SET" && String(c[1]).startsWith("nl:recover:link:")), false);
  }

  part("An erasure that finished before the note was written: the deleted address gets no link");
  {
    redis.clear();
    redis.run(["HSET", suppressedKey(LIST), suppressionPrint(LIST, member), "1700000000"]);
    const got = await withBetween(async () => {});
    is("the link is refused, and why is said", [got.threw, got.error.includes("address was erased")], [true, true]);
    is("and no grant holding the address is written", linkKeys(), []);
  }

  part("The list the link is held to is that store's own (lib/imports.ts, listFor), or none is given and nothing is sent");
  {
    redis.clear();
    const OWNER = "race-owner@example.test";
    const listOf = (one: Store) => listFor(one).catch((error: unknown) => (error as Error).message);
    is("a store that is not there", await listOf({ ...store, listId: null, email: OWNER } as unknown as Store), "the store's list could not be read");
    is("nothing is written", redis.keys(), []);
    await claimHandle(OWNER, "race-first", "Race first", "");
    const first = (await ensureStatsId(OWNER))!;
    const given = await listOf({ ...first, listId: null } as Store);
    is("a store given its list since this copy of it was read", given, (await storeForEmail(OWNER))!.listId);
    is("a copy that has it asks for nothing", await listOf({ ...store, email: OWNER } as Store), LIST);
    is("another store made since at the same address: never its list", await listOf({ ...first, listId: null, statsId: STATS } as Store), "the store's list could not be read");
  }

  part("Control: with no erasure in between, the link is written and noted");
  {
    redis.clear();
    const got = await withBetween(async () => {});
    is(`the link is given${got.error ? ` (${got.error})` : ""}`, got.threw, false);
    is("one grant is written", linkKeys().length, 1);
    is("and the erasure that comes later finds it and deletes it", [await forgetNoted(STATS, member), linkKeys()], [1, []]);
  }
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
