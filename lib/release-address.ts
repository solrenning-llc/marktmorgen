/**
 * Moves a store to a new address, or lets go of one it used before, with the choices kept under an address from before
 * they were kept by the store's own id: who on the team gets the weekly email, and not asking buyers where they heard
 * about the store.
 *
 * Only what is under the address the store has now is its choice (the address was all that was read then), so that is
 * what goes to its id when it moves. What is still under any other address of its is an older choice, which a newer one
 * may have undone: it is deleted when the store goes back to that address or lets go of it, so it never comes back and
 * whoever takes the address next does not begin with it. When any of it is not confirmed, the address is not changed or
 * let go.
 */
import { carryHeardOff, dropHeardOff } from "@/lib/heard";
import { carryWeeklyTeam, dropWeeklyTeam } from "@/lib/stats-report";
import { type ReleaseResult, type RenameResult, releaseHandle, renameHandle } from "@/lib/store";

export async function renameAddress(email: string, handle: string): Promise<RenameResult> {
  return renameHandle(email, handle, async (store, next) => {
    await carryWeeklyTeam(store, store.handle);
    await carryHeardOff(store, store.handle);
    await dropWeeklyTeam(next);
    await dropHeardOff(next);
  });
}

export async function releaseAddress(email: string, handle: string): Promise<ReleaseResult> {
  return releaseHandle(email, handle, async (_, old) => {
    await dropWeeklyTeam(old);
    await dropHeardOff(old);
  });
}
