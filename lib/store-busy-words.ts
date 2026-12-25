/**
 * What a studio write is told when another one held the store's lock past its wait (lib/store.ts withStore, StoreLockedError):
 * another change to the same store was being saved, this one was not, and trying again in a moment saves it. Issue
 * #5954: answered as a fault (500, "server_error") before, which a creator read as something broken.
 *
 * Kept apart, with no server import, so the route that answers "busy" (lib/store-request.ts storeWriteFailed) and every
 * studio page that shows it import the same sentence: changing the words is one line.
 */
export const STORE_BUSY_MESSAGE = "Another change to this store was being saved, so this one was not. Try again in a moment.";
