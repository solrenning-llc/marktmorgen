/**
 * The list of creators who said their affiliate program may be listed in the
 * directory (app/affiliate-programs, lib/affiliate-directory.ts).
 *
 * Why an index and not a scan. The only way to enumerate stores is
 * `storesAfter`, a SCAN over the whole keyspace in pages of two hundred keys.
 * That is right for a nightly job and wrong for a page: every store carries
 * dozens of keys of its own — statistics, affiliates, codes, buyer bonds — so
 * a directory page built on a scan would spend thousands of Redis commands per
 * visit, and Upstash charges by the command. So the answer is kept rather than
 * discovered: a set written the moment a creator turns the consent on, and
 * unwritten the moment they turn it off, and the page reads that one set.
 *
 * The consent was collected before the directory opened, asked in the future
 * tense ("if one opens"), so the creators who said yes then are the ones it
 * opened with.
 *
 *   nl:dir:listed   set  the sid of every store whose creator said yes
 *   nl:dir:page     the directory's rows, kept a few minutes; dropped on every save
 *   nl:dir:saves    how many times a program was saved or a store taken out: rows built before the last are never shown
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { costsPaused } from "@/lib/plan-standing";
import type { Store } from "@/lib/store";

const LISTED = "nl:dir:listed";

/** Where lib/affiliate-directory.ts keeps the rows it built, dropped whenever a program is saved. */
export const DIRECTORY_CACHE = "nl:dir:page";

/**
 * A count that moves with every drop of those rows. Building them reads every listed store and can take seconds: rows
 * read before a creator took their program out, and kept after it, would have listed them again for ten minutes
 * (#5200). Kept with the count read before the build, they are shown only while it is still the count.
 */
export const DIRECTORY_SAVES = "nl:dir:saves";

/**
 * How many programs the directory lists before search engines are asked to
 * show it. Below that the page is open to anyone with the link, and says how
 * many programs there are, but a search result for it would promise a
 * catalogue that is not there yet.
 */
export const INDEX_DIRECTORY_AT = 10;

/**
 * Whether this store's programme would belong in a directory.
 *
 * Consent is necessary and not sufficient. A listing has to be worth an
 * affiliate's click: a programme switched off earns nobody anything, and a
 * store with nothing that pays a commission is a row that wastes the one
 * glance it gets. The page asks more of a row besides (lib/affiliate-directory.ts,
 * directoryRow): a store that can take a card today, with a product that earns.
 */
export function wouldList(store: Store): boolean {
  return Boolean(store.affiliates.enabled && store.affiliates.directory && store.affiliates.percent > 0 && store.sid);
}

/**
 * Keeps the set in step with what a creator just saved. Called on every save
 * of the programme, not only when the answer changed, because the cost of
 * being certain is one command and the cost of drift is a list that quietly
 * stops matching the consents behind it.
 */
export async function rememberListing(store: Store): Promise<void> {
  if (!store.sid || !isRedisConfigured()) return;
  await redisPipeline([[wouldList(store) ? "SADD" : "SREM", LISTED, store.sid], ["INCR", DIRECTORY_SAVES], ["DEL", DIRECTORY_CACHE]]);
}

/** What the store's record says of whether its program can be on the page: the consent, and the till open (canSell). */
function onThePage(store: Store): boolean {
  return wouldList(store) && Boolean(store.stripeAccountId) && store.stripeChargesEnabled && store.subscriptionActive && !costsPaused(store) && !store.suspended;
}

/**
 * Drops the kept rows when a listed store stops selling: its plan ended or was not paid, its Stripe account was let go
 * or stopped taking cards, or it was switched off after notices about its content. The next page is built without it,
 * and not up to ten minutes later (#5010 row 154). Any other change to a store that stays on the page, or was not on it, drops nothing. A failure is logged and the rows run
 * out by themselves, as before: the change to the store is never lost for it.
 */
export async function dropWhenSalesStop(before: Store, after: Store): Promise<void> {
  if (!onThePage(before) || onThePage(after) || !isRedisConfigured()) return;
  await redisPipeline([["INCR", DIRECTORY_SAVES], ["DEL", DIRECTORY_CACHE]]).catch((error) => console.error("could not drop the directory's kept rows", error));
}

/** Takes a store out, whatever it had said. For a store being deleted. */
export async function forgetListing(sid: string): Promise<void> {
  if (!sid || !isRedisConfigured()) return;
  await redisPipeline([["SREM", LISTED, sid], ["INCR", DIRECTORY_SAVES], ["DEL", DIRECTORY_CACHE]]);
}

/** How many creators have said yes and would be listed today. */
export async function listedCount(): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const [count] = await redisPipeline([["SCARD", LISTED]]);
  return Number(count) || 0;
}

/**
 * The sids of the listed stores, in pages.
 *
 * One command for a page of stores rather than a walk over the database
 * (lib/affiliate-directory.ts, readDirectory).
 */
export async function listedStores(cursor = "0", count = 100): Promise<{ sids: string[]; next: string }> {
  if (!isRedisConfigured()) return { sids: [], next: "0" };
  const [reply] = await redisPipeline([["SSCAN", LISTED, cursor, "COUNT", String(count)]]);
  const rows = Array.isArray(reply) ? reply : [];
  return {
    next: typeof rows[0] === "string" ? rows[0] : "0",
    sids: Array.isArray(rows[1]) ? (rows[1] as unknown[]).map(String) : [],
  };
}
