/**
 * What a buyer's stamped copy and a PDF's preview spend beyond the request that asked for them, counted as the
 * store's public requests before each spend (lib/traffic.ts holdPublicRequests), so every one stays inside the
 * window its plan already prices (line public-requests, tests/plan-cost-registry.ts; owner rule MR: a ceiling before
 * every spend). tests/plan-cost-registry.test.ts holds each figure here above what it pays for.
 *
 * 1. Measuring the store's storage before a new copy is kept in it (lib/pdf-stamp.ts writeWithinStorage): one full
 *    listing of both file stores, at most MEASURE_LIST_PAGES pages each (lib/file-store.ts filesHeld, lib/vault.ts
 *    vaultHeld), the video service's size of the store, the storage reservation taken and let go
 *    (lib/storage-reservations.ts), and the copy's own path asked about once (lib/file-store.ts headFile), so a copy
 *    already in place is written over without being reserved again as new storage. STORAGE_MEASURE_UNITS are taken before it lists; refused, nothing is listed and
 *    nothing is kept.
 * 2. A store found without room is noted for NO_ROOM_NOTE_SECONDS, for every file of the store: during that time
 *    no copy and no preview measures the store again.
 * 3. A copy stamped on the fly (lib/pdf-stamp.ts stampedDelivery), made for a buyer of a store without room and
 *    sent without being kept: the function held for the whole download (FLY_HOLD_SECONDS, the route's
 *    maxDuration), the CPU of the stamping, the original read from the file store and the stamped bytes sent on.
 *    flyUnits(...) at its worst is held before the original is read, and what the measured work did not need is
 *    given back once it is done.
 */
import { MAX_STAMP_BYTES } from "@/lib/product-file";

/** How long a file's shared problem note is kept: 60 days (lib/pdf-stamp.ts; the preview's "unreadable", lib/pdf-preview.ts). */
export const PROBLEM_NOTE_SECONDS = 60 * 24 * 60 * 60;
/** How long the preview's own mark about a path that failed to parse is kept (lib/pdf-preview.ts previewMarkKey). */
export const PREVIEW_MARK_SECONDS = PROBLEM_NOTE_SECONDS;
/**
 * The longest one path's problem note (nl:stamp:problem:) can live, in days: a note, which no stamp failure extends
 * and none writes over "unreadable" (lib/pdf-stamp.ts problemNoteCommands), then the preview's second failure writing "unreadable" fresh for
 * PREVIEW_MARK_SECONDS just before it runs out, once a mark's life, so the studio says why as long as the preview
 * refuses the file (Claude 5 ygH4 and iao9Ep on #5360). The data registry prices the family for it
 * (tests/store-data-registry.ts) and its closing rule says it (lib/data-families.ts), both held in
 * tests/stamp-problem-lifetime.test.ts.
 */
export const PROBLEM_NOTE_LONGEST_DAYS = (PROBLEM_NOTE_SECONDS + PREVIEW_MARK_SECONDS) / 86_400;
/**
 * What one write of a file's problem note bills: the script (lib/pdf-stamp.ts PROBLEM_NOTE), its GET and its SET (Claude
 * 3 xvBY8 on #5360: the note's write was priced nowhere). Counted in FLY_BASE (tests/plan-cost-registry.ts).
 */
export const PROBLEM_NOTE_WRITE_COMMANDS = 3;
/**
 * Public requests a download pays before it writes a file's problem note anywhere but on a copy made on the fly (whose
 * FLY_BASE prices its note), or clears one: one, which covers the script and its two calls
 * (PROBLEM_NOTE_WRITE_COMMANDS), or the clear's compare-and-delete, three, with the preview's mark read before an
 * "unreadable" goes, four (Claude 5 icEJ on #5360: they were priced
 * nowhere). Refused, nothing is written. Held in tests/plan-cost-registry.test.ts.
 */
export const PROBLEM_NOTE_UNITS = 1;
/**
 * The longest one path's preview mark (nl:preview:bad:) can live, in days: the once-mark (never written over, NX), then
 * "unreadable" written fresh for PREVIEW_MARK_SECONDS just before it runs out (Claude 5 ygH4 on #5360). Priced in the
 * data registry and said by the closing rule, held in tests/stamp-problem-lifetime.test.ts.
 */
export const PREVIEW_MARK_LONGEST_DAYS = (2 * PREVIEW_MARK_SECONDS) / 86_400;

/** Pages each file store's listing reads at the most when a store's storage is measured. */
export const MEASURE_LIST_PAGES = 20;
/** Public requests one measurement of a store's storage is counted as, taken before it lists. */
export const STORAGE_MEASURE_UNITS = 14;
/** How long a store found without room for a new copy is taken to be still without it, in seconds. */
export const NO_ROOM_NOTE_SECONDS = 60 * 60;

/** How long a download that stamps on the fly may hold its function, in seconds (app/api/store/download, maxDuration). */
export const FLY_HOLD_SECONDS = 60;
/** Public requests the held function, its commands and the note it reads are counted as on every copy made on the fly. */
export const FLY_BASE_UNITS = 7;
/**
 * Redis commands a copy made on the fly sends on its connection's share of copies (lib/traffic.ts), each counted at its
 * most as if all ran: the share read before the hold; the hold's script (FLY_SHARE_HOLD), one command and its three
 * calls; the settling of a reply lost or in another shape (FLY_SHARE_SETTLE), one and its three at the most; and the
 * give-back of what was not used, the share read again with its HINCRBY and EXPIRE. Upstash bills a script as one
 * command plus every redis.call it runs. Counted in the held function's part (FLY_BASE, tests/plan-cost-registry.ts).
 */
export const FLY_SHARE_COMMANDS = 1 + (1 + 3) + (1 + 3) + 3;
/** Milliseconds of CPU one public request pays for on a copy made on the fly. */
export const FLY_CPU_MS_PER_UNIT = 1_500;
/**
 * CPU counted for each millisecond a copy made on the fly is worked on: a review ceiling of two busy processors for
 * the wall time measured, since the CPU itself cannot be read before the bill.
 */
export const FLY_CPU_PER_WALL_MS = 2;
/** Bytes, read from the file store or sent on to the buyer, one public request pays for on a copy made on the fly. */
export const FLY_BYTES_PER_UNIT = 600_000;
/** The most a copy made on the fly may send: a stamped copy past it is not sent, and the buyer is asked to try again. */
export const FLY_MAX_BYTES = 2 * MAX_STAMP_BYTES;

/**
 * Public requests a copy made on the fly is counted as: its held function, `wallMs` of work at FLY_CPU_PER_WALL_MS,
 * and `bytes` read and sent. NaN for figures that are not whole and not negative, which no hold accepts.
 */
export function flyUnits(wallMs: number, bytes: number): number {
  if (!Number.isSafeInteger(wallMs) || wallMs < 0 || !Number.isSafeInteger(bytes) || bytes < 0) return Number.NaN;
  return FLY_BASE_UNITS + Math.ceil((wallMs * FLY_CPU_PER_WALL_MS) / FLY_CPU_MS_PER_UNIT) + Math.ceil(bytes / FLY_BYTES_PER_UNIT);
}

/** What a copy made on the fly is held at before its original is read: the whole hold's work and `readBytes` read and sent twice over. */
export function flyHoldUnits(readBytes: number): number {
  return flyUnits(FLY_HOLD_SECONDS * 1000, readBytes * 3);
}

/** A store's public requests, taken before a spend and given back when not all of it was needed (lib/traffic.ts). */
export type CopyMeter = {
  /** Takes `units`; false when the store has not that many left (nothing is then spent). */
  take(units: number): Promise<boolean>;
  /** Gives back `units` taken and not needed. Best effort. */
  give(units: number): Promise<void>;
};
