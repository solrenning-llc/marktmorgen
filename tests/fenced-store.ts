/**
 * Synthetic only, for a test that needs just enough of a store for a write fenced on its being live
 * (lib/live-fence.ts): a store with this stats id whose id key holds its own ref, and no erasing mark. A test that
 * needs a whole store makes one with claimHandle instead.
 */
import { createHash } from "node:crypto";
import { type Store, storeIdCommand, storeRef } from "@/lib/store";
import { store as redis } from "./redis-stub";

export type LiveStore = Pick<Store, "email" | "sid" | "extra"> & { statsId: string };

export function liveStore(statsId: string): LiveStore {
  const store: LiveStore = { email: `${statsId}@example.com`.toLowerCase(), sid: createHash("sha256").update(statsId).digest("hex").slice(0, 32), extra: false, statsId };
  redis.run(["SET", storeIdCommand(store.sid)[1], storeRef(store)]);
  return store;
}
