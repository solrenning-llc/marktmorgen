/**
 * A pass over each store's recent checkouts, for what the thanks page cannot
 * be trusted to do alone.
 *
 * The thanks page confirms a purchase the moment the buyer lands on it. A
 * buyer who closes the tab while Stripe is sending them there never lands,
 * and a checkout that closes unpaid has no page at all. So the five-minute
 * job walks the stores a slice at a time and, for each one that sells, asks
 * the creator's own Stripe account for the completed and the expired
 * checkouts of the last day — one request per hundred — and hands each on:
 *
 *   - a settled one that has not been confirmed gets its confirmation
 *     (lib/purchase-email.ts);
 *   - a closed, unpaid one on a store with reminders on is offered to
 *     lib/checkout-recovery.ts, which sends only if the buyer agreed;
 *   - a settled one that came through an affiliate's link is written down
 *     for that affiliate (lib/affiliates.ts), once;
 *   - a settled one not yet told to the creator's phone or email platform
 *     is told now (lib/sale-events.ts), once, on a store that connected
 *     either;
 *   - a settled one not yet put on the creator's list is put there, with
 *     what it bought, and its sequences started (lib/buyer-list.ts), once;
 *   - a settled one whose buyer allowed ad measurement is sent to the
 *     creator's ad platforms (lib/ad-events.ts), once, and so is each
 *     renewal of a membership bought that way.
 *
 * A store that hands out license keys also has its refunds read, and the
 * key of every sale refunded in full is revoked (lib/licence-keys.ts), so
 * the creator's software hears about a refund within minutes, without the
 * creator having to go and revoke it by hand. A store whose buyers have
 * written reviews has its refunds read in the same way, and each review a
 * payment refunded in full paid for is marked "refunded", which takes its
 * stars out of the average (lib/reviews.ts).
 *
 * Bounded three ways, so it can never run away with the job: a time budget
 * the caller sets, at most three pages of a hundred checkouts per store in
 * each of its two walks (the completed checkouts, and the expired ones), and
 * a place in the list of stores kept in Redis, so each run carries on where
 * the last one stopped and every store is reached in turn. Each walk keeps
 * its own place too, so a store with more checkouts in a day than one run
 * reads has them all read in turn (walkDay). Both emails are
 * guarded by their own marks, so a store seen twice is only work, never a
 * second email.
 */
import { noteFirstSale } from "@/lib/yearly-offer";
import { PLANS_ON_SALE } from "@/lib/opening";
import { noteTestSales } from "@/lib/headline-test";
import { revokeRefundedGifts } from "@/lib/gifts";
import { revokeRefundedPreorders } from "@/lib/preorders";
import { revokeRefundedGroups } from "@/lib/group-buy";
import { retryPayPalCancelNotices, sweepPayPal } from "@/lib/paypal-delivery";
import { dropEnrollment } from "@/lib/learn";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { StripeError, onAccount, platformKey } from "@/lib/stripe-account";
import { STRIPE_TIMEOUT_MS } from "@/lib/fetch-timeout";
import { isSettled } from "@/lib/instant-pay";
import { CONFIRM_WITHIN_SECONDS, type SessionRecord, canConfirm, confirmPurchase, confirmationKey } from "@/lib/purchase-email";
import { REMIND_WITHIN_SECONDS, remindAbandoned } from "@/lib/checkout-recovery";
import { enroll, readFlows } from "@/lib/flows";
import { recoveryOn } from "@/lib/recovery-setting";
import { type Store, ensureStoreId, saleHandles, storeRef, storesAfter } from "@/lib/store";
import { noteKept } from "@/lib/move-members";
import { listingsNamed, sellsThings } from "@/lib/catalog";
import { AFFILIATE_ID_PATTERN, type Affiliate, VIA_PENDING_META, affiliatesOn, listPartners, notePayPalPendings, notePendingDue, notePendingLinks, noteSession, settleUnconfirmed } from "@/lib/affiliates";
import { affiliateForCodes, codeOwners, promoCodesOn } from "@/lib/affiliate-codes";
import { bondsBuyers } from "@/lib/affiliate-bond";
import { creditsContacts } from "@/lib/affiliate-setting";
import { revokeRefunded, storeHasKeys } from "@/lib/licence-keys";
import { markRefundedReviews, storeHasReviews } from "@/lib/review-proof";
import { listensToSales, noteSales } from "@/lib/sale-events";
import { putOnList, listedAlready } from "@/lib/buyer-list";
import { rememberBuyers } from "@/lib/buyer-library";
import { isHouseStore } from "@/lib/house-store";
import { deliveredIds } from "@/lib/bundle-rules";
import { sendPaidOrders, sendRenewals, sendsFromServer } from "@/lib/ad-events";
import { settleStoreList, storesWithRequests } from "@/lib/payment-request-store";
import { createHash } from "node:crypto";
import { TAKE_DATA, dataKey, monthOf, type DataStore } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { certificatePassesDue, mayHaveCertificates, takeCertificatePass, withdrawRefundedCertificates } from "@/lib/certificate-refunds";
import { OPEN_HOURS, releaseExpiredHolds } from "@/lib/order-admission";
import { paidOrdersLimitFor } from "@/lib/order-rules";

const CURSOR_KEY = "nl:sweep:cursor";

/** A diagnostic observation policy, never legal coverage or a sales gate.
 * This stage has no production policy, environment setting or request input.
 * A future policy needs reviewed scope, absolute retention and the cost of
 * storage for its ENTIRE lifetime, in addition to bounded per-pass work.
 */
export type TaxObservationPolicy = {
  schema: 1; purpose: "incomplete-checkout-observations";
  reviewId: string; storeSid: string; stripeAccountId: string;
  scopeEvidence: string; retentionEvidence: string; storageEvidence: string; costEvidence: string;
  reviewedAtMs: number; expiresAtMs: number;
  maxEntries: number; maxRecordBytes: number; maxDocumentBytes: number; maxRetainedBytes: number;
  storageMicroUsdPerGiBMonth: number; retentionCostCeilingMicroUsd: number;
  commandMicroUsdPerMillion: number; transferMicroUsdPerGiB: number;
  maxChargedCommandsPerPass: number; maxTransferredBytesPerPass: number;
  computeCeilingMicroUsdPerPass: number; ioCostCeilingMicroUsdPerPass: number;
};
export const CURRENT_TAX_OBSERVATION_POLICY: TaxObservationPolicy | null = null;
/** Absolute diagnostic lifetime, not statutory retention or a customer entitlement. */
export const TAX_OBSERVATION_KEEP_SECONDS = 86_400;
/** Processing/diagnostic bounds, not statutory retention or customer rights. */
export const TAX_OBSERVATION_LIMITS = Object.freeze({
  maxEntries: 300, maxRecordBytes: 512, maxDocumentBytes: 512 * 1024,
  maxLifetimeMs: TAX_OBSERVATION_KEEP_SECONDS * 1000, maxBudgetMonths: 32,
  chargedCommandsPerPass: 720, transferredBytesPerPass: 1024 * 1024,
});
export type TaxObservationResult = {
  legalCoverage: "incomplete";
  state: "not-recorded" | "recorded" | "unknown";
  reason: "policy" | "scope" | "source" | "budget" | "storage" | "confirmed" | "duplicate";
  entries: number | null;
};
const taxResult = (state: TaxObservationResult["state"], reason: TaxObservationResult["reason"], entries: number | null = null): TaxObservationResult =>
  ({ legalCoverage: "incomplete", state, reason, entries });
const taxOwn = (value: unknown, key: string): unknown => {
  if (!value || typeof value !== "object") return undefined;
  const field = Object.getOwnPropertyDescriptor(value, key);
  return field && Object.hasOwn(field, "value") ? field.value : undefined;
};
const taxInteger = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const taxText = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= 1000;
const taxHash = (value: string) => createHash("sha256").update(value).digest("hex");
function taxDataRecord(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)
    || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false;
  const keys = Reflect.ownKeys(value);
  return keys.length <= 160 && keys.every(key => typeof key === "string"
    && Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"));
}

function taxPolicy(value: unknown, now: number): TaxObservationPolicy | null {
  if (!taxDataRecord(value) || !taxInteger(now)) return null;
  const keys = ["schema", "purpose", "reviewId", "storeSid", "stripeAccountId", "scopeEvidence", "retentionEvidence", "storageEvidence", "costEvidence", "reviewedAtMs", "expiresAtMs", "maxEntries", "maxRecordBytes", "maxDocumentBytes", "maxRetainedBytes", "storageMicroUsdPerGiBMonth", "retentionCostCeilingMicroUsd", "commandMicroUsdPerMillion", "transferMicroUsdPerGiB", "maxChargedCommandsPerPass", "maxTransferredBytesPerPass", "computeCeilingMicroUsdPerPass", "ioCostCeilingMicroUsdPerPass"] as const;
  if (Reflect.ownKeys(value as object).length !== keys.length) return null;
  const out: Record<string, unknown> = Object.create(null);
  for (const key of keys) out[key] = taxOwn(value, key);
  if (out.schema !== 1 || out.purpose !== "incomplete-checkout-observations") return null;
  for (const key of ["reviewId", "storeSid", "stripeAccountId", "scopeEvidence", "retentionEvidence", "storageEvidence", "costEvidence"] as const) if (!taxText(out[key])) return null;
  for (const key of keys.filter(key => !["purpose", "reviewId", "storeSid", "stripeAccountId", "scopeEvidence", "retentionEvidence", "storageEvidence", "costEvidence"].includes(key))) if (!taxInteger(out[key])) return null;
  const p = out as TaxObservationPolicy;
  if (p.reviewedAtMs > now || p.expiresAtMs <= now || p.expiresAtMs > 253_402_300_799_999
    || p.expiresAtMs - p.reviewedAtMs > TAX_OBSERVATION_LIMITS.maxLifetimeMs
    || p.maxEntries < 1 || p.maxEntries > TAX_OBSERVATION_LIMITS.maxEntries
    || p.maxRecordBytes < 1 || p.maxRecordBytes > TAX_OBSERVATION_LIMITS.maxRecordBytes
    || p.maxDocumentBytes < 256 || p.maxDocumentBytes > TAX_OBSERVATION_LIMITS.maxDocumentBytes
    || p.maxRetainedBytes < Math.ceil((p.maxDocumentBytes + 512) * 5 / 4)
    || p.maxRetainedBytes > 1024 * 1024
    || p.storageMicroUsdPerGiBMonth < 1 || p.commandMicroUsdPerMillion < 1 || p.transferMicroUsdPerGiB < 1
    || p.computeCeilingMicroUsdPerPass < 1
    || p.maxChargedCommandsPerPass < TAX_OBSERVATION_LIMITS.chargedCommandsPerPass
    || p.maxTransferredBytesPerPass < TAX_OBSERVATION_LIMITS.transferredBytesPerPass) return null;
  const ceiling = (n: bigint, d: bigint) => (n + d - BigInt(1)) / d;
  // 28 days is the shortest calendar month: this errs upward, not toward a
  // free quota. The quote and complete paid-cost review remain external facts.
  const retained = ceiling(BigInt(p.maxRetainedBytes) * BigInt(p.storageMicroUsdPerGiBMonth) * BigInt(p.expiresAtMs - p.reviewedAtMs), BigInt(1024 ** 3) * BigInt(28 * 86_400_000));
  const work = ceiling(BigInt(p.maxChargedCommandsPerPass) * BigInt(p.commandMicroUsdPerMillion), BigInt(1_000_000))
    + ceiling(BigInt(p.maxTransferredBytesPerPass) * BigInt(p.transferMicroUsdPerGiB), BigInt(1024 ** 3))
    + BigInt(p.computeCeilingMicroUsdPerPass);
  return BigInt(p.retentionCostCeilingMicroUsd) >= retained && BigInt(p.ioCostCeilingMicroUsdPerPass) >= work ? p : null;
}

/** One SET with PXAT persists data, index and byte count together. A script
 * error before it cannot leave a new journal without an expiry. The existing
 * data-room reservation is reused BEFORE that SET, inside the same execution;
 * uncertain acknowledgement retains the whole reservation, never releases it.
 * The month list is validated and bounded before TAKE_DATA can enumerate it.
 */
export const WRITE_TAX_OBSERVATIONS = `-- marktmorgen:tax-observations:v1
local journal, room = KEYS[1], KEYS[2]
local expiry, maxRows, maxBytes = ARGV[1], tonumber(ARGV[2]), tonumber(ARGV[3])
local reserve, limit, month, untilMonth, scope = tonumber(ARGV[4]), tonumber(ARGV[5]), ARGV[6], ARGV[7], ARGV[8]
local n = tonumber(ARGV[9])
local function integer(v) return v and v >= 0 and v % 1 == 0 and v <= 9007199254740991 end
if not integer(tonumber(expiry)) or not integer(maxRows) or maxRows < 1 or maxRows > 300
  or not integer(maxBytes) or maxBytes > 524288 or not integer(reserve) or not integer(limit)
  or not integer(n) or n < 1 or n > 100 or #ARGV ~= 9 + n * 2 then return {-1} end
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
if tonumber(expiry) <= now or tonumber(expiry) > now + 86400000 then return {-1} end
local kind = redis.call('TYPE', journal)['ok']
if kind ~= 'none' and kind ~= 'string' then return {-1} end
local raw = redis.call('GET', journal)
local doc = {schema=1, scope=scope, expiresAt=expiry, rows={}, order={}, bytes=0}
if raw then
  if #raw > maxBytes or redis.call('PEXPIRETIME', journal) ~= tonumber(expiry) then return {-1} end
  local good, old = pcall(cjson.decode, raw)
  if not good or type(old) ~= 'table' or old.schema ~= 1 or old.scope ~= scope or old.expiresAt ~= expiry
    or type(old.rows) ~= 'table' or type(old.order) ~= 'table' or old.bytes ~= #raw then return {-1} end
  doc = old
end
local fields = 0
for _ in pairs(doc) do fields = fields + 1 end
if fields ~= 6 then return {-1} end
local ids, count = {}, 0
for _, id in ipairs(doc.order) do
  if type(id) ~= 'string' or #id ~= 64 or ids[id] or type(doc.rows[id]) ~= 'string' then return {-1} end
  ids[id], count = true, count + 1
  if count > maxRows then return {-1} end
end
local orderFields = 0
for key in pairs(doc.order) do
  if not integer(key) or key < 1 or key > count then return {-1} end
  orderFields = orderFields + 1
end
if orderFields ~= count then return {-1} end
local actual = 0
for id, value in pairs(doc.rows) do
  if not ids[id] or type(value) ~= 'string' or #value > 512 then return {-1} end
  actual = actual + 1
end
if actual ~= count or count > maxRows then return {-1} end
local changed = false
for i = 1, n do
  local id, value = ARGV[8 + i * 2], ARGV[9 + i * 2]
  if #id ~= 64 or not string.match(id, '^[a-f0-9]+$') or #value > 512 then return {-1} end
  local old = doc.rows[id]
  if old and old ~= value then return {-1} end
  if not old then
    doc.rows[id] = value
    table.insert(doc.order, id)
    count, changed = count + 1, true
  end
end
if count > maxRows then return {0} end
if not changed then return {2, count, #raw, expiry} end
local encoded
for i = 1, 4 do
  encoded = cjson.encode(doc)
  if doc.bytes == #encoded then break end
  doc.bytes = #encoded
end
encoded = cjson.encode(doc)
if doc.bytes ~= #encoded or #encoded > maxBytes then return {0} end
if redis.call('TYPE', room)['ok'] ~= 'hash' then return {-1} end
local total = tonumber(redis.call('HGET', room, '#'))
if not integer(total) or total > limit then return {-1} end
local months = redis.call('HGET', room, '~') or ''
if #months > 256 then return {-1} end
local seen, monthsCount, heldSum = {}, 0, 0
for m in string.gmatch(months, '[^,]+') do
  if #m ~= 7 or not string.match(m, '^%d%d%d%d%-%d%d$') or seen[m] then return {-1} end
  seen[m], monthsCount = true, monthsCount + 1
  local held = tonumber(redis.call('HGET', room, '~' .. m))
  if not integer(held) or held > total or monthsCount > 32 then return {-1} end
  heldSum = heldSum + held + 64
  if heldSum > total then return {-1} end
end
local held = redis.call('HGET', room, '~' .. untilMonth)
if held and (not integer(tonumber(held)) or not seen[untilMonth]) then return {-1} end
local function take()
  local KEYS = {room}
  local ARGV = {tostring(limit), '0', month, 'a', '~' .. untilMonth, tostring(reserve)}
  ${TAKE_DATA}
end
local took = take()
if type(took) ~= 'table' or took[1] ~= 1 then return {0} end
redis.call('SET', journal, encoded, 'PXAT', expiry)
return {1, count, #encoded, expiry}`;

/** Called for the provider page the real sweep already read. This records
 * diagnostic source facts only: creation is not the fiscal supply date,
 * gross is not classified applicable revenue, and coverage never becomes true.
 */
export async function observeCheckoutTaxPage(store: Store, rows: unknown, value: unknown = CURRENT_TAX_OBSERVATION_POLICY, now = Date.now()): Promise<TaxObservationResult> {
  try {
    const policy = taxPolicy(value, now);
    if (!policy) return taxResult("not-recorded", "policy");
    const sid = taxOwn(store, "sid"), account = taxOwn(store, "stripeAccountId");
    if (sid !== policy.storeSid || account !== policy.stripeAccountId) return taxResult("not-recorded", "scope");
    const fields = ["sid", "statsId", "handle", "tier", "subscriptionActive", "subscriptionId", "trialEnds", "planEndedAt"] as const;
    const owner: Record<string, unknown> = Object.create(null);
    for (const key of fields) owner[key] = taxOwn(store, key);
    if (typeof owner.sid !== "string" || typeof owner.statsId !== "string" || typeof owner.handle !== "string"
      || typeof owner.tier !== "string" || !["creator", "pro", "scale"].includes(owner.tier) || typeof owner.subscriptionActive !== "boolean"
      || !(owner.subscriptionId === null || typeof owner.subscriptionId === "string") || !taxInteger(owner.trialEnds)
      || typeof owner.planEndedAt !== "string") return taxResult("not-recorded", "scope");
    const dataOwner = owner as DataStore;
    const room = dataKey(dataOwner);
    const limit = contentRoomFor(dataOwner, now / 1000);
    if (!room || policy.maxRetainedBytes > limit) return taxResult("not-recorded", "budget");
    if (!Array.isArray(rows) || Object.getPrototypeOf(rows) !== Array.prototype || rows.length > 100
      || Reflect.ownKeys(rows).length !== rows.length + 1) return taxResult("not-recorded", "source");
    const entries: (string | number)[] = [];
    const ids = new Set<string>();
    for (let index = 0; index < rows.length; index += 1) {
      const row = taxOwn(rows, String(index));
      if (!taxDataRecord(row)) return taxResult("not-recorded", "source");
      const id = taxOwn(row, "id"), status = taxOwn(row, "payment_status"), meta = taxOwn(row, "metadata");
      if (typeof id !== "string" || !/^cs_(?:test|live)_[A-Za-z0-9]{10,200}$/.test(id) || ids.has(id)
        || status !== "paid" || !taxDataRecord(meta) || taxOwn(meta, "store") !== owner.handle) return taxResult("not-recorded", "source");
      ids.add(id);
      const details = taxOwn(row, "customer_details"), address = taxOwn(details, "address");
      if (details != null && !taxDataRecord(details) || address != null && !taxDataRecord(address)) return taxResult("not-recorded", "source");
      const country = taxOwn(address, "country"), state = taxOwn(address, "state");
      const currency = taxOwn(row, "currency"), amount = taxOwn(row, "amount_total"), created = taxOwn(row, "created");
      const observation = JSON.stringify({
        checkoutCreatedAt: taxInteger(created) ? created : null,
        country: typeof country === "string" && /^[A-Z]{2}$/.test(country) ? country : null,
        state: typeof state === "string" && /^[A-Z0-9]{1,8}$/.test(state) ? state : null,
        currency: typeof currency === "string" && /^[a-z]{3}$/.test(currency) ? currency.toUpperCase() : null,
        amountTotalMinor: taxInteger(amount) ? amount : null,
        supplyOn: null, applicable: null,
      });
      if (Buffer.byteLength(observation) > policy.maxRecordBytes) return taxResult("not-recorded", "source");
      entries.push(taxHash(`${account}|${id}`), observation);
    }
    if (!entries.length) return taxResult("not-recorded", "source");
    const scope = taxHash(JSON.stringify(policy));
    const key = `nl:taxobs:v1:${scope}:${taxHash(policy.storeSid)}`;
    const reply = await redisPipeline([["EVAL", WRITE_TAX_OBSERVATIONS, 2, key, room,
      String(policy.expiresAtMs), policy.maxEntries, policy.maxDocumentBytes, policy.maxRetainedBytes,
      limit, monthOf(now), monthOf(policy.expiresAtMs), scope, entries.length / 2, ...entries]]);
    const result = taxOwn(reply, "0");
    if (!Array.isArray(reply) || reply.length !== 1 || !Array.isArray(result) || result.length !== 4
      || ![1, 2].includes(taxOwn(result, "0") as number) || !taxInteger(taxOwn(result, "1"))
      || (taxOwn(result, "1") as number) < entries.length / 2 || (taxOwn(result, "1") as number) > policy.maxEntries
      || !taxInteger(taxOwn(result, "2")) || (taxOwn(result, "2") as number) < 1
      || (taxOwn(result, "2") as number) > policy.maxDocumentBytes
      || taxOwn(result, "3") !== String(policy.expiresAtMs)) return taxResult("unknown", "storage");
    return taxResult("recorded", taxOwn(result, "0") === 2 ? "duplicate" : "confirmed", taxOwn(result, "1") as number);
  } catch { return taxResult("unknown", "storage"); }
}
/**
 * At most this many pages of a hundred checkouts are read per store per pass in each of its two walks (walkDay):
 * the completed ones, and the expired ones on a store with reminders, a list or counted orders. So at most 2 x 3 = 6 list calls each
 * time a store is swept, 288 runs a UTC day (tests/plan-cost-registry.ts, NOT_A_COST.MAX_PAGES_PER_STORE).
 */
export const MAX_PAGES_PER_STORE = 3;

/** The two walks of a store's checkouts: Stripe's own `status` of a Checkout Session, which the list filters on. */
type WalkKind = "complete" | "expired";

/**
 * Where a walk of one store's checkouts of the last day left off: the run the walk began (seconds) and the last
 * session it handled. One key a walk, kept a day (past it, nothing behind the place is in the day any more); keyed by
 * the Stripe account and the store, so a store that changed accounts, or two stores on one account, never follow
 * each other's place.
 */
const walkKey = (kind: WalkKind, account: string, store: Store) => `nl:sweep:walk:${kind}:${account}:${store.sid || store.handle}`;
const WALK_SESSION = /^cs_(?:test|live)_[A-Za-z0-9]{10,200}$/;
/**
 * The day's paid checkouts whose affiliate step ended with a known answer (noteSession finished, or nothing on the
 * order to pass on), so the walk, which reads the day's checkouts again every run, never passes them on again
 * (Claude 4 cloud X and Codex G on #4413: with buyers kept, every paid checkout with an address read its buyer's bond
 * again every five minutes). A sorted set by session id, scored by when it was settled, trimmed to the walk's day
 * (CONFIRM_WITHIN_SECONDS) at every write and kept no longer: at most one member for each of the day's paid
 * checkouts, a session id of at most 208 characters, no address. The five-minute job's own, like its walk's place.
 */
const affiliateSettledKey = (account: string, store: Store) => `nl:sweep:aff:${account}:${store.sid || store.handle}`;
/**
 * The affiliate step's settled mark and its retention, in one step (Codex X4 on #4413): the session ids at the run's
 * time in one ZADD (at most a page's hundred), the day's older ones trimmed, and the key's expiry set to the day. KEYS: the mark; ARGV: the time, the day in
 * seconds, then the session ids. Answers how many ids it was given.
 */
export const KEEP_AFFILIATE_SETTLED = `-- marktmorgen:sweep-affiliate-settled:v1
local at = tonumber(ARGV[1])
local keep = tonumber(ARGV[2])
local members = {}
for i = 3, #ARGV do
  members[#members + 1] = at
  members[#members + 1] = ARGV[i]
end
redis.call('ZADD', KEYS[1], unpack(members))
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', at - keep - 1)
redis.call('EXPIRE', KEYS[1], keep)
return #ARGV - 2`;
/**
 * A walk that has taken longer than this to reach the end of the day's checkouts is said in the log, every run it
 * goes on: an order paid in the last part of its checkout's day may then be read late, or leave the day before the
 * walk reaches it (an hour is twelve runs, at most 3,600 sessions of one kind, when the store is reached every run).
 */
const WALK_LATE_SECONDS = 60 * 60;
/**
 * Whether Stripe refused a list because it has no session of this very id: the one it says there is no such one of, or,
 * said in other words with its code, one of the words of its message. Quotes and punctuation around a word are not in it.
 */
const saysMissing = (error: unknown, id: string): boolean => {
  if (!(error instanceof StripeError) || (error.status !== 400 && error.status !== 404)) return false;
  const named = /^No such [^:]*:\s*(\S+)/.exec(error.stripeMessage);
  if (!named && error.code !== "resource_missing") return false;
  return (named ? [named[1]] : error.stripeMessage.split(/\s+/)).some((word) => word.replace(/^["'`(]+|["'`).,;:]+$/g, "") === id);
};

/**
 * Walks one store's checkouts of the last day of one `kind`, newest first, at most MAX_PAGES_PER_STORE pages a run,
 * and carries on next run from where this one stopped, so that every session of the day is read in turn, however
 * many came after it (audit A2, 9 November 2026: read from the top every run, a paid order behind 300 newer
 * sessions was never read, so its buyer who closed the tab was never confirmed). At the end of the day's sessions
 * the place is let go and the next run starts again from the newest. A page is passed over only once it was handled
 * before the deadline: one cut short by the deadline is read again next run. An order that failed is read again on
 * the walk's next round, not the next run (it never holds the walk up). Throws, as before, when Stripe cannot be
 * asked or answers a page that is not a list; a place Stripe no longer knows is let go then, so the next run starts
 * from the newest instead of failing the same way. When the page after the kept place fails for any other reason, the
 * place stays and this run reads the newest page instead, so orders paid today and the expired checkouts never wait on
 * one page that keeps failing; when that one fails as well, Stripe is not answering, and it throws. A page that did come,
 * and says that more follow and not from where, does not make it throw, nor does the newest one failing after it.
 */
async function walkDay(store: Store, kind: WalkKind, since: number, deadline: number, counts: SweepCounts, handle: (rows: SessionRecord[]) => Promise<void>): Promise<void> {
  const account = store.stripeAccountId as string;
  const key = walkKey(kind, account, store);
  const now = Math.floor(Date.now() / 1000);
  const [saved] = repliesFor(await redisPipeline([["GET", key]]), 1) ?? [undefined];
  let began = now;
  let after = "";
  if (typeof saved === "string") {
    const [at, id] = saved.split("|");
    const start = Number(at);
    // A place in another shape is no place: the walk starts from the newest and writes its own.
    if (Number.isSafeInteger(start) && start > 0 && start <= now && WALK_SESSION.test(id ?? "")) {
      began = start;
      after = id as string;
    }
  } else if (saved !== null) {
    // Not known where the walk was (CX-123 rule 24): it starts from the newest this run, and the run says it failed,
    // since the older sessions behind the place are not read this run.
    counts.failed += 1;
    console.error("the checkout sweep's place in a store's checkouts did not read; this run starts from the newest", store.handle, kind);
  }
  const resumed = after !== "";
  const kept = after;
  if (resumed && now - began > WALK_LATE_SECONDS) {
    console.error(
      "the checkout sweep has not reached the end of a store's checkouts of the day for over an hour: an order paid near the end of its checkout's day may be handled late, or not at all",
      store.handle, kind, { walkingSeconds: now - began },
    );
  }
  let place = after;
  let ended = false;
  /** Asks for the page after a session, or the newest with "", and says whether more follow it. `within`: the most time it may take. */
  const read = async (from: string, within?: number) => {
    // Each checkout with its payment's charge and the charge's balance transaction, whose time (the settlement) decides a
    // partner's dated end (lib/affiliates.ts paidAtOf).
    const query = `/checkout/sessions?limit=100&status=${kind}&created[gte]=${since}&expand[]=data.payment_intent.latest_charge.balance_transaction${from ? `&starting_after=${encodeURIComponent(from)}` : ""}`;
    const listed = await onAccount("GET", account, query, undefined, undefined, undefined, within);
    // A page that is not a list is not "no checkouts" (CX-123 rule 24, L6): it is said as failed.
    if (!Array.isArray(listed.data) || (listed.has_more !== true && listed.has_more !== false)) throw new UnknownReplyError("a page of checkouts");
    return { rows: listed.data as SessionRecord[], more: listed.has_more };
  };
  /**
   * The place is kept, and nothing after it can be read this run: said as failed, with why, and the newest page is read
   * instead. When that one cannot be read either: thrown when Stripe did not answer for the page after the place
   * (`answered` false), and said in the log when it did, so the store's other checkouts, the expired ones, go on. It is
   * one request more than the walk's own, so it is given up at the run's deadline: 50 ms is the least a request may take.
   */
  const newestInstead = async (why: string, answered: boolean) => {
    counts.failed += 1;
    console.error("the page after the checkout sweep's place could not be read; the place is kept, and this run reads the newest page", store.handle, kind, why);
    let newest: Awaited<ReturnType<typeof read>>;
    try {
      newest = await read("", Math.min(STRIPE_TIMEOUT_MS, Math.max(50, deadline - Date.now())));
    } catch (error) {
      if (!answered) throw error;
      console.error("nor could the newest page of a store's checkouts be read; its other checkouts go on", store.handle, kind, describe(error));
      return;
    }
    await handle(newest.rows);
  };
  try {
    for (let page = 0; page < MAX_PAGES_PER_STORE && Date.now() < deadline; page += 1) {
      let listed: Awaited<ReturnType<typeof read>>;
      try {
        listed = await read(after);
      } catch (error) {
        // A place Stripe says it does not have is let go, so the next run is not stuck on it. Any other failure (a 500,
        // a 429, a timeout) says nothing about the place, and it is kept (#4733).
        if (page === 0 && resumed && saysMissing(error, after)) place = "";
        else if (page === 0 && resumed && Date.now() < deadline) {
          await newestInstead(describe(error), false);
          break;
        }
        throw error;
      }
      const { rows } = listed;
      await handle(rows);
      // Each step of a page checks the deadline before its next order: a page that ends past it may not be whole,
      // so the walk does not go past it (time only moves on, so before the deadline here means no step stopped early).
      if (Date.now() >= deadline) break;
      const last = rows[rows.length - 1];
      if (!listed.more) {
        ended = true;
        break;
      }
      // More follow, and nothing here says from where: not the end of the day, so the place stays as it was. Said as
      // failed and never thrown: the store's other checkouts, the expired ones, do not wait for it.
      if (!last || typeof last.id !== "string" || !WALK_SESSION.test(last.id)) {
        if (page === 0 && resumed) {
          await newestInstead("it says that more follow, and not from where", true);
          break;
        }
        counts.failed += 1;
        console.error("a page of checkouts says that more follow, and not from where; this walk carries on from its place next run", store.handle, kind);
        break;
      }
      after = last.id;
      place = last.id;
    }
  } finally {
    // The end of the day's sessions, or a place let go: the next run starts from the newest. Otherwise the place is
    // kept, with the run the walk began; nothing is written when the walk did not move.
    const write = ended || place === ""
      ? (typeof saved === "string" ? ["DEL", key] : null)
      : place !== kept ? ["SET", key, `${began}|${place}`, "EX", CONFIRM_WITHIN_SECONDS] : null;
    if (write) await redisPipeline([write]).catch((error) => console.error("keeping the checkout sweep's place failed", store.handle, kind, describe(error)));
  }
}

export type SweepCounts = {
  stores: number;
  confirmed: number;
  reminded: number;
  failed: number;
  revoked: number;
  /** Reviews marked refunded. */
  unrated: number;
  /** Paid orders put on the creator's list here, their buyer never having reached the thanks page. */
  listed: number;
};

/**
 * Whether a store has anything this pass could send about. `requesting`:
 * it has open payment requests (lib/payment-request-store.ts), whose
 * receipts are confirmed here like any sale's, even with nothing listed.
 */
function worthAsking(store: Store, requesting = false): boolean {
  return (
    (canConfirm(store) && (sellsThings(store) || requesting)) ||
    (Boolean(store.stripeAccountId) && affiliatesOn(store)) ||
    storeHasKeys(store) ||
    listensToSales(store) ||
    (Boolean(store.stripeAccountId) && Boolean(store.listId) && sellsThings(store)) ||
    (Boolean(store.stripeAccountId) && sendsFromServer(store))
  );
}

/** What an order's error is said as in the log: its name and the start of its message, never the whole object. */
function describe(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message.slice(0, 200)}` : typeof error;
}

/** One store: its checkouts of the last day, each handed to what it needs. */
async function sweepStore(store: Store, counts: SweepCounts, deadline: number, reviewed: boolean, requesting: boolean, taxPass: { policy: unknown; pagesLeft: number }): Promise<void> {
  // Refunds first: a key that should no longer open anything matters more
  // than a reminder. One failing never stops the checkouts below.
  if (storeHasKeys(store)) {
    try {
      counts.revoked += await revokeRefunded(store, deadline);
    } catch (error) {
      console.error("reading a store's refunds failed", store.handle, error);
    }
  }
  // A gift refunded in full is taken back from whoever it was given to
  // (lib/gifts.ts). Nothing is asked of a store that never sold one.
  try {
    counts.revoked += await revokeRefundedGifts(store, deadline, (email, productId) => dropEnrollment(store, email, productId));
  } catch (error) {
    console.error("reading a store's refunds for gifts failed", store.handle, error);
  }
  // And so is a pre-order, handed over or still waiting (lib/preorders.ts).
  try {
    counts.revoked += await revokeRefundedPreorders(store, deadline, (email, productId) => dropEnrollment(store, email, productId));
  } catch (error) {
    console.error("reading a store's refunds for pre-orders failed", store.handle, error);
  }
  // And so is every place of a purchase for several people (lib/group-buy.ts).
  try {
    counts.revoked += await revokeRefundedGroups(store, deadline, (email, productId) => dropEnrollment(store, email, productId));
  } catch (error) {
    console.error("reading a store's refunds for places failed", store.handle, error);
  }
  // Sold through the creator's PayPal (lib/paypal-sales.ts): a payment PayPal
  // held as pending is handed over once it completes, and a full refund takes
  // the purchase back. Also after the creator disconnected PayPal, while the
  // orders it took are still answered (paypalPast, lib/paypal-delivery.ts).
  if (store.paypalSeller || store.paypalPast) {
    try {
      const paypal = await sweepPayPal(store, deadline);
      counts.confirmed += paypal.cleared;
      counts.revoked += paypal.revoked;
    } catch (error) {
      console.error("asking PayPal about a store's orders failed", store.handle, error);
    }
    // A PayPal order whose affiliate link could not be read at checkout, decided or told about as a Stripe one is
    // (owner's decision 6, lib/affiliates.ts): its own list, read only by a store with a program.
    try {
      const failed = await notePayPalPendings(store);
      if (failed) counts.failed += failed;
    } catch (error) {
      console.error("reading a store's pending PayPal affiliate links failed", store.handle, error);
    }
  }
  // A sale whose second tier waits for its buyer's address (lib/affiliates.ts settleUnconfirmed): read again, a batch a
  // run, and decided by itself. Only a store with a program on: one command a run, and only that.
  if (affiliatesOn(store) && (store.stripeAccountId || store.paypalSeller)) {
    try {
      const unconfirmed = await settleUnconfirmed(store, undefined, deadline);
      if (unconfirmed.failed) counts.failed += unconfirmed.failed;
    } catch (error) {
      console.error("reading a store's sales with an unconfirmed buyer failed", store.handle, error);
    }
  }
  if (reviewed) {
    try {
      counts.unrated += await markRefundedReviews(store, deadline);
    } catch (error) {
      console.error("reading a store's refunds for reviews failed", store.handle, error);
    }
  }
  if (!worthAsking(store, requesting)) return;
  // A membership's renewals, sent to the creator's ad platforms as purchases
  // of their own (lib/ad-events.ts): the day's paid invoices, read page by
  // page up to its cap and within the pass's deadline, only on a store that
  // sends from the server.
  if (store.stripeAccountId && sendsFromServer(store)) {
    await sendRenewals(store, Date.now(), deadline).catch((error) => console.error("sending renewals to ad platforms failed", store.handle, error));
  }
  const now = Math.floor(Date.now() / 1000);
  const since = now - CONFIRM_WITHIN_SECONDS;
  const reminding = recoveryOn(store);
  // An order that fails is counted once in this pass, however many of its steps failed (Claude 5 on #2977): its
  // confirmation and its place on the list can both throw on the same unreadable record, and that is one order.
  const failedOrders = new Set<string>();
  const failOrder = (id: string): void => {
    if (failedOrders.has(id)) return;
    failedOrders.add(id);
    counts.failed += 1;
  };
  // The day's completed checkouts, walked page by page across runs (walkDay): every paid order of the day is read,
  // however many sessions of other kinds came after it (audit A2, 9 November 2026).
  await walkDay(store, "complete", since, deadline, counts, async (rows) => {
    // Asked in one round trip: which of the paid ones were already confirmed.
    const paid = rows.filter((row) => isSettled(row) && typeof row.id === "string");
    // This is independent of the email's sent mark and cannot hold up an
    // existing buyer's confirmation. Without the reviewed policy it does no IO.
    // SCAN may repeat an owner. The optional diagnostic work has a budget
    // across the ENTIRE sweep, not a fresh three pages for a repeated owner.
    if (taxPass.pagesLeft > 0 && taxOwn(taxPass.policy, "storeSid") === taxOwn(store, "sid")
      && taxOwn(taxPass.policy, "stripeAccountId") === taxOwn(store, "stripeAccountId")) {
      taxPass.pagesLeft -= 1;
      await observeCheckoutTaxPage(store, paid, taxPass.policy);
    }
    // An affiliate's sale is written down whether or not its buyer came back —
    // through a link, and through a discount code given to an affiliate, which
    // is the only trace left by a sale made on a podcast or from a stage. The
    // store's given-away codes are read once, not once an order.
    // A partner's standing share has to be written for every sale, not only
    // the ones somebody referred, so the store's partners are read once here
    // and a sale is passed on when a link, a code or a partner touches it.
    // Nothing here ends the store's pass (Claude 2 on #3238): the codes are read only when an order on the page
    // carries one and no click, and a read that fails is null, never an empty map or list, so the orders that needed
    // it are counted as failed and wait for the next pass (the writes are HSETNX, so a retry records a share once),
    // while the confirmations, the library and the rest below go on. A click wins over a code (Codex H2 on #3238):
    // an order whose `via` is an affiliate id is decided by noteSession without the codes, the same test it uses.
    // Asked first, in one command: which of the page's paid checkouts already had their affiliate step settled
    // (affiliateSettledKey). An answer in another shape settles nobody: every one is passed on, as before.
    const settledKey = store.stripeAccountId ? affiliateSettledKey(store.stripeAccountId, store) : "";
    const settledBefore = new Set<string>();
    if (affiliatesOn(store) && paid.length && settledKey) {
      const scores = await redisPipeline([["ZMSCORE", settledKey, ...paid.map((row) => row.id as string)]])
        .then((reply) => repliesFor(repliesFor(reply, 1)?.[0], paid.length))
        .catch(() => null);
      paid.forEach((row, i) => {
        // Settled only on a score as Redis writes one (a number, or its text); anything else settles nobody (Codex X4's LOW).
        const score = scores?.[i];
        if ((typeof score === "number" && Number.isFinite(score)) || (typeof score === "string" && /^\d{1,15}(\.\d+)?$/.test(score))) settledBefore.add(row.id as string);
      });
    }
    // What the affiliates' part below read, handed on to the pending links after it (undefined: read there if needed).
    let readOwners: Map<string, string> | undefined;
    let readPartners: Affiliate[] | undefined;
    if (affiliatesOn(store) && paid.some((row) => !settledBefore.has(row.id as string))) {
      // A gift through "Support my work" sold nothing, so it earns nobody a share (lib/store-tips.ts),
      // and a payment request is the creator's own bill to someone they already deal with (lib/payment-requests.ts).
      const sold = paid.filter((row) => row.metadata?.kind !== "tip" && row.metadata?.kind !== "request" && !settledBefore.has(row.id as string));
      const needsCodes = (row: SessionRecord) =>
        promoCodesOn(row as { discounts?: unknown }).length > 0 && !AFFILIATE_ID_PATTERN.test(row.metadata?.via ?? "");
      const coded = sold.some(needsCodes);
      const unread = (what: string) => (error: unknown): null => {
        console.error(`reading ${what} failed; the sales that need them wait for the next run`, store.handle, describe(error));
        return null;
      };
      const [owners, partners] = await Promise.all([
        coded ? codeOwners(store).catch(unread("the codes given to affiliates")) : new Map<string, string>(),
        listPartners(store).catch(unread("the store's partners")),
      ]);
      readOwners = owners ?? undefined;
      readPartners = partners ?? undefined;
      // Settled this run with a known answer: noteSession finished, or there was nothing on the order to pass on.
      const settledNow: string[] = [];
      for (const row of sold) {
        const id = row.id as string;
        if (partners === null || (owners === null && needsCodes(row))) {
          failOrder(id);
          continue;
        }
        const code = owners?.size ? affiliateForCodes(row as { discounts?: unknown }, owners) : "";
        // A buyer kept with the affiliate who first brought them, or brought as a confirmed lead, is credited by
        // noteSession from the address alone, with no link or code on the order: passed on too, or a buyer who
        // never came back to the thanks page would earn that affiliate nothing.
        const email = (row as { customer_details?: { email?: unknown } | null }).customer_details?.email;
        const byBuyer = typeof email === "string" && email !== "" && (bondsBuyers(store) || creditsContacts(store.affiliates));
        if (row.metadata?.via || code || partners.length || byBuyer) {
          try {
            await noteSession(store, row as Parameters<typeof noteSession>[1], owners ?? undefined, partners);
            settledNow.push(id);
          } catch (error) {
            failOrder(id);
            console.error("an affiliate's sale was left for the next run", id, describe(error));
          }
        } else settledNow.push(id);
      }
      // Written once the page's step is done; a write that fails leaves them unsettled, passed on again next run,
      // where noteSession's writes (HSETNX) record nothing twice.
      // The mark and its expiry are one script (KEEP_AFFILIATE_SETTLED; Codex X4 on #4413): a write cut after its first
      // command can never leave the day's sessions marked with no expiry, which the next pass would read as settled
      // and never write again. Either all of it is done or none, and the next pass marks them again.
      if (settledNow.length && settledKey) {
        const at = Math.floor(Date.now() / 1000);
        // Taken as written only on its exact answer, one count of the sessions marked (the script's #ARGV - 2): any other
        // shape is said like a failed write (Codex X6's LOW, retained by Codex L on #4413); either way they are read
        // again next run, where noteSession's writes (HSETNX) record nothing twice.
        await redisPipeline([["EVAL", KEEP_AFFILIATE_SETTLED, 1, settledKey, at, CONFIRM_WITHIN_SECONDS, ...settledNow]])
          .then((replies) => {
            const marked = repliesFor(replies, 1);
            if (!marked || countOf(marked[0]) !== settledNow.length) {
              console.error("the affiliate step's settled mark got no exact answer; read again next run", store.handle);
            }
          })
          .catch((error) => console.error("noting the checkouts whose affiliate step is settled failed (settled mark); read again next run", store.handle, describe(error)));
      }
    }
    // The store's first sale ever, noted once, with the yearly plan offered
    // at the moment it is most worth keeping (lib/yearly-offer.ts). Not on the
    // demo's account, which canConfirm leaves out. Its reading of earlier sales keeps to the sweep's deadline: what it
    // could not read before it is not known, and the next pass asks again.
    if (paid.length && canConfirm(store)) {
      await noteFirstSale(store, paid, PLANS_ON_SALE, deadline).catch((error) => console.error("noting a first sale failed", store.handle, error));
    }
    // An order whose affiliate could not be read at checkout carries the click as pending (owner's decision 6):
    // read again at each pass, credited once it answers, the creator told past PENDING_LINK_SECONDS; whether the
    // program is on now or not, since the sale was made while it was. Never ends the store's pass: an order that does
    // not read is counted as failed and waits for the next run. A gift or a payment request sold nothing.
    const pendingRows = paid.filter((row) => row.metadata?.kind !== "tip" && row.metadata?.kind !== "request" && typeof row.metadata?.[VIA_PENDING_META] === "string");
    if (pendingRows.length) {
      const pending = await notePendingLinks(store, pendingRows as Parameters<typeof notePendingLinks>[1], now, readOwners, readPartners, undefined, deadline).catch((error: unknown) => {
        console.error("reading the pending affiliate links failed; they wait for the next run", store.handle, describe(error));
        return null;
      });
      if (pending === null) for (const row of pendingRows) failOrder(row.id as string);
      for (const id of pending?.failed ?? []) failOrder(id);
      // A creator who could not be told (refused REFUSED_TRIES times) is said in the run's log, by order count only.
      if (pending?.untold) console.error("creators not told about unconfirmed affiliate links", store.handle, pending.untold);
    }
    // A sale paid from a page running a test counts for the version its buyer was shown, once (lib/headline-test.ts).
    if (paid.some((row) => row.metadata?.ab)) {
      await noteTestSales(store.statsId, store.currency, paid).catch((error) => console.error("counting a tested page's sales failed", store.handle, error));
    }
    // The creator's ad platforms, sent each sale whose buyer allowed ad
    // measurement, whether or not the buyer came back from Stripe (lib/ad-events.ts).
    if (sendsFromServer(store) && paid.some((row) => row.metadata?.ads)) {
      await sendPaidOrders(store, paid, Date.now(), deadline).catch((error) => console.error("sending sales to ad platforms failed", store.handle, error));
    }
    // The creator's phone and email platform, told of each sale once.
    if (listensToSales(store)) {
      await noteSales(store, paid).catch((error) => console.error("telling about sales failed", store.handle, error));
    }
    // A membership moved from another platform, paid (or started on its trial): its invitation is kept now, whether or
    // not its member came back to the thanks page, so the link never opens a second membership, and a price taken off
    // sale since stays theirs alone (lib/move-members.ts; Claude 4 on #2690).
    {
      const handles = saleHandles(store);
      for (const row of paid) {
        const meta = row.metadata ?? {};
        const email = typeof row.customer_details?.email === "string" ? row.customer_details.email : typeof row.customer_email === "string" ? row.customer_email : "";
        if (meta.moved !== "yes" || !meta.product || !email || !handles.has(meta.store ?? "")) continue;
        await noteKept(store, email, meta.product).catch((error) => console.error("noting a moved membership kept failed", store.handle, error));
      }
    }
    const confirming = canConfirm(store);
    // Which confirmations already went: one exact answer per order, 0 or 1 (CX-123 rule 24, L6). Anything else is
    // unknown, and that order waits for the next run's whole reading rather than being sent on a guess.
    const marks = paid.length && confirming
      ? repliesFor(await redisPipeline(paid.map((row) => ["EXISTS", confirmationKey(row.id as string)])), paid.length)
      : [];
    for (let i = 0; confirming && i < paid.length && Date.now() < deadline; i += 1) {
      const mark = marks ? countOf(marks[i]) : null;
      // Unknown is said as failed (Claude 3 on #2714): past the confirmation window the order is not read again, so a
      // silent skip would be a confirmation never sent and never noticed.
      if (mark === null || mark > 1) {
        failOrder(paid[i].id as string);
        continue;
      }
      if (mark !== 0) continue;
      try {
        const outcome = await confirmPurchase(store, paid[i].id as string, paid[i]);
        if (outcome === "sent") counts.confirmed += 1;
        if (outcome === "failed") failOrder(paid[i].id as string);
      } catch (error) {
        // One order's confirmation that throws (a record that does not read) never ends the store's pass: the orders
        // behind it, the next pages, the library and the list go on (Claude 4, C4-2990). It is counted as failed, once,
        // and logged by the order, not the buyer. When it is tried again depends on where it threw: before its
        // "sending" mark was taken (a record that does not read), nothing is marked and the next run tries it; when
        // the mark was taken and letting it go failed too, the runs skip it until the mark expires
        // (SENDING_MARK_SECONDS in lib/purchase-email.ts, 15 minutes) and the first run after that tries it; after
        // the email went (a throw after sending), it is marked sent and never sent again.
        failOrder(paid[i].id as string);
        console.error("a paid order's confirmation was left for the next run", paid[i].id, describe(error));
      }
    }

    // Every buyer of an ordinary order finds this store in their library,
    // whether or not they reached the thanks page (lib/buyer-library.ts).
    {
      const handles = saleHandles(store);
      const buyers = paid.flatMap((row) => {
        const meta = row.metadata ?? {};
        const email = typeof row.customer_details?.email === "string" ? row.customer_details.email : "";
        return email && handles.has(meta.store ?? "") && meta.kind !== "tip" && deliveredIds(meta).length > 0 ? [email] : [];
      });
      // Never the demo store's, whose checkout takes any address (lib/house-store.ts).
      if (buyers.length && !isHouseStore(store)) {
        // A store made before stores had ids is given its own now.
        const sid = store.sid || (await ensureStoreId(storeRef(store)).catch(() => null))?.sid || "";
        await rememberBuyers(sid, buyers);
      }
    }
    // A buyer who never reached the thanks page is put on the list all the
    // same, with what they bought, and their sequences start (lib/buyer-list.ts).
    if (store.listId && paid.length && Date.now() < deadline) {
      const handles = saleHandles(store);
      const ordinary = paid.filter((row) => {
        const meta = row.metadata ?? {};
        return handles.has(meta.store ?? "") && meta.kind !== "tip" && deliveredIds(meta).length > 0;
      });
      const listed = await listedAlready(ordinary.map((row) => row.id as string));
      for (let i = 0; i < ordinary.length && Date.now() < deadline; i += 1) {
        if (listed[i] === true) continue;
        // Not known whether it is on the list (CX-123 rule 24, L7): nothing done on it this run, and the run says so.
        if (listed[i] === null) {
          failOrder(ordinary[i].id as string);
          continue;
        }
        const row = ordinary[i];
        const email = typeof row.customer_details?.email === "string" ? row.customer_details.email : typeof row.customer_email === "string" ? row.customer_email : "";
        if (!email) continue;
        // One order that throws here (its products not read) never holds back the orders behind it (C4-2990): nothing
        // marks it, so it is listed on the next run; it is counted as failed (once, with its confirmation), logged by
        // the order, not the buyer. The try's body is left unindented on purpose: #2719 rewrites those lines.
        try {
        const products = await listingsNamed(store, row.metadata);
        const outcome = await putOnList(store, {
          sessionId: row.id as string,
          email,
          news: row.metadata?.news === "yes",
          clicks: row.metadata?.news === "yes" && row.metadata?.clicks === "yes",
          created: typeof row.created === "number" ? row.created : Math.floor(Date.now() / 1000),
          products: products.map((p) => ({ id: p.id, title: p.title })),
        });
        if (outcome === "done") counts.listed += 1;
        // A claim or a write not known to have landed is said as failed (Codex G on #2719); a no-op or another run's work is not.
        else if (outcome === "failed") failOrder(row.id as string);
        } catch (error) {
          failOrder(row.id as string);
          console.error("a paid order was left off the list for the next run", row.id, describe(error));
        }
      }
    }
  });

  // The expired checkouts, walked the same way, for what an abandoned checkout starts: a reminder and the
  // workflows, and the order place it held given back (#3970, lib/order-admission.ts, releaseExpiredHolds). Only on a
  // store that has reminders or workflows, or whose orders are counted; open checkouts are never read, there is
  // nothing to do with them yet. Read back OPEN_HOURS, not a day: a checkout left at Stripe's default closes a day
  // after it opened, and still holds its place for the hour after that. Reminders and workflows keep to the day's.
  const holding = paidOrdersLimitFor(store, now) !== null;
  if (reminding || store.listId || holding) await walkDay(store, "expired", now - OPEN_HOURS * 3_600, deadline, counts, async (all) => {
    if (holding) await releaseExpiredHolds(store, all, saleHandles(store));
    const rows = all.filter((row) => typeof row.created === "number" && row.created >= since);
    if (reminding) {
      for (const row of rows) {
        if (Date.now() >= deadline) break;
        if (row.status !== "expired" || row.consent?.promotions !== "opt_in") continue;
        // One checkout whose reminder cannot be decided (an unknown reply,
        // CX-123 rule 24) is that checkout's failure only: the next buyer's
        // reminder, the workflows and the later pages still go (CX-116).
        const outcome = await remindAbandoned(store, row).catch((error) => {
          console.error("a checkout reminder could not be decided", store.handle, error);
          return "failed" as const;
        });
        if (outcome === "sent") counts.reminded += 1;
        if (outcome === "failed") counts.failed += 1;
      }
    }

    // Workflows that start on an abandoned checkout (lib/flows.ts, trigger
    // "abandoned"): only for a buyer who agreed on Stripe's page to hear from
    // the creator and who is on the creator's list, once per checkout, and
    // only for a store that has such a workflow switched on.
    if (store.listId && rows.some((row) => row.status === "expired" && row.consent?.promotions === "opt_in") && Date.now() < deadline) {
      await startAbandonedWorkflows(store, rows).catch((error) => console.error("starting abandoned-checkout workflows failed", store.handle, error));
    }
  });
  // A store with no open payment request left comes off their list (settleStoreList counts the open ones itself).
  if (requesting) await settleStoreList(store.sid).catch(() => undefined);
}

/**
 * Walks stores until the deadline or the end of the list, whichever comes
 * first, and remembers where it stopped.
 *
 * The place is the Redis cursor of the batch being read and how many stores
 * of that batch were done, so a run that stops half way through a batch
 * starts the next one at the store after the last it finished.
 */
export async function sweepCheckouts(deadline: number, taxPolicyValue: unknown = CURRENT_TAX_OBSERVATION_POLICY): Promise<SweepCounts> {
  const counts: SweepCounts = { stores: 0, confirmed: 0, reminded: 0, failed: 0, revoked: 0, unrated: 0, listed: 0 };
  if (!isRedisConfigured() || !platformKey()) return counts;
  const taxPass = { policy: taxPolicyValue, pagesLeft: MAX_PAGES_PER_STORE };

  const [saved] = await redisPipeline([["GET", CURSOR_KEY]]);
  const [savedCursor, savedDone] = typeof saved === "string" ? saved.split("|") : ["0", "0"];
  let cursor = /^\d+$/.test(savedCursor ?? "") ? savedCursor : "0";
  let skip = Number(savedDone) || 0;
  // The buyers' notices of canceled PayPal orders the sender refused, tried again once a run, for every store
  // (lib/paypal-sales.ts, retryCancelNotices): one ZRANGEBYSCORE, and a batch at most.
  await retryPayPalCancelNotices(deadline).catch((error) => console.error("trying canceled PayPal orders' notices again failed", error));
  // Pending affiliate links the stores' own listings no longer bring (past their checkout's day, a store this run does
  // not reach), first, inside the run's deadline (lib/affiliates.ts notePendingDue, owner's decision 6).
  counts.failed += await notePendingDue(Math.floor(Date.now() / 1000), deadline).catch((error: unknown) => {
    console.error("reading the pending affiliate links' list failed", describe(error));
    return 0;
  });
  // The stores with open payment requests, read once a run, after what does not need them. Not read, the run stops before its first store with its
  // place kept (#4729): read as "none", a store that only takes requests was passed over and the place moved on.
  const requesting = await storesWithRequests();
  // Redis's SCAN may hand back the same key on more than one page (and a store
  // moving between addresses is seen under both), so each store is swept at
  // most once a run: the job's per-store figures (PAYPAL_WATCH_RANGES and
  // NOT_A_COST.PAYPAL_WATCH_BATCH in tests/plan-cost-registry.ts) hold.
  const swept = new Set<string>();

  while (Date.now() < deadline) {
    const { stores, next } = await storesAfter(cursor);
    // Whose certificates' refund pass is due, read once for the batch (lib/certificate-refunds.ts; focal review of #3409, ALTO 2).
    const certificatesDue = await certificatePassesDue(stores.slice(skip));
    let done = 0;
    for (const store of stores) {
      if (done < skip) {
        done += 1;
        continue;
      }
      if (Date.now() >= deadline) break;
      const id = store.sid ? `sid:${store.sid}` : `handle:${store.handle}`;
      if (swept.has(id)) {
        done += 1;
        continue;
      }
      swept.add(id);
      const reviewed = Boolean(store.stripeAccountId) && (await storeHasReviews(store).catch(() => false));
      const asks = Boolean(store.sid) && requesting.has(store.sid);
      if (worthAsking(store, asks) || reviewed || store.paypalSeller || store.paypalPast) {
        counts.stores += 1;
        try {
          await sweepStore(store, counts, deadline, reviewed, asks, taxPass);
        } catch (error) {
          // One store's account refusing, or Stripe having a moment, does not
          // hold up everyone after it. It is reached again next time round.
          console.error("reading a store's checkouts failed", store.handle, error);
        }
      }
      // A certificate whose course's payment was given back is withdrawn (lib/certificate-refunds.ts; DONO-18), for a
      // store with a course whatever else it sells, on its turn. One failing never holds up the stores after it.
      if (mayHaveCertificates(store) && certificatesDue.has(store.statsId!) && Date.now() < deadline) {
        try {
          if (await takeCertificatePass(store)) counts.revoked += await withdrawRefundedCertificates(store, deadline);
        } catch (error) {
          console.error("reading a store's refunds for certificates failed", store.handle, error instanceof Error ? error.name : typeof error);
        }
      }
      done += 1;
    }
    if (done < stores.length) {
      await redisPipeline([["SET", CURSOR_KEY, `${cursor}|${done}`]]);
      return counts;
    }
    skip = 0;
    cursor = next;
    // The end of the list: the next run starts again from the top, rather
    // than this one reading the first stores twice in a row.
    if (next === "0") break;
  }
  await redisPipeline([["SET", CURSOR_KEY, `${cursor}|0`]]);
  return counts;
}

/**
 * Starts the workflows about an abandoned checkout, for each closed, unpaid
 * checkout of the last few hours whose buyer agreed to hear from the creator
 * on Stripe's own page. enroll() then also requires them to be on the
 * creator's list and still written to. Each checkout is handed on once.
 */
async function startAbandonedWorkflows(store: Store, rows: SessionRecord[]): Promise<void> {
  // Never the demo store's, whose checkout takes any address (lib/house-store.ts).
  if (!store.listId || isHouseStore(store)) return;
  const flows = (await readFlows(store.listId)).filter((f) => f.active && f.trigger === "abandoned");
  if (!flows.length) return;
  const handles = saleHandles(store);
  const now = Math.floor(Date.now() / 1000);
  for (const row of rows) {
    if (row.status !== "expired" || row.consent?.promotions !== "opt_in") continue;
    const meta = row.metadata ?? {};
    const closed = typeof row.expires_at === "number" ? row.expires_at : 0;
    if (!closed || now - closed > REMIND_WITHIN_SECONDS || closed > now) continue;
    if (!handles.has(meta.store ?? "") || !meta.product || !flows.some((f) => f.productId === meta.product)) continue;
    const email = typeof row.customer_details?.email === "string" ? row.customer_details.email : typeof row.customer_email === "string" ? row.customer_email : "";
    if (!email || typeof row.id !== "string") continue;
    // Handed on only on an exact OK (CX-123 rule 24, L6): taken by an earlier run, or unknown, starts nothing.
    const fresh = repliesFor(await redisPipeline([["SET", `nl:wf:abandoned:${row.id}`, "1", "NX", "EX", 2 * 86_400]]), 1);
    if (!fresh || fresh[0] !== "OK") continue;
    await enroll(store, email, { joined: false, abandoned: meta.product });
  }
}
