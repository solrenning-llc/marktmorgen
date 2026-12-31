import { claimHeldRecheck, heldStoreKnown, heldStoresDue, noteHeldClosing, recordHeldMonth, accountsRefuseTogether, accountsSilentTogether, noteAccountReply, recordLapsed, recordOverdue, OVERDUE_REASONS, type HeldFunding, type OverdueReason } from "@/lib/held-stores";
import { type StripeFailure, stripeFailure } from "@/lib/stripe-silence";
/**
 * A store whose plan has ended, and what it still keeps.
 *
 * lib/plan-standing.ts gives a store with no plan room for five gigabytes.
 * A store whose plan ends may be keeping far more than that, put there
 * while it paid, and it goes on costing us to keep for as long as it is
 * kept: up to four dollars a month, for ever, for a store that pays
 * nothing. Nothing else here costs anything once a plan has ended.
 *
 * So what such a store keeps past the room of a store with no plan has a
 * date on it, and the date is said three times before it comes. Since 18
 * October 2026 that room is none for a plan that ends from that day on
 * (lib/plan-closing-rules.ts, keptRoomFor): everything such a store keeps
 * has the date, students' hand-ins and community pictures included, so no
 * store goes on costing us for ever once nobody pays for it.
 *
 *   - Nothing happens to a store that keeps no more than its room: none
 *     for a plan ended from 18 October 2026, a store with no plan's before.
 *   - One that keeps more has CLOSING_DAYS from the day its plan ended. Its
 *     owner is written to when the plan ends, WARN_MONTH_DAYS before the
 *     date and WARN_WEEK_DAYS before it, each time with the figures, the
 *     date, and the two ways out: start a plan again, or delete enough to
 *     fit.
 *   - On the date, what it keeps is removed (removeStored): the files its
 *     products hand over, its lessons' videos and downloads, its podcast's
 *     episodes. The store itself is not touched: its page, its products and
 *     prices, its lessons' text and quizzes, its contacts and its orders
 *     all stay, and a file can be put back on a product the day a plan is
 *     started again.
 *
 * This is the one thing in this codebase that deletes what a creator put
 * here without being asked to, so it is hedged every way it can be:
 *
 *   - never before the last notice has been out for a full week. A notice
 *     that could not be sent moves the date; it is not skipped;
 *   - never on our own note that the plan is over. Stripe is asked, that
 *     day, whether the store has a subscription in good standing, and if it
 *     has, the note is put right and nothing is removed;
 *   - never when the store cannot be measured, emailed or checked: each of
 *     those is a reason to do nothing that day, and try the next;
 *   - one store at a time, by the daily job, with what it did written down.
 *
 * Since 18 October 2026 a plan that ends closes the whole store on that
 * day (lib/plan-closing-rules.ts, closesStore), whether it keeps files or
 * not: the same three notices, the same week after the last and the same
 * check with Stripe, and then, that day, its files are removed, the
 * renewals of what it sold are stopped at Stripe (lib/closed-store-data.ts,
 * stopRenewals), and it is put in line for the walk that deletes every
 * record it keeps in the database (lib/closed-store-data.ts), which runs
 * within the hour. Nothing of its sales is copied anywhere: they are on the
 * creator's own Stripe account, which is where a seller's records of them
 * are (docs/tax-uncertainty.md, question 13). A plan that ended before that
 * day keeps the rule above.
 *
 *   nl:plan:ended            the stores whose plan has ended, by the day
 *   nl:plan:closing:<key>    what a store was told and when; when removed,
 *                            and when its records were deleted
 *   nl:plan:closing:after    where a run that ran out of time stopped
 *
 * A store with no plan cannot add to what it keeps past its room
 * (lib/storage-quota.ts, fits), so one that was found to fit is not measured
 * again for RECHECK_DAYS: measuring is the dear part of a look, and nearly
 * every store whose plan ended fits.
 */
import { EXIT_NOTICE_DAYS } from "@/lib/exit-redirect-rules";
import { createHash } from "node:crypto";
import { type StartedSubscription, type SubscriptionState, observeStoreSubscriptions, isBillingConfigured, readSubscription } from "@/lib/billing";
import { readAllListings } from "@/lib/catalog";
import { editCourse, filesInCourse, readCourse, saveCourse } from "@/lib/course";
import { bytesWords } from "@/lib/delivery";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { type Another, deleteFile, listFiles } from "@/lib/file-store";
import { CLOSING_DAYS, ENDED_STORE_EXPORTS, ERASE_EVERY_DAYS, ERASE_WITHIN_DAYS, RECHECK_DAYS, WARN_MONTH_DAYS, WARN_WEEK_DAYS, closesStore, keptRoomFor } from "@/lib/plan-closing-rules";
import { type Batched, deleteSalesTraces, markDue, stopRenewals, unmarkDue } from "@/lib/closed-store-data";
import { communityFolder } from "@/lib/community-image";
import { forgetPictures, picturesKept } from "@/lib/community-files";
import { PICTURE_BYTES } from "@/lib/community-picture-rules";
import { ENDED_INDEX, SETUP_STORAGE_BYTES, standingOf } from "@/lib/plan-standing";
import { editPodcast, readPodcast, savePodcast } from "@/lib/podcast";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { onBreak, pauseView } from "@/lib/plan-pause";
import { withLock } from "@/lib/redis-lock";
import { SITE_URL } from "@/lib/site-url";
import { storageUsed, storageWords } from "@/lib/storage-quota";
import { type Store, imageFolder, leftBehind, leftKey, setExitNoticeDay, setPodcastEpisodes, setProductFile, setSubscription, storeFolder, storeForRefExact, storeRef } from "@/lib/store";
import { dropAllStreams, dropStream } from "@/lib/stream";
import { readStreamPath } from "@/lib/stream-rules";
import { SUPPORT_EMAIL } from "@/lib/creator-research";
import { BUYER_NOTICE_DAYS, BUYER_NOTICE_FROM, EMAILS_PER_BUYER_PER_ENDING, STRIPE_CALLS_PER_MEMBER, afterBuyersTold, buyerNoticeCap, buyersStartOn, paidBefore } from "@/lib/closing-buyers-rules";
import { creditKey, forgetCredit } from "@/lib/closing-credit";
import { FINAL_INDEX, HELD_INDEX, forgetHeld, holdCharges, holdCounts, paidPeriods, retryHolds, savePaidPeriod, workKey } from "@/lib/closing-holds";
import { buyerPagesCap, forgetTold, tellBuyers, tellRefundShort, toldKey } from "@/lib/closing-buyers";
import { giveBackUnused, unusedRows, unusedSummary } from "@/lib/closing-refunds";
import { stillToGive, unusedOf, type PaidPeriod } from "@/lib/closing-buyers-rules";
import { formatMoney } from "@/lib/money";
import { normaliseEmail } from "@/lib/auth";
import { CLOSING_CHECKOUT_SECONDS, expirePlanCheckouts, lastPlanMoment, markShut, refusePlanIfClosing, shutOf } from "@/lib/closing-plan-guard";

export { CLOSING_DAYS, RECHECK_DAYS, WARN_MONTH_DAYS, WARN_WEEK_DAYS };

const DAY_MS = 24 * 60 * 60 * 1000;
const stateKey = (key: string) => `nl:plan:closing:${createHash("sha256").update(key).digest("hex").slice(0, 40)}`;

/**
 * What a store was told, and when (ms); `removed` once what it kept is gone.
 * `of` is the day the plan ended that all of it is about: a plan that was
 * started again and ended again begins from nothing, with every notice
 * still to come.
 */
type State = {
  of?: number;
  ended?: number;
  month?: number;
  week?: number;
  removed?: number;
  said?: number;
  fit?: number;
  /** A closing store's renewals stopped at Stripe, its line for the walk, its records deleted (ms). */
  renewals?: number;
  due?: number;
  erased?: number;
  /**
   * Queue item 307 [EC1]: when its members' charges were held (the day its
   * plan ended); when its buyers' notices started and when the last went
   * out, where in its checkouts they stopped, and how many addresses its
   * closing emails did not cover; when what members paid for past the day
   * was settled on the closing day.
   */
  hold?: number;
  holdFrom?: number;
  /** The closing day, once it began (ms). */
  day?: number;
  buyersFrom?: number;
  buyersDone?: number;
  buyersAfter?: string;
  /** Pages of payments read for its buyers, and whether that stopped at the closing's cap (buyerPagesCap). */
  buyersPages?: number;
  buyersCapped?: number;
  untold?: number;
  refunds?: number;
  /**
   * Owner's decision DONO-3: when a closing store's Stripe was first found silent with no closing day written down
   * (its deadline counts from then, never from a guess), and when it was closed without Stripe at its deadline.
   */
  lapseFrom?: number;
  lapsed?: number;
  /** Closed without Stripe before its renewals were stopped: how many of its members' subscriptions were known (M2). */
  unstopped?: number;
  /**
   * When its connected account began refusing us (403 account_invalid) without a break, and when a refusal was last
   * seen (third and fourth pre-reviews): a gap of more than REFUSAL_GAP_MS between two starts the count again.
   */
  refusedFrom?: number;
  refusedLast?: number;
  /**
   * The same for Stripe giving no answer at all (Claude 3's H1 on #3463): when silence about it began without a
   * break, and when it was last seen; any answer clears both.
   */
  silentFrom?: number;
  silentLast?: number;
  /** When its members whose renewals were not stopped were told they may keep renewing (Claude 3's M2 on #3463). */
  renewalsTold?: number;
  /** Why it was last kept past the published time, so a run that did not ask counts it under the same reason: its index in OVERDUE_REASONS (overdueWhy). */
  overdueAs?: number;
};

/**
 * Why a store was last kept past the published time, kept as its index in OVERDUE_REASONS: a closing record holds only
 * numbers (and buyersAfter), the shape lib/plan-closing.ts readState reads it in (CX-123 rule 24); a reason kept as
 * text made the record unreadable. An index that names no reason is none.
 */
function overdueWhy(state: State): OverdueReason | undefined {
  const at = state.overdueAs;
  return at !== undefined && Number.isInteger(at) && at >= 0 && at < OVERDUE_REASONS.length ? OVERDUE_REASONS[at] : undefined;
}

/** Whether a plan that ended at `endedAt` has its buyers told before its store closes (lib/closing-buyers-rules.ts). */
export function tellsBuyers(endedAt: number): boolean {
  return closesStore(endedAt) && endedAt >= BUYER_NOTICE_FROM;
}

function parseState(raw: unknown): State {
  if (typeof raw !== "string") return {};
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const out: State = {};
    for (const name of ["of", "ended", "month", "week", "removed", "said", "fit", "renewals", "due", "erased", "hold", "holdFrom", "day", "buyersFrom", "buyersDone", "buyersPages", "buyersCapped", "untold", "refunds", "lapseFrom", "lapsed", "unstopped", "refusedFrom", "refusedLast", "silentFrom", "silentLast", "renewalsTold", "overdueAs"] as const) {
      if (typeof value[name] === "number" && Number.isFinite(value[name] as number)) out[name] = value[name] as number;
    }
    if (typeof value.buyersAfter === "string" && /^(start|\d{1,3}\|[!-~]{0,800})$/.test(value.buyersAfter)) out.buyersAfter = value.buyersAfter;
    // `overdueAs` is read with the other numbers above; one that names no reason is left out (overdueWhy).
    return out;
  } catch {
    return {};
  }
}

/**
 * A closing state as Redis answered it, read only in its exact shape (CX-123
 * rule 24): null is no record yet, {}; anything else must be the text of a
 * JSON object whose every field is a finite number, buyersAfter a string, as
 * State is written. A reply of another shape (cut short, a number, an object
 * not its text, a list, a field of another type, a missing reply) throws
 * UnknownReplyError: it is never "nothing written down yet", so no closing
 * day, notice, refund, access or deletion is decided on it.
 */
function readState(raw: unknown): State {
  if (raw === null) return {};
  let value: unknown;
  try {
    if (typeof raw !== "string") throw new Error("not text");
    value = JSON.parse(raw);
  } catch {
    throw new UnknownReplyError("a store's closing state");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new UnknownReplyError("a store's closing state");
  for (const [name, field] of Object.entries(value)) {
    if (name === "buyersAfter" ? typeof field !== "string" : typeof field !== "number" || !Number.isFinite(field)) throw new UnknownReplyError("a store's closing state");
  }
  return parseState(raw);
}

/**
 * A store's score in the final line (ZSCORE): null when it is not in it, the
 * day its plan ended (ms), or UnknownReplyError. A plan end time is a positive
 * number, so 0 or a negative score is unknown too, the same rule as
 * closingScore (lib/closing-holds.ts).
 */
function finalScoreOf(raw: unknown): number | null {
  if (raw === null) return null;
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^-?(0|[1-9][0-9]*)(\.[0-9]+)?(e[+-]?[0-9]+)?$/i.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isFinite(value) || value <= 0) throw new UnknownReplyError("a store's place in the final closing line");
  return value;
}

/** A pipeline's replies, exactly one for each command sent, or UnknownReplyError. */
function exactly(replies: unknown, count: number, what: string): unknown[] {
  const list = repliesFor(replies, count);
  if (!list) throw new UnknownReplyError(what);
  return list;
}

/** The day what a store keeps is removed, from the day its plan ended: both in ms. */
export function removalDay(endedAt: number): number {
  return endedAt + CLOSING_DAYS * DAY_MS;
}

/**
 * The owner's decision DONO-3 (9 November 2026): a closed store whose Stripe never answers is not kept for ever.
 * Its deadline is ERASE_WITHIN_DAYS after its closing day (the privacy policy, "When a store closes", and the terms,
 * section 8) less one walk's room (ERASE_EVERY_DAYS) for the deletion itself. Until then a Stripe that cannot be
 * asked holds the day, as before; from then the creator's own connected account giving no answer at all
 * (lib/stripe-silence.ts: no network, a timeout of Stripe's, 5xx/429 even as HTML) or refusing us for good (403
 * account_invalid), each on daily runs in a row and with our key reading the store's own plan (silenceLapses,
 * refusalLapses; Claude 3's H1 on #3463), no longer does: our platform key giving no answer never lapses. Members
 * whose paid time was not given back, and those whose renewals were not stopped, are told first, with the day it
 * closed, the closing goes on without Stripe, its personal records go by the deletion that already exists
 * (lib/closed-store-data.ts), and only the dated closing record stays, with the case on it (`lapsed`, `unstopped`),
 * counted once in its month for the owner's report. An answer, even after the deadline, is followed. Our own key
 * refused (401), Stripe not configured, an answer that cannot be read, a notice that cannot go out (or no email
 * credit left for it) or a failure of ours holds as before, with no deadline; past the published time each such
 * store is counted once a month by reason (`overdue`), so the owner sees it.
 *
 * What this guarantees is the earliest moment, not the latest: the lapse happens on the first daily run at or after
 * the deadline in which the store is actually asked and the creator's account has been silent (or refused) on every
 * run in a row for STRIPE_SILENT_DAYS. A store at its day is looked at every
 * daily run, but one already in the held recheck line (lib/held-stores.ts) waits its turn among
 * HELD_RECHECKS_PER_DAY a day, and the walk then starts at most every WALK_GAP_MS and reads a part of the database a
 * run. So deletion within ERASE_WITHIN_DAYS of the closing day is not guaranteed in the worst case.
 */
export const STRIPE_SILENT_DAYS = ERASE_WITHIN_DAYS - ERASE_EVERY_DAYS;
/**
 * Refusals by a creator's account count as "in a row" only when seen on runs at most this far apart (the closing
 * job runs daily; a day may be skipped): one refusal after a longer gap, in which the account was not asked, starts
 * the count again (fourth pre-review, MÉDIO 1).
 */
export const REFUSAL_GAP_MS = 2 * DAY_MS + 12 * 60 * 60 * 1000;

/**
 * Whether the creator's connected account giving no answer about a closing store no longer holds it at `now`
 * (DONO-3), or why it still does. Claude 3's H1 on #3463: one silent answer after the deadline is no proof the
 * silence is the creator's, so silence has the refusal's shape. It is asked only for the steps that run on the
 * creator's own account (its members' renewals and refunds): our platform key giving no answer is ours or Stripe's,
 * never the creator's, and always holds. Each silent run is written down (silentFrom, silentLast: a gap of more
 * than REFUSAL_GAP_MS between two starts the count again; the account answering clears both, `answered` in
 * closingSteps), and it lapses only when
 *   - the deadline, STRIPE_SILENT_DAYS after the closing day (or after the first silence seen, written down now:
 *     never sooner, rule 24), has passed;
 *   - the account has been silent on runs in a row for STRIPE_SILENT_DAYS;
 *   - creator accounts are not silent together (lib/held-stores.ts): that is ours ("other");
 *   - and our platform key reads this store's own plan subscription in the same run (`own`): a platform silent
 *     too is our egress or Stripe's incident.
 * A held store past its published time waits for its turn among HELD_RECHECKS_PER_DAY: a recheck line slower than
 * REFUSAL_GAP_MS keeps restarting the count, so such a store is held (and counted as overdue), never lapsed.
 */
async function silenceLapses(store: Store, state: State, now: number, save: (next: State) => Promise<unknown>, own: () => Promise<"ok" | OverdueReason>): Promise<true | OverdueReason> {
  const restart = state.silentFrom === undefined || state.silentLast === undefined || now - state.silentLast > REFUSAL_GAP_MS;
  state.silentFrom = restart ? now : state.silentFrom;
  state.silentLast = now;
  const from = state.day ?? state.lapseFrom;
  if (from === undefined) state.lapseFrom = now;
  await save(state);
  // Today's note of this silence is what the joint-failure lock counts (lib/held-stores.ts, accountsSilentTogether):
  // a note not confirmed holds the store this run, never read as "not together" (Codex T's review of #3463, HIGH).
  if (store.stripeAccountId) {
    try {
      await noteAccountReply(store.stripeAccountId, "silent", now);
    } catch (error) {
      console.error("noting a creator account's silence failed; held", error);
      return "other";
    }
  }
  if (from === undefined || now < from + STRIPE_SILENT_DAYS * DAY_MS) return "other";
  if (restart || now < (state.silentFrom ?? now) + STRIPE_SILENT_DAYS * DAY_MS) return "other";
  if (await accountsSilentTogether(now)) return "other";
  const checked = await own();
  return checked === "ok" ? true : checked;
}

/** Our key's read of a store's own plan, asked at most once a run. */
function ownOnce(store: Store): () => Promise<"ok" | OverdueReason> {
  let checked: Promise<"ok" | OverdueReason> | null = null;
  return () => (checked ??= platformReadsOwn(store));
}

/** The failures of one step, put together: silence only when every one was Stripe giving no answer. */
function failureOf(kinds: StripeFailure[]): StripeFailure | null {
  if (!kinds.length) return null;
  if (kinds.every((kind) => kind === "silent")) return "silent";
  return (["key", "answer", "refused", "other"] as const).find((kind) => kinds.includes(kind)) ?? "other";
}

/**
 * Whether the platform reads this store's own plan subscription now, which our key can do only if it is the right
 * account's (third pre-review, ALTO 1): a key of another Stripe account answers 404 for it, and every creator account
 * 403 account_invalid, as a creator who disconnected does.
 */
async function platformReadsOwn(store: Store): Promise<"ok" | OverdueReason> {
  // With no plan subscription id, or an answer that does not say (a server error, a shape), our key is not shown
  // wrong either: not confirmed, said as "other" (fourth pre-review, LEVE 2). Only Stripe not finding the store's
  // own subscription, or refusing our key, is our key's.
  if (!store.subscriptionId) return "other";
  let failure: unknown = null;
  let failed = false;
  const own = await readSubscription(store.subscriptionId, store, (error) => { failed = true; failure = error; });
  if (own.state === "active") return "ok";
  if (own.state === "inactive") return own.reason === "missing" ? "key" : own.reason === "shape" ? "other" : "ok";
  return failed && stripeFailure(failure) === "key" ? "key" : "other";
}
const reasonOf = (kind: StripeFailure | null): OverdueReason => (kind === "key" || kind === "answer" ? kind : "other");

/**
 * A held closing store past the published time (ERASE_WITHIN_DAYS after its closing day, `base`) says why, for the
 * owner's report (closeOne counts it once a month); before that time, or when the day is not known, it says nothing.
 */
function overdueAt(result: Closing, base: number | undefined, now: number): Closing {
  if (result.state !== "held" || base === undefined || now < base + ERASE_WITHIN_DAYS * DAY_MS) {
    if (result.overdue) delete result.overdue;
    return result;
  }
  return { ...result, overdue: result.overdue ?? "other" };
}

/**
 * Whether a break the creator chose holds the closing, as onBreak
 * (lib/plan-pause.ts) answers it, except that a break that cannot be read,
 * or is read in a shape we do not expect, throws. onBreak answers true then,
 * which is right for the daily walk (nothing is removed on an unknown) but
 * would have closingOf say the store is "not closing" about a store it could
 * not check: its callers refuse or say they could not check instead.
 */
async function breakHolds(store: Store, nowSeconds: number): Promise<boolean> {
  const view = await pauseView(store);
  if (view.kind === "unknown") throw new Error("plan-closing: the store's break could not be read");
  if (view.kind === "missing") return false;
  return Boolean(view.record.funding) || view.record.until > nowSeconds;
}

/**
 * For the studio: the day what a store keeps would be removed, counted the
 * way the job counts it. Null when the store's plan has not ended, or when
 * what it kept has been removed already. Whether the store keeps more than
 * its room, which is what makes the day matter, is for the caller to measure.
 * Throws when its record or its place in the final line is not answered in
 * its exact shape (UnknownReplyError): the refunds and the checkout refuse
 * then, never acting on a day made up from an unknown.
 */
export async function closingOf(store: Store, now = Date.now()): Promise<{ endedAt: number; day: number; today?: boolean; buyers?: { by: number; done: boolean; untold: number } } | null> {
  // Its closing day has begun (queue item 307 [EC1]): it closes today, whatever the plan says.
  if (isRedisConfigured()) {
    const [finalScore, rawFinal] = exactly(await redisPipeline([["ZSCORE", FINAL_INDEX, storeRef(store)], ["GET", stateKey(storeRef(store))]]), 2, "a store's closing");
    const finalEnded = finalScoreOf(finalScore);
    if (finalEnded !== null) {
      const kept = readState(rawFinal);
      // Removed already, and waiting for the walk that deletes its records.
      if (kept.removed) return null;
      return { endedAt: finalEnded, day: kept.day ?? now, today: true };
    }
  }
  const endedAt = Date.parse(store.planEndedAt);
  if (standingOf(store, now / 1000) !== "ended" || !Number.isFinite(endedAt) || !isRedisConfigured()) return null;
  // A break the creator chose keeps everything until it ends (lib/plan-pause.ts).
  if (await breakHolds(store, now / 1000)) return null;
  const [raw] = exactly(await redisPipeline([["GET", stateKey(storeRef(store))]]), 1, "a store's closing state");
  const read = readState(raw);
  const state: State = read.of === endedAt ? read : {};
  if (state.removed) return null;
  // Never sooner than a week after the last notice, which, where it has not
  // gone out yet, is today at the soonest; nor sooner than BUYER_NOTICE_DAYS
  // after the last buyer was told.
  const day = Math.max(removalDay(endedAt), (state.week ?? now) + WARN_WEEK_DAYS * DAY_MS);
  if (!tellsBuyers(endedAt)) return { endedAt, day };
  // Buyers not all told yet are told today at the soonest: the job closes no
  // sooner than BUYER_NOTICE_DAYS after that. Counted from the start of today
  // (UTC), so the day read stays the same all day (the refunds' review mark,
  // lib/closing-refunds.ts, is drawn from it) and is never later than the job's.
  const closes = afterBuyersTold(day, state.buyersDone ?? Math.floor(now / DAY_MS) * DAY_MS);
  return { endedAt, day: closes, buyers: { by: state.buyersDone ?? closes - BUYER_NOTICE_DAYS * DAY_MS, done: Boolean(state.buyersDone), untold: state.untold ?? 0 } };
}

/**
 * For the store page's moved notice (97 [D2-OPEN-EXIT]; Claude 1's review of #3730): whether the store's closing day
 * has begun, as long as it is in the final line, its files removed by the walk or not, until its records are deleted.
 * The real closing day kept in its state, or `now` when the walk has not written it yet; null when it is not in the
 * line. Two commands, read exactly: an unknown reply throws (rule 24), never "not begun".
 */
export async function closingDayBegun(ref: string, now = Date.now()): Promise<{ day: number; today: true } | null> {
  if (!isRedisConfigured()) return null;
  const [finalScore, raw] = exactly(await redisPipeline([["ZSCORE", FINAL_INDEX, ref], ["GET", stateKey(ref)]]), 2, "a store's closing");
  if (finalScoreOf(finalScore) === null) return null;
  return { day: readState(raw).day ?? now, today: true };
}

/** Which notice is the one for today: the first, the one two weeks before, or the last. */
export function noticeFor(endedAt: number, now: number): "ended" | "month" | "week" {
  const day = removalDay(endedAt);
  if (now >= day - WARN_WEEK_DAYS * DAY_MS) return "week";
  if (now >= day - WARN_MONTH_DAYS * DAY_MS) return "month";
  return "ended";
}

/** A moment to the minute, in UTC, said so: as the studio shows the last moment a plan can be started (app/studio/page.tsx). */
const momentWords = (ms: number) => `${new Date(ms).toLocaleString("en-US", { year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC" })} UTC`;

const dateWords = (ms: number) => new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

/** The three notices before, and the one after. */
function letter(kind: "ended" | "month" | "week" | "removed", store: Store, held: number, endedAt: number, day: number, now: number): { subject: string; text: string } {
  const roomBytes = keptRoomFor(endedAt);
  const room = storageWords(roomBytes);
  // Written the way the room is, so the two can be told apart at a glance;
  // a store a hair over its room is not said to keep exactly its room.
  const kept = storageWords(held) === room ? `a little over ${room}` : storageWords(held);
  const what = [
    "What is removed: the files your products hand over, your lessons' videos and",
    "downloads, your podcast's episodes, the files your students handed in and the",
    "pictures in your community's posts. After that day your buyers can no longer",
    "download those files or watch those videos.",
    "",
    "What stays: your store and its page, your products and their prices, your",
    "lessons' text and quizzes, your contacts and your orders. A product whose",
    "file was removed is off sale until you give it one again.",
  ];
  const ways = roomBytes > 0
    ? [
        "Two things stop it, either one:",
        "",
        `  - start a plan again, and everything stays exactly as it is; or`,
        `  - delete files or lessons you no longer need until your store keeps ${room} or less.`,
      ]
    : [
        "Starting a plan again stops it, and everything stays exactly as it is. If you",
        "would rather not, download from your studio what you want to keep before then.",
      ];
  const over = roomBytes > 0 ? `keeping more than the ${room} a store with no plan may keep` : "keeping files";
  if (kind === "removed") {
    return {
      subject: `The files ${store.name} kept have been removed`,
      text: [
        `Your Marktmorgen plan for ${store.name} ended on ${dateWords(endedAt)}, and your store was`,
        `${over}. As our notices said`,
        "they would be, the files and lesson videos it kept have now been removed.",
        "",
        "Your store is still yours: its page, your products and their prices, your",
        "lessons' text and quizzes, your contacts and your orders are all there. Start",
        "a plan again and you can put a file back on each product and a video back on",
        "each lesson.",
        "",
        `${SITE_URL}/studio`,
        "",
        `If any of this is not what you expected, reply to this email or write to ${SUPPORT_EMAIL}.`,
      ].join("\n"),
    };
  }
  const days = Math.max(1, Math.ceil((day - now) / DAY_MS));
  const head =
    kind === "ended"
      ? [
          `Your Marktmorgen plan for ${store.name} ended on ${dateWords(endedAt)}.`,
          "",
          "Your store is still there and nothing has been removed. Your buyers can",
          "still download what they bought.",
          "",
          "One thing has a date on it.",
        ]
      : [
          `Your Marktmorgen plan for ${store.name} ended on ${dateWords(endedAt)}. Nothing has been removed`,
          "yet, and your buyers can still download what they bought.",
        ];
  return {
    subject: kind === "ended" ? `${store.name}: what happens to your files now that your plan has ended` : `${days} days until the files ${store.name} keeps are removed`,
    text: [
      ...head,
      "",
      ...(roomBytes > 0
        ? [`A store with no plan may keep ${room} of files and lesson videos. Yours keeps`, `${kept}. On ${dateWords(day)}, ${CLOSING_DAYS} days after your plan ended, what your store`]
        : [`A store whose plan has ended keeps its files until a set day. Yours keeps`, `${storageWords(held)}. On ${dateWords(day)}, ${CLOSING_DAYS} days after your plan ended, what your store`]),
      "keeps will be removed.",
      "",
      ...ways,
      "",
      ...what,
      "",
      kind === "ended"
        ? `We will write to you again ${WARN_MONTH_DAYS} days before that day and ${WARN_WEEK_DAYS} days before it. Nothing is removed without a notice at least a week old.`
        : kind === "month"
          ? `We will write to you once more, ${WARN_WEEK_DAYS} days before that day. Nothing is removed without a notice at least a week old.`
          : "This is the last notice before that day.",
      "",
      `${SITE_URL}/studio`,
      "",
      `Questions: reply to this email or write to ${SUPPORT_EMAIL}.`,
    ].join("\n"),
  };
}

/**
 * What a closing store's notices say about its buyers and members (queue
 * item 307 [EC1], parts 4 and 6): when its buyers are told, how many members
 * paid for time past the day and what that time is in all, already written
 * as money. Left out, the notices say nothing of either.
 */
export type ClosingNews = {
  /** The day every buyer is emailed by at the latest (ms), or null when they are not (a plan ended before BUYER_NOTICE_FROM). */
  buyersBy: number | null;
  /** Addresses the store's closing emails did not cover: the creator is asked to tell them. */
  untold: number;
  /** Members who paid for time past the day, or null when that could not be read (the notice then says so, never "none"). */
  members: number | null;
  /** "$120 and €40", or "" for none or for a count that could not be read. */
  unused: string;
  /**
   * Members whose charges could not be paused yet (tried again every day), and those past the closing's limit (not paused).
   * Null when the hold could not be read: the notice then says it could not be checked, never that every one is paused.
   */
  notHeld?: number | null;
  overLimit?: number | null;
  /** Its payments were not all read within the closing's cap: some buyers may not be told. */
  capped?: boolean;
};

/**
 * The notices of a store that closes (plans that end from 18 October 2026):
 * the three before its day. What they say is what lib/closed-store-data.ts
 * does, and the download they point to is the studio's (app/api/store/export,
 * what=store), which a store whose plan has ended has ENDED_STORE_EXPORTS of,
 * its own, never refused for want of room.
 */
export function closingLetter(kind: "ended" | "month" | "week", name: string, endedAt: number, day: number, now: number, news?: ClosingNews): { subject: string; text: string } {
  const studio = `${SITE_URL}/studio#closing`;
  const days = Math.max(1, Math.ceil((day - now) / DAY_MS));
  const buyers = news?.buyersBy
    ? [
        `By ${dateWords(Math.min(news.buyersBy, day - BUYER_NOTICE_DAYS * DAY_MS))}, at least ${BUYER_NOTICE_DAYS} days before your store closes, we email everyone who bought from it,`,
        "once, from Marktmorgen: the day it closes, and to download what they can before then.",
        ...(news.untold > 0
          ? [`${news.untold} ${news.untold === 1 ? "address was" : "addresses were"} not covered by your store's closing emails: please tell ${news.untold === 1 ? "that buyer" : "those buyers"} yourself.`]
          : []),
        ...(news.capped ? ["Your store has more payments than this closing can read, so some of your buyers may not get our email: please tell them yourself."] : []),
        "",
      ]
    : [];
  const unpaused = (news?.notHeld ?? 0) + (news?.overLimit ?? 0);
  // Both counts read, and both none: the only case the notice may say nobody is charged again.
  const allPaused = news?.notHeld === 0 && news?.overLimit === 0;
  // What the closing day refunds is giveBackUnused (lib/closing-refunds.ts):
  // only the members whose last payment was written down when their payments
  // were paused, from the creator's own balance, within the closing's limit.
  // A member whose payments were not paused may never be in it, so the
  // creator is asked to refund that time; and the notice never says a refund
  // is made that the code may not make.
  // Not a list of reasons: the balance, the closing's limit, a disputed payment
  // or one Stripe names no payment for each stop one (lib/closing-refunds.ts).
  const notMade = "Some refunds may not go through (for example, when your Stripe balance is too low): after that day, please check your Stripe account and refund what is left yourself.";
  const holds = news && (news.notHeld === null || news.overLimit === null)
    ? [
        "We could not check just now whether every membership's payments are paused.",
        `Every membership ends on ${dateWords(day)}. If a member is charged before then, please refund them from Stripe.`,
        `For a member whose payments were not paused, what they paid for after ${dateWords(day)} may not be refunded for you: after that day, please check your members in Stripe and refund that time yourself.`,
        "",
      ]
    : unpaused > 0
    ? [
        `${unpaused} ${unpaused === 1 ? "membership's payments are" : "memberships' payments are"} not paused${news?.notHeld ? " yet: we try again every day" : ""}${news?.overLimit ? `${news?.notHeld ? ", and some are" : ":"} past this closing's limit` : ""}.`,
        `Every one of them ends on ${dateWords(day)}. If a member is charged before then, please refund them from Stripe.`,
        unpaused === 1
          ? `What this member paid for after ${dateWords(day)} may not be refunded for you: after that day, please check their membership in Stripe and refund that time yourself.`
          : `What these members paid for after ${dateWords(day)} may not be refunded for you: after that day, please check each of them in Stripe and refund that time yourself.`,
        "",
      ]
    : [];
  const members = news && news.members === null
    ? [
        `We could not check just now which members paid for time after ${dateWords(day)}.`,
        `On ${dateWords(day)} we try to refund, from your own Stripe account, the unused part of the last payment of each member whose payments we paused.`,
        notMade,
        "Marktmorgen never pays it and never takes it.",
        "",
      ]
    : news && news.members !== null && news.members > 0 && news.unused
    ? [
        `${news.members} ${news.members === 1 ? "member has" : "members have"} paid for time after ${dateWords(day)}: ${news.unused} in all.`,
        `On ${dateWords(day)} we try to refund the unused part of each member's last payment, from your own Stripe account.`,
        notMade,
        "You can refund it sooner, after checking each amount, from your studio. Marktmorgen never pays it and never takes it.",
        "",
      ]
    : [];
  return {
    subject: kind === "ended" ? `${name}: your plan has ended, and your store closes on ${dateWords(day)}` : `${days} days until ${name} closes`,
    text: [
      `Your Marktmorgen plan for ${name} ended on ${dateWords(endedAt)}.`,
      "",
      kind === "ended" ? "Your store is still there and nothing has been removed." : "Nothing has been removed yet.",
      // Said only once every membership's payments are known to be paused
      // (lib/closing-holds.ts): a member the hold did not reach, or could not
      // pause, can still be charged, and the notice says so below.
      allPaused ? "Since your plan ended, none of your members is charged again, and they keep their access." : "Your members keep their access until your store closes.",
      `On ${dateWords(day)}, ${CLOSING_DAYS} days after your plan ended, your store closes:`,
      "",
      "  - its files are removed: the files your products hand over, your lessons' videos and",
      "    downloads, your podcast's episodes, the files your students handed in and the",
      "    pictures in your community's posts;",
      "  - every membership and payment plan you sold through it ends that day, on your own",
      "    Stripe account, and nobody is charged for it again;",
      `  - within ${ERASE_WITHIN_DAYS} days, and usually the same day, everything else it keeps with us is`,
      "    deleted: its page, products and prices, pages and posts, courses and the certificates",
      "    they gave, community, contacts, forms and their answers, numbers, and your buyers'",
      "    access to what they bought from it.",
      "",
      ...holds,
      ...buyers,
      ...members,
      "We keep no copy of your sales: every sale, refund and payout is on your own Stripe",
      "account, and stays there. Your Marktmorgen account and your sign-in stay.",
      "",
      "Before then:",
      "",
      "  - download your store's main data as one file, from your studio: your contacts,",
      "    your orders as a spreadsheet, your store's address, name, bio, links, currency and the date it was created, your products",
      "    and their pages, thank-you notes, your posts, your courses",
      `    and your forms' answers. Now that your plan has ended you can download it ${ENDED_STORE_EXPORTS === 1 ? "once" : `${ENDED_STORE_EXPORTS} times`},`,
      "    whatever your store's size, so download it when you are ready to keep it. Nothing else is in it.",
      "    For example, files, videos, community posts, email sequences and broadcasts, reviews, coupons,",
      "    affiliates, the times of booked calls (their payments are in your orders), funnels and CRM deals",
      "    and tasks are not in it, and are deleted after your store closes, within the time above;",
      "  - tell your students to download their course certificates: they can until that day,",
      "    and not after;",
      "  - give your buyers another way to what they bought if you sell elsewhere;",
      `  - if your store is moving somewhere else, give its new address in your studio: for ${EXIT_NOTICE_DAYS} days`,
      "    after your store closes, its old address here shows a link to it, to anyone who opens it.",
      "",
      studio,
      "",
      `Starting a plan again before ${momentWords(lastPlanMoment(day))} keeps your store: everything stays exactly as it is, your members' payments go on as they were (nothing is charged for the days in between, and invoices we voided when your plan ended do not come back), and nothing is refunded. After that moment a plan can no longer be started for it: a plan's checkout lasts ${CLOSING_CHECKOUT_SECONDS / 60} minutes, and it must end before the closing day begins.`,
      "",
      kind === "ended"
        ? `We will write to you again ${WARN_MONTH_DAYS} days before that day and ${WARN_WEEK_DAYS} days before it. Nothing is removed without a notice at least a week old.`
        : kind === "month"
          ? `We will write to you once more, ${WARN_WEEK_DAYS} days before that day. Nothing is removed without a notice at least a week old.`
          : "This is the last notice before that day.",
      "",
      `Questions: reply to this email or write to ${SUPPORT_EMAIL}.`,
    ].join("\n"),
  };
}

/** A count as written down: a whole number, never below zero. */
const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/**
 * The hold's counts as `holdCounts` answers them, or null when the answer is
 * not two counts. Null is said as "could not be checked", never as nothing
 * left unpaused.
 */
export function readHoldCounts(value: unknown): { failed: number; over: number } | null {
  if (!value || typeof value !== "object") return null;
  const { failed, over } = value as { failed?: unknown; over?: unknown };
  return isCount(failed) && isCount(over) ? { failed, over } : null;
}

/**
 * What members paid for past the day, as `unusedSummary` answers it, with its
 * totals written as money; null when the answer is not a count with one
 * total per currency to go with it (members but no total, a total but no
 * members, more currencies than members, a currency twice in any case, an
 * amount that is not money). Null is said as "could not be checked", never
 * as no member at all.
 */
export function readUnusedSummary(value: unknown): { members: number; unused: string } | null {
  if (!value || typeof value !== "object") return null;
  const { members, totals } = value as { members?: unknown; totals?: unknown };
  if (!isCount(members) || !Array.isArray(totals)) return null;
  const money = totals.every((t) => t && typeof t === "object" && typeof (t as { cur?: unknown }).cur === "string" && /^[a-z]{3}$/i.test((t as { cur: string }).cur) && isCount((t as { amount?: unknown }).amount) && (t as { amount: number }).amount > 0);
  if (!money || (members > 0) !== (totals.length > 0) || totals.length > members) return null;
  // One total per currency, whatever its case: a currency twice is not a summary we wrote.
  if (new Set((totals as { cur: string }[]).map((t) => t.cur.toLowerCase())).size !== totals.length) return null;
  try {
    return { members, unused: (totals as { cur: string; amount: number }[]).map((t) => formatMoney(t.amount, t.cur)).join(" and ") };
  } catch {
    return null;
  }
}

/**
 * What a closing store's notice says of its buyers and members today, read
 * from what was written down (no call to Stripe). A read that fails or
 * answers in a shape we do not expect is carried as null, which the notice
 * says it could not check: an unknown is never written as none.
 */
export async function closingNews(store: Store, endedAt: number, day: number, untold: number, capped = false): Promise<ClosingNews> {
  const summary = await unusedSummary(store, day).then(readUnusedSummary, (error) => {
    console.error("plan-closing: the members who paid past a closing store's day could not be read for its notice", error);
    return null;
  });
  const counts = await storeFolder(storeRef(store))
    .then(holdCounts)
    .then(readHoldCounts, (error) => {
      console.error("plan-closing: a closing store's paused memberships could not be read for its notice", error);
      return null;
    });
  return {
    notHeld: counts ? counts.failed : null,
    overLimit: counts ? counts.over : null,
    capped,
    buyersBy: tellsBuyers(endedAt) ? day - BUYER_NOTICE_DAYS * DAY_MS : null,
    untold,
    members: summary ? summary.members : null,
    unused: summary ? summary.unused : "",
  };
}

/**
 * The three things a look at a store does outside this file's own records,
 * named so that a test can stand in for the one that has no stand-in (the
 * host's file store, whose library does not ask through `fetch`).
 */
export type Hands = {
  /**
   * How many bytes a store keeps, by the stores' own counts. What cannot be
   * read is counted as nothing (lib/storage-quota.ts), which is the safe way
   * round here too: a store is never moved toward removal on a figure we do
   * not have.
   */
  measure: (folder: string) => Promise<number>;
  /** Every path kept under a prefix, but for what is `another` store's (lib/file-store.ts, listFiles). Throws when it cannot be read. */
  list: (prefix: string, another?: Another) => Promise<string[]>;
  /** Deletes files. Throws when one could not be. */
  remove: (pathnames: string[]) => Promise<void>;
  /** The bytes a community's pictures are counted at (lib/community-files.ts), which sit outside the store's folders. */
  pictures?: (communityId: string) => Promise<number>;
};

const HANDS: Hands = {
  measure: async (folder) => (await storageUsed(folder, SETUP_STORAGE_BYTES)).bytes,
  pictures: async (community) => (await picturesKept(communityFolder(community))) * PICTURE_BYTES,
  list: (prefix, another) => listFiles(prefix, undefined, another),
  remove: deleteFile,
};

/**
 * Removes what a store keeps: every file on a product, a price option or a
 * lesson, every lesson video, every podcast episode, and whatever else sits
 * in the store's folders (the copies stamped for buyers, an upload that was
 * never attached). Each record is written without its file before the file
 * is deleted, the order every removal here is done in, so nothing is ever
 * left pointing at a file that is gone because a write failed halfway.
 *
 * `clean` is whether all of it was seen through: every record written, every
 * folder read to its end, every file deleted. Anything short of that and the
 * store is not written down as done, and this is run again the next day.
 * Safe to run again: what is already gone is passed over.
 *
 * The folders of an account's first store are named from its address, so a store that moved away from that address,
 * alive, can have files in them still. Those stay (lib/store.ts, leftBehind), and `others` says that some did: the
 * folders' size then says nothing of this store.
 *
 * A store that keeps thousands of files is more than one run can delete.
 * Past `until` this stops where it is and says it was not seen through, and
 * the next day's run carries on from what is left in the folders.
 */
export async function removeStored(key: string, hands: Pick<Hands, "list" | "remove"> = HANDS, until = Number.POSITIVE_INFINITY, closing = false): Promise<{ files: number; clean: boolean; others?: true }> {
  // Only a record Redis says is not there (nil) has nothing left to remove. One that does not read (a failed request,
  // a record that does not parse, or one under that key for another owner) is unknown (rule 24): nothing is deleted
  // and it is not seen through, so the store is not written down as done and this runs again the next day.
  // The same for the stores that left its address.
  let store: Store | null;
  let left: Awaited<ReturnType<typeof leftBehind>>;
  try {
    store = await storeForRefExact(key);
    if (!store) return { files: 0, clean: true };
    left = await leftBehind(store);
  } catch (error) {
    console.error("removing what a store kept: its record, or who left its address, could not be read; it is tried again tomorrow", error);
    return { files: 0, clean: false };
  }
  let others = false;
  const another: Another | undefined = left.another ? { put: left.another, left: () => { others = true; } } : undefined;
  const folder = await storeFolder(key);
  const gone: string[] = [];
  let clean = true;
  const failed = (what: string, error: unknown) => {
    clean = false;
    console.error(`removing what a store kept: ${what}`, error);
  };

  // Every product the store has, read whole: each may carry a file, and
  // this runs once for a store, from a daily job, never when a page opens.
  for (const listing of await readAllListings(store)) {
    try {
      for (const id of [...(listing.file ? [listing.id] : []), ...listing.options.filter((option) => option.file).map((option) => option.id)]) {
        const done = await setProductFile(key, id, null);
        if (done.ok && done.removed) gone.push(done.removed.pathname);
        else if (!done.ok) failed(`could not take the file off ${id}`, done.reason);
      }
      if (listing.course) {
        const courseId = listing.course.id;
        await withLock(`nl:course:${courseId}:lock`, 60, 15_000, async () => {
          let course = await readCourse(courseId);
          if (!course) return;
          const files = filesInCourse(course);
          for (const file of files) {
            const lesson = course.modules.flatMap((unit) => unit.lessons).find((l) => l.video?.pathname === file.pathname || l.files.some((f) => f.pathname === file.pathname));
            if (!lesson) continue;
            const edited = editCourse(course, { op: "media-remove", lessonId: lesson.id, pathname: file.pathname });
            if (edited.ok) course = edited.course;
          }
          if (files.length) {
            await saveCourse(course, store, true);
            const left = new Set(filesInCourse(course).map((f) => f.pathname));
            gone.push(...files.map((f) => f.pathname).filter((path) => !left.has(path)));
            if (left.size) failed(`a course kept ${left.size} of its files`, courseId);
          }
        });
      }
      if (listing.podcast) {
        const podcastId = listing.podcast.id;
        const productId = listing.id;
        await withLock(`nl:pod:${podcastId}:lock`, 60, 15_000, async () => {
          let podcast = await readPodcast(podcastId);
          if (!podcast || podcast.episodes.length === 0) return;
          for (const episode of [...podcast.episodes]) {
            const edited = editPodcast(podcast, { op: "remove", id: episode.id });
            if (edited.ok) {
              podcast = edited.podcast;
              gone.push(episode.pathname);
            }
          }
          await savePodcast(podcast);
          await setPodcastEpisodes(key, productId, podcast.episodes.length);
        });
      }
    } catch (error) {
      failed(`one product's records (${listing.id})`, error);
    }
  }

  // The bytes, now that nothing points at them. A lesson's video kept by the
  // video service is taken away there (and kept in line there if it cannot
  // be just now: lib/stream.ts); everything else, from the file store.
  const late = () => Date.now() > until;
  /** Deletes files a few at a time, several at once: one after another, a large store would take hours. */
  const removeAll = async (paths: string[]): Promise<void> => {
    let at = 0;
    const work = async () => {
      while (at < paths.length && !late()) {
        const some = paths.slice(at, at + 20);
        at += some.length;
        await hands.remove(some);
      }
    };
    await Promise.all(Array.from({ length: 6 }, work));
    if (at < paths.length) throw new Error("out of time");
  };
  try {
    for (const path of gone.filter((path) => readStreamPath(path) !== null)) {
      if (late()) throw new Error("out of time");
      await dropStream(path);
    }
    await removeAll(gone.filter((path) => readStreamPath(path) === null));
  } catch (error) {
    failed("what its records named could not all be deleted", error);
  }
  // And whatever else is in the store's own folders, in either file store,
  // and its community's pictures (since 18 October 2026), which the
  // community's posts then show without.
  const pictures = store.community ? `community/${communityFolder(store.community.id)}/` : "";
  // A store that closes takes its pictures with it (product, link and page pictures, email pictures, its buyers'
  // review photos: images/<imageFolder>/), as the privacy policy says its files go that day (#closed-stores);
  // app/api/image serves them to anybody with the address, whether the store is there or not. A store that stays
  // (a plan ended before October 18, 2026) still shows them, so they are kept.
  const images = closing ? `images/${await imageFolder(key)}/` : "";
  for (const prefix of [`vault/${folder}/`, `stores/${folder}/`, ...(pictures ? [pictures] : []), ...(images ? [images] : [])]) {
    try {
      await removeAll(await hands.list(prefix, prefix === pictures ? undefined : another));
      if (prefix === pictures && store.community) await forgetPictures(communityFolder(store.community.id));
    } catch (error) {
      failed(`what was left under ${prefix.split("/")[0]}/`, error);
    }
  }
  if ((await dropAllStreams(folder, until, another).catch(() => null)) === null) failed("the video service could not be read to its end", folder);
  // Nobody else's is there any more, its pictures' folder read too: who left the address no longer matters.
  if (closing && clean && !others && left.any) {
    const dropped = repliesFor(await redisPipeline([["DEL", await leftKey(store.email)]]), 1);
    if (countOf(dropped?.[0]) === null) failed("the list of who left its address could not be deleted", folder);
  }
  return { files: gone.length, clean, ...(others ? { others } : {}) };
}

/** What a member whose refund could not be made is told it was: the unused part, less what was given back already. */
function unusedOfRow(row: PaidPeriod, day: number): number {
  return row.want ?? stillToGive(unusedOf(row, day), row.back ?? 0);
}

/**
 * KEYS[1] the addresses told (hash), KEYS[2] the email credit (string),
 * KEYS[3] the closing's work (hash); ARGV[1] the emails, ARGV[2] the calls,
 * ARGV[3] the ending (its plan's end, in ms). Starts a closing once an ending,
 * the endings compared as numbers: 1 when started now (no ending or an older
 * one written down: its marks, credit, budget and cursors replaced), 0 when
 * started for this ending already (everything kept), 2 when a newer ending
 * has started already (nothing written: this run's ending is stale), -1 when
 * a key is of another type or either ending is not a whole number of ms in
 * decimal digits, with no sign or leading zero and at most 15 of them
 * (nothing written). lib/redis-memory.ts runs it the same way.
 */
export const CLOSING_START = `-- marktmorgen:closing-start:v2
local t = redis.call("TYPE", KEYS[1]).ok
local c = redis.call("TYPE", KEYS[2]).ok
local w = redis.call("TYPE", KEYS[3]).ok
if (t ~= "hash" and t ~= "none") or (c ~= "string" and c ~= "none") or (w ~= "hash" and w ~= "none") then return -1 end
local function ms(s)
  if s == "0" or (#s <= 15 and string.match(s, "^[1-9][0-9]*$")) then return tonumber(s) end
  return nil
end
local ending = ms(ARGV[3])
if not ending then return -1 end
local of = redis.call("HGET", KEYS[3], "of")
if of then
  local was = ms(of)
  if not was then return -1 end
  if was == ending then return 0 end
  if was > ending then return 2 end
end
redis.call("DEL", KEYS[1])
redis.call("SET", KEYS[2], ARGV[1])
redis.call("DEL", KEYS[3])
redis.call("HSET", KEYS[3], "calls", ARGV[2], "of", ARGV[3])
return 1`;

/**
 * Starts the closing of an ending, before any email or call to Stripe: the
 * addresses told about an earlier ending forgotten, this one's email credit
 * and call budget set (lib/closing-credit.ts, lib/closing-holds.ts), in one
 * script owned by the ending (Codex S on #3309, Codex G on #3299). Two
 * overlapping closeOne runs that both read no holdFrom start it once: a late
 * start never puts back credit or calls already spent, nor forgets a buyer
 * already told, and a run paused on an older ending never starts it again
 * over a newer one (Codex G's G112, "G3299-EPOCH"). Resolves "started" on the
 * exact 1, "kept" on 0 and "newer" on 2 (closeOne then stops for this
 * store and saves nothing); anything else (-1 for a key of another type or
 * an ending written down that is not a whole number of ms, text, null, a
 * missing or an extra reply) throws UnknownReplyError (CX-123
 * rule 24), and closeOne writes no holdFrom, so it is started the next day.
 */
export async function startClosing(folder: string, emails: number, calls: number, ending: number): Promise<"started" | "kept" | "newer"> {
  if (!Number.isSafeInteger(ending) || ending < 0) throw new Error("a closing's start needs the ending it is for");
  const whole = (n: number) => Math.max(0, Math.floor(n));
  const replies = repliesFor(await redisPipeline([["EVAL", CLOSING_START, 3, toldKey(folder), creditKey(folder), workKey(folder), whole(emails), whole(calls), String(ending)]]), 1);
  const started = replies?.[0];
  if (started === 1) return "started";
  if (started === 0) return "kept";
  if (started === 2) return "newer";
  throw new UnknownReplyError("a closing's start");
}

/**
 * KEYS[1] a store's closing state (text); ARGV[1] "none" when the run read no
 * state, or "is" when it read ARGV[2]; ARGV[3] the state to write. Writes it
 * only over exactly the state the run read or last wrote (a compare-and-set):
 * 1 when written, 0 when another run wrote or deleted it since (nothing
 * written), -1 when the key is of another type or ARGV[1] is neither (nothing
 * written). A plain SET, as closeOne wrote before, so no expiry is set or
 * kept. lib/redis-memory.ts runs it the same way.
 */
export const CLOSING_STATE_SAVE = `-- marktmorgen:closing-state-save:v1
local t = redis.call("TYPE", KEYS[1]).ok
if t ~= "string" and t ~= "none" then return -1 end
local was = redis.call("GET", KEYS[1])
if ARGV[1] == "none" then
  if was then return 0 end
elseif ARGV[1] == "is" then
  if was ~= ARGV[2] then return 0 end
else
  return -1
end
redis.call("SET", KEYS[1], ARGV[3])
return 1`;

/** Another run wrote a store's closing state after this run read it: this run stops for the store, writing nothing more. */
class StaleClosingState extends Error {}

/**
 * closeOne's saves of a store's closing state, from `raw` (the state as it
 * read it), each written only over the state it read or last wrote
 * (CLOSING_STATE_SAVE): a run that read the state before another run
 * advanced it (on a newer ending, or further on this one) never puts its
 * stale snapshot back. `check` asks, before a run acts on its snapshot,
 * whether the state is still the one it read. Either throws
 * StaleClosingState when it is not (closeOne then answers held), and
 * UnknownReplyError on any reply but the exact 1 or 0, or text or null for
 * the check (CX-123 rule 24): nothing is written then, and the next day
 * reads it afresh. A reply that was not text or null at the top is taken as
 * no state read, so a save then writes only where there is none.
 */
function stateSaver(key: string, raw: unknown): ((next: State) => Promise<void>) & { check: () => Promise<void> } {
  let seen: string | null = typeof raw === "string" ? raw : null;
  const save = async (next: State): Promise<void> => {
    const text = JSON.stringify(next);
    const reply = repliesFor(await redisPipeline([["EVAL", CLOSING_STATE_SAVE, 1, stateKey(key), seen === null ? "none" : "is", seen ?? "", text]]), 1)?.[0];
    if (reply === 1) {
      seen = text;
      return;
    }
    if (reply === 0) throw new StaleClosingState();
    throw new UnknownReplyError("a store's closing state save");
  };
  const check = async (): Promise<void> => {
    const replies = repliesFor(await redisPipeline([["GET", stateKey(key)]]), 1);
    const now = replies?.[0];
    if (!replies || (now !== null && typeof now !== "string")) throw new UnknownReplyError("a store's closing state");
    if (now !== seen) throw new StaleClosingState();
  };
  return Object.assign(save, { check });
}

export type Closing = {
  key: string;
  /**
   *   fits       keeps no more than a store with no plan may: nothing to do
   *   running    a plan runs again (or Stripe says one does): out of line
   *   told       a notice was sent today
   *   waiting    told already, and the day has not come
   *   removed    what it kept was removed today
   *   held       something could not be done or checked: tried again tomorrow
   *   gone       the store is not there any more
   */
  state: "fits" | "running" | "told" | "waiting" | "removed" | "held" | "gone";
  note?: string;
  /** Closed without Stripe at its deadline, Stripe never having answered (STRIPE_SILENT_DAYS, DONO-3). */
  lapsed?: true;
  /** Held past the published time (ERASE_WITHIN_DAYS after its closing day), and why: counted for the owner's report. */
  overdue?: OverdueReason;
  /** Only unknown platform billing coverage enters the funded retry index. */
  coverage?: "unknown";
};

/**
 * One store whose plan has ended, looked at for today. A run that finds its
 * snapshot of the store's closing state advanced by another run stops there
 * with a held result, writing nothing more (stateSaver).
 */
export async function closeOne(key: string, now = Date.now(), hands: Hands = HANDS, until = Number.POSITIVE_INFINITY, mayObserve?: () => Promise<boolean>): Promise<Closing> {
  const result = await lookAt(key, now, hands, until, mayObserve);
  // Kept past the published time: counted once a month by reason (DONO-3, the owner's report). A run that did not ask
  // (its daily recheck denied) knows no reason of its own and counts the last one seen, kept on its record; a reason
  // seen is written there when it changes. A count or a note that fails is said in the log; it never holds or moves
  // the closing. The read and the write of the reason are two commands, not one; the closing job runs under its own
  // lock (nl:closing:lock), so no other writer comes between them (fourth pre-review, LEVE 4).
  if (result.overdue) {
    try {
      const [raw] = await redisPipeline([["GET", stateKey(key)]]);
      const kept = parseState(raw);
      if (result.note === "daily-recheck-budget") result.overdue = overdueWhy(kept) ?? result.overdue;
      // Written only over the state just read (CLOSING_STATE_SAVE, as every other write of this state; Claude 4's LOW
      // on #3501): a run that advanced the state in between keeps what it wrote, and this note is simply not made.
      else if (typeof raw === "string" && overdueWhy(kept) !== result.overdue) await redisPipeline([["EVAL", CLOSING_STATE_SAVE, 1, stateKey(key), "is", raw, JSON.stringify({ ...kept, overdueAs: OVERDUE_REASONS.indexOf(result.overdue) })]]);
      await recordOverdue(key, result.overdue, now);
    } catch (error) {
      console.error("counting a closing store kept past its published time failed", error);
    }
  }
  return result;
}

async function lookAt(key: string, now: number, hands: Hands, until: number, mayObserve?: () => Promise<boolean>): Promise<Closing> {
  try {
    return await closeStore(key, now, hands, until, mayObserve);
  } catch (error) {
    if (error instanceof StaleClosingState) return { key, state: "held", note: "another run advanced this store's closing" };
    throw error;
  }
}

async function closeStore(key: string, now: number, hands: Hands, until: number, mayObserve?: () => Promise<boolean>): Promise<Closing> {
  // Only a record Redis says is not there (nil) is gone. One that does not read (a failed request, a record that does
  // not parse, or one under that key for another owner) is unknown (rule 24): the store stays in its lines, its
  // closing state kept, and is looked at again tomorrow (storeForRefExact, lib/store.ts).
  let store: Store | null;
  try {
    store = await storeForRefExact(key);
  } catch (error) {
    console.error("a closing store's record could not be read; it stays in line and is looked at again tomorrow", error);
    return { key, state: "held", note: "its record could not be read" };
  }
  if (!store) {
    await redisPipeline([["ZREM", ENDED_INDEX, key], ["ZREM", FINAL_INDEX, key], ["DEL", stateKey(key)]]);
    return { key, state: "gone" };
  }
  // A closing day that has begun (its memberships ended at Stripe) is seen
  // through, whatever happens to the plan since: its buyers have lost what
  // they paid for, so it can no longer "stay open" (queue item 307 [EC1]).
  const [finalScore] = exactly(await redisPipeline([["ZSCORE", FINAL_INDEX, key]]), 1, "a store's place in the final closing line");
  const was = finalScoreOf(finalScore);
  if (was !== null) {
    const [rawFinal] = exactly(await redisPipeline([["GET", stateKey(key)]]), 1, "a store's closing state");
    const kept = readState(rawFinal);
    // Every write of this state below goes over exactly the state this run read or last wrote (stateSaver): a run
    // whose snapshot another run advanced stops, held, and writes nothing more.
    const saveFinal = stateSaver(key, rawFinal);
    // A state missing, for another ending (two overlapping runs: one put the store in this line, the other saw a plan
    // again and deleted the state) or with no day is never rebuilt as "renewals stopped" or with today as its day
    // (Claude 7's hunt, MÉDIO money): today would give members back less than they paid for. Its day is the one its
    // closing day marked on its address (markShut, below and in closingDay) for this same ending: with that mark, the
    // closing day runs again on it. With none, its day is the earliest one its closing could have had, removalDay of
    // its ending, so members are given back more, never less (rare: a state and its mark both lost; the extra comes
    // from the creator's account, never more than what is still to give or what the charge took; ALL-160, the safe
    // choice that waits on no person). Its buyers not told yet are told first, and its day's steps wait until
    // BUYER_NOTICE_DAYS after the last was told: nothing is removed or given back without that notice.
    // Each step of the closing day is safe to run twice: renewals already stopped are skipped, members already
    // settled are skipped, and a refund still owed is made only after the refunds already on its payment are listed
    // and what its charge gave back is read (giveBackUnused, lib/closing-refunds.ts), never on Stripe's idempotency
    // key alone, which lasts 24 hours.
    let final: State = kept.of === was ? kept : { of: was };
    if (final.day === undefined) {
      const mark = await shutOf(store.handle);
      if (mark && mark.ended === was) {
        final = { ...final, day: mark.since };
        await saveFinal(final);
        console.error(`plan-closing: ${key}'s closing day was lost; it was read back from its address mark and its closing day runs again`);
      } else {
        console.error(`plan-closing: ${key}'s closing day and its address mark were lost; its earliest day is taken, after its buyers are told`);
        const save = saveFinal;
        // A run whose snapshot another run advanced stops here, before it stops renewals or tells anyone on it.
        await saveFinal.check();
        // Nobody is charged by a store that closes, while its buyers are told: stopRenewals skips what has ended.
        try {
          const stopped = await stopRenewals(store, until);
          if (!stopped.done) return { key, state: "held", note: "its closing day was lost, and its members' renewals are not all stopped yet" };
        } catch (error) {
          console.error("stopping a closing store's renewals failed", error);
          return { key, state: "held", note: "its closing day was lost, and Stripe could not be asked to stop its renewals" };
        }
        const earliest = removalDay(was);
        if (tellsBuyers(was) && !final.buyersDone) {
          // Those told before are written down by address (toldKey) and never written to again.
          const named = Math.max(earliest, now + BUYER_NOTICE_DAYS * DAY_MS);
          const cap = buyerNoticeCap(store.tier, paidBefore(store));
          const told = await tellBuyers(store, was, named, final.buyersAfter ?? "", until, final.buyersPages ?? 0, buyerPagesCap(cap)).catch((error) => {
            console.error("telling a closing store's buyers failed", error);
            return null;
          });
          if (!told) return { key, state: "held", note: "its closing day was lost, and its buyers could not all be read or told yet" };
          if (told.blocked === "postal") return { key, state: "held", note: "no company postal address for its buyers' notice" };
          final = { ...final, buyersFrom: final.buyersFrom ?? now, buyersAfter: told.after, buyersPages: told.pages, untold: (final.untold ?? 0) + told.untold, ...(told.capped ? { buyersCapped: 1 } : {}), ...(told.done ? { buyersDone: now } : {}) };
          await save(final);
          if (!told.done) return { key, state: "told", note: "its closing day was lost: its buyers, in part" };
        }
        if (final.buyersDone && now < afterBuyersTold(earliest, final.buyersDone)) return { key, state: "waiting", note: "its closing day was lost: its buyers are told, and it closes a notice's length after" };
        final = { ...final, day: earliest };
        await save(final);
      }
    }
    // A plan paid for it since its day began (a checkout opened before and
    // finished on it) is ended and returned in full (lib/closing-plan-guard.ts).
    // Set above in every case; never today.
    const finalDay = final.day ?? removalDay(was);
    await markShut(store, finalDay, was);
    // The durable final index survives a late active snapshot, which clears
    // planEndedAt. Keep the original closing proof for the refund guard.
    const closingStore = store.planEndedAt ? store : { ...store, planEndedAt: new Date(was).toISOString() };
    if (mayObserve && !(await mayObserve())) return overdueAt({ key, state: "held", coverage: "unknown", note: "daily-recheck-budget" }, final.day ?? final.lapseFrom, now);
    const latePlansChecked = await refuseLatePlans(closingStore).catch((error): StripeFailure => {
      console.error("checking a closing store platform coverage failed", error);
      return stripeFailure(error);
    });
    // Our platform key giving no answer about a late plan is ours or Stripe's, never the creator's: it holds, with
    // no deadline (Claude 3's H1 on #3463). Only the creator's own account's silence lapses (silenceLapses).
    if (latePlansChecked !== true) {
      return overdueAt({ key, state: "held", coverage: "unknown", note: "its plan subscriptions could not all be checked", overdue: reasonOf(latePlansChecked) }, final.day ?? final.lapseFrom, now);
    }
    if (final.removed) {
      if (!final.due) {
        await markDue(key, now);
        await saveFinal({ ...final, due: now });
      }
      return { key, state: "removed", note: "its records are deleted by the next walk" };
    }
    const folderFinal = await storeFolder(storeRef(store));
    return closingDay(store, key, final, was, finalDay, folderFinal, now, hands, until, saveFinal);
  }
  const endedAt = Date.parse(store.planEndedAt);
  if (standingOf(store, now / 1000) !== "ended" || !Number.isFinite(endedAt)) {
    // A plan runs again: a store in line for the walk is taken out of it.
    await unmarkDue(key).catch(() => {});
    await redisPipeline([["ZREM", ENDED_INDEX, key], ["DEL", stateKey(key)]]);
    return { key, state: "running" };
  }
  // On a break the creator chose (lib/plan-pause.ts): everything is kept and
  // nobody is written to until it ends. Nothing is written down either, so
  // the day after it ends this store is looked at as if for the first time.
  if (await onBreak(key, now / 1000)) return { key, state: "held", note: "on a break" };
  const [raw] = exactly(await redisPipeline([["GET", stateKey(key)]]), 1, "a store's closing state");
  const read = readState(raw);
  // Notices about an earlier ending say nothing about this one.
  const state: State = read.of === endedAt ? read : { of: endedAt };
  const save = stateSaver(key, raw);
  const closes = closesStore(endedAt);
  const send = async (kind: "ended" | "month" | "week" | "removed", day: number, held: number): Promise<boolean> => {
    const { subject, text } =
      closes && kind !== "removed" ? closingLetter(kind, store.name, endedAt, day, now, await closingNews(store, endedAt, day, state.untold ?? 0, Boolean(state.buyersCapped))) : letter(kind, store, held, endedAt, day, now);
    // The same notice asked for twice in a day is sent once (a record that
    // could not be written after it went out).
    const idempotencyKey = `${stateKey(key)}:${endedAt}:${kind}`;
    const sent = await sendEmail({ meter: { by: "company" }, from: NIMBUS_FROM, to: store.email, replyTo: SUPPORT_EMAIL, subject, text, idempotencyKey }).catch((error) => {
      console.error("sending a notice about an ended plan's files failed", error);
      return false;
    });
    return sent !== false;
  };

  if (state.removed) {
    // A closing store, after its day: in line for the walk, which deletes its records.
    if (closes) {
      if (!state.due) {
        await markDue(key, now);
        await save({ ...state, due: now });
      }
      return { key, state: "removed", note: "its records are deleted by the next walk" };
    }
    // Done. All that can be left is the letter saying so, if it could not
    // be sent on the day.
    if (!state.said && isSenderConfigured() && (await send("removed", now, 0))) await save({ ...state, said: now });
    return { key, state: "fits" };
  }
  if (!closes && state.fit && now - state.fit < RECHECK_DAYS * DAY_MS) return { key, state: "fits" };

  const folder = await storeFolder(storeRef(store));
  const held = (await hands.measure(folder)) + (store.community && hands.pictures ? await hands.pictures(store.community.id) : 0);
  if (!closes && held <= keptRoomFor(endedAt)) {
    // It fits, so whatever it was told no longer stands. Should it ever keep
    // more again (a copy stamped for a buyer is kept in its folder too), it
    // is told from the start, and has its week from that notice.
    await save({ of: endedAt, fit: now });
    return { key, state: "fits" };
  }

  // Queue item 307 [EC1]: from the day the plan ended no member is charged
  // again (lib/closing-holds.ts); the creator's first notice says what that
  // means for them, so it waits on it, and the hold is tried again each day.
  if (closes && !state.holdFrom) {
    // The addresses told about an earlier ending say nothing about this one;
    // this one's emails and calls to Stripe are capped before any is spent
    // (lib/closing-credit.ts, lib/closing-holds.ts).
    const cap = buyerNoticeCap(store.tier, paidBefore(store));
    // A newer ending has started while this run was on its older snapshot:
    // nothing of it is saved, and the next day reads the newer one.
    const start = await startClosing(folder, cap * EMAILS_PER_BUYER_PER_ENDING, cap * STRIPE_CALLS_PER_MEMBER, endedAt);
    if (start === "newer") return { key, state: "held", note: "a newer ending of this store already started" };
    Object.assign(state, { holdFrom: now });
    await save(state);
  } else {
    // A run that read the state before another run advanced it (a newer
    // ending started, or this one went further) stops here, before it holds,
    // tells or removes anything on its snapshot.
    await save.check();
  }
  if (closes && !state.hold) {
    const hold = await holdCharges(store, endedAt, until).catch((error) => {
      console.error("holding a closing store's members' charges failed", error);
      return null;
    });
    // Every page of its memberships is read first (a part a day for a store
    // with more than one run can read); a member that could not be held does
    // not hold up the notices: it is tried again every day, and counted.
    if (!hold?.done) return { key, state: "held", note: "its members are not all reached yet" };
    Object.assign(state, { hold: now });
    await save(state);
  } else if (closes && !state.renewals) {
    await retryHolds(store, endedAt, until).catch((error) => console.error("trying a closing store's members again failed", error));
  }

  if (!isSenderConfigured()) return { key, state: "held", note: "no way to write to the creator" };

  // The day is never sooner than a week after the last notice went out, nor
  // sooner than BUYER_NOTICE_DAYS after the last buyer was told.
  const buyersApply = tellsBuyers(endedAt);
  let day = Math.max(removalDay(endedAt), state.week ? state.week + WARN_WEEK_DAYS * DAY_MS : 0);
  if (buyersApply) day = afterBuyersTold(day, state.buyersDone);
  if (buyersApply && !state.buyersDone && now >= buyersStartOn(day)) {
    const cap = buyerNoticeCap(store.tier, paidBefore(store));
    const told = await tellBuyers(store, endedAt, day, state.buyersAfter ?? "", until, state.buyersPages ?? 0, buyerPagesCap(cap)).catch((error) => {
      console.error("telling a closing store's buyers failed", error);
      return null;
    });
    if (!told) return { key, state: "held", note: "its buyers could not all be read or told yet" };
    if (told.blocked === "postal") {
      console.error("plan-closing: a store's buyers cannot be told: Marktmorgen has no postal address (lib/company-postal.ts); it does not close until they are");
      return { key, state: "held", note: "no company postal address for its buyers' notice" };
    }
    if (told.capped) console.error("plan-closing: a store's payments were not all read within its closing's cap; the rest are counted as not told");
    Object.assign(state, { buyersFrom: state.buyersFrom ?? now, buyersAfter: told.after, buyersPages: told.pages, untold: (state.untold ?? 0) + told.untold, ...(told.capped ? { buyersCapped: 1 } : {}), ...(told.done ? { buyersDone: now } : {}) });
    await save(state);
    if (told.done) day = afterBuyersTold(day, now);
    else return { key, state: "told", note: "buyers, in part" };
  }
  const due = noticeFor(endedAt, now);
  if (!state[due]) {
    // The last notice names the day it makes true: a week from today, when
    // it goes out later than a week before the day first given.
    const named = due === "week" ? Math.max(removalDay(endedAt), now + WARN_WEEK_DAYS * DAY_MS) : removalDay(endedAt);
    if (!(await send(due, named, held))) return { key, state: "held", note: "the notice could not be sent" };
    await save({ ...state, [due]: now });
    return { key, state: "told", note: due };
  }
  if (!state.week || now < day || (buyersApply && !state.buyersDone)) return { key, state: "waiting" };

  // The day has come. Stripe is asked, today, before anything is touched:
  // about the subscription this store has written down, and then for any
  // other in good standing that names it.
  if (mayObserve && !(await mayObserve())) return overdueAt({ key, state: "held", coverage: "unknown", note: "daily-recheck-budget" }, closes ? day : undefined, now);
  if (!isBillingConfigured()) return overdueAt({ key, state: "held", coverage: "unknown", note: "Stripe could not be asked", overdue: "key" }, closes ? day : undefined, now);
  // DONO-3: only Stripe giving no answer at all (lib/stripe-silence.ts) lets the deadline pass without it. A reply in
  // a shape or a funding this code cannot read, Stripe not configured, or a failure of ours holds the day as before.
  let own: SubscriptionState | null = null;
  let live: StartedSubscription | null | undefined;
  const failures: StripeFailure[] = [];
  const missed = (error: unknown) => failures.push(stripeFailure(error));
  try {
    if (store.subscriptionId) {
      let failure: unknown = null;
      let failed = false;
      own = await readSubscription(store.subscriptionId, store, (error) => { failed = true; failure = error; });
      // Unknown with no failure is an answer this code cannot read (a shape, a funding).
      if (own.state === "unknown") failures.push(failed ? stripeFailure(failure) : "answer");
    }
    // Stripe's search can lag about a minute; its list by the store's customer does not, so a plan paid just
    // before this check still keeps the store (the owner's decision: a plan started in time saves it). Read even
    // when the store's own subscription is unknown: an independent answer that a plan runs keeps the store.
    if (own?.state !== "active") {
      const observation = await observeStoreSubscriptions(store);
      let searchKnown = true;
      try { live = (await observation.find()).live; }
      catch (error) {
        searchKnown = false;
        console.error("searching for an ended store's plan failed", error);
        missed(error);
      }
      // A positive, independent customer observation can still save the store
      // when search is unavailable; an empty list cannot prove unknown absence.
      if (!live) {
        try { live = await observation.customerLive(); }
        catch (error) {
          // With the search failed this is mostly the same failure again; it is counted either way.
          if (searchKnown || stripeFailure(error) !== "silent") missed(error);
        }
      }
    }
  } catch (error) {
    console.error("asking Stripe about an ended plan failed", error);
    failures.push("other");
  }
  if (own?.state === "active" || live) {
    // Stripe says a plan runs: written down here, outside what can lapse; a write of ours that fails holds the day.
    try {
      if (own?.state === "active") await setSubscription(key, { active: true, tier: own.tier, cycle: own.cycle, trialEnds: own.trialing ? own.until : 0, shared: own.shared, period: own.period });
      // Our note was wrong, or the plan was started again a moment ago: put right.
      else if (live) await setSubscription(key, { customerId: live.customerId, subscriptionId: live.subscriptionId, active: true, tier: live.tier, cycle: live.cycle, trialEnds: live.trialEnds, shared: live.shared, period: live.period });
      await redisPipeline([["DEL", stateKey(key)]]);
    } catch (error) {
      console.error("writing down that an ended store's plan runs failed", error);
      return { key, state: "held", note: "Stripe says a plan runs, and it could not be written down" };
    }
    return { key, state: "running", note: "Stripe says the plan runs" };
  }
  const failure = failureOf(failures);
  if (failure !== null) {
    // Whether a plan runs is our platform key's question: giving no answer is ours or Stripe's, never the creator's,
    // and holds with no deadline (Claude 3's H1 on #3463).
    return overdueAt({ key, state: "held", coverage: "unknown", note: "Stripe could not be asked", overdue: reasonOf(failure) }, closes ? day : undefined, now);
  }

  if (closes) return closingDay(store, key, state, endedAt, day, folder, now, hands, until, save);

  const done = await removeStored(key, hands, until);
  if (!done.clean) return { key, state: "held", note: `removed ${done.files}, and something could not be removed` };
  const after = (done.others ? 0 : await hands.measure(folder)) + (store.community && hands.pictures ? await hands.pictures(store.community.id) : 0);
  if (after > keptRoomFor(endedAt)) return { key, state: "held", note: `removed ${done.files} and it still keeps ${bytesWords(after)}` };
  await save({ ...state, removed: now });
  if (await send("removed", now, 0)) await save({ ...state, removed: now, said: now });
  return { key, state: "removed", note: `${done.files} files` };
}

/**
 * A closing store's day, once Stripe has said it has no plan. In order, each
 * step written down as it is done so a day that stops half-way carries on
 * the next: the renewals of what it sold stopped at Stripe (nothing it sold
 * is charged again once it is closed); what its files left under their own
 * names deleted, which only its products can find (lib/closed-store-data.ts,
 * deleteSalesTraces); its files removed; and its line for the walk that
 * deletes its records.
 */
async function closingDay(store: Store, key: string, state: State, endedAt: number, day: number, folder: string, now: number, hands: Hands, until: number, save: (next: State) => Promise<unknown>): Promise<Closing> {
  const result = await closingSteps(store, key, state, endedAt, day, folder, now, hands, until, save, ownOnce(store));
  return overdueAt(result, state.day ?? state.lapseFrom ?? day, now);
}

async function closingSteps(store: Store, key: string, state: State, endedAt: number, day: number, folder: string, now: number, hands: Hands, until: number, save: (next: State) => Promise<unknown>, own: () => Promise<"ok" | OverdueReason>): Promise<Closing> {
  let next: State = state;
  // DONO-3: the creator's own account silent past the deadline on one of its steps (silenceLapses); the step is
  // passed over on this run only, never written down as done, so a run that stops later asks Stripe again. Held, it
  // says why (`silentAs`).
  let lapsed = false;
  let silentAs: OverdueReason = "other";
  /** The creator's own account giving no answer on a step: lapses only as silenceLapses says. */
  const silenceLapsesNow = async (): Promise<boolean> => {
    const lapse = await silenceLapses(store, next, now, save, own);
    if (lapse !== true) {
      silentAs = lapse;
      return false;
    }
    lapsed = true;
    return true;
  };
  // Third pre-review, ALTO 1: the creator's account refusing us (403 account_invalid) is what a creator who
  // disconnected gives, but also what every account gives when our platform key is another account's. So it is
  // silence only after STRIPE_SILENT_DAYS of refusals in a row (refusedFrom, written at the first, cleared by any
  // answer of the account), and only when the platform reads this store's own subscription in the same run; when it
  // cannot, the store is held as our key's ("key"), never lapsed.
  // Fourth pre-review: refusals count in a row only when seen on runs no more than REFUSAL_GAP_MS apart
  // (refusedLast), and several distinct accounts refusing together are ours, never a lapse (lib/held-stores.ts).
  let refusedAs: OverdueReason = "other";
  let ownChecked: "ok" | OverdueReason | null = null;
  const account = store.stripeAccountId;
  /** Today's note of the account's reply, which the joint-failure lock counts: true only when confirmed (or no account). */
  const note = async (refused: boolean): Promise<boolean> => {
    if (!account) return true;
    try {
      await noteAccountReply(account, refused, now);
      return true;
    } catch (error) {
      console.error("noting a creator account's reply failed", error);
      return false;
    }
  };
  const refusalLapses = async (): Promise<boolean> => {
    const restart = next.refusedFrom === undefined || next.refusedLast === undefined || now - next.refusedLast > REFUSAL_GAP_MS;
    next = { ...next, refusedFrom: restart ? now : next.refusedFrom, refusedLast: now };
    await save(next);
    // A refusal not confirmed in today's note would leave the lock counting without it: held this run (Codex T's
    // review of #3463, HIGH), never read as "not together".
    if (!(await note(true))) {
      refusedAs = "other";
      return false;
    }
    // Several accounts refusing together is ours, whatever this store's own count says: kept, reported as our key's.
    if (await accountsRefuseTogether(now)) {
      refusedAs = "key";
      return false;
    }
    // Never before the deadline, STRIPE_SILENT_DAYS after the closing day (with no day written down, never: rule 24).
    if (restart || now < (next.refusedFrom ?? now) + STRIPE_SILENT_DAYS * DAY_MS || next.day === undefined || now < next.day + STRIPE_SILENT_DAYS * DAY_MS) return false;
    ownChecked ??= await own();
    if (ownChecked !== "ok") {
      refusedAs = ownChecked;
      return false;
    }
    lapsed = true;
    return true;
  };
  const failureLapses = (kind: StripeFailure): Promise<boolean> => (kind === "silent" ? silenceLapsesNow() : kind === "refused" ? refusalLapses() : Promise.resolve(false));
  const heldAs = (kind: StripeFailure): OverdueReason => (kind === "refused" ? refusedAs : kind === "silent" ? silentAs : reasonOf(kind));
  /** The account answered: a run of refusals, or of silence, is over. */
  const answered = async (): Promise<void> => {
    await note(false);
    if (next.refusedFrom === undefined && next.refusedLast === undefined && next.silentFrom === undefined && next.silentLast === undefined) return;
    next = { ...next, refusedFrom: undefined, refusedLast: undefined, silentFrom: undefined, silentLast: undefined };
    await save(next);
  };
  if (!next.renewals) {
    // The day is written down before the store enters FINAL_INDEX: once it is
    // there, a run that finds no day takes its own `now` (closeOne, closingOf),
    // a later date that would give members back less of what they paid for.
    if (!next.day) {
      next = { ...next, day };
      await save(next);
    }
    // From here the closing is seen through (FINAL_INDEX): no release, no "it stays open".
    await redisPipeline([["ZADD", FINAL_INDEX, endedAt, key], ["ZREM", HELD_INDEX, key]]);
    // A moved notice chosen before carries the day the store really closed, so its released copy counts its 90 days
    // from it, as the page does (Claude 1's MEDIUM 2 on #3730). Not confirmed written: held, tried again next run.
    const realDay = next.day ?? day;
    if (store.exitNotice && store.exitNotice.closedAt !== realDay && !(await setExitNoticeDay(storeRef(store), realDay))) {
      return { key, state: "held", note: "its moved notice could not be given the real closing day yet" };
    }
    // No plan can be paid for it from here: its open plan checkouts are
    // expired, and its address is marked for after its records are gone.
    await markShut(store, next.day ?? day, endedAt);
    // Not known in full: an open plan checkout could still be paid. Its members' renewals are still stopped
    // below on this run (a renewal is a charge whose card fee never comes back); then the day is held, its
    // `renewals` mark not written, so the next run reads the checkouts again (stopRenewals skips what is ended).
    let checkoutsError: unknown = null;
    const checkoutsRead = await expirePlanCheckouts(store, store.stripeCustomerId ? [store.stripeCustomerId] : []).then(
      () => true,
      (error) => {
        console.error("reading a closing store's open plan checkouts failed", error);
        checkoutsError = error;
        return false;
      },
    );
    let renewalsSilent = false;
    try {
      const stopped = await stopRenewals(store, until);
      await answered();
      // Not all reached (out of the run's time, or a page not read whole) is never silence: it carries on tomorrow.
      if (!stopped.done) return { key, state: "held", note: "the renewals it sold are not all stopped yet" };
    } catch (error) {
      console.error("stopping a closing store's renewals failed", error);
      const kind = stripeFailure(error);
      if (kind === "answer" || kind === "key") await answered();
      if (!(await failureLapses(kind))) return { key, state: "held", note: "Stripe could not be asked to stop its renewals", overdue: heldAs(kind) };
      renewalsSilent = true;
    }
    // The store's open plan checkouts are read with our platform key: its silence holds, never lapses (H1 on #3463).
    if (!checkoutsRead) return { key, state: "held", note: "its open plan checkouts could not all be read", overdue: reasonOf(stripeFailure(checkoutsError)) };
    if (checkoutsRead && !renewalsSilent) {
      next = { ...next, renewals: now };
      await save(next);
    }
  }
  // Queue item 307 [EC1], part 4: what members paid for past this day and the
  // creator did not give back, given back now from the creator's own
  // account, once (lib/closing-refunds.ts); a member whose refund the balance
  // did not cover is told so, with the creator's contact.
  if (!next.refunds) {
    let thrown: unknown = null;
    const settled = await giveBackUnused(store, next.day ?? day, { until, final: true }).catch((error) => {
      console.error("giving back a closing store's members' unused time failed", error);
      thrown = error;
      return null;
    });
    // Another run's lock, or a failure of ours, is never silence; only Stripe giving no answer lapses (DONO-3).
    if (settled === "busy" || (settled === null && !(await failureLapses(stripeFailure(thrown))))) return { key, state: "held", note: "its members' unused time is not settled yet", ...(settled === null ? { overdue: heldAs(stripeFailure(thrown)) } : {}) };
    // Told for what happened: the balance did not cover it, or the closing's limit of calls did not reach it.
    // The members' payments not read (rule 24, main) are never "nobody to tell": the day is held, its refunds not written
    // down as settled. Every read of them below goes through these two.
    const unread = { key, state: "held" as const, note: "its members' payments could not be read" };
    const readPeriods = () => paidPeriods(store).catch((error) => {
      console.error("reading a closing store's members' payments failed", error);
      return null;
    });
    const readUnused = () => unusedRows(store, next.day ?? day).catch((error) => {
      console.error("reading a closing store's members' payments failed", error);
      return null;
    });
    const tellUnmade = async (): Promise<Closing | null> => {
      for (const [why, r] of [["balance", "short"], ["limit", "over"]] as const) {
        const read = await readPeriods();
        if (!read) return unread;
        const periods = [...read];
        const left = periods.filter(([, row]) => row.r === r && row.f === 1 && !row.m);
        if (!left.length) continue;
        // An address already sent its follow-up (another subscription's letter) takes a credit for this one.
        const told = await tellRefundShort(store, left.map(([, row]) => ({ email: row.e, amount: unusedOfRow(row, next.day ?? day), cur: row.cur })), endedAt, why, 0, { followed: followedUp(periods.map(([, row]) => row)) });
        if (!told.ok) return { key, state: "held", note: "its members whose refund could not be made are not all told yet", overdue: "notice" };
        for (const [sub, row] of left) await savePaidPeriod(store, sub, { ...row, m: 1 });
        if (told.untold) console.error(`plan-closing: ${told.untold} members whose refund could not be made were not covered by the store's closing emails`);
      }
      return null;
    };
    // Those told before (balance short, limit reached) are told first, also when the step lapses (A1).
    const stop = await tellUnmade();
    if (stop) return stop;
    let unpaid = settled === null;
    if (settled !== null && settled !== "changed" && settled !== "unavailable") {
      // The creator's account answered on this step: a run of silence or refusals is over (Claude 6's N1 on #3463).
      if (settled.answered) await answered();
      // Answered after the renewals step lapsed on the account's silence or refusal on this run (Claude 1's review of
      // #3463, MEDIUM): the silence was not the creator's, so the lapse is undone and the store held, its renewals
      // asked again on the next run with the count started again. Never removed as lapsed with them unstopped.
      if (settled.answered && lapsed && !next.renewals) return { key, state: "held", note: "the renewals it sold are not all stopped yet", overdue: "other" };
      const unsettled = await readUnused();
      if (!unsettled) return unread;
      const left = unsettled.filter((row) => row.paid.r !== "pending");
      if (settled.failed > 0 || left.length > 0) {
        // Rows past one request or the run's time are progress, carried on tomorrow. Refunds Stripe failed lapse only
        // past the deadline, on this run's own lapse (`lapsed`, from the renewals step) or, once the renewals were
        // stopped, on this step's own: what failed is read as the renewals' failures are (failureOf, stripeFailure),
        // and only the account's silence or refusal, with no answer on this run, counts, through the same streak,
        // together and platform guards (Claude 6's N1 on #3463).
        if (settled.failed === 0 || Date.now() > until) return { key, state: "held", note: "its members' unused time is not all settled yet" };
        if (!lapsed) {
          const kind = failureOf((settled.errors ?? []).map(stripeFailure)) ?? "other";
          if (settled.answered || !(await failureLapses(kind))) return { key, state: "held", note: "its members' unused time is not all settled yet", overdue: settled.answered ? "other" : heldAs(kind) };
        }
        unpaid = true;
      }
    }
    if (unpaid) {
      // A1 of the pre-reviews: closed without Stripe, each member whose paid time was not given back is told, with the
      // day the store closed, that the refund may not have been made and how to reach the creator ("If it cannot be,
      // we will email you", lib/closing-buyers-rules.ts), before anything is deleted. Their rows are given up (a
      // refund not made on the closing day: "over", final) only once that notice went out, so a Stripe that answers
      // again before it is still asked for the refund. A notice that cannot go out, or a closing out of email
      // credit, holds the store: nobody's paid time is deleted untold.
      const owedRows = await readUnused();
      if (!owedRows) return unread;
      const periodsNow = await readPeriods();
      if (!periodsNow) return unread;
      const owed = owedRows.filter((row) => row.paid.r !== "pending").map((row) => ({ row, want: stillToGive(row.unused, row.paid.back ?? 0) }));
      // One letter an address, whatever its subscriptions, and, closed also before the renewals were stopped, the
      // renewals said in that same letter (`n`): a member already told of the closing gets one follow-up, the one its
      // notice paid for; a letter past it takes a credit (Claude 1 cloud's review of #3463, MEDIUM).
      const renewalsToo = lapsed && !next.renewals && !next.renewalsTold;
      const told = await tellRefundShort(store, oneLetterAnAddress(owed.map(({ row, want }) => ({ email: row.paid.e, amount: want, cur: row.paid.cur }))), endedAt, "lapse", next.day ?? day, {
        followed: followedUp([...periodsNow.values()]),
        renewals: renewalsToo,
      });
      if (!told.ok || told.uncredited > 0) return { key, state: "held", note: "its members whose refund may not have been made are not all told yet", overdue: "notice" };
      for (const { row, want } of owed) await savePaidPeriod(store, row.sub, { ...row.paid, r: "over", f: 1, want, m: 1, ...(renewalsToo ? { n: 1 as const } : {}) });
    } else {
      next = { ...next, refunds: now };
      await save(next);
    }
  }
  // Claude 3's M2 on #3463: closed before its members' renewals were stopped at Stripe, each member with a known
  // subscription is told, before anything is deleted, that it may keep renewing, how to stop it and the day the
  // store closed. A notice that cannot go out, or a closing out of email credit, holds the store, as the refund
  // notice does; once told, it is written down (`renewalsTold`) and not sent again.
  if (lapsed && !next.renewals && !next.renewalsTold) {
    // Not again to an address told in its refund letter (`n`); one already sent its follow-up (`m`: the balance or the
    // limit letter) takes a credit for this one (Claude 1 cloud's review of #3463, MEDIUM).
    const renewalRows = await paidPeriods(store).catch((error) => {
      console.error("reading a closing store's members' payments failed", error);
      return null;
    });
    if (!renewalRows) return { key, state: "held", note: "its members' payments could not be read" };
    const rows = [...renewalRows.values()];
    const inRefundLetter = new Set(rows.filter((row) => row.n === 1 && typeof row.e === "string").map((row) => normaliseEmail(row.e)));
    const emails = [...new Set(rows.map((row) => row.e).filter((email): email is string => typeof email === "string" && email.length > 0).map((email) => normaliseEmail(email)))].filter((email) => !inRefundLetter.has(email));
    const told = await tellRefundShort(store, emails.map((email) => ({ email, amount: 0, cur: "usd" })), endedAt, "renewals", next.day ?? day, { followed: followedUp(rows) });
    if (!told.ok || told.uncredited > 0) return { key, state: "held", note: "its members whose renewals were not stopped are not all told yet", overdue: "notice" };
    next = { ...next, renewalsTold: now };
    await save(next);
  }
  try {
    await deleteSalesTraces(store);
  } catch (error) {
    console.error("deleting what a closing store's files left failed", error);
    return { key, state: "held", note: "what its files left could not be deleted" };
  }
  const done = await removeStored(key, hands, until, true);
  if (!done.clean) return { key, state: "held", note: `removed ${done.files}, and something could not be removed` };
  const after = (done.others ? 0 : await hands.measure(folder)) + (store.community && hands.pictures ? await hands.pictures(store.community.id) : 0);
  if (after > keptRoomFor(endedAt)) return { key, state: "held", note: `removed ${done.files} and it still keeps ${bytesWords(after)}` };
  if (lapsed) {
    // The case, written down before anything else goes (MÉDIO-2 of the second pre-review): on its dated record (kept
    // ERASED_KEPT_DAYS after the walk) with when it lapsed and, closed before its renewals were stopped, how many of
    // its members' subscriptions were known here (M2: only their number; their ids and the account's are not kept
    // past the closing, which keeps only dates). Then counted once, in the month it lapsed, under a mark of its own
    // (lib/held-stores.ts, HELD_ONCE): a run tried again, in that month or another, never counts it twice.
    const unstopped = !next.renewals ? (await paidPeriods(store)).size : 0;
    next = { ...next, lapsed: next.lapsed ?? now, ...(unstopped ? { unstopped } : {}) };
    await save(next);
    await recordLapsed(key, next.lapsed ?? now);
  }
  // Its members' last payments and the addresses told, kept only for the closing.
  await forgetHeld(store, folder);
  await forgetTold(folder);
  await forgetCredit(folder);
  await markDue(key, now);
  // Kept in FINAL_INDEX until its records are gone (closeOne, "gone"), so a
  // plan checkout is refused, and a plan paid for it returned, until then.
  if (lapsed) {
    await save({ ...next, removed: now, due: now });
    console.error(`plan-closing: Stripe never answered about a closed store by its deadline; it was closed without it, ${next.unstopped ?? 0} known member renewals not confirmed stopped at Stripe, and its records are deleted by the next walk`);
    return { key, state: "removed", lapsed: true, note: `closed without Stripe at its deadline, ${done.files} files: its records are deleted by the next walk` };
  }
  await save({ ...next, removed: now, due: now });
  return { key, state: "removed", note: `closed, ${done.files} files: its records are deleted by the next walk` };
}

/** The addresses already sent their one follow-up letter of a closing (a paid period marked `m`). */
function followedUp(rows: PaidPeriod[]): string[] {
  return rows.filter((row) => row.m === 1 && typeof row.e === "string" && row.e.length > 0).map((row) => normaliseEmail(row.e));
}

/** The refunds owed, one entry an address: its amounts added up by currency, so a member with two subscriptions gets one letter. */
function oneLetterAnAddress(owed: { email: string; amount: number; cur: string }[]): { email: string; amount: number; cur: string; also: { amount: number; cur: string }[] }[] {
  const byAddress = new Map<string, { email: string; sums: Map<string, number> }>();
  for (const { email, amount, cur } of owed) {
    const address = normaliseEmail(typeof email === "string" ? email : "");
    const entry = byAddress.get(address) ?? { email, sums: new Map<string, number>() };
    entry.sums.set(cur, (entry.sums.get(cur) ?? 0) + amount);
    byAddress.set(address, entry);
  }
  return [...byAddress.values()].map(({ email, sums }) => {
    const [first, ...rest] = [...sums].map(([cur, amount]) => ({ amount, cur }));
    return { email, amount: first.amount, cur: first.cur, also: rest };
  });
}

/**
 * Any plan subscription Stripe has for a store in its closing day, in good
 * standing or still able to charge, is ended and its payment since the day
 * began returned (lib/closing-plan-guard.ts). Stripe not answering is tried
 * again on the next run; the daily sync and the way back check it too.
 */
async function refuseLatePlans(store: Store): Promise<true | StripeFailure> {
  if (!isBillingConfigured()) return "key";
  let complete = true;
  // What failed, put together: "silent" only when every read that failed gave no answer (lib/stripe-silence.ts).
  const failures: StripeFailure[] = [];
  const missed = (error: unknown) => {
    complete = false;
    failures.push(stripeFailure(error));
  };
  const ids = new Map<string, string>();
  const observation = await observeStoreSubscriptions(store);
  try {
    const found = await observation.find();
    if (found.live) ids.set(found.live.subscriptionId, found.live.customerId);
    for (const id of found.lapsed) ids.set(id, found.customerId ?? "");
  } catch (error) {
    missed(error);
    console.error("searching for a plan paid for a closing store failed", error);
  }
  // This observation is independent: a rejected address search must never
  // prevent us from finding and stopping a late charge by customer.
  try {
    for (const row of observation.customerPlans()) {
      if (row.status === "canceled" || row.status === "incomplete_expired") continue;
      if (!ids.has(row.id)) ids.set(row.id, row.customerId);
    }
  } catch (error) {
    missed(error);
    console.error("listing plans paid for a closing store failed", error);
  }
  for (const [id, customerId] of ids) {
    try {
      let stopped = false;
      const result = await refusePlanIfClosing({ store, handle: store.handle, subscriptionId: id, customerId, onStopped: () => { stopped = true; } });
      // A pending refund is self-contained in UNDO_KEY and retried after the
      // store is gone. Only a proved cancellation may hand it over: merely
      // returning "returning" can also mean an unreadable queue or live plan.
      if (result !== "returned" && result !== "returned-early" && !(result === "returning" && stopped)) {
        complete = false;
        failures.push("other");
      }
    } catch (error) {
      missed(error);
      console.error("refusing a plan paid for a closing store failed", error);
    }
  }
  return complete ? true : failureOf(failures) ?? "other";
}

/**
 * What the walk does last for each store it deleted (lib/closed-store-data.ts,
 * eraseClosed): writes down that it is done, kept a while so a late look at
 * the store knows. Its owner was told the day in three notices, and is not
 * written to again.
 */
export async function finishClosed(entry: Batched, now = Date.now()): Promise<void> {
  // A store walked by its own ids only: another store holds its address now, so nothing is written there (Claude 7's
  // ALTO 1 on #3643).
  if (entry.marksOnly) return;
  const key = stateKey(entry.ref);
  const [raw] = exactly(await redisPipeline([["GET", key]]), 1, "a closed store's closing state");
  await redisPipeline([["SET", key, JSON.stringify({ ...readState(raw), erased: now }), "EX", ERASED_KEPT_DAYS * 86_400]]);
}

/** How long the closing record of a deleted store is kept: dates only, the company's. */
export const ERASED_KEPT_DAYS = 400;

const AFTER = "nl:plan:closing:after";
const FINAL_AFTER = "nl:held:walk";
const PAGE = 200;

/**
 * The daily run: every store whose plan has ended, the longest ended first.
 *
 * Stops at `deadline`, and writes down the day the store it stopped at lost
 * its plan; the next run begins there, so a line longer than one run can
 * look at is still walked to its end, a part a day. A store is looked at
 * once in a run however many share the moment their plans ended.
 */
export async function closeEnded(deadline: number, now = Date.now(), hands: Hands = HANDS, funding?: HeldFunding): Promise<Closing[]> {
  if (!isRedisConfigured()) return [];
  const finals: Closing[] = [];
  const seen = new Set<string>();
  const incomplete = async () => { await recordHeldMonth(now, false); return finals; };
  const visit = async (ref: string, retry = false) => {
    if (seen.has(ref)) return;
    seen.add(ref);
    // Earlier versions indexed every held reason. Local pause/notice/member
    // progress must run before a daily platform-coverage claim is needed.
    const wasCoverageHeld = await heldStoreKnown(ref);
    let result: Closing, attempted = false;
    try {
      const mayObserve = wasCoverageHeld ? async () => {
        if (!retry) return false;
        attempted = await claimHeldRecheck(ref, now);
        return attempted;
      } : undefined;
      result = await closeOne(ref, now, hands, deadline, mayObserve);
    } catch (error) {
      console.error("seeing a closing store through failed", error);
      result = { key: ref, state: "held", note: "failed" };
    }
    const coverageHeld = result.state === "held" && result.coverage === "unknown";
    // A store not actually attempted keeps its older due score; otherwise the
    // ordinary final walk would reset every score and starve stores after50.
    if (!(wasCoverageHeld && coverageHeld && !attempted) && (wasCoverageHeld || coverageHeld)) await noteHeldClosing(ref, coverageHeld, now, funding);
    finals.push(result);
  };
  // Oldest due first; each processed entry moves to tomorrow. The atomic
  // daily claim precedes either provider read, including concurrent runs.
  for (const ref of await heldStoresDue(now)) {
    if (Date.now() > deadline) return incomplete();
    await visit(ref, true);
  }
  const [savedFinal, finalCount] = await redisPipeline([["GET", FINAL_AFTER], ["ZCARD", FINAL_INDEX]]);
  if (savedFinal !== null && (typeof savedFinal !== "string" || !/^(0|[1-9][0-9]*)$/.test(savedFinal) || !Number.isSafeInteger(Number(savedFinal)))) throw new Error("final closing cursor is unknown");
  let finalOffset = savedFinal === null ? 0 : Number(savedFinal);
  let finalWalkComplete = finalOffset === 0;
  for (;;) {
    const [finalRefs] = await redisPipeline([["ZRANGEBYSCORE", FINAL_INDEX, "-inf", "+inf", "LIMIT", finalOffset, PAGE]]);
    if (!Array.isArray(finalRefs) || finalRefs.length > PAGE || Array.from({ length: finalRefs.length }, (_, i) => !Object.hasOwn(finalRefs, i) || typeof finalRefs[i] !== "string").some(Boolean)) throw new Error("final closing page is unknown");
    for (let i = 0; i < finalRefs.length; i++) {
      if (Date.now() > deadline) {
        await redisPipeline([["SET", FINAL_AFTER, finalOffset + i, "EX", 30 * 86400]]);
        return incomplete();
      }
      await visit(finalRefs[i]);
    }
    finalOffset += finalRefs.length;
    if (finalRefs.length < PAGE) break;
    await redisPipeline([["SET", FINAL_AFTER, finalOffset, "EX", 30 * 86400]]);
  }
  await redisPipeline([["DEL", FINAL_AFTER]]);
  const [afterFinalCount] = await redisPipeline([["ZCARD", FINAL_INDEX]]);
  // Rank shifts caused by concurrent removals may skip a row until the next
  // cycle. Continue next time, but never certify that partial monthly count.
  finalWalkComplete &&= typeof finalCount === "number" && Number.isSafeInteger(finalCount) && finalCount >= 0 && afterFinalCount === finalCount;
  const [saved] = await redisPipeline([["GET", AFTER]]);
  let from: string = typeof saved === "string" && /^\d+$/.test(saved) ? saved : "0";
  const out = finals;
  for (;;) {
    // Read exactly (rule 24, as the final walk above): a page out of shape is unknown, never an empty one. Taken
    // for empty, the run ended as if every store whose plan ended had been looked at and let go of its place, so
    // those stores were neither held, told nor closed, and nothing failed for anyone to see.
    const flat = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", ENDED_INDEX, from, now, "WITHSCORES", "LIMIT", 0, PAGE]]), 1)?.[0]);
    if (!flat || flat.length % 2 !== 0 || flat.length > 2 * PAGE) throw new UnknownReplyError("a page of the stores whose plan ended");
    const rows: { key: string; score: string }[] = [];
    for (let i = 0; i + 1 < flat.length; i += 2) {
      // A score the shape test passes but no moment can be ("1e999", "1e20") is unknown too: taken as one,
      // the next page began at "Infinity", read empty and ended the walk as complete, skipping every store after it.
      if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?(e[+-]?[0-9]+)?$/i.test(flat[i + 1]) || !Number.isSafeInteger(Math.floor(Number(flat[i + 1])))) throw new UnknownReplyError("a page of the stores whose plan ended");
      rows.push({ key: flat[i], score: flat[i + 1] });
    }
    for (const row of rows) {
      if (seen.has(row.key)) continue;
      if (Date.now() > deadline) {
        await redisPipeline([["SET", AFTER, String(Math.floor(Number(row.score))), "EX", 30 * 24 * 60 * 60]]);
        return incomplete();
      }
      await visit(row.key);
    }
    if (rows.length < PAGE) break;
    // The next page begins at the last moment of this one, which the page
    // was read up to and through: whoever shares it has been looked at.
    const last = String(Math.floor(Number(rows[rows.length - 1].score)));
    from = last === from.replace("(", "") ? `(${last}` : last;
  }
  await redisPipeline([["DEL", AFTER]]);
  await recordHeldMonth(now, finalWalkComplete);
  return out;
}
