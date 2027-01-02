import { currentSealId, seal, unseal } from "@/lib/secret-box";

/** How long after a deletion the buyers page may still say that it was made. */
const ERASED_NOTICE_SECONDS = 3_600;
const contextOf = (store: { sid: string; handle: string }) => `erased-notice|${store.sid || store.handle}`;

/**
 * What the address of the buyers page carries after a person was deleted: sealed here for this store, so that no address
 * typed or sent by someone says that a person was deleted (#4400). `discord`: a role there was not taken back.
 */
export function erasedNotice(store: { sid: string; handle: string }, discord: boolean, now = Date.now()): string {
  // Nothing can be sealed without a key: the person is deleted all the same, and the page does not say so.
  if (!currentSealId()) return "";
  return seal(`${Math.floor(now / 1000)}.${discord ? 1 : 0}`, contextOf(store));
}

/** What that address says, or null when it is not one of ours for this store, or an hour has gone by. */
export function readErasedNotice(store: { sid: string; handle: string }, raw: unknown, now = Date.now()): { discord: boolean } | null {
  const opened = typeof raw === "string" ? unseal(raw, contextOf(store)) : null;
  const parts = opened?.ok ? /^(\d{1,12})\.([01])$/.exec(opened.value) : null;
  if (!parts || Math.floor(now / 1000) - Number(parts[1]) > ERASED_NOTICE_SECONDS) return null;
  return { discord: parts[2] === "1" };
}
