/**
 * Payments a plan took after its own end, given back (the owner's decision of 9 November 2026, item 12: "Parcela
 * cobrada depois da data final: reembolso automático, idempotente, e cancelar o que restar do agendamento. A data
 * foi prometida ao comprador.").
 *
 * The daily plans job (lib/plans.ts) gives every plan its end at Stripe. A plan it could not reach in time (its
 * account refused us, the job did not run) may have been charged past that end. Once the job ends such a plan's
 * subscription, it asks Stripe for the subscription's paid invoices created at or after the end (each one a payment
 * the buyer never agreed to) and refunds each one in full, from the creator's own account, the way a closing store's
 * refunds are made (lib/closing-refunds.ts), whose readers this reuses:
 *
 *   - never twice: each refund names its invoice in its metadata (plan_late_refund) and in its idempotency key, and
 *     before one is made Stripe is asked for the refunds already made on that payment (priorRefund); one Stripe
 *     confirms failed or canceled gave nothing back, and the next goes under a key of its own (lateRefundKey);
 *   - given back only when Stripe says so: a refund that reads pending or requires_action is not money given back
 *     yet (the owner's decision 18; the reviews of #3367 at 9489992283, Claude 3 MEDIUM 2 and Claude 6 N1), so the plan
 *     stays "owed" and is read again; a payment already refunded in full is read for its refunds' states too (expanded
 *     on its charge, or read by its payment intent), and settles only when none is still pending. One that fails later
 *     no longer counts in the charge's amount refunded, so it is made again;
 *   - one refusal blocks nothing else: Stripe refusing one payment's refund for good (a 4xx such as
 *     charge_expired_for_refund, Claude 3 MEDIUM 1) leaves that payment owed, named in `short` for its creator, and
 *     the others are still given back in the same try;
 *   - never on a disputed payment: only a readable lost dispute covering the whole payment settles it; a partial
 *     chargeback leaves the payment owed and names its invoice for the creator to reconcile;
 *   - never paid by the platform: the account's available balance, read first, must cover it (available,
 *     settledCost), and is counted off as it goes; one it does not cover is not attempted, and the plan is tried
 *     again ("owed");
 *   - read exactly: a list that is not whole, an invoice or charge that does not read, a refund's reply that is not
 *     this payment's refund in one of Stripe's own states throws, so the plan is not settled and nothing is sent on a
 *     guess; the next pass reads what Stripe made under the same mark.
 *
 * Read at API version AT, where an invoice names its `charge`, which the list expands with its balance transaction,
 * so one call reads every payment's dispute, amount, refunds and settlement currency (docs.stripe.com/api/invoices/list:
 * `subscription`, `status`, `created[gte]`, `limit` up to 100; docs.stripe.com/api/refunds/create; read 09/11/2026).
 * Bounded: one list, one balance and, for at most LATE_REFUNDS_PER_TRY payments, the refunds read and, for one still to
 * give back, the refund itself (PLAN_SETTLE_RUN in tests/plan-cost-registry.ts); more wait for the next pass.
 */
import { StripeError, onAccount } from "@/lib/stripe-account";
import { available, failedRefunds, priorRefund, refundState, settledCost } from "@/lib/closing-refunds";

const AT = "2024-06-20";
/**
 * The plan's late invoices could not be read whole: more than one page of them (has_more), or a list that does not
 * read. Nothing is refunded on a part of it; the plan stays owed and is read again the next day, and its creator is
 * told, once, to refund them by hand (lib/plans.ts; #3367, LOW 2 of 6938631896).
 */
export class LateListUnreadable extends Error {}
/** The most late payments one try gives back (two calls each), the rest left for the next pass. */
export const LATE_REFUNDS_PER_TRY = 3;
/** Stripe calls one try of a plan's late payments makes at the most: the list, the balance, and two a payment. */
export const LATE_REFUND_CALLS = 2 + 2 * LATE_REFUNDS_PER_TRY;
/** The metadata key a late payment's refund names its invoice under. */
export const LATE_MARK = "plan_late_refund";
/**
 * The idempotency key of a late payment's refund: one per invoice, whatever pass makes it, moved on by the refunds
 * Stripe confirms failed or canceled under that invoice (`failures`). Under the same key Stripe replays its first
 * answer, so a refund that failed after answering would never be made again (Claude 6 on #3367; main's closings do the
 * same, Codex X8 on #4480).
 */
export const lateRefundKey = (invoice: string, failures = 0): string => (failures === 0 ? `plan-late-refund:${invoice}` : `plan-late-refund:${invoice}:${failures}`);

/**
 * Refunds of one late payment that Stripe confirms failed before no other is made from here: a closed card fails each
 * one days after accepting it, so a third would only hide from the creator that the buyer never got the money.
 */
export const LATE_REFUND_FAILURES_MOST = 2;

const INVOICE_ID = /^in_[A-Za-z0-9]{6,128}$/;
const CHARGE_ID = /^(ch|py)_[A-Za-z0-9]{6,128}$/;
const INTENT_ID = /^pi_[A-Za-z0-9]{6,64}$/;
const CURRENCY = /^[a-z]{3}$/;
type Row = Record<string, unknown>;
const objectOf = (value: unknown): Row | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : null);
const idOf = (value: unknown): unknown => (value !== null && typeof value === "object" ? (value as { id?: unknown }).id : value);
const whole = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** One late payment still to give back. */
type Owed = { invoice: string; intent: string; currency: string; give: number; charge: Row; paid: Given };
/** One late payment refunded in full whose refunds' states are still to be read by its payment intent. */
type Check = { intent: string; paid: Given };
/** A lost dispute of what a partial refund left on the charge: settled once the confirmed refunds and the chargeback cover it. */
type Lost = { invoice: string; intent: string; currency: string; amount: number; chargeback: number };
/**
 * A late payment given back in full (by a refund made here, now or before, or already refunded at Stripe), for the
 * buyer's email (lib/plan-late-notice.ts): its invoice, the address Stripe holds on it (null when none reads), the
 * amount taken, its currency and when it was taken (seconds).
 */
export type Given = { invoice: string; email: string | null; amount: number; currency: string; paidAt: number };
/** What one try did: see refundLatePayments. */
export type LateOutcome = { state: "done" | "owed"; refunded: number; disputed: number; given: Given[]; short: string[]; unread: string[]; last: number };

/** When the newest refund of a list was made (seconds; 0 when none says so). */
const newestOf = (list: unknown): number => {
  const rows = objectOf(list)?.data;
  return Array.isArray(rows) ? rows.reduce((at: number, row) => (whole(objectOf(row)?.created) ? Math.max(at, objectOf(row)!.created as number) : at), 0) : 0;
};

/**
 * Whether distinct succeeded refunds in this currency cover the whole payment: "done"; "pending" when a valid part
 * is still pending or requires action; "unknown" when the list, a row or its total does not prove the return. Failed
 * and canceled parts gave nothing back, even when an earlier charge reading still counted them.
 */
export function refundsSettled(list: unknown, intent: string, amount: number, currency: string): "done" | "pending" | "unknown" {
  const read = objectOf(list);
  if (!read || read.object !== "list" || !Array.isArray(read.data) || read.has_more !== false) return "unknown";
  let pending = false;
  let given = 0;
  const seen = new Set<string>();
  for (const item of read.data) {
    const row = objectOf(item);
    if (!row || row.object !== "refund" || typeof row.id !== "string" || !/^re_[A-Za-z0-9]{6,128}$/.test(row.id) ||
        seen.has(row.id) || idOf(row.payment_intent) !== intent || !whole(row.amount) || row.amount === 0 || row.currency !== currency) return "unknown";
    seen.add(row.id);
    if (row.status === "pending" || row.status === "requires_action") pending = true;
    else if (row.status !== "succeeded" && row.status !== "failed" && row.status !== "canceled") return "unknown";
    if (row.status !== "failed" && row.status !== "canceled") {
      given += row.amount;
      if (!Number.isSafeInteger(given) || given > amount) return "unknown";
    }
  }
  // The charge and its refunds can be read at different times. Only distinct confirmed parts in this currency
  // covering the whole payment prove it returned; failed parts, an empty list or a smaller sum never do.
  return pending ? "pending" : given === amount ? "done" : "unknown";
}

/** A prior refund of only part of the late payment needs the whole list's confirmed amounts, not its mark alone. */
function partialRefundProgress(list: unknown, intent: string, currency: string, total: number): { amount: number; pending: boolean } {
  const read = objectOf(list);
  if (!read || read.object !== "list" || !Array.isArray(read.data) || read.has_more !== false) throw new Error("a late payment's partial refunds could not be read whole");
  let amount = 0;
  let pending = false;
  const seen = new Set<string>();
  for (const item of read.data) {
    const row = objectOf(item);
    if (!row || typeof row.id !== "string" || seen.has(row.id) || !whole(row.amount) || row.amount === 0) throw new Error("a late payment's partial refund did not read");
    seen.add(row.id);
    const state = refundState(row, intent, row.amount, currency);
    if (state === "unknown") throw new Error("a late payment's partial refund did not name this payment and currency");
    if (state === "done") amount += row.amount;
    else if (state === "pending") pending = true;
    if (!Number.isSafeInteger(amount) || amount > total) throw new Error("a late payment's confirmed refunds exceed its paid amount");
  }
  return { amount, pending };
}

/** A refusal of the refund itself, for good: a 4xx that is not the account's (401, 403) nor too many requests (429). */
const refusedForGood = (error: unknown): error is StripeError =>
  error instanceof StripeError && error.status >= 400 && error.status < 500 && error.status !== 401 && error.status !== 403 && error.status !== 429;

/** Stripe's dispute statuses while the bank has not decided (docs.stripe.com/api/disputes/object, status). */
const OPEN_DISPUTE: ReadonlySet<string> = new Set(["warning_needs_response", "warning_under_review", "needs_response", "under_review"]);

/**
 * "done": every payment taken at or after `end` is given back (or disputed, or had nothing left to give);
 * "owed": one is still to be given back (the balance did not cover it, Stripe refused it, or more than one try
 * reaches), so the plan is tried again. `given` lists the late payments refunded in full, whoever refunded them and
 * whenever, for the buyer's email; `short` names the invoices this try could not give back because the balance did
 * not cover them, Stripe refused the refund or it failed twice (what only the creator can put right), never those merely
 * left for the next try or in an open dispute, which are in `unread`: nothing is known of them now. Those of `asked`
 * (their creator was told of them) go after the others; past what one try reaches, they take turns, a day each. `last`
 * is when the newest refund of the payments given back was made, as Stripe says it: one whose answer was lost is known
 * by it on the next try. Anything that does not read throws.
 */
export async function refundLatePayments(account: string, subscription: string, end: number, asked: (invoice: string) => boolean = () => false): Promise<LateOutcome> {
  const query = new URLSearchParams({ subscription, status: "paid", "created[gte]": String(end), limit: "100" });
  query.append("expand[]", "data.charge.balance_transaction");
  // Its refunds too, so a payment refunded in full is known settled (every refund succeeded) without a read of its own.
  query.append("expand[]", "data.charge.refunds");
  // Its dispute too: `disputed` stays true after a dispute closes, and only one the buyer won gave the money back.
  query.append("expand[]", "data.charge.dispute");
  const list = objectOf(await onAccount("GET", account, `/invoices?${query}`, undefined, AT));
  if (!list || list.object !== "list" || !Array.isArray(list.data) || list.has_more !== false) throw new LateListUnreadable("a plan's late invoices could not be read whole");
  const owed: Owed[] = [];
  const checks: Check[] = [];
  const lost: Lost[] = [];
  const given: Given[] = [];
  const short: string[] = [];
  let disputed = 0;
  // Disputed, and the bank has not decided: nothing is known of what is to give back.
  const contested: string[] = [];
  let last = 0;
  let left = false;
  for (const item of list.data) {
    const row = objectOf(item);
    if (!row || row.object !== "invoice" || typeof row.id !== "string" || !INVOICE_ID.test(row.id)) throw new Error("a plan's invoice did not read");
    if (idOf(row.subscription) !== subscription || row.status !== "paid" || !whole(row.created) || !whole(row.amount_paid)) throw new Error("a plan's invoice did not read as this subscription's paid one");
    // Inside the plan's term: agreed, never given back, whatever the list holds.
    if (row.created < end || row.amount_paid === 0) continue;
    if (row.paid_out_of_band === true) {
      // Marked paid outside Stripe by the creator: nothing went through Stripe to give back from here.
      console.error("a plan's payment after its end was marked paid outside Stripe; not refunded from here", row.id);
      continue;
    }
    const charge = objectOf(row.charge);
    if (!charge || typeof charge.id !== "string" || !CHARGE_ID.test(charge.id)) throw new Error("a plan's late payment's charge did not read");
    if (Object.hasOwn(charge, "invoice") && charge.invoice !== null && idOf(charge.invoice) !== row.id) throw new Error("a plan's late invoice answered with another invoice's charge");
    const intent = idOf(charge.payment_intent);
    if (typeof intent !== "string" || !INTENT_ID.test(intent)) throw new Error("a plan's late payment did not name its payment intent");
    if (typeof charge.disputed !== "boolean" || !whole(charge.amount) || charge.amount === 0 || !whole(charge.amount_refunded) || charge.amount_refunded > charge.amount) {
      throw new Error("a plan's late payment's charge did not read");
    }
    if (typeof charge.currency !== "string" || !CURRENCY.test(charge.currency)) throw new Error("a plan's late payment's currency did not read");
    if (typeof row.currency !== "string" || !CURRENCY.test(row.currency)) throw new Error("a plan's late invoice's currency did not read");
    // This reader knows one charge only: a charge in another currency, or whose total is not the invoice's paid amount,
    // needs allocation evidence, never its whole refund (Codex X8, X8-20261118-2310): an invoice paid at $10 never
    // authorizes a $50 refund. It stays owed, so the plan is tried again, and refunds nothing; the plan's other late
    // payments are still given back (Claude 3's LOW on #4867). Not on `short`: the creator's email names a balance
    // short or a refund Stripe refused, which this is not.
    if (row.currency !== charge.currency || charge.amount !== row.amount_paid) {
      console.error("a plan's late invoice and its charge do not prove the same currency and paid amount; left owed", row.id);
      left = true;
      continue;
    }
    // Disputed (Codex X5's MEDIUM at 52e9c7a1ed): `disputed` stays true after the dispute closes. Lost, only its own
    // readable amount was given back: a partial chargeback cannot settle the whole late payment (Codex X5-20261119-1137).
    // Still open: tried again, never settled as given back. Won by the creator (or
    // closed without a chargeback, or prevented), the creator kept a payment taken after the end: refunded as any other.
    if (charge.disputed) {
      const dispute = objectOf(charge.dispute);
      const status = dispute && dispute.object === "dispute" && (dispute.charge === undefined || idOf(dispute.charge) === charge.id) ? dispute.status : undefined;
      if (status === "lost") {
        if (!dispute || idOf(dispute.charge) !== charge.id || !whole(dispute.amount) || dispute.amount === 0 || dispute.currency !== charge.currency) {
          throw new Error("a plan's lost dispute did not prove this charge's returned amount and currency");
        }
        if (dispute.amount >= charge.amount) disputed += 1;
        else if (charge.amount_refunded > 0 && dispute.amount + charge.amount_refunded >= charge.amount) {
          // A buyer refunded in part who then disputed the rest (Claude 3's MEDIUM on #4893): the dispute covers what
          // was left. Settled only on the refunds Stripe confirmed, read below; `amount_refunded` counts pending ones.
          lost.push({ invoice: row.id, intent, currency: charge.currency, amount: charge.amount, chargeback: dispute.amount });
        } else {
          // Stripe does not promise that the disputed charge's remainder can be refunded. Keep the existing owed
          // line and creator notice, never try another payment or add refunds to a chargeback on a guess.
          left = true;
          short.push(row.id);
        }
        continue;
      }
      if (typeof status === "string" && OPEN_DISPUTE.has(status)) {
        left = true;
        contested.push(row.id);
        continue;
      }
      if (status !== "won" && status !== "warning_closed" && status !== "prevented") throw new Error("a plan's late payment's dispute did not read");
    }
    const email = typeof row.customer_email === "string" ? row.customer_email : null;
    const paid: Given = { invoice: row.id, email, amount: charge.amount, currency: charge.currency, paidAt: row.created };
    const give = charge.amount - charge.amount_refunded;
    if (give > 0) {
      owed.push({ invoice: row.id, intent, currency: charge.currency, give, charge, paid });
      continue;
    }
    // Refunded in full: given back only once no refund of it is still pending. Its refunds expanded on the charge
    // decide here; when they are not (or not whole), they are read by its payment intent below.
    const settled = Object.hasOwn(charge, "refunds") ? refundsSettled(charge.refunds, intent, paid.amount, paid.currency) : "unknown";
    if (settled === "done") {
      given.push(paid);
      last = Math.max(last, newestOf(charge.refunds));
    } else if (settled === "pending") left = true;
    else checks.push({ intent, paid });
  }
  // At most LATE_REFUNDS_PER_TRY payments a try, those still to give back first; a payment refunded in full whose
  // refunds are read here takes one of those places (one call, where one to give back takes two), and so does a lost
  // dispute of what a partial refund left, read before them.
  const slots = LATE_REFUNDS_PER_TRY;
  if (owed.length + checks.length + lost.length > slots) left = true;
  // Those the creator was told of go after all the others still to give back, and after the reads. The first in line take
  // all the places but one, and the rest take that one in turn, a day each: a payment of any kind can stay owed for long.
  // The turn is the sum of the day's digits (in base rest.length), not the day itself, which could leave the same ones
  // out for good when the run gets to the plan only every second day.
  const ranked = [
    ...owed.map((one) => ({ invoice: one.invoice, rank: asked(one.invoice) ? 3 : 0 })),
    ...lost.map((one) => ({ invoice: one.invoice, rank: asked(one.invoice) ? 4 : 1 })),
    ...checks.map((one) => ({ invoice: one.paid.invoice, rank: 2 })),
  ].sort((a, b) => a.rank - b.rank).map((one) => one.invoice);
  const rest = ranked.slice(slots - 1);
  let first = 0;
  if (rest.length > 1) for (let day = Math.floor(Date.now() / 86_400_000); day > 0; day = Math.floor(day / rest.length)) first = (first + day) % rest.length;
  const line = [...ranked.slice(0, slots - 1), ...rest.slice(first), ...rest.slice(0, first)];
  const turn = new Set(line.slice(0, slots));
  const unread = [...line.slice(slots), ...contested];
  for (const one of lost.filter(({ invoice }) => turn.has(invoice))) {
    const progress = partialRefundProgress(await onAccount("GET", account, `/refunds?${new URLSearchParams({ payment_intent: one.intent, limit: "100" })}`, undefined, AT), one.intent, one.currency, one.amount);
    if (progress.amount + one.chargeback >= one.amount) disputed += 1;
    else if (progress.pending) left = true;
    else {
      left = true;
      short.push(one.invoice);
    }
  }
  if (!owed.length && !checks.length) return { state: left ? "owed" : "done", refunded: 0, disputed, given, short, unread, last };
  for (const one of checks.filter(({ paid }) => turn.has(paid.invoice))) {
    const list = await onAccount("GET", account, `/refunds?${new URLSearchParams({ payment_intent: one.intent, limit: "100" })}`, undefined, AT);
    const read = refundsSettled(list, one.intent, one.paid.amount, one.paid.currency);
    if (read === "unknown") throw new Error("the refunds of a plan's late payment could not be read whole");
    if (read === "done") {
      given.push(one.paid);
      last = Math.max(last, newestOf(list));
    } else left = true;
  }
  const mine = owed.filter(({ invoice }) => turn.has(invoice)).sort((a, b) => line.indexOf(a.invoice) - line.indexOf(b.invoice));
  if (!mine.length) return { state: left ? "owed" : "done", refunded: 0, disputed, given, short, unread, last };
  const funds = await available(account);
  let refunded = 0;
  for (const one of mine) {
    const made = await onAccount("GET", account, `/refunds?${new URLSearchParams({ payment_intent: one.intent, limit: "100" })}`, undefined, AT);
    const prior = priorRefund(made, one.intent, one.invoice, one.currency, LATE_MARK);
    if (prior === "unknown") throw new Error("the refunds already made for a plan's late payment could not be read whole");
    // V-20261117-1158: an external pending part also keeps this payment owed,
    // even when none of its refunds carries this routine's own invoice mark.
    const progress = partialRefundProgress(made, one.intent, one.currency, one.paid.amount);
    if (progress.pending) {
      left = true;
      continue;
    }
    // A successful mark for a partial refund proves only that part. Another refund can have failed since this
    // partial one was made. Reconcile the whole list already read, and give back only the confirmed remainder.
    let completed: number | null = null;
    if (prior) {
      if (prior.state === "pending") {
        left = true;
        continue;
      }
      if (prior.amount === one.paid.amount) {
        given.push(one.paid);
        last = Math.max(last, newestOf(made));
        continue;
      }
      if (progress.amount === one.paid.amount) {
        given.push(one.paid);
        last = Math.max(last, newestOf(made));
        continue;
      }
      completed = progress.amount;
      one.give = one.paid.amount - completed;
    }
    // Confirmed failures under this invoice move the key on; with none it is the key used before.
    const failures = failedRefunds(made, one.intent, one.invoice, one.currency, LATE_MARK);
    if (failures >= LATE_REFUND_FAILURES_MOST) {
      left = true;
      short.push(one.invoice);
      continue;
    }
    const cost = settledCost(one.give, one.charge);
    if ((funds.get(cost.cur) ?? 0) < cost.amount) {
      left = true;
      short.push(one.invoice);
      continue;
    }
    let refund: Record<string, unknown>;
    try {
      refund = await onAccount(
        "POST",
        account,
        "/refunds",
        new URLSearchParams({ payment_intent: one.intent, amount: String(one.give), [`metadata[${LATE_MARK}]`]: one.invoice, "metadata[plan_subscription]": subscription }),
        AT,
        // Keep every existing key. A remainder gets its own stable key; retrying it cannot replay the older
        // partial refund, and a confirmed failure advances the existing failure count as before.
        `${lateRefundKey(one.invoice, failures)}${completed === null ? "" : `:remaining:${completed}`}`,
      );
    } catch (error) {
      if (error instanceof StripeError && error.code === "balance_insufficient") {
        left = true;
        short.push(one.invoice);
        continue;
      }
      if (error instanceof StripeError && (error.code === "charge_disputed" || error.code === "refund_disputed_payment")) {
        // A dispute opened since it was read: decided by its status on the next try, never settled from here.
        left = true;
        unread.push(one.invoice);
        continue;
      }
      if (error instanceof StripeError && error.code === "charge_already_refunded") {
        // Its refunds are read on the next pass, as any payment refunded in full is.
        left = true;
        continue;
      }
      if (refusedForGood(error)) {
        // Refused for good (charge_expired_for_refund, say): this payment stays owed, its creator told after
        // PLAN_OWED_TELL_DAYS (lib/plans.ts), and the others are still given back.
        console.error(`a plan's late refund was refused by Stripe (${error.code || error.status}); left owed`, one.invoice);
        left = true;
        short.push(one.invoice);
        continue;
      }
      throw error;
    }
    // Read exactly: only this payment's refund, for this amount, in one of Stripe's own states, counts. Anything else
    // throws; the next pass reads the refund made under this invoice's mark, and the same key answers with it.
    const state = refundState(refund, one.intent, one.give, one.currency);
    if (state === "unknown") throw new Error("a plan's late refund's answer was not this payment's refund");
    if (state === "failed") {
      // Refused by Stripe (a closed card, say): nothing was given back; the next pass makes it again unless it was the last (LATE_REFUND_FAILURES_MOST).
      console.error("a plan's late refund was refused by Stripe; left owed", one.invoice);
      left = true;
      short.push(one.invoice);
      continue;
    }
    funds.set(cost.cur, (funds.get(cost.cur) ?? 0) - cost.amount);
    refunded += 1;
    // Pending (or requiring action) at Stripe: not given back yet; the plan is read again until it succeeds.
    if (state === "done") given.push(one.paid);
    else left = true;
  }
  return { state: left ? "owed" : "done", refunded, disputed, given, short, unread, last };
}
