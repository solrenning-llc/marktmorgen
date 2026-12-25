/**
 * Where a paid store's new orders stop: at its plan's figure for the month
 * (lib/order-rules.ts, paidOrdersLimitFor). Added 17 October 2026, when
 * orders past a plan stopped being sold at a price that did not keep the
 * owner's 60% after tax.
 *
 * An order is counted once its confirmation goes out (lib/orders.ts), which
 * is after the buyer has paid on Stripe's page: up to a day after the
 * checkout was opened. A check of the count alone at the door would let
 * every checkout still open become an order past the figure. So each
 * checkout that may become an order is admitted here first, atomically, and
 * held for the day it may still be paid in:
 *
 *   nl:orders:n:<folder>:<month>   orders counted this month (lib/orders.ts)
 *   nl:orders:open:<folder>        hour -> checkouts admitted in that hour, the last 25 hours
 *
 * A checkout is admitted only while the month's orders and the checkouts
 * held from the last day, with this one, stay within the figure, and (since
 * 18 October 2026) while the store's data room has space for the records
 * every one of those open checkouts would leave (lib/store-data-rules.ts,
 * orderDataBytes, the most each of them can take): an order's records are written whatever happens once it
 * is paid, so their room is held here, before anybody pays. When its
 * order is counted, its hour gives it back (settleAdmitted), so a busy day
 * is not counted twice. A checkout nobody pays gives its place back when
 * Stripe closes it unpaid and the five-minute sweep reads it closed
 * (releaseExpiredHolds, #3970; only a checkout recorded by holdCheckout), and falls out of the window by itself after
 * a day in any case. And while the store looks full only because of
 * checkouts left unpaid, the next buyer's admission closes the ones opened
 * over half an hour before, at Stripe, and takes one of their places
 * (closeAbandoned, #3970). What a month counts can therefore never pass the
 * figure through a checkout opened here; a buyer who is already paying is
 * never refused, because the refusal happens before Stripe's page opens.
 *
 * Unknown is not zero: when the counts cannot be read, nothing is admitted,
 * and the buyer is told the payment page could not be opened, with nothing
 * charged. A store in its free trial or with no plan is not counted here;
 * its paid orders stay what they were (docs/funded-exposure-review.md).
 *
 * scripts/test_order_admission_redis.py runs the scripts on a real Redis.
 */
import { allowanceWindow } from "@/lib/allowance-window";
import { refreshPeriodOnce } from "@/lib/billing-sync";
import { reservePaidResourceWindow } from "@/lib/contract-resource-window";
import { admitNonPaying } from "@/lib/free-pool";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { letGoAbandoned, takePlace } from "@/lib/paypal-places";
import { type Store, saleHandles, storeFolder, storeRef } from "@/lib/store";
import { onAccount } from "@/lib/stripe-account";
import { paidOrdersLimitFor } from "@/lib/order-rules";
import { dataKey } from "@/lib/store-data";
import { dataRoomFor, orderDataBytes, MAX_ORDER_ITEMS } from "@/lib/store-data-rules";
import { shareBps } from "@/lib/platform-share";

/** Hours a checkout is held for: Stripe keeps a checkout open for a day at most, and one more for the hour it was opened in. */
export const OPEN_HOURS = 25;

/** How long a checkout may stay unpaid before a store with no place left closes it for the next buyer (closeAbandoned). */
export const ABANDONED_SECONDS = 30 * 60;
/** The most checkouts one admission closes, and how often a store's admissions may do it. */
export const ABANDONED_CLOSED_MOST = 20;
export const ABANDONED_EVERY_SECONDS = 60;
/** Pages of a hundred open checkouts read for them at the most: others on the account (tips, the creator's own) may come first. */
export const ABANDONED_PAGES = 5;

/**
 * KEYS[1] the month's count, KEYS[2] the store's open hours, KEYS[3] the
 * store's data room (lib/store-data.ts), KEYS[4] the bytes the open hours
 * hold for it.
 * ARGV: limit, n, this hour, the oldest hour kept, seconds to keep the hours,
 * the data room in bytes, the most this checkout's orders can leave.
 * Answers 1 when admitted (and held), 0 when the figure would be passed, 2
 * when the data room would be.
 */
export const ADMIT_ORDERS = `-- marktmorgen:order-admission:v3
local limit = tonumber(ARGV[1])
local n = tonumber(ARGV[2])
local hour = tonumber(ARGV[3])
local oldest = tonumber(ARGV[4])
local room = tonumber(ARGV[6])
local bytes = tonumber(ARGV[7])
if not limit or not n or not hour or not oldest or not room or not bytes or n < 1 or bytes < 0 then return -1 end
local used = tonumber(redis.call('HGET', KEYS[3], '#') or '0')
if not used then return -1 end
local raw = redis.call('GET', KEYS[1])
local counted = 0
if raw then
  counted = tonumber(raw)
  if not counted then return -1 end
end
local function held(key)
  local fields = redis.call('HGETALL', key)
  local sum = 0
  for i = 1, #fields, 2 do
    local at = tonumber(fields[i])
    local v = tonumber(fields[i + 1]) or 0
    if not at or at < oldest or v <= 0 then
      redis.call('HDEL', key, fields[i])
    else
      sum = sum + v
    end
  end
  return sum
end
local open = held(KEYS[2])
local holding = held(KEYS[4])
if counted + open + n > limit then return 0 end
if used + holding + bytes > room then return 2 end
redis.call('HINCRBY', KEYS[2], tostring(hour), n)
redis.call('HINCRBY', KEYS[4], tostring(hour), bytes)
redis.call('EXPIRE', KEYS[2], tonumber(ARGV[5]))
redis.call('EXPIRE', KEYS[4], tonumber(ARGV[5]))
return 1`;

/**
 * KEYS[1] the store's open hours, KEYS[2] the bytes they hold; ARGV: the
 * hour a checkout was admitted in, how many orders and how many bytes it
 * gives back. Gives them back, never below nothing.
 */
export const SETTLE_ADMITTED = `-- marktmorgen:order-admission-settle:v2
local field = tostring(ARGV[1])
local n = tonumber(ARGV[2])
local bytes = tonumber(ARGV[3])
if not n or n < 1 or not bytes or bytes < 0 then return 0 end
local held = tonumber(redis.call('HGET', KEYS[1], field) or '0') or 0
if held <= 0 then return 0 end
if held <= n then
  redis.call('HDEL', KEYS[1], field)
else
  redis.call('HINCRBY', KEYS[1], field, -n)
end
local kept = tonumber(redis.call('HGET', KEYS[2], field) or '0') or 0
if kept <= bytes then
  redis.call('HDEL', KEYS[2], field)
else
  redis.call('HINCRBY', KEYS[2], field, -bytes)
end
return 1`;

const countKey = (folder: string, month: string) => `nl:orders:n:${folder}:${month}`;
const openKey = (folder: string) => `nl:orders:open:${folder}`;
const heldKey = (folder: string) => `nl:orders:open:${folder}:b`;
const hourOf = (now: number) => Math.floor(now / 3_600_000);
/** Orders paid while their paying store's billing window was unknown, by its folder, until the window is known (rule 30). */
const pendingKey = (folder: string) => `nl:orders:pending:${folder}`;
/** As long as a window's count is kept (lib/orders.ts, KEEP_SECONDS). */
const COUNT_KEEP_SECONDS = 400 * 86_400;

/**
 * Where one paid order of a paying store whose billing window is unknown is
 * held (lib/orders.ts, countOrder, which marks and holds it in one step):
 * never counted in the calendar month, which the admission below never reads
 * for it, but kept to be counted in the window once it is known
 * (countHeldOrders), as long as a window's count (lib/orders.ts, KEEP_SECONDS).
 */
export const heldOrdersKey = (folder: string) => pendingKey(folder);

/**
 * KEYS[1] the orders held while the window was unknown, KEYS[2] the window's
 * count; ARGV[1] seconds to keep the count. Moves the held orders into the
 * count in one step, so no admission can read the count while they are in
 * neither key (Claude 4 on #3150). Answers how many it moved (0 when none was
 * held), or -1, with nothing written, when either key is not a whole count or
 * the keep is not a number. Nothing is written before both are read and known
 * to be counts, because Redis keeps a script's earlier writes when a later
 * command fails: an INCRBY refused after the held orders were taken would lose
 * them. Both stay under 16 digits, so INCRBY cannot overflow.
 */
export const MOVE_HELD_ORDERS = `-- marktmorgen:orders-held-move:v1
local function whole(raw)
  if #raw > 15 then return nil end
  if raw ~= '0' and not string.match(raw, '^%-?[1-9]%d*$') then return nil end
  return tonumber(raw)
end
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local n = whole(raw)
if not n or n < 0 then return -1 end
local have = redis.call('GET', KEYS[2])
if have and not whole(have) then return -1 end
local keep = tonumber(ARGV[1])
if not keep or keep < 1 then return -1 end
redis.call('DEL', KEYS[1])
if n == 0 then return 0 end
redis.call('INCRBY', KEYS[2], n)
redis.call('EXPIRE', KEYS[2], keep)
return n`;

/**
 * Counts in a known window the orders held while it was unknown, and answers
 * how many, in one atomic step (MOVE_HELD_ORDERS). Throws when the reply is
 * not exactly a count from zero up (rule 24): nothing may then be admitted on
 * a count that may be short of them. A lost reply never loses them and never
 * counts them twice: the script ran whole or not at all, so they are either in
 * the window already or still held for the next reading, and nothing here
 * writes them again. A held key that is not a count is kept, never dropped:
 * unknown is not zero, so admissions stay refused, as ADMIT_ORDERS refuses on
 * an unreadable month's count.
 */
export async function countHeldOrders(folder: string, window: string): Promise<number> {
  const reply: unknown = await redisPipeline([["EVAL", MOVE_HELD_ORDERS, 2, pendingKey(folder), countKey(folder, window), COUNT_KEEP_SECONDS]]);
  const [answer] = repliesFor(reply, 1) ?? [undefined];
  if (answer === -1) throw new Error("the orders held for an unknown window, or the window's count, could not be read; nothing was moved");
  const moved = countOf(answer);
  if (moved === null) throw new UnknownReplyError("the orders held for an unknown window");
  return moved;
}

/**
 * The orders counted in a store's window, read exactly (rule 24) for a screen that says the figure: null when the
 * count cannot be read (no Redis, a lost or malformed reply, text INCRBY never writes), 0 only for a count never
 * made. lib/orders.ts ordersIn answers 0 for an unread count; a page that read it said "0 orders counted" and
 * never that new orders were paused. Deciding stays with ADMIT_ORDERS, which refuses on an unread count.
 */
export async function ordersCountedExact(folder: string, window: string): Promise<number | null> {
  if (!folder || !window || !isRedisConfigured()) return null;
  try {
    const [raw] = repliesFor(await redisPipeline([["GET", countKey(folder, window)]]), 1) ?? [undefined];
    if (raw === null) return 0;
    if (typeof raw === "string") return /^(0|[1-9][0-9]*)$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
    return countOf(raw);
  } catch {
    return null;
  }
}

/** What a checkout carries so its order can give its hour back: the hour, as metadata. */
export const ADMITTED_FIELD = "mm_admit";

export type Admission = { ok: true; hour: number | null } | { ok: false; reason: "paused" | "unavailable" };

type ConfirmationAdmission = { hour: number | null; bytes: number; window: string; windowEnd: number; captured: number; share: number; owner: string; folder: string | null; accountId: string | null; reference?: string };
const confirmationAdmissions = new WeakMap<object, ConfirmationAdmission>();
/** What each admission holds: its orders, and the products each hands over (holdCheckout writes it down). */
const admittedFor = new WeakMap<object, { n: number; items: number }>();

function confirmationEvidence(store: Store, window: { id: string; start: number; end: number } | null, hour: number | null, folder: string | null, n: number, items: number, now: number): ConfirmationAdmission | null {
  try {
    if (n !== 1 || !window || !Number.isSafeInteger(now) || now<=0 || now<window.start || now>=window.end || !Number.isSafeInteger(items) || items<1 || items>MAX_ORDER_ITEMS) return null;
    const source: Record<string,unknown> = Object.create(null);
    for (const key of ["shared","subscriptionActive","trialEnds","tier"]) {
      const d=Object.getOwnPropertyDescriptor(store,key);
      if (!d || !("value" in d)) return null;
      source[key]=d.value;
    }
    if (typeof source.shared!=="boolean" || typeof source.subscriptionActive!=="boolean" || !Number.isSafeInteger(source.trialEnds) ||
        Number(source.trialEnds)<0 || typeof source.tier!=="string" || !["creator","pro","scale"].includes(source.tier)) return null;
    const share=shareBps(source as unknown as Store,now/1000),owner=storeRef(store).toLowerCase();
    if (!owner || owner.length>320 || !Number.isSafeInteger(share) || share<0 || share>10_000) return null;
    const account=Object.getOwnPropertyDescriptor(store,"stripeAccountId");
    if(account && (!("value" in account) || (account.value!==null && (typeof account.value!=="string" || !/^acct_[A-Za-z0-9]{6,128}$/.test(account.value))))) return null;
    return {hour,bytes:orderDataBytes(items),window:window.id,windowEnd:window.end,captured:now,share,owner,folder,accountId:account?.value??null};
  } catch { return null; }
}

/** Capture only from this checkout's acknowledged admission, before exposing
 * its payment page. This must be the actual returned object in this process:
 * an old metadata hour or reconstructed success cannot establish evidence.
 * One admission can bind only one checkout. Group-place admissions need their
 * own per-place protocol and are intentionally not admitted by this hook.
 */
export function orderConfirmationAdmission(store: Store, admission: Admission, reference: string, accountId?: string): ConfirmationAdmission | null {
  try {
    const evidence=confirmationAdmissions.get(admission);
    if (!evidence || evidence.owner!==storeRef(store).toLowerCase() || (accountId!==undefined && evidence.accountId!==accountId) ||
      (evidence.reference!==undefined && evidence.reference!==reference)) return null;
    evidence.reference=reference;
    return {...evidence};
  } catch { return null; }
}

/** The original aggregate hour is never replaced with the worker's hour. */
export function orderConfirmationHoldKeys(folder: string): [string, string] {
  return [openKey(folder), heldKey(folder)];
}

/**
 * Admits `n` orders for a store before a checkout opens (one for a checkout,
 * one plus its places for a purchase made for several people), each handing
 * over at the most `items` products (a bundle's each: lib/store-data-rules.ts,
 * itemsHandedOver). `hour` is null where the store is not counted here;
 * otherwise it goes on the checkout, as ADMITTED_FIELD, and back to
 * settleAdmitted with its order.
 */
export async function admitOrders(given: Store, n = 1, now = Date.now(), items = 1): Promise<Admission> {
  // A store that pays but whose billing month the record lacks (a trial just turned into its first paid month) has
  // it read from Stripe here, once per store at a time (lib/billing-sync.ts, refreshPeriodOnce); still unknown, refused below.
  const store = allowanceWindow(given, now) ? given : await refreshPeriodOnce(given, now);
  const limit = paidOrdersLimitFor(store, now / 1000);
  if (limit === null) {
    const result: Admission={ok:true,hour:null};
    try {
      const evidence=confirmationEvidence(store,allowanceWindow(store,now),null,null,n,items,now);
      if(evidence) confirmationAdmissions.set(result,evidence);
    } catch { /* Capturing evidence must not change this legacy admission. */ }
    return result;
  }
  // A store in its free trial holds one of the month's places for stores that pay nothing (lib/free-pool-rules.ts).
  if (!(await admitNonPaying(store, now))) return { ok: false, reason: "paused" };
  if (!Number.isSafeInteger(n) || n < 1) return { ok: false, reason: "unavailable" };
  if (!isRedisConfigured()) return { ok: false, reason: "unavailable" };
  // Counted in the store's billing month (lib/allowance-window.ts); none known, none admitted.
  const window = allowanceWindow(store, now);
  if (!window) return { ok: false, reason: "unavailable" };
  // A paid contract must cover this resource month before capacity is held or a buyer can pay.
  // Settlement below remains available for checkouts already paid.
  if (store.period?.funded === true && !(await reservePaidResourceWindow(store))) return { ok: false, reason: "unavailable" };
  try {
    const folder = await storeFolder(storeRef(store));
    const room = dataKey(store);
    if (!room) return { ok: false, reason: "unavailable" };
    // Orders paid while this window was unknown are in it before it is read (rule 30).
    await countHeldOrders(folder, window.id);
    const hour = hourOf(now);
    const evidence=confirmationEvidence(store,window,hour,folder,n,items,now);
    const admit = async (): Promise<unknown> => {
      const reply: unknown = await redisPipeline([
        ["EVAL", ADMIT_ORDERS, 4, countKey(folder, window.id), openKey(folder), room, heldKey(folder), limit, n, hour, hour - (OPEN_HOURS - 1), (OPEN_HOURS + 1) * 3_600, dataRoomFor(store, now / 1000), n * orderDataBytes(items)],
      ]);
      // SET-like effects may already have committed: inspect one own numeric
      // acknowledgement without coercion, iteration or releasing uncertain holds.
      if (!Array.isArray(reply)) return undefined;
      const length = Object.getOwnPropertyDescriptor(reply, "length");
      if (!length || !Object.hasOwn(length, "value") || length.value !== 1) return undefined;
      const own = Object.getOwnPropertyDescriptor(reply, "0");
      return own && Object.hasOwn(own, "value") ? own.value : undefined;
    };
    let answer = await admit();
    // Full: the places of checkouts nobody is paying any more are taken back, and this buyer is asked for again after each lot.
    // Only where that can be enough: orders already paid, or a data room already used, leave no place to take back.
    const needs = { count: countKey(folder, window.id), orders: limit - n, room, bytes: dataRoomFor(store, now / 1000) - n * orderDataBytes(items) };
    if (isFull(answer)) answer = await closeAbandoned(store, folder, needs, now, answer, admit);
    if (answer === 1) {
      const result: Admission={ok:true,hour};
      admittedFor.set(result,{n,items});
      if(evidence) confirmationAdmissions.set(result,evidence);
      return result;
    }
    // The figure is reached, or the data room has no space for this order's records: either way the store rests.
    if (isFull(answer)) return { ok: false, reason: "paused" };
    return { ok: false, reason: "unavailable" };
  } catch (error) {
    console.error("could not admit an order", error);
    return { ok: false, reason: "unavailable" };
  }
}

/**
 * Gives back what a checkout held, once its order is counted (or covered by
 * its share): its place in the figure and what an order of `items` products
 * leaves, which its order has now taken from the room itself. Never throws.
 */
export async function settleAdmitted(store: Store, hour: unknown, n = 1, items = 1): Promise<void> {
  const at = typeof hour === "number" ? hour : typeof hour === "string" && /^\d{1,9}$/.test(hour) ? Number(hour) : NaN;
  if (!Number.isSafeInteger(at) || !isRedisConfigured()) return;
  try {
    const folder = await storeFolder(storeRef(store));
    await redisPipeline([["EVAL", SETTLE_ADMITTED, 2, openKey(folder), heldKey(folder), String(at), n, n * orderDataBytes(items)]]);
  } catch (error) {
    console.error("could not settle an admitted order", error);
  }
}

/**
 * Our own record that a checkout we opened holds a place (#3970; review of #4232, Claude 2 cloud B's MEDIUM):
 * `<hour>|<store sid>|<orders>|<products each>`, written by the checkout that opened it right after Stripe answers with its id
 * (holdCheckout), and taken by the sweep with GETDEL only once it has read as matching (releaseExpiredHolds). A Checkout
 * Session's metadata is the creator's to write on their own account, so a closed one with our hour copied into
 * it, but no record of ours, gives nothing back: it can never lower the figure below what was admitted (the
 * plan's limit is a cost ceiling, MR). Taken once, so a page read again never gives a place back twice. Kept
 * until the checkout's hour has left the window (OPEN_HOURS), after which there is nothing of it to give back.
 */
const holdMarkKey = (session: string) => `nl:orders:held:${session}`;
const CHECKOUT_SESSION = /^cs_(?:test|live)_[A-Za-z0-9]{10,200}$/;
const holdMark = (hour: number, store: Store, { n, items }: { n: number; items: number }) => `${hour}|${store.sid}|${n}|${items}`;
/** What the record says this store's checkout of that hour holds, or null when it is not of them. One written before it said how much ("hour|sid") holds the least: one order of one product. */
const heldBy = (mark: unknown, hour: number, store: Store): { n: number; items: number } | null => {
  const read = typeof mark === "string" ? /^(\d{1,9})\|([^|]+)(?:\|([1-9]\d{0,3})\|([1-9]\d{0,3}))?$/.exec(mark) : null;
  return read && Number(read[1]) === hour && read[2] === store.sid ? { n: Number(read[3] ?? 1), items: Number(read[4] ?? 1) } : null;
};
const holdSeconds = (hour: number, nowSeconds: number) => Math.max(60, (hour + OPEN_HOURS + 1) * 3_600 - nowSeconds);

/**
 * Records that the checkout Stripe just opened as `session` holds the place `admitted` took (holdCheckout): one SET
 * with its expiry. Without it the place is never given back early, only when its hour leaves the window, as before
 * #3970; so a failure here only keeps a place held, never frees one. Never throws.
 */
export async function holdCheckout(store: Store, session: unknown, admitted: Admission, now = Date.now()): Promise<void> {
  if (!admitted.ok || admitted.hour === null || typeof session !== "string" || !CHECKOUT_SESSION.test(session) || !store.sid) return;
  try {
    if (!isRedisConfigured()) return;
    await redisPipeline([["SET", holdMarkKey(session), holdMark(admitted.hour, store, admittedFor.get(admitted) ?? { n: 1, items: 1 }), "EX", holdSeconds(admitted.hour, Math.floor(now / 1000))]]);
  } catch (error) {
    console.error("a checkout's held place could not be recorded; it stays held until its hour leaves the window", error);
  }
}

/**
 * Gives back, once its order is counted, the place a paid Checkout Session's checkout held (confirmPurchase).
 *
 * A session Stripe made from an expired one's recovery link (`recovered_from`; opened with recovery on,
 * lib/recovery-setting.ts) carries the original's metadata, so the same mm_admit hour, but it never held a place of
 * its own: the place is the original's. That place may already have been given back when the original closed unpaid
 * (releaseExpiredHolds), and giving the hour back again would take another live checkout's place, so the store would
 * admit one order over the plan's limit (review of #4232, Claude 4 cloud X, MEDIUM). So a copy gives the place back
 * only by taking the original's own record of it (GETDEL, the same record the sweep takes): whichever of the two
 * takes it gives the place back, once. Without that record (already given back, never recorded, or a reply that does
 * not read) the copy gives nothing, and a place still held is kept until its hour leaves the window, never freed
 * twice. Any other session gives its hour back as before. Never throws.
 */
export async function settlePaidCheckout(store: Store, session: { metadata?: Record<string, string> | null; recovered_from?: unknown }, items = 1): Promise<void> {
  const meta = session.metadata && typeof session.metadata === "object" ? session.metadata : null;
  const hour = meta && Object.hasOwn(meta, ADMITTED_FIELD) ? meta[ADMITTED_FIELD] : undefined;
  if (session.recovered_from === undefined || session.recovered_from === null) return settleAdmitted(store, hour, 1, items);
  const original = session.recovered_from;
  if (typeof original !== "string" || !CHECKOUT_SESSION.test(original) || typeof hour !== "string" || !/^\d{1,9}$/.test(hour) || !store.sid) return;
  try {
    if (!isRedisConfigured()) return;
    const [taken] = repliesFor(await redisPipeline([["GETDEL", holdMarkKey(original)]]), 1) ?? [undefined];
    // All it held: a purchase for several held a place each, and its copy admits each of them anew when it is taken.
    const holds = heldBy(taken, Number(hour), store);
    if (holds) await settleAdmitted(store, hour, holds.n, holds.items);
  } catch (error) {
    console.error("a recovered checkout's place could not be given back; it stays held until its hour leaves the window", error);
  }
}

/**
 * Gives back, once a booked call's orders are counted, the places its checkout held (lib/calls.ts, confirmBooking), by
 * taking our own record of them (holdCheckout; GETDEL). So it happens once, however often the booking is confirmed, and
 * whether or not the sweep read the checkout first. Without that record (never written, or a reply that does not read)
 * the places stay held until their hour leaves the window, never given back twice. Never throws.
 */
export async function settleHeldCheckout(store: Store, session: string): Promise<void> {
  if (!CHECKOUT_SESSION.test(session) || !store.sid || !isRedisConfigured()) return;
  try {
    const [taken] = repliesFor(await redisPipeline([["GETDEL", holdMarkKey(session)]]), 1) ?? [undefined];
    const hour = typeof taken === "string" ? taken.split("|", 1)[0] : "";
    const holds = heldBy(taken, Number(hour), store);
    if (holds) await settleAdmitted(store, hour, holds.n, holds.items);
  } catch (error) {
    console.error("a booked call's held places could not be given back; they stay held until their hour leaves the window", error);
  }
}

/** Gives back, once a paid PayPal order is counted, the place it held (lib/paypal-places.ts): once, however often it is handed over. Never throws. */
export async function settlePayPalOrder(store: Store, order: string): Promise<void> {
  if (!store.statsId) return;
  try {
    const hour = await takePlace(store.statsId, order);
    if (hour !== null) await settleAdmitted(store, hour);
  } catch (error) {
    console.error("a paid PayPal order's place could not be given back; it stays held until its hour leaves the window", error);
  }
}

/** What releaseExpiredHolds reads of one Checkout Session, as Stripe lists it on the creator's own account. */
export type ClosedCheckout = { id?: unknown; status?: unknown; payment_status?: unknown; metadata?: Record<string, string> | null };

/**
 * Gives back the place a checkout held when Stripe closed it unpaid (#3970, decision ALL-160: a place held by an
 * unpaid checkout is released when that checkout expires, never kept past it; a paid one is never released here).
 * `rows` are the store's checkouts as its own Stripe account lists them with `status=expired` (the five-minute
 * sweep, lib/checkout-sweep.ts; there is no incoming Stripe webhook), `handles` the store's own handles.
 *
 * Only a checkout we recorded as holding a place in this store at that hour (holdCheckout) gives one back, and
 * only once: its record is taken (GETDEL), so a forged or edited session, another store's or one read again
 * gives nothing. Gives back what that record says the checkout held (a purchase for several people holds a place for
 * each, a bundle the room of each of its products), never more. A lost reply leaves the place held until its hour leaves the window,
 * never given back twice. An answer that does not read gives nothing back. A checkout whose hour has left the
 * window costs no command.
 *
 * Commands: one MGET a call when any row names an hour still in the window, then for each checkout whose record
 * matches one GETDEL and, when it was taken, one EVAL of SETTLE_ADMITTED; a taken record is gone, so
 * each checkout costs those two once. Answers how many places were given back. Never throws.
 */
export async function releaseExpiredHolds(store: Store, rows: readonly ClosedCheckout[], handles: ReadonlySet<string>, now = Date.now()): Promise<number> {
  try {
    if (!isRedisConfigured() || !store.sid) return 0;
    const current = hourOf(now);
    const due: { id: string; hour: number }[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (!row || typeof row.id !== "string" || !CHECKOUT_SESSION.test(row.id) || seen.has(row.id)) continue;
      if (row.status !== "expired" || row.payment_status === "paid") continue;
      const meta = row.metadata;
      if (!meta || typeof meta !== "object") continue;
      const owner = Object.hasOwn(meta, "store") ? meta.store : undefined;
      const raw = Object.hasOwn(meta, ADMITTED_FIELD) ? meta[ADMITTED_FIELD] : undefined;
      if (typeof owner !== "string" || !handles.has(owner) || typeof raw !== "string" || !/^\d{1,9}$/.test(raw)) continue;
      const hour = Number(raw);
      // Its hour already left the window (ADMIT_ORDERS no longer counts it), or is not a past hour: nothing to give.
      if (hour < current - (OPEN_HOURS - 1) || hour > current) continue;
      seen.add(row.id);
      due.push({ id: row.id, hour });
    }
    if (!due.length) return 0;
    const [marks] = repliesFor(await redisPipeline([["MGET", ...due.map((row) => holdMarkKey(row.id))]]), 1) ?? [undefined];
    const read = Array.isArray(marks) && marks.length === due.length && marks.every((mark) => mark === null || typeof mark === "string") ? (marks as (string | null)[]) : null;
    if (!read) return 0;
    const ours = due.filter((row, i) => heldBy(read[i], row.hour, store));
    if (!ours.length) return 0;
    // GETDEL: whoever takes the record gives the place back, so two sweeps reading the same page give it once.
    const taken = repliesFor(await redisPipeline(ours.map((row) => ["GETDEL", holdMarkKey(row.id)])), ours.length);
    if (!taken) return 0;
    const giving = ours.flatMap((row, i) => {
      const holds = heldBy(taken[i], row.hour, store);
      return holds ? [{ ...row, ...holds }] : [];
    });
    if (!giving.length) return 0;
    const folder = await storeFolder(storeRef(store));
    const given = repliesFor(
      await redisPipeline(giving.map((row) => ["EVAL", SETTLE_ADMITTED, 2, openKey(folder), heldKey(folder), String(row.hour), row.n, row.n * orderDataBytes(row.items)])),
      giving.length,
    );
    return given ? given.filter((answer) => answer === 1).length : 0;
  } catch (error) {
    console.error("could not give back the places of checkouts that closed unpaid", error);
    return 0;
  }
}

/** Whether a paid store's new orders are paused right now, for the studio: the month's orders at the figure. */
export async function ordersPaused(store: Store, counted: number, now = Date.now()): Promise<boolean> {
  const limit = paidOrdersLimitFor(store, now / 1000);
  return limit !== null && counted >= limit;
}

/** Thrown by a checkout that was not admitted; the route turns it into the buyer's notice. */
export class OrdersPausedError extends Error {
  constructor(readonly reason: "paused" | "unavailable") {
    super(reason === "paused" ? "This store is not taking new orders right now" : "Orders could not be counted");
    this.name = "OrdersPausedError";
  }
}

/** An admission's answer that found no place: the month's figure (0) or the data room (2) is full. */
const isFull = (answer: unknown) => answer === 0 || answer === 2;

const closingKey = (folder: string) => `nl:orders:closing:${folder}`;

/** Lets go of PayPal orders of a full store left unpaid since `before`, and gives their places back; how many. A failure gives none and is logged. */
async function closeAbandonedPayPal(statsId: string, folder: string, before: number, now: number): Promise<number> {
  try {
    const hours = await letGoAbandoned(statsId, (hourOf(now) - (OPEN_HOURS - 1)) * 3_600, before, ABANDONED_CLOSED_MOST);
    if (hours.length) await redisPipeline(hours.map((hour) => ["EVAL", SETTLE_ADMITTED, 2, openKey(folder), heldKey(folder), String(hour), 1, orderDataBytes(1)]));
    return hours.length;
  } catch (error) {
    console.error("a full store's unpaid PayPal orders could not be let go of; their places stay held", error);
    return 0;
  }
}

/**
 * Closes, at Stripe, checkouts of a store that were opened over ABANDONED_SECONDS ago and are still unpaid, and gives
 * their places back (#3970): somebody opening checkouts and leaving them could fill a small plan's figure in minutes,
 * and every buyer was turned away until they closed by themselves, a day later. Asked only by an admission that found
 * no place, so a store with room never closes a checkout, whatever its age; and only when the orders already paid
 * (`needs.count`, at most `needs.orders`) and the data room already used (`needs.room`, at most `needs.bytes`) would
 * leave one for this buyer, so no checkout is closed for nothing.
 *
 * A place given back here is as free as one Stripe closed by itself. Stripe closes only a checkout that is still open, answers with it closed, and
 * nobody can pay it from then on; one being paid at that moment is refused, and keeps its place. Only a checkout
 * recorded as holding a place in this store is closed (holdCheckout), and its place is given back by the same step as
 * one Stripe closed by itself (releaseExpiredHolds), once. With the creator's reminder on (lib/recovery-setting.ts),
 * a checkout closed here has a link that opens a copy of it, as one closed by itself has; a copy holds no place, here
 * or there.
 *
 * Commands: an HVALS, a GET and an HGET an admission with no place, and a SET NX when closing could make one; then, at
 * most once in ABANDONED_EVERY_SECONDS a store, one MGET a page (at most ABANDONED_PAGES, opened last before that), and
 * releaseExpiredHolds for at most ABANDONED_CLOSED_MOST (an MGET more), and at most two more admissions.
 * `admit` asks for this buyer again: once PayPal's places came back, so that Stripe is asked only when those were not
 * enough, and once Stripe's did. Answers what the last asking answered: `full`, the first one's, when no place came
 * back, and undefined when it is not known. Never throws.
 */
async function closeAbandoned(store: Store, folder: string, needs: { count: string; orders: number; room: string; bytes: number }, now: number, full: unknown, admit: () => Promise<unknown>): Promise<unknown> {
  let answer = full;
  // An asking that fails may still have taken the place: said as not known, never as full.
  const again = () => admit().catch((error: unknown) => void console.error("could not admit an order", error));
  try {
    const account = store.stripeAccountId;
    if ((!account && !store.statsId) || !store.sid) return answer;
    const [held, paid, used] = repliesFor(await redisPipeline([["HVALS", openKey(folder)], ["GET", needs.count], ["HGET", needs.room, "#"]]), 3) ?? [];
    if (!Array.isArray(held) || !held.length) return answer;
    // Counts as the admission itself reads them (ADMIT_ORDERS): none written is none, and one that does not read closes nothing.
    const read = (value: unknown) => (value === null ? 0 : typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : NaN);
    if (!(read(paid) <= needs.orders) || !(read(used) <= needs.bytes)) return answer;
    // The minute's turn is not spent on a buyer whom the orders paid or the data kept already leave no place for.
    const [turn] = repliesFor(await redisPipeline([["SET", closingKey(folder), "1", "NX", "EX", ABANDONED_EVERY_SECONDS]]), 1) ?? [];
    if (turn !== "OK") return answer;
    const before = Math.floor(now / 1000) - ABANDONED_SECONDS;
    // PayPal orders nobody came back for first: they are closed here, with nothing asked of PayPal (lib/paypal-places.ts).
    if (store.statsId && (await closeAbandonedPayPal(store.statsId, folder, before, now)) > 0) answer = await again();
    if (!isFull(answer) || !account) return answer;
    const handles = saleHandles(store);
    // Newest first, as Stripe lists them; read on only while too few of ours were found among the others on the account.
    let ours: string[] = [];
    let after = "";
    for (let pages = 0; pages < ABANDONED_PAGES && ours.length < ABANDONED_CLOSED_MOST; pages += 1) {
      const page = await onAccount("GET", account, `/checkout/sessions?status=open&limit=100&created[lte]=${before}${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`);
      const rows = Array.isArray(page.data) ? (page.data as (ClosedCheckout & { created?: unknown })[]) : [];
      const open = rows.filter(
        (row) => row && row.status === "open" && typeof row.id === "string" && CHECKOUT_SESSION.test(row.id) && typeof row.created === "number" && row.created <= before && typeof row.metadata?.store === "string" && handles.has(row.metadata.store)
          // An invitation to move a membership or to come back keeps its one checkout's address and gives it again to
          // whoever opens the invitation (lib/move-members.ts, lib/winback-send.ts): closed here, it would open nothing.
          && !Object.hasOwn(row.metadata, "moved") && !Object.hasOwn(row.metadata, "winback"),
      );
      if (open.length) {
        const [marks] = repliesFor(await redisPipeline([["MGET", ...open.map((row) => holdMarkKey(row.id as string))]]), 1) ?? [];
        if (!Array.isArray(marks)) return answer;
        ours.push(...open.filter((row, i) => heldBy(marks[i], Number(row.metadata?.[ADMITTED_FIELD]), store)).map((row) => row.id as string));
      }
      const last = rows[rows.length - 1]?.id;
      if (page.has_more !== true || typeof last !== "string" || !last) break;
      after = last;
    }
    // The oldest of those found: the least likely to be somebody still typing a card number.
    ours = ours.reverse().slice(0, ABANDONED_CLOSED_MOST);
    const closed = await Promise.all(
      ours.map((id) =>
        onAccount("POST", account, `/checkout/sessions/${encodeURIComponent(id)}/expire`, new URLSearchParams()).then(
          (done) => (done.status === "expired" ? (done as ClosedCheckout) : null),
          () => null,
        ),
      ),
    );
    return (await releaseExpiredHolds(store, closed.filter((row) => row !== null), handles, now)) > 0 ? await again() : answer;
  } catch (error) {
    console.error("a full store's abandoned checkouts could not be closed; their places stay held", error);
    return answer;
  }
}
