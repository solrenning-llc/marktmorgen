/**
 * A store's readings of its own numbers from its Stripe account and its
 * counts (C4-4; the owner's decision of 4 November 2026, inbox C4-18): its
 * days of visits (lib/stats.ts, readStats), its sales, renewals, refunds and
 * disputes (readSales) and its memberships (lib/membership-numbers.ts).
 *
 * The page that shows them still costs what the Terms say a studio page
 * costs, STUDIO_PAGE_UNITS of the studio's requests, and nothing more of that
 * figure: what a reading costs past it comes from a budget of the store's own,
 * STORE_READINGS_PER_DAY a UTC day, counted before Stripe or the counts are
 * read, priced in its own line (tests/plan-cost-registry.ts, store-readings).
 * What was read is kept READING_FRESH_SECONDS for every page that shows it
 * (the studio's home, the totals of every store), so looking again does not
 * read again; and kept READING_KEEP_SECONDS more, so that when the day's
 * readings are used the last one is shown rather than nothing: sales so kept
 * are marked as not read in full, so the pages say what they already say of
 * such a reading (that the sales may be lower than they are); visits so kept
 * are at most a day old. A reading larger than READING_COPY_MAX_BYTES is not
 * kept.
 *
 *   nl:reading:<kind>:<statsId>       { at, value }, a day
 *   nl:reading:day:<statsId>:<day>    the day's readings, two days
 *   nl:reading:day:<statsId>:<day>:heavy   of them, the heavy ones
 *
 * A reading kept is shown as it is, with the time it was read, never as an
 * incomplete one (inbox C4-33): the page says when it was read, offers to
 * read again while the day has a reading left, and once they are used says
 * when they come back, at 00:00 UTC.
 */
import { nextUtcMidnight } from "@/lib/local-clock";
import { HEAVY_READINGS_PER_DAY, READING_FRESH_SECONDS, STORE_READINGS_PER_DAY } from "@/lib/store-reading-rules";
import { type MoneyStore, keptUnder, underText } from "@/lib/read-under";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { windowCountBy } from "@/lib/window-count";
import { UnknownReplyError, countOf, replyList, repliesFor } from "@/lib/redis-reply";
import { keyFor } from "@/lib/stripe-account";
import { KEEP_UNLESS_ERASED, deletionsAmong, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { type Store, ensureListId, storeRef } from "@/lib/store";
import { setWhileStoreLive } from "@/lib/store-live-cache";
import { KEEP_UNLESS_ERASED_LIVE, keepUnlessErasedWhileLive } from "@/lib/store-live-copy";
import { type SalesStats, type Stats, type StatsData, readSales, readStats, readsSales, studioStats } from "@/lib/stats";
import { type Numbers, membershipCacheKey, membershipNumbersNamed, withoutMemberWords } from "@/lib/membership-numbers";

// The day's figures live in lib/store-reading-rules.ts, which the help reads without the database.
export { HEAVY_READINGS_PER_DAY, READING_FRESH_SECONDS, STORE_READINGS_PER_DAY };

/** How long the last reading is kept to show when the day's readings are used. */
export const READING_KEEP_SECONDS = 86_400;
/** The largest reading kept, in bytes; one larger is read each time, from the budget. */
export const READING_COPY_MAX_BYTES = 131_072;

export type ReadingKind = "stats" | "sales" | "members" | "earnings";
/** Every kind kept; each copy is priced in the store-readings line (tests/plan-cost-registry.ts), READING_KINDS.length of them. */
export const READING_KINDS: readonly ReadingKind[] = ["stats", "sales", "members", "earnings"];
/**
 * The kinds that read the store's sales (every PayPal sale and refund record, lib/read-ceilings.ts SALES_READ_SHAPE):
 * each takes one of the day's HEAVY_READINGS_PER_DAY. The twelve months of earnings (lib/earnings-read.ts) are one,
 * read within the same shape (426 [BX2]), so the line's two heavy readings a day price them.
 */
export const HEAVY_KINDS: ReadonlySet<ReadingKind> = new Set<ReadingKind>(["sales", "earnings"]);

const copyKey = (kind: ReadingKind, statsId: string) => `nl:reading:${kind}:${statsId}`;
const dayKey = (statsId: string, day: string) => `nl:reading:day:${statsId}:${day}`;
/** A store with no list: its one try of the UTC day to be given one (listForNaming), kept two days. */
const listTryKey = (statsId: string, day: string) => `nl:list:try:${statsId}:${day}`;
const utcDay = (now: number) => new Date(now).toISOString().slice(0, 10);

/** When the day's readings come back: the next 00:00 UTC, in milliseconds. */
export function readingsBackAt(now = Date.now()): number {
  return nextUtcMidnight(now);
}

/** Taken when none kept may be shown and none may be read today: said as such, never as no numbers. */
export class ReadingsUsed extends Error {
  constructor() {
    super("the store's readings are used for today");
    this.name = "ReadingsUsed";
  }
}

/**
 * Thrown by a reading that stopped before calling any supplier (today: selling
 * not configured, keptSales): nothing was spent, so its unit of the day is
 * given back (inbox C4-53).
 */
export class NotRead extends Error {
  constructor(why = "the reading stopped before calling anyone") {
    super(why);
    this.name = "NotRead";
  }
}

/**
 * Thrown when a reading failed after a supplier was called and there is no
 * copy to show: it was counted, since what it spent was spent (inbox C4-53).
 */
export class ReadingFailed extends Error {
  constructor() {
    super("the store's reading failed and was counted");
    this.name = "ReadingFailed";
  }
}

/**
 * Whether the day still has a reading, and a heavy one, left: two GET, for a
 * page that offers to read again. Unknown is none, so nothing is offered that
 * would be refused.
 */
export type ReadingsLeft = { any: boolean; heavy: boolean; anyLeft: number; heavyLeft: number };

export async function readingsLeft(store: Pick<Store, "statsId">, now = Date.now()): Promise<ReadingsLeft> {
  const none: ReadingsLeft = { any: false, heavy: false, anyLeft: 0, heavyLeft: 0 };
  if (!store.statsId || !isRedisConfigured()) return none;
  const key = dayKey(store.statsId, utcDay(now));
  try {
    const [raw, rawHeavy] = await redisPipeline([["GET", key], ["GET", `${key}:heavy`]]);
    const n = raw === null ? 0 : Number(raw);
    const h = rawHeavy === null ? 0 : Number(rawHeavy);
    if (!Number.isSafeInteger(n) || !Number.isSafeInteger(h)) return none;
    const anyLeft = Math.max(0, STORE_READINGS_PER_DAY - n);
    const heavyLeft = Math.max(0, Math.min(anyLeft, HEAVY_READINGS_PER_DAY - h));
    return { any: anyLeft > 0, heavy: heavyLeft > 0, anyLeft, heavyLeft };
  } catch {
    return none;
  }
}

/**
 * A reading's unit given back, the day's and, for a heavy one, its own: only
 * for a reading that stopped before calling anyone (NotRead). DECRBY, and a
 * count found below zero (it had expired) set back to zero with its expiry, so
 * the day is counted higher, never lower.
 */
async function giveStoreReading(store: Pick<Store, "statsId">, now: number, heavy: boolean): Promise<void> {
  if (!store.statsId || !isRedisConfigured()) return;
  const key = dayKey(store.statsId, utcDay(now));
  const keys = heavy ? [key, `${key}:heavy`] : [key];
  try {
    const left = await redisPipeline(keys.map((k) => ["DECRBY", k, 1]));
    const fix = keys.flatMap((k, i) => {
      const after = Number(left[i]);
      return Number.isSafeInteger(after) && after < 0 ? [["INCRBY", k, -after], ["EXPIRE", k, 2 * 86_400]] : [];
    });
    if (fix.length) await redisPipeline(fix);
  } catch {
    // Counted higher, never lower.
  }
}

/**
 * One of the store's readings of the day, taken whole or not at all: SET NX
 * with its expiry, INCRBY, EXPIRE NX, and DECRBY when past the day's figure.
 * A count that cannot be made is a refusal.
 */
export async function takeStoreReading(store: Pick<Store, "statsId">, now = Date.now(), heavy = false): Promise<boolean> {
  if (!store.statsId || !isRedisConfigured()) return false;
  const key = dayKey(store.statsId, utcDay(now));
  const heavyKey = `${key}:heavy`;
  try {
    const [, raw, , rawHeavy, heavyExpire] = await redisPipeline([
      ["SET", key, "0", "NX", "EX", 2 * 86_400],
      ["INCRBY", key, 1],
      ["EXPIRE", key, 2 * 86_400, "NX"],
      // The heavy count as lib/window-count.ts counts: INCRBY, then the expiry when the key has none, so a key that
      // expires between two commands never comes back without one (Claude 7 on #3369).
      ...(heavy ? windowCountBy(heavyKey, 2 * 86_400, 1) : []),
    ]);
    const n = Number(raw);
    const h = heavy ? Number(rawHeavy) : 0;
    if (!Number.isSafeInteger(n) || n < 1 || !Number.isSafeInteger(h) || (heavy && (h < 1 || (heavyExpire !== 0 && heavyExpire !== 1)))) return false;
    if (n <= STORE_READINGS_PER_DAY && h <= HEAVY_READINGS_PER_DAY) return true;
    await redisPipeline([["DECRBY", key, 1], ...(heavy ? [["DECRBY", heavyKey, 1]] : [])]).catch(() => {});
    return false;
  } catch {
    return false;
  }
}

/**
 * A reading kept: its value, when it was read, whether it is older than the day's budget let it be, whether the last
 * try failed (counted), and whether who it would name was left out for lack of a list to look them up in (keptReading;
 * the studio says so, never inferring it from an empty list).
 */
export type Kept<T> = { value: T; at: number; stale: boolean; failed?: boolean; unnamed?: boolean };

/**
 * The copy kept only when nobody it names was deleted from the store, in one
 * step with the write (review of #2111): a person's erasure writes their print
 * (lib/suppression.ts) and then deletes the copy, so a reading begun before it
 * and kept after it would name them again. KEYS[1] the copy, KEYS[2] the
 * store's prints (nl:erased); ARGV[1] the copy, ARGV[2] its seconds, ARGV[3..]
 * the prints of who it names. One HMGET; any found: the copy goes (an older
 * one may name them too) and their places (1 for ARGV[3]) are answered;
 * otherwise SET, and an empty list. Billed 1 + 2 (lib/read-ceilings.ts,
 * SALES_READ_SHAPE); lib/redis-memory.ts runs it the same way.
 */
export const READING_COPY = KEEP_UNLESS_ERASED;
/**
 * READING_COPY for a whole store, fenced on its erasure in the same step (Codex L-20261119-2235): the shared
 * KEEP_UNLESS_ERASED_LIVE (lib/store-live-copy.ts), run by keepUnlessErasedWhileLive. Billed 2 more than
 * READING_COPY (GET, HGET; lib/read-ceilings.ts, READING_LIVE_FENCE_COMMANDS).
 */
export const READING_COPY_LIVE = KEEP_UNLESS_ERASED_LIVE;

/**
 * Who a reading names by their address, for keeping it (READING_COPY): the
 * store's list (where its deleted people's prints are), the addresses in a
 * value, and the value without some of them.
 */
export type ReadingGuard<T> = {
  listId: string | null | undefined;
  names: (value: T) => string[];
  without: (value: T, gone: Set<string>) => T;
  /**
   * Of those named, who had been deleted when `read` looked, and when (seconds): named for what they did since. The
   * step that keeps the copy would find their print, so they are asked about after it.
   */
  back?: () => ReadonlyMap<string, number>;
};

/**
 * A reading of `kind`, kept: the one kept when it is fresh (unless `fresh`
 * asks to read again); otherwise, when the day's budget allows, `read` again
 * and kept; otherwise the last one kept, `stale`. With none kept: null when
 * the store has no counts at all, ReadingsUsed when none may be read today.
 * A reading that fails after calling a supplier is counted (what it spent
 * was spent; inbox C4-53): the last one kept is shown, stale and `failed`, or
 * ReadingFailed is thrown when there is none. One that stopped before calling
 * anyone (NotRead) gives its unit back. With a `guard` naming people, it is
 * kept by READING_COPY, never over someone deleted since `read` looked. With
 * `accept`, a kept copy it refuses (the earnings of another time zone) is
 * taken as none at all, never shown fresh or stale (review of #3022), and so
 * is a copy of money read under another Stripe account or currency
 * (lib/read-under.ts, #4707).
 */
/** A store as a reading is kept for: a whole one is fenced on its erasure; one given by its statsId alone is not. */
type ReadingStore = Pick<Store, "statsId"> & Partial<Pick<Store, "email" | "sid" | "extra">> & MoneyStore;
const fenced = (store: ReadingStore): store is Pick<Store, "statsId" | "email" | "sid" | "extra"> =>
  typeof store.email === "string" && typeof store.sid === "string" && typeof store.extra === "boolean";

/**
 * A copy written only while the store is live, the copy otherwise left as it was (lib/store-live-cache.ts); a
 * store given by its statsId alone, a plain SET.
 */
async function keepCopy(store: ReadingStore, key: string, text: string): Promise<void> {
  if (fenced(store)) await setWhileStoreLive(store, key, text, READING_KEEP_SECONDS).catch(() => "unknown");
  else await redisPipeline([["SET", key, text, "EX", READING_KEEP_SECONDS]]).catch(() => {});
}

export async function keptReading<T>(store: ReadingStore, kind: ReadingKind, read: () => Promise<T>, now = Date.now(), fresh = false, guard?: ReadingGuard<T>, accept?: (value: unknown) => boolean): Promise<Kept<T> | null> {
  if (!store.statsId || !isRedisConfigured()) return null;
  const key = copyKey(kind, store.statsId);
  // Visits are the store's own, whatever account it sells through; every other kind is money, of one account and currency.
  const copyText = (copy: object) => (kind === "stats" ? JSON.stringify(copy) : underText(store, copy));
  let kept: Kept<T> | null = null;
  try {
    const [raw] = await redisPipeline([["GET", key]]);
    if (typeof raw === "string" && raw) {
      const parsed = (kind === "stats" ? JSON.parse(raw) : keptUnder(store, raw) ?? {}) as { at?: unknown; value?: unknown; unnamed?: unknown };
      if (typeof parsed.at === "number" && parsed.value !== undefined && (!accept || accept(parsed.value))) kept = { value: parsed.value as T, at: parsed.at, stale: false, ...(parsed.unnamed === true ? { unnamed: true } : {}) };
    }
  } catch {
    kept = null;
  }
  if (kept && !fresh && now - kept.at < READING_FRESH_SECONDS * 1000) return kept;
  if (!(await takeStoreReading(store, now, HEAVY_KINDS.has(kind)))) {
    if (kept) return { ...kept, stale: true };
    throw new ReadingsUsed();
  }
  let value: T;
  try {
    value = await read();
  } catch (error) {
    if (error instanceof NotRead) {
      await giveStoreReading(store, now, HEAVY_KINDS.has(kind));
      if (kept) return { ...kept, stale: true };
      throw error;
    }
    if (kept) return { ...kept, stale: true, failed: true };
    throw new ReadingFailed();
  }
  const text = copyText({ at: now, value });
  if (value === null || value === undefined || Buffer.byteLength(text, "utf8") > READING_COPY_MAX_BYTES) return { value, at: now, stale: false };
  const names = guard ? [...new Set(guard.names(value))] : [];
  if (!guard || !names.length) {
    await keepCopy(store, key, text);
    return { value, at: now, stale: false };
  }
  // No list to look them up in: kept and shown naming nobody (review of 2c1af02e0). Safe: an erasure always gives
  // the store a list first (lib/suppression.ts), so with none nobody can have been deleted, and a copy naming nobody
  // is never one an erasure has to undo.
  if (!guard.listId) {
    const unnamed = guard.without(value, new Set(names));
    await keepCopy(store, key, copyText({ at: now, value: unnamed, unnamed: true }));
    return { value: unnamed, at: now, stale: false, unnamed: true };
  }
  // Kept only when nobody it names was deleted meanwhile, checked where it is written (READING_COPY). Someone was:
  // shown without them and not kept; the next reading is made again without them. The step could not be run, or
  // its reply is not whole (a list of places among the names, nothing else): it fails closed (Codex E on #2111):
  // whatever it may have kept goes, and the reading is shown naming nobody; the next reading is made again.
  const listId = guard.listId;
  const back = guard.back?.() ?? new Map<string, number>();
  const returned = names.filter((name) => back.has(name));
  const never = returned.length ? names.filter((name) => !back.has(name)) : names;
  const closed = async (): Promise<Kept<T>> => {
    await redisPipeline([["DEL", key]]).catch(() => {});
    return { value: guard.without(value, new Set(names)), at: now, stale: false };
  };
  try {
    if (returned.length) {
      // Somebody who came back is named only while their deletion is the one `read` saw: the copy is written, and then
      // they are asked about again. Deleted since, or anybody else deleted meanwhile: nothing is kept.
      if (!fenced(store)) return await closed();
      const gone = never.length ? await keepUnlessErasedWhileLive(store, key, listId, text, READING_KEEP_SECONDS, never) : new Set<string>();
      if (!never.length && (await setWhileStoreLive(store, key, text, READING_KEEP_SECONDS)) !== "kept") return await closed();
      const now2 = await deletionsAmong(listId, returned);
      const again = returned.filter((name) => now2.get(name) !== back.get(name));
      if (!gone.size && !again.length) return { value, at: now, stale: false };
      await redisPipeline([["DEL", key]]);
      return { value: guard.without(value, new Set([...gone, ...again])), at: now, stale: false };
    }
    if (fenced(store)) {
      // The store gone or erasing answers every name: shown naming nobody, nothing kept.
      const gone = await keepUnlessErasedWhileLive(store, key, listId, text, READING_KEEP_SECONDS, names);
      return gone.size ? { value: guard.without(value, gone), at: now, stale: false } : { value, at: now, stale: false };
    }
    const replies = repliesFor(await redisPipeline([["EVAL", READING_COPY, 2, key, suppressedKey(listId), text, READING_KEEP_SECONDS, ...names.map((e) => suppressionPrint(listId, e))]]), 1);
    // Each place read from the list's own slots (lib/redis-reply.ts), as keepUnlessErased does: a hole or a getter is
    // not a place, where Array#every would skip a hole (review of #2865).
    const list = replies ? replyList(replies[0]) : null;
    const places = list && list.every((i) => Number.isSafeInteger(i) && (i as number) >= 1 && (i as number) <= names.length) ? (list as number[]) : null;
    if (!places) return await closed();
    if (!places.length) return { value, at: now, stale: false };
    return { value: guard.without(value, new Set(places.map((i) => names[i - 1]))), at: now, stale: false };
  } catch {
    return await closed();
  }
}

/**
 * One reading's kept copy as it is, nothing taken and nothing read: for the daily pass of the shared numbers
 * (lib/verified-numbers.ts, row 139 of #5010), which reuses what the studio last read and never uses one of the
 * creator's readings of the day. Null when none is kept, when it cannot be read whole (never a guess), or when it is
 * money read under another Stripe account or currency (lib/read-under.ts), as keptReading takes it.
 */
async function copyOf<T>(store: Pick<Store, "statsId"> & MoneyStore, kind: ReadingKind): Promise<Kept<T> | null> {
  if (!store.statsId || !isRedisConfigured()) return null;
  const replies = await redisPipeline([["GET", copyKey(kind, store.statsId)]]).catch(() => null);
  if (!Array.isArray(replies) || replies.length !== 1) return null;
  const raw: unknown = replies[0];
  if (typeof raw !== "string" || !raw) return null;
  try {
    const parsed = (kind === "stats" ? JSON.parse(raw) : keptUnder(store, raw) ?? {}) as { at?: unknown; value?: unknown; unnamed?: unknown };
    if (typeof parsed.at !== "number" || !Number.isFinite(parsed.at) || parsed.value === undefined) return null;
    return { value: parsed.value as T, at: parsed.at, stale: false, ...(parsed.unnamed === true ? { unnamed: true } : {}) };
  } catch {
    return null;
  }
}
/** The kept copy of the store's visits, nothing taken (copyOf). */
export const statsCopy = (store: Pick<Store, "statsId">) => copyOf<Stats | null>(store, "stats");
/** The kept copy of the store's sales, nothing taken (copyOf). */
export const salesCopy = (store: Pick<Store, "statsId" | "stripeAccountId" | "currency">) => copyOf<SalesStats | null>(store, "sales");

/** The store's visits, kept (lib/stats.ts, readStats). */
export async function keptStats(store: Store, now = Date.now(), fresh = false): Promise<Kept<Stats | null> | null> {
  return keptReading(store, "stats", () => readStats(store, now), now, fresh);
}

/**
 * The store's sales, kept (lib/stats.ts, readSales), as they were read: a
 * reading kept from earlier is shown whole with its time (`at`), never marked
 * incomplete for being kept (inbox C4-33 (2)).
 */
export async function keptSales(store: Store, now = Date.now(), fresh = false): Promise<Kept<SalesStats | null>> {
  let deleted: ReadonlyMap<string, number> = new Map();
  // Checked again where the copy is written: an erasure between that look and the write is not undone by it (review of #2111).
  const guard: ReadingGuard<SalesStats | null> = {
    listId: store.listId,
    names: (sales) => sales?.buyers?.top.map((b) => b.email) ?? [],
    without: (sales, gone) => (sales?.buyers ? { ...sales, buyers: { ...sales.buyers, top: sales.buyers.top.filter((b) => !gone.has(b.email)) } } : sales),
    back: () => deleted,
  };
  const kept = await keptReading(store, "sales", async () => {
    // Selling not configured on our side: nothing is called, so the reading's unit is given back (inbox C4-53).
    if (store.stripeAccountId && !keyFor(store.stripeAccountId)) throw new NotRead("selling is not configured");
    // Stripe keeps the purchase of somebody the store has deleted, so each reading finds it again: a biggest buyer is
    // named only for what they bought since (topBuyersSince). One HMGET; not read, the reading fails and nothing is kept.
    return readSales(store, now, async (emails) => {
      // A store from before lists has none to keep deleted people's prints in: tried once a day (listForNaming);
      // with none, the reading is kept and shown naming nobody (keptReading).
      if (!guard.listId) guard.listId = await listForNaming(store, now);
      return (deleted = await deletionsAmong(guard.listId, emails));
    });
  }, now, fresh, guard);
  if (!kept) throw new ReadingsUsed();
  return kept;
}

/**
 * The list of a store that would name someone and has none (a store from
 * before lists; every store made since #1680 has one), so a deleted person's
 * print can be looked up where a reading or a calendar file is kept (review of
 * fe4cb5e56): lib/store.ts, ensureListId, tried at most once a UTC day a store
 * (a mark taken before, SET NX: review of 2c1af02e0), whatever reads first, a
 * sales reading or the calendar feed's making; and only for a store already
 * moved to product records (moving one is a write of its own, not priced
 * here). Priced once a day in the store-readings line (lib/read-ceilings.ts,
 * LIST_MADE_SHAPE). null when there is none: the caller names nobody.
 */
export async function listForNaming(store: Store, now = Date.now()): Promise<string | null> {
  if (store.listId) return store.listId;
  if (!store.statsId || !store.catalog.id || !isRedisConfigured()) return null;
  const [took] = await redisPipeline([["SET", listTryKey(store.statsId, utcDay(now)), "1", "NX", "EX", 2 * 86_400]]).catch(() => [null]);
  if (took !== "OK") return null;
  return (await ensureListId(storeRef(store)).catch(() => null))?.listId ?? null;
}

/**
 * The store's memberships, kept (lib/membership-numbers.ts), read from Stripe
 * each time it is read again (never from the memberships' own cache, whose
 * words could not be checked again here), with what members wrote checked
 * where the copy is written, as the sales are (Codex E2 on #2111): someone
 * deleted meanwhile leaves the words out and nothing kept.
 */
export async function keptMembers(store: Store, now = Date.now()): Promise<Numbers | null> {
  let named: string[] = [];
  const guard: ReadingGuard<Numbers | null> = { listId: store.listId, names: () => named, without: (numbers) => withoutMemberWords(numbers) };
  const read = async () => {
    const got = await membershipNumbersNamed(store, now);
    named = got?.named ?? [];
    // A store from before lists: tried once a day (listForNaming); with none, kept without the words.
    if (!guard.listId && named.length) guard.listId = await listForNaming(store, now);
    return got?.numbers ?? null;
  };
  return (await keptReading(store, "members", read, now, false, guard))?.value ?? null;
}

/**
 * The store's numbers as lib/stats-report.ts, readNumbers, puts them
 * together, from its kept readings: for the totals of every store.
 */
export async function keptNumbers(store: Store, now = Date.now()): Promise<StatsData | null> {
  const stats = (await keptStats(store, now))?.value ?? null;
  if (!stats) return null;
  if (!readsSales(store)) return studioStats(store, stats, null, "none", []);
  try {
    const sales = (await keptSales(store, now)).value;
    return studioStats(store, stats, sales, sales ? "ok" : "error", []);
  } catch (error) {
    console.error("reading sales for a summary failed", error);
    return studioStats(store, stats, null, "error", []);
  }
}

/**
 * A store's kept readings, gone (inbox C4-33, light d): at its deletion, all
 * of them; at a person's erasure, its sales, which name its biggest buyers by
 * their address (lib/person-erasure.ts). Read again, it is made from the
 * store's Stripe account, which keeps the purchase. The day's counts name no one and stay.
 */
export async function forgetStoreReadings(statsId: string | null | undefined): Promise<void> {
  if (!statsId || !isRedisConfigured()) return;
  const keys = READING_KINDS.map((kind) => copyKey(kind, statsId));
  // Confirmed only on a count from 0 up to the keys named (as forgetRecentSales, #4752).
  const gone = countOf(repliesFor(await redisPipeline([["DEL", ...keys]]), 1)?.[0]);
  if (gone === null || gone > keys.length) throw new UnknownReplyError("the deletion of a store's kept readings");
}

/**
 * A person's erasure (lib/person-erasure.ts, a step of every door; inbox
 * C4-48): the store's kept sales reading goes, which may name them among the
 * biggest buyers, and its kept memberships reading, which keeps what members
 * wrote when they left; returns how many copies went. The next reading is
 * made again from the store's Stripe account, which keeps the purchase
 * (lib/person-data.ts says so), so a buyer there is read again as one.
 */
export async function forgetReadingsPerson(statsId: string | null): Promise<number> {
  if (!statsId || !isRedisConfigured()) return 0;
  // And the memberships' own cache, which keeps what members wrote when leaving (Codex E2 on #2111).
  const keys = [copyKey("sales", statsId), copyKey("members", statsId), membershipCacheKey(statsId)];
  const gone = countOf(repliesFor(await redisPipeline([["DEL", ...keys]]), 1)?.[0]);
  // Never 0 removed on a reply of another shape (CX-123 rule 24; as forgetLedgerCopy, lib/segments.ts): thrown, so the
  // erasure says this part did not finish (lib/person-erasure.ts) while a copy naming the person may still be kept.
  if (gone === null || gone > keys.length) throw new UnknownReplyError("the deletion of the store's kept sales and memberships readings");
  return gone;
}

/**
 * The store's kept memberships reading as it is, never read again ("Do this next", 484 [IT1] complement WG, unit 2;
 * lib/next-actions-read.ts): one GET, no supplier, nothing taken from the day's readings, so it is inside the three
 * kept readings KEPT_READINGS_SHAPE already prices for a studio page (lib/read-ceilings.ts). null when no copy is
 * kept (none read yet, it expired, or it is of another Stripe account or currency); "unknown" when the database did not answer or the copy is not in its shape,
 * never taken for none (CX-123 rule 24).
 */
export async function keptMembersCopy(store: Pick<Store, "statsId"> & MoneyStore): Promise<{ at: number; value: Numbers | null } | null | "unknown"> {
  if (!store.statsId || !isRedisConfigured()) return null;
  let replies: unknown;
  try {
    replies = await redisPipeline([["GET", copyKey("members", store.statsId)]]);
  } catch {
    return "unknown";
  }
  if (!Array.isArray(replies) || replies.length !== 1) return "unknown";
  const raw: unknown = replies[0];
  if (raw === null) return null;
  if (typeof raw !== "string" || !raw) return "unknown";
  try {
    const parsed = keptUnder(store, raw) as { at?: unknown; value?: unknown } | null;
    if (!parsed) return null;
    if (typeof parsed.at !== "number" || !Number.isFinite(parsed.at)) return "unknown";
    if (parsed.value === null) return { at: parsed.at, value: null };
    if (!parsed.value || typeof parsed.value !== "object") return "unknown";
    return { at: parsed.at, value: parsed.value as Numbers };
  } catch {
    return "unknown";
  }
}
