import { StoreBusyError, setHasDiscounts } from "@/lib/store";

/**
 * Notes on the store whether it has a live code, which decides if its checkout shows a code box. False when the store
 * was busy: by then Stripe has made or stopped the code, so that is never answered as a change that was not made
 * (#5954).
 */
export async function noteDiscounts(ref: string, live: boolean): Promise<boolean> {
  try {
    await setHasDiscounts(ref, live);
    return true;
  } catch (error) {
    if (!(error instanceof StoreBusyError)) throw error;
    console.error("noting whether a store has discount codes failed", error);
    return false;
  }
}
