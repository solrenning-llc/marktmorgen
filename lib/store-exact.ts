/**
 * A store found by its address or its id, read exactly (CX-123 rule 24; Codex J on #2910).
 *
 * The readers in lib/store.ts answer null both for a store that is not there and for a reply out of shape (no reply,
 * a number), so a page that asks them cannot tell "this store is gone" from "Redis did not answer as asked". These read
 * the store's own key first, in its exact shape:
 *
 *   - "none" only when that key is confirmed absent (an exact null), the address was let go, or the address or id
 *     cannot be a store's at all;
 *   - "unknown" when the reply is anything else, or when the key leads to a store whose record the reader in
 *     lib/store.ts could not give back;
 *   - the store otherwise, read from the record that key leads to with storeForEmail, which checks the record belongs
 *     to that very owner key; by id, the record must also carry that id, as storeForId checks.
 *
 * The key is read once: the record is read from the reference the exact read gave, never by asking the tolerant
 * reader again, which would repeat the same GET (Claude 3 on #2910: one command more per pasted card view).
 *
 * A request that fails throws, as before; its caller says the page could not be read just now.
 */
import { type Store, STORE_ID_PATTERN, handleLeadsToStore, releasedStoreId, handleProblem, ownerKey, storeForEmail, storeHandleKey } from "@/lib/store";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, repliesFor } from "@/lib/redis-reply";

export type ExactStore = Store | "none" | "unknown";

/** The one reply of a GET, exactly: a non-empty string, null for an exact null, or undefined for anything else. */
async function getExactly(key: string): Promise<string | null | undefined> {
  const replies = repliesFor(await redisPipeline([["GET", key]]), 1);
  if (!replies) return undefined;
  const ref = replies[0];
  if (ref === null) return null;
  return typeof ref === "string" && ref ? ref : undefined;
}

/** The store behind a public address (already normalised), read exactly. */
export async function storeForHandleExactly(handle: string): Promise<ExactStore> {
  // No Redis is no store, as storeForHandle answers.
  if (handleProblem(handle) || !isRedisConfigured()) return "none";
  const ref = await getExactly(storeHandleKey(handle));
  if (ref === undefined) return "unknown";
  // A name that was let go is held, not owned: it leads nowhere on purpose.
  if (ref === null || !handleLeadsToStore(ref)) return "none";
  return (await storeForEmail(ref)) ?? "unknown";
}

/**
 * The same, for what a store itself left under an address: a call's reminder in line, an offer being watched, a private
 * podcast's feed. A creator who renames the store and lets the old address go does not end any of it, so an address let
 * go leads here to the store that let it go, by the id its key holds (releaseHandle), for as long as the name is held
 * back (RELEASE_QUARANTINE_DAYS). Never for a visitor's page: those read storeForHandle, and the name leads nowhere.
 */
export async function storeForWorkExactly(handle: string): Promise<ExactStore> {
  if (handleProblem(handle) || !isRedisConfigured()) return "none";
  const ref = await getExactly(storeHandleKey(handle));
  if (ref === undefined) return "unknown";
  if (ref !== null && handleLeadsToStore(ref)) return (await storeForEmail(ref)) ?? "unknown";
  const sid = releasedStoreId(ref);
  return sid === null ? "none" : storeForIdExactly(sid);
}

/** The same, with null for a store that is gone and for one that could not be read, as storeForHandle answers. */
export async function storeForWork(handle: string): Promise<Store | null> {
  const found = await storeForWorkExactly(handle);
  return typeof found === "string" ? null : found;
}

/**
 * Whether a job's work under an address has no store any more, from what the address's key holds: asked by a job only
 * after storeForWork answered null, which it also does for a store it could not read. True for an address that is not
 * there, one let go that names no store, and one whose store's id is confirmed absent. False means not known: the
 * work waits for a later run. Two reads more, only for an address that names the store that let it go.
 */
export async function workIsGone(raw: unknown): Promise<boolean> {
  if (raw === null) return true;
  if (typeof raw !== "string" || !raw || handleLeadsToStore(raw)) return false;
  const sid = releasedStoreId(raw);
  return sid === null || (await storeForIdExactly(sid)) === "none";
}

/** The store with this id, read exactly. */
export async function storeForIdExactly(sid: string): Promise<ExactStore> {
  if (!STORE_ID_PATTERN.test(sid) || !isRedisConfigured()) return "none";
  const ref = await getExactly(`nl:store:id:${sid}`);
  if (ref === undefined) return "unknown";
  if (ref === null) return "none";
  const store = await storeForEmail(ref);
  return store && store.sid === sid ? store : "unknown";
}

/**
 * The store an owner reference (an address, or an extra store's ref) names, read exactly: "none" only when its owner
 * key is confirmed absent (an exact null). A record that does not read back, or a reply of another shape, is
 * "unknown", never gone (lib/share-settle.ts keeps such a store in its indexes). One more GET only when the tolerant
 * reader found nothing.
 */
export async function storeForRefExactly(ref: string): Promise<ExactStore> {
  if (!ref || !isRedisConfigured()) return "none";
  const store = await storeForEmail(ref);
  if (store) return store;
  return (await getExactly(await ownerKey(ref))) === null ? "none" : "unknown";
}

/**
 * The store behind a public address for a scheduled job's work (app/api/cron/mail): null only when it is confirmed
 * gone; a reply out of shape throws, so a scheduled email, a sequence step or a product update whose store could not
 * be read just now stays in line for a later run, and is never ended as "the store is not here anymore" (rule 24).
 * The same two reads as storeForHandle, and one more for an address its store let go of (storeForWorkExactly).
 */
export async function storeForScheduledWork(handle: string): Promise<Store | null> {
  const found = await storeForWorkExactly(handle);
  if (found === "unknown") throw new UnknownReplyError("a scheduled send's store");
  return found === "none" ? null : found;
}
