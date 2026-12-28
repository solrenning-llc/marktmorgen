/**
 * Moving from another platform: three imports, each a spreadsheet the
 * creator brings from Stan, Gumroad, Kajabi, Mailchimp or anywhere else.
 *
 *   contacts   addresses onto the store's email list — only people the
 *              creator confirms agreed to hear from them, and never anyone
 *              who unsubscribed here (lib/contacts.ts). Up to 50,000 rows.
 *   products   drafts in the store, each checked the way the product editor
 *              checks it, hidden until the creator publishes it. Up to 500.
 *   members    members of a membership elsewhere, each emailed their own link
 *              to keep it here, first charged on the day it would have
 *              renewed there (lib/move-members.ts). Nobody is given a
 *              membership: keeping it is a checkout. Up to 20,000 rows, and
 *              the emails count with the past buyers' in the same month.
 *   purchases  past buyers given what they bought before, with no payment
 *              and no receipt here, marked for what they are
 *              (lib/imported-purchases.ts). Up to 20,000 rows, and, only if
 *              the creator ticks it, one email to each buyer saying so — at
 *              most what reserveMoved allows a store in a calendar month, and
 *              within the company's daily cap (lib/mail.ts), since they go
 *              out from our sender to addresses only the creator vouches for.
 *
 * The browser reads the file (lib/csv.ts), the creator says which column is
 * which, and the rows come here in batches of up to BATCH_ROWS, each cell
 * capped. Nothing is trusted: every row is checked again here, when it is
 * applied. The work itself is done a chunk at a time — a few hundred rows,
 * or fifty products — so no request runs long: the studio's page advances it
 * while it is open (runImport, from app/api/store/import), and the job every
 * five minutes finishes whatever is left (app/api/cron/imports). Two never
 * run the same import at once: each takes the import's lock.
 *
 * Every row that is not brought in is written down with its row number, the
 * column and the reason, and the creator downloads that as a spreadsheet
 * (lib/csv.ts writes it, so nothing in it runs as a formula). A store runs
 * one import at a time.
 *
 *   nl:import:<id>              the import: its kind, store, state, counts
 *   nl:import:<id>:rows         the rows as they came, one batch per entry
 *   nl:import:<id>:seen         what was seen already -> the row it was on
 *   nl:import:<id>:errors       rows not brought in, for the report
 *   nl:import:<id>:mail         buyers still to be emailed (purchases only)
 *   nl:import:<id>:lock         whoever is working on it now
 *   nl:imports:busy:<sid>       the import a store is running, while it runs
 *   nl:imports:list:<sid>       the store's last imports, newest first
 *   nl:imports:active           imports with work left, for the job
 *
 * Everything but the list of a store's last imports is let go two weeks
 * after the import began.
 *
 * Moving from ClickFunnels (added 17 October 2026) is the same three imports
 * of contacts, products and past buyers, read the way ClickFunnels' exports
 * are written (lib/clickfunnels-csv.ts), with two differences: a contact
 * without recorded consent comes in as a contact the creator cannot email
 * rather than being left out, and an opt-out there is kept here. Before any
 * import, previewImport is its dry run: every row checked here the way the
 * import will check it, against the store as it is, and nothing written.
 */
import { DataRoomError } from "@/lib/store-data";
import { allowanceWindow, resetWords, windowId, windowKeySeconds } from "@/lib/allowance-window";
import { randomBytes } from "node:crypto";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { namesAddress } from "@/lib/address-match";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { windowCountBy } from "@/lib/window-count";
import { LockBusyError, releaseLock, takeLock } from "@/lib/redis-lock";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import {
  type DraftProduct,
  type Store,
  MAX_PRODUCTS,
  MAX_STORE_BYTES,
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  addDraftProducts,
  ensureListId,
  ensureStatsId,
  setPastBuyers,
  storeForId,
  storeRef,
} from "@/lib/store";
import { readAllListings, readListings, readTitles } from "@/lib/catalog";
import { priceInRange, rangeWords, readMoney } from "@/lib/money";
import { LINK_PROBLEMS, type LinkProblem, readLink } from "@/lib/product-link";
import { MAX_ABOUT_LENGTH, cleanAbout } from "@/lib/product-about";
import { writeStoreAbout } from "@/lib/product-about-live";
import { BATCH_BYTES, BATCH_ROWS } from "@/lib/import-batches";
import { ContactImportUnknownError, type ContactOutcome, type ImportedContact, MAX_CONTACT_NAME, importContactRows, leftListAmong, previewContactRows, readTags } from "@/lib/contacts";
import { moveStopLink, remindersStoppedAmong } from "@/lib/checkout-recovery";
import { csvLine, readConsent } from "@/lib/csv";
import { suppressedAmong, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { grantUnlessErased, importedFor, importedFrom, importedKey } from "@/lib/imported-purchases";
import { deliverableItems } from "@/lib/bundle-rules";
import { NIMBUS_FROM, isSenderConfigured, sendBatch } from "@/lib/email";
import { GIVE_BACK_FLOOR, GIVE_BACK_FLOOR_EXTRA_COMMANDS, giveBackToMonth, mailDay, monthlyAllowance, releaseDay, reserveDay, takeFromMonth, takeFromMonthExact } from "@/lib/mail";
import { IMPORT_MIN_ROWS_PER_UPLOAD, IMPORT_ROW_BYTES, importAllowanceFor, importRowsFor } from "@/lib/import-limits";
import { newCostCode } from "@/lib/plan-standing";
import { healthTags, moveTags, noteSent, pauseForSending, rampBack, rampRoom, startRamp } from "@/lib/mail-health";
import { stopTags } from "@/lib/mail-health-rules";
import { isPaidUp } from "@/lib/billing";
import { storeBase } from "@/lib/purchase-email";
import { movedPurchaseWords } from "@/lib/buyer-words/moved-purchases";
import { LANGUAGES, parseLanguage } from "@/lib/store-language";
import { canSell, canSellProduct } from "@/lib/store-checkout";
import { INVITE_OWN_READ_COMMANDS, inviteEmail, inviteMembers, keptAlready, moveFoot, movePostal, noteKept, dropReminder, dueReminders, remindLater, reminderEmail, readInvite } from "@/lib/move-members";
import { type DateOrder, MAX_AHEAD_DAYS, MAX_MOVED_MEMBERS, REMIND_DAYS_BEFORE, readRenewal } from "@/lib/move-rules";
import { type ContactConsent, consentFrom, readClickFunnelsStatus, readOrderStatus } from "@/lib/clickfunnels-csv";
import { emailDocument, emailParagraphs } from "@/lib/email-document";

export type ImportKind = "contacts" | "products" | "purchases" | "members";
/** Where the file came from: any platform's spreadsheet, or ClickFunnels' own exports (lib/clickfunnels-csv.ts). */
export type ImportSource = "csv" | "clickfunnels";

/** The most rows one import may bring, by kind. */
export const IMPORT_LIMITS: Record<ImportKind, number> = { contacts: 50_000, products: 500, purchases: 20_000, members: MAX_MOVED_MEMBERS };
/** Rows one upload request may carry, and the most it may weigh (lib/import-batches.ts, shared with the page). */
export { BATCH_BYTES, BATCH_ROWS };
/** Rows kept for the report of what was not brought in; the count goes on past it. */
export const MAX_REPORT_ROWS = 5_000;

/** The columns each kind's rows carry, after the row number. */
export const COLUMNS: Record<ImportKind, string[]> = {
  contacts: ["email", "name", "tags", "consent"],
  products: ["title", "price", "description", "type", "link"],
  purchases: ["email", "product", "status"],
  members: ["email", "product", "renews", "option"],
};

/** How long a cell may be as it arrives; one longer is kept to this plus one, to be refused. */
const CELL_CAPS: Record<ImportKind, number[]> = {
  contacts: [MAX_EMAIL_LENGTH, MAX_CONTACT_NAME, 400, 40],
  products: [MAX_TITLE_LENGTH, 30, MAX_ABOUT_LENGTH * 2, 20, 2_000],
  purchases: [MAX_EMAIL_LENGTH, 200, 60],
  members: [MAX_EMAIL_LENGTH, 200, 60, 120],
};

/** Rows applied in one step, by kind: small enough that a step is a few seconds at most. */
const CHUNK: Record<ImportKind, number> = { contacts: 1_000, products: 50, purchases: 250, members: 250 };
/** The same figures, for the cost line and the tests that hold a step's reads to them. */
export const IMPORT_STEP_ROWS: Readonly<Record<ImportKind, number>> = CHUNK;
/**
 * What a step done again reads of what it may have written on the try that failed (issue #3957), priced on every
 * step, since any step can be one: a purchases step one HGET for each row it saw before that answered "already"
 * (grantedByThisImport, at most a step's rows), a members step one HMGET of the invitations found already written
 * (lib/move-members.ts ownInvites). Each record read is one this import wrote for one row, at most
 * RETRY_OWN_ROW_BYTES (tests/import-mail-retry.test.ts measures both): a grant or an invitation alone, whatever else
 * a row of an import moves.
 */
export const RETRY_OWN_READ_COMMANDS = Math.max(CHUNK.purchases, INVITE_OWN_READ_COMMANDS);
export const RETRY_OWN_ROW_BYTES = 3_000;
export const RETRY_OWN_READ_BYTES = Math.max(CHUNK.purchases, CHUNK.members) * RETRY_OWN_ROW_BYTES;
/** Buyers emailed in one step. */
const MAIL_CHUNK = 100;
/**
 * The emails to buyers and members brought over, and what limits them. The
 * addresses are the creator's word alone, and the email goes out from our
 * sender, so a store cannot turn imports into a mailing list.
 *
 * Until 17 October 2026 every store had 20,000 of them in thirty days, on
 * top of its plan, which no plan's price covered ($18 a month at the most an
 * email costs, tests/plan-cost-registry.ts). Since then a plan with monthly
 * emails (Studio, Scale and their free trial) sends them out of those
 * (lib/mail.ts, takeFromMonth), and a plan without them (Store, and a store
 * with no plan) has IMPORT_ALLOWANCES.creator.movedEmails a calendar month.
 */
const movedKey = (sid: string, month: string) => `nl:imports:moved:${sid}:${month}`;
/** The store's window (lib/allowance-window.ts): its billing month when it pays, the calendar month otherwise; null when unknown. */
const utcMonth = (store: Store, now: number) => windowId(store, now);

/** Takes up to `n` for the store's emails to people brought over; answers how many it may send now. */
export async function reserveMoved(store: Store, n: number, now = Date.now()): Promise<number> {
  if (!Number.isSafeInteger(n) || n <= 0 || !store.sid) return 0;
  if (monthlyAllowance(store) > 0) return takeFromMonth(store, n);
  try {
    return await takeMovedCount(store, n, now);
  } catch (error) {
    if (error instanceof UnknownReplyError) return 0;
    throw error;
  }
}

/**
 * reserveMoved for a caller that refuses on an unknown answer (a members import's start): the same rules and the same
 * counter, but a count whose reply has another shape throws UnknownReplyError (CX-123 rule 24) instead of answering 0.
 * What that reply may have taken is not given back.
 */
async function holdMoved(store: Store, n: number, now = Date.now()): Promise<number> {
  if (!Number.isSafeInteger(n) || n <= 0 || !store.sid) return 0;
  if (monthlyAllowance(store) > 0) return takeFromMonthExact(store, n);
  return takeMovedCount(store, n, now);
}

/**
 * Store's own figure (IMPORT_ALLOWANCES.creator.movedEmails a month): takes up to `n`, all over it given back at once.
 * The replies are read exactly (CX-123 rule 24): the INCRBY a whole number (a give-back can take the count below zero),
 * then the EXPIRE NX's 0 or 1 (lib/window-count.ts; windowKeySeconds, so the key outlives its window, stretched or not); any other shape
 * throws UnknownReplyError. Before, the count was read with Number(),
 * which took a list or `true` for a small number.
 */
async function takeMovedCount(store: Store, n: number, now: number): Promise<number> {
  const cap = importAllowanceFor(store, now / 1000).movedEmails;
  if (cap <= 0 || !store.sid) return 0;
  const window = utcMonth(store, now);
  if (!window) return 0;
  const key = movedKey(store.sid, window);
  const replies = repliesFor(
    await redisPipeline([
      ...windowCountBy(key, windowKeySeconds(store, 32 * 86_400, now), n),
    ]),
    2,
  );
  // The INCRBY's count, then the EXPIRE's 0 or 1 (lib/window-count.ts): a key never left without its expiry.
  const total = replies?.[0];
  const counted = typeof total === "number" ? total : typeof total === "string" && /^(0|-?[1-9][0-9]{0,14})$/.test(total) ? Number(total) : NaN;
  if (!replies || (replies[1] !== 0 && replies[1] !== 1) || !Number.isSafeInteger(counted)) throw new UnknownReplyError("the emails to people brought over this month");
  const over = Math.min(n, Math.max(0, counted - cap));
  if (over > 0) await redisPipeline([["DECRBY", key, over]]);
  return n - over;
}

/** Gives back what reserveMoved took for emails that did not go, never below zero (lib/mail.ts, GIVE_BACK_FLOOR). */
export async function releaseMoved(store: Store, n: number, now = Date.now()): Promise<void> {
  if (!Number.isSafeInteger(n) || n <= 0 || !store.sid) return;
  if (monthlyAllowance(store) > 0) return giveBackToMonth(store, n);
  const window = utcMonth(store, now);
  if (window) await redisPipeline([["EVAL", GIVE_BACK_FLOOR, 1, movedKey(store.sid, window), n]]);
}

/**
 * Takes `n` rows from the store's calendar month of imported rows
 * (lib/import-limits.ts), as an upload arrives. All or nothing: a batch
 * that does not fit is refused whole, and nothing is taken for it.
 */
export async function takeImportRows(store: Store, n: number, now = Date.now(), bytes = 0): Promise<{ ok: true } | { ok: false; reason: "rows_month" | "unavailable"; limit: number }> {
  // The plan's own rows even while its costs are paused: no import starts
  // then (app/api/store/import), so these are the rows of an upload already
  // under way, which is queued rather than lost (232 [CA1] unit 4b2).
  const limit = importRowsFor(store, now / 1000);
  if (!Number.isSafeInteger(n) || n <= 0) return { ok: true };
  // A small upload still costs a request: each counts at least this many
  // rows; and a heavy one what it keeps until it is applied, a row for every
  // IMPORT_ROW_BYTES (lib/import-limits.ts).
  n = Math.max(n, IMPORT_MIN_ROWS_PER_UPLOAD, Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes / IMPORT_ROW_BYTES) : 0);
  const window = utcMonth(store, now);
  if (!store.sid || !isRedisConfigured() || !window) return { ok: false, reason: "unavailable", limit };
  const key = `nl:imports:rows:${store.sid}:${window}`;
  try {
    // Read exactly (CX-123 rule 24), as takeMovedCount reads the same pair: the INCRBY a whole number, the EXPIRE's
    // 0 or 1 (main's windowCountBy). Any other shape (true, a list, a fraction) is not a count and takes nothing; what
    // an INCRBY may have added stays counted (more, never less). Kept as long as the window (windowKeySeconds, #4561).
    const replies = repliesFor(await redisPipeline(windowCountBy(key, windowKeySeconds(store, 32 * 86_400, now), n)), 2);
    const total = replies?.[0];
    const counted = typeof total === "number" ? total : typeof total === "string" && /^(0|-?[1-9][0-9]{0,14})$/.test(total) ? Number(total) : NaN;
    if (!replies || (replies[1] !== 0 && replies[1] !== 1) || !Number.isSafeInteger(counted)) return { ok: false, reason: "unavailable", limit };
    if (counted <= limit) return { ok: true };
    await redisPipeline([["DECRBY", key, n]]);
    return { ok: false, reason: "rows_month", limit };
  } catch {
    return { ok: false, reason: "unavailable", limit };
  }
}
const KEEP_SECONDS = 14 * 86_400;
/** How long an import's records are kept, as the store is told (lib/person-data.ts): read by tests/import-mail-putback-retention.test.ts. */
export const IMPORT_KEEP_SECONDS = KEEP_SECONDS;
/** The five-minute job's interval (vercel.json, /api/cron/imports). */
const IMPORT_PASS_SECONDS = 5 * 60;
/**
 * The five-minute job's passes over an import paused by its plan (newCostCode in runImport) until its keeping runs
 * out, the one that ends it included (Codex L on #3980). Priced in tests/plan-cost-registry.ts (imports).
 */
export const PAUSED_IMPORT_PASSES = Math.floor(KEEP_SECONDS / IMPORT_PASS_SECONDS) + 1;
/**
 * The most of those passes a billing month (31 days) can hold: one import holds the store's one slot at a time, and a
 * new one starts only on a plan running, so paused passes in a month never pass the job's passes in it.
 */
export const PAUSED_IMPORT_PASSES_MONTH = (31 * 86_400) / IMPORT_PASS_SECONDS;
/**
 * How often the five-minute job works on a paused import: every two hours, which keeps a refunded Store year under its
 * ceiling (tests/plan-margin.test.ts). In between, a pass only reads its record and goes on (PAUSED_IMPORT_SKIP_COMMANDS);
 * the creator's own step still runs at once once the plan runs again.
 */
export const PAUSED_IMPORT_CHECK_SECONDS = 2 * 60 * 60;
/** The passes that work on a paused import, the first and the one that ends it included, and the most a billing month holds. */
export const PAUSED_IMPORT_CHECKS = Math.floor(KEEP_SECONDS / PAUSED_IMPORT_CHECK_SECONDS) + 2;
export const PAUSED_IMPORT_CHECKS_MONTH = (31 * 86_400) / PAUSED_IMPORT_CHECK_SECONDS + 1;
/**
 * The commands of a pass that works on one at the most: the job's list and record read, then runImport's lock, record,
 * store, write and key renewals (12, measured in tests/import-paused.test.ts), and the one that ends it (14).
 */
export const PAUSED_IMPORT_PASS_COMMANDS = 14;
/** The bytes such a pass moves at the most: the store's record at its ceiling, and the import's own (3 × 4 KB). */
export const PAUSED_IMPORT_PASS_BYTES = MAX_STORE_BYTES + 3 * 4_096;
/** A pass that only reads the paused import's record and goes on: the job's list and the record (measured there too). */
export const PAUSED_IMPORT_SKIP_COMMANDS = 2;
export const PAUSED_IMPORT_SKIP_BYTES = 2 * 4_096;
/**
 * How long the rows themselves are kept while they wait to be brought in
 * (since 18 October 2026): what they weigh is counted in the database's
 * figure for that long (tests/store-data-registry.ts). An import still not
 * done by then stops, and says to start it again.
 */
export const RAW_DAYS = 3;
/** An upload that stops before its last batch is given up after this long. */
const RECEIVING_MS = 2 * 60 * 60 * 1000;
/**
 * A members upload that holds the month's emails (ImportJob.held) takes no more rows, and is not finished, from this
 * long after it started: ten minutes before the five-minute job can give it up and give its hold back (advanceImports,
 * past RECEIVING_MS), longer than a request runs (app/api/store/import/route.ts, maxDuration 60). So a batch or a
 * finish read before then is written before the upload can be given up, and what it held is never sent after it was
 * given back.
 */
const HELD_UPLOAD_CLOSES_MS = RECEIVING_MS - 10 * 60 * 1000;
/**
 * What a write of an import only over the one it was read as (JOB_WRITE_IF) costs beside the plain SET it replaces:
 * the EVAL and the GET it compares with, which Upstash bills one by one beside the writes. The writes it carries (an
 * upload's RPUSH and EXPIRE of its batch, the finish's SADD to the active set) are the same commands, billed the same,
 * as when they were sent beside it (focal review on #3384, L-B): only the round trip is saved.
 */
export const JOB_WRITE_IF_EXTRA_COMMANDS = 2;
/** The tries an end of an import makes when another writer changed it meanwhile, with a read between them (cancelJob). */
const END_TRIES = 2;
/**
 * The most an end of an import (cancelJob) costs beside the plain SET and DECRBY it used to send: each try's write
 * only over the one read (JOB_WRITE_IF), a read between tries, and the give-back never below zero (lib/mail.ts,
 * GIVE_BACK_FLOOR).
 */
export const IMPORT_END_EXTRA_COMMANDS = END_TRIES * (1 + JOB_WRITE_IF_EXTRA_COMMANDS) - 1 + (END_TRIES - 1) + GIVE_BACK_FLOOR_EXTRA_COMMANDS;
/**
 * The most each email to somebody brought over costs in commands beside what it did before: the store's deleted people
 * read (one HMGET a portion, at most one an email: deletedAmong, lib/suppression.ts suppressedAmong; review of #3476,
 * cost MEDIUM 1), the creator's list's rows read (one HMGET a portion, at most one an email: leftListAmong), and for a
 * member's email or reminder the stop mark read (one EXISTS: remindersStoppedAmong) and its stop link, one a store and
 * address, written with its erasure notes once the day and the month have room for the email (three, then the link
 * written only while its note is still there and the address was not deleted: the EVAL, its HEXISTS, its ZSCORE and
 * its SET, #5010 row 103; lib/checkout-recovery.ts
 * moveStopLink, lib/erasure-index.ts noteForErasure). Held, command by command, on a member's email and reminder in
 * tests/import-moved-email-commands.test.ts.
 */
export const MOVED_EMAIL_EXTRA_COMMANDS = 1 + 1 + 1 + 3 + 4;
/**
 * A member's reminder held because the creator's postal address is missing (review of #3476, Claude 7's cost MEDIUM 1)
 * is tried again once a day (MOVE_HELD_RETRY_MS), not every hour, and only while the renewal date is still more than a
 * day away. It first comes due REMIND_DAYS_BEFORE days before that date, so it is held at most MOVE_HELD_PASSES times.
 * A held pass reads nothing beside its share of the line's lease (one ZRANGEBYSCORE and one ZADD at most, when it is
 * the only one due: dueReminders), the store (two GETs: storeForId), its invitation (one HGET: readInvite) and its
 * put-back or its drop (one ZADD or one ZREM): MOVE_HELD_PASS_COMMANDS. Priced on every moved email in
 * tests/plan-cost-registry.ts (MOVED_EMAIL_COMMANDS_PRICED) and held in tests/import-moved-held-passes.test.ts.
 */
export const MOVE_HELD_RETRY_MS = 86_400_000;
export const MOVE_HELD_PASSES = REMIND_DAYS_BEFORE;
export const MOVE_HELD_PASS_COMMANDS = 2 + 2 + 1 + 1;
/**
 * What an upload holding the month's emails costs the five-minute job until it is given up (priced per start in
 * tests/plan-cost-registry.ts): its SADD to the active set when it starts, one GET each pass while it receives
 * (every five minutes for RECEIVING_MS, and one more), and the give-up at its ceiling of commands (the lock, the
 * read, the save, the store's read, the give-back and the slot), with what its end costs beside them
 * (IMPORT_END_EXTRA_COMMANDS).
 */
export const HELD_UPLOAD_SWEEP_COMMANDS = 1 + (Math.ceil(RECEIVING_MS / (5 * 60_000)) + 1) + 16 + IMPORT_END_EXTRA_COMMANDS;
const LOCK_SECONDS = 70;
/** Imports a store's history keeps: the newest, most first (the MCP tool get_imports reads them all, lib/api-read-rules.ts importsWork). */
export const IMPORTS_LIST_SIZE = 10;
const LIST_SIZE = IMPORTS_LIST_SIZE;

export const IMPORT_ID_PATTERN = /^[0-9a-f]{24}$/;

export type ImportState = "receiving" | "queued" | "running" | "mailing" | "done" | "canceled" | "failed";

export type ImportJob = {
  id: string;
  kind: ImportKind;
  /** The store's own id. */
  sid: string;
  /** Who started it. */
  by: string;
  /** When it began, in milliseconds. */
  at: number;
  state: ImportState;
  /** The file's name, for the list of imports. */
  file: string;
  /** Rows the browser said it would send. */
  expected: number;
  /** Rows received. */
  total: number;
  /** Rows looked at. */
  done: number;
  /** Where the next step starts: which batch, and which row in it. */
  cursor: { batch: number; row: number };
  counts: {
    /** Brought in: added to the list, made as a draft, given to a buyer. */
    added: number;
    /** Already there: on the list as agreeing, or already given that product. */
    already: number;
    /** Left out on purpose: no consent, unsubscribed, a repeated row. */
    skipped: number;
    /** Could not be brought in: see the report. */
    errors: number;
    /** Buyers emailed, and emails the sender refused. */
    mailed: number;
    unmailed: number;
    /** Contacts: brought in as contacts who may not be emailed. Absent on imports made before it existed. */
    contacts?: number;
    /** Contacts: could be emailed until now, and left where the file came from, so no longer here. */
    stopped?: number;
    /**
     * Contacts: rows a failed step may have written as added (ContactImportUnknownError), never counted as added.
     * Only the ramp reads it, so their next emails still go out in portions. An upper bound: a step tried more than
     * once may count the same rows again, which only makes the portions start sooner.
     */
    maybeAdded?: number;
  };
  options: {
    /** Contacts: the creator confirmed these people agreed to hear from them. */
    agreed: boolean;
    /** Contacts: the file has a column saying, row by row, whether each did. */
    consentColumn: boolean;
    /** Contacts: labels given to everyone this file brings. */
    tags: string[];
    /** Purchases: one email to each buyer given something. Members: always, their link. */
    email: boolean;
    /**
     * Members: how the file writes a date that is all numbers, as the creator
     * chose it from a list for the whole file; "" when they did not need to.
     */
    dateOrder?: DateOrder | "";
    /** Where the file came from; absent on imports made before ClickFunnels files were read. */
    source?: ImportSource;
    /**
     * Purchases: whether the file has a status column (StartInput.statusColumn), written by every start since the
     * option exists; absent on an import started before it, read as it was then (an empty status as paid).
     */
    statusColumn?: boolean;
  };
  finishedAt: number;
  /**
   * While its plan pauses its work (newCostCode), when the five-minute job next works on it: every two hours, not every
   * pass (PAUSED_IMPORT_CHECK_SECONDS), so a store nobody pays costs one such pass in 24, not each (Codex L on #3980).
   */
  pausedUntil?: number;
  /**
   * Members: the emails to people brought over still held for this import, taken for the whole file when it started
   * (startImport), with the window and the counter they came from (the plan's monthly emails, or Store's own figure).
   * Sent from as the members are emailed; what is left is given back when the import ends, only to that same window
   * and counter. Absent on imports started before it existed, which take from the month as they send.
   */
  held?: { n: number; window: string; monthly: boolean };
  /**
   * Why a failed import stopped, in words that name no row (failImport): kept on the job as well as in the report, so
   * the report can still say it once its rows are deleted at their deadline (reportCsv). Absent before 22/11/2026.
   */
  reason?: string;
  /** Stopped before its last row (stopShort): it still emails the people it brought in, and then ends as failed. */
  short?: boolean;
};

const jobKey = (id: string) => `nl:import:${id}`;
const rowsKey = (id: string) => `nl:import:${id}:rows`;
const seenKey = (id: string) => `nl:import:${id}:seen`;
const errorsKey = (id: string) => `nl:import:${id}:errors`;
const mailKey = (id: string) => `nl:import:${id}:mail`;
const lockKey = (id: string) => `nl:import:${id}:lock`;
const busyKey = (sid: string) => `nl:imports:busy:${sid}`;
const listKey = (sid: string) => `nl:imports:list:${sid}`;
const ACTIVE_KEY = "nl:imports:active";

type Command = (string | number)[];

function parseJob(raw: unknown): ImportJob | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as ImportJob;
    return value && typeof value.id === "string" && IMPORT_ID_PATTERN.test(value.id) ? value : null;
  } catch {
    return null;
  }
}

/**
 * One import, or null when there is none. The GET in its exact shape (sweep A3, CX-123 rule 24): only an answer of
 * nothing is "no such import"; any other shape throws UnknownReplyError, never read as gone, so the five-minute job
 * keeps the import on its list and tries again (advanceImports).
 */
export async function readJob(id: string): Promise<ImportJob | null> {
  return (await readStored(id))?.job ?? null;
}

/** readJob, with the text the import was stored as, for a write only over that one (writeJobIf). */
async function readStored(id: string): Promise<{ job: ImportJob; raw: string } | null> {
  if (!IMPORT_ID_PATTERN.test(id) || !isRedisConfigured()) return null;
  const replies = repliesFor(await redisPipeline([["GET", jobKey(id)]]), 1);
  const raw = replies?.[0];
  if (!replies || (raw !== null && typeof raw !== "string")) throw new UnknownReplyError("an import");
  if (raw === null) return null;
  // The record GET nl:import:B answers is import B's only when it says so; a text that is not an import, or one naming
  // another import, is unknown, never read as B's nor as gone (Revisor 2 on #3686, rule 30).
  const job = parseJob(raw);
  if (!job || job.id !== id) throw new UnknownReplyError("an import");
  return { job, raw };
}

/** readStored for one import of this store, or null when it is not this store's. */
async function storedOf(store: Store, id: string): Promise<{ job: ImportJob; raw: string } | null> {
  const read = await readStored(id);
  return read && store.sid && read.job.sid === store.sid ? read : null;
}

/** One import of this store, or null when it is not this store's. */
export async function jobOf(store: Store, id: string): Promise<ImportJob | null> {
  const job = await readJob(id);
  return job && store.sid && job.sid === store.sid ? job : null;
}

function saveJob(job: ImportJob): Command {
  return ["SET", jobKey(job.id), JSON.stringify(job), "EX", KEEP_SECONDS];
}

/**
 * Writes an import only while it is still stored as the text it was read as (ARGV[1]), and with it what ARGV[4]
 * names, one step on the Redis side: "rows", an upload's batch (ARGV[5]) onto its rows (KEYS[2]) for ARGV[6] seconds;
 * "active", the import's id (ARGV[5]) onto the active set (KEYS[2]), so a queued import is on it, and one not written
 * is not (focal review on #3384, L-B); "", nothing more. That write goes before the import's: a script stopped by an
 * error keeps what it wrote before it, so one refused by its key (a wrong type) leaves the import as it was read.
 */
const JOB_WRITE_IF = `-- marktmorgen:import-job-write-if:v2
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
if ARGV[4] == 'rows' then
  redis.call('RPUSH', KEYS[2], ARGV[5])
  redis.call('EXPIRE', KEYS[2], ARGV[6])
elseif ARGV[4] == 'active' then
  redis.call('SADD', KEYS[2], ARGV[5])
end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1`;

/**
 * Writes `job` only over the import as it was read (`raw`), with an upload's batch (`with.rows`) or, for a finish that
 * queues it, its place on the active set (`with.active`), in the same step (second review on #3384, HIGH; L-B):
 * the writers that do not take the import's lock (a batch, the finish, a new start giving up an old upload) never
 * write back an import another writer has since canceled or given up, so what it held is never held again after it
 * was given back. True when written; false when the import changed since, and nothing was written; any other reply
 * throws UnknownReplyError (CX-123 rule 24), and the caller gives nothing back on it.
 */
async function writeJobIf(raw: string, job: ImportJob, extra?: { rows: string[][] } | { active: true }): Promise<boolean> {
  const text = JSON.stringify(job);
  const command: Command = !extra
    ? ["EVAL", JOB_WRITE_IF, 1, jobKey(job.id), raw, text, KEEP_SECONDS, ""]
    : "rows" in extra
      ? ["EVAL", JOB_WRITE_IF, 2, jobKey(job.id), rowsKey(job.id), raw, text, KEEP_SECONDS, "rows", JSON.stringify(extra.rows), RAW_DAYS * 86_400]
      : ["EVAL", JOB_WRITE_IF, 2, jobKey(job.id), ACTIVE_KEY, raw, text, KEEP_SECONDS, "active", job.id];
  const reply = repliesFor(await redisPipeline([command]), 1)?.[0];
  if (reply === 1) return true;
  if (reply === 0) return false;
  throw new UnknownReplyError("an import written only over the one it was read as");
}

/**
 * The store's last imports, newest first, and the one running now if any. Every read in its exact shape (sweep A3,
 * CX-123 rule 30): an unknown list, or an import on it answering in an unknown shape, throws UnknownReplyError rather
 * than tell the creator there is no import (none running, "None yet"); only an import whose GET answered nothing is
 * left out. A kept text that is not an import, and a list entry that is not an import id, are unknown as well.
 */
export async function storeImports(store: Store): Promise<ImportJob[]> {
  // The studio's list never shorter on an unreadable entry: unknown (rule 30); another store's import is not listed.
  const read = await readStoreImports(store);
  if (read.unreadable) throw new UnknownReplyError("one of the store's imports");
  return read.jobs;
}

/**
 * storeImports with what it leaves out counted (Codex U on #4321): `listed` is how many entries the store's list
 * held, `unreadable` how many of them were kept but could not be read as one of its imports (an id of another shape,
 * a record parseJob refuses, one naming another import, or one whose store is not said), `foreign` how many name
 * another store. A missing record (its GET answered nothing) is gone, not unreadable.
 */
async function readStoreImports(store: Store): Promise<{ jobs: ImportJob[]; listed: number; unreadable: number; foreign: number }> {
  if (!store.sid || !isRedisConfigured()) return { jobs: [], listed: 0, unreadable: 0, foreign: 0 };
  const ids = stringList(repliesFor(await redisPipeline([["LRANGE", listKey(store.sid), 0, LIST_SIZE - 1]]), 1)?.[0]);
  if (ids === null) throw new UnknownReplyError("the store's imports");
  // An entry of the list that is not an import id is unreadable (Revisor 2 on #3686, rule 30).
  const list = ids.filter((id) => IMPORT_ID_PATTERN.test(id));
  let unreadable = ids.length - list.length;
  let foreign = 0;
  if (!list.length) return { jobs: [], listed: ids.length, unreadable, foreign };
  const raws = repliesFor(await redisPipeline(list.map((id) => ["GET", jobKey(id)])), list.length);
  if (!raws || raws.some((raw) => raw !== null && typeof raw !== "string")) throw new UnknownReplyError("one of the store's imports");
  const jobs: ImportJob[] = [];
  raws.forEach((raw, i) => {
    // Only a GET that answered nothing is left out as gone.
    if (raw === null) return;
    const job = parseJob(raw);
    // A kept text that does not read as an import, one naming another import (Codex V on #3661), or one whose store is
    // missing, null, empty or not text (Claude 4 cloud A on #3686) is unreadable: it says nothing of whose it is.
    if (job === null || job.id !== list[i] || typeof (job as { sid?: unknown }).sid !== "string" || !job.sid) {
      unreadable += 1;
      return;
    }
    // Another store's, by its own word: not this store's import.
    if (job.sid !== store.sid) {
      foreign += 1;
      return;
    }
    jobs.push(job);
  });
  return { jobs, listed: ids.length, unreadable, foreign };
}

/**
 * The store's imports for the MCP tool get_imports (631 [AA1] (a)), read only
 * on Redis's exact answers (Codex A3 and G2 on #1933): one list from LRANGE,
 * every entry an import's id before anything is read, then a text or nil for
 * each GET, each text an import. A record gone (nil) has expired and is left
 * out; one that names another store is never shown. Anything else (an answer
 * not in its shape, an entry that is not an id, a kept record that is not an
 * import, an import whose store is missing, empty or not text) is `unknown`,
 * never an empty or shorter history; so is a record that names another import
 * than the id it was read under. `bytes` is what it read, to settle what
 * it was paid for at.
 */
export async function storeImportsRead(store: Store): Promise<{ jobs: ImportJob[]; ids: number; bytes: number } | "unknown"> {
  if (!store.sid || !isRedisConfigured()) return "unknown";
  // One command, one answer: a reply with more or fewer is not Redis's, so it is unknown (Codex A3 on #1933).
  const ids = stringList(repliesFor(await redisPipeline([["LRANGE", listKey(store.sid), 0, LIST_SIZE - 1]]), 1)?.[0]);
  // Every entry an import's id before anything is read: one that is not is unknown, never left out of the history (Codex G2, #1933).
  if (ids === null || ids.length > LIST_SIZE || !ids.every((id) => IMPORT_ID_PATTERN.test(id))) return "unknown";
  let bytes = ids.reduce((n, id) => n + Buffer.byteLength(id, "utf8"), 0);
  if (!ids.length) return { jobs: [], ids: 0, bytes };
  const raws = repliesFor(await redisPipeline(ids.map((id) => ["GET", jobKey(id)])), ids.length);
  if (!raws || raws.some((raw) => raw !== null && typeof raw !== "string")) return "unknown";
  const jobs: ImportJob[] = [];
  for (const [i, raw] of raws.entries()) {
    if (raw === null) continue;
    bytes += Buffer.byteLength(raw as string, "utf8");
    // A record kept that is not an import at all is unknown, never left out of the history (Codex A3 on #1933).
    const job = parseJob(raw);
    if (!job) return "unknown";
    // The record GET nl:import:A answers is import A's only when it says so: one naming another import is unknown,
    // never shown as A's (Codex V on #3661).
    if (job.id !== ids[i]) return "unknown";
    // Another store's only when it names one: an import whose store is missing, null, empty or not text says nothing of
    // whose it is, so it is unknown, never left out as another store's (Codex G on #1933).
    const sid: unknown = (job as { sid?: unknown }).sid;
    if (typeof sid !== "string" || !sid) return "unknown";
    if (sid === store.sid) jobs.push(job);
  }
  return { jobs, ids: ids.length, bytes };
}

export type StartProblem = "busy" | "too_many" | "consent" | "email" | "list" | "store" | "unavailable" | "stripe" | "stopped" | "address";

/** What an import is started with, as the studio sends it. */
export type StartInput = {
  expected: number;
  file: string;
  agreed?: boolean;
  consentColumn?: boolean;
  tags?: string[];
  email?: boolean;
  stopped?: boolean;
  dateOrder?: string;
  source?: ImportSource;
  /**
   * Purchases: whether the file has a status column the creator matched. With one, an empty status is not known and
   * gives nothing (lib/clickfunnels-csv.ts readOrderStatus); only a file with none is read as all paid. Taken as
   * having one unless the page says it has none.
   */
  statusColumn?: boolean;
};

/**
 * Why an import of this kind cannot start on this store as it stands, or
 * null when it can. The same checks for the dry run as for the import, so a
 * dry run never says yes to what the import would refuse; changes nothing.
 */
export function startProblem(store: Store, kind: ImportKind, input: StartInput): { reason: StartProblem; limit?: number } | null {
  if (!isRedisConfigured()) return { reason: "unavailable" };
  if (!store.sid) return { reason: "store" };
  const expected = Math.floor(Number(input.expected));
  if (!Number.isFinite(expected) || expected < 1 || expected > IMPORT_LIMITS[kind]) return { reason: "too_many", limit: IMPORT_LIMITS[kind] };
  // Contacts come in as people the creator may email only when the creator
  // says, in so many words, that these people agreed to hear from them. A
  // per-row consent column narrows that; it never replaces it. A ClickFunnels
  // file without that word brings everyone in as a contact who may not be
  // emailed, so it needs no confirmation to start.
  if (kind === "contacts" && input.agreed !== true && input.source !== "clickfunnels") return { reason: "consent" };
  if (kind === "products" && store.catalog.items.length >= MAX_PRODUCTS) return { reason: "too_many", limit: MAX_PRODUCTS };
  // The one email to past buyers is sent from the store's name by our sender:
  // only for a store in good standing, where email can go out at all.
  if (kind === "purchases" && input.email === true && (!isSenderConfigured() || !isPaidUp(store))) return { reason: "email" };
  // Members are always emailed their link, and keeping it is a checkout on
  // the creator's Stripe account: both have to be possible before anyone is invited.
  if (kind === "members" && (!isSenderConfigured() || !isPaidUp(store))) return { reason: "email" };
  if (kind === "members" && !canSell(store)) return { reason: "stripe" };
  // And only once the creator says they will stop the old renewals, so nobody pays twice.
  if (kind === "members" && input.stopped !== true) return { reason: "stopped" };
  // Each member's email carries the creator's postal address, as their other emails do (lib/move-members.ts).
  if (kind === "members" && !movePostal(store)) return { reason: "address" };
  return null;
}

/**
 * Begins an import: the browser has read the file and says how many rows it
 * will send. A store runs one import at a time, so a second waits for the
 * first to finish or be cancelled.
 */
export async function startImport(
  store: Store,
  by: string,
  kind: ImportKind,
  input: StartInput,
): Promise<{ ok: true; job: ImportJob } | { ok: false; reason: StartProblem | "emails_month"; limit?: number; opens?: string }> {
  const problem = startProblem(store, kind, input);
  if (problem) return { ok: false, ...problem };
  const expected = Math.floor(Number(input.expected));
  const ref = storeRef(store);
  if (kind === "contacts" && !store.listId && !(await ensureListId(ref))?.listId) return { ok: false, reason: "list" };
  if ((kind === "purchases" || kind === "products" || kind === "members") && !store.statsId) await ensureStatsId(ref);
  const id = randomBytes(12).toString("hex");
  // The slot's SET NX in its exact shape (sweep A3, CX-123 rule 24): "OK" is claimed, nothing is held by another;
  // any other answer throws, so an unknown one never starts a second import of the store.
  const claim = repliesFor(await redisPipeline([["SET", busyKey(store.sid), id, "NX", "EX", KEEP_SECONDS]]), 1);
  const claimed = claim?.[0];
  if (!claim || (claimed !== "OK" && claimed !== null)) throw new UnknownReplyError("the store's import slot");
  if (claimed === null) {
    // A slot held by an import that has since finished, or was given up, is freed.
    const held = repliesFor(await redisPipeline([["GET", busyKey(store.sid)]]), 1);
    const holder = held?.[0];
    if (!held || (holder !== null && typeof holder !== "string")) throw new UnknownReplyError("the import holding the store's slot");
    const other = typeof holder === "string" ? await readStored(holder) : null;
    if (other && !finished(other.job.state) && !(other.job.state === "receiving" && Date.now() - other.job.at > RECEIVING_MS)) {
      return { ok: false, reason: "busy" };
    }
    // Given up only over the upload as it was read here: when the five-minute job gave it up first, this finds it
    // ended and gives nothing back a second time (cancelJob); one still changing keeps the store busy.
    if (other && other.job.state === "receiving" && !finished((await cancelJob(other.job, other.raw, true)).state)) return { ok: false, reason: "busy" };
    // Freed only while it is still that holder's, in one step on the Redis side, and then claimed with NX again: of
    // two starts that both read the same finished holder, one claims the slot and the other is told the store is
    // busy (independent review on #2881, L2). Before, each took it with a plain SET and both ran.
    if (typeof holder === "string") await freeSlotOf(store.sid, holder);
    const again = repliesFor(await redisPipeline([["SET", busyKey(store.sid), id, "NX", "EX", KEEP_SECONDS]]), 1);
    const reclaimed = again?.[0];
    if (!again || (reclaimed !== "OK" && reclaimed !== null)) throw new UnknownReplyError("the store's import slot");
    if (reclaimed === null) return { ok: false, reason: "busy" };
  }
  // Every member is emailed their own link, and the creator stops the old renewals on that word: the emails for the
  // whole file are taken now, from the same counter and by the same rules as each send (reserveMoved), so nothing
  // else can use them first (audit R46; review on #3384). A file with more members than can be emailed now does not
  // start: what was taken is given back, the slot let go, and nothing is invited. A count that cannot be read throws
  // (CX-123 rule 24), the slot let go, and nothing starts.
  let held: ImportJob["held"];
  if (kind === "members") {
    try {
      let current = store;
      if (monthlyAllowance(store) > 0 && !store.listId) {
        const listed = await ensureListId(ref);
        if (!listed?.listId) {
          await freeSlotOf(store.sid, id);
          return { ok: false, reason: "list" };
        }
        current = listed;
      }
      const taken = await holdMoved(current, expected);
      if (taken < expected) {
        await releaseMoved(current, taken);
        await freeSlotOf(store.sid, id);
        return { ok: false, reason: "emails_month", limit: taken, opens: resetWords(current) };
      }
      held = { n: taken, window: windowId(current) ?? "", monthly: monthlyAllowance(current) > 0 };
    } catch (error) {
      await freeSlotOf(store.sid, id);
      throw error;
    }
  }
  const job: ImportJob = {
    id,
    kind,
    sid: store.sid,
    by,
    at: Date.now(),
    state: "receiving",
    file: String(input.file ?? "").replace(/[\r\n]/g, " ").slice(0, 120),
    expected,
    total: 0,
    done: 0,
    cursor: { batch: 0, row: 0 },
    counts: { added: 0, already: 0, skipped: 0, errors: 0, mailed: 0, unmailed: 0, contacts: 0, stopped: 0 },
    options: {
      agreed: kind === "contacts" && input.agreed === true,
      consentColumn: kind === "contacts" && input.consentColumn === true,
      tags: kind === "contacts" ? readTags(input.tags ?? []) : [],
      email: (kind === "purchases" && input.email === true) || kind === "members",
      dateOrder: kind === "members" && (input.dateOrder === "mdy" || input.dateOrder === "dmy") ? input.dateOrder : "",
      source: input.source === "clickfunnels" && kind !== "members" ? "clickfunnels" : "csv",
      ...(kind === "purchases" ? { statusColumn: input.statusColumn !== false } : {}),
    },
    finishedAt: 0,
    ...(held ? { held } : {}),
  };
  // An upload that holds the month's emails is on the active set from the start, so the five-minute job gives it up,
  // and gives back what it held, if it is never finished nor canceled (review on #3384).
  await redisPipeline([
    saveJob(job),
    ["LPUSH", listKey(store.sid), id],
    ["LTRIM", listKey(store.sid), 0, LIST_SIZE - 1],
    ...(held ? [["SADD", ACTIVE_KEY, id]] : []),
  ]);
  return { ok: true, job };
}

function finished(state: ImportState): boolean {
  return state === "done" || state === "canceled" || state === "failed";
}

/** Rows as they arrive: arrays of strings, the row number first, each cell capped. */
export function readBatch(kind: ImportKind, raw: unknown): string[][] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > BATCH_ROWS) return null;
  const caps = CELL_CAPS[kind];
  const out: string[][] = [];
  for (const entry of raw) {
    // A page loaded before a kind gained a column sends one cell fewer: the missing ones read as empty.
    if (!Array.isArray(entry) || entry.length < 2 || entry.length > caps.length + 1) return null;
    // The page sends String(line); Number() would also read true, "1e1", "0x10", " 3" or [5] as one (input fuzz, Claude 7).
    const first: unknown = entry[0];
    const line = typeof first === "number" ? first : typeof first === "string" && /^[1-9][0-9]{0,7}$/.test(first) ? Number(first) : NaN;
    if (!Number.isInteger(line) || line < 1 || line > 10_000_000) return null;
    const cells: string[] = [String(line)];
    for (let i = 0; i < caps.length; i += 1) {
      const cell = entry[i + 1];
      if (cell !== null && typeof cell !== "string") return null;
      // One past the cap is kept, so a cell that was too long is said to be.
      cells.push(typeof cell === "string" ? cell.slice(0, caps[i] + 1) : "");
    }
    out.push(cells);
  }
  return out;
}

export type RowsProblem = "unknown" | "state" | "too_many";

/** Adds one batch of rows to an import that is still receiving them. */
export async function addRows(store: Store, id: string, rows: string[][]): Promise<{ ok: true; job: ImportJob } | { ok: false; reason: RowsProblem }> {
  const read = await storedOf(store, id);
  if (!read) return { ok: false, reason: "unknown" };
  const { job, raw } = read;
  if (job.state !== "receiving" || closedUpload(job)) return { ok: false, reason: "state" };
  if (job.total + rows.length > Math.min(job.expected, IMPORT_LIMITS[job.kind])) return { ok: false, reason: "too_many" };
  job.total += rows.length;
  // The batch and the count only over the import as it was read: one canceled or given up since stays so, with no
  // rows kept for it.
  if (!(await writeJobIf(raw, job, { rows }))) return { ok: false, reason: "state" };
  return { ok: true, job };
}

/** Every row is here: the import is queued, for the page and the job to work through. */
export async function finishUpload(store: Store, id: string): Promise<{ ok: true; job: ImportJob } | { ok: false; reason: RowsProblem }> {
  const read = await storedOf(store, id);
  if (!read) return { ok: false, reason: "unknown" };
  const { job, raw } = read;
  if (job.state !== "receiving" || closedUpload(job)) return { ok: false, reason: "state" };
  job.state = job.total > 0 ? "queued" : "done";
  if (job.state === "done") job.finishedAt = Date.now();
  const back = job.state === "done" ? heldLeft(job) : undefined;
  // Only over the import as it was read: one canceled or given up since is never queued again with what it held.
  // A queued one goes on the active set in the same step, so the five-minute job always finds it (L-B). What an empty
  // one held is given back once that write is confirmed.
  if (!(await writeJobIf(raw, job, job.state === "queued" ? { active: true } : undefined))) return { ok: false, reason: "state" };
  if (job.state === "done") {
    await giveBackHeld(job.sid, back, store);
    await releaseBusy(job);
  }
  // Past buyers are looked for on the list of purchases from now on.
  if (job.kind === "purchases" && job.state === "queued" && !store.pastBuyers) await setPastBuyers(storeRef(store));
  return { ok: true, job };
}

/**
 * Ends an import as canceled, written only over the import as it was read (`raw`, writeJobIf), and gives back what
 * it held once that write is confirmed. Of two that end the same import (a cancel, the five-minute job giving up an
 * upload, a new start giving up an old one), one writes it and gives back, and the other finds it ended and gives
 * nothing back (second review on #3384, HIGH). Read again and tried once more when another writer changed it meanwhile
 * (a batch arriving); answers the import as it then stands, not ended when it was still changing. A give-up of an old
 * upload (`onlyReceiving`: a new start, which does not hold the import's lock, or the five-minute job) ends it only
 * while it is still receiving: one finished and queued meanwhile is the creator's, and is left alone with what it
 * holds (focal review on #3384, L-A). The creator's cancel, under the lock, ends it in any state not finished.
 */
async function cancelJob(job: ImportJob, raw: string, onlyReceiving = false): Promise<ImportJob> {
  for (let tries = 1; ; tries += 1) {
    if (finished(job.state) || (onlyReceiving && job.state !== "receiving")) return job;
    const ended: ImportJob = { ...job, state: "canceled", finishedAt: Date.now() };
    const back = heldLeft(ended);
    if (await writeJobIf(raw, ended)) {
      await redisPipeline([["SREM", ACTIVE_KEY, job.id], ["DEL", rowsKey(job.id), seenKey(job.id), mailKey(job.id)]]);
      await giveBackHeld(ended.sid, back);
      await releaseBusy(ended);
      return ended;
    }
    if (tries >= END_TRIES) return job;
    const fresh = await readStored(job.id);
    if (!fresh) return job;
    ({ job, raw } = fresh);
  }
}

/** A members upload holding the month's emails, too near the time it can be given up to take rows or be finished. */
function closedUpload(job: ImportJob): boolean {
  return job.held !== undefined && Date.now() - job.at > HELD_UPLOAD_CLOSES_MS;
}

/**
 * Saves an ended import (its SET first in `commands`) and only then gives back what it held (heldLeft), once that
 * save is confirmed in its exact shape (CX-123 rule 24): any other reply throws UnknownReplyError and nothing is
 * given back, since the job may still hold it; it stays counted, the conservative side. For the ends runImport makes
 * under the import's lock: the writers without it change only an upload, and only over the one read (writeJobIf).
 */
async function saveThenGiveBack(commands: Command[], sid: string, back: ImportJob["held"], store?: Store | null): Promise<void> {
  const replies = await redisPipeline(commands);
  if (!back) return;
  const exact = repliesFor(replies, commands.length);
  if (!exact || exact[0] !== "OK") throw new UnknownReplyError("an import saved without the emails it held");
  await giveBackHeld(sid, back, store);
}

/**
 * What a members import still holds of the month's emails (ImportJob.held), taken off the job as it ends: the caller
 * saves the job without it first, then gives it back (giveBackHeld), so a step tried again never gives it twice.
 */
function heldLeft(job: ImportJob): ImportJob["held"] {
  const held = job.held;
  if (!held || !Number.isSafeInteger(held.n) || held.n <= 0) return undefined;
  job.held = { ...held, n: 0 };
  return held;
}

/**
 * Gives back what an ended import held and did not send, only to the window and the counter it was taken from: once
 * the store's window or plan has changed, it stays counted where it was taken, never given to another month.
 */
async function giveBackHeld(sid: string, held: ImportJob["held"], store?: Store | null): Promise<void> {
  if (!held) return;
  const current = store ?? (await storeForId(sid));
  if (!current || windowId(current) !== held.window || monthlyAllowance(current) > 0 !== held.monthly) return;
  await releaseMoved(current, held.n);
}

/** Lets go of the store's slot, when it is this import's: a newer import's hold is kept. */
async function releaseBusy(job: ImportJob): Promise<void> {
  await freeSlotOf(job.sid, job.id);
}

/**
 * Deletes the store's slot only while `holder` still holds it, read and deleted in one step on the Redis side
 * (lib/redis-lock.ts, rule 30 on #2881 L2): never a GET then a DEL, between which another import can take it. When
 * the step cannot run, the slot is kept, so a start that wanted it is told the store is busy.
 */
async function freeSlotOf(sid: string, holder: string): Promise<void> {
  await releaseLock({ key: busyKey(sid), token: holder, ttlSeconds: KEEP_SECONDS });
}

/**
 * Stops an import. What was brought in already stays: contacts on the list,
 * drafts in the store, buyers given their products. Nothing more is done.
 */
export async function cancelImport(store: Store, id: string): Promise<ImportJob | null> {
  const job = await jobOf(store, id);
  if (!job) return null;
  let held;
  try {
    held = await takeLock(lockKey(id), LOCK_SECONDS, 10_000);
  } catch (error) {
    if (error instanceof LockBusyError) return job;
    throw error;
  }
  try {
    const fresh = await readStored(id);
    return fresh ? await cancelJob(fresh.job, fresh.raw) : job;
  } finally {
    await releaseLock(held);
  }
}

// ---- Doing the work --------------------------------------------------------

type Problem = { line: number; column: string; problem: string; value: string };

/** The report holds source values: its deadline follows the import's start, never the last pass. */
function reportEndsAt(job: ImportJob): number {
  return Math.floor(job.at / 1000) + KEEP_SECONDS;
}

/** Why a paused import stopped once its keeping ran out (runImport). */
export const PAUSED_STOP_WORDS = `This import waited ${KEEP_SECONDS / 86_400} days while the store's plan was not running, so it stopped. What was already brought in stays. Start the import again once the plan is running.`;
/** What the report says once its rows are deleted (lib/person-data.ts: kept 14 days after the import began). */
export const REPORT_GONE_WORDS = `The rows of this report were deleted ${KEEP_SECONDS / 86_400} days after the import began, as the privacy policy says.`;

/** A failure's reason, which names no row: on the job (`reason`, read by reportCsv) and as a line of the report. */
async function failWith(job: ImportJob, words: string): Promise<void> {
  job.reason = words;
  await note(job, [{ line: 0, column: "", problem: words, value: "" }], "errors");
}

/**
 * Stops an import before its last row, saying why. True when people it already brought in still wait for their email:
 * their access was given and the creator asked for them to be told, so it goes on to its emails and ends as failed
 * after them; its rows are let go now. False when nobody waits: the caller ends it. The line is counted first, exactly,
 * so a count that does not read throws with nothing said yet, and the step is tried again.
 */
async function stopShort(job: ImportJob, words: string): Promise<boolean> {
  let waiting: number | null = 0;
  if (job.options.email && job.kind !== "contacts") waiting = countOf(repliesFor(await redisPipeline([["SCARD", mailKey(job.id)]]), 1)?.[0]);
  if (waiting === null) throw new UnknownReplyError("the addresses an import is to email");
  await failWith(job, words);
  if (waiting === 0) return false;
  job.state = "mailing";
  job.short = true;
  await startRamp(job.sid, waiting);
  await redisPipeline([saveJob(job), ["DEL", rowsKey(job.id)]]);
  return true;
}

async function note(job: ImportJob, problems: Problem[], kind: "errors" | "skipped"): Promise<void> {
  if (!problems.length) return;
  job.counts[kind] += problems.length;
  // LLEN in its exact shape (CX-123 rule 24): an unknown length is not an empty report. Thrown, the step is left
  // as it was and starts again from the last saved place (runImport).
  const length = countOf(repliesFor(await redisPipeline([["LLEN", errorsKey(job.id)]]), 1)?.[0]);
  if (length === null) throw new UnknownReplyError("the length of an import's report");
  const room = Math.max(0, MAX_REPORT_ROWS - length);
  const kept = problems.slice(0, room).map((p) => JSON.stringify([p.line, p.column, `${kind === "skipped" ? "Left out: " : ""}${p.problem}`, p.value.slice(0, 300)]));
  if (kept.length) await redisPipeline([["RPUSH", errorsKey(job.id), ...kept], ["EXPIREAT", errorsKey(job.id), reportEndsAt(job)]]);
}

/**
 * Notes each key as seen on its row; answers, for each, the earlier row it
 * was seen on, or null when this is the first. Seeing the same row again
 * (a step repeated after a failure) is not a repeat: its index is put in
 * `tried`, when given, for a step that must tell its own earlier writes.
 */
async function firstSeen(job: ImportJob, keys: { key: string; line: number }[], tried?: Set<number>): Promise<(number | null)[]> {
  if (!keys.length) return [];
  const answers = repliesFor(await redisPipeline([
    ...keys.map(({ key, line }) => ["HSETNX", seenKey(job.id), key, String(line)]),
    ["EXPIRE", seenKey(job.id), KEEP_SECONDS],
  ]), keys.length + 1);
  const marks = answers?.slice(0, keys.length);
  if (!marks || answers?.[keys.length] !== 1 || marks.some((mark) => mark !== 0 && mark !== 1)) {
    throw new UnknownReplyError("which import rows were already seen");
  }
  if (!marks.includes(0)) return keys.map(() => null);

  const read = repliesFor(await redisPipeline([["HMGET", seenKey(job.id), ...keys.map(({ key }) => key)]]), 1);
  const lines = repliesFor(read?.[0], keys.length);
  if (!lines || !lines.every((row) => typeof row === "string" && /^[1-9]\d*$/.test(row) && Number.isSafeInteger(Number(row)))) {
    throw new UnknownReplyError("where the import rows were first seen");
  }
  return keys.map(({ line }, i) => {
    if (marks[i] === 1) return null;
    const earlier = Number(lines[i]);
    if (earlier !== line) return earlier;
    tried?.add(i);
    return null;
  });
}

/**
 * Which of these addresses were deleted from the store (lib/suppression.ts), read whole (CX-123 rule 24): a reply in
 * any other shape throws UnknownReplyError, so nobody is ever taken as not deleted. A store without a list has
 * deleted nobody: a deletion gives it one.
 */
async function deletedAmong(listId: string | null | undefined, emails: string[]): Promise<Set<string>> {
  try {
    return await suppressedAmong(listId, emails);
  } catch {
    throw new UnknownReplyError("who was deleted from the store");
  }
}

/** Why a deleted address is left out. Said by its row only: the address is not written back next to it. */
const DELETED = "Deleted from your store before, so left alone";

/**
 * The store's list, given one when it has none yet (as a deletion gives one), so that who was deleted can be checked
 * where the rows are written: a store made before every store had a list is checked the same way.
 */
export async function listFor(store: Store): Promise<string> {
  // Read by the account when this copy has none: only this very store's counts, never one made since at the address.
  const own = store.listId ? store : await ensureListId(storeRef(store));
  if (!own?.listId || own.statsId !== store.statsId) throw new Error("the store's list could not be read");
  return own.listId;
}

/** How the rows' writes check the store's deleted people in the same step (lib/imported-purchases.ts, lib/move-members.ts). */
const erasedCheck = (listId: string) => ({ key: suppressedKey(listId), print: (email: string) => suppressionPrint(listId, email) });

/** That step's answer could not be read whole: the step starts again from the last saved place, a full room said as full. */
const writeUnknown = (error: unknown): never => {
  throw error instanceof DataRoomError ? error : new UnknownReplyError("the rows checked where they are written");
};

const isEmail = (email: string) => email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email);

/** What a row of contacts holds once it is read, and what it says about consent. */
type ContactRow = { line: number; email: string; name: string; tags: string[]; consent: ContactConsent; note: string };

/**
 * Reads a chunk of contacts the way the import and its dry run both read it:
 * which rows are addresses that can come in, with what they say about
 * consent, which are left out on purpose, and which cannot be read.
 */
function classifyContacts(options: ImportJob["options"], rows: string[][]): { valid: ContactRow[]; problems: Problem[]; skipped: Problem[] } {
  const problems: Problem[] = [];
  const skipped: Problem[] = [];
  const valid: ContactRow[] = [];
  const fromClickFunnels = options.source === "clickfunnels";
  for (const [lineText, rawEmail, name, tags, consent] of rows) {
    const line = Number(lineText);
    const email = normaliseEmail(rawEmail);
    if (!email) {
      problems.push({ line, column: "email", problem: "No email address", value: "" });
      continue;
    }
    if (!isEmail(email)) {
      problems.push({ line, column: "email", problem: "Not an email address", value: rawEmail });
      continue;
    }
    let said: ContactConsent = "agreed";
    let note = "";
    if (fromClickFunnels) {
      // Every row comes in; what the status says decides only whether it may be emailed.
      const status = options.consentColumn ? readClickFunnelsStatus(consent) : "none";
      said = consentFrom(status, options.agreed);
      note =
        status === "unknown"
          ? "The status is not Subscribed, Unsubscribed or Undeliverable, so this contact cannot be emailed"
          : status === "subscribed" && !options.agreed
            ? "Subscribed there, but you did not confirm these people agreed, so this contact cannot be emailed"
            : "";
    } else if (options.consentColumn) {
      const answer = readConsent(consent);
      if (answer === "no") {
        skipped.push({ line, column: "consent", problem: "The consent column does not say they agreed", value: consent });
        continue;
      }
      if (answer === "unknown") {
        problems.push({ line, column: "consent", problem: "Not a yes or a no, so they were not added", value: consent });
        continue;
      }
    }
    valid.push({ line, email, name: name.trim().slice(0, MAX_CONTACT_NAME), tags: readTags([...readTags(tags), ...options.tags]), consent: said, note });
  }
  return { valid, problems, skipped };
}

const asImported = (row: ContactRow): ImportedContact => ({ email: row.email, name: row.name, tags: row.tags, consent: row.consent });

async function contactsStep(job: ImportJob, store: Store, rows: string[][]): Promise<void> {
  const listId = store.listId;
  if (!listId) throw new Error("the store has no list");
  const { valid, problems, skipped } = classifyContacts(job.options, rows);
  const seen = await firstSeen(job, valid.map((v) => ({ key: `e:${v.email}`, line: v.line })));
  const fresh = valid.filter((v, i) => {
    if (seen[i] === null) return true;
    skipped.push({ line: v.line, column: "email", problem: `The same address as row ${seen[i]}`, value: v.email });
    return false;
  });
  let outcomes: ContactOutcome[];
  try {
    outcomes = await importContactRows(listId, fresh.map(asImported), store);
  } catch (error) {
    // Rows that may have been written while the step failed: kept apart from the added count (never claimed as
    // added) and saved before the step is tried again, so the ramp still covers them (Claude 1 review 6800603295).
    if (error instanceof ContactImportUnknownError && error.possiblyAdded > 0) {
      job.counts.maybeAdded = (job.counts.maybeAdded ?? 0) + error.possiblyAdded;
      await redisPipeline([saveJob(job)]).catch(() => null);
    }
    throw error;
  }
  outcomes.forEach((outcome, i) => {
    const row = fresh[i];
    if (outcome === "added") job.counts.added += 1;
    else if (outcome === "already") job.counts.already += 1;
    else if (outcome === "contact") job.counts.contacts = (job.counts.contacts ?? 0) + 1;
    else if (outcome === "stopped") job.counts.stopped = (job.counts.stopped ?? 0) + 1;
    else if (outcome === "left") skipped.push({ line: row.line, column: "email", problem: "Unsubscribed from your list before, so left alone", value: row.email });
    else problems.push({ line: row.line, column: "email", problem: "Your list is full", value: row.email });
  });
  await note(job, skipped, "skipped");
  await note(job, problems, "errors");
}

/** A price as another platform may write it: its currency's sign or code in front is dropped. */
function priceText(raw: string): string {
  return raw.trim().replace(/^(?:[A-Za-z]{1,3}\s?)?[$€£¥₹]?\s*/, "").replace(/\s*(?:[A-Za-z]{3})$/, "");
}

/** A description as another platform may export it, HTML and all, as plain text. */
function plainText(raw: string): string {
  const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'", apos: "'", nbsp: " " };
  return raw
    .replace(/<\s*br\s*\/?>/gi, "\n")
    .replace(/<\s*\/\s*(p|div|li|h[1-6])\s*>/gi, "\n\n")
    .replace(/<\s*li[^>]*>/gi, "- ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_, name: string) => entities[name] ?? "");
}

/** The first sentences of a long description that fit the card, cut at a word. */
function summaryOf(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  if (flat.length <= MAX_SUMMARY_LENGTH) return flat;
  const cut = flat.slice(0, MAX_SUMMARY_LENGTH - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > MAX_SUMMARY_LENGTH / 2 ? cut.slice(0, space) : cut).replace(/[\s,;:.-]+$/, "")}…`;
}

type ProductRow = { line: number; draft: DraftProduct; about: string };

/** Reads a chunk of products the way the import and its dry run both read it, each checked as the product editor checks it. */
function classifyProducts(store: Store, rows: string[][]): { valid: ProductRow[]; problems: Problem[] } {
  const problems: Problem[] = [];
  const valid: ProductRow[] = [];
  for (const [lineText, rawTitle, rawPrice, rawDescription, rawType, rawLink] of rows) {
    const line = Number(lineText);
    const title = rawTitle.replace(/\s+/g, " ").trim();
    if (!title) {
      problems.push({ line, column: "title", problem: "No title", value: "" });
      continue;
    }
    if (title.length > MAX_TITLE_LENGTH) {
      problems.push({ line, column: "title", problem: `Longer than ${MAX_TITLE_LENGTH} characters`, value: title });
      continue;
    }
    const type = rawType.trim().toLowerCase();
    if (type && type !== "free" && type !== "paid") {
      problems.push({ line, column: "type", problem: "Type must be free or paid", value: rawType });
      continue;
    }
    const price = priceText(rawPrice);
    let priceCents = 0;
    if (type === "free" || (!type && (price === "" || /^0+([.,]0+)?$/.test(price)))) {
      if (price !== "" && !/^0+([.,]0+)?$/.test(price)) {
        problems.push({ line, column: "price", problem: "Marked free, but it has a price", value: rawPrice });
        continue;
      }
    } else {
      const amount = readMoney(price, store.currency);
      if (amount === null || amount === 0 || !priceInRange(amount, store.currency)) {
        problems.push({
          line,
          column: "price",
          problem: `A price is a plain amount ${rangeWords(store.currency)}, like 19 or 19.50`,
          value: rawPrice,
        });
        continue;
      }
      priceCents = amount;
    }
    // readBatch keeps a description to its cap plus one: one longer than the cap arrived cut, often inside a tag,
    // and is refused as it is, never brought in short (docs/cross-product-handoff.md).
    if (rawDescription.length > MAX_ABOUT_LENGTH * 2) {
      problems.push({ line, column: "description", problem: `Longer than ${(MAX_ABOUT_LENGTH * 2).toLocaleString("en-US")} characters with its formatting, so it cannot be brought in whole. Shorten it, or remove its formatting`, value: rawDescription.slice(0, 80) });
      continue;
    }
    const description = cleanAbout(plainText(rawDescription).slice(0, MAX_ABOUT_LENGTH * 2));
    if (plainText(rawDescription).trim().length > MAX_ABOUT_LENGTH) {
      problems.push({ line, column: "description", problem: `Longer than ${MAX_ABOUT_LENGTH.toLocaleString("en-US")} characters`, value: rawDescription.slice(0, 80) });
      continue;
    }
    let link: string | null = null;
    if (rawLink.trim()) {
      const read = readLink(rawLink);
      if (!read.ok) {
        problems.push({ line, column: "link", problem: LINK_PROBLEMS[read.reason as LinkProblem], value: rawLink });
        continue;
      }
      link = read.url;
    }
    const summary = summaryOf(description);
    // The whole description goes on the product's own page when the card cannot hold it.
    const about = description.length > MAX_SUMMARY_LENGTH || description.includes("\n") ? description : "";
    valid.push({ line, draft: { title, summary, priceCents, link }, about });
  }
  return { valid, problems };
}

/** How a product's title is compared with the store's: case, and runs of space, do not count. */
const titleKey = (title: string) => title.replace(/\s+/g, " ").trim().toLowerCase();

/** The titles of every product the store has now, drafts included: one read of the store's product names. */
async function storeTitles(store: Store): Promise<Set<string>> {
  return new Set([...(await readTitles(store)).values()].map(titleKey));
}

/**
 * The listings a chunk of past buyers names, by id or by title, and what the
 * bundles among them hold: one read of the names, then only those products,
 * rather than every product of the store for every chunk.
 */
async function listingsNamed(store: Store, rows: string[][]): Promise<Awaited<ReturnType<typeof readListings>>> {
  const asked = new Set(rows.map((row) => (row[2] ?? "").replace(/\s+/g, " ").trim()).filter(Boolean));
  const askedTitles = new Set([...asked].map(titleKey));
  const ids = new Set<string>();
  for (const [id, title] of await readTitles(store)) if (asked.has(id) || askedTitles.has(titleKey(title))) ids.add(id);
  if (!ids.size) return [];
  const first = await readListings(store, ids);
  const inside = [...new Set(first.flatMap((p) => p.bundle ?? []))].filter((id) => !ids.has(id));
  return inside.length ? [...first, ...(await readListings(store, inside))] : first;
}

async function productsStep(job: ImportJob, store: Store, rows: string[][]): Promise<void> {
  const { valid: drafts, problems } = classifyProducts(store, rows);
  const skipped: Problem[] = [];
  const seen = await firstSeen(job, drafts.map((d) => ({ key: `t:${titleKey(d.draft.title)}`, line: d.line })));
  const unseen = drafts.filter((d, i) => {
    if (seen[i] === null) return true;
    skipped.push({ line: d.line, column: "title", problem: `The same title as row ${seen[i]}`, value: d.draft.title });
    return false;
  });
  // Rows a run already made a product of, before it stopped short of saving
  // its place: made once, never twice.
  const madeBefore = unseen.length
    ? ((await redisPipeline([["HMGET", seenKey(job.id), ...unseen.map((d) => `m:${d.line}`)]]))[0] as unknown[])
    : [];
  const notMade = unseen.filter((_, i) => !(Array.isArray(madeBefore) && madeBefore[i]));
  // A product the store already has, by its title, is already there: importing
  // the same file again, or a second export of the same products, makes no copies.
  const titles = notMade.length ? await storeTitles(store) : new Set<string>();
  const fresh = notMade.filter((d) => {
    if (!titles.has(titleKey(d.draft.title))) return true;
    job.counts.already += 1;
    return false;
  });
  if (fresh.length) {
    let made = await addDraftProducts(storeRef(store), fresh.map((d) => ({ ...d.draft, about: d.about !== "" })));
    let taking = fresh;
    if (!made.ok && made.reason === "too_many") {
      // As many as there is room for, and the rest said plainly.
      taking = fresh.slice(0, made.room);
      for (const d of fresh.slice(made.room)) {
        problems.push({ line: d.line, column: "title", problem: `Your store is full (${MAX_PRODUCTS.toLocaleString("en-US")} products)`, value: d.draft.title });
      }
      made = taking.length ? await addDraftProducts(storeRef(store), taking.map((d) => ({ ...d.draft, about: d.about !== "" }))) : { ok: true, store, ids: [] };
    }
    if (!made.ok) throw new Error(`adding imported products failed: ${made.reason}`);
    if (made.ids.length) {
      await redisPipeline([
        ["HSET", seenKey(job.id), ...taking.slice(0, made.ids.length).flatMap((d) => [`m:${d.line}`, "1"])],
        ["EXPIRE", seenKey(job.id), KEEP_SECONDS],
      ]);
    }
    const statsId = made.store.statsId;
    for (let i = 0; i < made.ids.length; i += 1) {
      if (taking[i].about && statsId) await writeStoreAbout(made.store, made.ids[i], taking[i].about);
    }
    job.counts.added += made.ids.length;
  }
  await note(job, skipped, "skipped");
  await note(job, problems, "errors");
}

type PurchaseRow = { line: number; email: string; productId: string; bundle: string[] | null };

/** Reads a chunk of past buyers the way the import and its dry run both read it, against the store's products. */
function classifyPurchases(listings: Awaited<ReturnType<typeof readListings>>, rows: string[][], statusColumn: boolean): { valid: PurchaseRow[]; problems: Problem[]; skipped: Problem[] } {
  const problems: Problem[] = [];
  const skipped: Problem[] = [];
  const byId = new Map(listings.map((p) => [p.id, p]));
  const byTitle = new Map<string, typeof listings>();
  for (const p of listings) {
    const key = titleKey(p.title);
    byTitle.set(key, [...(byTitle.get(key) ?? []), p]);
  }
  const valid: PurchaseRow[] = [];
  for (const [lineText, rawEmail, rawProduct, rawStatus = ""] of rows) {
    const line = Number(lineText);
    const email = normaliseEmail(rawEmail);
    if (!isEmail(email)) {
      problems.push({ line, column: "email", problem: email ? "Not an email address" : "No email address", value: rawEmail });
      continue;
    }
    // Only a paid order gives anything: a refunded, failed or canceled one never does.
    // An empty status is not known in a file that has a status column, and is never read as paid there.
    const status = readOrderStatus(rawStatus, statusColumn);
    if (status === "unpaid") {
      skipped.push({ line, column: "status", problem: "Not a paid order, so nothing is given", value: rawStatus });
      continue;
    }
    if (status === "unknown") {
      problems.push({ line, column: "status", problem: rawStatus.trim() ? "Not a status that can be read: only paid orders are given" : "No status: only paid orders are given", value: rawStatus });
      continue;
    }
    const asked = rawProduct.replace(/\s+/g, " ").trim();
    const named = byId.get(asked) ? [byId.get(asked)!] : byTitle.get(asked.toLowerCase()) ?? [];
    if (named.length === 0) {
      problems.push({ line, column: "product", problem: "No product in your store has this name or id", value: rawProduct });
      continue;
    }
    if (named.length > 1) {
      problems.push({ line, column: "product", problem: `${named.length} products have this name: use the product's id instead`, value: rawProduct });
      continue;
    }
    const product = named[0];
    if (product.recurring) {
      problems.push({ line, column: "product", problem: "A membership runs on a subscription and cannot be given this way", value: rawProduct });
      continue;
    }
    if (product.call) {
      problems.push({ line, column: "product", problem: "A call is booked for a time and cannot be given this way", value: rawProduct });
      continue;
    }
    // A course or podcast at several prices still opens one thing: itself.
    if (product.options.length > 0 && !product.course && !product.podcast) {
      problems.push({ line, column: "product", problem: "It has several prices, so there is no one thing to give", value: rawProduct });
      continue;
    }
    // A bundle gives what it holds now, kept with the buyer as a checkout keeps it.
    const items = product.bundle ? deliverableItems(product, listings).map((p) => p.id) : null;
    if (!(product.course || product.file || product.link || (items && items.length > 0))) {
      problems.push({ line, column: "product", problem: "It has nothing to hand over yet: add its file, link or lessons, then import again", value: rawProduct });
      continue;
    }
    valid.push({ line, email, productId: product.id, bundle: items });
  }
  return { valid, problems, skipped };
}

/**
 * Of these rows, seen by an earlier try of this step, those the store already keeps: "own" when this import itself gave
 * it, its record naming this import's job (lib/imported-purchases.ts), "other" for any other record. One HGET a row, read exactly (CX-123 rule 24): any reply but text or nothing
 * throws, the step left as it was, never taken as somebody else's grant. Nothing is read when there are no rows.
 */
async function grantedByThisImport<T extends { email: string; productId: string }>(statsId: string, job: ImportJob, rows: T[]): Promise<Map<T, "own" | "other">> {
  if (!rows.length) return new Map();
  const replies = repliesFor(await redisPipeline(rows.map((v) => ["HGET", importedKey(statsId, v.email), v.productId])), rows.length);
  if (!replies || replies.some((raw) => raw !== null && typeof raw !== "string")) throw new UnknownReplyError("the purchases an import gave before");
  // Nothing there: the earlier try failed before the grant, so the row is asked for like any other.
  return new Map(rows.flatMap((v, i) => (replies[i] === null ? [] : [[v, importedFrom([v.productId, replies[i]])[0]?.job === job.id ? "own" : "other"] as const])));
}

async function purchasesStep(job: ImportJob, store: Store, rows: string[][]): Promise<void> {
  const statsId = store.statsId;
  if (!statsId) throw new Error("the store has no statsId");
  const listings = await listingsNamed(store, rows);
  // Only an import that said it has a status column reads an empty status as unknown: one saved before the option
  // existed, which never says, reads its rows as it did when it started (review of #3476, LOW 3).
  const { valid, problems, skipped } = classifyPurchases(listings, rows, job.options.statusColumn === true);
  // Nobody deleted from the store is given anything again or emailed ("no import puts them back"); unknown throws.
  // Read before the repeat check, so a deleted address on several rows is left out on each, never written into the
  // report or kept among the rows the import saw.
  const listId = await listFor(store);
  const deleted = await deletedAmong(listId, valid.map((v) => v.email));
  const kept = valid.filter((v) => {
    if (!deleted.has(v.email)) return true;
    skipped.push({ line: v.line, column: "email", problem: DELETED, value: "" });
    return false;
  });
  const tried = new Set<number>();
  const seen = await firstSeen(job, kept.map((v) => ({ key: `p:${v.email}|${v.productId}`, line: v.line })), tried);
  const retried = new Set(kept.filter((_, i) => tried.has(i)));
  const repeats: { v: (typeof kept)[number]; earlier: number }[] = [];
  const fresh = kept.filter((v, i) => {
    if (seen[i] === null) return true;
    repeats.push({ v, earlier: seen[i] });
    return false;
  });
  // Checked again where each is written, in the same step (GRANT_UNLESS_ERASED): somebody deleted since is left out
  // the same way, nothing written for them, and let go from the rows the import saw.
  // A row this step saw before, in an earlier try that failed after the grant (issue #3957): when its grant is this
  // import's own, it is still added and still emailed, never lost between the grant and the queue. It is told apart
  // first and not asked for again: asking takes its room in the store a second time before it answers "already", and
  // a store with no room left for that would end the import with these people never emailed. Nor is one another import
  // gave: it is "already", for the same reason with nothing asked for it.
  const before = await grantedByThisImport(statsId, job, fresh.filter((v) => retried.has(v)));
  const asked = fresh.filter((v) => !before.has(v));
  // No room for these: the step ends the import, but only once those given before are counted and in line for their
  // email, or a step with both would leave them never told.
  let full: DataRoomError | null = null;
  const answers = await grantUnlessErased(statsId, job.id, asked.map((v) => ({ email: v.email, productId: v.productId, items: v.bundle })), erasedCheck(listId), store).catch((error) => {
    if (!(error instanceof DataRoomError)) return writeUnknown(error);
    full = error;
    return asked.map(() => "full" as const);
  });
  const answered = new Map(asked.map((v, i) => [v, answers[i]]));
  const given = fresh.map((v) => answered.get(v) ?? (before.get(v) === "other" ? "already" : "new"));
  // A repeated row is said once that step has answered: of an address it found deleted, as deleted, by its row only.
  const goneNow = new Set(fresh.filter((_, i) => given[i] === "erased").map((v) => v.email));
  for (const { v, earlier } of repeats) {
    skipped.push(goneNow.has(v.email) ? { line: v.line, column: "email", problem: DELETED, value: "" } : { line: v.line, column: "email", problem: `The same buyer and product as row ${earlier}`, value: v.email });
  }
  const toMail: string[] = [];
  const unseen: string[] = [];
  given.forEach((answer, i) => {
    if (answer === "erased") {
      skipped.push({ line: fresh[i].line, column: "email", problem: DELETED, value: "" });
      unseen.push(`p:${fresh[i].email}|${fresh[i].productId}`);
    } else if (answer === "new") {
      job.counts.added += 1;
      toMail.push(fresh[i].email);
    } else if (answer !== "full") job.counts.already += 1;
  });
  if (unseen.length) await redisPipeline([["HDEL", seenKey(job.id), ...unseen]]);
  if (job.options.email && toMail.length) {
    await redisPipeline([["SADD", mailKey(job.id), ...new Set(toMail)], ["EXPIRE", mailKey(job.id), KEEP_SECONDS]]);
  }
  await note(job, skipped, "skipped");
  await note(job, problems, "errors");
  if (full) throw full;
}

// ---- The dry run -------------------------------------------------------------

/** What one row would become: the same words the import's counts use. */
export type PreviewOutcome = "added" | "contact" | "already" | "stopped" | "left" | "skipped" | "error";

/**
 * One row of a dry run: its row number, what it would become, the column and
 * the reason when there is one, the cell, the key that tells a repeated row
 * (the same address, title or buyer and product), and 1 when it would take
 * new room on the list or in the store.
 */
export type PreviewRow = [line: number, outcome: PreviewOutcome, column: string, note: string, value: string, key: string, fresh: 0 | 1];

export type PreviewResult =
  | { ok: true; rows: PreviewRow[]; room: number | null }
  | { ok: false; reason: StartProblem | "kind"; limit?: number };

/** Kinds a dry run is offered for: those a move from ClickFunnels brings. */
export const PREVIEW_KINDS: readonly ImportKind[] = ["contacts", "products", "purchases"];

/**
 * The dry run of one batch of an import: every row read and checked here
 * exactly as the import will, against the store as it stands, and nothing
 * written anywhere — no contact, no draft, no purchase, no email, and not the
 * import's own records. The page sends the file a batch at a time and adds
 * the answers up; a row repeated in another batch is told by its key.
 *
 * It refuses what the import would refuse to start (startProblem), so it
 * never says yes past a plan's limit, and the import checks every row again
 * when it runs: what changed in between is what the import goes by.
 */
export async function previewImport(store: Store, kind: ImportKind, input: StartInput, raw: string[][]): Promise<PreviewResult> {
  if (!PREVIEW_KINDS.includes(kind)) return { ok: false, reason: "kind" };
  const problem = startProblem(store, kind, input);
  if (problem) return { ok: false, ...problem };
  const options: ImportJob["options"] = {
    agreed: kind === "contacts" && input.agreed === true,
    consentColumn: kind === "contacts" && input.consentColumn === true,
    tags: kind === "contacts" ? readTags(input.tags ?? []) : [],
    email: kind === "purchases" && input.email === true,
    dateOrder: "",
    source: input.source === "clickfunnels" ? "clickfunnels" : "csv",
    ...(kind === "purchases" ? { statusColumn: input.statusColumn !== false } : {}),
  };
  const out: PreviewRow[] = [];
  const told = (list: Problem[], outcome: PreviewOutcome) => {
    for (const p of list) out.push([p.line, outcome, p.column, p.problem, p.value.slice(0, 300), "", 0]);
  };
  // Only the batch's own repeats are found here; the page finds those across batches by key.
  const repeated = <T extends { line: number }>(rows: T[], keyOf: (row: T) => string, column: string, valueOf: (row: T) => string, words: string): T[] => {
    const first = new Map<string, number>();
    return rows.filter((row) => {
      const key = keyOf(row);
      const earlier = first.get(key);
      if (earlier === undefined) {
        first.set(key, row.line);
        return true;
      }
      out.push([row.line, "skipped", column, `${words} ${earlier}`, valueOf(row), key, 0]);
      return false;
    });
  };

  if (kind === "contacts") {
    const { valid, problems, skipped } = classifyContacts(options, raw);
    told(problems, "error");
    told(skipped, "skipped");
    const fresh = repeated(valid, (v) => `e:${v.email}`, "email", (v) => v.email, "The same address as row");
    const { outcomes, room } = await previewContactRows(store.listId, fresh.map(asImported));
    fresh.forEach((row, i) => {
      const { outcome, fresh: isNew } = outcomes[i];
      const words: Record<Exclude<ContactOutcome, "full">, string> = {
        added: "Added as someone you may email",
        contact: row.consent === "unsubscribed"
          ? "Unsubscribed there: added as a contact you cannot email, kept as unsubscribed"
          : row.consent === "undeliverable"
            ? "Undeliverable there: added as a contact you cannot email"
            : row.note || "Added as a contact you cannot email: no recorded consent",
        already: row.consent === "unsubscribed" || row.consent === "undeliverable"
          ? "Already on your list, not emailed; now kept as unsubscribed"
          : "Already on your list: kept as it is, with this file's name and tags added",
        stopped: row.consent === "undeliverable"
          ? "On your list and emailed until now: undeliverable there, so no longer emailed"
          : "On your list and emailed until now: unsubscribed there, so no longer emailed",
        left: "Unsubscribed from your list here before, so left alone",
      };
      out.push([row.line, outcome === "left" ? "left" : outcome, "email", words[outcome], row.email, `e:${row.email}`, isNew ? 1 : 0]);
    });
    return { ok: true, rows: out.sort((a, b) => a[0] - b[0]), room };
  }

  if (kind === "products") {
    const { valid, problems } = classifyProducts(store, raw);
    told(problems, "error");
    const fresh = repeated(valid, (d) => `t:${titleKey(d.draft.title)}`, "title", (d) => d.draft.title, "The same title as row");
    const titles = fresh.length ? await storeTitles(store) : new Set<string>();
    for (const d of fresh) {
      const key = `t:${titleKey(d.draft.title)}`;
      if (titles.has(titleKey(d.draft.title))) out.push([d.line, "already", "title", "A product with this title is already in your store: no copy is made", d.draft.title, key, 0]);
      else out.push([d.line, "added", "title", d.draft.priceCents === 0 ? "Made as a free draft" : "Made as a paid draft", d.draft.title, key, 1]);
    }
    return { ok: true, rows: out.sort((a, b) => a[0] - b[0]), room: Math.max(0, MAX_PRODUCTS - store.catalog.items.length) };
  }

  const listings = await listingsNamed(store, raw);
  const { valid, problems, skipped } = classifyPurchases(listings, raw, options.statusColumn !== false);
  told(problems, "error");
  told(skipped, "skipped");
  // Read before the repeat check, as the import reads it.
  const deleted = await deletedAmong(store.listId, valid.map((v) => v.email));
  for (const v of valid) if (deleted.has(v.email)) out.push([v.line, "skipped", "email", DELETED, "", "", 0]);
  const fresh = repeated(valid.filter((v) => !deleted.has(v.email)), (v) => `p:${v.email}|${v.productId}`, "email", (v) => v.email, "The same buyer and product as row");
  const titles = new Map(listings.map((p) => [p.id, p.title]));
  for (const v of fresh) {
    out.push([v.line, "added", "product", `Given ${titles.get(v.productId) ?? "the product"}, unless they already have it`, v.email, `p:${v.email}|${v.productId}`, 0]);
  }
  return { ok: true, rows: out.sort((a, b) => a[0] - b[0]), room: null };
}

async function membersStep(job: ImportJob, store: Store, rows: string[][], now = Date.now()): Promise<void> {
  const problems: Problem[] = [];
  const skipped: Problem[] = [];
  const listings = await readAllListings(store);
  const byId = new Map(listings.map((p) => [p.id, p]));
  const byTitle = new Map<string, typeof listings>();
  for (const p of listings) {
    const key = p.title.replace(/\s+/g, " ").trim().toLowerCase();
    byTitle.set(key, [...(byTitle.get(key) ?? []), p]);
  }
  const today = Math.floor(now / 1000);
  const valid: { line: number; email: string; productId: string; option: string; renews: number }[] = [];
  for (const [lineText, rawEmail, rawProduct, rawRenews, rawOption] of rows) {
    const line = Number(lineText);
    const email = normaliseEmail(rawEmail);
    if (!isEmail(email)) {
      problems.push({ line, column: "email", problem: email ? "Not an email address" : "No email address", value: rawEmail });
      continue;
    }
    const asked = rawProduct.replace(/\s+/g, " ").trim();
    const named = byId.get(asked) ? [byId.get(asked)!] : byTitle.get(asked.toLowerCase()) ?? [];
    if (named.length === 0) {
      problems.push({ line, column: "product", problem: "No membership in your store has this name or id", value: rawProduct });
      continue;
    }
    if (named.length > 1) {
      problems.push({ line, column: "product", problem: `${named.length} products have this name: use the product's id instead`, value: rawProduct });
      continue;
    }
    const product = named[0];
    if (!product.recurring) {
      problems.push({ line, column: "product", problem: "Not a membership: past buyers of other products are brought over under Your past buyers", value: rawProduct });
      continue;
    }
    if (product.recurring.payments > 0) {
      problems.push({ line, column: "product", problem: "This membership ends after a set number of payments, and how many each member has left is not known, so it cannot be moved", value: rawProduct });
      continue;
    }
    if (!canSellProduct(store, product)) {
      problems.push({ line, column: "product", problem: "Not on sale in your store now: publish it first", value: rawProduct });
      continue;
    }
    let option = "";
    const askedOption = rawOption.replace(/\s+/g, " ").trim();
    if (product.options.length) {
      const found = product.options.find((o) => o.id === askedOption || o.label.replace(/\s+/g, " ").trim().toLowerCase() === askedOption.toLowerCase());
      if (!found) {
        problems.push({ line, column: "option", problem: askedOption ? "This membership has no price with this name" : "This membership has several prices: say which one in the price column", value: rawOption });
        continue;
      }
      option = found.id;
    } else if (askedOption && askedOption.toLowerCase() !== product.title.replace(/\s+/g, " ").trim().toLowerCase()) {
      problems.push({ line, column: "option", problem: "This membership has one price: leave the price column out, or empty", value: rawOption });
      continue;
    }
    const renews = readRenewal(rawRenews, job.options.dateOrder ?? "");
    if (!renews.ok) {
      problems.push({
        line,
        column: "renews",
        problem:
          renews.reason === "empty"
            ? "No renewal date: the day the membership would next renew is needed"
            : renews.reason === "ambiguous"
              ? "This date can be read two ways: choose how your file writes dates, or write the month in letters, like Nov 3, 2026"
              : renews.reason === "order"
                ? "This date does not fit how you said the file writes dates: write the month in letters, like Nov 3, 2026"
                : "Not a date that can be read: write the month in letters, like Nov 3, 2026",
        value: rawRenews,
      });
      continue;
    }
    if (renews.at > today + MAX_AHEAD_DAYS * 86_400) {
      problems.push({ line, column: "renews", problem: `More than ${MAX_AHEAD_DAYS} days away`, value: rawRenews });
      continue;
    }
    if (renews.at < today - 31 * 86_400) {
      problems.push({ line, column: "renews", problem: "Passed more than a month ago, so this membership has most likely ended", value: rawRenews });
      continue;
    }
    valid.push({ line, email, productId: product.id, option, renews: renews.at });
  }
  // Nobody deleted from the store is invited or emailed ("no import puts them back"); unknown throws. Read before
  // the repeat check, as for past buyers.
  const listId = await listFor(store);
  const deleted = await deletedAmong(listId, valid.map((v) => v.email));
  const kept = valid.filter((v) => {
    if (!deleted.has(v.email)) return true;
    skipped.push({ line: v.line, column: "email", problem: DELETED, value: "" });
    return false;
  });
  const tried = new Set<number>();
  const seen = await firstSeen(job, kept.map((v) => ({ key: `m:${v.email}|${v.productId}`, line: v.line })), tried);
  const repeats: { v: (typeof kept)[number]; earlier: number }[] = [];
  const fresh = kept.filter((v, i) => {
    if (seen[i] === null) return true;
    repeats.push({ v, earlier: seen[i] });
    return false;
  });
  // Checked again where each is written, in the same step (INVITE_UNLESS_ERASED), as for past buyers.
  // No room for the new ones: said once those invited before are counted and in line, as for past buyers.
  let full: DataRoomError | null = null;
  const noRoom = (error: DataRoomError) => void (full = error);
  const fields = await inviteMembers(store, job.id, fresh, now, erasedCheck(listId), new Set(kept.filter((_, i) => tried.has(i))), noRoom).catch(writeUnknown);
  // A repeated row is said once that step has answered, as for past buyers.
  const goneNow = new Set(fresh.filter((_, i) => fields[i] === false).map((v) => v.email));
  for (const { v, earlier } of repeats) {
    skipped.push(goneNow.has(v.email) ? { line: v.line, column: "email", problem: DELETED, value: "" } : { line: v.line, column: "email", problem: `The same member and membership as row ${earlier}`, value: v.email });
  }
  const toMail: string[] = [];
  const unseen: string[] = [];
  fields.forEach((field, i) => {
    if (field === false) {
      skipped.push({ line: fresh[i].line, column: "email", problem: DELETED, value: "" });
      unseen.push(`m:${fresh[i].email}|${fresh[i].productId}`);
    } else if (field === "gone") {
      // Its membership was removed from the store after this step read the catalog (Claude 7, MEDIUM on #3473): nothing was written.
      problems.push({ line: fresh[i].line, column: "product", problem: "This membership was removed from your store while the file was being brought in", value: fresh[i].productId });
      unseen.push(`m:${fresh[i].email}|${fresh[i].productId}`);
    } else if (field === "full") {
      return;
    } else if (field) {
      job.counts.added += 1;
      toMail.push(field);
    } else job.counts.already += 1;
  });
  if (unseen.length) await redisPipeline([["HDEL", seenKey(job.id), ...unseen]]);
  if (toMail.length) await redisPipeline([["SADD", mailKey(job.id), ...toMail], ["EXPIRE", mailKey(job.id), KEEP_SECONDS]]);
  await note(job, skipped, "skipped");
  await note(job, problems, "errors");
  if (full) throw full;
}


function displayName(name: string): string {
  return name.replace(/["\\<>\r\n]/g, "").trim().slice(0, 60) || "A store";
}

function senderAddress(): string {
  const match = NIMBUS_FROM.match(/<([^>]+)>/);
  return (match ? match[1] : NIMBUS_FROM).trim();
}

/** A plain letter's HTML, a paragraph for each blank line of its text, marked with the store's language (WCAG 3.1.1). */
/** The letter as a whole HTML document beside its text, in the store's language, its subject as the title (AX274 Part A, item 5). */
export function letterHtml(store: Pick<Store, "language">, subject: string, text: string): string {
  return emailDocument({ lang: LANGUAGES[parseLanguage(store.language)].locale, title: subject, body: emailParagraphs(text) });
}

/** The one email a past buyer gets, when the creator ticked it: what moved, and how to open it. */
export async function movedEmail(store: Store, job: ImportJob, email: string): Promise<{ subject: string; text: string } | null> {
  const given = (await importedFor(store, email)).filter((p) => p.job === job.id);
  if (!given.length) return null;
  const products = await readListings(store, given.map((p) => p.productId));
  if (!products.length) return null;
  const base = storeBase(store);
  // In the store's language, as the members' invitation is (lib/move-members.ts inviteEmail).
  const m = movedPurchaseWords(store.language);
  const one = products.length === 1;
  const lines = products.map((p) => (p.course ? m.courseLine(p.title, `${base}/course/${p.id}`) : `- ${p.title}`));
  const subject = one ? m.subjectOne(products[0].title, store.name) : m.subjectMany(store.name);
  const text = [
    m.moved(store.name),
    "",
    m.yours,
    ...lines,
    "",
    one ? m.openOne(`${base}/orders`, email) : m.openMany(`${base}/orders`, email),
    "",
    m.why(store.name),
    m.sentBy(store.name),
  ].join("\n");
  return { subject: subject.slice(0, 200), text };
}

async function mailStep(job: ImportJob, store: Store): Promise<"more" | "done" | "retry"> {
  // SCARD in its exact shape (CX-123 rule 24): an unknown count is not "nobody left to email". Thrown, the step is
  // left as it was (runImport).
  const waiting = countOf(repliesFor(await redisPipeline([["SCARD", mailKey(job.id)]]), 1)?.[0]);
  if (waiting === null) throw new UnknownReplyError("the addresses an import still has to email");
  if (waiting <= 0) return "done";
  // These addresses are the creator's word alone. Once too many of them have
  // bounced, or been answered with a spam report, the rest are not written
  // to (lib/mail-health.ts): they are counted as not emailed, and the report
  // says so.
  // Read exactly (CX-123 rule 24, Claude 6's MEDIUM on #2687): a pause read in an unknown shape is not "no pause";
  // the step is tried again later, and nobody is taken off the queue.
  const pause = await pauseForSending(job.sid);
  if (pause === undefined) return "retry";
  const paused = pause !== null;
  // And until then they go out in portions that double, a hundred buyers
  // first, so that a file of dead addresses is found while few have been
  // written to. A portion not yet open is waited for; nobody is dropped.
  const portion = paused ? MAIL_CHUNK : await rampRoom(job.sid, Math.min(MAIL_CHUNK, waiting));
  if (portion <= 0) return "retry";
  // The portion is read first and taken off by name after (independent review on #2881, L3): SPOP took addresses
  // on the server even when its reply came back unreadable, and nobody knew which, so they were neither emailed
  // nor counted. SRANDMEMBER changes nothing: an answer in any shape but a list of addresses gives the portion back
  // and throws, the addresses still queued. Only SCARD says the queue is empty: an empty read waits for the next
  // pass to count again.
  const read = repliesFor(await redisPipeline([["SRANDMEMBER", mailKey(job.id), portion]]), 1);
  const emails = read ? stringList(read[0]) : null;
  if (emails === null || emails.length === 0) {
    if (!paused) await rampBack(job.sid, portion);
    if (emails === null) throw new UnknownReplyError("the addresses an import took to email");
    return "retry";
  }
  // Every put-back below sends the queue's expiry with it: when the portion was the whole queue, the SREM emptied it
  // and Redis deleted the key, expiry and all, so a bare SADD would make a key holding those addresses for good
  // (tests/import-mail-putback-retention.test.ts).
  // Then SREM of exactly those, in its exact shape: all of them gone. Any other answer, or a reply lost on the way
  // back, puts the same addresses back (SADD of one still there changes nothing), gives the portion back and
  // throws, so the step is left as it was, still mailing (runImport), with every address queued.
  const taken = countOf(repliesFor(await redisPipeline([["SREM", mailKey(job.id), ...emails]]), 1)?.[0]);
  if (taken !== emails.length) {
    await redisPipeline([["SADD", mailKey(job.id), ...emails], ["EXPIRE", mailKey(job.id), KEEP_SECONDS]]);
    if (!paused) await rampBack(job.sid, portion);
    throw new UnknownReplyError("the addresses an import took to email");
  }
  if (paused) {
    job.counts.unmailed += emails.length;
    return "more";
  }
  /** What was taken from the portion and did not go is given back to it. */
  const unsent = (n: number) => rampBack(job.sid, n);
  const members = job.kind === "members";
  // A member's email carries its store's stats id as well (moveTags), so a bounce for good or a spam report keeps
  // their no as the stop mark of that store's reminders, which their reminder reads (review of #3476, MEDIUM 2).
  const tags = members ? moveTags(store) : healthTags(store, false);
  // The members' emails carry the creator's postal address (lib/move-members.ts, movePostal): with none, none is
  // sent, and they are counted as not emailed. A members import does not start without one (startProblem).
  if (members && !movePostal(store)) {
    job.counts.unmailed += emails.length;
    await unsent(portion);
    return "more";
  }
  const messages: { from: string; to: string; subject: string; text: string; html: string; replyTo: string; headers?: Record<string, string>; tags: typeof tags }[] = [];
  // Each letter read whole (CX-123 rule 24): an invitation read in an unknown shape puts the same addresses back,
  // gives the portion back and throws, the step left as it was, never one dropped unsent.
  let letters: ({ to?: string; subject: string; text: string } | null)[];
  try {
    letters = [];
    // For members, what waits is the invitation's field; the address is in it.
    for (const email of emails) letters.push(members ? await inviteEmail(store, email) : await movedEmail(store, job, email));
  } catch (error) {
    await redisPipeline([["SADD", mailKey(job.id), ...emails], ["EXPIRE", mailKey(job.id), KEEP_SECONDS]]);
    await unsent(portion);
    throw error;
  }
  letters.forEach((letter, i) => {
    if (!letter) return;
    messages.push({
      from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
      to: letter.to ?? emails[i],
      subject: letter.subject,
      text: letter.text,
      html: "",
      replyTo: store.email,
      tags,
    });
  });
  // Nobody deleted from the store since they were queued is written to. Read whole (CX-123 rule 24): any other reply
  // puts the same addresses back, gives the portion back and throws, the step left as it was. A store read without a
  // list is read again and given one if it still has none, as the rows' step does (listFor); one whose record cannot
  // be read is the same unknown, never taken as having deleted nobody.
  // Nor anybody the creator's list keeps as having left it (unsubscribed, a spam report, a bounce for good), nor, for
  // the members' emails, anybody who pressed stop on this store's reminders: each read exactly, the same unknown.
  // Those left out for it are counted as not emailed only once nothing is put back, so a pass tried again never
  // counts them twice.
  let refusedCount = 0;
  let listId = "";
  if (messages.length) {
    let deleted: Set<string>;
    let refused: Set<string>;
    try {
      listId = await listFor(store).catch(() => {
        throw new UnknownReplyError("the store's list");
      });
      // Every store email names its list (stopTags), so a bounce for good or a spam report on it takes the address off
      // that list too (ALL-160 item 7; Codex L and U on #4245). The list read here, so a store given its list just now
      // has it named as well.
      const suppression = stopTags({ listId });
      for (const message of messages) message.tags = { ...message.tags, ...suppression };
      const tos = messages.map((m) => m.to);
      deleted = await deletedAmong(listId, tos);
      refused = await leftListAmong(listId, tos);
      if (members) for (const stopped of await remindersStoppedAmong(store, tos)) refused.add(stopped);
    } catch (error) {
      await redisPipeline([["SADD", mailKey(job.id), ...emails], ["EXPIRE", mailKey(job.id), KEEP_SECONDS]]);
      await unsent(portion);
      throw error;
    }
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (deleted.has(messages[i].to)) messages.splice(i, 1);
      else if (refused.has(messages[i].to)) {
        messages.splice(i, 1);
        refusedCount += 1;
      }
    }
  }
  if (messages.length === 0) {
    job.counts.unmailed += refusedCount;
    await unsent(portion);
    return "more";
  }
  // The company's day first: over it, the same buyers wait for tomorrow.
  const day = mailDay();
  if (!(await reserveDay(messages.length, day))) {
    await redisPipeline([["SADD", mailKey(job.id), ...emails], ["EXPIRE", mailKey(job.id), KEEP_SECONDS]]);
    await unsent(portion);
    return "retry";
  }
  // Then the store's month (its plan's emails, or Store's own figure): past it, the rest are not emailed. A members
  // import sends from what it took for the whole file when it started (ImportJob.held), saved as taken before the
  // send, so an email that may have gone is never given back; one started before that takes from the month here.
  const held = job.held;
  const room = held ? Math.min(messages.length, Math.max(0, held.n)) : await reserveMoved(store, messages.length);
  const sending = messages.slice(0, room);
  if (held && room > 0) {
    held.n -= room;
    // That save confirmed in its exact shape before anything is sent (CX-123 rule 24; second review on #3384, LOW 1):
    // on any other reply nothing is sent, the addresses wait again, and nothing is given back on it, since the
    // import may have saved the smaller hold; those then stay counted, never given back for emails that may go.
    const saved = repliesFor(await redisPipeline([saveJob(job)]), 1)?.[0];
    if (saved !== "OK") {
      held.n += room;
      await redisPipeline([["SADD", mailKey(job.id), ...emails], ["EXPIRE", mailKey(job.id), KEEP_SECONDS]]);
      await releaseDay(messages.length, day);
      await unsent(portion);
      throw new UnknownReplyError("an import's hold saved before its send");
    }
  }
  if (sending.length < messages.length) await releaseDay(messages.length - sending.length, day);
  if (sending.length === 0) {
    job.counts.unmailed += messages.length + refusedCount;
    await unsent(portion);
    return "more";
  }
  // Each member's email that goes with its stop link (lib/checkout-recovery.ts, moveStopLink: a page, a one-click
  // address and the header a mail app reads) and the creator's postal address, written only now, once the day and the
  // month have room for it (review of #3476, MEDIUM 1): one link a store and address, the same on every pass. A link
  // not confirmed written sends nothing: the same addresses go back, what was taken for them is given back as for a
  // send tried again, and the step is tried again, the job saved with its hold as it was.
  const giveBack = async () => {
    await redisPipeline([["SADD", mailKey(job.id), ...emails], ["EXPIRE", mailKey(job.id), KEEP_SECONDS]]);
    if (held) held.n += sending.length;
    else await releaseMoved(store, sending.length);
    await releaseDay(sending.length, day);
    await unsent(portion);
  };
  if (members) {
    try {
      for (const message of sending) {
        const stop = await moveStopLink(store, message.to, listId);
        message.text = [message.text, ...moveFoot(store, stop.page)].join("\n");
        message.headers = { "List-Unsubscribe": `<${stop.oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" };
      }
    } catch (error) {
      console.error("a moved member's stop link was not confirmed written; the portion waits", error);
      await giveBack();
      return "retry";
    }
  }
  for (const message of sending) message.html = letterHtml(store, message.subject, message.text);
  const sent = await sendBatch(sending, `nimbus-import:${job.id}:${emails.slice().sort()[0]}:${emails.length}`, { by: "monthly" });
  if (sent === "retry") {
    await giveBack();
    return "retry";
  }
  job.counts.unmailed += messages.length - sending.length + refusedCount;
  if (sent === "sent") {
    // What a bounce or a complaint is later measured against.
    await noteSent(job.sid, sending.length);
    await unsent(portion - sending.length);
    job.counts.mailed += sending.length;
  } else {
    await unsent(portion);
    job.counts.unmailed += sending.length;
  }
  return "more";
}

/**
 * Works on one import until `deadline` or until it is finished: its rows a
 * chunk at a time, then, for past buyers when the creator asked, the emails.
 * Returns the import as it stands. An import someone else is working on is
 * left to them.
 */
/** A kept batch of rows: JSON of a list of rows, each a list of cells as text; null for anything else. */
function batchOf(raw: unknown): string[][] | null {
  if (typeof raw !== "string") return null;
  let batch: unknown;
  try {
    batch = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!Array.isArray(batch)) return null;
  for (const row of batch) if (!Array.isArray(row) || row.some((cell) => typeof cell !== "string")) return null;
  return batch as string[][];
}

/** A glob that matches its text exactly, for HSCAN MATCH: the pattern characters escaped. */
const globExact = (text: string) => text.replace(/[\\*?[\]]/g, (c) => `\\${c}`);

/** What one import of the store holds about one address, for the person's copy. */
export type ImportTrace = {
  import: string;
  kind: ImportKind;
  started: string;
  rowsWaiting: string[][];
  notBroughtIn: { row: number; column: string; problem: string; value: string }[];
  rowsSeen: { key: string; row: string }[];
  toBeEmailed: boolean;
};

/**
 * What the store's kept imports hold about one address, for the person's copy (lib/person-copy.ts, GDPR art. 15; C7
 * data-copy hunt): rows waiting to be brought in (RAW_DAYS) whose mapped email is the subject; secondary mentions are
 * unread traces, never copied rows. Also the report of rows
 * not brought in (KEEP_SECONDS), the note of which row it was seen on, and whether an email to it still waits. Only
 * reads, except deleting a report whose original keeping has ended. Each read in its exact shape (CX-123 rule 24): an unknown answer throws UnknownReplyError, so the copy fails
 * rather than leave this out. What cannot be reached is said in `unread`, never left out in silence: a report line or
 * a batch of rows kept in an unreadable shape, and imports older than the store's last LIST_SIZE, which are kept for
 * KEEP_SECONDS but are no longer on its list.
 */
export async function importTracesOf(store: Store, email: string, now = Date.now()): Promise<{ records: ImportTrace[]; unread: string[] }> {
  const address = normaliseEmail(email);
  const subject = address.normalize("NFC");
  const records: ImportTrace[] = [];
  const unread: string[] = [];
  if (!address) return { records, unread };
  const { jobs, listed, unreadable: unread0, foreign } = await readStoreImports(store);
  const unreadable = unread0 + foreign;
  if (unreadable) unread.push(`${unreadable === 1 ? "An import" : `${unreadable} imports`} on the store's list could not be read for this copy.`);
  // Each cell's addresses compared whole: never a longer address that only contains theirs (Codex G on #4321).
  const names = (cells: string[]) => cells.some((cell) => namesAddress(cell, address));
  for (const job of jobs) {
    // Old jobs may still hold a pre-deploy sliding-TTL report. The copy must apply the same deadline as reportCsv.
    const reportExpired = now >= reportEndsAt(job) * 1000;
    const reportRead: Command = reportExpired ? ["DEL", errorsKey(job.id)] : ["LRANGE", errorsKey(job.id), 0, MAX_REPORT_ROWS - 1];
    const replies = repliesFor(await redisPipeline([reportRead, ["LLEN", rowsKey(job.id)], ["SMEMBERS", mailKey(job.id)]]), 3);
    const deletedReport = reportExpired ? countOf(replies?.[0]) : 0;
    if (deletedReport !== 0 && deletedReport !== 1) throw new UnknownReplyError("an expired import report deleted for a copy");
    const errors = reportExpired ? [] : stringList(replies?.[0]);
    const batches = countOf(replies?.[1]);
    const mail = stringList(replies?.[2]);
    if (errors === null || batches === null || mail === null) throw new UnknownReplyError("an import's records about a person");
    const notBroughtIn: ImportTrace["notBroughtIn"] = [];
    for (const raw of errors) {
      let line: unknown;
      try {
        line = JSON.parse(raw);
      } catch {
        line = null;
      }
      if (!Array.isArray(line) || line.length !== 4 || typeof line[0] !== "number" || line.slice(1).some((cell) => typeof cell !== "string")) {
        unread.push(`A line of the report of the import "${job.file}" could not be read.`);
        continue;
      }
      const [row, column, problem, value] = line as [number, string, string, string];
      if (names([value])) notBroughtIn.push({ row, column, problem, value });
    }
    const rowsWaiting: string[][] = [];
    let mentionsWithoutOwnership = false;
    for (let i = 0; i < batches; i += 1) {
      const read = repliesFor(await redisPipeline([["LINDEX", rowsKey(job.id), i]]), 1);
      if (!read) throw new UnknownReplyError("an import's rows");
      // Gone since the length was read (brought in, or let go): nothing waits there any more.
      if (read[0] === null) continue;
      const batch = batchOf(read[0]);
      if (!batch) {
        unread.push(`Rows of the import "${job.file}" waiting to be brought in could not be read.`);
        continue;
      }
      for (const row of batch) {
        // Only the mapped email column establishes the subject of a contacts/purchases/members row.
        // A mention in another cell is a trace to review, never permission to copy a different person's raw row.
        const rowSubject = job.kind === "products" ? "" : normaliseEmail(row[1] ?? "").normalize("NFC");
        if (rowSubject === subject) rowsWaiting.push(row);
        else if (names(row)) mentionsWithoutOwnership = true;
      }
    }
    if (mentionsWithoutOwnership) unread.push("An import row mentions this address outside its mapped email field and needs review; its values were not copied.");
    const rowsSeen: ImportTrace["rowsSeen"] = [];
    let cursor = "0";
    do {
      const read = repliesFor(await redisPipeline([["HSCAN", seenKey(job.id), cursor, "MATCH", `?:${globExact(address)}*`, "COUNT", 1000]]), 1);
      const page = read?.[0];
      if (!Array.isArray(page) || page.length !== 2 || typeof page[0] !== "string") throw new UnknownReplyError("an import's rows seen");
      const pairs = stringList(page[1]);
      if (pairs === null || pairs.length % 2) throw new UnknownReplyError("an import's rows seen");
      for (let i = 0; i < pairs.length; i += 2) {
        const key = pairs[i].slice(2);
        // Only this address (`e:<address>`, `p:<address>|<product>`, `m:<address>|<product>`), not a longer one it starts.
        if (key === address || key.startsWith(`${address}|`)) rowsSeen.push({ key, row: pairs[i + 1] });
      }
      cursor = page[0];
    } while (cursor !== "0");
    const toBeEmailed = mail.some((m) => normaliseEmail(m) === address);
    if (rowsWaiting.length || notBroughtIn.length || rowsSeen.length || toBeEmailed) {
      records.push({ import: job.file, kind: job.kind, started: new Date(job.at).toISOString(), rowsWaiting, notBroughtIn, rowsSeen, toBeEmailed });
    }
  }
  // The list holds the last LIST_SIZE imports; one before them is kept KEEP_SECONDS from its start but is off the list.
  // Counted by the list's entries, not the imports read from it: an unreadable one does not hide the older ones.
  const oldest = Math.min(...jobs.map((job) => job.at));
  if (listed >= LIST_SIZE && oldest > now - KEEP_SECONDS * 1000) unread.push(`Imports older than the store's last ${LIST_SIZE} are kept up to ${KEEP_SECONDS / 86_400} days and could not be read for this copy.`);
  return { records, unread };
}

export async function runImport(id: string, deadline: number): Promise<ImportJob | null> {
  let held;
  try {
    held = await takeLock(lockKey(id), LOCK_SECONDS, 0);
  } catch (error) {
    if (error instanceof LockBusyError) return readJob(id);
    throw error;
  }
  let read: { job: ImportJob; raw: string } | null;
  try {
    read = await readStored(id);
  } catch (error) {
    // An import that cannot be read (UnknownReplyError) is not worked on: its lock is let go and the caller hears it.
    await releaseLock(held);
    throw error;
  }
  const job = read?.job ?? null;
  try {
    if (!read || !job) return null;
    if (job.state === "receiving" && Date.now() - job.at > RECEIVING_MS) return await cancelJob(job, read.raw, true);
    if (job.state !== "queued" && job.state !== "running" && job.state !== "mailing") return job;
    const store = await storeForId(job.sid);
    if (!store) {
      job.state = "failed";
      job.finishedAt = Date.now();
      await redisPipeline([saveJob(job), ["SREM", ACTIVE_KEY, id], ["DEL", rowsKey(id)]]);
      return job;
    }
    // While the plan's renewal is unpaid or a payment for it is disputed
    // (lib/plan-standing.ts costsPaused, 232 [CA1] unit 4b2), the work an
    // import costs us waits: nothing is applied, nothing is emailed, and the
    // job stays as it is, so it goes on where it stopped once that is settled.
    // Rows not yet brought in are kept RAW_DAYS from their upload, as always;
    // the job and the addresses still to be emailed are kept alive meanwhile
    // (one write each, every five minutes), so a long pause loses neither.
    // The same once the plan has ended (the original 4c, newCostCode): the
    // store is closing, and its records go with it on the closing day.
    if (newCostCode(store, Date.now() / 1000)) {
      // Never longer than the record's own keeping (Claude 7 on #3980): past it, the paused import ends, says so, and
      // leaves the five-minute job's line, so a store nobody pays costs no pass after that. What was brought in stays.
      if (Date.now() - job.at > KEEP_SECONDS * 1000) {
        // The report's rows are past their deadline and deleted below with the rest, so the reason is not written
        // into it: reportCsv says it from the job itself (`reason`), and the count keeps the download offered.
        job.reason = PAUSED_STOP_WORDS;
        job.counts.errors += 1;
        job.state = "failed";
        job.finishedAt = Date.now();
        await saveThenGiveBack([saveJob(job), ["SREM", ACTIVE_KEY, id], ["DEL", rowsKey(id), mailKey(id), errorsKey(id)]], job.sid, heldLeft(job), store);
        await releaseBusy(job);
        return job;
      }
      job.pausedUntil = Date.now() + PAUSED_IMPORT_CHECK_SECONDS * 1000;
      const [, , , holder] = await redisPipeline([saveJob(job), ["EXPIRE", mailKey(id), KEEP_SECONDS], ["EXPIREAT", errorsKey(id), reportEndsAt(job)], ["GET", busyKey(job.sid)]]);
      // The store's one-import slot only while this import holds it.
      if (holder === id) await redisPipeline([["EXPIRE", busyKey(job.sid), KEEP_SECONDS]]);
      return job;
    }
    // LLEN in its exact shape (CX-123 rule 24): read as 0, an unknown length failed the import as rows let go and
    // deleted the rows still to bring in. Thrown, the job is left as it was (the catch below).
    const count = countOf(repliesFor(await redisPipeline([["LLEN", rowsKey(id)]]), 1)?.[0]);
    if (count === null) throw new UnknownReplyError("the batches of an import");
    while (Date.now() < deadline) {
      if (job.state === "queued") job.state = "running";
      if (job.state === "running") {
        if (job.cursor.batch >= count) {
          // Rows let go before they were brought in (RAW_DAYS): say so, rather than call it done.
          if (job.done < job.total) {
            if (await stopShort(job, `The rows waited more than ${RAW_DAYS} days to be brought in, so the rest were let go. Start the import again with the rows not brought in yet.`)) continue;
            job.state = "failed";
            job.finishedAt = Date.now();
            const back = heldLeft(job);
            await saveThenGiveBack([saveJob(job), ["SREM", ACTIVE_KEY, id], ["DEL", rowsKey(id), mailKey(id)]], job.sid, back, store);
            await releaseBusy(job);
            return job;
          }
          job.state = job.options.email ? "mailing" : "done";
          // Addresses brought in from elsewhere are of unknown age: the
          // store's next emails to them go out in portions that double
          // (lib/mail-health.ts). A file of contacts by how many it added;
          // past buyers, when they are to be emailed, by how many those are.
          if (job.kind === "contacts") await startRamp(job.sid, job.counts.added + (job.counts.maybeAdded ?? 0));
          else if (job.options.email) {
            // SCARD in its exact shape (CX-123 rule 24); thrown, the job is left as it was.
            const toMail = countOf(repliesFor(await redisPipeline([["SCARD", mailKey(job.id)]]), 1)?.[0]);
            if (toMail === null) throw new UnknownReplyError("the addresses an import is to email");
            await startRamp(job.sid, toMail);
          }
          await redisPipeline([saveJob(job)]);
          continue;
        }
        // The batch in its exact shape (Claude 4, second review of #2717; CX-123 rule 24): a list of rows, each a list of
        // cells as text. Read as empty, one of another shape was passed over and, at the end, the import failed and its
        // rows were deleted. Thrown, the job is left as it was (the catch below).
        const batch = batchOf(repliesFor(await redisPipeline([["LINDEX", rowsKey(id), job.cursor.batch]]), 1)?.[0]);
        if (!batch) throw new UnknownReplyError("a batch of an import's rows");
        const rows = batch.slice(job.cursor.row, job.cursor.row + CHUNK[job.kind]);
        if (rows.length) {
          // The store as it is now: a chunk of products changes it.
          const current = (await storeForId(job.sid)) ?? store;
          try {
            if (job.kind === "contacts") await contactsStep(job, current, rows);
            else if (job.kind === "products") await productsStep(job, current, rows);
            else if (job.kind === "members") await membersStep(job, current, rows);
            else await purchasesStep(job, current, rows);
          } catch (error) {
            // The store's data room is full (lib/store-data.ts): what was
            // brought in stays, nothing more is, and the import says why
            // rather than trying the same rows again every few minutes.
            if (!(error instanceof DataRoomError)) throw error;
            if (await stopShort(job, error.message)) continue;
            // The contacts already brought in are of unknown age too: their next emails still go out in portions that double.
            if (job.kind === "contacts") await startRamp(job.sid, job.counts.added + (job.counts.maybeAdded ?? 0));
            job.state = "failed";
            job.finishedAt = Date.now();
            const back = heldLeft(job);
            await saveThenGiveBack([saveJob(job), ["SREM", ACTIVE_KEY, id], ["DEL", rowsKey(id), mailKey(id)]], job.sid, back, store);
            await releaseBusy(job);
            return job;
          }
          job.done += rows.length;
        }
        const next = job.cursor.row + CHUNK[job.kind];
        job.cursor = next >= batch.length ? { batch: job.cursor.batch + 1, row: 0 } : { batch: job.cursor.batch, row: next };
        await redisPipeline([saveJob(job)]);
        continue;
      }
      if (job.state === "mailing") {
        const step = await mailStep(job, store);
        await redisPipeline([saveJob(job)]);
        if (step === "retry") break;
        if (step === "done") job.state = job.short ? "failed" : "done";
        continue;
      }
      break;
    }
    if (job.state === "done" || job.state === "failed") {
      job.finishedAt = Date.now();
      const back = heldLeft(job);
      await saveThenGiveBack([saveJob(job), ["SREM", ACTIVE_KEY, id], ["DEL", rowsKey(id), mailKey(id)]], job.sid, back, store);
      await releaseBusy(job);
    }
    return job;
  } catch (error) {
    console.error("an import step failed", error);
    // Left as it was: the next step starts again from the last saved place.
    return job;
  } finally {
    await releaseLock(held);
  }
}

/**
 * The job's pass: every import with work left, oldest first, until the
 * deadline. Uploads given up halfway are cancelled here too.
 *
 * Every read in its exact shape (sweep A3, CX-123 rules 24 and 30): an unknown list of imports throws before
 * anything is taken off it; only an import whose GET answered nothing leaves the list. One that could not be read
 * stays on it, the others are worked on, and the pass then throws (the first error), so the five-minute job says it
 * did not finish (app/api/cron/imports/route.ts) and the next pass reads it again.
 */
export async function advanceImports(deadline: number): Promise<{ worked: number; finished: number }> {
  const counts = { worked: 0, finished: 0 };
  if (!isRedisConfigured()) return counts;
  const members = stringList(repliesFor(await redisPipeline([["SMEMBERS", ACTIVE_KEY]]), 1)?.[0]);
  if (members === null) throw new UnknownReplyError("the imports still running");
  const ids = members.filter((id) => IMPORT_ID_PATTERN.test(id));
  let failure: { error: unknown } | null = null;
  const jobs: ImportJob[] = [];
  const read = await Promise.allSettled(ids.map(readJob));
  for (const [i, result] of read.entries()) {
    if (result.status === "rejected") {
      console.error("an import could not be read; it stays on the list", result.reason);
      failure ??= { error: result.reason };
    } else if (result.value) jobs.push(result.value);
    else await redisPipeline([["SREM", ACTIVE_KEY, ids[i]]]);
  }
  jobs.sort((a, b) => a.at - b.at);
  for (const job of jobs) {
    if (Date.now() >= deadline) break;
    // An upload that holds the month's emails is on the list from its start: left alone while it may still be under
    // way, given up by runImport once it is past RECEIVING_MS, which saves it without the hold and then gives it back.
    if (job.state === "receiving" && Date.now() - job.at <= RECEIVING_MS) continue;
    // Paused by its plan and worked on less than PAUSED_IMPORT_CHECK_SECONDS ago: its record was read, nothing more.
    if (job.pausedUntil && Date.now() < job.pausedUntil) continue;
    try {
      const after = await runImport(job.id, deadline);
      counts.worked += 1;
      if (after && finished(after.state)) counts.finished += 1;
    } catch (error) {
      // Its read again failed: it stays on the list, untouched, for the next pass.
      console.error("an import could not be read; it stays on the list", error);
      failure ??= { error };
    }
  }
  if (failure) throw failure.error;
  return counts;
}

/** The rows that were not brought in, as a spreadsheet: row, column, what was wrong, what it held. */
export async function reportCsv(job: ImportJob): Promise<string> {
  const lines = [csvLine(["row", "column", "problem", "value"])];
  if (Date.now() >= reportEndsAt(job) * 1000) {
    // Also clean a pre-deploy report with a sliding TTL, without reading its personal values (Codex L-20261120-2243).
    const gone = countOf(repliesFor(await redisPipeline([["DEL", errorsKey(job.id)]]), 1)?.[0]);
    if (gone !== 0 && gone !== 1) throw new UnknownReplyError("an expired import report deleted");
    // Said, never an empty file or "more rows like these, not listed" when none are listed; the reason a failed
    // import stopped is read from the job, never guessed from its dates (Claude 2 upbeat, LEVE on #5063).
    if ((job.state === "failed" || job.short) && typeof job.reason === "string" && job.reason) lines.push(csvLine([0, "", job.reason, ""]));
    lines.push(csvLine(["", "", REPORT_GONE_WORDS, ""]));
    return `\uFEFF${lines.join("\r\n")}\r\n`;
  }
  const [rows] = await redisPipeline([["LRANGE", errorsKey(job.id), 0, MAX_REPORT_ROWS - 1]]);
  let said = false;
  for (const raw of Array.isArray(rows) ? rows : []) {
    try {
      const [line, column, problem, value] = JSON.parse(String(raw)) as [number, string, string, string];
      lines.push(csvLine([line, column, problem, value]));
      said ||= problem === job.reason;
    } catch {
      // A line that cannot be read is left out of the report, not the import.
    }
  }
  // Why the import stopped is said first when a report already full had no room for its line (note).
  if (job.reason && !said) lines.splice(1, 0, csvLine([0, "", job.reason, ""]));
  const missing = job.counts.errors + job.counts.skipped - (lines.length - 1);
  if (missing > 0) lines.push(csvLine(["", "", `And ${missing.toLocaleString("en-US")} more rows like these, not listed`, ""]));
  return `\uFEFF${lines.join("\r\n")}\r\n`;
}


/**
 * The one reminder to members who have not kept their membership yet,
 * a few days before it renews (lib/move-rules.ts, REMIND_DAYS_BEFORE): asked
 * of the creator's Stripe account first, so somebody who already kept it
 * hears nothing. Sent under the same limits as the first emails: the
 * company's day, the store's month (reserveMoved), and nothing to a store whose
 * moved addresses have bounced too often.
 */
export async function sendMoveReminders(deadline: number, now = Date.now()): Promise<{ sent: number; kept: number }> {
  const counts = { sent: 0, kept: 0 };
  if (!isRedisConfigured() || !isSenderConfigured()) return counts;
  for (const { sid, field } of await dueReminders(now)) {
    if (Date.now() >= deadline) {
      await remindLater(sid, field, now - 3_600 * 1000);
      continue;
    }
    // The renewal date, once read: no reminder can go after it (reminderEmail), so an answer that stays unknown is
    // tried again only before it, never for ever (Claude 4's LEVE on #3598).
    let renews: number | null = null;
    // The line only leases what it hands out (dueReminders): a reminder put back for later says so, and every other
    // way out of this turn (sent, nothing to send, no longer wanted) takes it off the line at the end.
    let later = false;
    const putBack = async (at: number) => {
      later = true;
      await remindLater(sid, field, at);
    };
    try {
      const store = await storeForId(sid);
      if (!store?.statsId || !isPaidUp(store)) continue;
      const invite = await readInvite(store.statsId, field);
      if (!invite || invite.kept) continue;
      renews = invite.r * 1000;
      // It carries the creator's postal address: with none, it is not sent now. Checked before any other read (review
      // of #3476, Claude 7's cost MEDIUM 1), and tried again once a day while the renewal date is still more than a day
      // away, so a creator who saves the address again still has it sent (review of #3476, LOW 2); after that there is
      // nothing left for it to help with. Held so at most MOVE_HELD_PASSES times, MOVE_HELD_PASS_COMMANDS each.
      if (!movePostal(store)) {
        if (invite.r * 1000 > now + MOVE_HELD_RETRY_MS) await putBack(now + MOVE_HELD_RETRY_MS - 3_600_000);
        continue;
      }
      // A sending pause is temporary (Codex G on #4359): the reminder waits in line for its end while that is still
      // before the renewal date, and only a pause running past it lets the reminder go (reminderEmail would have nothing
      // to send by then). A pause read in an unknown shape is not "no pause" (CX-123 rule 24): tried again later.
      const pause = await pauseForSending(sid, now);
      if (pause === undefined) {
        await putBack(now);
        continue;
      }
      if (pause) {
        if (pause.until * 1000 < invite.r * 1000) await putBack(pause.until * 1000 - 3_600_000);
        continue;
      }
      // Never to somebody deleted from the store, nor to somebody the creator's list keeps as having left it, nor to
      // somebody who pressed stop on this store's reminders. Each read whole (CX-123 rule 24): unknown throws, and the
      // reminder is put back in line (the catch below).
      if ((await deletedAmong(store.listId, [invite.e])).size) continue;
      if ((await leftListAmong(store.listId, [invite.e])).size) continue;
      if ((await remindersStoppedAmong(store, [invite.e])).size) continue;
      if (await keptAlready(store, invite.e, invite.p)) {
        await noteKept(store, invite.e, invite.p, now);
        counts.kept += 1;
        continue;
      }
      const letter = await reminderEmail(store, field, now);
      if (!letter) continue;
      const day = mailDay();
      if (!(await reserveDay(1, day))) {
        await putBack(now);
        continue;
      }
      if ((await reserveMoved(store, 1)) < 1) {
        await releaseDay(1, day);
        // The month's emails are spent: tried once more when they open again, while that is still before the renewal
        // date (after it, reminderEmail has nothing to send). Due REMIND_DAYS_BEFORE days before it, and every window
        // longer than that, a second refusal finds the next opening past the renewal date, so it is put back at most
        // once. Nothing went, so nothing goes twice.
        const opens = allowanceWindow(store)?.end;
        if (opens && opens < invite.r * 1000) await putBack(opens - 3_600_000);
        continue;
      }
      // Its stop link, written only once the day and the month have room for it: the member's own, the same as in
      // their first email (moveStopLink, one a store and address). Not confirmed written, nothing is sent: what was
      // taken is given back and the reminder is put back in line (review of #3476, MEDIUM 1).
      let stop: Awaited<ReturnType<typeof moveStopLink>>;
      try {
        stop = await moveStopLink(store, letter.to, await listFor(store));
      } catch (error) {
        await releaseMoved(store, 1);
        await releaseDay(1, day);
        throw error;
      }
      const text = [letter.text, ...moveFoot(store, stop.page)].join("\n");
      const sent = await sendBatch(
        [
          {
            from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
            to: letter.to,
            subject: letter.subject,
            text,
            html: letterHtml(store, letter.subject, text),
            replyTo: store.email,
            headers: { "List-Unsubscribe": `<${stop.oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
            tags: { ...moveTags(store), ...stopTags(store) },
          },
        ],
        `nimbus-move-remind:${store.statsId}:${field}`, { by: "monthly" },
      );
      if (sent === "sent") {
        await noteSent(sid, 1);
        counts.sent += 1;
      } else if (sent === "retry") {
        await releaseMoved(store, 1);
        await releaseDay(1, day);
        await putBack(now);
      }
    } catch (error) {
      console.error("sending a moved member's reminder failed", error);
      if (renews === null || now < renews) await putBack(now);
    } finally {
      // A drop that cannot reach Redis leaves the lease to bring it back, where the send's own key keeps it once.
      if (!later) await dropReminder(sid, field).catch((error) => console.error("taking a finished moved member's reminder off the line failed", error));
    }
  }
  return counts;
}
