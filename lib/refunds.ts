/**
 * What a refund takes back, decided in one place.
 *
 * A buyer who is refunded in full has been given their money back, and what
 * they bought closes for them the same way everywhere Marktmorgen hands it over:
 *
 *   - the download on the thanks page, and the emailed link to it, stop
 *     working on the next request (lib/store-checkout.ts, readOrder, which
 *     reads the payment from Stripe every time);
 *   - the list of purchases leaves it off (lib/buyer-orders.ts);
 *   - the course closes within ten minutes, the time Stripe's answer about a
 *     student is kept (lib/learn.ts);
 *   - the community closes within five, for the same reason
 *     (lib/community-access.ts);
 *   - a license key given for it is marked revoked by the five-minute job,
 *     which reads the refunds made on the creator's account
 *     (lib/licence-keys.ts, revokeRefunded), so the creator's own software
 *     hears "revoked" from the public check.
 *
 * The rule is the same for all of them: the payment was refunded in full,
 * as Stripe says on the charge, or the bank took it back for good, a dispute
 * Stripe closed as lost (queue 388 [TB14], F38; audit MM-SA-18). A buyer who
 * won a chargeback has their money back exactly as a refunded one has, so
 * the same doors close, after the same delays as above (the jobs that revoke
 * keys, end call meetings and mark reviews read the disputes closed since
 * their last run, as they read refunds). A dispute still open (needs_response,
 * under_review, the warning_ stages) or won by the creator closes nothing:
 * only one whose money went back does: "lost", or "prevented" when the
 * dispute's own balance transactions withdrew the money and did not
 * reinstate it (resolved by a refund before a chargeback); a prevention the
 * network blocked moved nothing and left the money with the creator, and the
 * legacy "charge_refunded" is left to the refund reads, at the amount the
 * charge gave back (disputeMoney, lib/dispute-statuses.ts; the siblings of
 * #3318; Claude 2's money review of #3323). A partial refund keeps access, because the
 * creator chose to keep part of the price, and the buyer keeps what it paid
 * for. A lost dispute closes whatever its amount: Stripe says a dispute's
 * amount is "usually the amount of the charge, but it can differ (usually
 * because of currency fluctuation or because only part of the order is
 * disputed)" (API reference, the Dispute object's `amount`, version
 * 2026-09-30, read 4 November 2026), and nothing on the dispute or the
 * charge tells the two apart. Reading a lost dispute for less than the
 * charge as partial would leave a buyer whose bank took the whole payment
 * back through an exchange rate with everything (inbox C4-9); no tolerance
 * is invented, so a lost dispute is read as the whole payment taken back.
 * The owner confirmed this rule on 4 November 2026 (inbox C4-13): a dispute
 * closed as lost closes the whole order, whatever its amount, because the
 * bank gave the money back to the buyer and Stripe does not say which part
 * of the order was disputed.
 *
 * On the current API Stripe does not send a charge's dispute with it, so
 * refundedInFull() alone sees refunds only. Disputes are seen only through
 * disputeLost() and what is built on it: givenBack(), keptUnlessLost(),
 * purchaseRefunded(), and the jobs' lostDisputesSince(), which the jobs that
 * take back gifts (lib/gifts.ts) and pre-orders already handed over
 * (lib/preorders.ts, revokeRefundedPreorders) read too (queue 388 [TB14],
 * 5 November 2026), as does the job that takes back group places
 * (lib/group-buy.ts, revokeRefundedGroups, since the owner's decision 18 of
 * 9 November 2026), and a booking's own row in lib/calls.ts, which asks
 * Stripe with keptUnlessLost() for a charge marked disputed (callOrLost, at
 * most DISPUTE_READS_PER_READING a reading). A payment added in one click after checkout is its own payment and
 * is judged on its own; a product ticked at checkout is part of the
 * checkout's payment and goes with it.
 *
 * What a refund cannot take back: a file already saved, and a product
 * delivered as a link to somewhere else — once the buyer has the address,
 * only the creator can close it there.
 */
import { disputeMoney, disputeMoneyFields } from "@/lib/dispute-statuses";
import { StripeBodyTooLarge, StripeError, onAccount } from "@/lib/stripe-account";
import { redisPipeline } from "@/lib/redis";

type ChargeLike = {
  id?: unknown;
  refunded?: unknown;
  amount?: unknown;
  amount_refunded?: unknown;
  disputed?: unknown;
  /**
   * Never sent by Stripe on the current API, and not expandable: written
   * here only by lostDisputesSince() from a lost dispute it read, so
   * refundedInFull() on a charge Stripe sent says nothing about disputes.
   */
  dispute?: unknown;
};

/** A dispute on this charge whose money went back, as lostDisputesSince() writes it on the charge: the whole payment taken back, whatever its amount (above). */
function lostOnCharge(charge: ChargeLike): boolean {
  return charge.disputed === true && disputeMoney(charge.dispute) === "returned";
}

function chargeRefunded(charge: ChargeLike): boolean {
  if (charge.refunded === true) return true;
  if (lostOnCharge(charge)) return true;
  const amount = typeof charge.amount === "number" ? charge.amount : 0;
  const back = typeof charge.amount_refunded === "number" ? charge.amount_refunded : 0;
  return amount > 0 && back >= amount;
}

/** The charge of a PaymentIntent read with its latest charge expanded, or a Charge itself. */
function chargeOf(payment: unknown): ChargeLike | null {
  if (!payment || typeof payment !== "object") return null;
  const value = payment as { object?: unknown; latest_charge?: unknown } & ChargeLike;
  if (value.object === "charge") return value;
  const charge = value.latest_charge;
  return charge && typeof charge === "object" ? (charge as ChargeLike) : null;
}

/**
 * Whether Stripe says this payment was refunded in full. On a charge Stripe
 * sent this is refunds only; a lost dispute is seen here only on a row
 * lostDisputesSince() built. Doors use givenBack() or purchaseRefunded().
 *
 * Takes a PaymentIntent read with its latest charge expanded, or a Charge
 * itself. Anything Stripe did not expand, or did not send, counts as not
 * refunded: only Stripe saying so closes a door.
 */
export function refundedInFull(payment: unknown): boolean {
  const charge = chargeOf(payment);
  return charge ? chargeRefunded(charge) : false;
}

const CHARGE_ID = /^(ch|py)_[A-Za-z0-9]{6,255}$/;

/**
 * Every status Stripe gives a refund (the Refund object in Stripe's API
 * reference); a dispute is read by disputeMoney (lib/dispute-statuses.ts),
 * from its status and, when prevented, the money it moved. A reading that
 * decides from one accepts only these (Codex Q on #2724; CX-123 rule 24): a
 * status missing, of another type or not among them, or a prevented dispute
 * whose balance transactions cannot be read, is unknown, never "not lost" or "not
 * refunded", so the job keeps its place and its anchor and reads it again.
 */
const REFUND_STATUSES = new Set(["pending", "requires_action", "succeeded", "failed", "canceled"]);

/** A time Stripe sends: whole seconds. */
const secondsKnown = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/**
 * One row of GET /refunds read with `expand[]=data.charge`, in its exact
 * shape: its id and time, a status Stripe gives a refund, its payment as an
 * id or nothing, and its charge expanded with whether it was refunded, or
 * nothing. A row of any other shape is unknown (Codex Q, review 5794657228):
 * the jobs that read refunds (lib/gifts.ts, lib/preorders.ts) leave their
 * anchor where it was rather than move it past money that may have gone back.
 */
export function refundRowKnown(row: unknown): boolean {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const refund = row as Record<string, unknown>;
  if (typeof refund.id !== "string" || !refund.id || !secondsKnown(refund.created)) return false;
  if (typeof refund.status !== "string" || !REFUND_STATUSES.has(refund.status)) return false;
  if (refund.payment_intent !== null && (typeof refund.payment_intent !== "string" || !refund.payment_intent)) return false;
  if (refund.charge === null) return true;
  return !!refund.charge && typeof refund.charge === "object" && !Array.isArray(refund.charge) && typeof (refund.charge as { refunded?: unknown }).refunded === "boolean";
}

/**
 * One charge.dispute.closed event in its exact shape: its id and time, and
 * its dispute with a status Stripe gives one, its payment as an id, the
 * payment itself with its id (never empty), or nothing, and, when its money
 * went back (disputeMoney: a prevented one is read by the money it moved),
 * its charge's id.
 * Anything else is unknown (Codex Q, review 5794657228): never passed over
 * as a dispute not lost.
 */
function closingKnown(event: unknown): boolean {
  if (!event || typeof event !== "object" || Array.isArray(event)) return false;
  const closed = event as Record<string, unknown>;
  if (typeof closed.id !== "string" || !closed.id || !secondsKnown(closed.created)) return false;
  const data = closed.data;
  const dispute = data && typeof data === "object" ? (data as { object?: unknown }).object : null;
  if (!dispute || typeof dispute !== "object" || Array.isArray(dispute)) return false;
  const { payment_intent: payment, charge } = dispute as Record<string, unknown>;
  const money = disputeMoney(dispute);
  if (money === "unknown") return false;
  // An id that names a payment, as text or on the expanded payment, or null: an empty id names none (Codex Q, review 5794829222).
  const paymentKnown = payment === null || (typeof payment === "string" && !!payment) || (!!payment && typeof payment === "object" && !Array.isArray(payment) && typeof (payment as { id?: unknown }).id === "string" && !!(payment as { id: string }).id);
  if (!paymentKnown) return false;
  return money !== "returned" || CHARGE_ID.test(idOf(charge));
}

/** One GET of the creator's Stripe account, as a refund question reads it. */
export type RefundRead = (path: string) => Promise<Record<string, unknown>>;

/** The most one refund question may read (lib/community-access.ts): calls, and bytes of each answer. */
export type RefundReadLimits = { calls: number; maxBytes: number };

/**
 * A refund question read past its ceiling (RefundReadLimits): more calls than it may make, or an answer heavier than
 * it may read. Its answer is not known, never "not refunded" and never "refunded": the callers that read a refund
 * leniently (keptUnlessLost, purchaseRefunded) let this one through instead of taking it as "kept".
 */
export class RefundReadCapped extends Error {
  constructor(what: string) {
    super(`a refund question read past its ceiling: ${what}`);
    this.name = "RefundReadCapped";
  }
}

const plainRead = (account: string): RefundRead => (path) => onAccount("GET", account, path);

/**
 * The reads of one refund question, inside `limits`: at most `limits.calls` calls, every answer read up to
 * `limits.maxBytes` (lib/stripe-account.ts); one past either throws RefundReadCapped before it is made, or as it streams
 * in. Without `limits`, every read as before.
 */
export function refundReader(account: string, limits?: RefundReadLimits): RefundRead {
  if (!limits) return plainRead(account);
  let left = limits.calls;
  return async (path) => {
    if (left <= 0) throw new RefundReadCapped("more calls than it may make");
    left -= 1;
    return onAccount("GET", account, path, undefined, undefined, undefined, undefined, limits.maxBytes).catch((error: unknown) => {
      if (error instanceof StripeBodyTooLarge) throw new RefundReadCapped("an answer heavier than it may read");
      throw error;
    });
  };
}

/**
 * Whether the bank took this payment back from the creator for good: a
 * dispute on its charge that Stripe has closed with the money given back
 * (lost, or prevented and resolved: disputeMoney), whatever its amount
 * (the owner's rule of 4 November 2026; the header says why). Takes what
 * refundedInFull() takes. Stripe marks a disputed charge with `disputed` but
 * no longer sends the dispute with it, and nothing can expand it, so only
 * for a charge marked disputed (rare) is Stripe asked for that charge's
 * disputes: a door reading an undisputed payment makes no extra request.
 * A charge not expanded, or not marked, counts as not lost, as with refunds.
 * Throws when Stripe cannot be asked, and when its answer is not this
 * charge's own list (rule 30): a reply that is not a list, a row that is not
 * a dispute object or a row naming another charge or none, whatever else
 * the list holds; and, only when no lost row of its own decides, a prevented
 * row whose money cannot be read or a list not said to be whole. Not paged,
 * so no request is
 * added: a charge with more disputes than one page holds reads as unknown.
 * Throws too when a dispute listed cannot be read (a status Stripe does not
 * give, or a prevented one whose balance transactions cannot be read) and
 * none gave the money back (rule 24: unknown is never "not lost").
 * With a `read` of refundReader(), RefundReadCapped past its ceiling.
 */
export async function disputeLost(account: string, payment: unknown, read: RefundRead = plainRead(account)): Promise<boolean> {
  const charge = chargeOf(payment);
  if (!charge || charge.disputed !== true) return false;
  if (lostOnCharge(charge)) return true;
  const id = typeof charge.id === "string" ? charge.id : "";
  if (!CHARGE_ID.test(id)) return false;
  const listed: unknown = await read(`/disputes?${new URLSearchParams({ charge: id, limit: "10" })}`);
  // Rule 30: only this charge's own rows, in a list, decide; anything else throws, as Stripe not answering does.
  if (listed === null || typeof listed !== "object" || !Array.isArray((listed as { data?: unknown }).data)) throw new Error("this charge's disputes could not be read");
  const rows = (listed as { data: unknown[] }).data;
  for (const row of rows) {
    if (row === null || typeof row !== "object" || Array.isArray(row)) throw new Error("a dispute listed for this charge could not be read");
    // Another charge's lost dispute, or one naming none, would close the doors on a buyer who paid.
    if (idOf((row as { charge?: unknown }).charge) !== id) throw new Error("Stripe listed another charge's dispute");
  }
  // One of its own that gave the money back (lost, or prevented with it returned) is lost whatever else there is; one
  // whose money cannot be read is unknown; "not lost" only from a list that says, exactly, there is no more.
  const money = rows.map(disputeMoney);
  if (money.includes("returned")) return true;
  if (money.includes("unknown")) throw new Error("a dispute listed for this charge cannot be read: where its money went is unknown");
  if ((listed as { has_more?: unknown }).has_more !== false) throw new Error("this charge's disputes were not read whole");
  return false;
}

/**
 * disputeLost() for a door that lets in: a dispute Stripe could not be asked
 * about counts as not lost, as a plan's first payment does in
 * purchaseRefunded(). The money is with the buyer either way, keeping access
 * a moment longer costs next to nothing and the next read corrects it, while
 * closing on a failed read would lock paying buyers out whenever Stripe is
 * slow.
 */
export async function keptUnlessLost(account: string, payment: unknown, read?: RefundRead): Promise<boolean> {
  try {
    return await disputeLost(account, payment, read);
  } catch (error) {
    // Past its ceiling the answer is not known: never taken as "not lost".
    if (error instanceof RefundReadCapped) throw error;
    console.error("reading a payment's dispute failed", error);
    return false;
  }
}

/** Refunded in full, or lost to a dispute: given back either way. Throws when Stripe cannot be asked. */
export async function givenBack(account: string | null | undefined, payment: unknown, read?: RefundRead): Promise<boolean> {
  if (refundedInFull(payment)) return true;
  return account ? disputeLost(account, payment, read) : false;
}

/**
 * A payment given back, as the jobs that take things back read them: a
 * refund from /refunds (its charge expanded), or a dispute closed as lost,
 * read by lostDisputesSince() in the same shape. `id` is what the job keeps
 * as read (re_… or the evt_… of the closing).
 */
export type GivenBackRow = Record<string, unknown>;

/** Whether one row of a job's reading takes its sale back: a full refund going through, or a dispute whose money went back. */
export function rowGivesBack(row: GivenBackRow): boolean {
  if (row.object === "dispute") return disputeMoney(row) === "returned" && refundedInFull(row.charge);
  if (row.status !== "succeeded" && row.status !== "pending") return false;
  return refundedInFull(row.charge);
}

/**
 * The most pages of closing events one job's run reads for one store: each
 * a GET /events of up to 100, every five minutes, by the seven jobs that
 * take things back (lib/licence-keys.ts, lib/call-meetings.ts,
 * lib/review-proof.ts, lib/gifts.ts, lib/preorders.ts, lib/group-buy.ts,
 * lib/certificate-refunds.ts). No other call: the dispute in the event says
 * all a row needs.
 */
export const LOST_DISPUTE_PAGES = 3;

/**
 * The disputes on the creator's account that Stripe closed with the money
 * given back (lost, or prevented and resolved: disputeMoney) since
 * (each the whole order taken back, whatever its amount: the owner's rule of
 * 4 November 2026, in the header)
 * `since` (seconds), read from the closing events, which Stripe keeps thirty
 * days: each as a row rowGivesBack() takes, `id` the event's, `created` the
 * time it closed, `payment_intent` the payment it took back, `charge` the
 * charge's id marked lost. `complete` is false when there were more than the
 * pages read, or the job's `deadline` (milliseconds) came first, so the
 * caller keeps its place and reads them again next time. Throws when Stripe
 * cannot be asked; the jobs use lostDisputesOrRetry().
 */
/**
 * Where a job left off in a store's closing events when there were more than
 * it may read in one run (review of #2129, inbox C4-15 (3)(c)): Stripe lists
 * them newest first, so without this a store with more lost disputes in the
 * window than LOST_DISPUTE_PAGES pages would read the same newest pages every
 * run and its job's place would never move. Kept with the `since` it was read
 * from, so a cursor of another window is never followed; 30 days, the time
 * Stripe keeps the events.
 */
export const lostCursorKey = (job: string, id: string) => `nl:lostdispute:cursor:${job}:${id}`;
const CURSOR_SECONDS = 30 * 86_400;

/**
 * What lostDisputesSince() read: its rows, whether it reached the end, the
 * newest closing of the whole sweep, whether it went on from a place kept
 * by an earlier run, and `commit`, which keeps the place for the next run.
 */
export type LostRead = { rows: GivenBackRow[]; complete: boolean; newest: number; resumed: boolean; commit: () => Promise<void> };

/**
 * Keeps a job's place in the lost disputes only when every row it read was
 * handled, that is, is in the job's set of rows already read (one SMISMEMBER):
 * a row passed over for the run's lookups, its time or an error leaves the
 * place where it was, and the next run reads it again. True when kept.
 */
export async function confirmLostRead(read: LostRead, seenKey: string): Promise<boolean> {
  const ids = read.rows.map((row) => row.id).filter((id): id is string => typeof id === "string");
  if (ids.length) {
    const [flags] = await redisPipeline([["SMISMEMBER", seenKey, ...ids]]);
    if (!Array.isArray(flags) || flags.length !== ids.length || flags.some((flag) => Number(flag) !== 1)) return false;
  }
  await read.commit();
  return true;
}

/** An event's id, as Stripe gives it: what a kept place must be, and what a page that promises more must end on. */
const EVENT_ID = /^evt_[A-Za-z0-9]{6,255}$/;

/** The cursor of this window, and the newest closing the sweep has seen so far (0 when there is none). */
async function readCursor(key: string | undefined, since: number): Promise<{ after: string; newest: number }> {
  if (!key) return { after: "", newest: 0 };
  const [value] = await redisPipeline([["GET", key]]);
  if (typeof value !== "string") return { after: "", newest: 0 };
  const [at, id, top] = value.split("|");
  const newest = Number(top);
  return at === String(since) && EVENT_ID.test(id ?? "") && Number.isSafeInteger(newest) && newest >= 0
    ? { after: id as string, newest }
    : { after: "", newest: 0 };
}

export async function lostDisputesSince(
  account: string,
  since: number,
  deadline = Number.POSITIVE_INFINITY,
  pages = LOST_DISPUTE_PAGES,
  cursor?: string,
): Promise<LostRead> {
  const found: GivenBackRow[] = [];
  const window = Math.max(0, Math.floor(since));
  // Older pages a run before could not reach come first; the newest ones were handled then (each job keeps what it has read).
  const kept = await readCursor(cursor, window);
  let after = kept.after;
  let newest = kept.newest;
  // `newest`: the latest closing of the whole sweep, so a job that reaches the end moves its place past every page it read,
  // not only past this run's older ones (which would read the same newest pages again, run after run).
  // Nothing is written here (review of #2158, inbox C4-24): the job confirms the place with confirmLostRead() only once
  // it has handled every row read, so a row skipped for its lookups, its time or an error is read again next run.
  const leave = (complete: boolean, stopped = false): LostRead => {
    // Stopped at a page that leads no further or does not read: the place this run came to is kept, and the one it
    // started from is let go, so the next run starts from the newest and never stands at that page for good.
    const stuck = stopped && after === kept.after;
    const place: (string | number)[] | null = !cursor ? null : complete || stuck || !after ? ["DEL", cursor] : ["SET", cursor, `${window}|${after}|${newest}`, "EX", CURSOR_SECONDS];
    return {
      rows: found,
      complete,
      newest,
      resumed: kept.after !== "",
      commit: async () => {
        if (place) await redisPipeline([place]);
      },
    };
  };
  for (let page = 0; page < Math.min(pages, LOST_DISPUTE_PAGES); page += 1) {
    if (Date.now() >= deadline) return leave(false);
    const query = new URLSearchParams({ type: "charge.dispute.closed", limit: "100", "created[gte]": String(Math.max(0, Math.floor(since))) });
    if (after) query.set("starting_after", after);
    let listed: Record<string, unknown> | null;
    try {
      listed = await onAccount("GET", account, `/events?${query}`);
    } catch (error) {
      // Stripe has no such event to go on from (it keeps one for 30 days), which its answer names, as the parameter or by
      // its id: the same as a page that leads no further. Anything else (no answer, a limit, access taken away, another
      // resource missing, a request refused for another reason) says nothing of the place, and is thrown as before.
      const refused = after && error instanceof StripeError && (error.status === 400 || error.status === 404) && error.code === "resource_missing";
      if (refused && (error.param === "starting_after" || String(error.stripeMessage).includes(after))) return leave(false, true);
      throw error;
    }
    // The page in its exact shape (Codex Q on #2724; CX-123 rule 24): a list, a has_more, and each event as
    // closingKnown() reads it, with every field that decides whether it was lost. Anything else is unknown, never
    // an empty page or a dispute not lost that completes the read: the read stops here as incomplete, so
    // nothing past this page is taken for read, and the caller keeps its anchor.
    if (!listed || !Array.isArray(listed.data) || typeof listed.has_more !== "boolean") return leave(false, true);
    const page = listed.data as unknown[];
    const latest = Math.floor(Date.now() / 1000) + 300;
    if (!page.every((event) => closingKnown(event) && (event as { created: number }).created <= latest)) return leave(false, true);
    const events = page as Record<string, unknown>[];
    for (const event of events) {
      const dispute = (event.data as { object: Record<string, unknown> }).object;
      if (disputeMoney(dispute) !== "returned") continue;
      const chargeId = idOf(dispute.charge);
      const created = event.created as number;
      newest = Math.max(newest, created);
      // What decided it travels with the row and the charge it writes (status and the balance transactions' money),
      // so rowGivesBack() and refundedInFull() read it as this did (Claude 2's money review of #3323).
      found.push({
        object: "dispute",
        id: event.id,
        ...disputeMoneyFields(dispute),
        created,
        payment_intent: idOf(dispute.payment_intent) || null,
        charge: { object: "charge", id: chargeId, disputed: true, dispute: disputeMoneyFields(dispute) },
      });
    }
    if (listed.has_more !== true) return leave(true);
    // More is promised: it is read on from this page's last event. An empty page, one with no usable id, or one that
    // ends where it began gives no place to go on from, so the end was not reached (#4740): the caller keeps its
    // anchor, instead of a lost dispute behind it being passed over.
    const last = events[events.length - 1]?.id;
    if (typeof last !== "string" || !EVENT_ID.test(last) || last === after) return leave(false, true);
    after = last;
  }
  return leave(false);
}

/**
 * lostDisputesSince() for the jobs that also read refunds: a failed read
 * (a restricted key without Events, a rate limit, a timeout) gives no rows
 * and `complete` false, so the job still handles its refunds and keeps its
 * place to read the disputes again next run. Stripe keeps events thirty
 * days: a job down longer than that misses lost disputes (not refunds).
 */
export async function lostDisputesOrRetry(
  account: string,
  since: number,
  deadline = Number.POSITIVE_INFINITY,
  cursor?: string,
): Promise<LostRead> {
  try {
    return await lostDisputesSince(account, since, deadline, LOST_DISPUTE_PAGES, cursor);
  } catch (error) {
    console.error("reading the disputes closed as lost failed", error);
    return { rows: [], complete: false, newest: 0, resumed: false, commit: async () => {} };
  }
}

type SessionLike = {
  mode?: unknown;
  invoice?: unknown;
  payment_intent?: unknown;
  metadata?: Record<string, string> | null | unknown;
};

const INVOICE_ID = /^in_[A-Za-z0-9]{8,255}$/;
const INTENT_ID = /^pi_[A-Za-z0-9]{8,255}$/;

const idOf = (value: unknown): string =>
  typeof value === "string"
    ? value
    : value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string"
      ? ((value as { id: string }).id)
      : "";

/**
 * Rule 30 (the same reading as lib/closing-refunds.ts, Claude 6's money review of #3097): a Stripe reply decides only
 * when it is the object asked for. Null-safe, so a 200 whose JSON body is null, a string or a number is not it either.
 */
const isOwnReply = (reply: unknown, id: string): boolean =>
  reply !== null && typeof reply === "object" && Object.hasOwn(reply, "id") && (reply as { id?: unknown }).id === id;

/**
 * The invoice-payment statuses that prove a row was not paid: Stripe documents an invoice payment's status as one of
 * "open", "paid" or "canceled" (https://docs.stripe.com/api/invoice-payment/object). Anything else is unknown,
 * including a missing, null or undocumented one.
 */
const KNOWN_UNPAID: ReadonlySet<unknown> = new Set(["open", "canceled"]);

/**
 * Whether a payment plan's purchase was given back in full: a plan runs as a
 * subscription, so its checkout carries no payment of its own, and the one
 * that counts is its first invoice's. Read from Stripe; any answer it does
 * not give counts as not refunded, as everywhere else. So does an answer that
 * is not the object asked for (rule 30): another invoice's reply or one with
 * no id, another invoice's listed payment, a paid payment whose intent does
 * not read, a listed payment whose status is not one Stripe documents, a list of payments not said to be whole, and another payment's
 * reply or charge would judge this purchase by someone else's money or by part
 * of its own, and close the doors on a buyer who paid. Each throws, and the
 * purchase reads as not refunded until Stripe answers for it.
 */
async function planRefundedInFull(account: string, session: SessionLike, get: RefundRead): Promise<boolean> {
  const meta = (session.metadata ?? {}) as Record<string, unknown>;
  if (session.mode !== "subscription" || meta.kind !== "plan") return false;
  const invoice =
    typeof session.invoice === "string" ? session.invoice : (session.invoice as { id?: unknown } | null)?.id;
  if (typeof invoice !== "string" || !INVOICE_ID.test(invoice)) return false;
  try {
    // Whichever way this account's API version names it: on the invoice
    // itself (older versions), or as the invoice's payments (newer ones).
    const read: unknown = await get(`/invoices/${encodeURIComponent(invoice)}`);
    if (!isOwnReply(read, invoice)) throw new Error("Stripe answered for another invoice");
    const intents: string[] = [];
    const direct = idOf((read as { payment_intent?: unknown }).payment_intent);
    if (INTENT_ID.test(direct)) intents.push(direct);
    else {
      const listed: unknown = await get(`/invoice_payments?${new URLSearchParams({ invoice, limit: "10" })}`);
      if (listed === null || typeof listed !== "object" || !Array.isArray((listed as { data?: unknown }).data)) throw new Error("this invoice's payments could not be read");
      for (const row of (listed as { data: unknown[] }).data) {
        if (row === null || typeof row !== "object" || Array.isArray(row)) throw new Error("a payment listed for this invoice could not be read");
        if (Object.hasOwn(row, "invoice") && idOf((row as { invoice?: unknown }).invoice) !== invoice) throw new Error("Stripe listed another invoice's payment");
        const status = (row as { status?: unknown }).status;
        // Only "paid" decides paid and only a documented unpaid status decides not paid (the same reading as
        // lib/closing-refunds.ts): a second payment whose status does not read may be money kept, so the first
        // charge alone cannot say "all of it given back" (#4432).
        if (status !== "paid") {
          if (!KNOWN_UNPAID.has(status)) throw new Error("a payment of this invoice has a status that does not read as paid or not paid");
          continue;
        }
        const payment = (row as { payment?: unknown }).payment;
        const pi = idOf(payment && typeof payment === "object" ? (payment as { payment_intent?: unknown }).payment_intent : undefined);
        // A paid payment whose intent does not read is not "paid by nothing": the others alone cannot say "all of it".
        if (!INTENT_ID.test(pi)) throw new Error("a paid payment of this invoice names no payment intent that reads");
        intents.push(pi);
      }
      // "All of it given back" only from a whole list: one that says, exactly, that there is no more.
      if ((listed as { has_more?: unknown }).has_more !== false) throw new Error("this invoice's payments were not read whole");
    }
    if (!intents.length) return false;
    const checked = await Promise.all(
      intents.map(async (intent) => {
        const pi: unknown = await get(`/payment_intents/${encodeURIComponent(intent)}?expand[]=latest_charge`);
        // Only this payment's own reply, and its own charge, say whether it was given back.
        if (!isOwnReply(pi, intent)) throw new Error("Stripe answered for another payment");
        const charge = (pi as { latest_charge?: unknown }).latest_charge;
        if (charge && typeof charge === "object" && Object.hasOwn(charge, "payment_intent") && idOf((charge as { payment_intent?: unknown }).payment_intent) !== intent) {
          throw new Error("Stripe answered with another payment's charge");
        }
        return givenBack(account, pi, get);
      }),
    );
    return checked.every(Boolean);
  } catch (error) {
    // Past its ceiling the answer is not known: never taken as "not refunded".
    if (error instanceof RefundReadCapped) throw error;
    console.error("reading a payment plan's first payment failed", error);
    return false;
  }
}

/**
 * Whether a checkout's purchase was given back in full: its payment, or for a
 * payment plan its first invoice's, refunded in full or lost to a dispute.
 * The one rule for every door. A plan's later instalments, refunded or lost,
 * close nothing here, as before.
 */
export async function purchaseRefunded(account: string | null | undefined, session: SessionLike, limits?: RefundReadLimits): Promise<boolean> {
  if (refundedInFull(session.payment_intent)) return true;
  if (!account) return false;
  // One ceiling for the whole question, when given (lib/community-access.ts): past it RefundReadCapped is thrown.
  const read = refundReader(account, limits);
  // As for a plan's first payment below: what Stripe did not answer closes nothing.
  if (await keptUnlessLost(account, session.payment_intent, read)) return true;
  return planRefundedInFull(account, session, read);
}
