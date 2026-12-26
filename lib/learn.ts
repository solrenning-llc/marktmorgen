/**
 * Who may open a course, and what they have done in it.
 *
 * Nobody makes a password. A student is someone whose email address paid for
 * the course, proved in one of two ways:
 *
 *   - in the browser that paid: the checkout left a secret cookie in it and
 *     only its fingerprint travelled with the charge, so the thanks page can
 *     open the course there and then, for that course only;
 *   - anywhere else: a link sent to the address, which only whoever reads
 *     that inbox can use.
 *
 * Either way the browser is given a pass for this one store. What the pass
 * opens is asked of the creator's own Stripe account — the payments are the
 * record of who bought what — and kept for ten minutes so a lesson does not
 * wait on Stripe every time.
 *
 * A course sold as a membership is open while the membership is: active, in
 * its free trial, or with a payment being retried. Once Stripe says it has
 * ended, the course closes for that student within those ten minutes, on
 * every page and every download of it, and the course page says the
 * membership ended and how to renew rather than asking them to buy it as if
 * they never had.
 *
 * Progress is kept per course and per student: which lessons they marked done
 * and when they last came back. That is all, and the creator sees it.
 */
import { windowCount, windowCountOf } from "@/lib/window-count";
import { currentMeta } from "@/lib/tier-rules";
import { saleHandles } from "@/lib/store";
import { createHash, randomBytes } from "node:crypto";
import { fileUrl } from "@/lib/file-store";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, SESSION_COOKIE, emailForSession, normaliseEmail } from "@/lib/auth";
import { NIMBUS_FROM, sendEmail, serviceMailKnownUnavailable } from "@/lib/email";
import { coursesWords } from "@/lib/buyer-words/courses";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { type DataStore, giveData, needData, noteData, takeData } from "@/lib/store-data";
import { dataBytes } from "@/lib/store-data-rules";
import { orderWrite } from "@/lib/order-data";
import { accessFence, keepLink, membersFence } from "@/lib/erasure-fence";
import { type MembersFence, addUnlessErased, fencedBy, justErased, keepUnlessJustErased } from "@/lib/suppression";
import { earnedCourses } from "@/lib/community-points";
import { onAccount } from "@/lib/stripe-account";
import { StripeListUnreadable, readStripePage } from "@/lib/stripe-list";
import { isSettled } from "@/lib/instant-pay";
import { liveExpanded } from "@/lib/membership-access";
import { purchaseRefunded } from "@/lib/refunds";
import { folderFromPathname, freeDeliveryPause, recordDelivery } from "@/lib/delivery";
import { playerFor } from "@/lib/stream";
import { isStreamPath } from "@/lib/stream-rules";
import { opened, watchedForAdmission } from "@/lib/watch";
import { calendarWindow } from "@/lib/allowance-window";
import { reservePaidResourceWindow } from "@/lib/contract-resource-window";
import type { ProductFile } from "@/lib/product-file";
import type { Listing, Store } from "@/lib/store";
import { idsOfKind, readKind, readKindExact, readListing } from "@/lib/catalog";
import { type Course, type CourseModule, accessEndState, lessonsInOrder, opensAt, readCourse, readCourseExact, stampHolds, stampedAccessEnd } from "@/lib/course";
import { accessEndStamp } from "@/lib/course-access-end";
import { UnknownReply } from "@/lib/redis-exact";
import { BLOCKED_READ_MAX } from "@/lib/api-read-rules";
import { deliveredIds } from "@/lib/bundle-rules";
import { importedFrom, importedFromExact, importedRead } from "@/lib/imported-purchases";
import { dripStartUnits } from "@/lib/drip-start-rules";
import { takeDripStartUnits } from "@/lib/drip-start";

/** The secret a course checkout leaves in the buyer's browser. */
export const BUYER_COOKIE = "nl_buyer";
export const BUYER_COOKIE_SECONDS = 24 * 60 * 60;
/** How long a browser stays let in. */
export const PASS_SECONDS = 90 * 24 * 60 * 60;
/** How long an emailed link works, and how many times it opens. */
export const LINK_SECONDS = 60 * 60;
const MAX_LINK_OPENS = 10;
/** How long an answer from Stripe about who bought what is reused (lib/certificate-refunds.ts waits past it). */
export const PAID_SECONDS = 10 * 60;
const IP_LIMIT = 10;
const ADDRESS_LIMIT = 5;
const RATE_WINDOW_SECONDS = 60 * 60;
/** How long a signed video link plays for: one long sitting. */
export const VIDEO_URL_SECONDS = 4 * 60 * 60;

export const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");

/** The same address, however it was typed, as a key. */
export function emailKey(email: string): string {
  return sha(`nimbus-learner:${normaliseEmail(email)}`).slice(0, 32);
}

/** A key that stays with the store through a change of address. */
export function storeKey(store: Store): string {
  return store.statsId ?? sha(`nimbus-learn-store:${store.email}`).slice(0, 32);
}

export function passCookieName(store: Store): string {
  return `nl_learn_${storeKey(store).slice(0, 16)}`;
}

export function newBuyerKey(): { secret: string; fingerprint: string } {
  const secret = randomBytes(24).toString("hex");
  return { secret, fingerprint: buyerFingerprint(secret) };
}

export function buyerFingerprint(secret: string): string {
  return sha(`nimbus-buyer:${secret}`).slice(0, 40);
}

// ------------------------------------------------------------------ passes

type Pass = { e: string; k: string; c: string[] | "all" };
const passKey = (token: string) => `nl:learn:pass:${sha(token)}`;
/** A pass's key by the hash a buyer's list of passes keeps of it: for a closed store (lib/closed-store-data.ts). */
export const passKeyOfHash = (hash: string) => `nl:learn:pass:${hash}`;
/**
 * The passes one address holds in one store, by the hash their keys are
 * made from (added 17 October 2026), so deleting the person can find them:
 * a pass is kept under its own token, which nothing else can lead back to.
 */
const passesKey = (store: Store, email: string) => `nl:learn:passes:${storeKey(store)}:${emailKey(email)}`;

/** The address was deleted from the store while its link was being opened, or just before: no pass was kept (#4470). */
export class PassErased extends Error {
  constructor() {
    super("the address was just deleted from the store: no pass was kept");
  }
}

/**
 * Lets this browser in: to every course the address bought here, or to some. Kept, with what finds it again, only
 * while the address was not deleted from the store since the request began at `startedAt` (lib/erasure-fence.ts), in
 * one step: throws PassErased when it was, and any other error when that cannot be known, so nobody is let in.
 */
export async function mintPass(store: Store, email: string, scope: string[] | "all", startedAt = Date.now()): Promise<string> {
  const token = randomBytes(32).toString("hex");
  const pass: Pass = { e: normaliseEmail(email), k: storeKey(store), c: scope };
  const fence = await accessFence(store, pass.e, startedAt);
  if (!(await keepUnlessJustErased(fence, passKey(token), JSON.stringify(pass), PASS_SECONDS, { key: passesKey(store, email), member: sha(token) }))) throw new PassErased();
  return token;
}

async function readPass(store: Store, token: string | undefined): Promise<Pass | null> {
  if (!token || !TOKEN_PATTERN.test(token) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", passKey(token)]]);
  if (typeof raw !== "string") return null;
  try {
    const pass = JSON.parse(raw) as Pass;
    if (pass.k !== storeKey(store) || typeof pass.e !== "string") return null;
    if (pass.c !== "all" && !Array.isArray(pass.c)) return null;
    return pass;
  } catch {
    return null;
  }
}

export function passCookie(store: Store, token: string, secure: boolean): string {
  return `${passCookieName(store)}=${token}; Path=/; Max-Age=${PASS_SECONDS}; HttpOnly; SameSite=Lax${secure ? "; Secure" : ""}`;
}

export type Learner = {
  email: string;
  /** Which courses this browser was let into; "all" once the address is proved. */
  scope: string[] | "all";
  /** The creator, looking at their own course. */
  owner: boolean;
};

type CookieJar = { get(name: string): { value: string } | undefined };

/** Whoever this browser belongs to, as far as this store is concerned. */
export async function learnerFrom(store: Store, cookies: CookieJar): Promise<Learner | null> {
  const signedIn = await emailForSession(cookies.get(SESSION_COOKIE)?.value).catch(() => null);
  if (signedIn && normaliseEmail(signedIn) === normaliseEmail(store.email)) {
    return { email: signedIn, scope: "all", owner: true };
  }
  const pass = await readPass(store, cookies.get(passCookieName(store))?.value);
  if (pass) return { email: pass.e, scope: pass.c, owner: false };
  // Signed in to Marktmorgen with this address: the address is already proved.
  if (signedIn) return { email: signedIn, scope: "all", owner: false };
  return null;
}

// ------------------------------------------------------------ who paid

const ledgerKey = (store: Store, email: string) => `nl:learn:enr:${storeKey(store)}:${emailKey(email)}`;
const paidCacheKey = (store: Store, email: string) => `nl:learn:paid:${storeKey(store)}:${emailKey(email)}`;
const blockedKey = (courseId: string) => `nl:course:${courseId}:blocked`;

/** Written when a purchase is confirmed on the thanks page. */
export async function recordEnrollment(store: Store, email: string, productId: string, startSeconds: number): Promise<void> {
  if (!isRedisConfigured()) return;
  // Counted in the store's room at what it really adds: nothing for a course already there (lib/order-data.ts).
  await orderWrite(store, [
    ["HSETNX", ledgerKey(store, email), productId, String(Math.floor(startSeconds))],
    ["DEL", paidCacheKey(store, email)],
  ]);
}

/**
 * Written when a course is handed over with no end (24 [E7], C2's M-B on #3445): a group place or a PayPal sale,
 * neither ever shown an end date. Beside the course's place in the ledger, a mark (`<productId>:open`) says this
 * address has it with no end, which the gate reads first, most generous, whatever a stamped purchase says, and with
 * no answer from Stripe needed. Counted in the store's room at what it adds (lib/order-data.ts), like the place itself.
 */
export async function recordOpenEnrollment(store: Store, email: string, productId: string, startSeconds: number): Promise<void> {
  if (!isRedisConfigured()) return;
  await orderWrite(store, [
    ["HSETNX", ledgerKey(store, email), productId, String(Math.floor(startSeconds))],
    ["HSET", ledgerKey(store, email), `${productId}${OPEN_MARK}`, "1"],
    ["DEL", paidCacheKey(store, email)],
  ]);
}

/** The ledger field's ending that marks a course held with no end (recordOpenEnrollment). */
const OPEN_MARK = ":open";
/**
 * A course and its "no end" mark taken off a ledger only while the course is still the one begun at the given second
 * (dropEnrollment with `startedAt`): 0 when it holds another start or is absent, else HDEL's count (1 or 2). A key of
 * another type answers an error. lib/redis-memory.ts mirrors it.
 */
const DROP_COURSE_IF_STARTED = `-- marktmorgen:course-drop-if-started:v1
if redis.call("HGET", KEYS[1], ARGV[1]) == ARGV[2] then return redis.call("HDEL", KEYS[1], ARGV[1], ARGV[3]) end
return 0`;

/** Forgets Stripe's answer for one address, so its next page asks again: a membership switched to another tier (lib/tier-switch.ts). */
export async function forgetPaid(store: Store, email: string): Promise<void> {
  if (!isRedisConfigured()) return;
  await redisPipeline([["DEL", paidCacheKey(store, email)]]);
}

/**
 * Takes a course off an address's ledger: a gift, pre-order, group place or PayPal sale taken back by a refund. Both
 * replies are read exactly (CX-123 rule 24; Codex G on #2781): the HDEL and the DEL each answer 0 or 1, or this
 * throws UnknownReplyError, so the caller keeps the refund to be tried again and never reads "taken away" from a
 * reply it could not read. Running it again is harmless. With `startedAt`, only the course written down as begun then
 * (recordEnrollment's whole seconds) is taken off, so one a later purchase wrote with its own start is kept.
 */
export async function dropEnrollment(store: Store, email: string, productId: string, startedAt?: number): Promise<void> {
  if (!isRedisConfigured()) return;
  const ledger = ledgerKey(store, email);
  const replies = repliesFor(
    await redisPipeline([
      // The course's place and its "no end" mark (24 [E7]) go together: with `startedAt`, both only while the course is
      // still the one begun then (DROP_COURSE_IF_STARTED), so a later purchase's course and mark are kept.
      startedAt === undefined
        ? ["HDEL", ledger, productId, `${productId}${OPEN_MARK}`]
        : ["EVAL", DROP_COURSE_IF_STARTED, 1, ledger, productId, String(Math.floor(startedAt)), `${productId}${OPEN_MARK}`],
      ["DEL", paidCacheKey(store, email)],
    ]),
    2,
  );
  if (!replies || !(replies[0] === 0 || replies[0] === 1 || replies[0] === 2) || !(replies[1] === 0 || replies[1] === 1)) throw new UnknownReplyError("taking a course off a ledger");
}

/**
 * recordEnrollment for a request that may have waited while the buyer was deleted from the store: false when they were,
 * since `startedAt` (lib/erasure-fence.ts), with the course taken off again. The course is written first and the print
 * asked after, so a deletion that has not left its print yet finds the course and takes it.
 */
export async function enrollUnlessErased(store: Store, email: string, productId: string, startSeconds: number, startedAt: number): Promise<boolean> {
  await recordEnrollment(store, email, productId, startSeconds);
  if (!(await justErased(await accessFence(store, email, startedAt)))) return true;
  await dropEnrollment(store, email, productId, startSeconds);
  return false;
}

/**
 * Pages of a hundred checkouts read for one spelling of an address before its list is unknown: far past any buyer of
 * one store, and bounded (each one request to the creator's Stripe account, only for an address with more than a
 * hundred checkouts there, and the answer kept PAID_SECONDS).
 */
const PAID_PAGES = 3;

/** What Stripe says about one address's courses here. */
type Ledger = {
  /** Courses it may open, with when each began. */
  paid: Map<string, number>;
  /** Courses it had as a membership that has since ended. */
  ended: Set<string>;
  /**
   * Courses whose every purchase by this address was refunded in full. A
   * sale written down on the thanks page does not outlive its refund.
   */
  refunded: Set<string>;
  /**
   * A membership on one of these purchases could not be read (rule 24): it opened nothing, and the answer is
   * not kept, so the next good read decides (Claude 7 on #3889).
   */
  unread?: boolean;
  /**
   * For each course in `paid`, the end its purchases were stamped with at checkout (24 [E7]): the most generous of
   * them, so null as soon as one purchase carries no end, else the latest stamp. Read by courseAccess.
   */
  ends: Map<string, number | null>;
  /**
   * Courses with a purchase refunded in full and another that stands: the start written down on the thanks page may
   * be the refunded one's, so the standing purchase's start counts (C7 courses hunt). Absent from a copy cached before.
   */
  again: Set<string>;
};

/** Asks the creator's Stripe account what this address paid for here. */
async function paidAtStripe(store: Store, email: string, exact = false): Promise<Ledger> {
  const found = new Map<string, number>();
  const ended = new Set<string>();
  const refunded = new Set<string>();
  let unread = false;
  const ends = new Map<string, number | null>();
  const again = new Set<string>();
  const account = store.stripeAccountId;
  if (!account) return { paid: found, ended, refunded, again, ends };
  const handles = saleHandles(store);
  const courses = new Map((await (exact ? readKindExact : readKind)(store, "course")).filter((p) => p.course).map((p) => [p.id, p]));
  if (courses.size === 0) return { paid: found, ended, refunded, again, ends };

  // Stripe keeps the address as it was typed at checkout.
  const variants = [...new Set([email.trim(), normaliseEmail(email)])];
  for (const variant of variants) {
    const query = new URLSearchParams({ "customer_details[email]": variant, status: "complete", limit: "100" });
    query.append("expand[]", "data.subscription");
    query.append("expand[]", "data.subscription.latest_invoice");
    query.append("expand[]", "data.payment_intent.latest_charge");
    // In Stripe's exact list shape and to its end (CX-123 rules 24 and 30, lib/stripe-list.ts): a list in another
    // shape, a row not readable or more pages than PAID_PAGES is unknown and throws, never "no checkouts" (so never
    // "not refunded": a course written down on the thanks page and refunded since would open again on it).
    const rows: Record<string, unknown>[] = [];
    let after = "";
    for (let page = 0; ; page += 1) {
      if (page === PAID_PAGES) throw new StripeListUnreadable(`more than ${PAID_PAGES} pages of checkouts for one address`);
      if (after) query.set("starting_after", after);
      const listed = readStripePage(await onAccount("GET", account, `/checkout/sessions?${query}`));
      if (listed.unreadable) throw new StripeListUnreadable("a checkout not readable");
      rows.push(...listed.rows);
      if (!listed.hasMore) break;
      if (!listed.lastId) throw new StripeListUnreadable("more checkouts and no readable last one");
      after = listed.lastId;
    }
    for (const session of rows) {
      // A membership switched to another tier hands over what it is on now (lib/tier-rules.ts).
      const meta = currentMeta((session.metadata ?? {}) as Record<string, string>, session);
      if (!handles.has(meta.store ?? "")) continue;
      if (!isSettled(session)) continue;
      // The course bought, or a course in a bundle bought or ticked at
      // checkout (lib/bundle-rules.ts): each opens as if bought on its own.
      const bought = deliveredIds(meta)
        .map((id) => courses.get(id))
        .filter((p): p is Listing => Boolean(p));
      if (bought.length === 0) continue;
      // Refunded in full: the one rule every door uses (lib/refunds.ts).
      if (await purchaseRefunded(account, session)) {
        for (const product of bought) refunded.add(product.id);
        continue;
      }
      for (const product of bought) {
        // A course sold as a membership is open while the membership runs.
        // Read from the checkout itself, never from what the product is now: a membership the creator later turned
        // into a one-off sale was still sold as a membership, and reopens nothing to a member who left.
        if (product.id === meta.product && session.mode === "subscription" && meta.kind !== "plan") {
          // The same rule as every other door a membership opens (lib/membership-access.ts). One that cannot be read
          // is not ended (rule 24) and opens nothing; it does not change what the address's other purchases open,
          // as in paidForAny (lib/community-access.ts), and the answer is not kept (Claude 7 on #3889).
          let live: boolean;
          try {
            live = liveExpanded(session.subscription);
          } catch (error) {
            // An exact read never returns a partial ledger: a membership not read throws (Codex X4 on #3889, Claude 7).
            if (exact || !(error instanceof UnknownReplyError)) throw error;
            unread = true;
            continue;
          }
          if (!live) {
            ended.add(product.id);
            continue;
          }
        }
        const created = typeof session.created === "number" ? session.created : Math.floor(Date.now() / 1000);
        const before = found.get(product.id);
        if (before === undefined || created < before) found.set(product.id, created);
        // The end this purchase's buyer was shown (24 [E7]): only on the course bought on its own page, never on a
        // course that came in a bundle or a ticked box, and never on a membership, which is open while it is paid.
        // With several purchases the most generous counts: one with no end means no end.
        // A checkout stays open up to 24 hours: a stamp counts only on a session made at least that long before it, so
        // one paid after the end it was opened under has none (C2's M-A on #3445); an unreadable creation time, none.
        // Never on a membership or a purchase paid through the payment plan (C6's M-P on #3445): each is open while it
        // is paid, so a stamp on one, written before the checkout stopped writing it, is no end.
        const shown = product.id === meta.product && !product.recurring && meta.kind !== "plan" ? accessEndStamp(meta) : null;
        const stamp = shown !== null && stampHolds(shown, typeof session.created === "number" ? session.created : null) ? shown : null;
        const had = ends.get(product.id);
        ends.set(product.id, had === undefined ? stamp : had === null || stamp === null ? null : Math.max(had, stamp));
      }
    }
  }
  // Joined again after it ended, or bought again after a refund: the
  // purchase that stands is what counts.
  for (const id of found.keys()) {
    ended.delete(id);
    if (refunded.delete(id)) again.add(id);
  }
  return { paid: found, ended, refunded, again, ends, unread };
}

/** When a course written down on the thanks page began: whole seconds from zero up, as recordEnrollment writes them; otherwise null. */
function wholeSeconds(value: unknown): number | null {
  if (typeof value === "number") return countOf(value);
  return typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : null;
}

/**
 * The cached answer, with each course's stamped end (24 [E7], `e`, only the stamped ones). An answer kept before `e`
 * existed has none, rightly: no purchase was stamped before the stamp existed. Ends that do not read are asked of
 * Stripe again, never read as "no end" (rule 24).
 */
function parseLedger(cached: string): Ledger | null {
  try {
    const value = JSON.parse(cached) as Record<string, unknown>;
    if (value && typeof value.p === "object" && value.p !== null) {
      // Bought again after a refund, kept only when there is one (CX-123 rule 24): any other shape is unknown, so
      // Stripe is asked again rather than reading it as none.
      const again = value.a;
      if (again !== undefined && !(Array.isArray(again) && again.every((id) => typeof id === "string"))) return null;
      if (value.e !== undefined && (typeof value.e !== "object" || value.e === null || Array.isArray(value.e))) return null;
      const ends = new Map<string, number | null>();
      for (const [id, end] of Object.entries((value.e ?? {}) as Record<string, unknown>)) {
        if (!(Number.isSafeInteger(end) && (end as number) > 0)) return null;
        ends.set(id, end as number);
      }
      const paid = new Map(Object.entries(value.p as Record<string, number>));
      for (const id of paid.keys()) if (!ends.has(id)) ends.set(id, null);
      return {
        paid,
        ended: new Set(Array.isArray(value.x) ? (value.x as string[]) : []),
        refunded: new Set(Array.isArray(value.r) ? (value.r as string[]) : []),
        again: new Set(Array.isArray(value.a) ? (value.a as string[]) : []),
        ends,
      };
    }
    // An answer kept before `p` existed: no purchase was stamped then, so no end (24 [E7]).
    const paid = new Map(Object.entries(value as Record<string, number>));
    return { paid, ended: new Set(), refunded: new Set(), again: new Set(), ends: new Map([...paid.keys()].map((id) => [id, null])) };
  } catch {
    return null;
  }
}

/**
 * The courses of this store this address may open, with when each began.
 * Memberships are always checked with Stripe; a one-off purchase recorded on
 * the thanks page is taken from our own record.
 */
export async function paidCourses(store: Store, email: string): Promise<Map<string, number>> {
  return (await courseLedger(store, email)).paid;
}

/**
 * The end the gate holds for this address's course (24 [E7]): the stamp, null for none, "unknown" when it cannot be
 * told just now, or null for a course not theirs. For the start button (app/api/store/course/start), which keeps it on
 * the student row so the drip emails stop with their access; the same reading the course page makes right after.
 */
export async function purchaseStamp(store: Store, email: string, productId: string): Promise<number | null | "unknown"> {
  return (await courseLedger(store, email)).ends.get(productId) ?? null;
}

/**
 * Each open course's end (24 [E7]): null for none, the stamped end, or "unknown" when Stripe could not be asked just
 * now and the course stands on a sale written down here, whose stamp is only on the Stripe session.
 */
type CourseEnds = Map<string, number | null | "unknown">;

/**
 * The same, read exactly: it throws when Stripe, the address's own record, the
 * store's courses or the levels a community hands courses at do not read, so
 * a course that only Stripe knows of is never taken for one not bought (rule 24;
 * review of #3724). The course page keeps paidCourses and its own rule.
 */
export async function paidCoursesExact(store: Store, email: string): Promise<Map<string, number>> {
  return (await courseLedger(store, email, "exact")).paid;
}

/**
 * The same answer, with the memberships that ended kept apart, each course's stamped end (24 [E7]), and the courses
 * left shut only because Stripe's answer could not be had whole (`undecided`): said to the student as "could not
 * check", never as not bought. Two reads that throw where the lenient one goes on: `"exact"` (paidCoursesExact: never
 * the cached answer, and the address's record and the store's courses read exactly) and `"strict"` (the drip job, which
 * waits for the next run: a Stripe read that does not answer throws instead of leaving the courses written down on
 * their own, and what was brought over and the courses earned by level are read exactly).
 */
async function courseLedger(store: Store, email: string, read: "lenient" | "strict" | "exact" = "lenient"): Promise<Omit<Ledger, "ends"> & { ends: CourseEnds; undecided: Set<string>; unknown: boolean }> {
  const startedAt = Date.now();
  const exact = read === "exact";
  const strict = read === "strict";
  const result = new Map<string, number>();
  const ends: CourseEnds = new Map();
  if (!isRedisConfigured()) return { paid: result, ended: new Set(), refunded: new Set(), again: new Set(), ends, undecided: new Set(), unknown: false };
  // A store that brought buyers over from another platform reads theirs in
  // the same round trip (lib/imported-purchases.ts); any other asks nothing more.
  const imported = importedRead(store, email);
  const commands: (string | number)[][] = [
    ["GET", paidCacheKey(store, email)],
    ["HGETALL", ledgerKey(store, email)],
    ...(imported ? [imported] : []),
  ];
  const replies = await redisPipeline(commands);
  if (exact && !repliesFor(replies, commands.length)) throw new UnknownReplyError("an address's course record");
  const [cached, ledger, broughtOver] = replies;
  // The exact read never takes the cached answer: the lenient read keeps it even when readKind left a listing out, so
  // it can lack a course only Stripe knows of (review of #3724). It asks Stripe itself, and keeps what it read whole.
  let asked: Ledger | null = !exact && typeof cached === "string" ? parseLedger(cached) : null;
  // Stripe's answer could not be had whole: which purchases were refunded is unknown, never "none" (CX-123 rule 24).
  // A course whose opening depends on that answer (a membership, or a one-off written down on the thanks page and
  // perhaps refunded since) is not opened on it, as the community and the downloads do; nothing is kept, so the next
  // page asks again. What does not depend on it (brought over from another platform, earned in the community) opens.
  let unknown = false;
  if (!asked) {
    try {
      asked = await paidAtStripe(store, email, exact);
      if (!asked.unread) {
        // Only the stamped ends are kept (24 [E7]): a course without one in `e` has none, which keeps the answer as short
        // as it was for the stores whose courses have no end date.
        const kept = JSON.stringify({ p: Object.fromEntries(asked.paid), x: [...asked.ended], r: [...asked.refunded], a: [...asked.again], e: Object.fromEntries([...asked.ends].filter(([, end]) => end !== null)) });
        // Kept only while the address was not deleted from the store since this began (#4478); the answer is given either
        // way, and one that could not be kept is asked again on the next page.
        await membersFence(store, [normaliseEmail(email)], startedAt)
          .then((fence) => fence && keepUnlessJustErased(fence, paidCacheKey(store, email), kept, PAID_SECONDS))
          .catch((error) => console.error("keeping what an address bought failed", error));
      }
    } catch (error) {
      // Unknown, not none, where the caller can wait (CX-123 rule 24): a purchase refunded in full stays shut.
      if (strict || exact) throw error;
      console.error("reading course purchases failed", error);
      asked = { paid: new Map(), ended: new Set(), refunded: new Set(), again: new Set(), ends: new Map() };
      unknown = true;
    }
  }
  const fromStripe = asked.paid;
  const recorded = new Map<string, number>();
  // Each course written down with when it began, in whole seconds (CX-123 rule 24): a value of another shape, or
  // fields and values that do not pair up, is unknown, never 0 (1970, every drip module open) or "not written down".
  const pairs: [unknown, unknown][] = [];
  if (Array.isArray(ledger)) {
    if (ledger.length % 2 !== 0) throw new UnknownReplyError("the courses written down for an address");
    for (let i = 0; i + 1 < ledger.length; i += 2) pairs.push([ledger[i], ledger[i + 1]]);
  } else if (ledger && typeof ledger === "object") {
    pairs.push(...Object.entries(ledger as Record<string, unknown>));
  } else if (exact && ledger !== null) {
    throw new UnknownReplyError("the courses written down for an address");
  }
  // A course handed over with no end (recordOpenEnrollment): its mark is "1" exactly, or the ledger is unknown.
  const openMarked = new Set<string>();
  for (const [field, value] of pairs) {
    if (typeof field === "string" && field.endsWith(OPEN_MARK)) {
      if (value !== "1" && value !== 1) throw new UnknownReplyError("the courses written down for an address");
      openMarked.add(field.slice(0, -OPEN_MARK.length));
      continue;
    }
    const began = wholeSeconds(value);
    if (typeof field !== "string" || began === null) throw new UnknownReplyError("the courses written down for an address");
    recorded.set(field, began);
  }

  // Brought over from another platform: the course itself, or a course in a
  // bundle that was. Nothing was paid through Stripe, so nothing there can
  // take it back; the creator can still take a student off (setBlocked).
  const given = new Map<string, number>();
  if (imported) {
    // Read exactly for the drip job (strict): an unreadable reply is unknown, never "nothing was brought over" (Claude 7's
    // MEDIUM on #3369), so the module's email waits for the next run instead of being lost under a "shut". The exact
    // readers (paidCoursesExact) never take an illegible row for "not had" either (Claude 6's LEVE 1 on #2794).
    for (const purchase of strict ? importedFromExact(broughtOver) : importedFrom(broughtOver, { complete: exact })) {
      for (const id of [purchase.productId, ...(purchase.items ?? [])]) {
        if (!given.has(id)) given.set(id, purchase.at);
      }
    }
  }

  const courses = await (exact ? readKindExact : readKind)(store, "course");
  for (const product of courses) {
    if (!product.course) continue;
    // A one-off sale written down on the thanks page stands on its own,
    // unless Stripe now says it was refunded in full, or bought again after a
    // refund: then the purchase that stands says when it began.
    // So does a course whose membership ended, even once the product is sold once (paidAtStripe).
    const start = unknown
      ? undefined
      : product.recurring || asked.refunded.has(product.id) || asked.again.has(product.id) || asked.ended.has(product.id)
        ? fromStripe.get(product.id)
        : recorded.get(product.id) ?? fromStripe.get(product.id);
    const opens = start ?? (product.recurring ? undefined : given.get(product.id));
    if (opens !== undefined && Number.isFinite(opens)) {
      result.set(product.id, opens);
      // Its end (24 [E7]): only a Stripe purchase stamped at checkout has one. Brought over from another platform, or
      // written down here with no Stripe purchase of its own (a gift, a pre-order, a group place, a PayPal sale): none.
      const stamped = asked.ends.get(product.id);
      // Handed over with no end here (a group place, a PayPal sale): none, read first and with no Stripe answer needed.
      ends.set(
        product.id,
        (openMarked.has(product.id) || given.has(product.id)) && !product.recurring
          ? null
          : stamped !== undefined ? stamped : unknown && recorded.has(product.id) ? "unknown" : null,
      );
    }
  }

  // A course the creator hands over at a community level (lib/community-points.ts),
  // to a member who reached it. While the community is switched off nothing
  // new is handed over, and what already was stays.
  if (store.community?.id) {
    try {
      const earned = await earnedCourses(store.community.id, emailKey(email), Date.now(), store.community.on, store, strict);
      for (const product of courses) {
        const at = earned.get(product.id);
        if (product.course && !result.has(product.id) && at !== undefined) result.set(product.id, at);
        // Reached at a level: no end, whatever else the member bought (24 [E7]).
        if (product.course && at !== undefined) ends.set(product.id, null);
      }
    } catch (error) {
      // Unknown, not none, where the caller can wait (Claude 7's MEDIUM on #3369).
      if (strict || exact) throw error;
      console.error("reading courses earned by level failed", error);
    }
  }

  // Shut only for want of Stripe's answer: Stripe alone might have opened it (a membership, a one-off bought, or written
  // down on the thanks page and perhaps refunded since). Known before anyone is taken off below, which stays "closed".
  const undecided = new Set(unknown ? courses.filter((p) => p.course && !result.has(p.id)).map((p) => p.id) : []);

  // A student the creator took off the course stays off it.
  const withCourse = [...result.keys()]
    .map((id) => courses.find((p) => p.id === id))
    .filter((p): p is Listing => Boolean(p?.course));
  if (withCourse.length) {
    const flags = repliesFor(await redisPipeline(withCourse.map((p) => ["SISMEMBER", blockedKey(p.course!.id), emailKey(email)])), withCourse.length);
    // One 0 or 1 for each course asked (CX-123 rule 24): any other reply is unknown, never "not taken off", so a
    // student the creator removed is never let back in on a reply that could not be read.
    const taken = flags?.map(countOf);
    if (!taken || taken.some((n) => n === null || n > 1)) throw new UnknownReplyError("whether a student was taken off a course");
    withCourse.forEach((p, i) => {
      if (taken[i] === 1) result.delete(p.id);
    });
  }
  for (const id of [...ends.keys()]) if (!result.has(id)) ends.delete(id);
  return { paid: result, ended: asked.ended, refunded: asked.refunded, again: asked.again, ends, undecided, unknown };
}

export type CourseAccess =
  /**
   * `endsAt`: when this learner's access ends (24 [E7]), or null for never; the page says it. `stamp`: the end their
   * purchase was stamped with at checkout, or null for none, which the page keeps with the student (touchStudent) so
   * the drip emails stop with their access.
   */
  | { state: "open"; learner: Learner; start: number; endsAt: number | null; stamp: number | null }
  | { state: "preview"; learner: Learner | null }
  | { state: "closed"; learner: Learner | null }
  /** A membership that gave this course has ended: said as such, with the way back. */
  | { state: "ended"; learner: Learner }
  /** The date the creator set for access to end has passed for this learner (24 [E7]): said with when it ended. */
  | { state: "expired"; learner: Learner; endedAt: number }
  /** Whether the course's end date applies could not be read just now: said as a check not made, never as open (rule 24). */
  | { state: "unchecked"; learner: Learner }
  /**
   * Not open, because whether it opens could not be checked just now (Stripe's answer could not be had whole,
   * CX-123 rule 24): said as such, with a way to load the page again, never as not bought (lib/course-door.ts).
   */
  | { state: "unknown"; learner: Learner };

/**
 * Whether this browser may take this course, and from when. `course` is the course record when the caller has it
 * already; without it (or with null), it is read here when the learner's purchase has an end to hold (24 [E7]), so no
 * caller can skip the date.
 *
 * An end applies only to a purchase stamped at checkout with the end its buyer was shown, as the later of that stamp
 * and the course's date now (lib/course.ts stampedAccessEnd); any purchase with no end keeps the course open.
 */
export async function courseAccess(store: Store, product: Listing, cookies: CookieJar, course?: Course | null): Promise<CourseAccess> {
  const learner = await learnerFrom(store, cookies);
  if (!learner || !product.course) return { state: "closed", learner };
  if (learner.owner) return { state: "open", learner, start: Math.floor(Date.now() / 1000) - 400 * 86_400, endsAt: null, stamp: null };
  if (learner.scope !== "all" && !learner.scope.includes(product.course.id)) return { state: "closed", learner };
  const { paid, ended, ends, undecided } = await courseLedger(store, learner.email);
  const start = paid.get(product.id);
  if (start === undefined) {
    // Shut only for want of Stripe's answer: a check not made, never "not bought" (CX-123 rule 24).
    if (undecided.has(product.id)) return { state: "unknown", learner };
    return ended.has(product.id) ? { state: "ended", learner } : { state: "closed", learner };
  }
  const stamp = ends.get(product.id) ?? null;
  // No end shown at purchase: open, with nothing more to read.
  if (stamp === null) return { state: "open", learner, start, endsAt: null, stamp: null };
  // The course's date now, from the record itself: an unreadable one is a check not made, never a lesson given or
  // refused on a guess. A course with no record left has no end date to hold.
  let record: Course | null;
  try {
    // A null from a caller's lenient read may be an unreadable reply, so it is read again here, exactly.
    record = course ?? (await readCourseExact(product.course.id));
  } catch (error) {
    if (error instanceof UnknownReply) return { state: "unchecked", learner };
    throw error;
  }
  if (!record) return { state: "open", learner, start, endsAt: null, stamp: null };
  // Stripe could not be asked and the sale stands on our own record: an end is possible only while the course has a
  // date, and then it is a check not made; with no date there is none to hold.
  if (stamp === "unknown") return record.accessEndsAt === undefined ? { state: "open", learner, start, endsAt: null, stamp: null } : { state: "unchecked", learner };
  const state = accessEndState(record, stamp, Date.now() / 1000, start);
  const endsAt = stampedAccessEnd(record, stamp, start);
  if (state === "unknown" || endsAt === "unknown") return { state: "unchecked", learner };
  if (state === "ended") return { state: "expired", learner, endedAt: endsAt! };
  return { state: "open", learner, start, endsAt, stamp };
}

/**
 * Whether an address can still open a course here, as every door decides it, asked of Stripe afresh: its kept answer
 * is forgotten first, so an answer kept from before a refund never decides. "shut" only on a whole reading; "unknown"
 * when Stripe could not be read whole (`undecided`, CX-123 rule 24), never "shut". A course handed over at a community
 * level is read again here, and a read of it that throws throws here too, never "not earned" (the ledger's own read of
 * it only logs a failure). The certificate of a course whose payment was given back is withdrawn only on "shut"
 * (lib/certificate-refunds.ts).
 */
export async function courseStandingFor(store: Store, email: string, productId: string): Promise<"open" | "shut" | "unknown"> {
  if (!isRedisConfigured()) return "unknown";
  const forgot = countOf(repliesFor(await redisPipeline([["DEL", paidCacheKey(store, email)]]), 1)?.[0]);
  if (forgot !== 0 && forgot !== 1) throw new UnknownReplyError("forgetting the kept answer about an address's courses");
  const { paid, undecided } = await courseLedger(store, email);
  if (paid.has(productId)) return "open";
  if (undecided.has(productId)) return "unknown";
  if (store.community?.id) {
    const earned = await earnedCourses(store.community.id, emailKey(email), Date.now(), store.community.on, store);
    if (earned.has(productId)) return "open";
  }
  return "shut";
}

// ------------------------------------------------------------ progress

const studentsKey = (courseId: string) => `nl:course:${courseId}:students`;
/** A course's students, for lib/removed-courses.ts: a dropped course whose row is still there keeps its note. */
export const studentsIndexKey = (courseId: string): string => studentsKey(courseId);
const doneKey = (courseId: string, email: string) => `nl:course:${courseId}:done:${emailKey(email)}`;

/** Commands answering 1 when this learner (emailKey) has a student row or lessons done in a course: a dropped one's probe (lib/person-erasure.ts). */
export const learnerProbes = (courseId: string, learner: string): (string | number)[][] => [["HEXISTS", studentsKey(courseId), learner], ["EXISTS", `nl:course:${courseId}:done:${learner}`]];

/** `x` (24 [E7]): the end the student's purchase was stamped with at checkout, kept only when there is one. */
type StudentRow = { e: string; s: number; l: number; x?: number };

/** What `x` adds to a row at most: `,"x":` and twelve digits, taken from the store's room before it is written. */
const STAMP_BYTES = ',"x":000000000000'.length;

/**
 * Notes that a student opened the course, keeping when they began. A new
 * student's row takes its room in the store's data room first
 * (lib/store-data.ts); when there is none it is not written, and the course
 * opens all the same: the row is what the studio shows, not their access.
 *
 * `stamp` (24 [E7]): the end their purchase was stamped with as the gate read it just now (CourseAccess), null for
 * none, so the drip emails stop with their access (sendDripEmails); undefined keeps what the row says (a caller that
 * did not read the gate). A stamp new to an existing row takes its few bytes first; without room it is left off, and
 * the drip emails go on as before for that student.
 *
 * With `stands`, startSeconds is the day the course page opens the course from
 * (courseLedger), and the row takes that day even when it held an earlier one
 * (a course bought again after a full refund): the drip emails that went on the
 * earlier day for modules not open on this one are forgotten first, so each is
 * sent again the day it really opens (sendDripEmails). Without it, the row
 * keeps the earliest day it was given.
 *
 * With a `fence` (lib/erasure-fence.ts), nothing is written of a student deleted from the store since the request
 * that let them in began (#4393): the course page writes this after it answered. Either way the row is written only
 * over the one read here (KEEP_STUDENT_ROW); what a refused write took from the room is given back.
 */
export async function touchStudent(courseId: string, email: string, startSeconds: number, room: DataStore, stamp?: number | null, stands?: Course, fence: MembersFence | null = null): Promise<void> {
  if (!isRedisConfigured()) return;
  const key = studentsKey(courseId);
  const field = emailKey(email);
  const raw = repliesFor(await redisPipeline([["HGET", key, field]]), 1)?.[0];
  // Null is a student never seen, a string their row (CX-123 rule 24): any other reply is unknown, so nothing is
  // written over a row that could not be read, and the course opens all the same.
  if (raw !== null && typeof raw !== "string") return void console.error("reading a student's row failed", courseId);
  const start = Math.floor(startSeconds);
  let row: StudentRow = { e: normaliseEmail(email), s: start, l: 0 };
  let had: number | undefined;
  if (typeof raw === "string") {
    try {
      const old = JSON.parse(raw) as StudentRow;
      row = { e: old.e || row.e, s: stands ? start : Math.min(old.s || row.s, row.s), l: 0 };
      had = stampOf(old.x) ?? undefined;
      if (stands && countOf(old.s) !== null && old.s !== start) await forgetEarlyDripMails(stands, email, start);
    } catch (error) {
      if (error instanceof UnknownReplyError) throw error;
    }
  }
  const next = stamp === undefined ? had : stamp === null ? undefined : stampOf(stamp) ?? undefined;
  if (next !== undefined) row.x = next;
  row.l = Math.floor(Date.now() / 1000);
  let took = 0;
  if (typeof raw !== "string") {
    // A new row's room, with the stamp's bytes always counted so a later stamp needs nothing more.
    const bytes = dataBytes([field, JSON.stringify({ ...row, x: undefined }), "0000000000"], 1) + STAMP_BYTES;
    if (!(await takeData(room, [{ slot: DONE_SLOT(courseId), bytes }])).ok) return;
    took = bytes;
  } else if (row.x !== undefined && had === undefined) {
    if ((await takeData(room, [{ slot: DONE_SLOT(courseId), bytes: STAMP_BYTES }])).ok) took = STAMP_BYTES;
    else delete row.x;
  }
  const written = await keepStudentRow(courseId, email, raw, JSON.stringify(row), fence);
  if (written !== true && took) await giveData(room, [{ slot: DONE_SLOT(courseId), bytes: took }]);
  if (written === "unread") throw new UnknownReplyError("when a student was deleted from the store");
}

/**
 * Writes a student's row only over the one it was read as (ARGV[2], "" for none), so a row deleted since, with the
 * person or by the creator, never comes back (#4393), nor is one changed since written over; and, with KEYS[2], the
 * store's prints of deleted people, only while the student was not deleted in the last ARGV[5] seconds, for a row
 * that was not there to compare. KEYS[1] the course's students; ARGV[1] the student's field, ARGV[3] the new row,
 * ARGV[4] their print. Answers 1 when written, 0 when the row is another, -1 for a deletion that recent and -2 for a
 * print that is not whole seconds: nothing written. Billed 1 + 2, and with prints 1 more (HGET) and 1 more (TIME) for
 * a student who has one; lib/redis-memory.ts runs it the same way.
 */
export const KEEP_STUDENT_ROW = `-- marktmorgen:student-row-keep:v1
if (redis.call("HGET", KEYS[1], ARGV[1]) or "") ~= ARGV[2] then return 0 end
if KEYS[2] then
  local at = redis.call("HGET", KEYS[2], ARGV[4])
  if at then
    if not string.match(at, "^%d+$") then return -2 end
    if tonumber(at) >= tonumber(redis.call("TIME")[1]) - tonumber(ARGV[5]) then return -1 end
  end
end
redis.call("HSET", KEYS[1], ARGV[1], ARGV[3])
return 1`;

/**
 * Whether a student's row was written (KEEP_STUDENT_ROW); "unread", with nothing written, when whether they were deleted
 * does not read, asked only with a fence. A reply that is none of its answers is unknown and thrown (CX-123 rule 24).
 */
async function keepStudentRow(courseId: string, email: string, read: string | null, row: string, fence: MembersFence | null): Promise<boolean | "unread"> {
  const gate = fence && fencedBy(fence);
  const command = ["EVAL", KEEP_STUDENT_ROW, gate ? 2 : 1, studentsKey(courseId), ...(gate ? [gate.key] : []), emailKey(email), read ?? "", row, ...(gate ? [gate.print, gate.seconds] : [])];
  const reply = repliesFor(await redisPipeline([command]), 1)?.[0];
  if (reply === 1) return true;
  if (reply === 0 || (gate && reply === -1)) return false;
  if (gate && reply === -2) return "unread";
  throw new UnknownReplyError("whether a student's row was written");
}

/**
 * Keeps the gate's stamp (24 [E7]) on a student row that already exists, leaving when they began and last came back as
 * they are: the start button (app/api/store/course/start) after a purchase made elsewhere than this browser, so a
 * learner who bought again with no end is emailed again before they next open the course. No row, nothing written: the
 * course page writes it on their first visit. A stamp new to the row takes its bytes first, as touchStudent does.
 */
export async function noteStudentStamp(
  courseId: string,
  email: string,
  /**
   * The end the gate holds now, asked only once a row is found (C2's L-1 on #3445): the learner's courses are read,
   * Stripe included, only for a student who already has a row; "unknown" leaves the row as it is.
   */
  readStamp: () => Promise<number | null | "unknown">,
  room: DataStore,
): Promise<void> {
  if (!isRedisConfigured()) return;
  const read = async () => (await redisPipeline([["HGET", studentsKey(courseId), emailKey(email)]]))[0];
  let raw = await read();
  if (typeof raw !== "string") return;
  // Before Stripe is asked: a row that does not read is left as it is.
  if (!rowOf(raw)) return;
  const stamp = await readStamp();
  if (stamp === "unknown") return;
  const next = stamp === null ? null : stampOf(stamp);
  // Only over the row read: Stripe was asked in between, and a student deleted meanwhile stays deleted. A row a visit to
  // the course wrote meanwhile is read once more, so the end that was just paid for is not lost to it; one that has
  // another end by then was given it by a later answer than this one, and keeps it.
  let before: number | null | undefined;
  for (let again = true; typeof raw === "string"; again = false) {
    const row = rowOf(raw);
    if (!row) return;
    const had = stampOf(row.x);
    if (had === next || (before !== undefined && had !== before)) return;
    before = had;
    let took = 0;
    if (next === null) delete row.x;
    else {
      if (had === null) {
        if (!(await takeData(room, [{ slot: DONE_SLOT(courseId), bytes: STAMP_BYTES }])).ok) return;
        took = STAMP_BYTES;
      }
      row.x = next;
    }
    if ((await keepStudentRow(courseId, email, raw, JSON.stringify(row), null)) === true) return;
    if (took) await giveData(room, [{ slot: DONE_SLOT(courseId), bytes: took }]);
    if (!again) return;
    raw = await read();
  }
}

/** A student's row as kept, or null when it does not read. */
function rowOf(raw: string): StudentRow | null {
  try {
    return JSON.parse(raw) as StudentRow;
  } catch {
    return null;
  }
}

/** A stamp as kept on a student row: a whole number of seconds after 1970, or null. */
function stampOf(value: unknown): number | null {
  return Number.isSafeInteger(value) && (value as number) > 0 ? (value as number) : null;
}

/**
 * Forgets the drip emails sent to this student for modules that are not open
 * on `start`: sent on an earlier day the row held, each goes again the day the
 * module really opens. Read exactly (CX-123 rule 24): one whole count, or this
 * throws and the row keeps its day, to be tried again.
 */
async function forgetEarlyDripMails(course: Course, email: string, start: number, nowSeconds = Math.floor(Date.now() / 1000)): Promise<void> {
  const shut = course.modules.filter((m) => m.dripDays > 0 && opensAt(course, m, start) > nowSeconds);
  if (shut.length === 0) return;
  const removed = countOf(repliesFor(await redisPipeline([["DEL", ...shut.map((m) => dripMailKey(course.id, email, m.id))]]), 1)?.[0]);
  if (removed === null || removed > shut.length) throw new UnknownReplyError("the drip emails of a student whose start moved");
}

/**
 * Moves a student's row to the day the course page opens the course from
 * (sendDripEmails, when the row held another day): the emails sent for modules
 * not open on it are forgotten first, then the row takes the day. Throws
 * UnknownReplyError on a reply it cannot read, and nothing more is written.
 *
 * `stamp` (24 [E7]) is the end of the purchase that stands, as the start was read with it: the row keeps it, so a later
 * run that falls back to the row (its start not read) stops the drip at that end, and the studio shows it. Null is a
 * purchase with no end, so the row's old end goes; "unknown" keeps the row's. A row that held no stamp has not had its
 * bytes taken, so a new one is left off, as touchStudent leaves it without room, and the page writes it on the next
 * visit (Claude 6's LEVE on #3369).
 */
// Exported for tests/drip-redate-keeps-stamp.test.ts only: the drip job never passes "unknown" today (its strict ledger
// throws instead), so that branch is held by a direct call (Claude 1's NIT on #5039).
export async function redateStudent(course: Course, email: string, start: number, nowSeconds: number, stamp: number | null | "unknown"): Promise<void> {
  const key = studentsKey(course.id);
  const field = emailKey(email);
  const raw = repliesFor(await redisPipeline([["HGET", key, field]]), 1)?.[0];
  if (raw === null) return;
  const row = studentTimes(raw);
  if (!row) throw new UnknownReplyError("a student's row whose start moved");
  if (row.s === start) return;
  await forgetEarlyDripMails(course, email, start, nowSeconds);
  const had = stampOf((JSON.parse(raw as string) as Partial<StudentRow>).x);
  const next = stamp === "unknown" ? had : stamp === null || had === null ? null : stampOf(stamp);
  // Only over the row read above: a student deleted meanwhile stays deleted, and one whose row changed is looked at again.
  const moved = JSON.stringify({ e: row.e || normaliseEmail(email), s: start, l: row.l, ...(next === null ? {} : { x: next }) });
  if ((await keepStudentRow(course.id, email, raw as string, moved, null)) !== true) throw new UnknownReplyError("a student's row whose start moved");
}

/**
 * When one student began a course and last came back to it, in seconds; null
 * when they never opened it. For the buyer's page in the studio
 * (lib/buyer-profile.ts): one command.
 */
export async function studentDates(courseId: string, email: string): Promise<{ since: number; lastSeen: number } | null> {
  if (!isRedisConfigured()) return null;
  const reply = repliesFor(await redisPipeline([["HGET", studentsKey(courseId), emailKey(email)]]), 1);
  // Null is a student never seen; anything but null or a kept row with whole times is unknown, never "never
  // opened" (CX-123 rule 24).
  if (!reply) throw new UnknownReplyError("a student's course dates");
  if (reply[0] === null) return null;
  const row = studentTimes(reply[0]);
  if (!row) throw new UnknownReplyError("a student's course dates");
  return { since: row.s, lastSeen: row.l };
}

/**
 * Whether `raw` is the row the course keeps for `email`: JSON with both times as whole seconds and that address. Any
 * other value is not this learner's record, read as unknown by whoever asks (lib/student-bulk.ts accessStates; Codex G
 * on #3035, CX-123 rule 24), never as a student.
 */
export function isStudentRowOf(raw: unknown, email: string): boolean {
  const row = studentTimes(raw);
  return row !== null && typeof row.e === "string" && normaliseEmail(row.e) === normaliseEmail(email);
}

/** A kept student row's address (as kept) and times, only when the row is JSON with both times as whole seconds; otherwise null. */
function studentTimes(raw: unknown): { e: unknown; s: number; l: number } | null {
  if (typeof raw !== "string") return null;
  let row: unknown;
  try {
    row = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const { e, s, l } = row as Partial<StudentRow>;
  return countOf(s) === null || countOf(l) === null ? null : { e, s: s as number, l: l as number };
}

/**
 * When each of these students last opened a course (seconds), 0 for one who
 * never did. One command for them all, for the member scores in the studio
 * (lib/member-health.ts).
 */
export async function lastSeenMany(courseId: string, emails: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (!emails.length || !isRedisConfigured()) return out;
  const rows = repliesFor(await redisPipeline([["HMGET", studentsKey(courseId), ...emails.map(emailKey)]]), 1)?.[0];
  // One value for each address, null for one never seen (0); a list of another length, or a value that is not a
  // kept row with whole times, is unknown, never "never seen" (CX-123 rule 24).
  if (!Array.isArray(rows) || rows.length !== emails.length) throw new UnknownReplyError("when students last opened a course");
  emails.forEach((email, i) => {
    if (rows[i] === null) return out.set(email, 0);
    const row = studentTimes(rows[i]);
    if (!row) throw new UnknownReplyError("when students last opened a course");
    out.set(email, row.l || row.s);
  });
  return out;
}

/**
 * The lessons one student marked done. An empty list is a student who marked
 * none; any other reply than one list of names is unknown, never "no lesson
 * done": it would refuse a finished student's certificate, show 0% and leave
 * the lessons out of the person's data copy (CX-123 rule 24).
 */
export async function doneLessons(courseId: string, email: string): Promise<Set<string>> {
  if (!isRedisConfigured()) return new Set();
  const names = stringList(repliesFor(await redisPipeline([["SMEMBERS", doneKey(courseId, email)]]), 1)?.[0]);
  if (!names) throw new UnknownReplyError("a student's lessons done");
  return new Set(names);
}

/** For a course page: the lessons done, or null when they could not be read just now, said as such on the page (rule 24). */
export async function doneLessonsOrUnknown(courseId: string, email: string): Promise<Set<string> | null> {
  try {
    return await doneLessons(courseId, email);
  } catch (error) {
    if (error instanceof UnknownReplyError) return null;
    throw error;
  }
}

/**
 * How far one person is in each of these courses, for their list of purchases
 * (560 [AS1]): the lessons done among the lessons each course has now, all in
 * one round trip. Each course asks only about its own lessons (SMISMEMBER),
 * so what comes back is one 0 or 1 a lesson, MAX_LESSONS at the most, however
 * many marks were kept for lessons since taken out. A course with no lessons
 * is left out: there is nothing to count. A reply that is not exactly one 0 or
 * 1 for each lesson asked is null for that course, said as "could not be
 * checked", never as 0 done (CX-123 rule 24).
 */
export async function lessonsDoneIn(courses: Course[], email: string): Promise<Map<string, { done: number; total: number } | null>> {
  const out = new Map<string, { done: number; total: number } | null>();
  const asked = courses.flatMap((course) => {
    const ids = lessonsInOrder(course).map(({ lesson }) => lesson.id);
    return ids.length ? [{ course, ids }] : [];
  });
  if (!asked.length || !isRedisConfigured()) return out;
  const rows = repliesFor(await redisPipeline(asked.map(({ course, ids }) => ["SMISMEMBER", doneKey(course.id, email), ...ids])), asked.length);
  asked.forEach(({ course, ids }, i) => {
    const flags = rows ? repliesFor(rows[i], ids.length) : null;
    if (!flags || flags.some((flag) => flag !== 0 && flag !== 1)) {
      out.set(course.id, null);
      return;
    }
    out.set(course.id, { done: flags.filter((flag) => flag === 1).length, total: ids.length });
  });
  return out;
}

/** Where lessons marked done are counted in the store's data room (lib/store-data.ts). */
const DONE_SLOT = (courseId: string) => `cd:${courseId}`;

/**
 * Marks a lesson done or not done. Done takes room in the store's data room
 * first (DataRoomError when it does not fit), unless `always`: what follows a
 * quiz passed or work handed in, which was taken already. With a `fence`
 * (lib/erasure-fence.ts), nothing is marked done for a student deleted from
 * the store in the last minutes or since the request began (#4435), and "erased"
 * is answered; what the mark took is given back, as it is when another request
 * marked the lesson first.
 */
export async function markLesson(courseId: string, email: string, lessonId: string, done: boolean, room: DataStore, always = false, fence: MembersFence | null = null): Promise<"erased" | "done"> {
  const bytes = dataBytes([lessonId], 1);
  if (done) {
    const [held] = await redisPipeline([["SISMEMBER", doneKey(courseId, email), lessonId]]);
    if (Number(held) === 1) return "done";
    if (always) await noteData(room, [{ slot: DONE_SLOT(courseId), bytes }]);
    else await needData(room, [{ slot: DONE_SLOT(courseId), bytes }]);
    const kept = await addUnlessErased(doneKey(courseId, email), lessonId, fence);
    if (kept !== "added") await giveData(room, [{ slot: DONE_SLOT(courseId), bytes }]);
    if (kept === "unread") throw new UnknownReplyError("when a student was deleted from the store");
    return kept === "erased" ? "erased" : "done";
  }
  const [removed] = await redisPipeline([["SREM", doneKey(courseId, email), lessonId]]);
  if (Number(removed) === 1) await giveData(room, [{ slot: DONE_SLOT(courseId), bytes }]);
  return "done";
}

/**
 * Where each of these addresses is in the course a product is: whether they
 * opened it, and whether every lesson it has now is marked done. For a
 * sequence's condition on a course (lib/flow-rules.ts): the course is read
 * once, and the whole batch in one round trip. Empty for a product that is
 * not a course.
 */
export async function courseProgress(store: Store, productId: string, emails: string[]): Promise<Map<string, { started: boolean; finished: boolean }>> {
  const out = new Map<string, { started: boolean; finished: boolean }>();
  if (!emails.length || !isRedisConfigured()) return out;
  const listing = await readListing(store, productId);
  const course = listing?.course ? await readCourse(listing.course.id) : null;
  if (!course) return out;
  const lessons = lessonsInOrder(course).map(({ lesson }) => lesson.id);
  const rows = repliesFor(
    await redisPipeline([["HMGET", studentsKey(course.id), ...emails.map(emailKey)], ...emails.map((email) => ["SMEMBERS", doneKey(course.id, email)])]),
    emails.length + 1,
  );
  // One row for each address (null for one who never opened the course) and one list of lessons done for each; any
  // other answer is unknown, never "not started" or "not finished": a workflow would send a student who finished the
  // "hasn't finished" email on a guess (CX-123 rule 24). Thrown, the workflow step is put back for a later run.
  const seen = rows ? repliesFor(rows[0], emails.length) : null;
  if (!rows || !seen) throw new UnknownReplyError("where students are in a course");
  emails.forEach((email, i) => {
    const row = seen[i];
    const names = stringList(rows[i + 1]);
    if ((row !== null && (typeof row !== "string" || !row)) || !names) throw new UnknownReplyError("where students are in a course");
    const done = new Set(names);
    out.set(email, {
      started: row !== null,
      finished: lessons.length > 0 && lessons.every((id) => done.has(id)),
    });
  });
  return out;
}

export type Student = {
  email: string;
  since: number;
  lastSeen: number;
  done: number;
  blocked: boolean;
  /** The end their purchase was stamped with, as last read by the gate (24 [E7]); absent for none or not known. */
  stamp?: number;
};

/**
 * Everyone who has opened the course, with how far they got; null when Redis
 * answered in a shape that cannot be read (rule 24), so a page never says
 * "nobody" and the drip schedule never acts on an unknown list of blocked
 * students. Only Redis's own empty answer is none; a row that is itself not
 * JSON is skipped, as before.
 */
export async function studentsOf(course: Course, limit = 500): Promise<{ students: Student[]; total: number } | null> {
  if (!isRedisConfigured()) return { students: [], total: 0 };
  const replies = repliesFor(
    await redisPipeline([
      ["HGETALL", studentsKey(course.id)],
      ["SMEMBERS", blockedKey(course.id)],
    ]),
    2,
  );
  if (!replies) return null;
  const [raw, blockedRaw] = replies;
  const rows: StudentRow[] = [];
  const pairs: [string, string][] = [];
  // HGETALL answers a flat list of strings (the REST client and lib/redis-memory.ts alike); anything else is unknown.
  const flat = stringList(raw);
  if (!flat || flat.length % 2 !== 0) return null;
  for (let i = 0; i + 1 < flat.length; i += 2) pairs.push([flat[i], flat[i + 1]]);
  const blockedList = stringList(blockedRaw);
  if (!blockedList) return null;
  for (const [, value] of pairs) {
    try {
      rows.push(JSON.parse(value) as StudentRow);
    } catch {}
  }
  rows.sort((a, b) => b.l - a.l);
  const shown = rows.slice(0, limit);
  const lessonIds = new Set(lessonsInOrder(course).map(({ lesson }) => lesson.id));
  const done = shown.length ? repliesFor(await redisPipeline(shown.map((row) => ["SMEMBERS", doneKey(course.id, row.e)])), shown.length) : [];
  if (!done) return null;
  const doneLists = done.map(stringList);
  if (doneLists.some((list) => list === null)) return null;
  const blocked = new Set(blockedList);
  return {
    total: rows.length,
    students: shown.map((row, i) => ({
      email: row.e,
      since: row.s,
      lastSeen: row.l,
      done: (doneLists[i] as string[]).filter((id) => lessonIds.has(id)).length,
      blocked: blocked.has(emailKey(row.e)),
      ...(stampOf(row.x) !== null ? { stamp: row.x } : {}),
    })),
  };
}

/**
 * One page of a course's students, for the API (lib/api-read.ts): about
 * `count` rows from `cursor`, in the order Redis keeps them, and how many
 * there are in all. What each marked done and whether each is blocked is read
 * only after `allow` said yes to the page's size (its rows, and how many are
 * blocked in all), so what that reading costs can be taken first; null when
 * it said no, with nothing more read. The blocked list is read whole up to
 * BLOCKED_READ_MAX, past it one question a student. Null too when the counts
 * did not come back: unknown is never read as small.
 */
export async function studentPage(
  course: Course,
  cursor: string,
  count: number,
  allow: (rows: number, blocked: number) => Promise<boolean>,
): Promise<{ students: Student[]; total: number; next: string } | null> {
  if (!isRedisConfigured()) return { students: [], total: 0, next: "0" };
  const [reply, total, blockedCount] = await redisPipeline([
    ["HSCAN", studentsKey(course.id), cursor, "COUNT", count],
    ["HLEN", studentsKey(course.id)],
    ["SCARD", blockedKey(course.id)],
  ]);
  const blockedAll = countOf(blockedCount);
  // HLEN and SCARD in their exact shape (CX-123 rule 24): an unknown number of students is never 0.
  const students = countOf(total);
  if (!Array.isArray(reply) || reply.length !== 2 || typeof reply[0] !== "string" || blockedAll === null || students === null) return null;
  // The page in its exact shape (Codex G on #2717, CX-123 rule 24): field and row in pairs, each row a kept one with
  // its address and whole times. A page of another shape is unknown, never fewer students.
  const flat = stringList(reply[1]);
  if (!flat || flat.length % 2 !== 0) return null;
  const rows: StudentRow[] = [];
  for (let i = 0; i < flat.length; i += 2) {
    const row = studentTimes(flat[i + 1]);
    if (!row || typeof row.e !== "string" || !row.e) return null;
    rows.push({ e: row.e, s: row.s, l: row.l });
  }
  // Accepted race: the blocked list can grow between SCARD and SMEMBERS and be read past what was paid for,
  // bounded by how fast the store blocks students.
  if (!(await allow(rows.length, blockedAll))) return null;
  const whole = blockedAll <= BLOCKED_READ_MAX;
  const blockedReads: (string | number)[][] =
    blockedAll === 0 ? [] : whole ? [["SMEMBERS", blockedKey(course.id)]] : rows.map((row) => ["SISMEMBER", blockedKey(course.id), emailKey(row.e)]);
  const reads = rows.length ? [...rows.map((row) => ["SMEMBERS", doneKey(course.id, row.e)]), ...blockedReads] : [];
  const replies = reads.length ? repliesFor(await redisPipeline(reads), reads.length) : [];
  if (!replies) return null;
  // Each done list a list of lesson ids, the blocked list a list of ids, each answer past it 0 or 1 (CX-123 rule 24):
  // an unknown one is never 0 lessons or "not blocked", it leaves the whole page unknown.
  const done = rows.map((_, i) => stringList(replies[i]));
  if (done.some((list) => list === null)) return null;
  // A page with no rows asked nothing more (Codex G, review 5793946540): nothing is waited on for it.
  const blockedList = rows.length && blockedAll > 0 && whole ? stringList(replies[rows.length]) : [];
  if (!blockedList) return null;
  const answers = blockedAll > 0 && !whole ? rows.map((_, i) => countOf(replies[rows.length + i])) : [];
  if (answers.some((n) => n === null || n > 1)) return null;
  const blockedSet = new Set(blockedList);
  const lessonIds = new Set(lessonsInOrder(course).map(({ lesson }) => lesson.id));
  return {
    total: students,
    next: reply[0],
    students: rows.map((row, i) => ({
      email: row.e,
      since: row.s,
      lastSeen: row.l,
      done: (done[i] as string[]).filter((id) => lessonIds.has(id)).length,
      blocked: blockedAll === 0 ? false : whole ? blockedSet.has(emailKey(row.e)) : answers[i] === 1,
    })),
  };
}

/** Takes a student off a course, or lets them back on. */
export async function setBlocked(store: Store, courseId: string, email: string, blocked: boolean): Promise<void> {
  await redisPipeline([
    [blocked ? "SADD" : "SREM", blockedKey(courseId), emailKey(email)],
    ["DEL", paidCacheKey(store, email)],
  ]);
}

// ------------------------------------------------------------ media

/** A link the browser can play or fetch straight from storage, for a while. */
export async function signedMedia(file: ProductFile, seconds: number): Promise<string | null> {
  try {
    // Played in the page, so not saved under a name: whichever store keeps it.
    const url = await fileUrl(file.pathname, seconds);
    if (!url) return null;
    await recordDelivery(file.pathname, file.bytes);
    return url;
  } catch (error) {
    console.error("signing a lesson video failed", error);
    return null;
  }
}

/**
 * What a lesson page shows for the lesson's video.
 *
 *   file       the file as it was uploaded, from the private store
 *   stream     the video service's player, in the video's own shape
 *   preparing  the service has the file and no size of it is ready yet
 *   failed     the service could make nothing of the file
 *   paused     the store has no plan an hour of video can be charged to, and
 *              has been watched for all the hours it may be this month
 */
export type LessonVideo =
  | { kind: "file"; src: string }
  | { kind: "stream"; src: string; width: number; height: number }
  | { kind: "preparing" }
  | { kind: "failed" }
  | { kind: "paused" }
  // A preview played free, paused with the store's other free copies (lib/serve-file.ts freeDeliveryPause),
  // whatever the plan: never told as the no-plan hours being used up.
  | { kind: "free_paused" };

/**
 * The video of a lesson, for somebody who may watch it; null when it cannot
 * be reached just now.
 *
 * One kept by the video service (lib/stream.ts) is framed with a token for
 * a few hours, and its store is put in line to have its watching measured
 * (lib/watch.ts): what a plan covers of video is the time it was watched,
 * by the service's own count, and never how often a page was opened. Any
 * other is the signed link it has always been.
 *
 * Stream playback requires a finite explicit monthly watched-time threshold,
 * including for paid plans. Missing, invalid or unreadable limits never mint
 * a player token. This meter does not bound provider bytes, replay or buffering.
 */
export async function lessonVideo(file: ProductFile, limit: number | null = null, window: string | null = calendarWindow().id, store?: Store, { free = false }: { free?: boolean } = {}): Promise<LessonVideo | null> {
  // The creator contract funds each new media admission before signing a URL or querying a player.
  if (store?.period?.funded === true && !(await reservePaidResourceWindow(store))) return null;
  if (!isStreamPath(file.pathname)) {
    // A preview played to somebody who does not hold the course is a free copy of the file: it pauses with the
    // store's other free downloads (lib/serve-file.ts), and a count that cannot be read signs nothing (rule 24).
    if (free) {
      const folder = folderFromPathname(file.pathname);
      const pause = folder ? await freeDeliveryPause(folder) : "open";
      if (pause === "over") return { kind: "free_paused" };
      if (pause === "unknown") return null;
    }
    const src = await signedMedia(file, VIDEO_URL_SECONDS);
    return src ? { kind: "file", src } : null;
  }
  try {
    const folder = folderFromPathname(file.pathname);
    // Counted in the store's window (lib/allowance-window.ts): none known, no player.
    if (limit === null || !Number.isSafeInteger(limit) || limit < 0 || !folder || !window) return null;
    const watched = await watchedForAdmission(folder, window);
    if (watched === null) return null;
    if (watched >= limit) return { kind: "paused" };
    const player = await playerFor(file.pathname);
    if (!player) return null;
    if (player.state === "failed") return { kind: "failed" };
    if (!player.src) return { kind: "preparing" };
    if (folder) await opened(folder);
    return { kind: "stream", src: player.src, width: player.width, height: player.height };
  } catch (error) {
    console.error("reading a lesson's video failed", error);
    return null;
  }
}

// ------------------------------------------------------------ emailed links

type LinkGrant = { e: string; k: string; h: string; p: string; t?: number };
const linkKey = (token: string) => `nl:learn:link:${sha(token)}`;
const opensKey = (token: string) => `nl:learn:link:${sha(token)}:opens`;

function displayName(name: string): string {
  return name.replace(/["\\<>\r\n]/g, "").trim().slice(0, 60) || "A store";
}

/** The From line of every email sent for a store's courses. */
export function courseSender(store: Store): string {
  return `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`;
}

/** A student's own address, as they gave it, by the key of it; null if they never opened the course. */
export async function studentEmail(courseId: string, key: string): Promise<string | null> {
  if (!isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["HGET", studentsKey(courseId), key]]);
  if (typeof raw !== "string") return null;
  try {
    const row = JSON.parse(raw) as StudentRow;
    return typeof row.e === "string" && row.e ? row.e : null;
  } catch {
    return null;
  }
}

function senderAddress(): string {
  const match = NIMBUS_FROM.match(/<([^>]+)>/);
  return (match ? match[1] : NIMBUS_FROM).trim();
}

async function within(key: string, limit: number): Promise<boolean> {
  // A count in any other shape is unknown (CX-123 rule 24): no course link is emailed on it.
  const count = windowCountOf(await redisPipeline(windowCount(key, RATE_WINDOW_SECONDS)));
  return count !== null && count <= limit;
}

export type LinkRequest = "sent" | "email" | "limited" | "error";

/**
 * Emails a way into the course, when the address bought it. "sent" either
 * way: only whoever reads the inbox learns whether it had.
 */
export async function requestCourseLink(input: {
  store: Store;
  product: Listing;
  email: string;
  ip: string;
  origin: string;
}): Promise<LinkRequest> {
  const startedAt = Date.now();
  const { store, product, ip, origin } = input;
  const raw = input.email.trim();
  if (!raw || raw.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(raw)) return "email";
  if (!isRedisConfigured() || !product.course) return "error";
  if (!(await within(`nl:learn:rate:ip:${sha(`${ip}|${store.handle}`).slice(0, 32)}`, IP_LIMIT))) return "limited";
  if (!(await within(`nl:learn:rate:addr:${emailKey(raw)}`, ADDRESS_LIMIT))) return "limited";
  // A global known refusal must not reveal course ownership or consume a link.
  // False is unknown; the original rights and final sender checks still apply.
  if (serviceMailKnownUnavailable()) return "error";

  const { paid, unknown } = await courseLedger(store, raw);
  // Stripe's answer could not be had whole (courseLedger): whether this address bought the course is unknown, so the
  // request is said as not sent, never "sent" with no link sent, which would leave a buyer who paid waiting for an
  // email that never comes. "error" for every address, whatever it bought, so it says nothing about who bought what.
  if (unknown) return "error";
  if (!paid.has(product.id)) return "sent";
  // Deleted from the store since it was asked for: said as to an address that holds nothing.
  return (await sendCourseLink(store, product, raw, origin, startedAt)) === false ? "error" : "sent";
}

/**
 * Sends the link itself. Also used when a buyer pays in another browser. "erased" when the address was deleted from
 * the store since the request began at `startedAt` (keepLink, lib/erasure-fence.ts): no link was kept, nothing sent.
 */
export async function sendCourseLink(store: Store, product: Listing, email: string, origin: string, startedAt = Date.now()): Promise<boolean | "erased"> {
  if (serviceMailKnownUnavailable()) return false;
  const token = randomBytes(32).toString("hex");
  const grant: LinkGrant = { e: normaliseEmail(email), k: storeKey(store), h: store.handle, p: product.id, t: startedAt };
  if (!(await keepLink(store, email, startedAt, linkKey(token), grant, LINK_SECONDS))) return "erased";
  const link = `${origin}/api/store/course/open?token=${token}`;
  // In the store's language (lib/buyer-words/courses.ts).
  const w = coursesWords(store.language);
  return sendEmail({ meter: { by: "store", store: store, kind: "transactional" },
    from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
    to: email,
    subject: w.courseSubject(product.title).slice(0, 200),
    text: [w.courseLead(product.title), "", link, "", w.courseDevice, "", w.courseHour, "", w.sentBy(store.name)].join("\n"),
  });
}

/** Spends one open of an emailed link, and says who and what it was for. */
export async function openCourseLink(token: string): Promise<LinkGrant | null> {
  if (!TOKEN_PATTERN.test(token) || !isRedisConfigured()) return null;
  const replies = await redisPipeline([["GET", linkKey(token)], ...windowCount(opensKey(token), LINK_SECONDS)]);
  const raw = repliesFor(replies, 3)?.[0];
  // The opens in their exact shape (CX-123 rule 24): an unknown count opens nothing.
  const opens = windowCountOf(replies, 1, 3);
  if (typeof raw !== "string" || opens === null || opens > MAX_LINK_OPENS) return null;
  try {
    const grant = JSON.parse(raw) as LinkGrant;
    return typeof grant.e === "string" && typeof grant.h === "string" && typeof grant.p === "string" ? grant : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------ drip emails

const DRIP_SET = "nl:courses:drip";
const dripMailKey = (courseId: string, email: string, moduleId: string) =>
  `nl:course:${courseId}:dripmail:${emailKey(email)}:${moduleId}`;
/**
 * The students of a course who paid for it again after their row's day (lib/purchase-email.ts, noteBoughtAgain), one
 * place each, so the drip job reads their start once, whatever is due under the row's day (Codex G on #3369): a
 * course bought again after a full refund and not opened since is found the run after the purchase, and nobody else
 * is read for it (Claude 7 on #3369). Kept until that read answers; deleted with the person.
 */
/**
 * What one drip read says of a student's start: the day the course page opens it from; "shut" when it does not open
 * it (refunded in full, taken off, ended); "row" when it was not read (the store's monthly figure spent, or Stripe
 * not answering) and the row's day is used, as the page and main's job do; "unknown" when the read could not even be
 * counted, and nothing is sent this run.
 */
/** What the page opens a course from, with the stamp of the purchase that stands (24 [E7]), read in the same ledger. */
type DripStart = { open: number; stamp: number | null | "unknown" } | "shut" | "row" | "unknown";

const againKey = (courseId: string) => `nl:course:${courseId}:again`;

/**
 * Notes, when a paid checkout is confirmed, that a student whose row holds an earlier day bought one of these courses
 * again, for the drip job to read their start. A student never seen has no row and nothing to move. Never throws.
 * True when it is known: written, or nothing to write. False when a reply does not read exactly (CX-123 rule 24):
 * the write may not have landed, so the caller (lib/purchase-email.ts, confirmOnce) keeps nothing as done and its
 * next pass notes it again; SADD and DEL repeat harmlessly (Codex G and Codex L on #3369).
 */
export async function noteBoughtAgain(store: Store, courseIds: string[], email: string, paidSeconds: number): Promise<boolean> {
  if (!isRedisConfigured() || !courseIds.length) return true;
  if (!Number.isFinite(paidSeconds)) return false;
  const field = emailKey(email);
  try {
    const rows = repliesFor(await redisPipeline(courseIds.map((id) => ["HGET", studentsKey(id), field])), courseIds.length);
    if (!rows || rows.some((raw) => raw !== null && typeof raw !== "string")) return false;
    const again = courseIds.filter((_, i) => {
      const raw = rows[i];
      if (typeof raw !== "string") return false;
      const row = studentTimes(raw);
      return row !== null && row.s < Math.floor(paidSeconds);
    });
    if (!again.length) return true;
    // The buyer's kept answer is let go with it, so the drip job's read asks Stripe and sees this purchase.
    const commands = [...again.map((id) => ["SADD", againKey(id), field]), ["DEL", paidCacheKey(store, email)]];
    const written = repliesFor(await redisPipeline(commands), commands.length);
    return written !== null && written.every((reply) => reply === 0 || reply === 1);
  } catch (error) {
    console.error("noting a course bought again failed", error);
    return false;
  }
}

/** Remembers that this course opens modules over time, for the daily job. */
export async function registerDrip(store: Store, product: Listing, course: Course): Promise<void> {
  const member = `${course.id}|${store.handle}|${product.id}`;
  const drips = course.modules.some((m) => m.dripDays > 0);
  await redisPipeline([[drips ? "SADD" : "SREM", DRIP_SET, member]]);
}

/**
 * Tells each student when a module opens for them. Once per student and
 * unit, and only for modules that opened in the last three days, so a
 * course that gains a drip module does not email about months gone by.
 */
export async function sendDripEmails(
  load: (handle: string) => Promise<Store | null>,
  loadCourse: (id: string) => Promise<Course | null>,
  origin: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<{ sent: number; courses: number }> {
  const counts = { sent: 0, courses: 0 };
  if (!isRedisConfigured()) return counts;
  const [raw] = await redisPipeline([["SMEMBERS", DRIP_SET]]);
  const members = Array.isArray(raw) ? (raw as string[]) : [];
  for (const member of members) {
    const [courseId, handle, productId] = member.split("|");
    const store = await load(handle);
    const product = store ? await readListing(store, productId) : null;
    const course = product?.course?.id === courseId ? await loadCourse(courseId) : null;
    if (!store || !product || !course) {
      await redisPipeline([["SREM", DRIP_SET, member]]);
      continue;
    }
    const dripping = course.modules.filter((m) => m.dripDays > 0 && m.lessons.length > 0);
    if (dripping.length === 0) continue;
    const read = await studentsOf(course, 5000);
    if (!read) {
      // Unknown, not none: this course waits for the next run, which reads it again.
      console.error("reading a course's students for its drip emails failed", course.id);
      continue;
    }
    counts.courses += 1;
    const { students } = read;
    const within = (at: number) => at <= nowSeconds && at >= nowSeconds - 3 * 86_400;
    // The students who paid for it again after their row's day (noteBoughtAgain): one SMEMBERS, read exactly; unknown
    // looks at nobody this run, and the next run asks again.
    const againRead = repliesFor(await redisPipeline([["SMEMBERS", againKey(course.id)]]), 1)?.[0];
    const boughtAgain = new Set(Array.isArray(againRead) && againRead.every((m) => typeof m === "string") ? (againRead as string[]) : []);
    if (againRead !== undefined && !Array.isArray(againRead)) console.error("reading a course's students who bought it again failed", course.id);
    // One student's start, read from the store's monthly figure: what the page opens the course from, undefined
    // when it does not open it, null when it cannot be counted or read (nothing is sent, the next run asks again).
    const startOf = async (email: string): Promise<DripStart> => {
      const units = dripStartUnits(idsOfKind(store, "course").length);
      const taken = await takeDripStartUnits(store, units, nowSeconds * 1000);
      if (taken === "unknown") {
        console.error("a drip run's start read could not be counted; not read this run", course.id);
        return "unknown";
      }
      // Past the store's monthly figure for these reads: the row's day, as main's job sends from it, never a read
      // more (Claude 1 and Codex L on #3369).
      if (taken !== "taken") return "row";
      return courseLedger(store, email, "strict").then(
        (ledger) => {
          const at = ledger.paid.get(product.id);
          return at === undefined ? "shut" : { open: at, stamp: ledger.ends.get(product.id) ?? null };
        },
        // Stripe did not answer: the row's day, as main's job sends from it without asking Stripe (Claude 7 on
        // #3369). The course page itself now says "couldn't check your access" meanwhile (main's 12b0b37b30).
        // A database reply of another shape (UnknownReplyError, CX-123 rule 24) stays unknown: nothing is sent this run.
        (error: unknown): DripStart => {
          console.error("reading a student's course start for its drip emails failed", error);
          return error instanceof UnknownReplyError ? "unknown" : "row";
        },
      );
    };
    for (const student of students) {
      if (student.blocked) continue;
      // What the course page opens this course from (courseLedger), read once for a student with a module to announce.
      let start: DripStart | null = null;
      let since = student.since;
      // The end the gate holds for this student (24 [E7]): the stamp of the purchase that stands, read with the start
      // when it was read this run (a course bought again carries its own), else the row's; no email for a module that
      // opens once their access ended, and none on a stamp that did not read (rule 24).
      const endFrom = (from: number): number | null | "unknown" => {
        const stamp = typeof start === "object" && start !== null ? start.stamp : student.stamp;
        if (stamp === undefined || stamp === null) return null;
        if (stamp === "unknown") return "unknown";
        return stampedAccessEnd(course, stamp, from);
      };
      // Kept ends that did not read (rule 24): no drip email for this student on a guess; the next run reads again.
      if (endFrom(since) === "unknown") continue;
      const field = emailKey(student.email);
      if (boughtAgain.has(field)) {
        // Bought again after the row's day: the start is read now, whatever is due under the row's day.
        start = await startOf(student.email);
        let settled = start === "shut";
        if (typeof start === "object" && start.open !== since) {
          const at = start.open;
          const moved = await redateStudent(course, student.email, at, nowSeconds, start.stamp).then(() => true, (error: unknown) => (console.error("moving a student's course start failed", error), false));
          if (moved) since = at;
          else start = "unknown";
          settled = moved;
        } else if (typeof start === "object") settled = true;
        // Answered (open from a day, or not open at all): forgotten. Not read: kept, and the next run reads it again.
        if (settled) await redisPipeline([["SREM", againKey(course.id), field]]);
      }
      for (let i = 0; i < dripping.length; i += 1) {
        const unit = dripping[i];
        const at = opensAt(course, unit, since);
        if (!within(at)) continue;
        const end = endFrom(since);
        if (end === "unknown") break;
        if (end !== null && at >= end) continue;
        // Sent only on a mark that is ours (lib/claim-mark.ts, CX-123 rule 24): "taken" is an email already sent.
        // "unknown" sends nothing this pass and lets go of the mark if it holds our own value (it may have landed;
        // nothing was sent on it), so a later pass tries again (Claude 2 on #3276).
        const mark = dripMailKey(course.id, student.email, unit.id);
        const value = claimValue();
        const claimed = await claimMark(mark, 400 * 86_400, value);
        if (claimed === "unknown") {
          console.error("a drip email's mark could not be confirmed; not sent this run", course.id, unit.id);
          await releaseMark(mark, value);
        }
        if (claimed !== "ours") continue;
        // Taken from the store's monthly figure for these reads (lib/drip-start.ts, dripMonthUnits in its allowance
        // window), before the read, never from its public requests.
        if (start === null) start = await startOf(student.email);
        if (start === "unknown") {
          await releaseMark(mark, value);
          continue;
        }
        // Not open to them: nothing is sent, and the mark is kept, so this module is never read for them again (it is
        // forgotten with the row's day if they buy the course again: forgetEarlyDripMails).
        if (start === "shut") continue;
        // The start read may carry the stamp of a purchase bought again (24 [E7]): its end decides, read again here.
        const endNow = endFrom(start === "row" ? since : start.open);
        if (endNow === "unknown" || (endNow !== null && at >= endNow)) {
          await releaseMark(mark, value);
          continue;
        }
        const stands = start === "row" ? since : start.open;
        if (stands !== since) {
          // The row held another day than the page's (a course bought again after a full refund): it takes the
          // page's, forgetting what went early, and this student's modules are looked at again from it.
          const moved = await redateStudent(course, student.email, stands, nowSeconds, typeof start === "object" ? start.stamp : "unknown").then(() => true, (error: unknown) => (console.error("moving a student's course start failed", error), false));
          await releaseMark(mark, value);
          if (!moved) {
            start = "unknown";
            continue;
          }
          since = stands;
          i = -1;
          continue;
        }
        const ok = await sendDripEmail(store, product, unit, student.email, origin);
        if (ok) counts.sent += 1;
        // Not sent: its own mark let go (compare-and-delete, never another's; never throws, so the pass goes on), and
        // a later pass sends it; a mark that cannot be let go stays. Not yet told apart (Claude 2 on #3276, finding
        // 2, open): sendEmail's false is also an SES answer lost after the POST, which a later pass may send again.
        else await releaseMark(mark, value);
      }
    }
  }
  return counts;
}

async function sendDripEmail(store: Store, product: Listing, unit: CourseModule, email: string, origin: string): Promise<boolean> {
  // In the store's language (lib/buyer-words/courses.ts); the button it
  // names is the course page's own.
  const w = coursesWords(store.language);
  return sendEmail({ meter: { by: "store", store: store, kind: "email" },
    from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
    to: email,
    subject: w.dripSubject(product.title, unit.title).slice(0, 200),
    text: [
      w.dripLead(unit.title, product.title, unit.lessons.length),
      "",
      `${origin}/@${store.handle}/course/${product.id}`,
      "",
      w.dripHow(w.sendLink),
      "",
      w.dripSentBy(store.name),
    ].join("\n"),
  });
}

// ------------------------------------------------------------ deleting a person

/**
 * Deletes one person from this store's courses (lib/person-erasure.ts): the
 * courses written down for them on a thanks page, Stripe's answer kept for
 * ten minutes, each course's record of when they began and came back, the
 * lessons they marked done, the drip emails sent them, and every browser
 * pass let in with their address. What they paid for stays on the
 * creator's Stripe account, so a buyer who comes back proves it again by
 * the emailed link, as on any new device.
 */
export async function forgetLearnerPerson(
  store: Store,
  rawEmail: string,
  courses: { courseId: string; moduleIds: string[] }[],
): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const email = normaliseEmail(rawEmail);
  // The passes in their exact shape (CX-123 rules 24 and 28): read as none, their records would stay after the person.
  const held = stringList(repliesFor(await redisPipeline([["SMEMBERS", passesKey(store, email)]]), 1)?.[0]);
  if (held === null) throw new UnknownReplyError("the passes of a person being deleted");
  const passes = held.filter((h) => /^[0-9a-f]{64}$/.test(h));
  const keys = [
    ledgerKey(store, email),
    paidCacheKey(store, email),
    passesKey(store, email),
    ...passes.map((hash) => `nl:learn:pass:${hash}`),
    ...courses.flatMap((c) => [doneKey(c.courseId, email), ...c.moduleIds.map((m) => dripMailKey(c.courseId, email, m))]),
  ];
  const commands: (string | number)[][] = [["DEL", ...keys], ...courses.map((c) => ["HDEL", studentsKey(c.courseId), emailKey(email)])];
  const replies = repliesFor(await redisPipeline(commands), commands.length);
  // One whole count for each DEL and HDEL (CX-123 rule 24): never 0 removed on another shape; thrown, so the
  // erasure says this part did not finish (lib/person-erasure.ts).
  const counts = replies?.map(countOf);
  if (!counts || counts.some((n) => n === null)) throw new UnknownReplyError("the deletion of a person's course records");
  // Their place among the students who bought a course again (againKey), read exactly the same way.
  const again = courses.map((c) => ["SREM", againKey(c.courseId), emailKey(email)]);
  const left = again.length ? repliesFor(await redisPipeline(again), again.length)?.map(countOf) : [];
  if (!left || left.some((n) => n === null)) throw new UnknownReplyError("the deletion of a person's course records");
  return [...(counts as number[]), ...(left as number[])].reduce((sum, n) => sum + n, 0);
}
