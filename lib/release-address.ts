/**
 * Lets go of an address a store used before, with the choices still kept under it from before they were kept by the
 * store's own id: who on the team gets the weekly email, and not asking buyers where they heard about the store. They go
 * to the store's id first, so whoever takes the address next never begins with them. When they cannot be read or kept,
 * the address is not let go.
 */
import { carryHeardOff } from "@/lib/heard";
import { carryWeeklyTeam } from "@/lib/stats-report";
import { type ReleaseResult, releaseHandle } from "@/lib/store";

export async function releaseAddress(email: string, handle: string): Promise<ReleaseResult> {
  return releaseHandle(email, handle, async (store, old) => {
    await carryWeeklyTeam(store, old);
    await carryHeardOff(store, old);
  });
}
