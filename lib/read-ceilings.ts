/**
 * What three reads cost at the most, and what pays for each before it reads
 * anything (owner's rule MR, 27 October 2026: a ceiling before every spend;
 * an unknown cost is never zero). Found by the inventory of public and studio
 * reads without a ceiling (C4-4; the community search is Claude 3's, C4-6):
 *
 *   booking calendar   app/api/store/calendar/[token]/route.ts: the private
 *                      feed answers a calendar app from the last good copy of
 *                      the file; it is made again only when a booking changed
 *                      or the copy is CALENDAR_REFRESH_SECONDS old, at most
 *                      CALENDAR_BUILDS_PER_DAY times a store a day, and a
 *                      store's feed is answered CALENDAR_POLLS_PER_HOUR times
 *                      an hour (lib/calendar-sync.ts, bookedCalendarFeed): its
 *                      own cost line (tests/plan-cost-registry.ts,
 *                      calendar-feed), never the studio's requests, which an
 *                      app asking on its own must not spend.
 *   studio totals      app/studio/totals/page.tsx and the studio's home: a
 *                      page still costs STUDIO_PAGE_UNITS of the studio's
 *                      requests, as the Terms say; each store's visits, sales
 *                      and memberships come from its kept readings, read
 *                      again only from its own daily budget
 *                      (lib/store-readings.ts; owner, 4 November 2026, C4-18).
 *
 * Each worst case is a ReadShape: wall seconds held at 2 GB, CPU seconds,
 * database commands, bytes moved through the database, bytes sent on, and
 * pages of the creator's Stripe account waited on (each at
 * EXPORT_PAGE_SECONDS, as lib/store-export.ts prices them; Stripe bills no
 * API call). tests/read-ceilings.test.ts prices each shape with the
 * registry's own rates (tests/plan-cost-registry.ts, readShapeCost) and fails
 * when its units cost less than it. Commands are counted from the code, read
 * by read; sizes no code caps are review ceilings, said so where they are set.
 */
import { MAX_PRODUCTS, listingReads } from "@/lib/catalog-rules";
import { MAX_STORE_BYTES } from "@/lib/store";
import { DAY_FIELDS_MAX, KEPT_DAYS, LIFE_WRITE_MAX, STATS_DAYS } from "@/lib/stats";
import { CALENDAR_FILE_MAX_BYTES, CALENDAR_REFUSED_PER_HOUR } from "@/lib/calendar-sync";
import { READING_COPY_MAX_BYTES } from "@/lib/store-readings";
import { MAX_PAID_BYTES, PAYPAL_REFUNDS_READ } from "@/lib/paypal-sales";
import { moveReads } from "@/lib/call-moves-read";
import { roomReads } from "@/lib/call-rooms";
import { MAX_MOVES } from "@/lib/call-setup";
import { CALL_ORDER_UNITS } from "@/lib/order-rules";

export type ReadShape = {
  /** Wall seconds, held at 2 GB. */
  seconds: number;
  /** CPU seconds. */
  cpu: number;
  /** Database commands. */
  commands: number;
  /** Bytes moved through the database, both ways. */
  dbBytes: number;
  /** Bytes sent on to the browser or the calendar app. */
  outBytes: number;
  /** Pages of the creator's Stripe account waited on, one after another. */
  stripePages: number;
};

/** A listing read from the catalog, at the most: the review ceiling tests/plan-cost-registry.ts already reads one at (NEXT_OFFER_READ). */
export const LISTING_READ_BYTES = 16_384;

// ---- The booking calendar's private feed -----------------------------------

/**
 * Pages of the store's checkouts read to make the file: lib/calls.ts,
 * readCallSessions, `const MAX_PAGES = 5;` (not exported there, and the file
 * is another agent's: tests/read-ceilings.test.ts fails when it moves).
 */
export const CALENDAR_STRIPE_PAGES = 5;
/** Booked calls those pages can hold. */
export const CALENDAR_CALLS = CALENDAR_STRIPE_PAGES * 100;
/** The file at its largest, a ceiling the feed holds before it keeps or sends one (lib/calendar-sync.ts, CALENDAR_FILE_MAX_BYTES). */
export const CALENDAR_FILE_BYTES = CALENDAR_FILE_MAX_BYTES;

/**
 * Every answer: the token and its settings (2 GET), the sliding hour's pace
 * (ZADD, ZREMRANGEBYSCORE, ZCARD, EXPIRE and, when refused, ZREM: 5), the
 * copy, the store's handle, the changed mark and the day's credits (one
 * MGET), and, for a store whose handle was let go, its copy deleted (DEL): 9;
 * the copy sent. The day's counts (tries, own makings, credits used) are read
 * in the same MGET, so an answer with no making left takes no count (inbox
 * C4-53); one that takes them is a try, priced as a making. An answer refused
 * for the pace stops after the pace: 7 commands and no copy
 * (CALENDAR_REFUSED_SHAPE).
 */
export const CALENDAR_POLL_SHAPE: ReadShape = {
  seconds: 1,
  cpu: 0.1,
  commands: 2 + 5 + 1 + 1,
  dbBytes: 2 * 4_096 + CALENDAR_FILE_BYTES + 2 * 256 + 3 * 32,
  outBytes: CALENDAR_FILE_BYTES,
  stripePages: 0,
};
/**
 * The file made again, besides its poll, or a try of it: the day's tries (SET
 * NX, INCRBY, EXPIRE NX and, when refused, DECRBY: 4), the day's credits used
 * and the day's own makings (SET NX,
 * INCRBY, EXPIRE NX and, when refused, DECRBY: 4 each, 8); when it fails,
 * the day's retry (4) and the making given back (DECRBY, INCRBY, EXPIRE: 3; the same
 * 3 when the copy's step found a deleted person instead, a making that did not fail); the store (its handle and its record: 2 GET) and its settings
 * written again when it was renamed (lib/calendar-sync.ts, ensureFeedToken:
 * GET and, only over what was read, CALENDAR_CONFIG_SWAP billed as its script,
 * GET and SET, 4; one try: review of #4007); its Stripe pages; every call listing (up to MAX_PRODUCTS,
 * the catalog's head aside, read LISTINGS_PER_MGET at one MGET: lib/catalog.ts,
 * getMany, listingReads; one GET each until 10 November 2026); the bookings' moves
 * (lib/call-records.ts, readMoves: MOVES_PER_MGET a command); the four keys
 * of each booking's room (lib/call-rooms.ts, roomsFor: ROOM_KEYS_PER_MGET a
 * command, roomReads); a video room not made yet is made once in its life, not
 * once a making, and is priced apart (calendarRoomsAMonth); the copy kept (lib/calendar-sync.ts,
 * KEEP_COPY: the EVAL and the EXISTS, the HMGET of the bookers' prints among
 * the store's deleted people and the SET or DEL it runs, billed one by one: 4);
 * and the store kept in the list whose refunds are read (ZSCORE and ZADD: 2,
 * inbox C4-33).
 */
/** A store with no list, before anyone is named: the day's try mark (SET NX), whether or not the try is its own (listForNaming). */
export const LIST_TRY_COMMANDS = 1;
/**
 * Commands a video room's making takes (SET NX and GET), once in its life: it is kept 60 days after its call,
 * also when the call moves (lib/call-rooms.ts, KEEP_AFTER_MS and keepMovedRoom), and the file asks only for calls at
 * most a week over (lib/calendar-sync.ts, CALENDAR_PAST_MS), so a making finds one gone only when it could not be kept longer (a call moved before 26 December 2026, or whose move
 * could not write it). A booking's moves and its room's four keys are read in MGETs shared
 * with other bookings (moveReads, roomReads), priced in calendarBuildCommands (calendar-feed room, 10 November 2026).
 * Until 26 December 2026 every making was priced as if it made the room of every booking again.
 */
export const CALENDAR_ROOM_COMMANDS = 2;
/**
 * The most rooms the file's makings make in a month's window: those of every booking read at its first making and each
 * time it moves (MAX_MOVES: a group's seat joins the room of its new time), and the same for each call booked in the window. A booked call counts CALL_ORDER_UNITS orders,
 * two, and a window can touch two calendar months of the plan's orders, so its calls are at most `orders`.
 */
export function calendarRoomsAMonth(orders: number): number {
  return (CALENDAR_CALLS + Math.ceil((2 * orders) / CALL_ORDER_UNITS)) * (1 + MAX_MOVES);
}
/** Commands of a making for a store of `listings` call listings and `calls` bookings (tests/read-ceilings.test.ts measures it). */
export function calendarBuildCommands(listings: number, calls: number): number {
  // + 1: the bookers looked up among the store's deleted people (withoutErasedBookers, one HMGET); the copy kept, 4:
  // KEEP_COPY looks them up again where it writes (review of #2111). + LIST_TRY_COMMANDS: a store with no list, the
  // day's try mark (lib/store-readings.ts, listForNaming; the try itself is priced once a day in store-readings).
  return 4 + 8 + 4 + 3 + 2 + 4 + listingReads(listings) + moveReads(calls) + roomReads(calls) + 4 + 2 + 1 + LIST_TRY_COMMANDS;
}
export const CALENDAR_BUILD_SHAPE: ReadShape = {
  seconds: 2,
  cpu: 1,
  commands: calendarBuildCommands(MAX_PRODUCTS, CALENDAR_CALLS),
  // The bookers' prints, twice: looked up before the file is made (withoutErasedBookers) and where its copy is kept (KEEP_COPY).
  dbBytes: MAX_STORE_BYTES + MAX_PRODUCTS * LISTING_READ_BYTES + CALENDAR_CALLS * 1_024 + 4 * CALENDAR_CALLS * 1_024 + 2 * CALENDAR_CALLS * 512 + CALENDAR_FILE_BYTES + 2 * CALENDAR_CALLS * (64 + 64),
  outBytes: 0,
  stripePages: CALENDAR_STRIPE_PAGES,
};

/**
 * An answer refused for the sliding hour's pace: the token and its settings
 * (2 GET), the pace (ZADD, ZREMRANGEBYSCORE, ZCARD, EXPIRE: 4) and, refused,
 * its mark taken back and the refusal counted (ZREM, INCR, EXPIRE: 3): 9
 * commands, nothing read or sent besides.
 */
export const CALENDAR_REFUSED_SHAPE: ReadShape = { seconds: 0.2, cpu: 0.01, commands: 2 + 4 + 3, dbBytes: 2 * 4_096, outBytes: 64, stripePages: 0 };
/**
 * Refused answers priced in the feed's line, an hour: every one the address
 * may get before it stops (lib/calendar-sync.ts, CALENDAR_REFUSED_PER_HOUR;
 * inbox C4-33, light a), and the stop itself at one more: GET, the settings
 * written only over what was read (CALENDAR_CONFIG_SWAP, billed as its script,
 * GET and SET: 3; one try, review of #4007), DEL, DEL: 6, within a refused
 * answer's 9. Past it the address is let go and what still asks it is an
 * unknown address, answered from the token's one read.
 */
export const CALENDAR_REFUSED_PRICED_PER_HOUR = CALENDAR_REFUSED_PER_HOUR + 1;

/** A PayPal sale's record, at the most, as lib/paypal-sales.ts weighs it (MAX_PAID_BYTES). */
const PAYPAL_SALE_BYTES = MAX_PAID_BYTES;

// ---- The studio's totals of every store -------------------------------------

/** A field of a day's counts or of the all-time record, at the most: its name (up to 96 bytes) and its count. */
const STATS_FIELD_BYTES = 128;
/** The PayPal sales readSales reads (lib/stats.ts, readPaidSales(store, since, 20)) and the refunds (lib/paypal-sales.ts, up to 500). */
const TOTALS_PAYPAL_SALES = 20 * 100;
const TOTALS_PAYPAL_REFUNDS = PAYPAL_REFUNDS_READ;
/**
 * Every reading is kept only while its store is live, looked at where it is written (lib/store-readings.ts,
 * keepCopy and READING_COPY_LIVE; Codex L-20261119-2235): the store's id key (GET, v3) and its erasing mark (HGET),
 * billed one by one beside the write. A reading kept by a plain SET also takes the EVAL that runs them (+1, the
 * visits'); one kept by a script already counts its EVAL (READING_COPY_EXTRA_COMMANDS, MEMBER_WORDS_COMMANDS),
 * and when it names nobody its HMGET is not run, which covers that EVAL. The memberships' cache is kept the same way
 * (lib/membership-numbers.ts, keepUnlessErasedWhileLive or setWhileStoreLive): 2 more in a members reading, whose
 * script it already counts, and its EVAL too where it was a plain SET (TOTALS_STORE_SHAPE).
 */
export const READING_LIVE_FENCE_COMMANDS = 2;
/**
 * One store's numbers for the totals, read by read:
 *
 *   lib/stats.ts, readStats   STATS_DAYS HGETALL of the days, STATS_DAYS
 *                             PFCOUNT, six PFCOUNT of the windows, STATS_DAYS
 *                             HMGET of the days before (3 x 90 + 6 = 276);
 *   readLife                  the all-time record (HGETALL), its gap noted
 *                             once (HSETNX), the smallest let go (HDEL and
 *                             HINCRBY): 4. Its one-time filling from the kept
 *                             days, once ever a store under a lock, is not
 *                             here: see LIFE_FILL_SHAPE;
 *   readSales                 the PayPal sales (ZREVRANGEBYSCORE and MGET: 2)
 *                             and refunds (ZRANGEBYSCORE and one MGET of up
 *                             to PAYPAL_REFUNDS_READ: 2; counted here as one a
 *                             refund, above what it is);
 *                             from Stripe, the sales (two lists of twenty
 *                             pages), renewals (ten), refunds (five) and
 *                             disputes (three);
 *   lib/membership-numbers.ts the kept numbers (GET) and, when not kept, the
 *                             memberships and their invoices (twenty pages
 *                             each) and the numbers kept (SET): 2; kept only
 *                             while the store is live, behind its fence in
 *                             the same step (its EVAL, EXISTS and HGET: 3 more;
 *                             READING_LIVE_FENCE_COMMANDS above).
 */
export const TOTALS_STORE_SHAPE: ReadShape = {
  seconds: 2,
  cpu: 1,
  commands: (3 * STATS_DAYS + 6) + 4 + 2 + (1 + TOTALS_PAYPAL_REFUNDS) + 2 + 1 + READING_LIVE_FENCE_COMMANDS,
  dbBytes:
    STATS_DAYS * DAY_FIELDS_MAX * STATS_FIELD_BYTES + STATS_DAYS * 64 + STATS_DAYS * 2 * 32
    + LIFE_WRITE_MAX * STATS_FIELD_BYTES
    + TOTALS_PAYPAL_SALES * (PAYPAL_SALE_BYTES + 64) + TOTALS_PAYPAL_REFUNDS * (PAYPAL_SALE_BYTES + 64)
    + 2 * 65_536,
  outBytes: 0,
  stripePages: 2 * 20 + 10 + 5 + 3 + 2 * 20,
};

/**
 * One of a store's readings of the day (lib/store-readings.ts), the dearest
 * kind: its visits (readStats and readLife), its sales (readSales) or its
 * memberships, as TOTALS_STORE_SHAPE counts each; with the copy kept looked
 * at first (GET), the day's count (SET NX, INCRBY, EXPIRE NX: 3, and for a
 * heavy one its own INCRBY and EXPIRE NX: 5) and the reading kept (SET: at most
 * READING_COPY_MAX_BYTES). A refused count's DECRBY is in
 * KEPT_READINGS_SHAPE, where nothing is read. Priced, every reading of every
 * day, in the store-readings line (tests/plan-cost-registry.ts).
 */
/** The commands a reading takes beside what it reads (above): GET, the count, SET. */
export const READING_COUNT_COMMANDS = { light: 1 + 3 + 1, heavy: 1 + 5 + 1 } as const;
export const STATS_READ_SHAPE: ReadShape = {
  seconds: 1, cpu: 0.5, commands: (3 * STATS_DAYS + 6) + 4 + READING_COUNT_COMMANDS.light + 1 + READING_LIVE_FENCE_COMMANDS, outBytes: 0, stripePages: 0,
  dbBytes: STATS_DAYS * DAY_FIELDS_MAX * STATS_FIELD_BYTES + STATS_DAYS * 64 + STATS_DAYS * 2 * 32 + LIFE_WRITE_MAX * STATS_FIELD_BYTES + READING_COPY_MAX_BYTES,
};
/**
 * The prints of the biggest buyers looked up among the store's deleted people before the reading is kept (one HMGET;
 * withoutErasedBuyers): lib/stats.ts, TOP_BUYERS (10; not imported here, read in an order that would leave it
 * unset: tests/read-ceilings.test.ts fails when it moves).
 */
export const ERASED_LOOKUP_BYTES = 10 * (64 + 64);
/**
 * The sales reading kept by a script that looks those prints up again where it
 * writes (lib/store-readings.ts, READING_COPY; review of #2111): its EVAL and
 * HMGET beside the SET (or DEL) already counted, billed one by one: 2 more.
 */
export const READING_COPY_EXTRA_COMMANDS = 2;
export const SALES_READ_SHAPE: ReadShape = {
  seconds: 2, cpu: 1, commands: 2 + (1 + TOTALS_PAYPAL_REFUNDS) + READING_COUNT_COMMANDS.heavy + 1 + READING_COPY_EXTRA_COMMANDS + READING_LIVE_FENCE_COMMANDS + LIST_TRY_COMMANDS, outBytes: 0, stripePages: 2 * 20 + 10 + 5 + 3,
  dbBytes: TOTALS_PAYPAL_SALES * (PAYPAL_SALE_BYTES + 64) + TOTALS_PAYPAL_REFUNDS * (PAYPAL_SALE_BYTES + 64) + READING_COPY_MAX_BYTES + 2 * ERASED_LOOKUP_BYTES,
};
/**
 * Who what members wrote may name, at the most: the comments a reading can
 * show (lib/membership-numbers.ts, SHOWN_COMMENTS: 70), each with its
 * customer's address and up to COMMENT_ADDRESSES (2) typed in it (not imported
 * here, read in an order that would leave them unset: tests/read-ceilings.test.ts
 * fails when they move).
 */
export const MEMBER_WORDS_NAMES = 70 * (1 + 2);
/**
 * Besides the reading: their prints looked up (one HMGET), the memberships'
 * cache and the reading kept each by a script that looks them up again where
 * it writes (2 more each beside its SET; Codex E2 on #2111), and, for a store
 * from before lists, the day's try mark (LIST_TRY_COMMANDS).
 */
export const MEMBER_WORDS_COMMANDS = 1 + 2 + 2 + LIST_TRY_COMMANDS;
export const MEMBERS_READ_SHAPE: ReadShape = {
  seconds: 2, cpu: 0.5, commands: 2 + READING_COUNT_COMMANDS.light + MEMBER_WORDS_COMMANDS + 2 * READING_LIVE_FENCE_COMMANDS, outBytes: 0, stripePages: 2 * 20,
  dbBytes: 2 * 65_536 + READING_COPY_MAX_BYTES + 3 * MEMBER_WORDS_NAMES * (64 + 64),
};
export const STORE_READING_SHAPES: readonly ReadShape[] = [STATS_READ_SHAPE, SALES_READ_SHAPE, MEMBERS_READ_SHAPE];
/**
 * What a page that shows the numbers takes when it reads nothing (the studio's
 * home, a store's line in the totals): up to three kept readings (GET each);
 * for each, when it is no longer fresh and the day's count refuses it, that
 * count and its DECRBY (a light one 3 + 1, a heavy one 5 + 2: two light, one
 * heavy); and the day's two counts, to offer "Update now" only while one is
 * left (lib/store-readings.ts, readingsLeft).
 */
export const KEPT_READINGS_SHAPE: ReadShape = { seconds: 0, cpu: 0.05, commands: 3 + 2 * (3 + 1) + (5 + 2) + 2, dbBytes: 3 * READING_COPY_MAX_BYTES + 2 * 32, outBytes: 0, stripePages: 0 };

/**
 * A store kept from before it had a list (lists came with every new store in
 * #1680, 2 November 2026) gets one the first time a sales reading or its
 * calendar file would name someone (lib/store-readings.ts, keptSales;
 * app/api/store/calendar/[token]/route.ts), so a deleted person's print can be
 * looked up where the copy is kept (review of fe4cb5e56). At most once a UTC
 * day for each store, whichever reads first (lib/store-readings.ts,
 * listForNaming: a mark taken before the try, so a try that keeps failing, a
 * record at its ceiling or a lock held elsewhere, is not made again that day;
 * review of 2c1af02e0), and only for one already moved to product records:
 * lib/store.ts, ensureListId: the record read (GET), its lock (SET NX, tried
 * again every 20 to 250 ms for LOCK_WAIT_MS, 8 seconds: at most
 * STORE_LOCK_TRIES), the record read again (GET), its first page's product
 * records and their order bumps read for its head (STORE_PAGE_SIZE x (1 +
 * MAX_BUMPS) records, in two reads, the page's and then its bumps', each
 * LISTINGS_PER_MGET at one MGET: lib/catalog.ts, buildHead, getMany; one GET
 * each until 10 November 2026), the lock held longer (EVAL, GET,
 * EXPIRE), the record written while held (EVAL, GET, EXISTS, SET) and the lock
 * let go (EVAL, GET, DEL); the record at its largest read twice and written
 * once. tests/read-ceilings.test.ts measures it and fails when one of the
 * figures it is built from moves. Priced every day of the month in the
 * store-readings line (tests/plan-cost-registry.ts), the feed's making
 * sharing the same mark.
 */
export const STORE_LOCK_TRIES = 4 + Math.ceil((8_000 - (20 + 40 + 80 + 160)) / 250) + 1;
/** The head's reads: STORE_PAGE_SIZE (24, lib/catalog.ts) products and MAX_BUMPS (3, lib/product-extras.ts) bumps each. */
export const LIST_MADE_HEAD_READS = 24 * (1 + 3);
/** The commands those reads take: the page's records in one read, then their bumps' in another (buildHead's two fills). */
export const LIST_MADE_HEAD_COMMANDS = listingReads(24) + listingReads(24 * 3);
export const LIST_MADE_SHAPE: ReadShape = {
  seconds: 9,
  cpu: 0.5,
  commands: 1 + STORE_LOCK_TRIES + 1 + LIST_MADE_HEAD_COMMANDS + 3 + 4 + 3,
  dbBytes: 3 * MAX_STORE_BYTES + LIST_MADE_HEAD_READS * LISTING_READ_BYTES,
  outBytes: 0,
  stripePages: 0,
};

/**
 * Not one of these four reads, said so it is not taken for zero: the first
 * reading of a store's numbers ever (whichever page or job reads them first:
 * the studio's home page, the totals, the API, the weekly email) fills its
 * all-time record from its kept days, once, under a lock (lib/stats.ts,
 * readLife): the lock (SET), two reads of each of KEPT_DAYS days (HGETALL and
 * PFCOUNT), an HINCRBY for each field found (DAY_FIELDS_MAX a day at the
 * most), its marks and the record read again (5). A one-off of each store,
 * reported for its own line (C4-4); tests/read-ceilings.test.ts prints it.
 */
export const LIFE_FILL_SHAPE: ReadShape = {
  seconds: 2,
  cpu: 1,
  commands: 1 + 2 * KEPT_DAYS + KEPT_DAYS * DAY_FIELDS_MAX + 5,
  dbBytes: KEPT_DAYS * DAY_FIELDS_MAX * STATS_FIELD_BYTES * 2 + LIFE_WRITE_MAX * STATS_FIELD_BYTES,
  outBytes: 0,
  stripePages: 0,
};
