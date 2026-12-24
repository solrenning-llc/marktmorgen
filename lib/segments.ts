/**
 * Saved groups of a store's list, and three ways to narrow an email by money
 * (added 12 October 2026).
 *
 * Until now an email could go to everybody, to the buyers or the people who
 * have not bought, to those who got one product, leaving out those who got
 * another. Kissmetrics' Populations, Segment's audiences and the cohorts of
 * Amplitude and Mixpanel add what a store knows and a list does not: how much
 * somebody has spent, where they first found the store, and how long it has
 * been since they last bought. Those three are what turn "everyone who
 * bought" into the letter for the best customers, or for the ones who went
 * quiet.
 *
 * None of the three is written down about anybody. Each is worked out from
 * the store's own sales on the creator's Stripe account (lib/stats.ts,
 * readPaidSales), only when an email asks for one, and the answer is kept an
 * hour (owner, C3-80 (b)) so a creator changing the boxes does not ask Stripe
 * each time; every count shown from it says when it was read (`at`):
 *
 *   nl:stats:<statsId>:ledger   JSON { c: currency, p: partial, t: read at ms, v: 7, r: [[address, cents, last ms, channel, orders], …] }, under the Stripe account and currency it is of (lib/read-under.ts), an hour
 *   nl:mail:segs:<listId>       hash: <id> → JSON Segment, the store's saved groups
 *
 * A group is a name over the choices the composer already has: who, one
 * product, one left out, and the three above. Choosing it fills them in.
 */
import { importedBuyers, importedWhoKey } from "@/lib/imported-purchases";
import { IMPORTED_CHANNEL } from "@/lib/channel-names";
import { randomBytes } from "node:crypto";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { deletionsAmong } from "@/lib/suppression";
import { keepUnlessErasedWhileLive } from "@/lib/store-live-copy";
import { setWhileStoreLive } from "@/lib/store-live-cache";
import { keptUnder, underText } from "@/lib/read-under";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { normaliseEmail } from "@/lib/auth";
import { WHO, type Who, readTags } from "@/lib/contacts";
import { MAX_PAID_BYTES, PAYPAL_REFUNDS_READ, paypalKept, paypalPaymentId, readPayPalRefundsWithCoverage } from "@/lib/paypal-sales";
import { rfmGroup } from "@/lib/rfm-rules";
import { IncludedBytes } from "@/lib/sent-bytes";
import { ALL_TIME_PAGES, readInvoicePayments, readPaidSales, readRenewalPayments, readStoreDisputes, readStoreRefunds, readsSales } from "@/lib/stats";
import { hasProduct } from "@/lib/catalog";
import type { Store } from "@/lib/store";
import { MAX_SEGMENTS, MAX_SEGMENT_NAME, type Narrow, type Segment, isNarrowed, readNarrow } from "@/lib/segments-rules";

export { type Narrow, NO_NARROW, QUIET_DAYS, ACTIVE_DAYS, MAX_SEGMENTS, MAX_SEGMENT_NAME, type Segment, readNarrow, isNarrowed } from "@/lib/segments-rules";

/** How long the copy of the store's buyers is kept (owner, C3-80 (b), 4 November 2026: an hour; ten minutes before). */
export const LEDGER_SECONDS = 3_600;
const SEGMENT_ID = /^[0-9a-f]{12}$/;

const ledgerKey = (statsId: string) => `nl:stats:${statsId}:ledger`;
const segmentsKey = (listId: string) => `nl:mail:segs:${listId}`;

/**
 * What one address has spent here, when it last bought, where it first came
 * from ("direct" when nowhere was named), and how many times it bought: each
 * checkout once, an offer taken after paying not counted again (270 [GR1]).
 */
export type LedgerEntry = { cents: number; last: number; channel: string; orders: number };
/** `at`: when it was read (ms), from its copy or from Stripe; what the studio shows from it says "as of" that time. */
export type Ledger = { buyers: Map<string, LedgerEntry>; partial: boolean; at?: number };

type Row = [string, number, number, string, number];
/** The cached rows' shape; a reading kept in an older one is read again (3: a sale in another currency counts as a purchase; 4: renewals, refunds and disputes; 5: invoices' payments; 6: each renewal counted as a time they bought; 7: nobody the store has deleted). */
const LEDGER_SHAPE = 7;
/** Pages of a hundred refunds read for the ledger; `partial` when there were more. */
const TAKEN_BACK_PAGES = 10;
/** How long the renewals are read for one ledger before the reading stops, partial: inside the email route's minute. */
const RENEWALS_SECONDS = 25;

/**
 * Every buyer of this store, from its sales on the creator's Stripe account,
 * as far back as a reading reaches (ALL_TIME_PAGES pages of each). Support
 * for the creator's work is not a purchase. A sale in another currency (from
 * before the store changed its own) is a purchase like any other: its order,
 * its date and its channel count, but not its money, because amounts in two
 * currencies do not add up, so "spent with you" counts the store's currency
 * only (22 [E5], unit 2c).
 */
/** Thrown by buyerLedger when what reading Stripe again costs could not be counted first: nothing was read. */
export class LedgerNotCounted extends Error {
  constructor() {
    super("the reading of the store's buyers could not be counted");
    this.name = "LedgerNotCounted";
  }
}

/**
 * Studio requests one reading of the buyers from Stripe costs at the most,
 * when its one-hour copy ran out (tests/plan-cost-registry.ts,
 * BUYER_LEDGER), besides what it reads and writes by size (below): for a
 * caller that counts them (`count`, below).
 */
export const BUYER_LEDGER_UNITS = 8;
/** Bytes of the ledger's copy, or of the imported buyers, that one studio request covers when read (tests/plan-cost-registry.ts, LEDGER_MB). */
export const LEDGER_BYTES_PER_UNIT = 1_000_000;
/** What looking one buyer up among the people the store has deleted weighs: its print sent, its empty slot back, each time it is looked up (once read, once kept). */
export const ERASED_LOOK_BYTES = 2 * (32 + 16);
/** The most one imported buyer weighs: its address and when it came, read, then written in the copy as a row; and looked up among the deleted. */
export const IMPORTED_BUYER_BYTES = 2 * (254 + 64) + ERASED_LOOK_BYTES;


/**
 * Studio requests reading (or writing) `bytes` of the buyers costs, by size:
 * none within what is left of the request's included bytes (`included`, one
 * for the whole request, lib/sent-bytes.ts IncludedBytes; C3-112 (2)), then
 * one a megabyte. A fresh one when the reading is the request's only part.
 */
export const ledgerUnits = (bytes: number, included: IncludedBytes = new IncludedBytes()) => included.take(bytes, LEDGER_BYTES_PER_UNIT).units;

/**
 * What a reading of the buyers moves besides Stripe's pages, from what is
 * kept, measured before it is read: the imported buyers, and the PayPal sales
 * (at most ALL_TIME_PAGES pages of a hundred) and refunds
 * (PAYPAL_REFUNDS_READ), each at the most its record can weigh.
 */
export function ledgerReadBytes(kept: { imported: number; paypalSales: number; paypalRefunds: number }): number {
  return kept.imported * IMPORTED_BUYER_BYTES + Math.min(kept.paypalSales, ALL_TIME_PAGES * 100) * MAX_PAID_BYTES + Math.min(kept.paypalRefunds, PAYPAL_REFUNDS_READ) * MAX_PAID_BYTES;
}

/** Whether reading the store's buyers reads anything: its sales (Stripe or PayPal) or buyers it brought over. */
export const readsBuyers = (store: Store): boolean => readsSales(store) || Boolean(store.pastBuyers);

/**
 * The studio requests one reading of the buyers (buyerLedger, below) costs at
 * the most, as what is kept is measured now: its one-hour copy by size, and,
 * should that copy be gone or unusable, the reading from Stripe with the
 * imported buyers and the PayPal sales and refunds by how many are kept, each
 * counted exactly as buyerLedger counts it. What a narrowed email the
 * scheduled job starts holds when it is written down (lib/broadcasts.ts,
 * createBroadcast; C3-80 (d)). Throws LedgerNotCounted when what is kept
 * cannot be measured: unknown is never none.
 */
export async function ledgerReadingUnits(store: Store): Promise<number> {
  if (!readsBuyers(store)) return 0;
  let copy = 0;
  let imported = 0;
  // The copy and the rest share one reading's included bytes, as buyerLedger counts them (C3-112 (2)).
  const included = new IncludedBytes();
  if (store.statsId && isRedisConfigured()) {
    const replies = repliesFor(await redisPipeline([["STRLEN", ledgerKey(store.statsId)], ["HLEN", importedWhoKey(store.statsId)]]).catch(() => null), 2);
    // STRLEN and HLEN answer 0 for a key that is not there, never null: any other shape is unknown (CX-123 rule 24).
    const size = countOf(replies?.[0]);
    const who = countOf(replies?.[1]);
    if (size === null || who === null) throw new LedgerNotCounted();
    copy = size > 0 ? ledgerUnits(size, included) : 0;
    imported = who;
  }
  // The PayPal refunds are counted with the sales, connected or not, as buyerLedger reads them (#4398).
  const paypal = readsSales(store) ? await paypalKept(store.statsId, true).catch(() => null) : { sales: 0, refunds: 0 };
  if (!paypal) throw new LedgerNotCounted();
  return copy + (store.stripeAccountId ? BUYER_LEDGER_UNITS : 0) + ledgerUnits(ledgerReadBytes({ imported, paypalSales: paypal.sales, paypalRefunds: paypal.refunds }), included);
}

/**
 * `count`, when given, is asked before anything big is read, with the studio
 * requests it costs, and answers whether they were counted; when they were
 * not, nothing more is read and LedgerNotCounted is thrown. The one-hour
 * copy is counted by its size (measured first, STRLEN, then read no further
 * than counted, GETRANGE), and a reading from Stripe as BUYER_LEDGER_UNITS,
 * with the imported buyers and the PayPal sales and refunds by how many are
 * kept (ledgerReadBytes), before any is read.
 */
export async function buyerLedger(store: Store, count?: (units: number) => Promise<boolean>, included: IncludedBytes = new IncludedBytes()): Promise<Ledger> {
  if (!readsBuyers(store)) return { buyers: new Map(), partial: false, at: Date.now() };
  const counted = async (units: number) => !count || units <= 0 || (await count(units).catch(() => false));
  if (store.statsId && isRedisConfigured()) {
    // STRLEN answers 0 for a copy that is not there, never null: a size in any other shape is unknown (CX-123
    // rule 24; Codex J on #2270), so it is neither read as no copy nor counted as 0 units, and nothing more is read.
    const bytes = countOf(repliesFor(await redisPipeline([["STRLEN", ledgerKey(store.statsId)]]), 1)?.[0]);
    if (bytes === null) throw new LedgerNotCounted();
    // The copy is taken from the request's included bytes (`included`, shared with the page's other parts), or counted.
    const taken = bytes > 0 ? included.take(bytes, LEDGER_BYTES_PER_UNIT) : { units: 0, covers: 0 };
    if (bytes > 0 && !(await counted(taken.units))) throw new LedgerNotCounted();
    // Never more than was counted: a copy grown since is read cut, cannot be parsed, and is read again below, counted.
    const [cached] = bytes > 0 ? await redisPipeline([["GETRANGE", ledgerKey(store.statsId), 0, taken.covers - 1]]) : [null];
    if (typeof cached === "string" && cached) {
      try {
        const kept = keptUnder(store, cached) as { p?: boolean; r?: Row[]; t?: number; v?: number } | null;
        // A copy without the time it was read (written before it was kept an hour) is read again: what is shown says when.
        if (kept && kept.v === LEDGER_SHAPE && Array.isArray(kept.r) && Number.isSafeInteger(kept.t) && (kept.t as number) > 0) {
          return { buyers: new Map(kept.r.map(([e, cents, last, channel, orders]) => [e, { cents, last, channel, orders }])), partial: kept.p === true, at: kept.t };
        }
      } catch {
        // Read again below.
      }
    }
  }
  // Stripe's pages (when there is a Stripe account), and the imported buyers and the PayPal sales and refunds by
  // how many are kept, at the most each weighs: counted before any is read.
  // HLEN answers 0 when nobody was imported, never null: a count in any other shape is unknown (CX-123 rule 24).
  const imported = store.statsId && isRedisConfigured() ? countOf(repliesFor(await redisPipeline([["HLEN", importedWhoKey(store.statsId)]]), 1)?.[0]) : 0;
  if (imported === null) throw new LedgerNotCounted();
  // The PayPal sales kept are read with the store's sales whatever is connected now (a creator who sold with
  // PayPal and disconnected it keeps them, lib/stats.ts readPaidSales), and so are the refunds written down for them,
  // which are kept here and read without asking PayPal: a sale refunded in full never comes back as money spent once
  // PayPal is disconnected (#4398; until then, round 6, H1, read them only while it was). Both are counted first.
  // A store that reads no sales (no Stripe, no PayPal: imported buyers only) reads none of them (round 7, M1).
  const paypal = readsSales(store) ? await paypalKept(store.statsId, true) : { sales: 0, refunds: 0 };
  const moved = ledgerReadBytes({ imported, paypalSales: paypal.sales, paypalRefunds: paypal.refunds });
  // When this reading began: anything paid after it may be missing from what it found.
  const at = Date.now();
  if (!(await counted((store.stripeAccountId ? BUYER_LEDGER_UNITS : 0) + ledgerUnits(moved, included)))) throw new LedgerNotCounted();
  // Checkouts and offers after paying; and, on a Stripe account, the renewals
  // of memberships and payment plans, and what refunds and disputes took back
  // (270 [GR1], unit 2): a member who pays every month is not quiet since they
  // joined, and a purchase given back is not a purchase.
  const stripe = Boolean(store.stripeAccountId);
  const none = { rows: [], partial: false };
  const until = Date.now() + RENEWALS_SECONDS * 1000;
  const [paid, renewals, refunds, disputes, paypalBack, invoicePayments] = await Promise.all([
    readPaidSales(store, 0, ALL_TIME_PAGES),
    // Renewals stop reading after RENEWALS_SECONDS, partial, so a store with years of them is not a timeout.
    stripe ? readRenewalPayments(store, 0, ALL_TIME_PAGES, until) : Promise.resolve(none),
    stripe ? readStoreRefunds(store, 0, TAKEN_BACK_PAGES) : Promise.resolve(none),
    stripe ? readStoreDisputes(store, 0) : Promise.resolve(none),
    // PayPal's refunds, as the numbers read them (lib/stats.ts), connected or not, as its sales are (#4398): unread is partial, never none.
    readsSales(store) ? readPayPalRefundsWithCoverage(store.statsId, 0).catch(() => null) : Promise.resolve(none),
    // Each invoice's payment (270 [GR1], unit 3a): a membership's payment, or its first through checkout, is refunded by that payment.
    stripe ? readInvoicePayments(store, 0, ALL_TIME_PAGES, until).catch(() => null) : Promise.resolve({ byInvoice: new Map<string, string[]>(), partial: false }),
  ]);
  const { sales } = paid;
  const readPartial = paid.partial || renewals.partial || refunds.partial || disputes.partial || !paypalBack || paypalBack.partial;
  // An invoice whose payment had to be looked up and was not found (the list unread, cut short, or a charge with no payment
  // intent) leaves its refunds unmatched: the reading is then partial, never "none refunded".
  let missed = false;
  const paymentsOfInvoice = (invoice: unknown): string[] => {
    if (typeof invoice !== "string" || !invoice) return [];
    const found = invoicePayments?.byInvoice.get(invoice) ?? [];
    // A list cut short may hold only some of an invoice's payments (one paid in parts): a part found there does not
    // show that every part was read, so its refunds may be unmatched (#4396).
    if (!found.length || found.some((intent) => !intent) || invoicePayments?.partial !== false) missed = true;
    return found.filter(Boolean);
  };
  // What was given back of each payment, by the payment: refunds (Stripe's and PayPal's), and disputes that took or hold the money.
  const takenBack = new Map<string, number>();
  const backs = [...refunds.rows, ...disputes.rows, ...(paypalBack?.rows ?? []).map((r) => ({ cents: r.cents, paymentIntent: paypalPaymentId(r.capture) }))];
  for (const back of backs) if (back.paymentIntent) takenBack.set(back.paymentIntent, (takenBack.get(back.paymentIntent) ?? 0) + back.cents);
  const kept = (paymentIntents: string[], cents: number) => Math.max(0, cents - paymentIntents.reduce((sum, intent) => sum + (takenBack.get(intent) ?? 0), 0));
  // Buyers brought over from another platform (lib/imported-purchases.ts): history, never a sale. Read unread or fewer than
  // the HLEN counted before: the reading is partial, and no hour-long copy is kept without them (sweep A6, CX-123 rule 24).
  const importedRead = await importedBuyers(store.statsId).catch((error: unknown) => {
    console.error("reading a store's imported buyers failed", error);
    return null;
  });
  const importedEmails = [...(importedRead ?? new Map<string, number>()).keys()];
  // Stripe and PayPal keep the purchase of somebody the store has deleted, so each reading finds them again: nothing they
  // bought up to that second is read here (#4379). What they bought since is a purchase like any other. Who was
  // deleted not read: nothing is answered, never somebody deleted among the buyers.
  const boughtBy = (sale: (typeof sales)[number]): string => {
    const details = sale.row.customer_details as { email?: unknown } | null | undefined;
    const raw = sale.upsell ? sale.row.receipt_email : details?.email;
    return typeof raw === "string" && raw.trim() ? normaliseEmail(raw) : "";
  };
  const deleted = await deletionsAmong(store.listId, [...new Set([...sales.map(boughtBy), ...renewals.rows.map((r) => normaliseEmail(r.email)), ...importedEmails])].filter(Boolean));
  const beforeDeletion = (email: string, created: number) => deleted.has(email) && !(Math.floor(created / 1000) > deleted.get(email)!);
  const buyers = new Map<string, LedgerEntry & { firstAt: number }>();
  for (const sale of sales) {
    if ((sale.row.metadata as Record<string, string> | null | undefined)?.kind === "tip") continue;
    const email = boughtBy(sale);
    if (!email || beforeDeletion(email, sale.created)) continue;
    // Given back in full: not a purchase (a free copy, which cost nothing, still is).
    // A checkout that started a subscription carries no payment of its own: its first invoice's is the one refunded.
    const sessionInvoice = sale.row.invoice && typeof sale.row.invoice === "object" ? (sale.row.invoice as { id?: unknown }).id : sale.row.invoice;
    const left = kept(sale.paymentIntent ? [sale.paymentIntent] : paymentsOfInvoice(sessionInvoice), sale.cents);
    if (sale.cents > 0 && left === 0) continue;
    const row = buyers.get(email) ?? { cents: 0, last: 0, channel: "direct", orders: 0, firstAt: Infinity };
    if (sale.currency === store.currency) row.cents += left;
    if (!sale.upsell) row.orders += 1;
    row.last = Math.max(row.last, sale.created);
    // Where they first came from: the channel on their earliest checkout.
    if (!sale.upsell && sale.created < row.firstAt) {
      row.firstAt = sale.created;
      row.channel = sale.first || sale.source || "direct";
    }
    buyers.set(email, row);
  }
  // A renewal is a payment: it moves the last purchase, adds what was kept in the store's currency, and counts as one more time they bought.
  for (const renewal of renewals.rows) {
    const email = normaliseEmail(renewal.email);
    // A membership still paid after the person's deletion is not them coming back: only a purchase made since is.
    if (deleted.has(email) && (!buyers.has(email) || beforeDeletion(email, renewal.created))) continue;
    // Every part of a renewal paid in parts (#4410): the ones the invoice names, with the account's list of invoice
    // payments, each once. Looked up there, with its coverage, when the invoice's own are not known to be all.
    const listed = renewal.paymentsComplete ? (invoicePayments?.byInvoice.get(renewal.invoice) ?? []).filter(Boolean) : paymentsOfInvoice(renewal.invoice);
    const left = kept([...new Set([...renewal.paymentIntents, ...listed])], renewal.cents);
    if (left === 0) continue;
    // A buyer known only by a renewal came from the channel the subscription was sold through.
    const row = buyers.get(email) ?? { cents: 0, last: 0, channel: renewal.channel || "direct", orders: 0, firstAt: Infinity };
    if (renewal.currency === store.currency) row.cents += left;
    // Each payment kept is one more time they bought, for how often (lib/rfm-rules.ts): a member of a year is not "new".
    row.orders += 1;
    row.last = Math.max(row.last, renewal.created);
    buyers.set(email, row);
  }
  // Partial when any list was cut short or unread, or when an invoice's payment was needed and not found.
  const partial = readPartial || missed;
  // Buyers brought over: nothing spent here and no purchase date here; they first came "imported".
  const importedMissed = !importedRead || importedRead.size < imported;
  const out: Ledger = { buyers: new Map([...buyers].map(([e, r]) => [e, { cents: r.cents, last: r.last, channel: r.channel, orders: r.orders }])), partial: partial || importedMissed, at };
  for (const email of importedEmails) {
    if (!deleted.has(email) && !out.buyers.has(email)) out.buyers.set(email, { cents: 0, last: 0, channel: IMPORTED_CHANNEL, orders: 0 });
  }
  // The copy is kept in one step with a second look at who was deleted, so somebody deleted while this was read is never
  // put back in it (their deletion writes their print before it lets the copy go, forgetLedgerCopy), and a store erased
  // meanwhile gets no copy back. A store with no list (from before lists) has nobody to look up, and one given its list
  // by a deletion meanwhile would not be asked: no copy naming anybody is kept for it.
  if (store.statsId && isRedisConfigured() && !importedMissed && (store.listId || !out.buyers.size)) {
    const key = ledgerKey(store.statsId);
    const rows: Row[] = [...out.buyers].map(([e, r]) => [e, r.cents, r.last, r.channel, r.orders]);
    const text = underText(store, { p: partial, r: rows, t: at, v: LEDGER_SHAPE });
    const names = rows.map(([e]) => e);
    // Whoever bought again after their deletion has a print that the step would find: they are asked about after it.
    const never = names.filter((email) => !deleted.has(email));
    let said = false;
    if (!store.listId || !never.length) said = (await setWhileStoreLive(store, key, text, LEDGER_SECONDS).catch(() => "unknown")) !== "unknown";
    else {
      const gone = await keepUnlessErasedWhileLive(store, key, store.listId, text, LEDGER_SECONDS, never).catch(() => null);
      said = gone !== null;
      for (const email of gone ?? []) out.buyers.delete(email);
    }
    // The step did not say, or somebody came back: looked at again, everybody or only them. Deleted since: they go, and the copy.
    const ask = said ? names.filter((email) => deleted.has(email)) : names;
    if (ask.length) {
      const now = await deletionsAmong(store.listId, ask);
      const again = ask.filter((email) => now.get(email) !== deleted.get(email));
      for (const email of again) out.buyers.delete(email);
      if (again.length) await redisPipeline([["DEL", key]]);
    }
  }
  return out;
}

/** Whether one address is in what the three narrowings ask for. */
export function keeps(narrow: Narrow, ledger: Ledger, now = Date.now()): (email: string) => boolean {
  return (email) => {
    const row = ledger.buyers.get(normaliseEmail(email));
    if (narrow.minSpent > 0 && (row?.cents ?? 0) < narrow.minSpent) return false;
    if (narrow.channel && (!row || row.channel !== narrow.channel)) return false;
    // Has bought, and not in these days: the ones who went quiet, not the ones who never bought.
    if (narrow.quietDays > 0 && (!row || row.last >= now - narrow.quietDays * 86_400_000)) return false;
    // Bought here in these days (461 [EL5]): the buyers still active. Never someone who never bought.
    if (narrow.activeDays && (!row || !row.last || row.last < now - narrow.activeDays * 86_400_000)) return false;
    // One group of the store's buyers (lib/rfm-rules.ts, 270 [GR1], unit 3b), worked out from the same row.
    if (narrow.group && (!row || rfmGroup(row, now) !== narrow.group)) return false;
    return true;
  };
}

/** The channels the store's buyers first came from, the most buyers first: the choices "first found you through" offers. */
export function ledgerChannels(ledger: Ledger): string[] {
  const by = new Map<string, number>();
  for (const row of ledger.buyers.values()) by.set(row.channel, (by.get(row.channel) ?? 0) + 1);
  return [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([channel]) => channel);
}

/**
 * The narrowing for an audience: null when there is none, so nothing is read
 * from Stripe. `count`, when given, counts that reading first (buyerLedger).
 */
export async function keepFor(store: Store, narrow: Narrow | null | undefined, count?: (units: number) => Promise<boolean>): Promise<((email: string) => boolean) | undefined> {
  if (!isNarrowed(narrow)) return undefined;
  return keeps(narrow, await buyerLedger(store, count));
}

// ------------------------------------------------------------ saved groups

function parseSegment(raw: unknown): Segment | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<Segment>;
    if (typeof value.id !== "string" || !SEGMENT_ID.test(value.id) || typeof value.name !== "string" || !value.name) return null;
    return {
      id: value.id,
      name: value.name.slice(0, MAX_SEGMENT_NAME),
      who: WHO.includes(value.who as Who) ? (value.who as Who) : "all",
      productId: typeof value.productId === "string" ? value.productId : "",
      notProductId: typeof value.notProductId === "string" ? value.notProductId : "",
      label: typeof value.label === "string" ? readTags([value.label])[0] ?? "" : "",
      ...readNarrow(value),
    };
  } catch {
    return null;
  }
}

const byName = (a: Segment, b: Segment) => a.name.localeCompare(b.name);

/**
 * The store's saved groups, by name. HVALS answers an empty list when there
 * are none, never another shape: a reply missing, of another shape or with a
 * member that is not a string is unknown and throws UnknownReplyError
 * (CX-123 rule 24), so neither MAX_SEGMENTS nor the id of a group saved again
 * is decided on it (saveSegment).
 */
export async function listSegments(listId: string | null): Promise<Segment[]> {
  if (!listId || !isRedisConfigured()) return [];
  const raw = stringList(repliesFor(await redisPipeline([["HVALS", segmentsKey(listId)]]), 1)?.[0]);
  if (!raw) throw new UnknownReplyError("a store's saved groups");
  const segments = raw.map((value) => {
    const segment = parseSegment(value);
    // An unreadable kept member is unknown, never an absent group for the cap or name lookup.
    if (!segment) throw new UnknownReplyError("a store's saved group");
    return segment;
  });
  return segments.sort(byName);
}

/** listSegments, with null for a reply in an unknown shape; any other failure is thrown as it was. */
async function listSegmentsKnown(listId: string | null): Promise<Segment[] | null> {
  return listSegments(listId).catch((error: unknown) => {
    if (error instanceof UnknownReplyError) return null;
    throw error;
  });
}

export type SegmentResult = { ok: true; segments: Segment[] } | { ok: false; reason: "name" | "empty" | "product" | "full" | "setup" | "unavailable" };

/** Saves a group under a name; the same name again replaces it. */
export async function saveSegment(store: Store, raw: Record<string, unknown>): Promise<SegmentResult> {
  if (!store.listId || !isRedisConfigured()) return { ok: false, reason: "setup" };
  const name = typeof raw.name === "string" ? raw.name.replace(/\s+/g, " ").trim().slice(0, MAX_SEGMENT_NAME) : "";
  if (!name) return { ok: false, reason: "name" };
  const who: Who = WHO.includes(raw.who as Who) ? (raw.who as Who) : "all";
  const productId = typeof raw.productId === "string" && raw.productId ? raw.productId : "";
  const notProductId = typeof raw.notProductId === "string" && raw.notProductId ? raw.notProductId : "";
  if ((productId && !hasProduct(store, productId)) || (notProductId && !hasProduct(store, notProductId))) return { ok: false, reason: "product" };
  const narrow = readNarrow(raw.narrow);
  const label = typeof raw.label === "string" ? readTags([raw.label])[0] ?? "" : "";
  if (who === "all" && !productId && !notProductId && !label && !isNarrowed(narrow)) return { ok: false, reason: "empty" };
  // Unknown is never "no groups": neither the cap nor the id of a name saved again is chosen on it (CX-123 rule 30).
  const existing = await listSegmentsKnown(store.listId);
  if (!existing) return { ok: false, reason: "unavailable" };
  const same = existing.find((s) => s.name.toLowerCase() === name.toLowerCase());
  if (!same && existing.length >= MAX_SEGMENTS) return { ok: false, reason: "full" };
  const segment: Segment = { id: same?.id ?? randomBytes(6).toString("hex"), name, who, productId, notProductId, label, ...narrow };
  const written = countOf(repliesFor(await redisPipeline([["HSET", segmentsKey(store.listId), segment.id, JSON.stringify(segment)]]), 1)?.[0]);
  // HSET answers how many fields it added: any other reply is unknown, never "saved". The group read before is put back
  // (or a new one taken back), so "not saved" stays true (Claude 6 on #2892, CX-123 rule 24).
  if (written === null) {
    await redisPipeline([same ? ["HSET", segmentsKey(store.listId), same.id, JSON.stringify(same)] : ["HDEL", segmentsKey(store.listId), segment.id]]);
    return { ok: false, reason: "unavailable" };
  }
  // The groups as they are after; when they cannot be read, those read before with this one in its place.
  const after = await listSegmentsKnown(store.listId);
  return { ok: true, segments: after ?? [...existing.filter((s) => s.id !== segment.id), segment].sort(byName) };
}

export async function removeSegment(store: Store, id: unknown): Promise<Segment[]> {
  if (store.listId && typeof id === "string" && SEGMENT_ID.test(id) && isRedisConfigured()) {
    await redisPipeline([["HDEL", segmentsKey(store.listId), id]]);
  }
  return listSegments(store.listId);
}

/**
 * Lets the one-hour copy of the store's buyers go (lib/person-erasure.ts),
 * so a deleted person is not in it: it is read again from Stripe when next
 * needed, without them in the list's own records.
 */
export async function forgetLedgerCopy(statsId: string | null): Promise<number> {
  if (!statsId || !isRedisConfigured()) return 0;
  const gone = countOf(repliesFor(await redisPipeline([["DEL", ledgerKey(statsId)]]), 1)?.[0]);
  // Never 0 removed on a reply of another shape (CX-123 rule 24): thrown, so the erasure says this part did not finish (lib/person-erasure.ts).
  // One key: only 0 or 1 is a possible answer.
  if (gone === null || gone > 1) throw new UnknownReplyError("the deletion of the buyers' ten-minute copy");
  return gone;
}
