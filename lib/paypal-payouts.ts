/**
 * Paying affiliates from the creator's own PayPal, in one press or by itself
 * on payday, without the money ever passing through Marktmorgen.
 *
 *   nl:pp:<statsId>          the creator's PayPal app: its Client ID, its Secret sealed, auto-pay on or off
 *   nl:pp:open:<statsId>     batches sent and not yet settled: what each affiliate was sent
 *   nl:pp:item:<item>        a PayPal payout item already written into the book (once)
 *   nl:pp:stores             the stores with a batch still open, for the daily job
 *   nl:pp:pace:<statsId>     a reading asked for by a view, so the next views for a few minutes do not ask PayPal again
 *
 * How it works, and why this way. PayPal's Payouts API only ever sends money
 * from the balance of the account whose app makes the call. So the creator
 * makes the app, in their own PayPal Business account, with Payouts switched
 * on, and gives us its Client ID and Secret — the way FirstPromoter, Rewardful
 * and Affiliatly connect to a merchant's PayPal. Every payment then leaves the
 * creator's PayPal for the affiliate's, and nothing is held, pooled or moved
 * by us: we tell PayPal what the book says is owed, and PayPal does the rest
 * under the creator's own account and PayPal's own rules.
 *
 * The Secret is sealed before it is written (lib/secret-box.ts), never shown
 * again, and taken away with one press. The app can be made with Payouts and
 * nothing else, which is what the studio asks for.
 *
 * The book only says "paid" once PayPal does. A batch is sent; each affiliate
 * in it is "on its way" until PayPal reports the item: SUCCESS writes the
 * payout into the book, once; FAILED, RETURNED, BLOCKED, REFUNDED or REVERSED
 * leaves the commission owed, to be paid again; PENDING, UNCLAIMED and ONHOLD
 * stay on their way. An affiliate on their way is left out of every new batch
 * and file, so nobody is paid twice. Request bodies follow PayPal's published
 * OpenAPI description (payments_payouts_batch_v1).
 */
import { createHmac } from "node:crypto";
import { types } from "node:util";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { canSeal, deriveKey, seal, unseal } from "@/lib/secret-box";
import { type Affiliate, type Book, BOOK_STRIPE_PAGES, addPayoutOnce, bookSizes, filePayouts, payAddress, payoutIdForItem, payoutReference, payoutReferences, readBook, readPayoutsExact } from "@/lib/affiliates";
import { type BookSizes, bookWork } from "@/lib/api-read-rules";
import { type BatchLine, WRITE_PAY_FILE, batchTotal, keepPayFile, owedLinesWhere, payFileGuard, payoutNote, readPayFiles } from "@/lib/affiliate-payouts";
import { plainAmount } from "@/lib/money";
import { takeAllowance } from "@/lib/store-allowance";
import { UnknownReplyError, repliesFor } from "@/lib/redis-reply";
import { LockBusyError, holdLock, withLock } from "@/lib/redis-lock";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { readPendingPayoutBatches, type PendingPayoutBatch } from "@/lib/pending-payouts";
import { DataRoomError, dataTakenOf } from "@/lib/store-data";
import { ERASING_KEY, MAX_STORE_BYTES, type Store, erasingField, ownerKey, storeForId, storeIdCommand, storeIdGone, storeRef } from "@/lib/store";

/** Local tests may point this at a stand-in on 127.0.0.1; nothing else is taken. */
const PAYPAL_API = /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.PAYPAL_API_BASE ?? "")
  ? (process.env.PAYPAL_API_BASE as string)
  : "https://api-m.paypal.com";

/** The scope PayPal grants an app with Payouts switched on (its OpenAPI description). */
export const PAYOUTS_SCOPE = "https://uri.paypal.com/payments/payouts";
const CLIENT_ID = /^[A-Za-z0-9_-]{20,128}$/;
const SECRET = /^[A-Za-z0-9_-]{20,128}$/;
const BATCH_ID = /^[A-Z0-9]{6,30}$/;
/** Statuses after which a payout item never changes again, for our purposes. */
const PAID = "SUCCESS";
const NOT_PAID = new Set(["FAILED", "RETURNED", "BLOCKED", "REFUNDED", "REVERSED"]);
const TIMEOUT_MS = 20_000;

const linkKey = (statsId: string) => `nl:pp:${statsId}`;
const openKey = (statsId: string) => `nl:pp:open:${statsId}`;
const itemKey = (item: string) => `nl:pp:item:${item}`;
/**
 * How long an item's mark was kept when a batch wrote it (SET NX EX, before payouts took their item's id on 8 November
 * 2026): the marks read now (lib/affiliates.ts, an older PayPal payout's Undo, #4606) lapse by then, and the family's
 * bound in lib/data-families.ts is this one (tests/closing-families.test.ts, TIMED_IN_CODE; Claude 4 cloud Z on #4614).
 */
export const ITEM_MARK_SECONDS = 400 * 86_400;
const STORES = "nl:pp:stores";
const paceKey = (statsId: string) => `nl:pp:pace:${statsId}`;
/** How long a reading asked for by a view stands for the next views (settlePayPal, `paced`). */
const SETTLE_PACE_SECONDS = 300;
/**
 * The studio's "Check with PayPal" press: never held back by a view's pace (it would answer a check that was not made,
 * reviews of #4212), but by its own mark, so a creator who presses again within this time is told PayPal was asked
 * already, and repeated presses stay bounded.
 */
export const PRESS_PACE_SECONDS = 60;
const pressKey = (statsId: string) => `nl:pp:press:${statsId}`;
/**
 * The most one reading asked for by a view or a press of "Check with PayPal" spends asking PayPal (settlePayPal): no
 * call is started that could not end before it, so the reading always ends inside its function's 60 s (the studio's
 * affiliates page and the route both set maxDuration = 60). A batch not reached stays on its way, read next time.
 */
export const PAYPAL_READING_MS = 40_000;
/**
 * A reading asked for by a view or a press is a call held for up to its function's 60 s at 2 GB, a new token and up to
 * ten pages of each open batch, and the writes back (C5-20261121-1459-PAYPAL-READING): far more than the one studio
 * request a press took, or the four a page takes. So, once its pace mark is its own and before PayPal is asked, it
 * takes PAYPAL_READING_BASE_UNITS of the store's studio requests, and one more for each PAYPAL_READING_UNIT_COMMANDS of
 * the work its open batches can make (PAYPAL_READING_BATCH_COMMANDS each, PAYPAL_READING_LINE_COMMANDS a line).
 * Refused, it reads nothing. tests/paypal-reading-cost.test.ts holds the units above the reading's cost at the
 * registry's own figures (tests/plan-cost-registry.ts, paypalReadingCost) and the commands under the count. The daily
 * job takes none: it is the company's one run a day, not a store's request.
 */
export const PAYPAL_READING_BASE_UNITS = 7;
export const PAYPAL_READING_UNIT_COMMANDS = 30;
export const PAYPAL_READING_BATCH_COMMANDS = 6;
export const PAYPAL_READING_LINE_COMMANDS = 3;
export function paypalReadingUnits(batches: number, lines: number): number {
  return PAYPAL_READING_BASE_UNITS + Math.ceil((batches * PAYPAL_READING_BATCH_COMMANDS + lines * PAYPAL_READING_LINE_COMMANDS) / PAYPAL_READING_UNIT_COMMANDS);
}
/**
 * A batch whose answer was not known is sent again by the daily job at most once a day, for up to seven days
 * (settleUnknown), and each try first reads the store's whole affiliate book (readBook) to check every line is still
 * owed: the store's work, as large as its programme, which neither the press's units nor the kept invoices' four count
 * (unit #96, C5-20261121-1459-PAYPAL-READING). So, before it reads the book, a try takes UNKNOWN_RETRY_BASE_UNITS of
 * the store's studio requests for its own commands (the lock's tries, the open batches read again, the try counted,
 * the batch held), and one more for each UNKNOWN_RETRY_UNIT_COMMANDS of the book read at the programme's size (bookSizes,
 * as bookWork counts it). A programme not counted, or no room: nothing is read or sent and no try is counted, so the
 * entry waits for the next day, and after UNKNOWN_MANUAL_AFTER_MS goes to the creator's own check, as before.
 * tests/paypal-unknown-retry-cost.test.ts holds the units above the try's cost at every size.
 */
export const UNKNOWN_RETRY_BASE_UNITS = 3;
export const UNKNOWN_RETRY_UNIT_COMMANDS = 30;
export function unknownRetryUnits(sizes: BookSizes): number {
  return UNKNOWN_RETRY_BASE_UNITS + Math.ceil(bookWork(sizes, BOOK_STRIPE_PAGES).commands / UNKNOWN_RETRY_UNIT_COMMANDS);
}
/** A reading out of its time: the batch it was reading stays on its way, with nothing said in the logs. */
class ReadingOutOfTime extends Error {}
const context = (statsId: string) => `paypal-payouts|${statsId}`;

/**
 * The link written only while its store is live, in one step (Codex L-20261119-2344): connectPayPal waits on PayPal
 * to check the app, and the store's erasure can begin or end meanwhile; a plain SET after it would write the sealed
 * Secret back into nl:pp:<statsId>, an erased family, with no expiry. KEYS[1] the store's own key (its id key, or
 * for a store from before ids its record), KEYS[2] the erasing marks (lib/store.ts ERASING_KEY), KEYS[3] the link;
 * ARGV[1] the store's erasing field, ARGV[2] the link; the remaining arguments fence its exact identity (below).
 * 1 written, 0 not (gone, erasing, moved or unconfirmed identity). Billed at most 1 + 3, in place of
 * the SET's 1: a connection stays inside the integration unit's 10 commands (tests/paypal-link-store-erasure.test.ts).
 * lib/redis-memory.ts runs it the same way.
 */
// ARGV[3]: "" for a sid mapping, otherwise the legacy statsId; ARGV[4]: expected ref; ARGV[5]: record byte cap.
// A move preserves sid but repoints its ref. Never check the old ref's marker while accepting another mapped ref.
export const KEEP_LINK_IF_LIVE = `-- marktmorgen:paypal-link-live:v2
if redis.call("HGET", KEYS[2], ARGV[1]) then return 0 end
if ARGV[3] == "" then
  if redis.call("GET", KEYS[1]) ~= ARGV[4] then return 0 end
else
  local raw = redis.call("GETRANGE", KEYS[1], 0, ARGV[5])
  if raw == "" or #raw > tonumber(ARGV[5]) then return 0 end
  local ok, record = pcall(cjson.decode, raw)
  if not ok or type(record) ~= "table" or record["statsId"] ~= ARGV[3] then return 0 end
end
redis.call("SET", KEYS[3], ARGV[2])
return 1`;

/**
 * An open batch written only while its store is live, in one step (Codex L-20261120-0448 and -0349): payWithPayPal
 * writes its batch down before asking PayPal for the money, and settlePayPal writes back the lines still on their way
 * after PayPal answered a batch's status, which can take seconds; a store's erasure can begin meanwhile. A plain HSET
 * (and SADD) would write the affiliates' ids, amounts and receiver prints back into nl:pp:open:<statsId>, an erased
 * family, and, before a send, let the money be asked for after the erasure began. KEYS[1] the store's own key (its id
 * key, or for a store from before ids its record), KEYS[2] the erasing marks (lib/store.ts ERASING_KEY), KEYS[3] the
 * open batches, KEYS[4] the settling's set of stores; ARGV[1] the store's erasing field, ARGV[2] the batch's field,
 * ARGV[3] the batch, ARGV[4] the store's id to put in the settling's set, or "" for none, ARGV[5] "" for a store with
 * an id (its id key read and compared with ARGV[6], the ref that began this work); for a store from before ids,
 * its statsId, compared with its owner's
 * record's own: after that store's erasure its owner may make a new store under the same key, and that record's being
 * there must not let the erased store's batch back in (Codex P on #4963; the v2 identity of #4964,
 * lib/store-live-cache.ts). A record that does not parse is not this store. Answers -1, nothing written, when the
 * store is gone, being erased or no longer its owner's; otherwise { HSET's answer, SADD's answer or 0 }. Billed 1 + 2 + the writes:
 * three more than the plain writes it replaces (tests/plan-cost-registry.ts, PAYPAL_PRESS_COMMANDS). lib/redis-memory.ts
 * runs it the same way.
 */
// Codex L: moveAccount keeps the sid but changes its mapped ref. A response begun under the old ref must not
// republish a private batch after the moved store's closing walk passed it. GET replaces EXISTS (same command count).
export const KEEP_OPEN_IF_LIVE = `-- marktmorgen:paypal-open-live:v3
if redis.call("HGET", KEYS[2], ARGV[1]) then return -1 end
if ARGV[5] == "" then
  if redis.call("GET", KEYS[1]) ~= ARGV[6] then return -1 end
else
  local raw = redis.call("GET", KEYS[1])
  if not raw then return -1 end
  local ok, record = pcall(cjson.decode, raw)
  if not ok or type(record) ~= "table" or record["statsId"] ~= ARGV[5] then return -1 end
end
local held = redis.call("HSET", KEYS[3], ARGV[2], ARGV[3])
local added = 0
if ARGV[4] ~= "" then added = redis.call("SADD", KEYS[4], ARGV[4]) end
return {held, added}`;
/**
 * Takes a store out of the settling's set only while it has no open batch (#4395): a payout sent while the settling was
 * finishing had just put its batch and the store there, and a plain SREM took the store out again, so the daily job
 * never read that batch. KEYS[1] the open batches, KEYS[2] the set; ARGV[1] the store's id. Answers SREM's, or 0 with
 * the store left there. Billed 1 + 2, two more than the SREM it replaces. lib/redis-memory.ts runs it the same way.
 */
export const UNWATCH_IF_NONE_OPEN = `-- marktmorgen:paypal-unwatch-if-none:v1
if redis.call("HLEN", KEYS[1]) > 0 then return 0 end
return redis.call("SREM", KEYS[2], ARGV[1])`;

/**
 * A batch whose answer was not known marked for the creator's own check and counted for the owner's monthly report, in
 * one step (Claude 5 idCF's MEDIUM on #5074): the same live checks as KEEP_OPEN_IF_LIVE (-1, nothing written, when the
 * store is gone, being erased or no longer its owner's); then, when the entry already carries the mark (a mark whose
 * answer was lost, or another run's), or is there no more (another run learned what PayPal calls the batch, or settled
 * it, while this one asked), nothing is written or counted ({0, 0}); otherwise the marked entry is written
 * and the month's "manual" count goes up with it ({HSET's answer, 1}). So a batch is counted once whether or not the
 * answer comes back: a lost answer to a mark that ran leaves it marked and counted, one that did not run is tried again.
 * Billed 1 + HGET + GET + HGET + HSET + HINCRBY + EXPIRE. lib/redis-memory.ts runs it the same way.
 */
export const MARK_MANUAL_IF_LIVE = `-- marktmorgen:paypal-manual-mark:v1
if redis.call("HGET", KEYS[2], ARGV[1]) then return -1 end
if ARGV[4] == "" then
  if redis.call("GET", KEYS[1]) ~= ARGV[5] then return -1 end
else
  local raw = redis.call("GET", KEYS[1])
  if not raw then return -1 end
  local ok, record = pcall(cjson.decode, raw)
  if not ok or type(record) ~= "table" or record["statsId"] ~= ARGV[4] then return -1 end
end
local kept = redis.call("HGET", KEYS[3], ARGV[2])
if not kept then return {0, 0} end
local ok, batch = pcall(cjson.decode, kept)
if ok and type(batch) == "table" and batch["m"] == 1 then return {0, 0} end
local held = redis.call("HSET", KEYS[3], ARGV[2], ARGV[3])
redis.call("HINCRBY", KEYS[4], "manual", 1)
redis.call("EXPIRE", KEYS[4], ARGV[6])
return {held, 1}`;

type Link = { client: string; secret: string; at: number; auto: boolean };
export type PayPalView = { client: string; at: number; auto: boolean; broken: boolean };
type OpenBatch = PendingPayoutBatch;
type Sent = OpenBatch["lines"][number];

/** The creator's link: null only when Redis confirms there is none; an answer in any other shape throws (rule 24). */
async function readLink(store: Store): Promise<Link | null> {
  return (await readLinkAsKept(store))?.link ?? null;
}

/**
 * The app's record and its exact text as kept, so a write can go only onto that same record (AUTOPAY_IF). Null only
 * when Redis confirms there is none; a reply or a record in any other shape throws (rule 24), never "not connected".
 */
async function readLinkAsKept(store: Store): Promise<{ link: Link; raw: string } | null> {
  if (!store.statsId || !isRedisConfigured()) return null;
  const reply = repliesFor(await redisPipeline([["GET", linkKey(store.statsId)]]), 1);
  if (!reply) throw new UnknownReplyError("the PayPal link");
  const [raw] = reply;
  if (raw === null) return null;
  let v: unknown;
  try {
    v = typeof raw === "string" ? JSON.parse(raw) : undefined;
  } catch {
    v = undefined;
  }
  // The auto-pay switch is true or false, written so since the link existed: "false", 1, null or a missing switch is a
  // record in an unknown shape, neither permission to pay nor "off" (Codex J's MEDIUM on 7b1baef6). So is a link whose
  // time is not a positive whole number of milliseconds (Codex g's MEDIUM, 6896518230).
  if (
    typeof raw !== "string" || !record(v) || typeof v.client !== "string" || typeof v.secret !== "string" ||
    !Number.isSafeInteger(v.at) || Number(v.at) <= 0 || typeof v.auto !== "boolean"
  ) {
    throw new UnknownReplyError("the PayPal link");
  }
  return { link: v as Link, raw };
}

/** What the studio shows: never the Secret. */
export async function readPayPal(store: Store): Promise<PayPalView | null> {
  const link = await readLink(store);
  if (!link || !store.statsId) return null;
  const opened = unseal(link.secret, context(store.statsId));
  return { client: `${link.client.slice(0, 6)}…${link.client.slice(-4)}`, at: link.at, auto: link.auto, broken: !opened.ok };
}

class PayPalError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    /** PayPal refused a sender_batch_id it already has (400, the batch exists). */
    readonly duplicate = false,
    /** The id of the batch PayPal's refusal links to, when it gives one and only one. */
    readonly original = "",
  ) {
    super(`PayPal ${status} ${code}`);
  }
}

const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * PayPal's refusal of a sender_batch_id used in the last 30 days: a 400
 * whose details name the sender_batch_id as already there (PayPal's pages,
 * read through search on 05/11/2026; the developer pages themselves were not
 * reachable from this session).
 */
function duplicateOf(status: number, data: Record<string, unknown>): boolean {
  if (status !== 400 || !Array.isArray(data.details)) return false;
  return data.details.some((d) => record(d) &&
    (d.field === "sender_batch_id" || /sender_batch_id/i.test(String(d.issue ?? ""))) &&
    /already|duplicate/i.test(`${String(d.issue ?? "")} ${String(d.description ?? "")}`));
}

/** The one payout batch an answer links to (its links, or each detail's link), or "" when none or more than one. */
function linkedBatch(data: Record<string, unknown>): string {
  const hrefs: unknown[] = [];
  const take = (v: unknown) => {
    if (typeof v === "string") hrefs.push(v);
    else if (record(v)) hrefs.push(v.href);
    else if (Array.isArray(v)) v.forEach(take);
  };
  take(data.links);
  if (Array.isArray(data.details)) for (const d of data.details) if (record(d)) { take(d.link); take(d.links); }
  const ids = new Set<string>();
  for (const href of hrefs) {
    if (typeof href !== "string") continue;
    try {
      const id = /^\/v1\/payments\/payouts\/([A-Z0-9]{6,30})$/.exec(new URL(href).pathname)?.[1];
      if (id) ids.add(id);
    } catch {
      // Not a link: left out.
    }
  }
  return ids.size === 1 ? [...ids][0] : "";
}

async function call(method: "GET" | "POST", path: string, auth: string, body?: string | URLSearchParams, requestId?: string): Promise<Record<string, unknown>> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetch(`${PAYPAL_API}${path}`, {
      method,
      headers: {
        Authorization: auth,
        Accept: "application/json",
        ...(typeof body === "string" ? { "Content-Type": "application/json" } : body ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
        ...(requestId ? { "PayPal-Request-Id": requestId } : {}),
      },
      body,
      cache: "no-store",
      signal: controller.signal,
    });
    const parsed: unknown = await response.json().catch(() => undefined);
    const object = parsed !== null && typeof parsed === "object" && !Array.isArray(parsed);
    const data = (object ? parsed : {}) as Record<string, unknown>;
    // A success whose answer is not a JSON object is not known (CX-123 rule 24): never read as an empty answer.
    if (response.ok && !object) throw new PayPalError(response.status, "UNREADABLE");
    if (!response.ok) {
      // PayPal's own error name, trimmed; an empty or blank one is no name (review of Codex G on #2681).
      const named = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : "");
      const name = named(data.name) || named(data.error) || "UNKNOWN";
      throw new PayPalError(response.status, name, duplicateOf(response.status, data), linkedBatch(data));
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

async function tokenFor(client: string, secret: string): Promise<{ token: string; scope: string }> {
  const basic = `Basic ${Buffer.from(`${client}:${secret}`).toString("base64")}`;
  const data = await call("POST", "/v1/oauth2/token", basic, new URLSearchParams({ grant_type: "client_credentials" }));
  return { token: typeof data.access_token === "string" ? data.access_token : "", scope: typeof data.scope === "string" ? data.scope : "" };
}

/**
 * A token for the store's PayPal app, with the fingerprint of the app it is for (senderPrint), read from the same
 * link, so a batch can be tied to the account that sent it (issue #4448).
 */
async function bearer(store: Store): Promise<{ auth: string; sender: string } | null> {
  const link = await readLink(store);
  if (!link || !store.statsId) return null;
  const opened = unseal(link.secret, context(store.statsId));
  if (!opened.ok) return null;
  const { token } = await tokenFor(link.client, opened.value);
  return token ? { auth: `Bearer ${token}`, sender: senderPrint(link.client) } : null;
}

/**
 * The fingerprint of the PayPal app (its Client ID) a batch is sent from, kept with a batch on its way, so a batch
 * whose answer is not known is only ever sent again from the same app (issue #4448): PayPal's own idempotency (the
 * same sender_batch_id and PayPal-Request-Id) holds within one merchant, and nothing says it holds across two. Empty
 * when there is no server secret: then the batch keeps none, and a retry is left for the creator's own check.
 */
const SENDER_PRINT_LABEL = "paypal-payout-sender/v1";
function senderPrint(client: string): string {
  const key = deriveKey(SENDER_PRINT_LABEL);
  return key ? createHmac("sha256", key).update(client).digest("hex") : "";
}

export type ConnectResult = { ok: true } | { ok: false; reason: "format" | "refused" | "no-payouts" | "seal" | "error" };

/** Checks the app with PayPal — a live app, with Payouts on — and keeps it, the Secret sealed. */
export async function connectPayPal(store: Store, client: string, secret: string): Promise<ConnectResult> {
  if (!store.statsId || !isRedisConfigured()) return { ok: false, reason: "error" };
  if (!CLIENT_ID.test(client) || !SECRET.test(secret)) return { ok: false, reason: "format" };
  if (!canSeal()) return { ok: false, reason: "seal" };
  try {
    const { token, scope } = await tokenFor(client, secret);
    if (!token) return { ok: false, reason: "refused" };
    if (!scope.split(/\s+/).includes(PAYOUTS_SCOPE)) return { ok: false, reason: "no-payouts" };
  } catch (error) {
    if (error instanceof PayPalError && (error.status === 401 || error.status === 400)) return { ok: false, reason: "refused" };
    console.error("checking a PayPal app failed", error);
    return { ok: false, reason: "error" };
  }
  // A previous link that cannot be read is replaced, with paying by itself off: connecting again is the creator's way
  // out of a link in an unknown shape, and an unknown switch is never carried over as "on" (rule 24).
  const before = await readLink(store).catch((error) => {
    console.error("the previous PayPal link could not be read; it is replaced with auto-pay off", error);
    return null;
  });
  const link: Link = { client, secret: seal(secret, context(store.statsId)), at: Date.now(), auto: before?.auto === true };
  // The store's id key; for a store from before ids (sid ""), its record under its owner. A sid of any other shape
  // has no id key to find, so it reads as gone and nothing is kept (fail closed).
  const ref = storeRef(store);
  const live = store.sid ? storeIdCommand(store.sid)[1] : await ownerKey(ref);
  const written = repliesFor(await redisPipeline([
    ["EVAL", KEEP_LINK_IF_LIVE, 3, live, ERASING_KEY, linkKey(store.statsId), await erasingField(ref), JSON.stringify(link), store.sid ? "" : store.statsId, ref, MAX_STORE_BYTES],
  ]), 1);
  // Kept only on its exact 1: 0 is a store gone or being erased, and any other answer is not known to be kept.
  if (written?.[0] !== 1) {
    console.error(written?.[0] === 0 ? "the PayPal link was not kept: the store is gone or being erased" : "the PayPal link's write got no exact answer");
    return { ok: false, reason: "error" };
  }
  return { ok: true };
}

export async function disconnectPayPal(store: Store): Promise<void> {
  if (!store.statsId) return;
  await redisPipeline([["DEL", linkKey(store.statsId)]]);
}

/**
 * The switch written only onto the exact record read, in one step: KEYS[1] the app's record, ARGV[1] its text as read,
 * ARGV[2] the text to write. Answers 1 (written) or 0 (gone or replaced meanwhile, nothing written).
 */
export const AUTOPAY_IF = `-- marktmorgen:paypal-autopay-if:v1
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2])
return 1`;

/**
 * Turns automatic payouts on or off on the app's record. Written only onto the exact record read (AUTOPAY_IF), its
 * reply read exactly, 0 or 1: a disconnect between the read and the write is never undone (the app, with its sealed
 * secret, is not written back), and an app replaced meanwhile is never overwritten by the old one's record (Codex X8
 * on #4345, ALTO: SET XX proved only that some record was there). Either way the switch answers false: not
 * connected, or changed meanwhile, to be tried again. Anything else is unknown and throws.
 */
export async function setAutoPay(store: Store, on: boolean): Promise<boolean> {
  const kept = await readLinkAsKept(store);
  if (!kept || !store.statsId) return false;
  const set = repliesFor(await redisPipeline([["EVAL", AUTOPAY_IF, 1, linkKey(store.statsId), kept.raw, JSON.stringify({ ...kept.link, auto: on })]]), 1);
  if (!set || (set[0] !== 1 && set[0] !== 0)) throw new UnknownReplyError("turning PayPal automatic payouts on or off");
  return set[0] === 1;
}

async function readOpen(statsId: string): Promise<Map<string, OpenBatch>> {
  return readPendingPayoutBatches(await redisPipeline([["HGETALL", openKey(statsId)]]));
}

/** The affiliates with a PayPal payment on its way, left out of every new batch and file. */
export async function onTheirWay(store: Store): Promise<Set<string>> {
  if (!store.statsId || !isRedisConfigured()) throw new Error("Pending payout records are unavailable");
  const open = await readOpen(store.statsId);
  return new Set([...open.values()].flatMap((b) => b.lines.map((l) => l.a)));
}

/**
 * Why what the book says is owed cannot be paid from it, or null when it can: "refunds" while refunds and disputes
 * were not all read from Stripe, "invoices" while the membership and plan payments were not, and "invoices_ceiling"
 * while those are past what the book can keep between readings (Book.invoicesPastCeiling), which reloading does not
 * change. The one test every way of paying a batch makes first: the file (GET payout-batch), the PayPal press and payday.
 */
export function unsettledBook(book: Pick<Book, "refundsChecked" | "invoicesChecked" | "invoicesPastCeiling" | "unlinkedInvoices">): "refunds" | "invoices" | "invoices_ceiling" | "invoices_unlinked" | null {
  if (!book.refundsChecked) return "refunds";
  if (!book.invoicesChecked) return book.invoicesPastCeiling ? "invoices_ceiling" : "invoices";
  // A paid invoice left out with no one payment to link it to (Book.unlinkedInvoices): its commission is not known,
  // so no payout is made from a book that leaves it out (Codex X5's and Claude 1 cloud's MEDIUM on #3378). Reloading
  // gives the same: the creator pays by hand, as past the ceiling.
  if ((book.unlinkedInvoices ?? 0) > 0) return "invoices_unlinked";
  return null;
}

/** Who can be paid now: owed, cleared, and not already on their way through PayPal. */
export function payableLines(book: Book, away: Set<string>): BatchLine[] {
  return owedLinesWhere(book, (affiliate) => !away.has(affiliate.id));
}

/**
 * Of those, who a PayPal batch can pay: an affiliate whose PayPal address is longer than PayPal's receiver field
 * holds (PAYPAL_RECEIVER_MAX) is left out of every batch, never sent under a cut address. They stay owed, never on
 * their way, and the payout file (lib/affiliate-payouts.ts), which carries the address whole, can pay them.
 */
export function paypalPayableLines(book: Book, away: Set<string>): BatchLine[] {
  return owedLinesWhere(book, (affiliate) => !away.has(affiliate.id) && paypalCanReceive(affiliate));
}

/**
 * How many affiliates are owed something cleared, not on their way, and left out of every PayPal batch because PayPal
 * cannot take their address (Claude 7 on #4318). Counted over the whole book, not cut at the batch ceiling, so the
 * creator is never told that nobody is owed while someone is.
 */
export function paypalLeftOut(book: Book, away: Set<string>): number {
  return book.rows.filter((row) => row.payable > 0 && row.affiliate.status === "approved" && !away.has(row.affiliate.id) && !paypalCanReceive(row.affiliate)).length;
}

/** What the creator is told about them, in the studio's PayPal panel and in the payday email. */
export function paypalLeftOutText(count: number): string {
  const who = count === 1 ? "1 affiliate is" : `${count} affiliates are`;
  const their = count === 1 ? "their PayPal address is" : "their PayPal addresses are";
  return `${who} owed money PayPal cannot send: ${their} longer than PayPal takes (${PAYPAL_RECEIVER_MAX} characters). Pay them another way, such as Wise, with the batch download on your affiliate page.`;
}

/** The most characters PayPal's receiver field holds (payments_payouts_batch_v1, payout_item receiver: maxLength 127). */
export const PAYPAL_RECEIVER_MAX = 127;
/**
 * The address a line is paid to, as the body sends it: whole, never cut. An address cut to PayPal's length is
 * another inbox (".store.com.br" cut to ".store.com" is another domain's), so the money would go to somebody else
 * and the book would say "paid" once PayPal reported it.
 */
const receiverOf = (line: BatchLine) => payAddress(line.affiliate);
/** Whether PayPal can take this affiliate's address as a receiver at all: one longer than it holds is never sent. */
const paypalCanReceive = (affiliate: Affiliate) => payAddress(affiliate).length <= PAYPAL_RECEIVER_MAX;
/**
 * Its fingerprint, kept with a batch on its way instead of the address (review of Codex H2 on #2681): an HMAC
 * under a key derived from the server's own secret, so it cannot be turned back by guessing addresses (Revisor 2's
 * privacy note). Empty when there is no secret: then the batch keeps none and a retry is left for a manual check.
 */
const RECEIVER_PRINT_LABEL = "paypal-payout-receiver/v1";
function receiverPrint(address: string): string {
  const key = deriveKey(RECEIVER_PRINT_LABEL);
  return key ? createHmac("sha256", key).update(address).digest("hex") : "";
}
/**
 * An address as compared (Claude 4's MÉDIO on #4682): trimmed and in lower case, as an email address is matched, so a
 * receiver PayPal gives back in another letter case is the same receiver. A batch is printed this way from now on.
 */
const receiverKey = (address: string) => address.trim().toLowerCase();
/**
 * Whether an address is the receiver a line kept the print of: printed as compared, or exactly as a batch sent before
 * this change printed it. Never true without a print or without a key to print with.
 */
function sameReceiver(address: string, print: string | undefined): boolean {
  if (!print) return false;
  const compared = receiverPrint(receiverKey(address));
  return Boolean(compared) && (compared === print || receiverPrint(address) === print);
}

/** The body PayPal is sent for one batch (payments_payouts_batch_v1, create_payout_request). */
export function batchBody(store: Store, lines: BatchLine[], senderBatchId: string): string {
  const note = payoutNote(store);
  return JSON.stringify({
    sender_batch_header: {
      sender_batch_id: senderBatchId,
      recipient_type: "EMAIL",
      email_subject: `You have a payment from ${store.name}`.slice(0, 255),
      email_message: note,
    },
    items: lines.map((line) => ({
      recipient_type: "EMAIL",
      amount: { currency: store.currency.toUpperCase(), value: plainAmount(line.cents, store.currency) },
      // The PayPal address the affiliate chose on their page, or the one they joined with.
      receiver: receiverOf(line),
      note,
      sender_item_id: line.affiliate.id.slice(0, 63),
    })),
  });
}

export type PayResult =
  | { ok: true; batch: string; people: number; cents: number }
  /**
   * "unknown": the batch was sent and PayPal's answer is not known, so it may have been paid; nobody in it is sent again.
   * "pending": nothing was paid now (not sent, or refused by PayPal), but the batch's "?" entry could not be confirmed
   * removed, so the settling may still send it (settleUnknown); its people stay on their way. "error" and PayPal's own
   * refusals ("funds", "refused") are said only once nothing will be sent.
   * "refunds": refunds and disputes not all read from Stripe; "invoices": the membership and plan payments not all
   * read (audit A1): either way what is owed is not known, so nothing is sent. "invoices_ceiling": those are past
   * what the book can keep (unsettledBook), which reloading does not change. "invoices_unlinked": a paid invoice is left
   * out with its commission not known (Book.unlinkedInvoices), which reloading does not change either.
   */
  | { ok: false; reason: "not-connected" | "reconnect" | "nothing" | "refunds" | "invoices" | "invoices_ceiling" | "invoices_unlinked" | "funds" | "refused" | "busy" | "error" | "unknown" | "pending" };

/**
 * Whether PayPal's answer to a batch says it was not made: a 4xx (other than
 * a timeout) is the request refused. Anything else (no answer, the line
 * dropped, the wait run out, a 5xx, a success that cannot be read or names
 * no batch) may have made it.
 */
function refusedBeforeMade(error: unknown): boolean {
  // Only PayPal's own refusal: a 4xx that names its error. One without a name (or unreadable) is not known.
  return error instanceof PayPalError && error.status >= 400 && error.status < 500 && error.status !== 408 && !error.duplicate &&
    error.code !== "UNKNOWN" && error.code !== "UNREADABLE";
}

/**
 * Writes a batch PayPal named under its id, then, only once Redis said it
 * holds it, takes the "?" field away (review of Codex G on #2681, GRAVE).
 * If the first write is not confirmed, the "?" field stays: its people stay
 * on their way, and the settling sends the same request again, which PayPal
 * answers with this same batch. If only the second fails, both stay; the
 * settling then finds the "?" one, gets the same batch back and writes it
 * again, and an item already written into the book is never written twice
 * (nl:pp:item). True when the batch is held under its id.
 *
 * The batch is held with the sender_batch_id it was sent under (`s`), and the
 * "?" entry is taken away only on Redis's exact word (CX-123 rule 24, Claude 5
 * on 09/11/2026). A removal that fails or answers in another shape is logged
 * and leaves the "?" entry beside the batch: the settling then knows it by `s`
 * and drops it without sending PayPal the money request again (heldUnknowns),
 * and nobody in it is counted twice meanwhile.
 */
async function promoteBatch(statsId: string, field: string, batch: string, entry: OpenBatch): Promise<boolean> {
  const sender = field.slice(UNKNOWN_BATCH_PREFIX.length);
  const held: unknown = await redisPipeline([["HSET", openKey(statsId), batch, JSON.stringify({ at: entry.at, currency: entry.currency, lines: entry.lines, s: sender })]]).catch(() => null);
  if (!Array.isArray(held) || held.length !== 1 || (held[0] !== 0 && held[0] !== 1)) return false;
  if (!(await removedExactly(statsId, field))) {
    console.error("a PayPal batch is held under its id, but its '?' entry could not be confirmed removed; the settling drops it", batch);
  }
  return true;
}

/** The command that takes a store settled now out of the daily job's set, only while it holds no open batch (UNWATCH_IF_NONE_OPEN). A store that is gone leaves it in settleAllPayPal. */
const unwatchCommand = (store: Store): (string | number)[] => ["EVAL", UNWATCH_IF_NONE_OPEN, 2, openKey(store.statsId as string), STORES, store.sid];

/** The one command that writes an open batch only while its store is live (KEEP_OPEN_IF_LIVE); `watch` puts it in the settling's set too. */
async function keepOpenCommand(store: Store, field: string, value: string, watch: boolean): Promise<(string | number)[]> {
  // The store's id key; for a store from before ids (sid ""), its record under its owner, as connectPayPal reads it.
  const ref = storeRef(store);
  const live = store.sid ? storeIdCommand(store.sid)[1] : await ownerKey(ref);
  return ["EVAL", KEEP_OPEN_IF_LIVE, 4, live, ERASING_KEY, openKey(store.statsId as string), STORES, await erasingField(ref), field, value, watch ? store.sid : "", store.sid ? "" : (store.statsId as string), ref];
}

/** The one command that marks a batch for the creator's own check and counts it, once, only while its store is live (MARK_MANUAL_IF_LIVE). */
async function markManualCommand(store: Store, field: string, value: string, now = Date.now()): Promise<(string | number)[]> {
  const ref = storeRef(store);
  const live = store.sid ? storeIdCommand(store.sid)[1] : await ownerKey(ref);
  const month = unknownMonthKey(new Date(now).toISOString().slice(0, 7));
  return ["EVAL", MARK_MANUAL_IF_LIVE, 4, live, ERASING_KEY, openKey(store.statsId as string), month, await erasingField(ref), field, value, store.sid ? "" : (store.statsId as string), ref, MONTH_SECONDS];
}

/** Takes one open-batch entry away: true only when Redis answers the HDEL with exactly 0 or 1 (rule 24). */
async function removedExactly(statsId: string, field: string): Promise<boolean> {
  const gone = repliesFor(await redisPipeline([["HDEL", openKey(statsId), field]]).catch(() => null), 1);
  return gone !== null && (gone[0] === 0 || gone[0] === 1);
}

/**
 * The "?" entries whose own request PayPal named and which are held under that batch's id (`s`): left behind by a
 * removal that was not confirmed (promoteBatch). They are that batch, never another payment: never sent again, never
 * counted twice.
 */
function heldUnknowns(open: Map<string, OpenBatch>): Set<string> {
  const senders = new Set<string>();
  for (const [id, batch] of open) if (!id.startsWith(UNKNOWN_BATCH_PREFIX) && batch.s) senders.add(`${UNKNOWN_BATCH_PREFIX}${batch.s}`);
  return new Set([...open.keys()].filter((id) => senders.has(id)));
}

/** At most one try a day at a batch whose answer was not known. */
export const UNKNOWN_RETRY_EVERY_MS = 86_400_000;
/** After this long without PayPal's word, it needs the creator's own check and is not tried again. */
export const UNKNOWN_MANUAL_AFTER_MS = 7 * 86_400_000;
const unknownMonthKey = (month: string) => `nl:pp:unk:month:${month}`;
const MONTH_SECONDS = 400 * 86_400;
type UnknownCount = "unknown" | "settled" | "manual";

/** One of the month's counts for the owner's report: numbers only, no store, no person. Never throws. */
async function countUnknown(what: UnknownCount, now = Date.now()): Promise<void> {
  const key = unknownMonthKey(new Date(now).toISOString().slice(0, 7));
  await redisPipeline([["HINCRBY", key, what, 1], ["EXPIRE", key, MONTH_SECONDS]]).catch(() => undefined);
}

/**
 * The month's counts of PayPal payout batches whose answer was not known, for
 * the owner's monthly report (lib/company-margin-report.ts, 465 [MR2], wired
 * by its owner): sent with no known answer, settled by sending the same
 * request again, and left for the creator's own check. Null when not read.
 */
export async function payoutUnknownMonth(month: string): Promise<Record<UnknownCount, number> | null> {
  if (!/^\d{4}-\d{2}$/.test(month) || !isRedisConfigured()) return null;
  try {
    // One answer, to the one command sent, of exactly three counts (review of Codex G on #2681), each read only as
    // the reply's own data: an inherited slot or a getter is not known and is never run (Codex H2 on #2681).
    const own = (list: unknown, length: number): unknown[] | null => {
      // A Proxy is refused before anything is asked of it, so none of its traps runs (Codex G on #2681).
      if (types.isProxy(list) || !Array.isArray(list) || list.length !== length) return null;
      const out: unknown[] = [];
      for (let i = 0; i < length; i += 1) {
        const slot = Object.getOwnPropertyDescriptor(list, String(i));
        if (!slot || !Object.hasOwn(slot, "value")) return null;
        out.push(slot.value);
      }
      return out;
    };
    const reply = own(await redisPipeline([["HMGET", unknownMonthKey(month), "unknown", "settled", "manual"]]), 1);
    const raw = reply ? own(reply[0], 3) : null;
    if (!raw) return null;
    const [unknown, settled, manual] = raw.map((v) => (v === null ? 0 : typeof v === "string" && /^\d{1,15}$/.test(v) ? Number(v) : NaN));
    return [unknown, settled, manual].every(Number.isSafeInteger) ? { unknown, settled, manual } : null;
  } catch {
    return null;
  }
}

/** People in batches whose answer is not known: being asked again, or left for the creator's own check. */
export async function paypalChecks(store: Store): Promise<{ checking: number; manual: number }> {
  if (!store.statsId || !isRedisConfigured()) throw new Error("Pending payout records are unavailable");
  const out = { checking: 0, manual: 0 };
  const open = await readOpen(store.statsId);
  // A "?" entry left beside the batch PayPal named for it is that known batch, not one being checked.
  const known = heldUnknowns(open);
  for (const [id, batch] of open) {
    if (!id.startsWith(UNKNOWN_BATCH_PREFIX) || known.has(id)) continue;
    if (batch.m === 1) out.manual += batch.lines.length;
    else out.checking += batch.lines.length;
  }
  return out;
}

/**
 * Integration units one press of "Pay with PayPal" takes before it reads anything (app/api/store/affiliates/paypal,
 * withinServiceWhy; Claude 7 on #4488): a press is one call held for up to its route's 60 s, its own commands (the
 * lock's tries, who is on their way twice, the lock held again and let go by EVAL, the batch written and settled) and
 * the whole book read with no titles, whose commands grow with the program's PayPal refunds and moves. So it takes
 * PAYPAL_PRESS_BASE_UNITS, and one more for each PAYPAL_PRESS_UNIT_COMMANDS of the book read at its size, counted
 * first (lib/affiliates.ts, bookSizes) as bookWork counts it. tests/paypal-press-cost.test.ts holds the units above
 * the press's cost at every size (tests/plan-cost-registry.ts, paypalPressCost) and its commands under the count.
 */
export const PAYPAL_PRESS_BASE_UNITS = 5;
export const PAYPAL_PRESS_UNIT_COMMANDS = 40;
export function paypalPressUnits(sizes: BookSizes): number {
  const book = bookWork({ ...sizes, products: 0 }, BOOK_STRIPE_PAGES).commands;
  return PAYPAL_PRESS_BASE_UNITS + Math.ceil(book / PAYPAL_PRESS_UNIT_COMMANDS);
}

/** The open batch's field for a batch sent whose answer is not known yet: "?" and our own sender_batch_id. */
export const UNKNOWN_BATCH_PREFIX = "?";

/**
 * Sends everyone owed and cleared, from the creator's PayPal, as one batch.
 * The book is read again here, so a refund made a moment ago is counted.
 */
export async function payWithPayPal(store: Store): Promise<PayResult> {
  if (!store.statsId || !isRedisConfigured()) return { ok: false, reason: "error" };
  const statsId = store.statsId;
  // A link that cannot be read pays nothing and says so as an error, never thrown past this function (payday and the
  // route both get an answer); bearer() reads it again inside the lock, under the same catch.
  let link: Link | null;
  try {
    link = await readLink(store);
  } catch (error) {
    console.error("reading the PayPal link before paying failed; nothing was sent", error);
    return { ok: false, reason: "error" };
  }
  if (!link) return { ok: false, reason: "not-connected" };
  try {
    return await withLock(`nl:pp:${statsId}:lock`, 120, 5_000, async (lock): Promise<PayResult> => {
      // A batch names no product (batchBody, payoutNote), so nothing is read for the names, as the payout file does: up
      // to BOOK_INVOICES listings fewer read on every press (PAYPAL_PRESS_BOOK_COMMANDS, Claude 7 on #4488).
      const book = await readBook(store, undefined, { titles: false });
      // What is owed is not known while refunds could not be read from Stripe, nor while the membership and plan
      // payments could not all be read (audit A1): one left out is a commission the affiliate earned and is not paid.
      const unsettled = unsettledBook(book);
      if (unsettled) return { ok: false, reason: unsettled };
      // Only the lines a PayPal batch can pay (main, #4318): an address PayPal cannot take is left to the payout file.
      if (!paypalPayableLines(book, await onTheirWay(store)).length) return { ok: false, reason: "nothing" };
      const token = await bearer(store);
      if (!token) return { ok: false, reason: "reconnect" };
      const { auth, sender } = token;
      // The lock may have run out while the book or PayPal's token took their time (#4618): another press or the
      // payday may have taken it since and sent these people. So who is on their way is read again now, after the
      // slow calls, and the lock must still be ours right before the batch is written down; otherwise nothing is sent.
      const lines = paypalPayableLines(book, await onTheirWay(store));
      if (!lines.length) return { ok: false, reason: "nothing" };
      if (!(await holdLock(lock))) return { ok: false, reason: "busy" };
      const senderBatchId = `nl-${statsId.slice(0, 12)}-${Date.now().toString(36)}`;
      // `p`: the app the money is asked from, so a retry of an unknown answer never comes from another account (#4448).
      const open: OpenBatch = { at: Date.now(), currency: store.currency, lines: lines.map((l) => {
        const r = receiverPrint(receiverKey(receiverOf(l)));
        return { a: l.affiliate.id, c: l.cents, ...(r ? { r } : {}) };
      }), ...(sender ? { p: sender } : {}) };
      // Written down as on its way BEFORE the creator's money is asked for (CX-123 rule 24): whatever PayPal answers,
      // or if it never answers, nobody in it can be put in another batch or payout file. Redis must say it holds it.
      const unknownField = `${UNKNOWN_BATCH_PREFIX}${senderBatchId}`;
      // The lock was held again a full term just above (#4618), with nothing awaited since: it is still this press's
      // own, so it is not held a second time (one EVAL more that buys nothing; Claude 7 on #4488).
      // Written only while the store is live (KEEP_OPEN_IF_LIVE, Codex L-20261120-0448): a store whose erasure began is
      // asked for no money and gets nothing written back. The erasure writes its mark under this same lock
      // (lib/closed-store-data.ts), so a press that holds it finishes first, and one that comes after is refused here.
      let held: unknown = null;
      try {
        held = (await redisPipeline([await keepOpenCommand(store, unknownField, JSON.stringify(open), true)]))?.[0];
      } catch (error) {
        // No answer is not "not written": Redis may have applied it before the answer was lost.
        console.error("writing a PayPal batch down before sending it got no answer", error);
      }
      if (held === -1) {
        console.error("a PayPal batch was not sent: its store is gone or being erased");
        return { ok: false, reason: "error" };
      }
      if (!Array.isArray(held) || held.length !== 2 || held[0] !== 1 || (held[1] !== 0 && held[1] !== 1)) {
        // Not known to be held: nothing is sent now. The field is taken out again if it was written, and "nothing was
        // sent" is said only once Redis confirms that (rule 24): a "?" entry still there would be sent by the settling
        // (settleUnknown), so the creator is told the batch may still go and not to pay its people another way.
        if (await removedExactly(statsId, unknownField)) return { ok: false, reason: "error" };
        console.error("a PayPal batch's '?' entry could be confirmed neither written nor removed; the settling may still send it");
        return { ok: false, reason: "pending" };
      }
      let made: Record<string, unknown>;
      try {
        made = await call("POST", "/v1/payments/payouts", auth, batchBody(store, lines, senderBatchId), senderBatchId);
      } catch (error) {
        if (!refusedBeforeMade(error)) {
          console.error("a PayPal batch was sent and its answer is not known; kept on its way", error);
          await countUnknown("unknown");
          return { ok: false, reason: "unknown" };
        }
        // PayPal refused it: nothing was made, so its people are owed again, but only once Redis confirms the "?" entry
        // gone (rule 24). While it may still be there, the settling sends the same request again (settleUnknown), which
        // PayPal may pay, so the creator is never told nothing will go (pre-review of 09/11/2026).
        if (!(await removedExactly(statsId, unknownField))) {
          console.error("PayPal refused a batch, but its '?' entry could not be confirmed removed; the settling may still send it");
          return { ok: false, reason: "pending" };
        }
        if (error instanceof PayPalError && error.code === "INSUFFICIENT_FUNDS") return { ok: false, reason: "funds" };
        if (error instanceof PayPalError && (error.status === 401 || error.status === 403)) return { ok: false, reason: "refused" };
        throw error;
      }
      const header = (made.batch_header ?? {}) as { payout_batch_id?: unknown };
      const batch = typeof header.payout_batch_id === "string" ? header.payout_batch_id : "";
      // Made, but which batch is not said: kept on its way under our own id, never sent again.
      if (!BATCH_ID.test(batch)) {
        await countUnknown("unknown");
        return { ok: false, reason: "unknown" };
      }
      // PayPal named the batch: it is made. Held under its id, or, if Redis did not confirm that, still under "?",
      // which the settling sends again with the same key (PayPal gives this batch back).
      await promoteBatch(statsId, unknownField, batch, open);
      return { ok: true, batch, people: lines.length, cents: batchTotal(lines) };
    });
  } catch (error) {
    if (error instanceof LockBusyError) return { ok: false, reason: "busy" };
    console.error("paying affiliates with PayPal failed", error);
    return { ok: false, reason: "error" };
  }
}

export type FileConfirmed =
  | { ok: true; written: number; others: number }
  /** others: the files let go with it. Nothing written: "file": none kept under that id; "stale": somebody in it was paid since its book was read; "newer": a file that pays some of them was downloaded after the creator's list was made; "busy": the payouts are being written by another request. */
  | { ok: false; reason: "file" | "stale" | "newer" | "busy" };

/**
 * Whether an affiliate of `ids` was paid, or is being paid through PayPal, since the book read at `readAt` (the same
 * millisecond included), and how many payouts there are. One by hand is dated before it is written, so theirs are also
 * counted against the `known` that the book had. Asked under the payout lock.
 */
async function paidSince(store: Store, ids: Set<string>, readAt: number, known: number): Promise<{ paid: boolean; payouts: number }> {
  const [away, payouts] = await Promise.all([onTheirWay(store), readPayoutsExact(store.statsId as string)]);
  const theirs = payouts.filter((payout) => ids.has(payout.aff));
  return { paid: [...ids].some((id) => away.has(id)) || theirs.length > known || theirs.some((payout) => payout.at >= readAt), payouts: payouts.length };
}

/**
 * keepPayFile under the store's payout lock, for a file made from the book read at `readAt`, with its `payouts`. LockBusyError
 * when the lock stays taken or is lost, and when somebody in the file was paid since: it would pay them again.
 */
export async function keepPayFileLocked(store: Store, lines: BatchLine[], readAt: number, payouts: { aff: string }[]): Promise<{ id: string; at: number }> {
  if (!store.statsId || !isRedisConfigured()) throw new Error("Payout records are unavailable");
  return withLock(`nl:pp:${store.statsId}:lock`, 120, 5_000, async (held) => {
    const ids = new Set(lines.map((line) => line.affiliate.id));
    const known = payouts.filter((payout) => ids.has(payout.aff)).length;
    if ((await paidSince(store, ids, readAt, known)).paid) throw new LockBusyError("paid since the book was read");
    const kept = await keepPayFile(store, held, lines, readAt, known);
    if (kept === null) throw new LockBusyError("the payout lock was lost before the file was kept");
    return kept;
  });
}

/**
 * Writes down a payout file the creator says they paid: exactly the lines it was handed out with, never what is owed now.
 *
 * All in one step, or nothing: while the payout lock is still this request's, the file still kept, and the book has as
 * many payouts as were just checked, so one written by hand meanwhile (which takes no lock) stops it. The file goes in
 * the same step, and with it the others that pay any of the same people: each holds their whole balance, to pay again.
 */
export async function confirmPayFile(store: Store, id: string, { shown, ...input }: { date: string; reference: string; shown?: string[] }): Promise<FileConfirmed> {
  if (!store.statsId || !isRedisConfigured()) throw new Error("Payout records are unavailable");
  const statsId = store.statsId;
  return withLock(`nl:pp:${statsId}:lock`, 120, 5_000, async (held): Promise<FileConfirmed> => {
    const files = await readPayFiles(statsId);
    const asked = files.find((one) => one.id === id);
    if (!asked?.file) return { ok: false, reason: "file" };
    const { currency, lines, readAt, paid, at } = asked.file;
    const inFile = new Set(lines.map((line) => line.a));
    const since = await paidSince(store, inFile, readAt, paid);
    if (since.paid) return { ok: false, reason: "stale" };
    const same = files.filter((one) => one !== asked && one.file?.lines.some((line) => inFile.has(line.a)));
    // Paid from a file that the list they picked from did not have yet: they are asked again, with it.
    if (shown && same.some((one) => one.file!.at >= at && !shown.includes(one.id))) return { ok: false, reason: "newer" };
    const others = same.map((one) => one.id);
    const { keys, args } = await payFileGuard(store, held);
    const book = filePayouts(store, lines.map((line) => ({ aff: line.a, cents: line.c, currency, ...input })));
    const command = ["EVAL", WRITE_PAY_FILE, 6, ...keys, ...book.keys, ...args, id, asked.raw, since.payouts, ...book.room, 1 + others.length, id, ...others, ...book.lines];
    const answer = repliesFor(await redisPipeline([command]), 1)?.[0];
    if (answer === 2 || answer === 3) return { ok: false, reason: "busy" };
    // Anything else that is not the room's own answer may have written it or not: a retry is told which.
    const taken = dataTakenOf(store, answer);
    if (!taken.ok) throw taken.reason === "full" ? new DataRoomError(taken) : new UnknownReplyError("a payout file written down");
    return { ok: true, written: lines.length, others: others.length };
  }).catch((error): FileConfirmed => {
    if (error instanceof LockBusyError) return { ok: false, reason: "busy" };
    throw error;
  });
}

/**
 * `asked`: false, and only then present, when PayPal was not asked this time (a paced view or a press within
 * PRESS_PACE_SECONDS, an unknown mark, or no token). `unavailable`: true, and only then present, when it was not asked
 * because nothing could be checked (no token, or a pace mark that could not be confirmed), not because it was asked
 * moments ago, so the creator is never told PayPal was just asked (Codex X4 on #4212). `retryNow`: with `unavailable`,
 * true only when no mark of this reading is left (none was taken, or its release was confirmed), so a new try asks at
 * once; false when the mark could not be confirmed taken or let go, so the next try may find it until it runs out
 * (Codex L on #4212). `limit`: true, and only then present, when the reading was not made because the store's studio
 * requests left this month cannot pay for it (paypalReadingUnits): trying again does not help (`retryNow` false), and
 * the daily job still reads PayPal on its own.
 */
export type Settled = { paid: number; released: number; waiting: number; asked?: boolean; unavailable?: boolean; retryNow?: boolean; limit?: boolean };

/**
 * Whether a run before the book write became the once-only record (Claude 2 on #3272) left its mark on a payout
 * item (SET NX, its batch id as the value, kept 400 days): nil is none, text is one; anything else throws, so the line
 * stays on its way. No mark is written any more; the book's own HSETNX is the record (addPayoutOnce).
 */
async function earlierItemMark(item: string): Promise<boolean> {
  const reply = repliesFor(await redisPipeline([["GET", itemKey(item)]]), 1);
  if (reply && reply[0] === null) return false;
  if (reply && typeof reply[0] === "string" && reply[0] !== "") return true;
  throw new UnknownReplyError("a PayPal payout item's mark");
}

/**
 * Reads every open batch from PayPal and writes into the book what PayPal
 * says was paid — once per item, whoever asks first. Items PayPal could not
 * pay go back to owed; the rest stay on their way.
 *
 * `paced`: asked for by a view (the studio's affiliates page, the route's "settle"), not by the daily job. Each reading
 * is a new token from the creator's PayPal app and up to 10 pages of every open batch, so one reading is made per store
 * every SETTLE_PACE_SECONDS and the views between them ask PayPal nothing: everyone is still on their way, as they were,
 * until the next reading or the daily job (which is never paced). A pace mark that cannot be confirmed asks nothing.
 */
export async function settlePayPal(store: Store, options: { paced?: boolean; press?: boolean } = {}): Promise<Settled> {
  const out: Settled = { paid: 0, released: 0, waiting: 0 };
  if (!store.statsId || !isRedisConfigured()) return out;
  const statsId = store.statsId;
  const open = await readOpen(statsId);
  if (!open.size) {
    await redisPipeline([unwatchCommand(store)]);
    return out;
  }
  // A "?" entry left beside the batch PayPal named for it (promoteBatch's removal not confirmed) is dropped here, with
  // nothing asked of PayPal: the batch itself is read below. Until Redis confirms the removal, its people stay on their
  // way, the store stays in the daily job, and the batch is not settled either, so its id (`s`) still names the entry
  // on the next run and it is never taken for a batch whose answer is not known. Its people are the batch's own, which
  // stays in `open` and is counted waiting below (or in the no-token sum), so they are not counted here as well.
  const undropped = new Set<string>();
  for (const field of heldUnknowns(open)) {
    open.delete(field);
    if (!(await removedExactly(statsId, field))) {
      console.error("a PayPal '?' entry already held under its batch id could not be confirmed removed; tried again next run", field);
      undropped.add(field);
    }
  }
  const onTheirWayNow = () => ({ ...out, waiting: out.waiting + [...open.values()].reduce((n, b) => n + b.lines.length, 0), asked: false });
  // A press is held back only by its own mark; a view by the view's. An unknown mark asks nothing.
  const pace = options.press ? { key: pressKey(statsId), seconds: PRESS_PACE_SECONDS } : options.paced ? { key: paceKey(statsId), seconds: SETTLE_PACE_SECONDS } : null;
  const mark = pace ? claimValue() : "";
  const claimed = pace ? await claimMark(pace.key, pace.seconds, mark) : "ours";
  if (claimed === "taken") return onTheirWayNow();
  if (claimed !== "ours") return { ...onTheirWayNow(), unavailable: true, retryNow: false };
  // A view's or a press's reading is counted first, at its worst (PAYPAL_READING_BASE_UNITS): refused or not known,
  // nothing is asked of PayPal and the mark is let go, as with no token below.
  if (pace) {
    const lines = [...open.values()].reduce((n, b) => n + b.lines.length, 0);
    const taken = await takeAllowance(store, "studio", paypalReadingUnits(open.size, lines)).catch(() => null);
    if (!taken?.ok) {
      const released = await releaseMark(pace.key, mark);
      // Only a count not known may go through at once; no room this month (or no place in the month's pool) does not.
      const limit = taken?.reason === "used";
      return { ...onTheirWayNow(), unavailable: true, retryNow: released && (taken === null || taken.reason === "unknown"), ...(limit ? { limit: true } : {}) };
    }
  }
  const deadline = pace ? Date.now() + PAYPAL_READING_MS : Number.POSITIVE_INFINITY;
  const inTime = () => Date.now() + TIMEOUT_MS <= deadline;
  const token = await bearer(store).catch(() => null);
  if (!token) {
    // No token (credentials just replaced, PayPal down): nothing was read, so the mark is let go and the next view or
    // press asks again (review of #4212, LEVE).
    const released = pace ? await releaseMark(pace.key, mark) : true;
    return { ...onTheirWayNow(), unavailable: true, retryNow: released };
  }
  const { auth, sender } = token;
  const day = new Date().toISOString().slice(0, 10);
  for (const [batch, sent] of open) {
    // A batch whose answer is not known has no PayPal id to read: the same request is sent again, at most once a
    // day, and its people stay on their way whatever comes back (decision C1-20261105-1830-C5-1, option A).
    // Only the daily job sends it again: a view or a press reads PayPal and nothing more, inside its own time and units.
    if (batch.startsWith(UNKNOWN_BATCH_PREFIX)) {
      if (!pace) await settleUnknown(store, batch, sent, auth, sender).catch((error) => console.error("sending an unknown PayPal batch again failed", error));
      out.waiting += sent.lines.length;
      continue;
    }
    if (sent.s && undropped.has(`${UNKNOWN_BATCH_PREFIX}${sent.s}`)) {
      out.waiting += sent.lines.length;
      continue;
    }
    const statusOf = new Map<string, { status: string; item: string; receiver: string }>();
    // Every item id and every sender item id once across all the pages read (#4656): a read that repeats either is
    // ambiguous evidence, so the whole batch stays on its way and is read again next time, never booked on it.
    const itemIds = new Set<string>();
    let batchStatus = "";
    try {
      for (let page = 1; page <= 10; page += 1) {
        // A page that could not end inside the reading's time is not asked: the batch is read again next time.
        if (!inTime()) throw new ReadingOutOfTime();
        const data = await call("GET", `/v1/payments/payouts/${encodeURIComponent(batch)}?page=${page}&page_size=1000&total_required=true`, auth);
        batchStatus = String((data.batch_header as { batch_status?: unknown } | undefined)?.batch_status ?? "");
        const items = Array.isArray(data.items) ? (data.items as Record<string, unknown>[]) : [];
        for (const item of items) {
          const detail = (item.payout_item ?? {}) as { sender_item_id?: unknown; receiver?: unknown };
          const aff = typeof detail.sender_item_id === "string" ? detail.sender_item_id : "";
          const itemId = String(item.payout_item_id ?? "");
          if (aff && statusOf.has(aff)) throw new Error("a PayPal batch read repeats a sender item id");
          if (itemId && itemIds.has(itemId)) throw new Error("a PayPal batch read repeats a payout item id");
          if (itemId) itemIds.add(itemId);
          if (aff) statusOf.set(aff, { status: String(item.transaction_status ?? ""), item: itemId, receiver: typeof detail.receiver === "string" ? detail.receiver : "" });
        }
        const pages = Number(data.total_pages) || 1;
        if (page >= pages) break;
      }
    } catch (error) {
      if (!(error instanceof ReadingOutOfTime)) console.error("reading a PayPal batch failed", error);
      out.waiting += sent.lines.length;
      continue;
    }
    const still: Sent[] = [];
    let references: Set<string> | undefined;
    for (const line of sent.lines) {
      const got = statusOf.get(line.a);
      const status = batchStatus === "DENIED" || batchStatus === "CANCELED" ? "FAILED" : got?.status ?? "PENDING";
      // Paid to the receiver it was sent to (#4657): a line that kept the receiver's print is booked only when the
      // receiver PayPal answers has that same print. Another receiver, none, or no key to print with keeps it on
      // its way. A line from before prints were kept is read as it always was.
      // The same for an item that did not pay (Claude 5 on #4682, MÉDIO): another receiver's item proves neither the
      // payment nor its failure, so it never releases the line to be owed and paid again. A batch PayPal DENIED or
      // CANCELED as a whole speaks for every line, whatever its items say, and still releases them.
      const itemLevel = batchStatus !== "DENIED" && batchStatus !== "CANCELED";
      if (itemLevel && got && line.r && ((status === PAID && got.item) || NOT_PAID.has(status)) && !sameReceiver(got.receiver, line.r)) {
        // Said where the operator reads it (Claude 5's LEVE): the line stays on its way, and the affiliate is left out
        // of the next payouts, until a read names the receiver it was sent to.
        console.error("a PayPal payout item names another receiver than the one its line was sent to; the line stays on its way", batch, line.a, status);
        still.push(line);
        continue;
      }
      if (status === PAID && got?.item) {
        // The line leaves the open batch only when the book is confirmed to hold its payout (Claude 2 on #3272,
        // finding 1): a line dropped with nothing in the book is owed again, and the next payday pays it twice.
        // Anything not known (a reply of another shape, an outage, a full data room) keeps it on its way: never sent
        // again, read again next time. Caught per line, so one line never stops the others (finding 2).
        try {
          const reference = `PayPal ${got.item}`;
          // A mark left by a run before this change: in the book under a random id when its write landed.
          if (await earlierItemMark(got.item)) {
            references ??= await payoutReferences(store);
            if (references.has(payoutReference(reference))) continue;
          }
          const wrote = await addPayoutOnce(store, { aff: line.a, cents: line.c, currency: sent.currency, date: day, reference, id: payoutIdForItem(got.item) });
          if (wrote !== "held") out.paid += 1;
        } catch (error) {
          console.error("writing a PayPal payout into the book failed; it stays on its way", error);
          still.push(line);
        }
      } else if (NOT_PAID.has(status)) {
        out.released += 1;
      } else {
        still.push(line);
      }
    }
    if (still.length) {
      // Written back only while the store is live (Codex L-20261120-0349): PayPal's answer can take seconds, and an
      // erasure begun meanwhile must not get the batch's affiliates and amounts back. Its people still count as waiting.
      // The store goes back into the daily job with it: another reading may have settled this very batch meanwhile, and
      // taken the store out with nothing open.
      await redisPipeline([await keepOpenCommand(store, batch, JSON.stringify({ ...sent, lines: still }), true)]);
      out.waiting += still.length;
    } else {
      await redisPipeline([["HDEL", openKey(statsId), batch]]);
    }
  }
  if (!out.waiting) await redisPipeline([unwatchCommand(store)]);
  return out;
}

/**
 * Marks a batch whose answer is not known for the creator's own check, once, and counts it. Written only while the
 * store is live (MARK_MANUAL_IF_LIVE; Claude 6 on #4963): it can run outside the press's lock, after the settling's slow
 * calls, and an erased store's batch is never written back nor counted.
 */
async function needsManualCheck(store: Store, field: string, sent: OpenBatch): Promise<"manual"> {
  if (sent.m === 1) return "manual";
  // The mark and the month's count in one step (MARK_MANUAL_IF_LIVE; Codex G-20261121-0346, Claude 5 idCF's MEDIUM on
  // #5074): a batch is counted once, whether the answer comes back or not. An answer in any other shape (rule 24) is
  // not known and throws: the mark either ran (marked and counted; the next run reads m and counts nothing more) or did
  // not (the next run marks and counts it). HSET answers 0 here, for the entry was there a call before in the same step.
  const reply = repliesFor(await redisPipeline([await markManualCommand(store, field, JSON.stringify({ ...sent, m: 1 }))]), 1);
  if (reply?.[0] === -1) return "manual";
  const written = reply ? repliesFor(reply[0], 2) : null;
  const shape = written !== null && written[0] === 0 && (written[1] === 0 || written[1] === 1);
  if (!shape) throw new UnknownReplyError("marking a PayPal batch for a manual check");
  return "manual";
}

/**
 * One batch whose answer was not known, sent again with the SAME
 * sender_batch_id and PayPal-Request-Id. PayPal gives back the batch the
 * first request made, or makes it now if the first never reached it; either
 * way there is one. A refusal that the sender_batch_id already exists is a
 * batch sent: its id is kept when PayPal links it, and otherwise it is left
 * for the creator's own check. Anything else leaves it on its way, to be
 * tried again tomorrow; after UNKNOWN_MANUAL_AFTER_MS it is not tried again.
 * Never sent under a new key or from another PayPal app, never paid twice.
 */
async function settleUnknown(store: Store, field: string, seen: OpenBatch, auth: string, sender: string): Promise<"settled" | "waiting" | "manual"> {
  const statsId = store.statsId as string;
  const now = Date.now();
  if (seen.m === 1) return "manual";
  if (now - seen.at >= UNKNOWN_MANUAL_AFTER_MS) return needsManualCheck(store, field, seen);
  if (seen.t !== undefined && now - seen.t < UNKNOWN_RETRY_EVERY_MS) return "waiting";
  return withLock(`nl:pp:${statsId}:lock`, 120, 5_000, async () => {
    // Read again under the payment's own lock: a press or another settling may have moved it.
    const fresh = await readOpen(statsId);
    const sent = fresh.get(field);
    if (!sent || sent.m === 1) return sent ? "manual" : "waiting";
    // Held under PayPal's id since the settling read it (its "?" removal not confirmed): never sent again; the next
    // run drops the entry (heldUnknowns).
    if (heldUnknowns(fresh).has(field)) return "waiting";
    if (sent.t !== undefined && now - sent.t < UNKNOWN_RETRY_EVERY_MS) return "waiting";
    // Only from the same PayPal app that sent it (issue #4448): the first request may have paid from that account, and
    // the same sender_batch_id sent from another account (the store connected a new app since) could pay everyone
    // again. A batch that kept no sender (made before this check, or with no server secret) or whose app changed is
    // money that may have left: never sent again, left for the creator's own check (rule 30).
    if (!sent.p || !sender || sender !== sent.p) return needsManualCheck(store, field, sent);
    // The same request may make the batch now, if the first never reached PayPal, so it is sent only while the book
    // still owes every line in it (review of Codex G on #2681, second GRAVE). Refunds, or membership and plan payments,
    // that cannot all be read: not known, wait (no try counted), never a line "no longer owed" (audit A1). A line no longer owed in full (refunded since, or the affiliate gone or no longer
    // approved), or a store whose currency changed: it cannot be told whether the first request paid it, so it is
    // left for the creator's own check and never sent.
    // Counted first, at the programme's size (UNKNOWN_RETRY_BASE_UNITS): not counted or no room, wait, no try counted.
    const sizes = await bookSizes(store).catch(() => null);
    if (!sizes) return "waiting";
    const taken = await takeAllowance(store, "studio", unknownRetryUnits(sizes)).catch(() => null);
    if (!taken?.ok) return "waiting";
    const book = await readBook(store);
    if (unsettledBook(book)) return "waiting";
    const rows = new Map(book.rows.map((row) => [row.affiliate.id, row]));
    const lines: BatchLine[] = [];
    for (const line of sent.lines) {
      const row = rows.get(line.a);
      if (!row || row.affiliate.status !== "approved" || row.payable < line.c || sent.currency !== store.currency) return needsManualCheck(store, field, sent);
      const again: BatchLine = { affiliate: row.affiliate, cents: line.c };
      // The same recipient or none (review of Codex H2 on #2681, GRAVE): if the affiliate's PayPal address changed
      // since the first request, or the batch kept no fingerprint of it, the retry could pay someone else.
      if (!sameReceiver(receiverOf(again), line.r)) return needsManualCheck(store, field, sent);
      lines.push(again);
    }
    // The try is counted before it is made, so a run that stops halfway never tries twice in a day.
    // Written only while the store is live (KEEP_OPEN_IF_LIVE; Claude 6 on #4963): the erasure's mark may be there while
    // its deletes are still to come, and a store being erased is never asked for its money again. -1: nothing written,
    // nothing sent, left waiting for the erasure to take it.
    const tried: unknown = (await redisPipeline([await keepOpenCommand(store, field, JSON.stringify({ ...sent, t: now }), false)]))?.[0];
    if (tried === -1) return "waiting";
    // HSET answers 0 for a field it changed (1 only if it was gone, which the read under the lock just ruled out).
    if (!Array.isArray(tried) || tried.length !== 2 || (tried[0] !== 0 && tried[0] !== 1)) return "waiting";
    const senderBatchId = field.slice(UNKNOWN_BATCH_PREFIX.length);
    let batch = "";
    try {
      const made = await call("POST", "/v1/payments/payouts", auth, batchBody(store, lines, senderBatchId), senderBatchId);
      const header = (made.batch_header ?? {}) as { payout_batch_id?: unknown };
      batch = typeof header.payout_batch_id === "string" ? header.payout_batch_id : "";
    } catch (error) {
      if (!(error instanceof PayPalError && error.duplicate)) return "waiting";
      // PayPal already has it: sent. Its id when the refusal links it; otherwise the creator's own check.
      if (!BATCH_ID.test(error.original)) return needsManualCheck(store, field, { ...sent, t: now });
      batch = error.original;
    }
    if (!BATCH_ID.test(batch)) return "waiting";
    if (!(await promoteBatch(statsId, field, batch, sent))) return "waiting";
    await countUnknown("settled");
    return "settled";
  });
}

/** The store the daily settling last reached; the next run starts after it. */
const SETTLE_AFTER = "nl:pp:settle:after";
const SETTLE_AFTER_SECONDS = 7 * 86_400;

/** The daily job: every store with a batch still open. */
export async function settleAllPayPal(deadline: number): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const [sids, after] = await redisPipeline([["SMEMBERS", STORES], ["GET", SETTLE_AFTER]]);
  // In id order, starting after the store where the last run stopped (#4620): slow stores at the front never take
  // every day's run from the stores behind them. An unread place starts at the front, as before.
  const all = (Array.isArray(sids) ? sids : []).filter((sid): sid is string => typeof sid === "string").sort();
  const from = typeof after === "string" ? all.findIndex((sid) => sid > after) : 0;
  const start = from < 0 ? 0 : from;
  let done = 0;
  for (const sid of [...all.slice(start), ...all.slice(0, start)]) {
    if (Date.now() >= deadline) break;
    // Kept before the store is settled, so a run cut short inside it goes on with the next store the next day.
    await redisPipeline([["SET", SETTLE_AFTER, sid, "EX", SETTLE_AFTER_SECONDS]]).catch((error) => console.error("the PayPal settling's place could not be kept", error));
    let store: Store | null;
    try {
      store = await storeForId(sid);
    } catch (error) {
      // Not read (rule 24): never "gone". A store with a batch still open stays in the daily job, and its affiliates
      // are settled on a later day; only a store whose id key is gone leaves the set.
      console.error("a PayPal store's record could not be read; it is tried again next run", error);
      continue;
    }
    if (!store) {
      // storeForId also answers null for an id key of another shape or an owner record that came back cut, so null alone
      // is not "gone": only an EXISTS of the id key that is exactly 0 (storeIdGone) takes the store off the daily job.
      if (await storeIdGone(sid).catch(() => false)) await redisPipeline([["SREM", STORES, sid]]);
      continue;
    }
    await settlePayPal(store).catch((error) => console.error("settling PayPal payouts failed", error));
    done += 1;
  }
  return done;
}

/** Whether this store pays by itself on payday. */
/** Throws when the link cannot be read: an unknown switch is neither "on" nor "off" (rule 24). */
export async function paysAutomatically(store: Store): Promise<boolean> {
  return (await readLink(store))?.auto === true;
}
