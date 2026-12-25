/**
 * Booking a paid call, on the creator's own Stripe account.
 *
 * A buyer picks a time, the time is held while they pay, and it becomes
 * theirs once Stripe says the payment went through. Three sources decide
 * whether a time is free, and all three are consulted every time:
 *
 *   - holds: a time somebody is paying for right now, kept for as long as a
 *     Stripe checkout stays open, then released by itself;
 *   - bookings we wrote down when a buyer came back from paying;
 *   - the creator's own Stripe account, which is the ledger. A buyer who paid
 *     and closed the tab before coming back still blocks the time, because
 *     the paid checkout is read from Stripe.
 *
 * Every hold and booking is one seat: a one-to-one call has one per time, a
 * group call up to fifty, a dated live session up to five hundred (the rules
 * are in lib/call-setup.ts). The same booking can be seen twice — written
 * down here and read from Stripe — so seats are counted by checkout session,
 * once each.
 *
 * Emails go out once per booking — to the buyer and to the creator — each
 * with a calendar file, so the call is in both calendars without anybody
 * connecting anything. The buyer's has a link to move the booking to another
 * time themselves (moveBooking), within the creator's notice and at most
 * MAX_MOVES times; the reminders a day and an hour before are sent by the
 * mail job (lib/call-reminders.ts).
 *
 * Where the call happens is the creator's own link, a private video room
 * (lib/call-rooms.ts), or a Google Meet or Zoom meeting made on the
 * creator's connected account for each booking (lib/meet-links.ts), made
 * here when the booking is confirmed and moved here when the booking moves.
 *
 * A fourth source applies to weekly hours only: the creator's own calendars,
 * when they have pasted their private calendar addresses in the studio
 * (lib/calendar-sync.ts). A time they are busy there is not offered, and a
 * calendar that cannot be read takes nothing away — the bookings go on
 * without it. Dated sessions are never hidden by it: the creator put them on
 * that date themselves, so the studio shows the clash instead.
 *
 * A call with weekly hours and one seat can instead be a team event type
 * (lib/team-booking.ts): booked with whichever host is free, or with all of
 * them. Its times come from its hosts' own weeks and calendars, and each
 * booking also takes its hosts' time on every store at once, atomically
 * (lib/host-claims.ts), under the same lock as everything here.
 */
import type { DepositFigures } from "@/lib/deposit-code";
import { chargeNow, creatorDueLine, type DueInPerson, dueLines, readDue } from "@/lib/call-deposit";
import { type CallPlace, placeIcsLines, placeLine, whereOf } from "@/lib/call-place";
import { admitOrders } from "@/lib/order-admission";
import { askBillingAddress } from "@/lib/billing-address";
import { CALL_ORDER_UNITS } from "@/lib/order-rules";
import { countOrder } from "@/lib/orders";
import { saleHandles, storeForEmail, storeRef } from "@/lib/store";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, repliesFor, stringList } from "@/lib/redis-reply";
import { releaseLock } from "@/lib/redis-lock";
import { claimValue } from "@/lib/claim-mark";
import { StripeListUnreadable, plainObject, ownField, readStripePage } from "@/lib/stripe-list";
import { fieldReleaseBytes, orderWrite, orderWriteIfSame, orderWriteOnce, releaseOrderData } from "@/lib/order-data";
import { PAST_CALL_DAYS } from "@/lib/store-data-rules";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { isHouseStore } from "@/lib/house-store";
import { HOLD_SECONDS, checkoutClosesAt, onAccount } from "@/lib/stripe-account";
import { applyTax, applyTaxDocuments, openKeepingTheSale } from "@/lib/tax";
import { askForCallReminder, recoveryOn, refusedRecovery, withoutCallReminder } from "@/lib/recovery-setting";
import { inTheCurrencyShown, isSettled, onlyInstantMethods } from "@/lib/instant-pay";
import { keptUnlessLost, refundedInFull } from "@/lib/refunds";
import { type Answer, applyCheckoutFields, readAnswers } from "@/lib/checkout-fields";
import type { Listing, Product, Store } from "@/lib/store";
import { idsOfKind, listingFinder, readListing, readListingExactly, readListings, sellsAny } from "@/lib/catalog";

/** A product that is a call, as listed: all a booking needs but its checkout questions. */
export type CallListing = Listing & { call: CallSetup };
import { formatMoney } from "@/lib/money";
import {
  type Busy,
  type CallSetup,
  type CancelPromise,
  KEEP_PAST_SESSION_DAYS,
  MAX_MOVES,
  isBookable,
  readCancelPromise,
  isTimeZone,
  lengthAt,
  movableUntil,
  openSessions,
  openSlots,
  readableTime,
  seatsTaken,
  zoneName,
} from "@/lib/call-setup";
import { bookingLength, ownLength } from "@/lib/call-lengths";
import { MoveNotWritten, planCheck, planReminders, readMoves, unplanReminders, writeMove } from "@/lib/call-records";
import { calendarBusy } from "@/lib/calendar-sync";
import { fold, icsText, icsTime } from "@/lib/ics-write";
import { emitEvent } from "@/lib/webhooks";
import { recordLead } from "@/lib/affiliate-leads";
import { VIDEO_ROOM_NOTE, isVideoRoom, roomOf } from "@/lib/call-rooms";
import { alertCreator } from "@/lib/phone-alerts";
import { callMeeting, callMoved, keepMeetStore, linkUpdates } from "@/lib/meet-links";
import type { MeetRecord } from "@/lib/meet-records";
import { LANGUAGES, parseLanguage } from "@/lib/store-language";
import { type BookingWords, bookingWords } from "@/lib/buyer-words/booking";
import { applyShare, leastPaid, linesTotal, shareBps } from "@/lib/platform-share";
import { codesMayTakeOff } from "@/lib/discount";
import { createHash } from "node:crypto";
import { type HostClaim, CLAIM_MARGIN_MS, claimHosts, confirmClaim, hostId, isClaimId, isHostId, moveClaimId, movesOf, newClaimId, readClaims } from "@/lib/host-claims";
import { chosenTeam, hostChoices, parseTeamSetup, teamBookable } from "@/lib/team-scheduling-rules";
import {
  type TeamBusy,
  activeTeam,
  confirmTeam,
  holdTeam,
  hostEmails,
  moveTeamClaim,
  readTeams,
  releaseClaim,
  teamContext,
  teamDays,
  teamMoveDays,
} from "@/lib/team-booking";

/** How far back Stripe is read for paid bookings. Longer than any horizon. */
const LOOKBACK_DAYS = 120;
const MAX_PAGES = 5;

/**
 * One seat, as written down here: its start and end, until when a hold lasts
 * (0 for a booking), the checkout session, and the product. Entries written
 * before group calls are filed under their start and carry no `s` or `p`.
 */
type Entry = {
  s?: number;
  e: number;
  until: number;
  session?: string;
  p?: string;
  /** A team booking (lib/team-booking.ts): its hosts' ids, and the claim taken on their time. */
  h?: string[];
  c?: string;
  /** An ordinary weekly booking: its claim on the store owner's own time (ownerClaims, claimOwner). */
  o?: string;
};

/** The hosts and claim of a team entry, when it is one and both read right. */
function teamOf(entry: Pick<Entry, "h" | "c">): { hosts: string[]; claim: string } | null {
  const hosts = Array.isArray(entry.h) ? entry.h.filter(isHostId).slice(0, 6) : [];
  return hosts.length && isClaimId(entry.c) ? { hosts, claim: entry.c } : null;
}

const busyKey = (callsId: string) => `nl:call:busy:${callsId}`;
// One lock for the whole diary, not one per start time: two call products,
// or two overlapping stretches of hours, can offer different starts that
// overlap, and both buyers must not pass the check at once. The same lock
// stops two buyers taking the last seat of a group call, and a buyer moving
// into a time while another books it.
const lockKey = (callsId: string) => `nl:call:lock:${callsId}`;
export const confirmedKey = (session: string) => `nl:call:confirmed:${session}`;
/**
 * How long a call's confirmation mark is kept: well past any call it can be
 * about (the furthest a call can be booked ahead, and its moves), and then
 * gone by itself, so a closed store leaves none for good (18 October 2026).
 */
export const CONFIRMED_SECONDS = 430 * 86_400;
/**
 * Where a booking's confirmation stands, by its mark (Claude 5, 9 November 2026; rules 24 and 30). "sending": the
 * time is kept for good (written in the same step as the mark) and what follows is owed; "booked": the orders, the
 * lead, the reminders and the webhook are done, both emails owed; "buyer": the buyer's email went, the creator's is
 * owed; "done": all of it. "moved": the buyer moved it before it was done, so the move's emails told both people
 * and the two "Booked" emails are never sent, but the rest ("sending"'s orders, lead, hosts, webhook and alert) is
 * still owed. "1" is the mark written before this day and reads as done, as it always did.
 *
 * The mark moves on only from the stage its writer read (CONFIRM_STEP), so a try under way never writes past a move.
 * Each value is no longer than the first one written, which the store's room was charged for: "sending" by a
 * confirmation, "moved" (written first by a move) moves on only to "done", and a move only shortens a mark.
 */
type ConfirmStage = "sending" | "booked" | "buyer" | "done" | "moved";
const CONFIRM_OWED: ReadonlySet<string> = new Set<ConfirmStage>(["sending", "booked", "buyer", "moved"]);
const CONFIRM_DONE: ReadonlySet<string> = new Set(["done", "1"]);
/**
 * Moves a confirmation mark (KEYS[1]) on, only from a stage named (Claude 5, 9 November 2026): ARGV[1] its time to
 * live, then pairs of (from, to). The mark is read and written in one step: {1, held} when it was moved on from held,
 * {0, held} when it holds another stage (another try, or a move, got there first) and nothing is written, {0} when it
 * is gone. Held against a real Redis 7.0 with the in-memory one (lib/redis-memory.ts).
 */
export const CONFIRM_STEP = `-- marktmorgen:call-confirm-step:v1
local held = redis.call('GET', KEYS[1])
if not held then return {0} end
for i = 2, #ARGV - 1, 2 do
  if held == ARGV[i] then
    redis.call('SET', KEYS[1], ARGV[i + 1], 'XX', 'EX', ARGV[1])
    return {1, held}
  end
end
return {0, held}`;

/**
 * One step of a confirmation mark (CONFIRM_STEP), read exactly (rule 24): "stepped" when it was moved on, "gone" when
 * there is no mark, or the stage it holds instead. Anything else is unknown and thrown.
 */
async function stepMark(session: string, steps: [string, string][]): Promise<"stepped" | "gone" | { held: string }> {
  const reply = repliesFor(await redisPipeline([["EVAL", CONFIRM_STEP, 1, confirmedKey(session), CONFIRMED_SECONDS, ...steps.flat()]]), 1)?.[0];
  if (Array.isArray(reply) && reply.length === 1 && reply[0] === 0) return "gone";
  if (Array.isArray(reply) && reply.length === 2 && (reply[0] === 1 || reply[0] === 0) && typeof reply[1] === "string") {
    return reply[0] === 1 ? "stepped" : { held: reply[1] };
  }
  throw new UnknownReplyError("a booking's confirmation mark, moved on");
}

/** A time as the diary's writers make it: a whole number of milliseconds since 1970, after 1970. */
const diaryTime = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/**
 * One diary entry, read exactly (CX-123 rule 24): a JSON object whose start
 * (`s` or, for an entry filed by its start before group calls, its field) and
 * end `e` are diary times with the end after the start, and whose `until` is 0
 * (a booking) or a diary time (a hold: holdAndCheckout writes Date.now() plus
 * the hold). Anything else throws UnknownReplyError: an entry that cannot be
 * read could be a held or booked seat, so it is never read as free, and never
 * deleted as stale (a negative `until` once read as a hold that ran out, and
 * the real hold was deleted and its time sold again: Codex Z on #3240).
 */
function entryOf(field: string, value: string): Entry & { start: number } {
  let entry: unknown;
  try {
    entry = JSON.parse(value);
  } catch {
    throw new UnknownReplyError("a call diary entry that does not parse");
  }
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new UnknownReplyError("a call diary entry that is not an object");
  const { s, e, until } = entry as Entry;
  const start = s === undefined ? Number(field) : s;
  if ((until !== 0 && !diaryTime(until)) || !diaryTime(start) || !diaryTime(e) || e <= start) {
    throw new UnknownReplyError("a call diary entry whose times cannot be read");
  }
  return { ...(entry as Entry), start };
}

/** Every entry of a diary, each read exactly (entryOf): one that cannot be read throws, and nothing is read from the rest. */
function readEntries(flat: string[]): { field: string; value: string; entry: Entry & { start: number } }[] {
  const out: { field: string; value: string; entry: Entry & { start: number } }[] = [];
  for (let i = 0; i + 1 < flat.length; i += 2) out.push({ field: flat[i], value: flat[i + 1], entry: entryOf(flat[i], flat[i + 1]) });
  return out;
}

export { PAST_CALL_DAYS };

/**
 * The diary's fields and values as HGETALL gives them, read in their exact
 * shape (CX-123 rule 24): a list of strings in pairs, empty only when Redis
 * says the diary is empty. Anything else throws UnknownReplyError, never read
 * as "nothing held": a held or booked time would be offered and sold again.
 */
async function readDiary(callsId: string): Promise<string[]> {
  const one = repliesFor(await redisPipeline([["HGETALL", busyKey(callsId)]]), 1);
  const flat = one ? stringList(one[0]) : null;
  if (!flat || flat.length % 2 !== 0) throw new UnknownReplyError("a call diary's holds");
  return flat;
}

/**
 * Takes the holds that ran out off the diary, each only while it is still the text that was read (field, text, ...): a
 * buyer who paid as the hold ran out has the booking under the same field by then, and a booking is never taken off
 * for the hold it replaced. Answers how many went. lib/redis-memory.ts runs the same.
 */
const TIDY_HOLDS = `-- marktmorgen:call-holds-tidy:v1
local fields, gone = {}, {}
for i = 1, #ARGV, 2 do fields[#fields + 1] = ARGV[i] end
local held = redis.call('HMGET', KEYS[1], unpack(fields))
for i = 1, #fields do
  if held[i] == ARGV[2 * i] then gone[#gone + 1] = fields[i] end
end
if #gone == 0 then return 0 end
return redis.call('HDEL', KEYS[1], unpack(gone))`;
/** How many times a move reads the diary when the booking's entry changes under it. */
const DIARY_TRIES = 3;
/** The most holds one reading takes off: the next reading takes the rest. */
const TIDY_HOLDS_MOST = 500;

async function heldAndBooked(store: Store, now: number): Promise<(OwnBusy & { field: string })[]> {
  const callsId = store.callsId as string;
  // Every entry is read before anything is decided or deleted: one that cannot be read throws (entryOf), and the
  // whole diary is then unknown, so no time is offered or sold and nothing is let go on it.
  const entries = readEntries(await readDiary(callsId));
  const busy: (OwnBusy & { field: string })[] = [];
  const stale: string[] = [];
  const past: string[] = [];
  let freed = 0;
  for (const { field, value, entry } of entries) {
    if (entry.until === 0 && entry.e < now - PAST_CALL_DAYS * 86_400_000) {
      past.push(field);
      freed += fieldReleaseBytes(field, value);
      continue;
    }
    if (entry.until !== 0 && entry.until < now) {
      if (stale.length < 2 * TIDY_HOLDS_MOST) stale.push(field, value);
      continue;
    }
    const team = teamOf(entry);
    const own = ownOf(entry);
    busy.push({ start: entry.start, end: entry.e, product: entry.p, session: entry.session, field, ...(team ? { hosts: team.hosts, claim: team.claim } : {}), ...(own ? { own } : {}) });
  }
  // Holds that ran out are tidied as they are noticed, and calls long over let go.
  if (stale.length) await redisPipeline([["EVAL", TIDY_HOLDS, 1, busyKey(callsId), ...stale]]).catch(() => {});
  if (past.length) {
    const [gone] = await redisPipeline([["HDEL", busyKey(callsId), ...past]]).catch(() => [0]);
    if (Number(gone) === past.length) await releaseOrderData(store, freed);
  }
  return busy;
}

type SessionRow = {
  id?: unknown;
  status?: unknown;
  payment_status?: unknown;
  metadata?: Record<string, string> | null;
  customer_details?: { email?: unknown; name?: unknown } | null;
  created?: unknown;
  custom_fields?: unknown;
  amount_total?: unknown;
  currency?: unknown;
  payment_intent?: unknown;
};

/**
 * Paid calls, read from the creator's own Stripe account, each at the time
 * it is booked for now: a booking its buyer moved is at its new time.
 */
export async function paidCalls(store: Store): Promise<
  {
    session: string;
    start: number;
    end: number;
    product: string;
    title: string;
    email: string | null;
    /** The name the buyer gave Stripe, when they gave one. */
    name: string | null;
    buyerTz: string;
    /** How many times its buyer has moved it. */
    moves: number;
    /** What the buyer answered to the creator's questions at checkout. */
    answers: Answer[];
    /** What was paid, in cents. */
    amount: number;
    /** The currency it was paid in, as the checkout session says (chargedIn); empty when it says none or another shape (22 [E5], unit 2b). */
    currency: string;
    /** A team booking's hosts' ids and the claim on their time; empty for an ordinary call. */
    hosts: string[];
    claim: string;
    /** An ordinary weekly booking's claim on the store owner's time, as its checkout kept it; empty otherwise. */
    own?: string;
    /** The affiliate a lead is credited to once the call has taken place (lib/affiliate-leads.ts), and the payment; empty otherwise. */
    lead: string;
    pi: string;
    /** The package the session came from (metadata[package], packageOf; lib/call-packages.ts); empty otherwise. */
    pkg: string;
    /** What is left to pay in person, and a code taken off the whole price, as the sale keeps them (lib/call-deposit.ts). */
    due: DueInPerson | null;
    /** The cancellation deadline the buyer was promised when paying (lib/call-setup.ts, readCancelPromise). */
    cancel: CancelPromise | null;
  }[]
> {
  return (await readCallSessions(store)).paid;
}

/**
 * The same reading as paidCalls, with whether it stopped at its last page
 * while Stripe still had more (older checkouts, which may hold a booking for
 * a time still to come). For the studio's "Today" counts (lib/today-rules.ts),
 * which give no number they cannot stand behind.
 */
export async function paidCallsRead(store: Store): Promise<{ paid: Awaited<ReturnType<typeof paidCalls>>; partial: boolean }> {
  const { paid, partial } = await readCallSessions(store);
  return { paid, partial };
}

type CallRow = Awaited<ReturnType<typeof paidCalls>>[number];

/**
 * The most charges one reading of a store's bookings asks Stripe about a
 * dispute (queue 388 [TB14]): only a charge Stripe marks as disputed is
 * asked (GET /disputes?charge=, lib/refunds.ts, keptUnlessLost), which is
 * rare, and none else. Past it, or when Stripe cannot be asked, the booking
 * keeps its time: in the doubt the buyer keeps what they paid for, and a
 * later reading frees it (Claude 4, C4-20261105-2100-C6-4).
 */
export const DISPUTE_READS_PER_READING = 5;

/** Whether Stripe marks this booking's charge as disputed (the payment read with its latest charge expanded). */
function disputedCharge(row: SessionRow): boolean {
  const payment = row.payment_intent as { latest_charge?: { disputed?: unknown } | null } | null | undefined;
  return !!payment && typeof payment === "object" && !!payment.latest_charge && typeof payment.latest_charge === "object" && payment.latest_charge.disputed === true;
}

/**
 * callFromRow, with a disputed charge asked about while `reads.left` lasts: a
 * dispute lost frees the booking as a full refund does (lib/refunds.ts, the
 * owner's rule of 4 November 2026: whatever its amount).
 */
async function callOrLost(store: Store, row: SessionRow, handles: Set<string>, reads: { left: number }): Promise<CallRow | "refunded" | null> {
  const call = callFromRow(row, handles);
  if (!call || call === "refunded" || !disputedCharge(row) || !store.stripeAccountId) return call;
  if (reads.left <= 0) {
    console.warn("a disputed booking keeps its time: this reading asked Stripe about as many disputes as it may", store.handle, call.session);
    return call;
  }
  reads.left -= 1;
  return (await keptUnlessLost(store.stripeAccountId, row.payment_intent)) ? "refunded" : call;
}

/**
 * A paid booking of this store from one checkout session, or null. A booking
 * refunded in full is `refunded`: it no longer holds its time or gets reminders.
 * A dispute lost is read by callOrLost, which asks Stripe.
 */
function callFromRow(row: SessionRow, handles: Set<string>): CallRow | "refunded" | null {
  const meta = row.metadata ?? {};
  if (meta.kind !== "call" || !handles.has(meta.store ?? "")) return null;
  if (!isSettled(row)) return null;
  const start = Number(meta.start);
  const end = Number(meta.end);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (refundedInFull(row.payment_intent)) return "refunded";
  const email = row.customer_details?.email;
  const name = row.customer_details?.name;
  return {
    session: typeof row.id === "string" ? row.id : "",
    start,
    end,
    product: meta.product ?? "",
    title: meta.title ?? "",
    email: typeof email === "string" && email ? email : null,
    name: typeof name === "string" && name.trim() ? name.trim().slice(0, 120) : null,
    buyerTz: isTimeZone(meta.tz) ? meta.tz : "UTC",
    moves: 0,
    answers: readAnswers(row),
    amount: typeof row.amount_total === "number" ? row.amount_total : 0,
    currency: chargedIn(row.currency) ?? "",
    ...(teamOf({ h: (meta.hosts ?? "").split(","), c: meta.claim }) ?? { hosts: [], claim: "" }),
    own: ownOf({ o: meta.own_claim }) ?? "",
    lead: /^[0-9a-f]{12}$/.test(meta.lead_via ?? "") ? (meta.lead_via as string) : "",
    // The package a session came from (lib/call-packages.ts), whose confirmation writes it down there.
    pkg: packageOf(meta),
    pi: paymentOf(row.payment_intent),
    due: readDue(meta),
    cancel: readCancelPromise(meta),
  };
}

/** The package a booking's checkout came from (metadata[package], callCheckoutBody), or "" when none. */
export function packageOf(meta: unknown): string {
  const pkg = meta && typeof meta === "object" ? (meta as { package?: unknown }).package : undefined;
  return typeof pkg === "string" ? pkg : "";
}

/**
 * Writes a session from a package down with its package before its mark
 * (lib/call-packages.ts, packageSessionUsed): imported when needed, since that
 * file reads this one's confirmation mark.
 */
async function packageSessionUsed(pkg: string, session: string): Promise<void> {
  if (!pkg) return;
  const packages = await import("@/lib/call-packages");
  await packages.packageSessionUsed(pkg, session);
}

/** A checkout's payment's id, whether Stripe gave the id or the payment itself. */
export function paymentOf(raw: unknown): string {
  if (typeof raw === "string") return raw;
  return raw && typeof raw === "object" && typeof (raw as { id?: unknown }).id === "string" ? (raw as { id: string }).id : "";
}

/**
 * The currency Stripe charged a booking in, read exactly (CX-123 rule 24; audit R48): three lowercase letters, as
 * Stripe gives it. Anything else is null, and the booking's alert and emails leave its amounts out, never the
 * store's own currency in its place (a store may have changed its currency since).
 */
export function chargedIn(raw: unknown): string | null {
  return typeof raw === "string" && /^[a-z]{3}$/.test(raw) ? raw : null;
}

async function withMoves(found: CallRow[]): Promise<CallRow[]> {
  const moves = await readMoves(found.map((call) => call.session));
  return found.map((call) => {
    const move = moves.get(call.session);
    return move ? { ...call, start: move.s, end: move.e, moves: move.n } : call;
  });
}

/**
 * A completed checkout row as Stripe gives it: its metadata a plain object.
 * A row whose metadata cannot be read could be a booking, so it is not read
 * as "not a call".
 */
function sessionRowKnown(row: Record<string, unknown>): boolean {
  return plainObject(ownField(row, "metadata"));
}

/**
 * The paid bookings Stripe lists for this store, and the sessions of those
 * refunded in full. Only completed checkouts are read, so holds that ran out
 * never use up the pages.
 *
 * Each page is read in its exact shape (lib/stripe-list.ts; CX-123 rule 24):
 * a page in another shape, a row that cannot be read, or a page that says
 * there is more without a row to read on from throws StripeListUnreadable,
 * never read as "no booking", so a paid time is never offered again.
 */
async function readCallSessions(store: Store): Promise<{ paid: CallRow[]; refunded: Set<string>; partial: boolean }> {
  const refunded = new Set<string>();
  if (!store.stripeAccountId) return { paid: [], refunded, partial: false };
  const handles = saleHandles(store);
  const since = Math.floor(Date.now() / 1000) - LOOKBACK_DAYS * 86400;
  const found: CallRow[] = [];
  const reads = { left: DISPUTE_READS_PER_READING };
  let after = "";
  // Whether the last page read still said there were more: older bookings were then left out.
  let partial = false;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const list = readStripePage(
      await onAccount(
        "GET",
        store.stripeAccountId,
        `/checkout/sessions?limit=100&status=complete&created[gte]=${since}&expand[]=data.payment_intent.latest_charge${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`,
      ),
      sessionRowKnown,
    );
    if (list.unreadable > 0) throw new StripeListUnreadable(`${list.unreadable} checkout row(s) could not be read`);
    if (list.hasMore && !list.lastId) throw new StripeListUnreadable("more checkouts, with no row to read on from");
    const rows = list.rows as SessionRow[];
    for (const row of rows) {
      const call = await callOrLost(store, row, handles, reads);
      if (call === "refunded") {
        if (typeof row.id === "string") refunded.add(row.id);
      } else if (call) found.push(call);
    }
    if (!list.hasMore) break;
    if (page === MAX_PAGES - 1) partial = true;
    after = list.lastId as string;
  }
  return { paid: await withMoves(found), refunded, partial };
}

/**
 * One booking read straight from its checkout session, for a booking too far
 * back in a busy account to be among the sessions paidCalls reads. Null when
 * it is not a paid, unrefunded booking of this store.
 */
export async function paidCall(store: Store, session: string): Promise<CallRow | null> {
  if (!store.stripeAccountId || !/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(session)) return null;
  const row = (await onAccount(
    "GET",
    store.stripeAccountId,
    `/checkout/sessions/${encodeURIComponent(session)}?expand[]=payment_intent.latest_charge`,
  )) as SessionRow;
  const call = await callOrLost(store, row, saleHandles(store), { left: 1 });
  if (!call || call === "refunded") return null;
  return (await withMoves([call]))[0] ?? null;
}

export type PaidCall = Awaited<ReturnType<typeof paidCalls>>[number];

/** The claims a team booking is known by: the one it has now, and the one it was sold with. */
function teamClaims(claim: string, paid: PaidCall[], session: string): string[] {
  return [...new Set([claim, paid.find((c) => c.session === session)?.claim ?? ""])].filter(isClaimId);
}

/**
 * Everything that makes a seat or a time unavailable, the paid calls behind
 * it, and the times the creator's own calendars say they are busy.
 */
async function readBusy(
  store: Store,
  now: number,
): Promise<{ busy: OwnBusy[]; paid: PaidCall[]; blocked: Busy[]; sessions: Busy[] }> {
  const local = store.callsId && isRedisConfigured() ? await heldAndBooked(store, now) : [];
  let paid: PaidCall[] = [];
  // Read alongside Stripe. A calendar whose busy times are not known closes
  // its window (calendarBusy, which does not throw); were the reading to
  // throw, no time is offered (the throw below), never every time.
  const weekly = sellsAny(store, "weekly");
  const calendar = weekly ? calendarBusy(store, now) : Promise.resolve({ busy: [] as Busy[] });
  // Awaited below; marked here so a failure while Stripe is being read is not left unheard.
  calendar.catch(() => {});
  // The creator's dated sessions count against weekly hours only.
  const sessions = weekly ? readListings(store, idsOfKind(store, "call")).then((calls) => sessionTimes(calls, now)) : Promise.resolve([]);
  // Awaited below; marked here so a failure while Stripe is being read is not left unheard.
  sessions.catch(() => {});
  let refunded = new Set<string>();
  try {
    let partial: boolean;
    ({ paid, refunded, partial } = await readCallSessions(store));
    // A reading that stopped at its last page while Stripe said there were more left older completed checkouts
    // unread: a paid booking among them, whose diary entry is missing, would be offered and sold again. Not every
    // paid booking is known then, so no time is offered or sold on this reading (Claude 2 on #3233).
    if (partial) throw new StripeListUnreadable(`more completed checkouts than ${MAX_PAGES} pages; paid bookings not all read`);
  } catch (error) {
    // Without Stripe's answer a paid time could be offered twice. Refusing to
    // show any time is the safe failure; the caller treats the throw as that.
    console.error("reading paid calls failed", error);
    throw error;
  }
  // Stripe's copy wins over ours: it is the ledger, and it is read with any
  // move applied. Each checkout session is one seat, however often it is seen.
  const fromStripe = new Set(paid.map((c) => c.session).filter(Boolean));
  // A booking refunded in full gives its time back.
  const gone = local.filter((b) => b.session && refunded.has(b.session));
  if (gone.length && store.callsId) {
    await redisPipeline([["HDEL", busyKey(store.callsId), ...gone.map((b) => b.field)]]).catch(() => {});
    // A team booking refunded in full gives its hosts their time back too.
    for (const b of gone) if (b.hosts && b.claim) await releaseClaim(b.hosts, b.claim).catch(() => {});
    // An ordinary one-seat booking gives its store owner's time back on every store (a group call's shared claim stays: ownAlone).
    const callsId = store.callsId;
    for (const b of gone) if (b.own && ownAlone(callsId, b)) await releaseClaim([ownerOf(store)], b.own).catch(() => {});
  }
  // The claims are the diary's when it has them: a booking confirmed after its hold ran out made a new one on the owner,
  // and one moved has another at its new time. Its own entry says so before one left over from its hold.
  const inDiary = [...local].sort((a, b) => Number(a.field === a.session) - Number(b.field === b.session));
  const ownBySession = new Map(inDiary.filter((b) => b.session && b.own).map((b) => [b.session as string, b.own as string]));
  const teamBySession = new Map(inDiary.filter((b) => b.session && b.claim).map((b) => [b.session as string, b.claim as string]));
  const busy: OwnBusy[] = [
    ...local.filter((b) => (!b.session || !fromStripe.has(b.session)) && !(b.session && refunded.has(b.session))),
    ...paid.map((c) => {
      const own = ownBySession.get(c.session) ?? c.own ?? "";
      return { start: c.start, end: c.end, product: c.product, session: c.session, ...(c.claim ? { hosts: c.hosts, claim: teamBySession.get(c.session) ?? c.claim } : {}), ...(own ? { own } : {}) };
    }),
  ];
  return { busy, paid, blocked: (await calendar).busy, sessions: await sessions };
}

/** Every seat taken or held in this store, right now. */
export async function busyTimes(store: Store, now = Date.now()): Promise<Busy[]> {
  return (await readBusy(store, now)).busy;
}

/**
 * The creator's dated sessions still to come, as time they are not free for
 * a weekly call. A session keeps its time whether or not anybody booked it:
 * the creator put it in their diary.
 */
function sessionTimes(calls: Listing[], now: number): Busy[] {
  const out: Busy[] = [];
  for (const product of calls) {
    if (!product.call || product.call.kind !== "live") continue;
    for (const session of product.call.sessions) {
      const end = session.start + session.minutes * 60_000;
      if (end > now) out.push({ start: session.start, end, product: product.id });
    }
  }
  return out;
}

/**
 * What a product is checked against: its seats, and for weekly hours the
 * creator's dated sessions and the busy times of their own calendars too.
 * A team booking takes the store owner's time only when the owner is one of
 * its hosts; the other hosts' bookings leave the owner's own calls alone.
 */
function against(product: CallListing, busy: TeamBusy[], sessions: Busy[], blocked: Busy[] = [], owner = ""): Busy[] {
  const theirs = owner ? busy.filter((b) => !b.hosts || !b.hosts.length || b.hosts.includes(owner)) : busy;
  return product.call.kind === "weekly" ? [...theirs, ...sessions, ...blocked] : theirs;
}

/** The store owner's host id, for `against`. */
function ownerOf(store: Pick<Store, "email">): string {
  return hostId(store.email);
}

// ---- The store owner's own time, across stores (lib/host-claims.ts) -------

/**
 * A busy time as read here: a team booking's hosts and claim, and an ordinary
 * weekly booking's claim on the store owner (`own`).
 */
type OwnBusy = TeamBusy & { own?: string };

/**
 * A store owner can also host on another store's team, whose bookings take
 * that person's time on their own list (lib/host-claims.ts), and two stores
 * have two locks. So an ordinary weekly booking claims its store owner's time
 * on that same list, in the same atomic script (CLAIM_HOST_TIMES), under this
 * store's ref; and the owner's claims other stores made are busy times here,
 * at the checkout and for a move (elsewhere), both inside the order they are
 * admitted as (ORDER_COMPUTE). The call's page and the move page do not read
 * them on a visit (owner's decision of 16 November 2026 on #3490, "ler só no
 * checkout"): a time sold on another store meanwhile is refused at the hold or
 * the move as just taken, with nothing charged. A claims list that cannot be
 * read is never read as free: nothing is held or moved (rule 24).
 *
 * A one-seat booking has its own claim for life, moved in place with the
 * booking and let go when its hold is given back or it is refunded in full.
 * The seats of a group call at one time share one claim, named after the
 * time itself (ownGroupClaim): it is never let go before the call is over,
 * since another seat may still hold it, so the owner may show as taken
 * elsewhere a little longer, never be sold twice. The owner's own calls have
 * no daily cap of their own (OWN_CLAIM_CAP); a team's host cap counts them.
 * Dated sessions are not claimed here.
 */
const OWN_CLAIM_CAP = 1_000_000;

/** The one claim every seat of a group call at `start` shares on the store owner. */
function ownGroupClaim(callsId: string, productId: string, start: number): string {
  return `k${createHash("sha256").update(`marktmorgen-own-claim:${callsId}:${productId}:${start}`).digest("hex").slice(0, 24)}`;
}

/** The claim on its store owner an entry or a sale keeps, when it reads right. */
function ownOf(entry: { o?: unknown }): string | null {
  return isClaimId(entry.o) ? entry.o : null;
}

/** Whether a booking's claim on the owner is its own (one seat), let go with it; a group call's shared one is not. */
function ownAlone(callsId: string, b: { own?: string; product?: string; start: number }): boolean {
  return Boolean(b.own) && !(b.product && b.own === ownGroupClaim(callsId, b.product, b.start));
}

/** The store owner's live claims, on every store. Throws when they cannot be read. */
async function ownerClaims(store: Store, now: number): Promise<HostClaim[]> {
  const id = ownerOf(store);
  return (await readClaims([id], now)).get(id) ?? [];
}

/**
 * The owner's claims as busy times, but those this store's bookings and holds already stand for (`busy`, by claim id):
 * those are counted there, and a group call's seats share theirs. So every claim another store made is busy, and so is
 * one of this store's that outlived its booking's entry (a team hold's CLAIM_MARGIN_MS), which the script refuses too.
 *
 * For a group call (`group`), its own shared claims are left out as well: its seats are counted in `busy`, and a new
 * seat takes the same claim, which the script lets it take again. So a time whose every seat was refunded is sold
 * again for that call; its claim stays (never let go early), so other stores and this store's other calls still see
 * the owner taken then, failing closed (Claude 6's money review of #3490, LOW 1).
 */
function elsewhere(claims: HostClaim[], busy: OwnBusy[], group?: { callsId: string; productId: string } | null): Busy[] {
  const known = new Set(busy.flatMap((b) => [b.own, b.claim]).filter(Boolean));
  const ours = (c: HostClaim) => (group ? c.claim === ownGroupClaim(group.callsId, group.productId, c.start) : false);
  return claims.filter((c) => !known.has(c.claim) && !ours(c)).map((c) => ({ start: c.start, end: c.end }));
}

/** The call whose own shared claims `elsewhere` leaves out: a group call of this store, else none. */
function groupOf(store: Store, product: { id: string; call: CallSetup }): { callsId: string; productId: string } | null {
  return store.callsId && product.call.seats > 1 ? { callsId: store.callsId, productId: product.id } : null;
}

/**
 * Takes the store owner's time for an ordinary weekly booking, or says why
 * not, under the store's lock. `keep` is the claim that a one-seat booking's
 * move takes, and `own` those it has at its other times. A group call's shared claim already kept for good is left as it is
 * (a hold never shortens a paid seat's); one still held is held on for this
 * seat as well. `fresh` says the claim did not exist before, so a checkout
 * that never opens may let it go.
 */
async function claimOwner(
  store: Store,
  product: { id: string; call: CallSetup },
  start: number,
  end: number,
  until: number,
  claims: HostClaim[],
  now: number,
  keep?: string | null,
  own?: string[],
): Promise<{ ok: true; claim: string; fresh: boolean } | { ok: false; reason: "taken" | "error" }> {
  const callsId = store.callsId as string;
  const group = product.call.seats > 1;
  const claim = group ? ownGroupClaim(callsId, product.id, start) : keep || newClaimId();
  const had = claims.find((c) => c.claim === claim);
  if (group && had && had.until === 0) return { ok: true, claim, fresh: false };
  const lasts = group && had && until > 0 ? Math.max(until, had.until) : until;
  try {
    const taken = await claimHosts({
      hosts: [{ id: ownerOf(store), gapMs: product.call.bufferMinutes * 60_000, day: [start, start + 1], cap: OWN_CLAIM_CAP }],
      start,
      end,
      claim,
      until: lasts,
      ref: `${callsId}:${product.id}`,
      own,
      now,
    });
    if (taken.ok) return { ok: true, claim, fresh: !had };
    return { ok: false, reason: taken.reason === "invalid" ? "error" : "taken" };
  } catch (error) {
    console.error("claiming the store owner's time failed", error);
    return { ok: false, reason: "error" };
  }
}

/**
 * The claim on its store owner a paid ordinary weekly booking keeps: a group
 * call's shared one, or the one its hold was written with; for a buyer who
 * paid after the hold ran out, a new one (paid, the time is theirs). Throws
 * when the diary entry cannot be read: confirmed later.
 */
async function bookingOwn(store: Store, product: CallListing, session: string, start: number): Promise<string> {
  const callsId = store.callsId as string;
  if (product.call.seats > 1) return ownGroupClaim(callsId, product.id, start);
  const one = repliesFor(await redisPipeline([["HGET", busyKey(callsId), session]]), 1);
  if (!one || (one[0] !== null && typeof one[0] !== "string")) throw new UnknownReplyError("a booking's diary entry");
  return (typeof one[0] === "string" ? ownOf(entryOf(session, one[0])) : null) ?? newClaimId();
}

/**
 * Lets go of the claim that a confirmation just kept for good, when its booking was moved or canceled meanwhile
 * (#6044): the move had let that time go, and the late confirmation wrote it again, so an hour that nobody had stayed
 * taken until it was past. Asked after the claim is written: a move that ends later finds the claim in the diary, which
 * it reads again just before its own write, and lets it go itself. An entry gone means canceled or refunded: holds that
 * ran out are tidied by their text (TIDY_HOLDS), never the booking that replaced one. A diary that does not read, or an entry at the same time that names no claim, changes nothing: a paid time
 * is never freed on an unknown reply.
 */
async function letGoIfMoved(callsId: string, session: string, hosts: string[], claim: string, start: number): Promise<void> {
  try {
    const kept = repliesFor(await redisPipeline([["HGET", busyKey(callsId), session]]), 1)?.[0];
    if (kept !== null && typeof kept !== "string") throw new UnknownReplyError("a booking's diary entry");
    if (kept !== null) {
      const now = entryOf(session, kept);
      const has = [teamOf(now)?.claim, ownOf(now)].filter(Boolean);
      if (now.start === start && (!has.length || has.includes(claim))) return;
    }
    await releaseClaim(hosts, claim);
  } catch (error) {
    console.error("letting go of the time a moved booking had failed; it stays taken until it is past", error);
  }
}

/**
 * Lets a buyer who went back from Stripe's page pick again.
 *
 * Their browser remembers the checkout it opened. When it asks for another
 * time in the same store, that checkout is closed at Stripe first — so it can
 * never be paid as well — and only then is its time let go. A checkout that
 * was paid in the meantime cannot be closed, and its time stays booked.
 *
 * `openedHere`: the checkout was opened by this very request (the package's
 * last session went elsewhere meanwhile), so its id is known to be this
 * store's own. Then it is asked to expire at Stripe even when the diary
 * cannot be read; the unread hold is still kept, never HDEL'd, and the read's
 * error is thrown after that attempt. A session named only by a cookie is
 * never closed unread.
 */
export async function releaseOwnHold(store: Store, session: string, { openedHere = false }: { openedHere?: boolean } = {}): Promise<void> {
  const account = store.stripeAccountId;
  const callsId = store.callsId;
  if (!account || !callsId || !isRedisConfigured()) return;
  if (!/^cs_(test|live)_[A-Za-z0-9]{8,200}$/.test(session)) return;
  let held: { field: string; entry: Entry }[];
  try {
    // A diary that cannot be read throws: the hold is left alone, as when it is not found, and runs out by itself.
    held = readEntries(await readDiary(callsId)).filter(({ entry }) => entry.session === session && entry.until !== 0);
  } catch (error) {
    if (openedHere) await expireCheckout(account, session);
    throw error;
  }
  const fields = held.map(({ field }) => field);
  if (!fields.length) return;
  // Paid, or already closed by Stripe: either way the hold is left alone and runs out by itself if nobody paid.
  if (!(await expireCheckout(account, session))) return;
  await redisPipeline([["HDEL", busyKey(callsId), ...fields]]);
  // A team hold lets its hosts' time go too, now that it can never be paid, and a one-seat hold its owner's.
  for (const { entry } of held) {
    const team = teamOf(entry);
    if (team) await releaseClaim(team.hosts, team.claim).catch(() => {});
    const own = ownOf(entry);
    if (own && typeof entry.s === "number" && ownAlone(callsId, { own, product: entry.p, start: entry.s })) await releaseClaim([ownerOf(store)], own).catch(() => {});
  }
}

/**
 * Asks Stripe to close a call's checkout; true only when Stripe says it is
 * expired. Paid, already closed, or Stripe failing: false, and the failure is
 * logged, never swallowed. The hold is then left alone and runs out by itself
 * if nobody paid.
 */
async function expireCheckout(account: string, session: string): Promise<boolean> {
  try {
    const closed = await onAccount("POST", account, `/checkout/sessions/${encodeURIComponent(session)}/expire`, new URLSearchParams());
    return closed.status === "expired";
  } catch (error) {
    console.error("Call checkout could not be closed at Stripe:", error instanceof Error ? error.message : error);
    return false;
  }
}

/**
 * Sends the booking emails for paid calls whose buyer never came back.
 *
 * A buyer who pays and closes the tab before Stripe sends them back would
 * otherwise leave both inboxes empty. Every time the paid calls are read from
 * Stripe anyway — the booking page and the studio — any that were never
 * confirmed are confirmed now, and the mail job looks at every checkout once
 * it has closed (lib/call-reminders.ts). confirmBooking is guarded, so this
 * never sends the same pair twice.
 */
export async function catchUpBookings(store: Store, paid: PaidCall[], origin: string): Promise<void> {
  if (!isRedisConfigured() || !store.callsId) return;
  const now = Date.now();
  const due = paid.filter((c) => c.session && c.end > now).slice(0, 20);
  if (!due.length) return;
  // Each one's mark, read exactly: only a confirmation done is left; one never made, left short of done (a try that
  // failed after the mark) or moved before it was done is confirmed now, and confirmBooking decides on a mark it does
  // not know.
  const seen = repliesFor(await redisPipeline(due.map((c) => ["GET", confirmedKey(c.session)])), due.length);
  if (!seen) throw new UnknownReplyError("the confirmation marks of a store's paid calls");
  const find = listingFinder(store);
  for (let i = 0; i < due.length; i += 1) {
    const held = seen[i];
    if (typeof held === "string" && CONFIRM_DONE.has(held)) continue;
    const call = due[i];
    const product = await find(call.product);
    if (!product || !isCallProduct(product)) continue;
    await confirmBooking({
      store,
      product,
      session: call.session,
      start: call.start,
      end: call.end,
      buyerEmail: call.email,
      buyerName: call.name,
      buyerTz: call.buyerTz,
      moves: call.moves,
      answers: call.answers,
      amountCents: call.amount,
      currency: call.currency,
      lead: call.lead,
      pi: call.pi,
      fromPackage: call.pkg,
      due: call.due,
      cancel: call.cancel,
      origin,
    }).catch((error) => console.error("catching up a booking failed", error));
  }
}

/** Whether a product can be booked right now. */
export function isCallProduct<T extends Listing>(product: T): product is T & { call: CallSetup } {
  return product.call !== null;
}

/**
 * Whether a booking's confirmation was made, or begun: its time is then kept for good (written with the mark), so a
 * package's session is spent (lib/call-packages.ts). Whether it is finished is confirmationOwed's question.
 */
export async function isConfirmed(session: string): Promise<boolean> {
  const [seen] = await redisPipeline([["EXISTS", confirmedKey(session)]]);
  return Number(seen) === 1;
}

/**
 * Whether a booking's confirmation is still owed, so the mail job knows to make it or to leave it: never begun, or
 * begun and left short of done by a try that failed (ConfirmStage). A mark in any other shape is unknown and thrown
 * (rule 24), which keeps the booking in the job's queue.
 */
export async function confirmationOwed(session: string): Promise<boolean> {
  const held = repliesFor(await redisPipeline([["GET", confirmedKey(session)]]), 1)?.[0];
  if (held === null) return true;
  if (typeof held === "string" && CONFIRM_DONE.has(held)) return false;
  if (typeof held === "string" && CONFIRM_OWED.has(held)) return true;
  throw new UnknownReplyError("a booking's confirmation mark");
}

// ---- Saving a product's setup --------------------------------------------

export type ChangeProblem = "past" | "upcoming" | "booked" | "booked_seats" | "kind" | "error";

/**
 * Checks a new setup against what buyers already hold, and tidies it.
 *
 * Whatever a buyer paid for stays as it was sold: a dated session somebody
 * booked keeps its date, time and length, and keeps at least as many seats
 * as are taken; a product with bookings still to come keeps its kind. The
 * meeting link and everything else can change. Sessions long over are let
 * go, and a new or changed session has to be in the future. Stripe is only
 * asked when a change could touch a booking.
 */
export async function checkCallChange(
  store: Store,
  productId: string,
  next: CallSetup,
  now = Date.now(),
): Promise<CallSetup | ChangeProblem> {
  const before = (await readListing(store, productId))?.call ?? null;
  const was = before && before.kind === "live" ? before.sessions : [];
  const byId = new Map(was.map((s) => [s.id, s]));

  let setup = next;
  if (next.kind === "live") {
    const keepFrom = now - KEEP_PAST_SESSION_DAYS * 86_400_000;
    const sessions = next.sessions.filter((s) => s.start + s.minutes * 60_000 > keepFrom);
    for (const session of sessions) {
      if (session.start > now) continue;
      const old = byId.get(session.id);
      if (!old || old.start !== session.start || old.minutes !== session.minutes) return "past";
    }
    if (!sessions.some((s) => s.start > now)) return "upcoming";
    setup = { ...next, sessions, minutes: sessions[0].minutes };
  }

  // Online to in person, or back (lib/call-place.ts), is a change of kind too: whoever booked was told where, or given a link.
  const switching = before !== null && (before.kind !== setup.kind || whereOf(before).kind !== whereOf(setup).kind);
  const touched = was.filter((old) => {
    if (old.start + old.minutes * 60_000 <= now) return false;
    const kept = setup.kind === "live" ? setup.sessions.find((s) => s.id === old.id) : undefined;
    return !kept || kept.start !== old.start || kept.minutes !== old.minutes || kept.seats < old.seats;
  });
  if (!switching && touched.length === 0) return setup;

  let busy: Busy[];
  try {
    busy = await busyTimes(store, now);
  } catch {
    return "error";
  }
  if (switching && busy.some((b) => b.product === productId && b.end > now)) return "kind";
  for (const old of touched) {
    const taken = seatsTaken(busy, productId, old.start);
    if (taken === 0) continue;
    const kept = setup.kind === "live" ? setup.sessions.find((s) => s.id === old.id) : undefined;
    if (!kept || kept.start !== old.start || kept.minutes !== old.minutes) return "booked";
    if (kept.seats < taken) return "booked_seats";
  }
  return setup;
}

// ---- The lock around a check and a write ---------------------------------

/** The one reply of a single command, in a reply list of exactly one; UnknownReplyError otherwise. */
async function onlyReply(command: (string | number)[], what: string): Promise<unknown> {
  const one = repliesFor(await redisPipeline([command]), 1);
  if (!one) throw new UnknownReplyError(what);
  return one[0];
}

/**
 * A store's lock, as its holder keeps it: the key and the value only this
 * holder wrote (claimValue, lib/claim-mark.ts: the time it was taken in
 * milliseconds, then a random part), so it is let go, made to last again and
 * fenced only while it is still this holder's (Claude 6, the two notes left
 * open on #3240). The value starts with the time, so a lock left behind is
 * still told by its age.
 */
type CallLock = { key: string; token: string };

const LOCK_SECONDS = 15;
/**
 * Replaces the lock's value only while it still holds the one given, with a
 * fresh expiry, in one step on the Redis side: a take-over of a lock left
 * behind (the value read with GET), so two requests that read the same one
 * cannot both take it; and a holder making its own lock last again. The first
 * line names the script for the local stand-in (lib/redis-memory.ts).
 */
const LOCK_SWAP = '-- marktmorgen:call-lock-swap:v1\nif redis.call("GET", KEYS[1]) == ARGV[1] then redis.call("SET", KEYS[1], ARGV[2], "EX", ARGV[3]) return 1 else return 0 end';
/** Writes a hold into the diary only while the lock is still the writer's, in one step. */
const HOLD_IF_LOCKED = '-- marktmorgen:call-hold-if-locked:v1\nif redis.call("GET", KEYS[1]) == ARGV[1] then redis.call("HSET", KEYS[2], ARGV[2], ARGV[3]) return 1 else return 0 end';

/** One of the scripts above: exactly 1 (done) or 0 (not ours); any other reply throws UnknownReplyError (rule 24). */
async function scriptDone(command: (string | number)[], what: string): Promise<boolean> {
  const got = await onlyReply(command, what);
  if (got === 1) return true;
  if (got === 0) return false;
  throw new UnknownReplyError(what);
}

/**
 * Takes the store's lock: the lock when it is ours, null when somebody else
 * holds it. Each reply is read exactly (CX-123 rule 24; Claude 6, audit round
 * 5): only "OK" to the SET NX takes the lock and nil is somebody else's; any
 * other answer throws UnknownReplyError, and the caller refuses, opening no
 * checkout and writing no move. A held lock is taken over only when its GET
 * is a time in milliseconds that is 15 seconds old, and only when the swap
 * finds that same value still there (LOCK_SWAP): a request that read the same
 * lock left behind and took it over first keeps it. A GET in another shape,
 * or one that says the lock is gone while SET NX still says it is held, is
 * never read as a lock left behind.
 */
async function takeLock(callsId: string): Promise<CallLock | null> {
  const key = lockKey(callsId);
  const take = async (): Promise<CallLock | null> => {
    const token = claimValue();
    const got = await onlyReply(["SET", key, token, "NX", "EX", LOCK_SECONDS], "a call lock's SET NX");
    if (got === "OK") return { key, token };
    if (got === null) return null;
    throw new UnknownReplyError("a call lock's SET NX");
  };
  // Another buyer of this store may be picking a time right now. They hold
  // the lock for a second or two, so wait for it rather than turn this one
  // away over a time nobody took.
  for (let attempt = 0; attempt < 12; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 250));
    const lock = await take();
    if (lock) return lock;
  }
  const held = await onlyReply(["GET", key], "a call lock's GET");
  // Gone since: tried once more, never taken over.
  if (held === null) return take();
  if (typeof held !== "string" || !/^\d{1,16}(\.\d{1,9})?$/.test(held)) throw new UnknownReplyError("a call lock's GET");
  // A lock left behind by a request that died is taken over after 15 seconds.
  if (Date.now() - Number(held) < LOCK_SECONDS * 1000) return null;
  const token = claimValue();
  return (await scriptDone(["EVAL", LOCK_SWAP, 1, key, held, token, LOCK_SECONDS], "a call lock's take-over")) ? { key, token } : null;
}

/**
 * Makes the lock last another LOCK_SECONDS, only while it is still ours, with
 * a value of the time now, so it is not read as left behind meanwhile. Called
 * right before the steps that sell or move a time: a Stripe reading can take
 * longer than the lock lasts, and a lock taken over since is no longer ours to
 * act on. False when it is not ours any more; throws on a reply in another
 * shape. Either way the caller refuses and writes nothing.
 */
async function keepLock(lock: CallLock): Promise<boolean> {
  const token = claimValue();
  if (!(await scriptDone(["EVAL", LOCK_SWAP, 1, lock.key, lock.token, token, LOCK_SECONDS], "a call lock's renewal"))) return false;
  lock.token = token;
  return true;
}

/**
 * Lets go of the lock only while it still holds our value (lib/redis-lock.ts
 * releaseLock, one script): a lock that ran out and was taken by the next
 * request is never deleted by us. When the script cannot run, the lock runs out
 * at its own 15 seconds. Never throws.
 */
async function dropLock(lock: CallLock): Promise<void> {
  await releaseLock({ key: lock.key, token: lock.token, ttlSeconds: LOCK_SECONDS });
}

/**
 * Whether the call a request read before taking the lock is still the call as
 * saved (issue #3983): the store and the product are read again, exactly, once
 * the lock is ours. A creator's change (fewer seats, a session taken off, other
 * hours) is written under the same lock (withCallLock), so a booking or a move
 * that read the call before it is refused, never checked against the old one.
 * "unknown" when the store or the product cannot be read exactly (rule 24).
 */
async function callUnchanged(store: Store, productId: string, read: CallSetup): Promise<boolean | "unknown"> {
  const now = await storeForEmail(storeRef(store));
  if (!now || now.callsId !== store.callsId) return "unknown";
  const listing = await readListingExactly(now, productId);
  if (listing === "unknown") return "unknown";
  return Boolean(listing?.call) && JSON.stringify(listing?.call) === JSON.stringify(read);
}

/**
 * Runs a creator's check of a call change against what buyers booked, and its
 * write, under the store's calendar lock, the one a booking and a move take
 * (issue #3983): no buyer books between the check and the write. `keep` makes
 * the lock last again right before the write and says false when it is not
 * ours any more; then nothing is written. A store with no calendar yet has no
 * booking to keep and runs without a lock. "error" when the lock cannot be had
 * or read: nothing ran.
 */
export async function withCallLock<T>(store: Store | null, work: (keep: () => Promise<boolean>) => Promise<T>): Promise<T | "error"> {
  if (!store?.callsId) return work(async () => true);
  let lock: CallLock | null;
  try {
    lock = await takeLock(store.callsId);
  } catch (error) {
    console.error("taking a call's lock for a change failed", error);
    return "error";
  }
  if (!lock) return "error";
  const held = lock;
  try {
    return await work(async () => {
      try {
        return await keepLock(held);
      } catch {
        return false;
      }
    });
  } finally {
    await dropLock(held);
  }
}

/**
 * Closes a checkout opened under a lock that was not ours any more by the
 * time its hold was to be written. Its address was never handed out, so
 * nobody can have paid it; true only when Stripe says it is expired.
 */
async function closeUnheld(account: string, session: string): Promise<boolean> {
  try {
    const closed = await onAccount("POST", account, `/checkout/sessions/${encodeURIComponent(session)}/expire`, new URLSearchParams());
    return closed.status === "expired";
  } catch (error) {
    console.error("closing a call checkout whose lock was lost failed", error);
    return false;
  }
}

/**
 * Whether this store's bookings write to anybody.
 *
 * Every store does, but the demo store (lib/house-store.ts), whose checkout
 * takes any address and charges nothing: a confirmation from it would be a
 * way to send mail to anybody who was typed into it, and its own owner is an
 * address nobody reads. Its buyers are given the time and the meeting link on
 * the page instead, which is where a booking shows them anyway.
 */
function writesAboutBookings(store: Store): boolean {
  return isSenderConfigured() && !isHouseStore(store);
}

export type HoldResult =
  | { ok: true; url: string; session: string }
  | { ok: false; reason: "taken" | "invalid" | "unavailable" | "error" | "host-changed" };


/**
 * Holds a seat and opens a checkout for it, on the creator's account.
 *
 * The time is checked again here, against fresh data, because a page that
 * listed it a minute ago may be out of date. A short lock around the check
 * and the hold stops two buyers from winning the same seat at once — the
 * only seat of a one-to-one call, or the last of a group call.
 */
/**
 * The checkout of one booking, as Stripe is sent it: its price, what the
 * store needs to know about it, and — for a session from a package — the
 * coupon that makes it free. Kept apart from the holding of the time so the
 * same request can be checked against Stripe itself (app/api/verify/stripe).
 */
export function callCheckoutBody(input: {
  store: Store;
  product: Product;
  start: number;
  end: number;
  buyerTz: string;
  origin: string;
  via: { aff: string; rate: number } | null;
  fromPackage: { id: string; coupon: string; email: string; back: string } | null;
  /** The channel this sale is credited to, as Stripe metadata (lib/visit-channel.ts). */
  channel?: Record<string, string>;
  /** A team booking: its hosts' ids and the claim on their time, kept on the sale so the ledger knows them. */
  team?: { hosts: string[]; claim: string } | null;
  /** The affiliate a lead is credited to once the call takes place, where the store pays per booking (lib/affiliate-leads.ts). */
  lead?: string | null;
  /**
   * A discount code on a booking with a deposit (lib/deposit-code.ts): off
   * the whole price, already read and figured; the deposit is never more
   * than the discounted price, and the rest is what is left of it.
   */
  code?: { id: string; code: string; figures: DepositFigures } | null;
  /**
   * The length the buyer chose, on a call with several (lib/call-lengths.ts,
   * bookingLength): its price is what is charged, and the length is said on
   * the line and kept on the sale. None: the product's own price.
   */
  length?: { minutes: number; cents: number } | null;
}): URLSearchParams {
  const { store, product, start, end, buyerTz, origin } = input;
  const pkg = input.fromPackage;
  const length = product.call?.lengths?.length ? input.length ?? null : null;
  const priceCents = length ? length.cents : product.priceCents;
  // Said in the buyer's own time zone: they are the one reading Stripe's page,
  // in the store's language (lib/store-language.ts). The same title is kept
  // on the sale, as what the buyer saw.
  const lang = LANGUAGES[parseLanguage(store.language)];
  const when = `${readableTime(start, buyerTz, lang.locale)} (${zoneName(start, buyerTz, lang.locale)})`;
  // Never from a package: the package was the payment.
  const code = pkg ? null : input.code ?? null;
  const due = pkg
    ? { cents: priceCents, rest: 0 }
    : code
      ? { cents: code.figures.charged, rest: code.figures.rest }
      : chargeNow({ priceCents, currency: store.currency, deposit: product.call?.deposit ?? null, inPerson: Boolean(product.call?.place) });
  // A call with several lengths says the one chosen, in the store's language, on Stripe's page and on the sale.
  const name = `${product.title}${length ? bookingWords(store.language).chosenLength(length.minutes) : ""} \u2014 ${when}`;
  const body = new URLSearchParams({
    mode: "payment",
    locale: lang.stripe,
    "line_items[0][quantity]": "1",
    // In the store's own currency (lib/money.ts), like every price it has.
    "line_items[0][price_data][currency]": store.currency,
    // A deposit on an in-person booking (lib/call-deposit.ts): only it is charged here; the rest is paid in person.
    "line_items[0][price_data][unit_amount]": String(due.cents),
    "line_items[0][price_data][product_data][name]": name.slice(0, 250),
    "metadata[store]": store.handle,
    "metadata[product]": product.id,
    "metadata[title]": name.slice(0, 480),
    "metadata[kind]": "call",
    ...Object.fromEntries(Object.entries(input.channel ?? {}).map(([key, value]) => [`metadata[${key}]`, value])),
    "metadata[start]": String(start),
    "metadata[end]": String(end),
    "metadata[tz]": buyerTz,
    "payment_intent_data[metadata][store]": store.handle,
    "payment_intent_data[metadata][product]": product.id,
    "payment_intent_data[metadata][kind]": "call",
    "payment_intent_data[metadata][start]": String(start),
    success_url: `${origin}/@${store.handle}/thanks?session_id={CHECKOUT_SESSION_ID}`,
    // Back from Stripe's page, the length chosen is still chosen (3.3.7).
    cancel_url: `${origin}/@${store.handle}/book/${product.id}${length && length.minutes !== product.call?.minutes ? `?length=${length.minutes}` : ""}`,
  });
  if (product.summary) body.set("line_items[0][price_data][product_data][description]", product.summary);
  // The creator's cancellation deadline (lib/call-setup.ts, cancelHours): said before paying; never for a session from a package, which pays nothing here.
  // A time already inside it when booked is told so, never promised a refund nobody owes.
  const cancelHours = pkg ? 0 : product.call?.cancelHours ?? 0;
  const cancelLate = cancelHours > 0 && start - Date.now() < cancelHours * 3_600_000;
  if (due.rest > 0 || code || cancelHours) {
    // Said on Stripe's own page, before paying, and kept on the sale for the creator.
    const said = formatMoney(due.rest, store.currency, lang.locale);
    const bw = bookingWords(store.language);
    // The creator's own summary first, then the sentence, kept whole within Stripe's 500 characters.
    // With a code, what it took off the whole price is said too (the owner's decision of 2 November 2026).
    const sentence = [
      code ? bw.codeOffPrice(code.code, formatMoney(code.figures.off, store.currency, lang.locale)) : "",
      due.rest > 0 ? bw.depositRest(said, store.name) : "",
      cancelHours ? (cancelLate ? bw.cancelTooLate(cancelHours, store.name) : bw.cancelPolicy(cancelHours, store.name)) : "",
    ].filter(Boolean).join(" ");
    const summary = product.summary ? product.summary.slice(0, Math.max(0, 500 - sentence.length - 3)) : "";
    body.set("line_items[0][price_data][product_data][description]", summary ? `${summary} \u2014 ${sentence}` : sentence.slice(0, 500));
    if (due.rest > 0) {
      body.set("metadata[deposit]", String(due.cents));
      body.set("metadata[rest]", String(due.rest));
      body.set("payment_intent_data[metadata][rest]", String(due.rest));
    }
    if (cancelHours) {
      // The promise as made, kept on the sale: the confirmation and any refund read it from there (lib/call-setup.ts, readCancelPromise).
      body.set("metadata[cancel_hours]", String(cancelHours));
      if (cancelLate) body.set("metadata[cancel_late]", "1");
    }
    if (code) {
      // The whole price, the code and what it took off, on the sale for the creator's orders.
      body.set("metadata[price]", String(priceCents));
      body.set("metadata[code]", code.code);
      body.set("metadata[code_off]", String(code.figures.off));
      body.set("payment_intent_data[metadata][code]", code.code);
    }
  }
  if (length) body.set("metadata[minutes]", String(length.minutes));
  if (input.team) {
    body.set("metadata[hosts]", input.team.hosts.join(","));
    body.set("metadata[claim]", input.team.claim);
  }
  if (pkg) {
    body.set("discounts[0][coupon]", pkg.coupon);
    body.set("customer_email", pkg.email);
    body.set("metadata[package]", pkg.id);
    body.set("cancel_url", pkg.back);
    // Nothing is paid, so Stripe makes no payment of it to carry these.
    for (const key of [...body.keys()]) if (key.startsWith("payment_intent_data")) body.delete(key);
  } else if (store.hasDiscounts && due.rest === 0 && !code) body.set("allow_promotion_codes", "true");
  // With a deposit, Stripe's box would take a code off the deposit alone: the code is typed on the booking page instead and taken off the whole price (lib/deposit-code.ts).
  // Sent by an affiliate: credited to them, at today's share (lib/affiliates.ts).
  // A booking is one product, with nothing else able to ride along, so a
  // share of nothing is a sale that earns nothing and is not written down.
  if (input.via && input.via.rate > 0 && !pkg) {
    body.set("metadata[via]", input.via.aff);
    body.set("metadata[via_rate]", String(input.via.rate));
    body.set("payment_intent_data[metadata][via]", input.via.aff);
  }
  // A lead, where the store pays per call that takes place: carried whatever the share, never from a package,
  // whose purchase was the sale, and credited only once Stripe says it is paid (confirmBooking).
  if (input.lead && /^[0-9a-f]{12}$/.test(input.lead) && !pkg) body.set("metadata[lead_via]", input.lead);
  // What the creator wants to know before the call, asked before paying.
  applyCheckoutFields(body, product.fields);
  applyTax(store, body);
  // Not for a session from a package: nothing is paid, so there is nothing to
  // invoice, and the package's own checkout already asked (lib/call-packages.ts).
  if (!pkg) applyTaxDocuments(store, body, false);
  // A paid booking: the buyer's full billing address (790 [IV2]); never for a session from a package, which charges nothing.
  if (!pkg) askBillingAddress(body);
  onlyInstantMethods(body);
  inTheCurrencyShown(body);
  // Stripe will not keep a checkout open for less than half an hour, counted
  // from when it makes it, so the closing time is set at the last moment;
  // the hold is counted from after, and lasts a minute longer, so the time
  // is never released while the page that pays for it is still open.
  body.set("expires_at", String(checkoutClosesAt()));
  return body;
}

/**
 * The listed site an embedded calendar booked from, kept on the sale: written
 * after everything else (the platform's share included, lib/platform-share.ts),
 * and only while Stripe's fifty metadata fields have room, as
 * lib/store-checkout.ts writes it, so it is never what stops a booking.
 */
export function keepEmbedSite(body: URLSearchParams, site: string | null | undefined, fromPackage: boolean): void {
  if (!site || !/^https:\/\//.test(site) || fromPackage) return;
  // Back from Stripe's page, the listed site stays with the booking page, so a second try is still the site's (3.3.7).
  const cancel = body.get("cancel_url");
  if (cancel) {
    const url = new URL(cancel);
    url.searchParams.set("site", site.slice(0, 700));
    body.set("cancel_url", url.toString());
  }
  if ([...body.keys()].filter((key) => key.startsWith("metadata[")).length >= 50) return;
  body.set("metadata[embed_site]", site.slice(0, 300));
}

/** The API version a checkout with nothing to pay is made at (lib/call-packages.ts). */
export const NO_COST_VERSION = "2026-08-26.dahlia";

export async function holdAndCheckout(input: {
  store: Store;
  product: Product & { call: CallSetup };
  start: number;
  buyerTz: string;
  origin: string;
  /**
   * On a team that lets buyers choose (lib/team-scheduling-rules.ts,
   * chosenTeam): the host's position and name as the page showed them; only
   * that host is held, or the booking is refused as "host-changed".
   */
  host?: { key: string; label: string } | null;
  /** A discount code on a booking with a deposit, already read and figured (lib/deposit-code.ts). */
  code?: { id: string; code: string; figures: DepositFigures } | null;
  /** The affiliate whose link the buyer followed, and the share it earns. */
  via?: { aff: string; rate: number } | null;
  /** The affiliate a lead is credited to once the call takes place (callCheckoutBody). */
  lead?: string | null;
  /**
   * A session from a package already paid for (lib/call-packages.ts): the
   * checkout carries a coupon for the whole of it, so nothing is charged, and
   * the package's address, so the booking is theirs.
   */
  fromPackage?: { id: string; coupon: string; email: string; back: string } | null;
  /** The channel this sale is credited to, as Stripe metadata (lib/visit-channel.ts channelOfRequest). */
  channel?: Record<string, string>;
  /** The length the buyer chose, in minutes, on a call with several (lib/call-lengths.ts); none is the setup's own. */
  minutes?: unknown;
  /** The listed site the calendar embedded there booked from, already checked against the creator's list (app/api/store/book). */
  embedSite?: string | null;
}): Promise<HoldResult> {
  const { store, product, start, origin } = input;
  if (!store.stripeAccountId || !store.callsId || !isRedisConfigured()) return { ok: false, reason: "unavailable" };
  // Weekly hours: the length chosen, at its own price, or the booking is refused, never charged at another length's price.
  const booked = product.call.kind === "weekly" ? bookingLength(product.call, product.priceCents, input.minutes) : null;
  if (product.call.kind === "weekly" && !booked) return { ok: false, reason: "invalid" };
  // Another length than the setup's own is never had from a package, with a deposit or with a code, whose figures are the product's own price.
  const other = booked !== null && booked.minutes !== product.call.minutes;
  if (other && (input.fromPackage || product.call.deposit || input.code)) return { ok: false, reason: "invalid" };
  // Every check below, and the hold, are at the chosen length.
  const setup: CallSetup = booked ? { ...product.call, minutes: booked.minutes } : product.call;
  const length = lengthAt(setup, start);
  // A dated session the creator has since taken off.
  if (length === null) return { ok: false, reason: "taken" };
  const end = start + length;
  const buyerTz = isTimeZone(input.buyerTz) ? input.buyerTz : setup.tz;

  const whole = await activeTeam(store, product).catch(() => "closed" as const);
  if (whole === "closed") return { ok: false, reason: "unavailable" };
  // The host the buyer chose, never anyone else: a team edited since the page was drawn is said, not guessed.
  const chosen = whole && input.host?.key ? chosenTeam(whole, input.host.key, input.host.label) : null;
  if (chosen === "changed") return { ok: false, reason: "host-changed" };
  const team = chosen ?? whole;
  // A team's hosts' times are read at the setup's own length (lib/call-lengths.ts).
  if (team && other) return { ok: false, reason: "invalid" };

  // Counted as orders, admitted before anything is held or opened: nobody is stopped while paying.
  const admitted = await admitOrders(store, CALL_ORDER_UNITS);
  // Past the store's orders the buyer is told the call cannot be booked right now, and nothing is charged.
  if (!admitted.ok) return { ok: false, reason: "unavailable" };

  // A lock that cannot be read is not ours: refused, and nothing is opened. It is not let go either (it may be
  // somebody else's); it runs out at its own 15 seconds.
  let lock: CallLock | null;
  try {
    lock = await takeLock(store.callsId);
  } catch (error) {
    console.error("taking a call's lock failed", error);
    return { ok: false, reason: "error" };
  }
  if (!lock) return { ok: false, reason: "taken" };

  // A team booking's claim on its hosts' time, once taken: let go again if no checkout comes of it.
  let claimed: { hosts: string[]; claim: string } | null = null;
  // An ordinary weekly booking's claim on the store owner's time, the same way (claimOwner).
  let owned: { claim: string; fresh: boolean } | null = null;
  let opened = false;
  try {
    // Read once the lock is ours, so the check is about this moment: the call as saved now, too (issue #3983).
    const unchanged = await callUnchanged(store, product.id, product.call);
    if (unchanged === "unknown") return { ok: false, reason: "error" };
    if (!unchanged) return { ok: false, reason: "taken" };
    const now = Date.now();
    if (team) {
      try {
        const read = await readBusy(store, now);
        // Inside the lock nobody waits on a calendar: the reading the page just made is used.
        const ctx = await teamContext(store, product, team, [...read.busy, ...read.sessions, ...read.blocked], now, { refresh: false });
        if (!teamBookable(setup, team, ctx.states, now, start)) return { ok: false, reason: "taken" };
        const held = await holdTeam({ store, product, ctx, start, end, claim: newClaimId(), holdMs: HOLD_SECONDS * 1000, now });
        if (!held.ok) return { ok: false, reason: held.reason };
        claimed = { hosts: held.hosts, claim: held.claim };
      } catch {
        return { ok: false, reason: "error" };
      }
    } else {
      let busy: Busy[];
      let claims: HostClaim[] = [];
      try {
        const read = await readBusy(store, now);
        // Weekly hours: the owner's time other stores claimed is busy too, read once the lock is ours (ownerClaims).
        if (setup.kind === "weekly") claims = await ownerClaims(store, now);
        busy = against(product, read.busy, read.sessions, [...read.blocked, ...elsewhere(claims, read.busy, groupOf(store, product))], ownerOf(store));
      } catch {
        return { ok: false, reason: "error" };
      }
      if (!isBookable(setup, now, busy, start, product.id)) return { ok: false, reason: "taken" };
      if (setup.kind === "weekly") {
        // Held as the diary holds it (HOLD_SECONDS, a minute past the checkout's close), counted from the lock, and a little
        // more (CLAIM_MARGIN_MS), as a team hold's claim is (Claude 6's MEDIUM 1 on #3490): a buyer confirmed only by the
        // mail job never leaves the owner free on other stores meanwhile. The store's own diary does not read it as busy
        // while the hold stands (elsewhere), and a released hold lets it go at once (releaseOwnHold).
        const taken = await claimOwner(store, { id: product.id, call: setup }, start, end, now + HOLD_SECONDS * 1000 + CLAIM_MARGIN_MS, claims, now);
        if (!taken.ok) return { ok: false, reason: taken.reason };
        owned = { claim: taken.claim, fresh: taken.fresh };
      }
    }

    const pkg = input.fromPackage ?? null;
    const body = callCheckoutBody({ store, product, start, end, buyerTz, origin, via: input.via ?? null, fromPackage: pkg, channel: input.channel, team: claimed, length: booked, lead: input.lead ?? null, code: input.code ?? null });
    // Kept on the sale, so the ledger knows the claim on the owner of a booking whose hold ran out (callFromRow).
    if (owned) body.set("metadata[own_claim]", owned.claim);
    // The share of the sale, when the store's plan has one (lib/platform-share.ts).
    // A session from a package pays nothing here: its share was taken on the package.
    if (!pkg) {
      // A code typed on the booking page is already off the amount, and Stripe's page offers none then.
      const mayComeOff = store.hasDiscounts && shareBps(store) > 0 && !input.code ? await codesMayTakeOff(store.stripeAccountId, store.currency) : [];
      applyShare(body, store, { recurring: false, least: leastPaid(linesTotal(body).cents, mayComeOff) });
    }
    // Kept on the sale last, after the share (keepEmbedSite).
    keepEmbedSite(body, input.embedSite, Boolean(pkg));

    // A session from a package is a checkout with nothing to pay, which Stripe
    // takes only at API version 2023-08-16 or later
    // (docs.stripe.com/payments/checkout/no-cost-orders). A creator's own
    // account may default to an older one, so that checkout names its version.
    const account = store.stripeAccountId;
    // A store with reminders on: Stripe asks the buyer whether they want to
    // hear from the creator, and a buyer who said yes and left gets one email
    // leading back to the times still open (lib/checkout-recovery.ts). The
    // checkout keeps its own closing time, which the hold is counted from.
    let asking = !pkg && recoveryOn(store) && store.recovery.asks;
    if (asking) askForCallReminder(body);
    // The readings above can outlast the lock: the checkout is opened only while it is still ours, made to last
    // again for the opening and the hold. Taken over since, somebody else may have checked this time without us.
    if (!(await keepLock(lock))) return { ok: false, reason: "error" };
    const open = () => onAccount("POST", account, "/checkout/sessions", body, pkg ? NO_COST_VERSION : undefined);
    const session = await openKeepingTheSale(body, async () => {
      try {
        return await open();
      } catch (error) {
        if (!asking || !refusedRecovery(error)) throw error;
        // Stripe decides which accounts it asks for consent for: refused, the call still sells.
        console.error("call checkout refused the reminder fields; opened without them", error);
        withoutCallReminder(body);
        asking = false;
        return open();
      }
    });
    if (typeof session.url !== "string" || !session.url || typeof session.id !== "string") {
      return { ok: false, reason: "error" };
    }
    // A checkout that can be paid keeps its hosts' claim, whatever happens next.
    opened = true;
    const until = Date.now() + HOLD_SECONDS * 1000;
    const entry: Entry = { s: start, e: end, until, session: session.id, p: product.id, ...(claimed ? { h: claimed.hosts, c: claimed.claim } : {}), ...(owned ? { o: owned.claim } : {}) };
    // The hold is written only while the lock is still ours, in one step. A checkout can take longer to open than
    // the lock lasts, and a lock taken over meanwhile means another buyer may have checked this time without this
    // hold: then the checkout, whose address was never handed out, is closed at Stripe and the booking refused. A
    // reply in another shape is refused the same way (rule 24); a hold it may have written runs out by itself.
    let held = false;
    try {
      held = await scriptDone(["EVAL", HOLD_IF_LOCKED, 2, lock.key, busyKey(store.callsId), lock.token, session.id, JSON.stringify(entry)], "a call hold's write");
    } catch (error) {
      console.error("writing a call's hold failed", error);
    }
    if (!held) {
      // Closed for certain: nobody can pay it, so its hosts get the time back.
      if (await closeUnheld(account, session.id)) opened = false;
      return { ok: false, reason: "error" };
    }
    // Once the checkout can no longer be open, the mail job looks at it: a
    // buyer who paid and never came back is confirmed then.
    await planCheck(store.callsId, store.handle, session.id, start, until + 60_000).catch((error) =>
      console.error("planning a booking check failed", error),
    );
    return { ok: true, url: session.url, session: session.id };
  } catch (error) {
    console.error("holding a call failed", error);
    return { ok: false, reason: "error" };
  } finally {
    // No checkout was opened for the claim: nobody can pay for it, so its hosts get the time back.
    if (claimed && !opened) await releaseClaim(claimed.hosts, claimed.claim).catch(() => {});
    // The same for the owner's, when this hold made it: a group call's shared claim another seat holds stays.
    if (owned && owned.fresh && !opened) await releaseClaim([ownerOf(store)], owned.claim).catch(() => {});
    await dropLock(lock);
  }
}

export type Offer = {
  /** Weekly hours: open times, by the creator's day. */
  days: ReturnType<typeof openSlots>;
  /** Group calls: seats left at each open time, by start. */
  left: Record<string, number>;
  /** Dated sessions still on sale. */
  sessions: ReturnType<typeof openSessions>;
};

function offerFrom(product: CallListing, now: number, seats: TeamBusy[], sessions: Busy[], blocked: Busy[], owner = ""): Offer {
  const setup = product.call;
  if (setup.kind === "live") return { days: [], left: {}, sessions: openSessions(setup, now, seats, product.id) };
  const days = openSlots(setup, now, against(product, seats, sessions, blocked, owner), product.id);
  const left: Record<string, number> = {};
  if (setup.seats > 1) {
    for (const day of days) {
      for (const start of day.starts) left[String(start)] = setup.seats - seatsTaken(seats, product.id, start);
    }
  }
  return { days, left, sessions: [] };
}

/**
 * Every open time or session for a call product, or null when it cannot be
 * read, and the paid calls read on the way, for catchUpBookings.
 */
export async function slotsForProduct(store: Store, product: CallListing, pick?: { key: string } | null, minutes?: number | null) {
  // One of a call's lengths (lib/call-lengths.ts): its times, at that length. Never on a team, whose hosts' times are read
  // at the setup's own length: there the length asked is not read, and `team` says so, so the page offers no lengths.
  const atLength = Boolean(minutes && product.call.kind === "weekly" && minutes !== product.call.minutes && product.call.lengths?.some((l) => l.minutes === minutes));
  try {
    const now = Date.now();
    const { busy, paid, blocked, sessions } = await readBusy(store, now);
    const whole = await activeTeam(store, product);
    // A team event type the plan or the team no longer allows: nothing on offer.
    if (whole === "closed") return { days: [], left: {}, sessions: [], paid, team: true };
    if (atLength && !whole) product = { ...product, call: { ...product.call, minutes: minutes as number } };
    if (whole) {
      // A team that lets buyers choose: who they may pick, and only the chosen host's times once they have.
      const hosts = hostChoices(whole);
      const picked = pick?.key ? hosts.find((h) => h.key === pick.key) ?? null : null;
      const narrowed = picked ? chosenTeam(whole, picked.key, picked.label) : null;
      const team = narrowed && narrowed !== "changed" ? narrowed : whole;
      // The page is where each host's calendar is read again, when its last reading is old.
      const ctx = await teamContext(store, product, team, [...busy, ...sessions, ...blocked], now, { refresh: true });
      return { days: teamDays(product.call, ctx, now), left: {}, sessions: [], paid, hosts, picked, team: true };
    }
    // The owner's time other stores claimed is not read here, on every visit: the hold reads it, inside the order, and
    // refuses a time sold there meanwhile as just taken (owner's decision of 16 November 2026 on #3490).
    return { ...offerFrom(product, now, busy, sessions, blocked, ownerOf(store)), paid, team: false };
  } catch {
    return null;
  }
}

/**
 * The times a booking may move to: everything open, counted as if its own
 * seat were already free — so a one-hour call can move half an hour later —
 * and never the time it already has.
 */
export async function slotsForMove(
  store: Store,
  product: CallListing,
  session: string,
  current: number,
  /** How long the booking is, in milliseconds: times are offered at the booking's own length (lib/call-lengths.ts, ownLength). */
  bookedMs: number,
): Promise<Offer | null> {
  const kept = ownLength(product.call, bookedMs);
  if (kept === "unknown") return null;
  // The team is read as it is kept, at the call's own length, as moveBooking reads it; only its hosts' times are read at the
  // length paid for. Read at the paid length, a host stretch shorter than it would drop the whole team, and the page would
  // fall back to the store's hours, which the move then refuses.
  const listed = product;
  if (kept !== null) product = { ...product, call: { ...product.call, minutes: kept } };
  try {
    const now = Date.now();
    const { busy, paid, blocked, sessions } = await readBusy(store, now);
    // A team booking moves with the host it has: only their free times are offered. The
    // team as it was saved is used, so a plan that now allows fewer never takes a buyer's move away.
    const own = busy.find((b) => b.session === session && b.hosts && b.claim);
    const team = own ? await teamForMove(store, listed) : null;
    if (team && own && own.hosts && own.claim) {
      const ctx = await teamContext(store, product, team, [...busy, ...sessions, ...blocked], now, { refresh: true, except: { session, claims: teamClaims(own.claim, paid, session) } });
      return { days: teamMoveDays(product.call, ctx, own.hosts, current, now), left: {}, sessions: [] };
    }
    // The owner's time other stores claimed is read by the move itself, inside the order (moveBooking), not on a visit.
    const offer = offerFrom(product, now, busy.filter((b) => b.session !== session), sessions, blocked, ownerOf(store));
    return {
      days: offer.days
        .map((day) => ({ ...day, starts: day.starts.filter((start) => start !== current) }))
        .filter((day) => day.starts.length > 0),
      left: offer.left,
      sessions: offer.sessions.filter((s) => s.start !== current),
    };
  } catch {
    return null;
  }
}

// ---- Moving a booking ------------------------------------------------------

/** Where a buyer moves their booking. The checkout session is the key, as on the thanks page. */
export function moveLink(origin: string, store: Store, productId: string, session: string): string {
  return `${origin}/@${store.handle}/book/${productId}?move=${encodeURIComponent(session)}`;
}

/**
 * Whether a booking at `start` may still be moved by its buyer: before the
 * creator's notice runs out, fewer than MAX_MOVES times, and — for a dated
 * session — only when there is another session to go to.
 */
export function canMove(setup: CallSetup, start: number, moves: number, now = Date.now()): boolean {
  return whyNotMove(setup, start, moves, now) === null;
}

/** Why a booking cannot be moved any more, or null when it can. */
export function whyNotMove(
  setup: CallSetup,
  start: number,
  moves: number,
  now = Date.now(),
): "limit" | "late" | "nowhere" | null {
  if (moves >= MAX_MOVES) return "limit";
  if (now > movableUntil(setup, start)) return "late";
  if (setup.kind === "live") {
    const closes = setup.noticeHours * 3600_000;
    if (!setup.sessions.some((s) => s.start !== start && s.start - closes > now)) return "nowhere";
  }
  return null;
}

export type MoveResult =
  | { ok: true; start: number; end: number; moves: number }
  | { ok: false; reason: "late" | "limit" | "same" | "taken" | "unavailable" | "error" };

/**
 * Moves a paid booking to another open time, for its buyer.
 *
 * `booked` is the booking as Stripe has it, read by the caller from the
 * checkout session. The move record is read again inside the lock, so two
 * tabs moving the same booking at once cannot both count as the first move,
 * and the new time is checked the way a new booking is. The old seat is let
 * go in the same step, and both people are told, with a new calendar file.
 */
export async function moveBooking(input: {
  store: Store;
  product: CallListing;
  session: string;
  booked: { start: number; end: number; email: string | null; buyerTz: string };
  start: number;
  origin: string;
  /** The package the session came from (metadata[package], packageOf): a move can write its mark first. */
  fromPackage?: string;
}): Promise<MoveResult> {
  const { store, product, session, start, origin } = input;
  const setup = product.call;
  if (!store.callsId || !isRedisConfigured()) return { ok: false, reason: "unavailable" };
  const length = lengthAt(setup, start);
  if (length === null) return { ok: false, reason: "taken" };
  let end = start + length;
  const callsId = store.callsId;
  // Moves keep their hosts, so the team as it was saved is used whatever the plan allows now. A team that cannot be read
  // is not known, never "no team" (rule 24): moved by the store's own hours, its hosts' claim would be let go below.
  let team: Awaited<ReturnType<typeof teamForMove>>;
  try {
    team = await teamForMove(store, product);
  } catch (error) {
    console.error("reading a moved booking's team failed", error);
    return { ok: false, reason: "error" };
  }

  // As in holdAndCheckout: a lock that cannot be read refuses the move, and is left to run out.
  let lock: CallLock | null;
  try {
    lock = await takeLock(callsId);
  } catch (error) {
    console.error("taking a call's lock for a move failed", error);
    return { ok: false, reason: "error" };
  }
  if (!lock) return { ok: false, reason: "taken" };
  let from: { start: number; end: number; moves: number };
  /** A team booking's hosts, whom it keeps. */
  let teamHosts: string[] | null = null;
  // What is claimed at the new time, of its hosts or of the store's owner, under a claim of its own (moveClaimId; a group
  // seat joins its new time's), and whether this move made it, so that one not written gives it back.
  let taken: { hosts: string[]; claim: string; fresh: boolean } | null = null;
  // The claims at its other times, let go once the move is written.
  const letGo: { hosts: string[]; claims: string[] }[] = [];
  try {
    // The call as saved now, read once the lock is ours (issue #3983): a move that read it before a change is refused.
    const unchanged = await callUnchanged(store, product.id, product.call);
    if (unchanged === "unknown") return { ok: false, reason: "error" };
    if (!unchanged) return { ok: false, reason: "taken" };
    const now = Date.now();
    const recorded = (await readMoves([session])).get(session);
    from = recorded
      ? { start: recorded.s, end: recorded.e, moves: recorded.n }
      : { start: input.booked.start, end: input.booked.end, moves: 0 };
    if (recorded && recorded.s === start && recorded.n >= 1) {
      // The same move asked again. A move refused after its key was kept (writeMove's reply and read-back both unknown,
      // or the diary write below failed) leaves the diary at the time before it: that move is finished now, from the
      // diary's time and counted once, through every step below, instead of answering "same" for good. Read exactly
      // (readDiary, entryOf): an unknown diary throws and refuses. Only a diary holding this booking at another time
      // and nowhere at the new one is half-written; anything else is the same move, done.
      const mine = readEntries(await readDiary(callsId)).filter(({ entry }) => entry.session === session);
      const before = mine.find(({ entry }) => entry.start !== start);
      if (before && !mine.some(({ entry }) => entry.start === start)) {
        from = { start: before.entry.start, end: before.entry.e, moves: recorded.n - 1 };
      }
    }
    if (from.moves >= MAX_MOVES) return { ok: false, reason: "limit" };
    // Weekly hours move at the length paid for, whatever the setup says now (lib/call-lengths.ts, ownLength).
    const kept = ownLength(setup, from.end - from.start);
    if (kept === "unknown") return { ok: false, reason: "error" };
    if (kept !== null) end = start + kept * 60_000;
    const at: CallSetup = kept !== null ? { ...setup, minutes: kept } : setup;
    if (now > movableUntil(setup, from.start)) return { ok: false, reason: "late" };
    if (start === from.start) return { ok: false, reason: "same" };

    let busy: OwnBusy[];
    let paid: PaidCall[];
    let blocked: Busy[];
    let sessions: Busy[];
    try {
      ({ busy, paid, blocked, sessions } = await readBusy(store, now));
    } catch {
      return { ok: false, reason: "error" };
    }
    // As before a checkout opens: the Stripe reading can outlast the lock, so the move is written only while the lock
    // is still ours, made to last again for the writes below (Redis only, no Stripe call). A lock taken over since
    // refuses the move, nothing written; a reply in another shape throws and refuses it the same way.
    if (!(await keepLock(lock))) return { ok: false, reason: "error" };
    const own = busy.find((b) => b.session === session && b.hosts && b.claim);
    // A team booking whose call is no longer a team event: every claim that it has on its hosts, those of its earlier moves
    // too, is let go after the move, and none of them refuses it below.
    let once: string[] = [];
    if (own && own.hosts && own.claim && !team) {
      try {
        const held = await readClaims(own.hosts);
        const moved = own.hosts.flatMap((id) => movesOf(held.get(id) ?? [], callsId, session));
        once = [...new Set([...teamClaims(own.claim, paid, session), ...moved])];
        letGo.push({ hosts: own.hosts, claims: once });
      } catch {
        return { ok: false, reason: "error" };
      }
    }
    // One id for this booking and time: the same move asked again takes what an unknown first try kept as its own, never as
    // another store's time (Codex V's HIGH on #3490).
    const moveClaim = moveClaimId(callsId, session, start);
    if (team && own && own.hosts && own.claim) {
      // The booking keeps its hosts. The new time is claimed as a hold is, and the time that they have stays theirs until
      // the move is written (#5990, #5999).
      try {
        // The hosts are checked at the length paid for (`at`), the length the booking is written at, never the call's
        // length now: a paid hour never runs past a host's working hours or into their next event.
        const bought: CallListing = { ...product, call: at };
        const ctx = await teamContext(store, bought, team, [...busy, ...sessions, ...blocked], now, { refresh: false, except: { session, claims: teamClaims(own.claim, paid, session) } });
        if (!(await moveTeamClaim({ store, product: bought, ctx, hosts: own.hosts, claim: moveClaim, start, end, until: now + HOLD_SECONDS * 1000 + CLAIM_MARGIN_MS, now }))) return { ok: false, reason: "taken" };
        teamHosts = own.hosts;
        // The claim is this move's own unless the same move was written before, and this one finishes it.
        taken = { hosts: own.hosts, claim: moveClaim, fresh: recorded?.s !== start };
        letGo.push({ hosts: own.hosts, claims: ctx.own.filter((claim) => claim !== moveClaim) });
      } catch {
        return { ok: false, reason: "error" };
      }
    } else {
      // Weekly hours: the owner's time other stores claimed is busy, and the booking takes its new time of them too (claimOwner).
      let claims: HostClaim[] = [];
      try {
        if (at.kind === "weekly") claims = await ownerClaims(store, now);
      } catch {
        return { ok: false, reason: "error" };
      }
      // What this booking has on the owner, at whatever time, never refuses it: the claim it is known by, when no other seat
      // shares it, any that a move of its own took, written or not, and those it had as a team booking.
      const mine = busy.find((b) => b.session === session && b.own);
      const known = [...new Set([...(mine && ownAlone(callsId, mine) ? [mine.own as string] : []), ...movesOf(claims, callsId, session), ...once])];
      const others = against(product, busy.filter((b) => b.session !== session), sessions, [...blocked, ...elsewhere(claims.filter((c) => !known.includes(c.claim)), busy, groupOf(store, product))], ownerOf(store));
      if (!isBookable(at, now, others, start, product.id)) return { ok: false, reason: "taken" };
      if (at.kind === "weekly") {
        // The new time is claimed as a hold is, under a claim of its own (a group seat joins the claim of its new time),
        // kept for good before the move can be written, and the old one let go only after it is written. A move proved
        // not written gives its fresh destination claim back; an unknown move keeps both times protected (#3490).
        const claimed = await claimOwner(store, { id: product.id, call: at }, start, end, now + HOLD_SECONDS * 1000 + CLAIM_MARGIN_MS, claims, now, moveClaim, known);
        if (!claimed.ok) return { ok: false, reason: claimed.reason };
        taken = { hosts: [ownerOf(store)], claim: claimed.claim, fresh: claimed.fresh };
        letGo.push({ hosts: taken.hosts, claims: known.filter((claim) => claim !== claimed.claim) });
      }
    }

    // A durable move must never outlive the destination's protection (Codex L HIGH on #3490). If promotion cannot be
    // proved, stop before publishing the move: the authoritative booking still points to its protected old time.
    let asked = false;
    try {
      if (taken) await confirmClaim(taken.hosts, taken.claim, start, end, `${callsId}:${product.id}`);
      asked = true;
      await writeMove(session, { s: start, e: end, n: from.moves + 1 });
    } catch (error) {
      // Surely not written: the new time's own claim goes back (a group claim other seats hold stays), the old one stays.
      if (!asked || error instanceof MoveNotWritten) {
        if (taken?.fresh) await releaseClaim(taken.hosts, taken.claim).catch(() => {});
        throw error;
      }
      // Not known: the move may be written. Its destination is already permanent and its old time stays protected
      // until the same move asked again finishes it and lets the old time go. Never give back an uncertain move's time.
      throw error;
    }
    // The seat moves in the diary too: whatever was written under this
    // checkout — a hold, a booking, one filed by its start before group calls
    // — gives way to one entry at the new time.
    //
    // The move is written by now, so this reading is tidying only: read exactly (readDiary, entryOf), and when the
    // diary or an entry cannot be read, nothing is deleted and the move is still reported as done. An old entry
    // left in place keeps its old time taken (never a time freed on an unknown reply) until it runs out or the
    // call is long past.
    //
    // A confirmation can still write its entry, under a claim of its own, between this reading and the write (review of
    // #6044): so the write is made only while the booking's entry is the one read here, and otherwise it is read again.
    const entry: Entry = { s: start, e: end, until: 0, session, p: product.id, ...(!taken ? {} : teamHosts ? { h: teamHosts, c: taken.claim } : { o: taken.claim }) };
    // The mark below may be the session's first: one from a package is written down with it before (confirmBooking);
    // a throw refuses the move.
    await packageSessionUsed(input.fromPackage ?? "", session);
    let replies: unknown[] | null = null;
    for (let tries = 0; !replies; tries++) {
      // As the same move not finished: asked again, it is finished. No booking is confirmed this many times at once.
      if (tries === DIARY_TRIES) throw new Error("a moved booking's diary entry kept changing");
      let old: string[] = [];
      let seen: { sha1: string } | null = null;
      try {
        const mine = readEntries(await readDiary(callsId)).filter(({ entry: was }) => was.session === session);
        old = mine.filter(({ field }) => field !== session).map(({ field }) => field);
        // A confirmation that ran while this move was deciding may have kept its old time under a claim of its own
        // (bookingOwn), which this move did not know: let go with the
        // others. A team booking's claim is written with its checkout, so the move knows it already (teamClaims).
        const going = new Set(letGo.flatMap(({ claims }) => claims));
        for (const { entry: was } of mine.filter(({ entry: had }) => had.start !== start)) {
          const alone = ownOf(was);
          if (alone && !going.has(alone) && ownAlone(callsId, { own: alone, product: was.p, start: was.start })) letGo.push({ hosts: [ownerOf(store)], claims: [alone] });
        }
        const now = mine.find(({ field }) => field === session);
        seen = { sha1: now ? createHash("sha1").update(now.value).digest("hex") : "" };
      } catch (error) {
        console.error("reading a moved booking's old entries failed; left in place", error);
      }
      // Counted in the store's room at what it really adds (lib/order-data.ts).
      // Moved before its confirmation was done (Claude 5, 9 November 2026; rules 24 and 30): the move's emails say it
      // all, so no "Booked" email follows them, but what a booking does besides is still owed ("moved", ConfirmStage),
      // never taken for done: the orders counted, the lead, the hosts, the webhook and the creator's alert. Before, a
      // move wrote "1" (done), and a confirmation that had failed before its mark was never made.
      const written = [
        ...(old.length ? [["HDEL", busyKey(callsId), ...old]] : []),
        ["HSET", busyKey(callsId), session, JSON.stringify(entry)],
        ["SET", confirmedKey(session), "moved", "NX", "EX", CONFIRMED_SECONDS],
      ];
      replies = seen ? await orderWriteIfSame(store, [{ key: busyKey(callsId), field: session, ...seen }], written) : await orderWrite(store, written);
    }
    // A confirmation already begun: one that stopped before its emails is left owed without them, and one whose
    // emails were (partly) sent is done, the move's emails standing in for the rest. Done stays done. The move is
    // written by now, so a mark that cannot be moved on is logged, not a failed move.
    if (replies.at(-1) !== "OK") {
      await stepMark(session, [["sending", "moved"], ["booked", "done"], ["buyer", "done"]]).catch((error) =>
        console.error("moving a moved booking's confirmation mark on failed", error),
      );
    }
  } catch (error) {
    console.error("moving a booking failed", error);
    return { ok: false, reason: "error" };
  } finally {
    await dropLock(lock);
  }

  const moves = from.moves + 1;
  // Never the claim it has now, from whoever has it: a team booking's earlier try at this same time left it on its hosts,
  // the owner among them, and it is the owner's own claim now that the call is no team's (review of #6034).
  const theirs = taken?.hosts ?? [];
  for (const { hosts, claims } of letGo) {
    await releaseClaim(hosts.filter((id) => !theirs.includes(id)), ...claims).catch(() => {});
    await releaseClaim(hosts.filter((id) => theirs.includes(id)), ...claims.filter((claim) => claim !== taken?.claim)).catch(() => {});
  }
  // Each on its own (Claude 7, 13 November 2026): a failure dropping the old time's reminders never skips planning the
  // new time's. An old reminder left in the queue is not sent: the reminder job sends only for the booking's start now.
  await unplanReminders(callsId, store.handle, session, from.start).catch((error) => console.error("dropping a moved booking's old reminders failed", error));
  if (writesAboutBookings(store)) await planReminders(callsId, store.handle, session, start).catch((error) => console.error("planning reminders after a move failed", error));
  // A Google Meet or Zoom meeting moves with the booking (lib/meet-links.ts),
  // before anybody is told, so the emails carry the link of the new time.
  await callMoved({ store, product, session, from, start, end, email: input.booked.email }).catch((error) =>
    console.error("moving a booking's meeting failed", error),
  );
  const hosts = team && teamHosts ? hostEmails(team, teamHosts) : [];
  await tellMoved({ store, product, session, from, start, end, moves, email: input.booked.email, buyerTz: input.booked.buyerTz, origin, hosts }).catch(
    (error) => console.error("sending the move emails failed", error),
  );
  await emitEvent(store, "call.moved", `${session}|${moves}`, {
    checkout_session: session,
    product: { id: product.id, title: product.title },
    from: { start: new Date(from.start).toISOString(), end: new Date(from.end).toISOString() },
    to: { start: new Date(start).toISOString(), end: new Date(end).toISOString() },
    moves,
    buyer: { email: input.booked.email, timezone: input.booked.buyerTz },
  }).catch((error) => console.error("queueing the call.moved webhook failed", error));
  return { ok: true, start, end, moves };
}

async function tellMoved(input: {
  store: Store;
  product: CallListing;
  session: string;
  from: { start: number; end: number };
  start: number;
  end: number;
  moves: number;
  email: string | null;
  buyerTz: string;
  origin: string;
  /** A team booking's hosts, by address: the creator's email goes to them (hostRecipient). */
  hosts?: string[];
}): Promise<void> {
  if (!writesAboutBookings(input.store)) return;
  const { store, product, session, from, start, end, moves, email, origin } = input;
  const hosts = input.hosts ?? [];
  const setup = product.call;
  const buyerTz = isTimeZone(input.buyerTz) ? input.buyerTz : setup.tz;
  // A one-to-one booking keeps its video room when it moves; a seat in a
  // group moves into the room of its new time (lib/call-rooms.ts).
  // In person (lib/call-place.ts): the address, and no link, not even a room kept from when it was online.
  const place = whereOf(setup).kind === "place" ? setup.place! : null;
  const room = place ? null : await roomOf(store.callsId, { product: product.id, setup, session, start, end });
  const video = isVideoRoom(room);
  // A link replaced after a failure counts too, so this file replaces every one sent before.
  // Unknown (the record could not be read): no calendar file with an invented
  // sequence is attached, but both sides are still told the new time.
  const updates = await linkUpdates(store.callsId, { session, product: product.id, start }).catch((error) => {
    console.error("reading a booking's link updates failed; the move emails go without a calendar file", error);
    return null;
  });
  const sequence = updates === null ? null : moves + updates;
  const invite = (note: string, words?: BookingWords) =>
    sequence === null ? [] : [{ filename: "call.ics", content: Buffer.from(
      callInvite({ uid: session, start, end, title: product.title, storeName: store.name, room, place, note, sequence, words }),
    ).toString("base64") }];
  const at = (ms: number, tz: string) => `${readableTime(ms, tz)} (${zoneName(ms, tz)})`;

  if (email) {
    // The buyer's email speaks the store's language (lib/buyer-words/booking.ts).
    const b = bookingWords(store.language);
    const locale = LANGUAGES[parseLanguage(store.language)].locale;
    const buyerAt = (ms: number) => `${readableTime(ms, buyerTz, locale)} (${zoneName(ms, buyerTz, locale)})`;
    const again = canMove(setup, start, moves);
    await sendEmail({ meter: { by: "store", store: store, kind: "email" },
      from: storeSender(store),
      to: email,
      subject: b.movedSubject(product.title, store.name),
      text: [
        b.movedHead(store.name),
        "",
        b.titleLength(product.title, Math.round((end - start) / 60_000)),
        b.nowAt(buyerAt(start)),
        b.wasAt(buyerAt(from.start)),
        "",
        place ? b.whereAt(placeLine(place)) : room ? b.joinAtNewTime(room) : b.willSendLink(store.name),
        ...(video ? [b.videoRoomNote] : []),
        "",
        sequence === null ? b.moveOldEvent : b.newTimeAttached,
        again ? b.moveAgainLink(moveLink(origin, store, product.id, session), MAX_MOVES) : b.cannotMoveAgain(store.name),
        b.toCancel(store.name),
      ].join("\n"),
      replyTo: store.email,
      attachments: invite(buyerNote(b, store, room, place), b),
    });
  }

  await sendEmail({ meter: { by: "store", store: store, kind: "email" },
    from: `"Marktmorgen" <${senderAddress()}>`,
    to: hostRecipient(store, hosts),
    subject: `Moved: ${product.title}, now ${readableTime(start, setup.tz)}`,
    text: [
      `${email ?? "A buyer"} moved their booking of ${product.title}.`,
      ...(hosts.length ? [hostLine(hosts)] : []),
      "",
      `Now: ${at(start, setup.tz)}, your time zone`,
      `Was: ${at(from.start, setup.tz)}`,
      "",
      sequence === null
        ? "The old time is free again for somebody else. Move the event in your calendar to the new time."
        : "The old time is free again for somebody else. The calendar file attached has the new time; delete the old event from your calendar if it is still there.",
      ...(place ? ["", `In person, at: ${placeLine(place)}`] : room ? ["", `${video ? "The video room" : "The meeting link"}: ${room}`, ...(video ? [VIDEO_ROOM_NOTE] : [])] : []),
      "Every booking is also in your studio, under Upcoming calls.",
    ].join("\n"),
    ...(email ? { replyTo: email } : {}),
    attachments: invite(place ? `With ${email ?? "your buyer"}. In person, at: ${placeLine(place)}` : `With ${email ?? "your buyer"}.${room ? ` Join: ${room}` : ""}${video ? `\n\n${VIDEO_ROOM_NOTE}` : ""}`),
  });
}

/** The team a booking moves with: the one saved for its call, or null for an ordinary call. */
async function teamForMove(store: Store, product: CallListing) {
  if (!store.callsId || product.call.kind !== "weekly" || product.call.seats !== 1) return null;
  const raw = (await readTeams(store)).get(product.id);
  return raw === undefined ? null : parseTeamSetup(raw, product.call);
}

/**
 * Who the creator's side of a team booking's emails goes to: the store's
 * owner when they host it, else its first host. One email either way, as for
 * every other call; the other hosts of a collective call see it on the event
 * in their Google Calendar, when they connected one, and in the studio.
 */
export function hostRecipient(store: Pick<Store, "email">, hosts: string[]): string {
  const owner = store.email.trim().toLowerCase();
  return !hosts.length || hosts.includes(owner) ? store.email : hosts[0];
}

function hostLine(hosts: string[]): string {
  return hosts.length === 1 ? `Host: ${hosts[0]}` : `Hosts: ${hosts.join(", ")}`;
}

// ---- Calendar files ------------------------------------------------------

/**
 * A calendar file for one booked call. A moved booking keeps its event id
 * and counts up `sequence`, which is how a calendar knows the new file is the
 * same event at a new time.
 */
export function callInvite(input: {
  uid: string;
  start: number;
  end: number;
  title: string;
  storeName: string;
  room: string | null;
  /** In person (lib/call-place.ts): the address is the LOCATION, and there is no link. */
  place?: CallPlace | null;
  note: string;
  sequence?: number;
  /** The buyer's file speaks the store's language (lib/buyer-words/booking.ts); the creator's, English. */
  words?: BookingWords;
}): string {
  const words = input.words ?? bookingWords("en");
  const lines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Marktmorgen//Paid calls//EN",
    "CALSCALE:GREGORIAN",
    "METHOD:PUBLISH",
    "BEGIN:VEVENT",
    `UID:${input.uid}@marktmorgen.com`,
    `DTSTAMP:${icsTime(Date.now())}`,
    `SEQUENCE:${input.sequence ?? 0}`,
    `DTSTART:${icsTime(input.start)}`,
    `DTEND:${icsTime(input.end)}`,
    `SUMMARY:${icsText(words.icsSummary(input.title, input.storeName))}`,
    `DESCRIPTION:${icsText(input.note)}`,
    ...(input.place ? placeIcsLines(input.place) : input.room ? [`LOCATION:${icsText(input.room)}`, `URL:${input.room}`] : []),
    "STATUS:CONFIRMED",
    "BEGIN:VALARM",
    "TRIGGER:-PT15M",
    "ACTION:DISPLAY",
    `DESCRIPTION:${icsText(words.icsAlarm(input.title))}`,
    "END:VALARM",
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

/**
 * What a buyer's calendar file says about joining, in the store's language:
 * the link, and the note on a video room made here, or that the link will come.
 */
export function buyerNote(words: BookingWords, store: Store, room: string | null, place: CallPlace | null = null): string {
  if (place) return words.whereAt(placeLine(place));
  return room ? `${words.icsJoin(room)}${isVideoRoom(room) ? `\n\n${words.videoRoomNote}` : ""}` : words.icsWillSend(store.name);
}

/**
 * What the creator is told about the cancellation deadline the buyer was
 * promised, in English as every creator email is. The refund is made on the
 * store's Stripe account: by them, or by the store's owner when the email
 * goes to a host on the team.
 */
export function creatorCancelLine(cancel: CancelPromise, owner: boolean): string {
  const who = owner ? "You make a refund in your Stripe dashboard." : "A refund is made by the store's owner, in their Stripe dashboard.";
  return cancel.late
    ? `They were told this time starts within the ${cancel.hours}-hour cancellation deadline, so what they paid online does not have to be refunded if they cancel or miss it; if the store cancels, they get it all back. ${who}`
    : `They were told: cancel at least ${cancel.hours} hours before, by replying, and what they paid online is refunded; if they cancel later or miss it, it does not have to be; if the store cancels, they get it all back. ${who}`;
}

/** Where a calendar file for a booking can be fetched again, from an email. */
export function icsLink(origin: string, store: Store, session: string): string {
  return `${origin}/api/store/ics?handle=${encodeURIComponent(store.handle)}&session_id=${encodeURIComponent(session)}`;
}

// ---- Confirming a booking ------------------------------------------------

function displayName(name: string): string {
  return name.replace(/["\\<>\r\n]/g, "").trim().slice(0, 60) || "A store";
}

export function senderAddress(): string {
  const match = NIMBUS_FROM.match(/<([^>]+)>/);
  return (match ? match[1] : NIMBUS_FROM).trim();
}

/** The From line of an email a buyer gets about a creator's call. */
export function storeSender(store: Store): string {
  return `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`;
}

/**
 * Writes the booking down and sends the two emails, once.
 *
 * Called when the buyer comes back from paying. The session id is checked
 * against Stripe before this is reached, and the write is guarded so a page
 * refreshed ten times sends one pair of emails. The reminders a day and an
 * hour before are planned here too.
 *
 * The once-only mark and the time kept for good are written in one step
 * (orderWriteOnce), and the mark says how far the rest got (ConfirmStage): a
 * try that fails after it leaves the mark short of "done", and the next try
 * (the thanks page, the studio's catch-up, the mail job) does what is still
 * owed, each email under its own idempotency key and at most once (Claude 5,
 * 9 November 2026). Before, a failure after the mark left the paid call on
 * its checkout's hold, which runs out, and no email ever went.
 */
export async function confirmBooking(input: {
  store: Store;
  product: CallListing;
  session: string;
  start: number;
  end: number;
  buyerEmail: string | null;
  /** The name the buyer gave Stripe, for the creator's webhooks. */
  buyerName?: string | null;
  buyerTz: string;
  /** How many times it was moved before this, when that is known. */
  moves?: number;
  /** The buyer's answers to the creator's questions, told to the creator. */
  answers?: Answer[];
  /** What was paid, in cents, for the creator's phone; left out when not known. */
  amountCents?: number | null;
  /** The currency Stripe charged it in, as Stripe gave it; read by chargedIn, and not known leaves every amount out. */
  currency?: unknown;
  /** The affiliate a lead is credited to (metadata lead_via), and the booking's payment, which a refund is made against. */
  lead?: string;
  pi?: string;
  /** The package the session came from (metadata[package], packageOf), written down there before the mark. */
  fromPackage?: string;
  /**
   * What is left to pay in person and the code taken off the whole price
   * (lib/call-deposit.ts, readDue): null when nothing is; left out when not
   * read, and then read from the sale here for an in-person booking.
   */
  due?: DueInPerson | null;
  /** The cancellation deadline promised when paying, read from the sale like `due`; left out when not read. */
  cancel?: CancelPromise | null;
  origin: string;
}): Promise<void> {
  const { store, product, session, buyerEmail, origin } = input;
  let { start, end } = input;
  if (!isRedisConfigured() || !store.callsId) return;
  // A deposit and a code are only ever in person: what is left is read from the sale when the caller did not
  // hand it, before the once-only mark, so a failed read leaves the booking for the next confirmation
  // (catchUpBookings, the daily job), which carries it, instead of sending both emails without it.
  // The deadline promised when paying is read the same way whenever it was not handed, whatever the product says now:
  // a deadline the creator turned off after the sale is still the promise the buyer paid under (lib/call-setup.ts, readCancelPromise).
  let due = input.due;
  let cancel = input.cancel;
  const needDue = due === undefined && whereOf(product.call).kind === "place";
  const needCancel = cancel === undefined;
  if (needDue || needCancel) {
    try {
      const sale = await paidCall(store, session);
      if (due === undefined) due = sale?.due ?? null;
      if (cancel === undefined) cancel = sale?.cancel ?? null;
    } catch (error) {
      console.error("reading the sale's note failed; confirmed later", error);
      return;
    }
  }
  due = due ?? null;
  cancel = cancel ?? null;
  // A team booking's hosts are read before the once-only mark too, the same way: a failed read is not known, never "no
  // team" (rule 24), which would confirm the booking without them and let their claim run out with the hold. It is
  // left for the next confirmation, and thrown rather than returned (Codex G on #3080): the mail job counts a
  // confirmation that returned and takes it off its queue, so only a throw keeps it there for the next run; the
  // thanks page and catchUpBookings catch it and try again later.
  let team: Awaited<ReturnType<typeof bookingTeam>>;
  try {
    team = await bookingTeam(store, product, session);
  } catch (error) {
    throw new Error("reading a team booking's hosts failed; confirmed later", { cause: error });
  }
  // An ordinary weekly booking's claim on the store owner, read the same way before the mark (bookingOwn).
  let own: string | null = null;
  if (!team && product.call.kind === "weekly") {
    try {
      own = await bookingOwn(store, product, session, start);
    } catch (error) {
      throw new Error("reading a booking's claim on its owner failed; confirmed later", { cause: error });
    }
  }
  // A session from a package is written down with it before its mark, which expires long before a package with no
  // last day; a throw leaves the confirmation for later, never a mark without it (Claude 4 and Claude 6 on #3487).
  try {
    await packageSessionUsed(input.fromPackage ?? "", session);
  } catch (error) {
    throw new Error("writing a session down with its package failed; confirmed later", { cause: error });
  }
  // A team booking keeps its hosts and the claim on their time, now for good (read above).
  const entry: Entry = { s: start, e: end, until: 0, session, p: product.id, ...(team ? { h: team.hosts, c: team.claim } : {}), ...(own ? { o: own } : {}) };
  // The once-only mark and the time kept for good now that it is paid, in one step (orderWriteOnce): a mark is never
  // written without the time kept, so a paid call never stays on its checkout's hold, which runs out and frees the
  // time to be sold again. The entry is written anew, so the store's room is charged the whole entry
  // (lib/order-data.ts), not only what it grew by since its checkout held the time; a mark already there writes
  // nothing, so a refreshed page is never charged twice.
  const write = await orderWriteOnce(store, [
    ["SET", confirmedKey(session), "sending", "NX", "EX", CONFIRMED_SECONDS],
    ["HDEL", busyKey(store.callsId), session],
    ["HSET", busyKey(store.callsId), session, JSON.stringify(entry)],
  ]);
  let stage: ConfirmStage = "sending";
  if ("held" in write) {
    if (CONFIRM_DONE.has(write.held)) return;
    // A mark not known is never taken for done or for owed (rule 24): thrown, so the mail job keeps it.
    if (!CONFIRM_OWED.has(write.held)) throw new UnknownReplyError("a booking's confirmation mark");
    // A try that stopped after the mark: what it did not finish is done now. Only while the time is still kept: one
    // let go since (a cancellation, a refund, a call long past) is not told to anybody as booked.
    const kept = repliesFor(await redisPipeline([["HGET", busyKey(store.callsId), session]]), 1)?.[0];
    if (kept !== null && typeof kept !== "string") throw new UnknownReplyError("a booking's time, resuming its confirmation");
    stage = write.held as ConfirmStage;
    if (kept === null) {
      await markConfirmed(session, stage, "done");
      return;
    }
    // The time as the diary keeps it now, read exactly: a move since this try was asked for (with the time the page
    // or the job read before it) is what the hosts, the reminders and the webhook are told of, never the old time.
    // Its claims are the ones that it has now too: that move's are under another id (moveClaimId).
    const now = entryOf(session, kept);
    start = now.start;
    end = now.e;
    if (team) team = { ...team, ...teamOf(now) };
    if (own) own = ownOf(now) ?? own;
  }
  // Moved before it was done ("moved"): what a booking does besides its two emails, which the move's stand in for.
  if (stage === "sending" || stage === "moved") {
    // The creator's webhooks are told first, and a failure is thrown, not only logged (issue #3937): emitEvent throws
    // so its caller tries again when it could not record the event (its own once-only mark unknown, or its deliveries
    // not written). Thrown here, the mark stays at this stage, which is owed (CONFIRM_OWED), so the mail job,
    // catchUpBookings and the thanks page resume it, and nothing below has run yet: the team's round robin
    // (confirmTeam's HINCRBY) is never counted twice by a resumed try. The event's id is made from the session
    // (lib/webhooks.ts), so it is recorded once however often this is tried. Known edge (review of #4099, LOW): an event
    // that keeps failing until the call's end is never confirmed, since the retries look only at calls not yet ended.
    try {
      await emitEvent(store, "call.booked", session, {
        checkout_session: session,
        product: { id: product.id, title: product.title },
        start: new Date(start).toISOString(),
        end: new Date(end).toISOString(),
        kind: product.call.kind === "live" ? "live_session" : product.call.seats > 1 ? "group_call" : "call",
        buyer: { email: buyerEmail, name: input.buyerName ?? null, timezone: input.buyerTz },
        answers: (input.answers ?? []).map((answer) => ({ question: answer.label, answer: answer.value })),
      });
    } catch (error) {
      throw new Error("queueing the call.booked webhook failed; confirmed later", { cause: error });
    }
    // Booked: the orders it was admitted as are the window's (lib/orders.ts), once each by its reference, however
    // often this is tried, by the checkout.
    for (let unit = 1; unit <= CALL_ORDER_UNITS; unit += 1) await countOrder(store, `call:${session}:${unit}`, input.amountCents ?? 0);
    // Booked through an affiliate's link, where the store pays per call that takes place: written down now (once:
    // the lead's HSETNX), earning only once the call's time has passed, it was not refunded and the creator approves
    // it (lib/affiliate-leads.ts).
    if (input.lead && buyerEmail) {
      await recordLead(store, { aff: input.lead, kind: "booking", email: buyerEmail, end: Math.floor(end / 1000), ref: session, pi: input.pi ?? "", paid: input.amountCents ?? 0, title: product.title });
    }
    // Paid: the owner's time stays claimed for good, on every store, written whatever is there (lib/host-claims.ts, confirmClaim).
    if (own) await confirmClaim([ownerOf(store)], own, start, end, `${store.callsId}:${product.id}`).catch((error) => console.error("confirming a booking's claim on its owner failed", error));
    if (own && ownAlone(store.callsId, { own, product: product.id, start })) await letGoIfMoved(store.callsId, session, [ownerOf(store)], own, start);
    if (team) {
      await confirmTeam(store, product.id, team.hosts, team.claim, start, end).catch((error) => console.error("confirming a team booking's hosts failed", error));
      await letGoIfMoved(store.callsId, session, team.hosts, team.claim, start);
      // The five-minute job reads this store's refunds while it has team bookings to come, so a refund gives the hosts their time back.
      await keepMeetStore(store, end);
    }
    // Reminders are emails too, so the demo plans none (writesAboutBookings). Planning the same booking twice plans nothing new.
    if (writesAboutBookings(store)) {
      await planReminders(store.callsId, store.handle, session, start).catch((error) =>
        console.error("planning call reminders failed", error),
      );
    }
    // The creator's phone, when a device of theirs asked for bookings
    // (lib/phone-alerts.ts): what, when in their own time zone, and what was paid, once per `seed`.
    // In the currency Stripe charged it in, read exactly (chargedIn); not known, the amount is left out.
    const paidIn = chargedIn(input.currency);
    const paid = paidIn && Number.isSafeInteger(input.amountCents) && Number(input.amountCents) > 0 ? formatMoney(Number(input.amountCents), paidIn) : "";
    await alertCreator(
      store,
      "booking",
      {
        title: paid ? `New booking: ${paid}` : "New booking",
        body: `${product.title} · ${readableTime(start, product.call.tz)}`,
        url: store.sid ? `/studio?store=${store.sid}` : "/studio",
      },
      { seed: session },
    ).catch((error) => console.error("a booking notification failed", error));
    // Moved: the move's emails told both people, so this is done, and no "Booked" email follows them.
    if (stage === "moved") {
      await markConfirmed(session, stage, "done");
      return;
    }
    // Written down at once, so a later try never counts the team's round robin again (confirmTeam's HINCRBY).
    if (writesAboutBookings(store)) {
      if (!(await markConfirmed(session, stage, "booked"))) return;
      stage = "booked";
    }
  }
  const hosts = team?.emails ?? [];
  // The currency Stripe charged the booking in, read exactly (chargedIn): the emails' amounts below are said only in it.
  const paidIn = chargedIn(input.currency);
  // A Google Meet or Zoom meeting, when the product makes them: made now, on
  // the creator's account, so both emails carry its link, and made even
  // where email is off, since the pages show it too (lib/meet-links.ts). It
  // never holds the booking up: a failure gives the fallback link. A later
  // try finds the meeting already made (its record, by scope).
  const meeting = await callMeeting({ store, product, session, start, end, buyerEmail, buyerName: input.buyerName, ...(hosts.length ? { team: { hosts } } : {}) }).catch((error) => {
    console.error("making a booking's meeting failed", error);
    return null;
  });
  if (!writesAboutBookings(store)) {
    await markConfirmed(session, stage, "done");
    return;
  }

  const setup = product.call;
  const buyerTz = isTimeZone(input.buyerTz) ? input.buyerTz : setup.tz;
  // Made here, the first time it is needed, when the product makes rooms.
  // In person (lib/call-place.ts): the address, and no link, not even a room kept from when it was online.
  const place = whereOf(setup).kind === "place" ? setup.place! : null;
  const room = place ? null : await roomOf(store.callsId, { product: product.id, setup, session, start, end });
  const video = isVideoRoom(room);
  const invite = (note: string, words?: BookingWords) =>
    Buffer.from(
      callInvite({ uid: session, start, end, title: product.title, storeName: store.name, room, place, note, sequence: (input.moves ?? 0) + (meeting?.updates ?? 0), words }),
    ).toString("base64");
  const minutes = Math.round((end - start) / 60_000);

  // Each email at most once: under its own idempotency key (a repeat within a day is answered without sending it
  // again, by Resend or by lib/email.ts's own claim for Amazon), and written down as sent before the next is tried, so
  // a later try never sends it again. A send that answered "not sent" is not tried again, as before.
  if (buyerEmail && stage !== "buyer") {
    // The buyer's email speaks the store's language (lib/buyer-words/booking.ts).
    const b = bookingWords(store.language);
    const locale = LANGUAGES[parseLanguage(store.language)].locale;
    const hours = Math.max(setup.noticeHours, 1);
    await sendEmail({ meter: { by: "order", store },
      idempotencyKey: confirmEmailKey(session, "buyer"),
      from: storeSender(store),
      to: buyerEmail,
      subject: b.bookedSubject(product.title, store.name),
      text: [
        // In person (lib/call-place.ts): a time at the address, never "a call".
        setup.kind === "live" ? b.seatBooked(store.name) : place ? b.timeBooked(store.name) : setup.seats > 1 ? b.groupBooked(store.name) : b.callBooked(store.name),
        "",
        b.titleLength(product.title, minutes),
        `${readableTime(start, buyerTz, locale)} (${zoneName(start, buyerTz, locale)})`,
        "",
        place ? b.whereAt(placeLine(place)) : room ? b.joinAtThatTime(room) : b.willSendLink(store.name),
        // The same sentences Stripe's page showed before paying: the code, and what is left to pay in person.
        // Their amounts only in the currency Stripe charged; not known, they are left out rather than said in the store's.
        ...(paidIn ? dueLines(b, due, { currency: paidIn, locale, storeName: store.name }) : []),
        ...(video ? [b.videoRoomNote] : []),
        "",
        // The reminders planned above: each only while it is at least an hour away (lib/call-records.ts).
        `${b.calendarAttached}${
          start - Date.now() >= 25 * 3600_000 ? b.remindDayHour : start - Date.now() >= 2 * 3600_000 ? b.remindHour : ""
        }`,
        ...(canMove(setup, start, input.moves ?? 0) ? [b.moveYourself(hours, moveLink(origin, store, product.id, session))] : []),
        b.toCancel(store.name),
        // The creator's deadline, as Stripe's page said it; a session from a package paid nothing here.
        ...(cancel ? [cancel.late ? b.cancelTooLate(cancel.hours, store.name) : b.cancelPolicy(cancel.hours, store.name)] : []),
        "",
        `${store.name}${b.colon}${origin}/@${store.handle}`,
      ].join("\n"),
      // Replies reach the creator, which the studio tells them before they
      // offer a single call.
      replyTo: store.email,
      attachments: [{ filename: "call.ics", content: invite(buyerNote(b, store, room, place), b) }],
    });
    if (!(await markConfirmed(session, stage, "buyer"))) return;
    stage = "buyer";
  }

  const creatorSide = hostRecipient(store, hosts);
  const theirs = onTheirCalendar(meeting, creatorSide, store.email);
  // The reminders before the call go to the store's own address (lib/call-reminders.ts, remindCreator).
  const toOwner = creatorSide.trim().toLowerCase() === store.email.trim().toLowerCase();
  // A notice to the creator's side (the store or a host), never to a list member: no list tag (lib/email.ts messageTags).
  await sendEmail({ meter: { by: "order", store }, tags: {},
    idempotencyKey: confirmEmailKey(session, "creator"),
    from: `"Marktmorgen" <${senderAddress()}>`,
    to: creatorSide,
    subject: `New booking: ${product.title}, ${readableTime(start, setup.tz)}`,
    text: [
      `${buyerEmail ?? "A buyer"} booked ${product.title} (${minutes} minutes) ${input.amountCents === 0 ? "as one session of a package they bought from you, so nothing more was charged" : "and paid on your Stripe account"}.`,
      ...(hosts.length ? [hostLine(hosts)] : []),
      "",
      ...(input.answers?.length
        ? ["What they answered before paying:", ...input.answers.map((answer) => `${answer.label}: ${answer.value}`), ""]
        : []),
      `${readableTime(start, setup.tz)} (${zoneName(start, setup.tz)}, your time zone)`,
      "",
      place ? `In person, at: ${placeLine(place)}` : meeting ? meetingLine(meeting, setup.kind === "live" || setup.seats > 1) : room
        ? video
          ? `A private video room was made for ${setup.kind === "live" || setup.seats > 1 ? "this time" : "this booking"}, and they were given it: ${room}\n${VIDEO_ROOM_NOTE} Open it a few minutes early and sign in, so they are not left waiting.`
          : `They were given your meeting link: ${room}`
        : `You have not set a meeting link, so send them one before the call${buyerEmail ? ` at ${buyerEmail}` : ""}.`,
      ...(meeting && !meeting.made && video ? [VIDEO_ROOM_NOTE] : []),
      // What is left to collect in person, whatever the booking is now, so the creator never misses it.
      ...(due ? [creatorDueLine(due, { paidCents: input.amountCents, currency: paidIn })] : []),
      // What the buyer was told about cancelling: the refund it promises is the creator's to make.
      ...(cancel ? [creatorCancelLine(cancel, creatorSide.trim().toLowerCase() === store.email.trim().toLowerCase())] : []),
      "",
      `${
        theirs
          ? "It is already in your Google Calendar, so no calendar file is attached."
          : "The calendar file attached adds it to your calendar."
      } Every booking is also in your studio, under Upcoming calls${
        // The same reminders the buyer is told about: each only while it is still ahead, and only to the store's own address.
        !toOwner
          ? "."
          : start - Date.now() >= 25 * 3600_000
          ? ", and you get a reminder with everyone booked a day and an hour before."
          : start - Date.now() >= 2 * 3600_000
            ? ", and you get a reminder with everyone booked an hour before."
            : "."
      }`,
    ].join("\n"),
    ...(buyerEmail ? { replyTo: buyerEmail } : {}),
    // A booking already in this person's own Google Calendar is not sent to it twice.
    ...(theirs
      ? {}
      : { attachments: [{ filename: "call.ics", content: invite(place ? `With ${buyerEmail ?? "your buyer"}. In person, at: ${placeLine(place)}` : `With ${buyerEmail ?? "your buyer"}.${room ? ` Join: ${room}` : ""}${video ? `\n\n${VIDEO_ROOM_NOTE}` : ""}`) }] }),
  });
  await markConfirmed(session, stage, "done");
}

/** The idempotency key of a booking's confirmation email: the same on every try, a different one for each side. */
function confirmEmailKey(session: string, side: "buyer" | "creator"): string {
  return `call-booked:${side}:${session}`.slice(0, 256);
}

/**
 * Moves a booking's confirmation mark on from `from`, the stage this try read, to `to` (ConfirmStage), in one step
 * (CONFIRM_STEP): true when written; false when the mark is gone (the store's data erased since) or another try got
 * further first, and then nothing more is done or sent here. A mark the buyer's move made "moved" meanwhile is thrown
 * (Claude 5, 9 November 2026), never written over: no "Booked" email follows the move's, and the mail job keeps the
 * booking for its next run, which finishes it as moved. Any other answer is unknown and thrown (rule 24).
 */
async function markConfirmed(session: string, from: ConfirmStage, to: Exclude<ConfirmStage, "sending" | "moved">): Promise<boolean> {
  const step = await stepMark(session, [[from, to]]);
  if (step === "stepped") return true;
  if (step === "gone") return false;
  if (step.held === "moved") throw new Error("a booking moved while it was being confirmed; finished as moved by the next try");
  if (CONFIRM_OWED.has(step.held) || CONFIRM_DONE.has(step.held)) return false;
  throw new UnknownReplyError("a booking's confirmation mark");
}

/**
 * The hosts of one team booking: from what was written down when its time
 * was held, or, for a buyer who paid after the hold ran out, from the
 * checkout itself. Null for an ordinary call. Read from the team as it was
 * saved, whatever the plan allows today: a paid booking is kept.
 */
async function bookingTeam(store: Store, product: CallListing, session: string): Promise<{ hosts: string[]; claim: string; emails: string[] } | null> {
  if (!store.callsId || product.call.kind !== "weekly" || product.call.seats !== 1) return null;
  const teams = await readTeams(store);
  if (!teams.has(product.id)) return null;
  const setup = parseTeamSetup(teams.get(product.id), product.call);
  const [raw] = await redisPipeline([["HGET", busyKey(store.callsId), session]]);
  let found: { hosts: string[]; claim: string } | null = null;
  try {
    found = typeof raw === "string" ? teamOf(JSON.parse(raw) as Entry) : null;
  } catch {
    found = null;
  }
  if (!found) {
    const paid = await paidCall(store, session);
    found = paid && paid.claim ? { hosts: paid.hosts, claim: paid.claim } : null;
  }
  return found ? { ...found, emails: hostEmails(setup, found.hosts) } : null;
}

/** Whether a booking's meeting is an event already in the creator's Google Calendar. */
/**
 * Whether a booking's Google event is on the calendar of the person its
 * creator-side email goes to: the store's owner when no host made it (its
 * host is ""), or the team host whose calendar it was made on. A team host
 * who is sent the email while the event sits on someone else's calendar is
 * sent the calendar file.
 */
export function onTheirCalendar(meeting: Pick<MeetRecord, "made" | "provider" | "host"> | null, to: string, ownerEmail: string): boolean {
  if (!meeting || !meeting.made || meeting.provider !== "google") return false;
  const who = (meeting.host || ownerEmail).trim().toLowerCase();
  return who === to.trim().toLowerCase();
}

/** What the creator is told about the meeting made, or not made, for a booking. */
function meetingLine(meeting: MeetRecord, group: boolean): string {
  const what = group ? "this time" : "this booking";
  if (meeting.made) {
    return meeting.provider === "google"
      ? `A Google Meet link was made for ${what} on your Google Calendar, with them on the guest list, and they were given it: ${meeting.link}`
      : `A Zoom meeting was made for ${what} on your Zoom account, and they were given its join link: ${meeting.link}\nStart it as the host from Zoom, or with Start in Zoom next to the booking in your studio.`;
  }
  const name = meeting.provider === "google" ? "Google Meet" : "Zoom";
  return [
    `The ${name} link could not be made (${meeting.error || "no answer"}), so they were given ${meeting.link ? `this link instead: ${meeting.link}` : "no link: send them one before the call"}.`,
    meeting.todo === "create"
      ? `We try again over the next several hours; if it works while there are more than two hours to go, you and they are emailed the ${name} link.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Tells the people booked into a call that its Google Meet or Zoom link was
 * made after all, replacing the link they were given when it could not be
 * (lib/call-meetings.ts, after a later try worked). The calendar file counts
 * up its sequence, so it replaces the one sent before.
 */
export async function tellNewLink(input: {
  store: Store;
  product: CallListing;
  meeting: MeetRecord;
  previous: string;
  people: PaidCall[];
  origin: string;
}): Promise<number> {
  if (!writesAboutBookings(input.store)) return 0;
  const { store, product, meeting, previous, people, origin } = input;
  const setup = product.call;
  const name = meeting.provider === "google" ? "Google Meet" : "Zoom";
  let told = 0;
  // The buyers' emails speak the store's language (lib/buyer-words/booking.ts).
  const b = bookingWords(store.language);
  const locale = LANGUAGES[parseLanguage(store.language)].locale;
  for (const call of people) {
    if (!call.email) continue;
    const tz = isTimeZone(call.buyerTz) ? call.buyerTz : setup.tz;
    const note = b.icsJoin(meeting.link);
    const invite = Buffer.from(
      callInvite({ uid: call.session, start: call.start, end: call.end, title: product.title, storeName: store.name, room: meeting.link, note, sequence: call.moves + meeting.updates, words: b }),
    ).toString("base64");
    const sent = await sendEmail({ meter: { by: "store", store: store, kind: "email" },
      from: storeSender(store),
      to: call.email,
      subject: b.newLinkSubject(product.title, store.name),
      text: [
        b.newLinkHead(product.title, store.name),
        "",
        `${readableTime(call.start, tz, locale)} (${zoneName(call.start, tz, locale)})`,
        "",
        b.joinOn(name, meeting.link),
        ...(previous ? [b.oldLink(previous)] : []),
        "",
        b.replacesFile,
        `${store.name}${b.colon}${origin}/@${store.handle}`,
        b.toCancel(store.name),
      ].join("\n"),
      replyTo: store.email,
      attachments: [{ filename: "call.ics", content: invite }],
      idempotencyKey: `meet-link:${meeting.scope}:${meeting.updates}:${call.session}`.slice(0, 256),
    }).catch(() => false);
    if (sent) told += 1;
  }
  await sendEmail({ meter: { by: "store", store: store, kind: "email" },
    from: `"Marktmorgen" <${senderAddress()}>`,
    to: store.email,
    subject: `${name} link made: ${product.title}, ${readableTime(meeting.start, setup.tz)}`,
    text: [
      `The ${name} link for ${product.title} could not be made when ${people.length === 1 ? "it was booked" : "it was first booked"}, and it has been made now.`,
      "",
      `${readableTime(meeting.start, setup.tz)} (${zoneName(meeting.start, setup.tz)}, your time zone)`,
      `The ${name} link: ${meeting.link}`,
      ...(previous ? [`It replaces the link they were given before: ${previous}`] : []),
      "",
      `${told} ${told === 1 ? "person was" : "people were"} emailed the new link.`,
    ].join("\n"),
    idempotencyKey: `meet-link:${meeting.scope}:${meeting.updates}:creator`.slice(0, 256),
  }).catch(() => false);
  return told;
}
