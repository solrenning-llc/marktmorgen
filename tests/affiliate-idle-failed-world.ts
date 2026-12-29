/**
 * The real lib/affiliates.ts for tests/affiliate-idle-failed.test.ts, with only idleSweep replaced: a store named
 * "idlefail" throws, as an unknown reply in its sweep would; "idlewait" is left with
 * somebody to look at again; every other store warns two affiliates and removes one. `waits` keeps how long each was given.
 */
import type { Store } from "@/lib/store";

export * from "../lib/affiliates";

/** The stores swept, in order. */
export const swept: string[] = [];

/** How long each store was given, in milliseconds. */
export const waits: number[] = [];

/** With `after` stores swept, the clock goes on by `by`: past the run's end, unless a test says less. A store then given under twelve seconds is left waiting. */
export const NO_TIME = { after: 0, by: 60_000 };

export async function idleSweep(store: Store, nowMs: number, deadline: number): Promise<{ warned: number; removed: number; waiting?: true }> {
  swept.push(store.handle);
  waits.push(deadline - Date.now());
  const short = waits[waits.length - 1] < 12_000;
  if (NO_TIME.after && swept.length === NO_TIME.after) {
    const over = nowMs + NO_TIME.by;
    Date.now = () => over;
  }
  if (store.handle === "idlefail") throw new Error("an unknown reply while sweeping");
  if (short || store.handle === "idlewait") return { warned: 0, removed: 0, waiting: true };
  return { warned: 2, removed: 1 };
}
