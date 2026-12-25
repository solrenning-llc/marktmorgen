/**
 * Where a product's page of blocks is kept (lib/sales-page.ts says what it
 * is): one small record per product, under the store's statsId, like the
 * long description.
 *
 * The store's own record says only whether a product has a page (its `page`
 * flag), so the store page — read on every visit — never carries thirty
 * blocks of somebody else's product. The page is read only by the product's
 * own page, the page after a free sign-up and the studio.
 *
 *   nl:product:page:<statsId>:<productId>  -> the page, as JSON
 *   nl:product:pics:<statsId>              -> hash: picture path -> the product whose page shows it
 *   nl:sblock:uses:<statsId>:<section>     -> set: the pages carrying a saved section (lib/saved-block-store.ts),
 *                                             kept with every save
 *   nl:product:pages:<statsId>:<productId> -> list: the page as it was before each of its last
 *                                             five saves, newest first, as "<ms>\n<json>"; kept
 *                                             as long as the page (since 18 October 2026: until
 *                                             then forgotten 30 days after the last save)
 *   nl:product:landing:<statsId>:<productId> -> its campaigns' landing words (lib/campaign-landing-store.ts),
 *                                             forgotten with the page
 *
 * A page and its earlier versions take room in the store's data room
 * (lib/store-data.ts) before they are written, one slot for the page (with
 * its pictures' and sections' entries) and one for its versions, so a save
 * that does not fit is refused and the page stays as it was.
 *
 * A page's pictures are files in the store's picture folder
 * (lib/product-image.ts). Each belongs to the one page that first showed it,
 * written down in the hash, so that taking a picture off a page — or removing
 * the product — deletes a file no other page is showing, and never one that
 * another page is.
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { dropLandings } from "@/lib/campaign-landing-store";
import { HDEL_IF_EQUAL, UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { returnToDoor, takePictureDoor } from "@/lib/picture-door";
import { EMPTY_PAGE, MAX_STORED_PAGE_BYTES, type SalesPage, parsePage, picturePaths } from "@/lib/sales-page";
import { sectionsOn } from "@/lib/saved-blocks";
import { sectionUsesKey, usesCommands } from "@/lib/saved-block-store";
import { storeLiveFence } from "@/lib/store-live-cache";
import type { Store } from "@/lib/store";
import { type DataChange, type DataStore, giveData, needData, noteData } from "@/lib/store-data";
import { ENTRY_BYTES, dataBytes } from "@/lib/store-data-rules";

const pageKey = (statsId: string, productId: string) => `nl:product:page:${statsId}:${productId}`;
const picsKey = (statsId: string) => `nl:product:pics:${statsId}`;
const versionsKey = (statsId: string, productId: string) => `nl:product:pages:${statsId}:${productId}`;

/** How many earlier versions of a page are kept. */
export const MAX_VERSIONS = 5;

const PAGE_SLOT = (productId: string) => `pg:${productId}`;
const VERSIONS_SLOT = (productId: string) => `pv:${productId}`;

/** What a page counts for in the store's data room: its record, and an entry for each of its pictures and saved sections. */
function pageBytes(page: SalesPage, json: string): number {
  return dataBytes([json], 1) + (picturePaths(page).length + sectionsOn(page).length) * ENTRY_BYTES + (page.test ? AB_RECORD_BYTES : 0);
}

/**
 * What a headline test's counts weigh at the most (lib/headline-test.ts):
 * eleven fields and the key. Counted with the page while the test is on it,
 * and for TEST_KEPT_DAYS once it is taken off or replaced, which is how long
 * its counts can still be written to and kept: a checkout opened from it is
 * counted for up to forty days, and its record is kept 400 after that.
 */
export const AB_RECORD_BYTES = 1_024;
const TEST_KEPT_DAYS = 440;

/** The id of the headline test a stored record carries, or "". */
function testOfRecord(raw: unknown): string {
  if (typeof raw !== "string" || !raw || raw.length > MAX_STORED_PAGE_BYTES) return "";
  try {
    return parsePage(JSON.parse(raw)).test?.id ?? "";
  } catch {
    return "";
  }
}

/** The counts of a test taken off a page, kept by themselves until they expire. */
const endedTest = (now: number) => ({ until: now + TEST_KEPT_DAYS * 86_400_000, bytes: AB_RECORD_BYTES });

/**
 * Says these pictures are this product's page's. Returns the ones that are
 * not: already shown on another product's page, which keeps them.
 */
export async function claimPictures(statsId: string, productId: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0 || !isRedisConfigured()) return [];
  await redisPipeline(paths.map((path) => ["HSETNX", picsKey(statsId), path, productId]));
  const [owners] = await redisPipeline([["HMGET", picsKey(statsId), ...paths]]);
  const list = Array.isArray(owners) ? owners : [];
  return paths.filter((_, i) => list[i] !== productId);
}

/**
 * Says these pictures, new on this page, are this page's, and returns whether
 * every one of them may be: each has to be let in through the picture door
 * for this very save (lib/picture-door.ts, taken here) or be written down as
 * this page's already (a save tried again after a failure).
 *
 * The store's pictures share one folder, and this registry lists only the
 * pages' pictures: a product's, a link's, a buyer's review photo or an
 * email's picture sit in the same folder unlisted. So a name that is neither
 * fresh from the door nor this page's is refused, never claimed; otherwise
 * taking it off this page later would delete a file another record shows.
 * Another page's picture is refused as before. A picture from before the door
 * existed stays on the page that shows it: it is never new there.
 *
 * A save that is refused writes none of them down as this page's (Codex N1 on
 * #2843, MEDIUM): written down and then refused, a picture the creator's next
 * save left out was owned for good by a page that never showed it, kept and
 * refused to every other page. What this call took from the door goes back on
 * it instead: unchecked, as it was noted; checked, as put back once
 * (lib/picture-door.ts putBackOnce), so the next save that shows it checks it
 * again only paid for as a studio request (lib/picture-check.ts), and the
 * studio-blob line holds. A name the door did not give this save refuses it
 * before anything is read. Nothing is deleted here.
 * `check` is given the ones this call took from the door, before any of them is
 * written down as this page's, and answers which are pictures (MR audit gap 1:
 * each is asked about in the file store once, when taken). Only those become
 * the page's, so being this page's always means checked (Codex Z on #2843): a
 * take whose check never finished, a lost reply or a crash, leaves a picture
 * neither in the door nor owned, refused by every later save, never put on
 * unchecked.
 * A take from the door that cannot be confirmed throws (takePictureDoor), so
 * the page is refused with server_error before it is written.
 */
export async function claimNewPictures(
  statsId: string, pageId: string, paths: string[], check?: (taken: ReadonlyMap<string, number>) => Promise<{ good: string[]; unknown: string[] }>,
): Promise<boolean> {
  const unique = [...new Set(paths)];
  if (unique.length === 0) return true;
  // Not known is ours to say, never "add the picture again" (Claude 4 on #2156): it throws, and the route answers
  // server_error before anything is written.
  if (!isRedisConfigured()) throw new UnknownReplyError("page pictures: no database");
  const [owners] = await redisPipeline([["HMGET", picsKey(statsId), ...unique]]);
  if (!Array.isArray(owners) || owners.length !== unique.length) throw new UnknownReplyError("page pictures: HMGET");
  const list = owners;
  // An owner is a name or nobody (null); any other answer is unknown, and throws as the read above does.
  if (list.some((owner) => owner !== null && typeof owner !== "string")) throw new UnknownReplyError("page pictures: an owner");
  if (unique.some((_, i) => typeof list[i] === "string" && list[i] !== "" && list[i] !== pageId)) return false;
  const unclaimed = unique.filter((_, i) => list[i] !== pageId);
  const taken = await takePictureDoor(unclaimed);
  const tookNow = unclaimed.filter((path) => taken.has(path));
  // One the door did not give this save can never be claimed: refused before anything is read, and what it took goes
  // back on the door as it was noted, unchecked (Codex N1 on #2843).
  if (tookNow.length !== unclaimed.length) {
    await returnToDoor(tookNow.map((path) => [path, taken.get(path) as number]));
    return false;
  }
  // Checked before they are written down as this page's, and only those that are pictures are (Codex Z on #2843).
  // A check that did not finish puts its picture back on the door (lib/picture-check.ts), and the save throws, so the
  // route answers server_error and the creator's save tried again checks it again (Claude 2 on #2843, 6750890970).
  const checks = check && tookNow.length ? await check(new Map(tookNow.map((path) => [path, taken.get(path) as number]))) : { good: tookNow, unknown: [] };
  const checked = new Set(checks.good);
  const fresh = tookNow.filter((path) => checked.has(path));
  // Those that passed go back on the door, as put back once, whenever the save is not taken whole: written down first
  // and then refused, one the next save left out would stay this page's for good (Codex N1 on #2843, MEDIUM).
  const backChecked = (paths: string[]) => returnToDoor(paths.map((path) => [path, Math.floor(taken.get(path) as number) + 0.5]));
  if (checks.unknown.length || fresh.length !== unclaimed.length) {
    await backChecked(fresh);
    if (checks.unknown.length) throw new Error("page pictures: a check of the file store did not finish");
    return false;
  }
  if (fresh.length === 0) return true;
  await redisPipeline(fresh.map((path) => ["HSETNX", picsKey(statsId), path, pageId]));
  const [after] = await redisPipeline([["HMGET", picsKey(statsId), ...fresh]]);
  if (Array.isArray(after) && after.length === fresh.length && fresh.every((_, i) => after[i] === pageId)) return true;
  // Not all written down as this page's (another page's first, or a reply not known): only this attempt's own are let
  // go of, each only while it still names this page (HDEL_IF_EQUAL), and those go back on the door; none was this
  // page's before (unclaimed), so a field naming it now was written by this save.
  const undone = repliesFor(await redisPipeline(fresh.map((path) => ["EVAL", HDEL_IF_EQUAL, 1, picsKey(statsId), path, pageId])), fresh.length);
  const counts = undone ? undone.map(countOf) : null;
  if (!counts || counts.some((c) => c !== 0 && c !== 1)) throw new UnknownReplyError("page pictures: letting go of a refused claim");
  await backChecked(fresh.filter((_, i) => counts[i] === 1));
  return false;
}

/**
 * Lets go of pictures a page no longer shows. Returns the files to delete:
 * only those this product's page was the one showing.
 */
export async function releasePictures(statsId: string, productId: string, paths: string[]): Promise<string[]> {
  if (paths.length === 0 || !isRedisConfigured()) return [];
  const [owners] = await redisPipeline([["HMGET", picsKey(statsId), ...paths]]);
  const list = Array.isArray(owners) ? owners : [];
  const mine = paths.filter((_, i) => list[i] === productId);
  if (mine.length) await redisPipeline([["HDEL", picsKey(statsId), ...mine]]);
  return mine;
}

/**
 * A product's page, or the empty page when Redis confirms none is kept (a GET
 * that answers null). Any other answer (no reply, more than one, a slot that
 * is not a text, a kept record that is not a page) throws UnknownReplyError,
 * so nothing is ever decided from an empty page that was not (CX-123 rule 24;
 * Codex T's proof, C4-20261106-2610-C6-153). A failed request throws as before.
 */
export async function readPage(statsId: string | null, productId: string): Promise<SalesPage> {
  if (!statsId || !isRedisConfigured()) return { ...EMPTY_PAGE, blocks: [] };
  const replies = repliesFor(await redisPipeline([["GET", pageKey(statsId, productId)]]), 1);
  if (!replies) throw new UnknownReplyError("a page read");
  return pageOf(replies[0]);
}

/**
 * The UTF-8 bytes a product's kept page record weighs (STRLEN, Redis's own count), read exactly: 0 when none is kept,
 * null for any other answer or a failed request, never a size guessed (rule 24). What a publish pays its reads by.
 */
export async function keptPageBytes(statsId: string, productId: string): Promise<number | null> {
  try {
    const replies = repliesFor(await redisPipeline([["STRLEN", pageKey(statsId, productId)]]), 1);
    const bytes = replies ? replies[0] : undefined;
    return typeof bytes === "number" && Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : null;
  } catch {
    return null;
  }
}

/** A page that grew past what was counted for reading it: nothing was read whole, and nothing is decided from it. */
export class PageGrown extends Error {
  constructor() {
    super("The page changed while it was being read. Try again in a moment.");
    this.name = "PageGrown";
  }
}

/**
 * A product's page, read no further than `most` bytes (what keptPageBytes measured and the caller counted): a page grown
 * since is read cut, cannot be read, and throws PageGrown, so never more is read than was paid for.
 */
export async function readPageWithin(statsId: string | null, productId: string, most: number): Promise<SalesPage> {
  if (!statsId || !isRedisConfigured() || most <= 0) return { ...EMPTY_PAGE, blocks: [] };
  const [raw] = repliesFor(await redisPipeline([["GETRANGE", pageKey(statsId, productId), 0, most - 1]]), 1) ?? [undefined];
  if (typeof raw !== "string") throw new UnknownReplyError("a page");
  if (!raw) return { ...EMPTY_PAGE, blocks: [] };
  try {
    JSON.parse(raw);
  } catch {
    throw new PageGrown();
  }
  return pageOf(raw);
}

/** A kept page from its GET or MGET slot: null is "none kept", a page's JSON is the page, anything else throws. */
function pageOf(raw: unknown): SalesPage {
  if (raw === null) return { ...EMPTY_PAGE, blocks: [] };
  if (typeof raw !== "string" || !raw || raw.length > MAX_STORED_PAGE_BYTES) throw new UnknownReplyError("a kept page");
  try {
    return pageRecordExact(raw, "a kept page");
  } catch {
    throw new UnknownReplyError("a kept page");
  }
}

/**
 * Values of many keys, a hundred at a command (MGET): what the whole export
 * reads (lib/store-export.ts). Each command must answer exactly one list with
 * one slot per key asked, or the whole read throws UnknownReplyError.
 */
async function readMany(keys: string[]): Promise<unknown[]> {
  const out: unknown[] = [];
  for (let i = 0; i < keys.length; i += 100) {
    const asked = keys.slice(i, i + 100);
    const replies = repliesFor(await redisPipeline([["MGET", ...asked]]), 1);
    const values = replies ? repliesFor(replies[0], asked.length) : null;
    if (!values) throw new UnknownReplyError("a batch of page reads");
    out.push(...values);
  }
  return out;
}

/** The pages of many products, in their order, a hundred at a command; throws like readPage when any answer is unknown. */
export async function readPages(statsId: string | null, productIds: string[]): Promise<SalesPage[]> {
  if (!statsId || !isRedisConfigured()) return productIds.map(() => ({ ...EMPTY_PAGE, blocks: [] }));
  return (await readMany(productIds.map((id) => pageKey(statsId, id)))).map(pageOf);
}

/** Whether a page has anything the product's page should draw instead of its plain layout. */
export function hasBlocks(page: SalesPage): boolean {
  return page.blocks.length > 0;
}

/**
 * One page save, whole, only while its store is live (#5255, Codex L-20261120-1749), by the rule of store-cache-live:v3
 * (lib/live-fence.ts). A save goes on after the store lock's lease when its request was held up, and the store may have
 * been erased by then: the page, its earlier versions and its section uses would be back with nothing left to delete
 * them. KEYS: the store's live key, the erasing hash, the page, its versions, then the section uses. ARGV: the store's
 * erasing field, its statsId ("" for a store with an id), its ref, the page ("" forgets it), the version kept ("" for
 * none), how many versions, the page's name in the uses, and how many of the uses take it (the rest let it go).
 * 1 written; 0 gone, erasing or moved, nothing written; -1 an owner's record that does not parse, nothing written.
 */
export const WRITE_PAGE_LIVE = `-- marktmorgen:page-write-live:v1
if redis.call("HGET", KEYS[2], ARGV[1]) then return 0 end
if ARGV[2] == "" then
  if redis.call("GET", KEYS[1]) ~= ARGV[3] then return 0 end
else
  local raw = redis.call("GET", KEYS[1])
  if not raw then return 0 end
  local ok, record = pcall(cjson.decode, raw)
  if not ok or type(record) ~= "table" then return -1 end
  if record["statsId"] ~= ARGV[2] then return 0 end
end
if ARGV[4] == "" then redis.call("DEL", KEYS[3]) else redis.call("SET", KEYS[3], ARGV[4]) end
if ARGV[5] ~= "" then
  redis.call("LPUSH", KEYS[4], ARGV[5])
  redis.call("LTRIM", KEYS[4], 0, tonumber(ARGV[6]) - 1)
  redis.call("PERSIST", KEYS[4])
end
for i = 5, #KEYS do
  if i - 4 <= tonumber(ARGV[8]) then redis.call("SADD", KEYS[i], ARGV[7]) else redis.call("SREM", KEYS[i], ARGV[7]) end
end
return 1`;

/** Billed for one WRITE_PAGE_LIVE: the EVAL, the fence's two reads, the page, its version's three and one for each section use. */
export const writePageCommands = (uses: number): number => 7 + uses;
/** What the fence adds to a page save: its EVAL and its two reads, beside the SET, LPUSH, LTRIM and PERSIST sent before it. */
export const PAGE_FENCE_EXTRA_COMMANDS = writePageCommands(0) - 4;

/**
 * Writes a page, or forgets it when it has no blocks and nothing else set, only while `room`'s store is live; throws
 * when it is gone or the write is not confirmed.
 * Its room is taken first (DataRoomError when it does not fit); `always`
 * counts it whatever it comes to, for what the store already had.
 */
export async function writePage(statsId: string, productId: string, page: SalesPage, room: DataStore & Pick<Store, "email" | "sid" | "extra" | "statsId">, always = false): Promise<void> {
  const empty = page.blocks.length === 0 && !page.seoTitle && !page.seoDescription && !page.next;
  const json = JSON.stringify(page);
  const key = versionsKey(statsId, productId);
  // Read exactly: what the page was is kept below, so a reply that does not say it stops the save. Taken as "no page",
  // the earlier version would be lost, and a section it carried would still name it.
  const [before, kept, oldest] = repliesFor(await redisPipeline([["GET", pageKey(statsId, productId)], ["LLEN", key], ["LINDEX", key, -1]]), 3) ?? [];
  const count = countOf(kept);
  if ((before !== null && typeof before !== "string") || count === null || (oldest !== null && typeof oldest !== "string")) throw new UnknownReplyError("a page and its versions");
  // What the page was, kept so a save can be undone from the studio. The
  // version pushed takes room; the oldest one it pushes out gives its own back.
  let versions = 0;
  let entry = "";
  if (typeof before === "string" && before && before !== json && before.length <= MAX_STORED_PAGE_BYTES) {
    entry = `${Date.now()}\n${before}`;
    versions = dataBytes([entry], 1) - (count >= MAX_VERSIONS && typeof oldest === "string" ? dataBytes([oldest], 1) : 0);
  }
  const ended = testOfRecord(before);
  const changes: DataChange[] = [{ slot: PAGE_SLOT(productId), bytes: empty ? 0 : pageBytes(page, json), set: true }, { slot: VERSIONS_SLOT(productId), bytes: versions }];
  if (ended && (empty || page.test?.id !== ended)) changes.push(endedTest(Date.now()));
  if (always) await noteData(room, changes);
  else await needData(room, changes);
  // Which saved sections the page carries, before and after (lib/saved-blocks.ts).
  const now = empty ? [] : sectionsOn(page);
  const left = sectionsOfRecord(before).filter((id) => !now.includes(id));
  const fence = await storeLiveFence({ ...room, statsId });
  if (fence.statsId === null) throw new UnknownReplyError("a page's save");
  const uses = [...now, ...left].map((id) => sectionUsesKey(statsId, id));
  const written = repliesFor(await redisPipeline([[
    "EVAL", WRITE_PAGE_LIVE, 4 + uses.length, fence.live, fence.erasing, pageKey(statsId, productId), key, ...uses,
    fence.field, fence.statsId, fence.ref, empty ? "" : json, entry, MAX_VERSIONS, productId, now.length,
  ]]), 1)?.[0];
  if (written === 0) throw new Error("a page was not saved: its store is gone or being erased");
  if (written !== 1) throw new UnknownReplyError("a page's save");
}

/** The saved sections a stored record carries; none when it cannot be read. */
function sectionsOfRecord(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw || raw.length > MAX_STORED_PAGE_BYTES) return [];
  try {
    return sectionsOn(parsePage(JSON.parse(raw)));
  } catch {
    return [];
  }
}

export type PageVersion = { at: number; page: SalesPage };

/** The page as it was before each of its last saves, newest first. */
/**
 * How many versions of a page are kept, read exactly (LLEN) and at most the
 * MAX_VERSIONS readVersions reads, so a reading of them is paid for before it
 * is made (lib/mcp-tools.ts); null when Redis answered in another shape.
 */
export async function countVersions(statsId: string | null, productId: string): Promise<number | null> {
  if (!statsId || !isRedisConfigured()) return 0;
  const replies: unknown = await redisPipeline([["LLEN", versionsKey(statsId, productId)]]);
  if (!Array.isArray(replies) || replies.length !== 1) return null;
  const n = replies[0];
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? Math.min(n, MAX_VERSIONS) : null;
}

/**
 * A product's page exactly as kept, for a reader that must never take an
 * answer it does not know for an empty page (the MCP tools): null when no
 * page is kept; throws when Redis's answer is not exactly one text or null,
 * or when the kept record is not a page.
 */
export async function readPageExact(statsId: string, productId: string): Promise<{ page: SalesPage | null; bytes: number }> {
  if (!isRedisConfigured()) throw new Error("the page could not be read");
  const reply: unknown = await redisPipeline([["GET", pageKey(statsId, productId)]]);
  if (!Array.isArray(reply) || reply.length !== 1) throw new Error("the page could not be read");
  const raw = reply[0];
  if (raw === null) return { page: null, bytes: 0 };
  if (typeof raw !== "string" || !raw || raw.length > MAX_STORED_PAGE_BYTES) throw new Error("the page could not be read");
  return { page: pageRecordExact(raw, "the page could not be read"), bytes: Buffer.byteLength(raw, "utf8") };
}

/** A kept page record decoded: an object with its list of blocks, before the forgiving normalization; anything else throws (Codex J on #1821: JSON null or [] is not an empty page). */
function pageRecordExact(json: string, what: string): SalesPage {
  let decoded: unknown;
  try {
    decoded = JSON.parse(json);
  } catch {
    throw new Error(what);
  }
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded) || !Array.isArray((decoded as { blocks?: unknown }).blocks)) throw new Error(what);
  try {
    return parsePage(decoded);
  } catch {
    throw new Error(what);
  }
}

/**
 * A page's kept versions exactly as kept, newest first, for a reader that must
 * never take an answer it does not know for "no versions" (the MCP tools):
 * throws when Redis's answer is not exactly one list of texts, or when a kept
 * version is not one, so nothing is left out unsaid.
 */
export async function readVersionsExact(statsId: string, productId: string): Promise<{ versions: PageVersion[]; bytes: number }> {
  if (!isRedisConfigured()) throw new Error("the page's versions could not be read");
  const reply: unknown = await redisPipeline([["LRANGE", versionsKey(statsId, productId), 0, MAX_VERSIONS - 1]]);
  if (!Array.isArray(reply) || reply.length !== 1 || !Array.isArray(reply[0])) throw new Error("the page's versions could not be read");
  const versions: PageVersion[] = [];
  let bytes = 0;
  for (const entry of reply[0] as unknown[]) {
    if (typeof entry !== "string") throw new Error("the page's versions could not be read");
    bytes += Buffer.byteLength(entry, "utf8");
    const cut = entry.indexOf("\n");
    const at = Number(entry.slice(0, cut));
    if (cut < 1 || !Number.isFinite(at)) throw new Error("the page's versions could not be read");
    versions.push({ at, page: pageRecordExact(entry.slice(cut + 1), "the page's versions could not be read") });
  }
  return { versions, bytes };
}

export async function readVersions(statsId: string | null, productId: string): Promise<PageVersion[]> {
  if (!statsId || !isRedisConfigured()) return [];
  const reply: unknown = await redisPipeline([["LRANGE", versionsKey(statsId, productId), 0, MAX_VERSIONS - 1]]);
  // An answer that is not one list is unknown, never "no earlier versions" (CX-123 rule 24; audit of the API routes,
  // 11 Nov 2026): app/api/store/page-versions then refuses, and the editor says they could not be read just now.
  if (!Array.isArray(reply) || reply.length !== 1 || !Array.isArray(reply[0])) throw new Error("the page's versions could not be read");
  const list: unknown[] = reply[0];
  const out: PageVersion[] = [];
  for (const entry of list) {
    if (typeof entry !== "string") continue;
    const cut = entry.indexOf("\n");
    const at = Number(entry.slice(0, cut));
    if (cut < 1 || !Number.isFinite(at)) continue;
    try {
      out.push({ at, page: parsePage(JSON.parse(entry.slice(cut + 1))) });
    } catch {
      // A version that cannot be read is left out, never shown half.
    }
  }
  return out;
}

/**
 * A page was dropped, but not all it held could be confirmed gone (its campaigns' landings): what is left stays
 * counted in the store's room. `pictures` are still the files the page was the one showing, released and to delete.
 */
export class PageDropIncomplete extends Error {
  constructor(readonly pictures: string[], readonly kept: unknown) {
    super("The page was deleted, but some of its records could not be confirmed gone; they stay counted until they are.");
  }
}

/**
 * What a route deletes after dropPage failed: the pictures it released when it got that far (PageDropIncomplete),
 * none otherwise; and the failure is said in the log, never taken for a page dropped whole (Codex G2, #1947).
 */
export function picturesOfFailedDrop(error: unknown): string[] {
  console.error("a removed page's records could not all be confirmed gone; what is left stays counted in the store's room", error);
  return error instanceof PageDropIncomplete ? error.pictures : [];
}

/**
 * Forgets the page of a product that is gone, and gives back its room. Returns the picture files it was the one
 * showing, to delete. When its campaigns' landings cannot be confirmed gone, the rest is still done and it throws
 * PageDropIncomplete with those pictures: never a page said dropped whole while its landings may be kept.
 */
export async function dropPage(statsId: string | null, productId: string, room: DataStore): Promise<string[]> {
  if (!statsId || !isRedisConfigured()) return [];
  const held = await readPage(statsId, productId).catch(() => ({ ...EMPTY_PAGE, blocks: [] }));
  const shown = picturePaths(held);
  // A failed page step does not keep its campaigns' landings: they are still tried below, and the failure is said
  // after them (Claude 5 on #1947). The page's room is given back only once its records are confirmed sent.
  let pageFailed: { error: unknown } | null = null;
  try {
    await redisPipeline([["DEL", pageKey(statsId, productId), versionsKey(statsId, productId)], ...usesCommands(statsId, productId, sectionsOn(held), [])]);
    await giveData(room, [{ slot: PAGE_SLOT(productId), bytes: 0, set: true }, { slot: VERSIONS_SLOT(productId), bytes: 0, set: true }]);
  } catch (error) {
    pageFailed = { error };
  }
  // Its campaigns' landings are its page's words: they go with it (lib/campaign-landing-store.ts). Their room is
  // given back only by the step that drops them, so one not confirmed stays counted.
  const landings = await dropLandings(statsId, productId, room).then(() => null, (error: unknown) => ({ error }));
  if (pageFailed) throw new PageDropIncomplete([], pageFailed.error);
  // A test's counts stay until they expire, counted on their own.
  if (held.test) await noteData(room, [endedTest(Date.now())]);
  const pictures = await releasePictures(statsId, productId, shown);
  if (landings) throw new PageDropIncomplete(pictures, landings.error);
  return pictures;
}
