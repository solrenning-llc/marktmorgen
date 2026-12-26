/**
 * Turning invited creators' payments into credit on a plan, once a day.
 *
 * This app receives no events from Stripe, so it asks, the way every other
 * sweep here does (app/api/cron/plans). Two steps:
 *
 *   1. Earn. For every invited store, the paid invoices of the customer it
 *      pays us from are read. Each one paid at least INVITE_HOLD_DAYS ago —
 *      past the window in which our Refund Policy gives the money back — earns
 *      whoever invited it INVITE_SHARE_PERCENT of what was actually paid,
 *      less anything refunded, credited back or taken back by a dispute; one whose dispute is not decided
 *      yet waits until it is. The first one that earns
 *      also earns the invited creator INVITE_BONUS_CENTS on their own plan.
 *      An account that had paid us before it was invited earns nothing: it
 *      was not brought to us.
 *   2. Put on the plan. Every credit earned and not yet at Stripe becomes a
 *      credit on the customer balance of the store it is for — Stripe's own
 *      account credit, which it takes off that customer's next invoices on
 *      its own, until it is used up. A store that has not started paying us
 *      yet keeps its credit here until it does.
 *
 * Nothing is ever credited twice. An invoice is written down here the moment
 * it is read, with SET NX. And before a credit is sent to Stripe, the
 * customer's balance history is read for one already carrying that credit's
 * id, so even a credit that reached Stripe and then failed to be written
 * down here is found and not sent again. The request itself carries the
 * credit's id as its idempotency key as well.
 *
 * Checked against Stripe's API reference (30 September 2026): a negative
 * `amount` on /v1/customers/{id}/balance_transactions is a credit; it applies
 * to the customer's next finalized invoices; an invoice's paid amount already
 * leaves out any credit used on it, so credit is never earned on credit;
 * an invoice's subscription and payments sit under `parent` and `payments`
 * from 2025 on, which is why the version is pinned here.
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { claimMark } from "@/lib/claim-mark";
import { isBillingConfigured, onPlatformAt } from "@/lib/billing";
import { type Store, storeForEmail } from "@/lib/store";
import { storeForIdExactly } from "@/lib/store-exact";
import {
  ALL_KEY,
  type Credit,
  OWED_KEY,
  byKey,
  creditKey,
  mineKey,
  parseBy,
  parseCredit,
} from "@/lib/creator-invites";
import { INVITE_HOLD_DAYS, inviteShare, readInviteTerms } from "@/lib/creator-invite-rules";
import { DISPUTE_SETTLED, disputeTakes } from "@/lib/retained-revenue";

export const INVITE_STRIPE_VERSION = "2026-08-26.dahlia";

const CURSOR_KEY = "nl:ref:cursor";
const CUSTOMER_PATTERN = /^cus_[A-Za-z0-9]{6,64}$/;
const INVOICE_PATTERN = /^in_[A-Za-z0-9]{6,64}$/;
const CURRENCY_PATTERN = /^[a-z]{3}$/;

type Invoice = {
  id?: unknown;
  customer?: unknown;
  status?: unknown;
  amount_paid?: unknown;
  post_payment_credit_notes_amount?: unknown;
  currency?: unknown;
  created?: unknown;
  status_transitions?: { paid_at?: unknown } | null;
  parent?: { type?: unknown } | null;
  payments?: { object?: unknown; has_more?: unknown; data?: { payment?: { type?: unknown; payment_intent?: unknown; charge?: unknown } | null }[] } | null;
};

/**
 * A paid invoice as `paidInvoices` lets it through: every field that sets money, the "paid before the invite" mark,
 * or a share's day and currency in its exact shape (Claude 2's money review of #3221).
 */
type PaidInvoice = Invoice & {
  id: string;
  amount_paid: number;
  post_payment_credit_notes_amount: number;
  currency: string;
  created: number;
  status_transitions: { paid_at: number };
  parent: { type?: unknown } | null;
};

/** A whole number Stripe can send for an amount or a time, at least `min`. */
const whole = (v: unknown, min: number): v is number => typeof v === "number" && Number.isSafeInteger(v) && v >= min;

/**
 * Whether one row of `customer`'s paid-invoice list reads exactly; anything else is unknown, never 0, "usd" or "no
 * plan". An invoice of another customer is not one of these: it would credit the wrong referral, or mark the invited
 * creator as one who paid before (#4716).
 */
function isPaidInvoice(row: unknown, customer: string): row is PaidInvoice {
  if (!row || typeof row !== "object" || Array.isArray(row)) return false;
  const inv = row as Invoice;
  const transitions = inv.status_transitions as unknown;
  const parent = inv.parent as unknown;
  return typeof inv.id === "string" && INVOICE_PATTERN.test(inv.id) && inv.customer === customer && inv.status === "paid"
    && whole(inv.amount_paid, 0) && whole(inv.post_payment_credit_notes_amount, 0) && whole(inv.created, 1)
    && !!transitions && typeof transitions === "object" && !Array.isArray(transitions)
    && whole((transitions as { paid_at?: unknown }).paid_at, 1)
    && typeof inv.currency === "string" && CURRENCY_PATTERN.test(inv.currency)
    && (parent === null || (typeof parent === "object" && !Array.isArray(parent)));
}

export type InviteCounts = { invited: number; earned: number; added: number; failed: number; complete: boolean };

/** The customer a store's credit goes on: its own, or its account's first store's. */
async function customerFor(store: Store): Promise<string | null> {
  if (store.stripeCustomerId && CUSTOMER_PATTERN.test(store.stripeCustomerId)) return store.stripeCustomerId;
  if (!store.extra) return null;
  const first = await storeForEmail(store.email);
  return first?.stripeCustomerId && CUSTOMER_PATTERN.test(first.stripeCustomerId) ? first.stripeCustomerId : null;
}

/**
 * What was given back on one invoice's payments: the refunds' whole, each refund that took money back, by its id, and
 * the ids of those that took none (failed, canceled). `disputed` is what its disputes took for good, and `open` that
 * one of them is not decided yet.
 */
type Refunded = { total: number; by: Map<string, number>; unmade: Set<string>; disputed: number; open: boolean };

/**
 * The disputes of one payment, added to what was given back on its invoice, each counted once. An invoice stays `paid`
 * after its charge is disputed, so its refunds alone do not say what the platform kept (#4514). Read exactly, as the
 * refunds are: a dispute of another payment or in another currency, one listed twice and not the same, a state not
 * known here, or a prevented one whose own money does not read, is unknown, so nothing is written on this invoice.
 */
async function addDisputes(out: Refunded, type: string, ref: string, currency: unknown, counted: Map<string, string>): Promise<void> {
  const list = await onPlatformAt(INVITE_STRIPE_VERSION, "GET", `/disputes?${new URLSearchParams({ limit: "100", [type]: ref })}`);
  const rows = list && list.object === "list" && list.has_more === false && Array.isArray(list.data) && list.data.length <= 100 ? list.data : null;
  if (!rows) throw new UnknownReplyError("invite credits: the disputes of a payment");
  for (const row of rows as unknown[]) {
    const dispute = row && typeof row === "object" && !Array.isArray(row) ? (row as Record<string, unknown>) : {};
    const { object, id, amount, status, charge, payment_intent: intent } = dispute;
    if (object !== "dispute" || typeof id !== "string" || !id || dispute[type] !== ref || dispute.currency !== currency || !whole(amount, 0)) {
      throw new UnknownReplyError("invite credits: a dispute of this payment");
    }
    const takes = disputeTakes(dispute);
    if (takes === null) throw new UnknownReplyError("invite credits: what a dispute took");
    const said = JSON.stringify([amount, status, takes, charge, intent]);
    const before = counted.get(id);
    if (before === said) continue;
    if (before !== undefined) throw new UnknownReplyError("invite credits: a dispute listed twice, not the same");
    counted.set(id, said);
    // Not decided: the bank may still give the money back, or an inquiry may still become a dispute.
    if (!DISPUTE_SETTLED.has(status as string)) out.open = true;
    else if (takes) out.disputed += amount;
  }
}

/**
 * What was given back on one invoice's payments: refunds made or on their way, each counted once. A refund of another
 * payment, in another currency, or listed twice with two amounts, states or payments says nothing sure about this
 * invoice, so the store fails this run and no credit is written (#4718).
 */
async function refundedOn(invoice: Invoice): Promise<Refunded> {
  const out: Refunded = { total: 0, by: new Map(), unmade: new Set(), disputed: 0, open: false };
  const counted = new Map<string, string>();
  const disputes = new Map<string, string>();
  // The invoice's own payments read whole first (Revisor 1 and Codex C2 on #2722): Stripe's list with every row, each
  // a payment of a known shape. Missing, cut short or odd is not "no payment": the store fails this run.
  const payments = invoice.payments as unknown;
  const list = payments && typeof payments === "object" ? (payments as { object?: unknown; data?: unknown; has_more?: unknown }) : null;
  if (!list || list.object !== "list" || list.has_more !== false || !Array.isArray(list.data) || list.data.length > 100) {
    throw new UnknownReplyError("invite credits: the payments of an invoice");
  }
  for (const row of list.data as { payment?: { type?: unknown; payment_intent?: unknown; charge?: unknown } | null }[]) {
    // Only a payment whose refunds can be read (Codex C2 on #2722): a payment intent or a charge, naming its own
    // reference. A payment record (paid outside Stripe's charges), a type not known here or a type without its own
    // reference has no refund list to read, so its refunds are unknown, not none: the store fails this run.
    const payment = row && typeof row === "object" && row.payment && typeof row.payment === "object" ? row.payment : null;
    const type = payment?.type;
    const ref = type === "payment_intent" ? payment?.payment_intent : type === "charge" ? payment?.charge : undefined;
    if (typeof ref !== "string" || !ref) throw new UnknownReplyError("invite credits: a payment of an invoice");
    const query = new URLSearchParams({ limit: "100" });
    query.set(type as string, ref);
    const list = await onPlatformAt(INVITE_STRIPE_VERSION, "GET", `/refunds?${query}`);
    // Read exactly (Codex C2 on #2722): a whole list, at most the hundred asked for, each refund with a whole
    // non-negative amount and a status in words. Anything else is not "no refund": the store fails this run and no
    // credit is written (earnFrom lets the error through).
    const rows = list && list.object === "list" && list.has_more === false && Array.isArray(list.data) && list.data.length <= 100 ? list.data : null;
    if (!rows) throw new UnknownReplyError("invite credits: the refunds of a payment");
    for (const refund of rows as unknown[]) {
      if (!refund || typeof refund !== "object") throw new UnknownReplyError("invite credits: a refund");
      const { object, id, amount, status, currency, charge, payment_intent: intent, [type as string]: of } = refund as Record<string, unknown>;
      if (object !== "refund" || typeof id !== "string" || !id || of !== ref || currency !== invoice.currency) throw new UnknownReplyError("invite credits: a refund of this payment");
      if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0 || typeof status !== "string") {
        throw new UnknownReplyError("invite credits: a refund");
      }
      // The same refund, met through its charge and through its payment intent, says the same of both.
      const said = JSON.stringify([amount, status, charge, intent]);
      const before = counted.get(id);
      if (before === said) continue;
      if (before !== undefined) throw new UnknownReplyError("invite credits: a refund listed twice, not the same");
      counted.set(id, said);
      // Only Stripe's known refund states are read (issue #4424): succeeded, pending and requires_action took or are
      // taking the money back; failed and canceled did not. Any other status does not tell whether the money went
      // back, so it is unknown, not "no refund": the store fails this run and no credit is written.
      if (status === "succeeded" || status === "pending" || status === "requires_action") {
        out.total += amount;
        out.by.set(id, amount);
      } else if (status === "failed" || status === "canceled") out.unmade.add(id);
      else throw new UnknownReplyError("invite credits: a refund status");
    }
    await addDisputes(out, type as string, ref, invoice.currency, disputes);
  }
  return out;
}

/**
 * How much of an invoice's credit notes is money its refunds already gave
 * back (#4463). A credit note issued after the payment may carry a refund, and
 * Stripe then counts the same money twice: in the invoice's
 * `post_payment_credit_notes_amount` and among the payment's refunds. It is
 * matched by the refund's own id, so a note put on the balance or paid back
 * outside Stripe still comes off beside any refund. Asked only when there are
 * both. The notes must be this invoice's, read whole, and add up to the figure
 * the invoice gives, no note may claim more than its own amount, and no refund
 * may be claimed for more than it is; otherwise the two cannot be told apart,
 * the store fails this run and this invoice's credit waits (those of its other
 * invoices do not). A note may name only a refund listed for the payment. A note's refund that took
 * nothing back (failed, canceled) may have been made again with no note: that
 * is so when what no note claims is exactly as much, and with any other amount
 * beside it the two cannot be told apart either.
 */
async function refundedByNotes(invoice: PaidInvoice, refunded: Refunded): Promise<number> {
  if (!invoice.post_payment_credit_notes_amount || !refunded.total) return 0;
  const list = await onPlatformAt(INVITE_STRIPE_VERSION, "GET", `/credit_notes?${new URLSearchParams({ invoice: invoice.id, limit: "100" })}`);
  const rows = list && list.object === "list" && list.has_more === false && Array.isArray(list.data) && list.data.length <= 100 ? list.data : null;
  if (!rows) throw new UnknownReplyError("invite credits: the credit notes of an invoice");
  let noted = 0;
  const claimed = new Map<string, number>();
  const seen = new Set<string>();
  for (const row of rows as unknown[]) {
    const note = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
    const { id, status, post_payment_amount: amount, refunds } = note;
    if (typeof id !== "string" || !id || seen.has(id) || note.invoice !== invoice.id || note.currency !== invoice.currency || !whole(amount, 0) || !Array.isArray(refunds)) {
      throw new UnknownReplyError("invite credits: a credit note of this invoice");
    }
    seen.add(id);
    if (status === "void") continue;
    if (status !== "issued") throw new UnknownReplyError("invite credits: a credit note's status");
    noted += amount;
    let own = 0;
    for (const part of refunds as unknown[]) {
      const { type, refund, amount_refunded: back } = part && typeof part === "object" ? (part as Record<string, unknown>) : {};
      // Given back on a payment record, outside the refunds read above: the note alone says it.
      if (type === "payment_record_refund") continue;
      if ((type !== "refund" && type !== null && type !== undefined) || typeof refund !== "string" || !refund || !whole(back, 0)) throw new UnknownReplyError("invite credits: a credit note's refund");
      claimed.set(refund, (claimed.get(refund) ?? 0) + back);
      own += back;
    }
    if (own > amount) throw new UnknownReplyError("invite credits: a credit note's refunds are more than the note");
  }
  let both = 0;
  let unmade = 0;
  for (const [refund, back] of claimed) {
    const given = refunded.by.get(refund);
    if (given === undefined) {
      // Named by the note and not among this invoice's refunds at all: nothing says it took no money.
      if (!refunded.unmade.has(refund)) throw new UnknownReplyError("invite credits: a credit note's refund is not among the payment's");
      unmade += back;
      continue;
    }
    if (back > given) throw new UnknownReplyError("invite credits: a credit note's refund is more than the refund");
    both += back;
  }
  // What the notes say was given back and was not, beside money given back that no note names.
  const beside = refunded.total - both;
  if (unmade && beside) {
    if (beside !== unmade) throw new UnknownReplyError("invite credits: a credit note's refund took nothing back, beside another refund");
    both += beside;
  }
  if (noted !== invoice.post_payment_credit_notes_amount || both > noted) throw new UnknownReplyError("invite credits: the credit notes do not add up to the invoice's");
  return both;
}

/**
 * What one invoice earns: the amount paid, less refunds and credit notes
 * issued after it was paid, of which the share is taken; what is in both
 * (`both`, #4463) comes off once. Exported for the tests, which feed it
 * Stripe-shaped invoices. Only an invoice already read exactly
 * (`isPaidInvoice`) reaches it, so no amount is guessed here.
 */
export function paidOn(invoice: Pick<PaidInvoice, "amount_paid" | "post_payment_credit_notes_amount">, refunded: number, both = 0): number {
  return Math.max(0, invoice.amount_paid - invoice.post_payment_credit_notes_amount - refunded + both);
}

/**
 * Puts credits already written, and still owed, back on the lists they are paid from: their inviter's credits and
 * the owed set. Both are sets, so a credit listed already is unchanged. The invited store's own bonus is relisted
 * with them, since it was listed by the same write. One read and one write for all of them (Claude 4 on #2722).
 * Throws UnknownReplyError when it cannot be sure (Codex N on #2722): the read not answered exactly, a credit
 * written before that does not read back whole, or the write not answered exactly. The run then counts the store as
 * failed and not complete, and pays nothing on what it could not read; the next run tries again.
 *
 * The bonus may be absent: it is written only with a paid invoice. When it is absent and a share of this store's
 * paid invoice is already written (more than 0 cents, so the invoice paid), the run that wrote that share did not
 * finish the bonus (its claim was unknown, Claude 5 on #2722), so it is written here, once for good, with the same
 * claim (SET NX, ours only on OK or this record read back) and at the first such invoice's time; an unknown claim
 * throws as above. Returns how many bonuses it wrote (0 or 1).
 */
async function relist(ids: string[], sid: string, bonusCents: number): Promise<number> {
  if (!ids.length) return 0;
  const bonusId = `bonus_${sid}`;
  const keys = [...ids, bonusId].map((id) => creditKey(id));
  const read = repliesFor(await redisPipeline(keys.map((key) => ["GET", key])), keys.length);
  if (!read) throw new UnknownReplyError("relisting invite credits: the read");
  const writes: (string | number)[][] = [];
  let bonusAbsent = false;
  let firstPaid: Credit | null = null;
  read.forEach((raw, i) => {
    const bonus = i === ids.length;
    if (bonus && raw === null) {
      bonusAbsent = true;
      return;
    }
    const credit = parseCredit(raw);
    if (credit?.id !== (bonus ? bonusId : ids[i])) throw new UnknownReplyError(`relisting invite credits: ${bonus ? "the bonus" : ids[i]} does not read back`);
    // The ids come oldest first, so the first share that earned is the first paid invoice's.
    if (!bonus && !firstPaid && credit.kind === "share" && credit.from === sid && credit.cents > 0) firstPaid = credit;
    if (credit.state === "owed" && credit.cents > 0) writes.push(["ZADD", mineKey(credit.to), credit.at, credit.id], ["SADD", OWED_KEY, credit.id]);
  });
  let made = 0;
  const paidShare = firstPaid as Credit | null;
  if (bonusAbsent && paidShare && bonusCents > 0) {
    const bonus: Credit = { id: bonusId, kind: "bonus", to: sid, from: sid, cents: bonusCents, cur: paidShare.cur, at: paidShare.at, state: "owed" };
    const claimed = await claimMark(creditKey(bonusId), null, JSON.stringify(bonus));
    if (claimed === "unknown") throw new UnknownReplyError("relisting invite credits: the bonus claim");
    // Taken: written meanwhile by another run, which lists it; the next run relists it if that run did not.
    if (claimed === "ours") {
      writes.push(["ZADD", mineKey(sid), bonus.at, bonusId], ["SADD", OWED_KEY, bonusId]);
      made = 1;
    }
  }
  if (!writes.length) return made;
  const wrote = repliesFor(await redisPipeline(writes), writes.length);
  if (!wrote || wrote.some((reply) => countOf(reply) === null)) throw new UnknownReplyError("relisting invite credits: the write");
  return made;
}

/** The most pages of a customer's paid invoices read; a list longer than that is not known whole. */
const INVOICE_PAGES = 10;

/**
 * Every paid invoice of a customer, newest first, read exactly (CX-123 rule 24; Claude 6's audit, B1): each page
 * Stripe's list, `has_more` true or false, at most the hundred asked for, each row an invoice of this customer, with
 * its own id and paid, and every field that sets the money in its exact shape (`isPaidInvoice`, Claude 2 on #3221): the amount paid
 * and the credit notes after it whole and not negative, the creation and payment times whole and positive, the
 * currency three lowercase letters, `parent` an object or null. The older pages are read to the end, since they hold
 * the payment that shows a store paid us before it was invited. Anything else, a page that says there is more but has
 * no rows, or a list still going on after the last page read, is not "these are all": it throws UnknownReplyError, so
 * the store fails this run, earns nothing, is not marked, and the next run reads again. The bound is accepted (Claude
 * 2 on #3221): a customer with more than INVOICE_PAGES pages of paid invoices fails the run every day and is never
 * credited until someone handles it.
 */
async function paidInvoices(customer: string): Promise<PaidInvoice[]> {
  const invoices: PaidInvoice[] = [];
  let after = "";
  for (let page = 0; page < INVOICE_PAGES; page += 1) {
    const query = new URLSearchParams({ customer, status: "paid", limit: "100" });
    query.append("expand[]", "data.payments");
    if (after) query.set("starting_after", after);
    const list = await onPlatformAt(INVITE_STRIPE_VERSION, "GET", `/invoices?${query}`);
    const rows = list && list.object === "list" && typeof list.has_more === "boolean" && Array.isArray(list.data) && list.data.length <= 100
      ? (list.data as unknown[])
      : null;
    if (!rows) throw new UnknownReplyError("invite credits: a customer's paid invoices");
    for (const row of rows) {
      if (!isPaidInvoice(row, customer)) throw new UnknownReplyError("invite credits: a paid invoice");
      invoices.push(row);
    }
    if (list.has_more === false) return invoices;
    if (!rows.length) throw new UnknownReplyError("invite credits: a customer's paid invoices");
    after = invoices[invoices.length - 1].id;
  }
  throw new UnknownReplyError("invite credits: more paid invoices than read");
}

/** Step 1 for one invited store. Returns how many credits it wrote. */
async function earnFrom(sid: string, nowSeconds: number): Promise<number> {
  // Read exactly (CX-123 rule 24, audit round 7): only an exact null is "not invited"; another shape fails the store
  // this run, so the run is not complete.
  const byRead = repliesFor(await redisPipeline([["GET", byKey(sid)]]), 1);
  if (!byRead || (byRead[0] !== null && typeof byRead[0] !== "string")) throw new UnknownReplyError("invite credits: who invited a store");
  const by = parseBy(byRead[0]);
  if (!by || by.back) return 0;
  const terms = readInviteTerms(by.terms);
  if (!terms) return 0;
  const found = await storeForIdExactly(sid);
  if (found === "unknown") throw new UnknownReplyError("invite credits: an invited store");
  if (found === "none") return 0;
  const store = found;
  const customer = await customerFor(store);
  if (!customer) return 0;

  const invoices = await paidInvoices(customer);

  // Paid us before the invite: not brought to us by anyone. Decided only on every paid invoice, read whole above.
  if (invoices.some((inv) => inv.amount_paid > 0 && inv.created < by.at)) {
    await redisPipeline([["SET", byKey(sid), JSON.stringify({ ...by, back: true })]]);
    return 0;
  }

  const ripe = nowSeconds - INVITE_HOLD_DAYS * 86_400;
  let wrote = 0;
  // Oldest first, so the first payment is the one that earns the new
  // creator's own credit.
  const ordered = invoices
    .filter((inv) => inv.parent?.type === "subscription_details")
    .filter((inv) => inv.status_transitions.paid_at <= ripe)
    .sort((a, b) => a.status_transitions.paid_at - b.status_transitions.paid_at);
  if (!ordered.length) return 0;

  // Read exactly (CX-123 rule 24, L9): one reply per invoice, each 0 or 1; anything else fails the store this run.
  const seen = repliesFor(await redisPipeline(ordered.map((inv) => ["EXISTS", creditKey(inv.id)])), ordered.length);
  // Not one exact 0 or 1 for each: unknown, so the store fails this run and nothing is relisted or written (Codex N on #2722).
  if (!seen || seen.some((reply) => countOf(reply) !== 0 && countOf(reply) !== 1)) throw new UnknownReplyError("invite credits: EXISTS");
  // Written before: a credit still owed is put back on the lists it is paid from (both idempotent), so one whose
  // listing failed after its record was written is never left unpaid (L9).
  wrote += await relist(ordered.filter((_, i) => countOf(seen[i]) === 1).map((inv) => inv.id), sid, terms.bonusCents);
  // What the first invoice that could not be told apart said. It writes nothing, and the ones after it are still
  // earned: some answers never change (a note's refund that failed, beside another amount), and one such invoice must
  // not hold every later one back. It is thrown at the end, so the store fails this run and the run is not complete.
  let unread: unknown = null;
  for (let i = 0; i < ordered.length; i += 1) {
    const mark = countOf(seen[i]);
    if (mark !== 0) continue;
    const inv = ordered[i];
    const id = inv.id;
    const paidAt = inv.status_transitions.paid_at;
    const cur = inv.currency;
    let paid = 0;
    try {
      const refunded = inv.amount_paid > 0 ? await refundedOn(inv) : null;
      // A dispute not decided yet: nothing is written, so the invoice is read again on a later run.
      if (refunded?.open) continue;
      if (refunded) paid = paidOn(inv, refunded.total + refunded.disputed, await refundedByNotes(inv, refunded));
    } catch (error) {
      if (!(error instanceof UnknownReplyError)) throw error;
      console.error(`invite credits: what invoice ${id} kept is not known; the ones after it are still read`);
      unread ??= error;
      continue;
    }
    const cents = inviteShare(paid, terms);
    const share: Credit = { id, kind: "share", to: by.r, from: sid, cents, cur, at: paidAt, state: cents > 0 ? "owed" : "none" };
    // Written once, for good: ours only on OK or this record read back (CX-123 rule 24, L9). Not known (it may have
    // landed): the store fails this run and the run is not complete (Claude 5 on #2722); the next run finds the record,
    // if it landed, and relists it with the bonus it earned (relist), or writes it then.
    const claimed = await claimMark(creditKey(id), null, JSON.stringify(share));
    if (claimed === "unknown") throw new UnknownReplyError(`invite credits: the claim on ${id}`);
    if (claimed === "taken") continue;
    const writes: (string | number)[][] = [["ZADD", mineKey(by.r), paidAt, id]];
    if (cents > 0) writes.push(["SADD", OWED_KEY, id]);
    wrote += 1;

    if (paid > 0 && terms.bonusCents > 0) {
      const bonusId = `bonus_${sid}`;
      const bonus: Credit = { id: bonusId, kind: "bonus", to: sid, from: sid, cents: terms.bonusCents, cur, at: paidAt, state: "owed" };
      const gotBonus = await claimMark(creditKey(bonusId), null, JSON.stringify(bonus));
      // Not known: the store fails this run (Claude 5 on #2722); the next run relists this share and writes or relists
      // the bonus (relist), so it is never left unpaid.
      if (gotBonus === "unknown") throw new UnknownReplyError("invite credits: the bonus claim");
      if (gotBonus === "ours") {
        writes.push(["ZADD", mineKey(sid), paidAt, bonusId], ["SADD", OWED_KEY, bonusId]);
        wrote += 1;
      }
    }
    await redisPipeline(writes);
  }
  if (unread !== null) throw unread;
  return wrote;
}

/** The most pages of a customer's balance history read; a history longer than that is not known whole. */
const HISTORY_PAGES = 10;

/** What a row of a customer's balance history says it is, beside the credit it is marked with. */
type Adjustment = { id: string; object?: unknown; customer?: unknown; amount?: unknown; currency?: unknown; metadata?: unknown };

/**
 * Whether a balance adjustment is this very credit on this customer's balance: its id, its mark, and the exact amount
 * and currency. Its mark alone is no proof: a debit, or an amount in another currency, may carry it (#4717).
 */
function isThisCredit(made: Record<string, unknown> | Adjustment, credit: Credit, customer: string): made is Adjustment {
  return typeof made.id === "string" && made.id.startsWith("cbtxn_") && made.id.length > "cbtxn_".length
    && made.object === "customer_balance_transaction" && made.customer === customer
    && made.amount === -credit.cents && made.currency === credit.cur
    && (made.metadata as Record<string, unknown> | null | undefined)?.nimbus_invite_credit === credit.id;
}

/**
 * The adjustments already on a customer's balance that carry a credit's mark, by that credit's id. Read exactly (Claude 5 on #2722): each
 * page Stripe's list, `has_more` true or false, at most the hundred asked for, each row an adjustment of this customer with a string id and its
 * metadata an object (or null) whose credit mark, when there, is text. Anything else, a page that says there is more
 * but has no rows, or a history still going on after the last page read, is not "not sent": it throws
 * UnknownReplyError before any credit is sent, the credit stays owed, and the next run reads again.
 */
async function creditedAt(customer: string): Promise<Map<string, Adjustment[]>> {
  const found = new Map<string, Adjustment[]>();
  let after = "";
  for (let page = 0; page < HISTORY_PAGES; page += 1) {
    const query = new URLSearchParams({ limit: "100" });
    if (after) query.set("starting_after", after);
    const list = await onPlatformAt(INVITE_STRIPE_VERSION, "GET", `/customers/${customer}/balance_transactions?${query}`);
    const rows = list && list.object === "list" && typeof list.has_more === "boolean" && Array.isArray(list.data) && list.data.length <= 100
      ? (list.data as unknown[])
      : null;
    if (!rows) throw new UnknownReplyError("invite credits: a customer's balance history");
    let last = "";
    for (const row of rows) {
      if (!row || typeof row !== "object") throw new UnknownReplyError("invite credits: a balance history row");
      const { object, customer: of, id, metadata } = row as Record<string, unknown>;
      if (object !== "customer_balance_transaction" || of !== customer || typeof id !== "string" || !id) throw new UnknownReplyError("invite credits: a balance history row");
      if (metadata !== null && (typeof metadata !== "object" || Array.isArray(metadata))) throw new UnknownReplyError("invite credits: a balance history row");
      const credit = metadata ? (metadata as Record<string, unknown>).nimbus_invite_credit : undefined;
      if (credit !== undefined && typeof credit !== "string") throw new UnknownReplyError("invite credits: a balance history row");
      if (credit) found.set(credit, [...(found.get(credit) ?? []), row as Adjustment]);
      last = id;
    }
    if (list.has_more === false) return found;
    if (!last) throw new UnknownReplyError("invite credits: a customer's balance history");
    after = last;
  }
  throw new UnknownReplyError("invite credits: a balance history longer than read");
}

/** Step 2 for one credit. True when it is now on the plan. */
async function putOnPlan(id: string, history: Map<string, Map<string, Adjustment[]>>, nowSeconds: number): Promise<boolean> {
  // Read exactly (CX-123 rule 24, audit round 7): only a record confirmed absent (an exact null) or read back and no
  // longer owed leaves the owed list here. Anything else throws: the credit stays listed and the next run tries again.
  const read = repliesFor(await redisPipeline([["GET", creditKey(id)]]), 1);
  if (!read) throw new UnknownReplyError(`invite credits: the read of ${id}`);
  const credit = read[0] === null ? null : parseCredit(read[0]);
  // A record of another credit is not this one: nothing is sent for it, and its own keeps its place.
  if (read[0] !== null && credit?.id !== id) throw new UnknownReplyError(`invite credits: ${id} does not read back`);
  if (!credit || credit.state !== "owed") {
    await redisPipeline([["SREM", OWED_KEY, id]]);
    return false;
  }
  // Gone only when the store is confirmed gone: relisting puts back only credits still owed, so a credit marked gone
  // on a store read Redis answered in another shape would never be paid. Unknown throws and the credit stays owed.
  const found = await storeForIdExactly(credit.to);
  if (found === "unknown") throw new UnknownReplyError(`invite credits: the store ${id} is owed to`);
  if (found === "none") {
    await redisPipeline([["SET", creditKey(id), JSON.stringify({ ...credit, state: "gone" })], ["SREM", OWED_KEY, id]]);
    return false;
  }
  const store = found;
  const customer = await customerFor(store);
  // Not paying us yet: the credit waits here for the day they start.
  if (!customer) return false;

  let known = history.get(customer);
  if (!known) {
    known = await creditedAt(customer);
    history.set(customer, known);
  }
  const marked = known.get(id) ?? [];
  // Something else carries this credit's mark: whether the credit was given is not known. It stays owed, nothing is
  // sent, and each run says so until someone looks at the customer's balance.
  if (marked.some((row) => !isThisCredit(row, credit, customer))) throw new UnknownReplyError(`invite credits: the adjustment marked ${id}`);
  let txn = marked[0]?.id ?? "";
  if (!txn) {
    const body = new URLSearchParams({
      amount: String(-credit.cents),
      currency: credit.cur,
      description: credit.kind === "share" ? "Marktmorgen invite credit: a creator you invited paid" : "Marktmorgen invite credit: welcome",
      "metadata[nimbus_invite_credit]": id,
    });
    const made = await onPlatformAt(INVITE_STRIPE_VERSION, "POST", `/customers/${customer}/balance_transactions`, body, `nimbus-invite-${id}`);
    // Done only on a receipt (issue #4422): Stripe answers a created balance transaction with its `cbtxn_` id. A reply
    // without one does not show the credit landed, so it throws: the credit stays owed and on the owed list, and the
    // next run reads the history again and, if it is still not there, sends with the same idempotency key.
    // An id alone is not proof of this credit: bind the receipt to the exact requested adjustment.
    if (!isThisCredit(made, credit, customer)) throw new UnknownReplyError(`invite credits: the receipt for ${id}`);
    txn = made.id;
  }
  await redisPipeline([
    ["SET", creditKey(id), JSON.stringify({ ...credit, state: "done", txn, doneAt: nowSeconds })],
    ["SREM", OWED_KEY, id],
  ]);
  return true;
}

/**
 * The daily run. Bounded by `deadline`; the walk through invited stores
 * carries on the next day from where it stopped.
 */
export async function settleInvites(deadline: number, now = Date.now()): Promise<InviteCounts> {
  const counts: InviteCounts = { invited: 0, earned: 0, added: 0, failed: 0, complete: false };
  if (!isRedisConfigured() || !isBillingConfigured()) return counts;
  const nowSeconds = Math.floor(now / 1000);

  // The two lists walked are read exactly (CX-123 rule 24, audit round 7): a list Redis answered in another shape is
  // not an empty list. The run counts a failure and is not complete; the walk's place is kept for the next run.
  const listed = repliesFor(await redisPipeline([["ZREVRANGE", ALL_KEY, 0, -1], ["GET", CURSOR_KEY]]), 2);
  const sids = listed ? stringList(listed[0]) : null;
  let walkedAll = false;
  if (!sids) {
    counts.failed += 1;
    console.error("reading the invited creators failed", new UnknownReplyError("invite credits: the invited list"));
  } else {
    const start = Math.min(Number(listed?.[1]) || 0, sids.length);
    let walked = 0;
    for (let n = 0; n < sids.length; n += 1) {
      if (Date.now() > deadline) break;
      const sid = sids[(start + n) % sids.length];
      try {
        counts.earned += await earnFrom(sid, nowSeconds);
      } catch (error) {
        counts.failed += 1;
        console.error("reading an invited creator's payments failed", error);
      }
      counts.invited += 1;
      walked += 1;
    }
    walkedAll = walked === sids.length;
    await redisPipeline([["SET", CURSOR_KEY, walkedAll ? 0 : (start + walked) % Math.max(1, sids.length)]]);
  }

  const ids = stringList(repliesFor(await redisPipeline([["SMEMBERS", OWED_KEY]]), 1)?.[0]);
  const history = new Map<string, Map<string, Adjustment[]>>();
  let pushedAll = ids !== null;
  if (!ids) {
    counts.failed += 1;
    console.error("reading the owed invite credits failed", new UnknownReplyError("invite credits: the owed list"));
  }
  for (const id of ids ?? []) {
    if (Date.now() > deadline) {
      pushedAll = false;
      break;
    }
    try {
      if (await putOnPlan(id, history, nowSeconds)) counts.added += 1;
    } catch (error) {
      counts.failed += 1;
      console.error("putting an invite credit on a plan failed", error);
    }
  }
  // A store or credit that could not be read for sure is not a complete pass (Codex N on #2722).
  counts.complete = walkedAll && pushedAll && counts.failed === 0;
  return counts;
}

/** The credit on a store's account at Stripe right now, in cents; "none" when it has no account there; null when unknown. */
export async function creditOnPlan(store: Store): Promise<{ cents: number; currency: string } | "none" | null> {
  const customer = await customerFor(store);
  if (!customer) return "none";
  // An account there that cannot be asked about: not known, never "you have not started yet".
  if (!isBillingConfigured()) return null;
  const found = await onPlatformAt(INVITE_STRIPE_VERSION, "GET", `/customers/${customer}`);
  // Another customer's balance is never shown as this one's (#4720).
  if (found?.object !== "customer" || found.id !== customer) return null;
  if (found.deleted === true) return "none";
  // Read exactly, like the invoices above: a balance that is not a whole number, or a currency that is not three
  // lowercase letters, is unknown. Stripe's null currency is a customer with none yet: only a balance of 0 says the same
  // in every currency, so any other amount beside it is unknown too, never taken for dollars.
  const { balance, currency } = found as { balance?: unknown; currency?: unknown };
  if (!whole(balance, Number.MIN_SAFE_INTEGER)) return null;
  if (currency === null) return balance === 0 ? { cents: 0, currency: "usd" } : null;
  if (typeof currency !== "string" || !CURRENCY_PATTERN.test(currency)) return null;
  return { cents: balance < 0 ? -balance : 0, currency };
}
