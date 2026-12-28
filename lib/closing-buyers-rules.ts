/**
 * A store closing fairly for the people who bought from it (queue item 307
 * [EC1], owner's request of 23 October 2026, 15h58 Fortaleza, and its
 * complement of 30 October 2026, 13h12 Fortaleza). The figures and the words;
 * the server side is lib/closing-holds.ts, lib/closing-buyers.ts and
 * lib/closing-refunds.ts. Browser-safe: the studio and the checkout read these
 * too.
 *
 * What it changes, against what lib/plan-closing.ts did before:
 *
 *   1. Before buying, every buyer of something that lasts (a course, a
 *      download, a private podcast, a community, a membership) reads one
 *      fixed sentence, drawn here and never by the creator: access comes from
 *      the store on Marktmorgen, and if the store closes we email its buyers
 *      at least BUYER_NOTICE_DAYS days first, up to the closing's cap
 *      (buyerNoticeCap), which the Terms state.
 *   2. On the day a plan ends, not on the closing day, no member is charged
 *      again until the closing: Stripe's own pause of collection with its
 *      invoices voided, on the creator's account (lib/closing-holds.ts). The
 *      members keep their access. A plan started again before the closing
 *      resumes each one exactly as it was, with nothing charged for the days
 *      in between.
 *   3. On the closing day every membership and payment plan ends at once,
 *      not at the end of its period.
 *   4. Time members paid for past the closing day is shown to the creator
 *      (UNUSED, below), with a button that gives it back from the creator's
 *      own Stripe account; whatever is left on the closing day is given back
 *      by the code that day, the same amounts, once. A balance that does not
 *      cover it is never made up by Marktmorgen: the member is told, with the
 *      creator's contact.
 *   5. BUYER_NOTICE_DAYS days before the closing every buyer gets one
 *      service email from Marktmorgen; if the plan is started again after
 *      it, one short email says the store stays.
 *   6. The creator's notices and studio say all of that, with the dates.
 */

import type { Tier } from "@/lib/plan";
import { ORDERS_INCLUDED, TRIAL_ORDERS } from "@/lib/order-rules";

const DAY_MS = 86_400_000;

/** Days before the closing every buyer is told, at the least. The creator's last notice is the same week (lib/plan-closing-rules.ts, WARN_WEEK_DAYS). */
export const BUYER_NOTICE_DAYS = 7;
/**
 * The buyers' notices start this many days before the BUYER_NOTICE_DAYS, so
 * that a store with many buyers, told over more than one daily run, still
 * closes on its day. A closing never comes sooner than BUYER_NOTICE_DAYS
 * after the last of them went out (lib/plan-closing.ts).
 */
export const BUYER_SEND_DAYS = 1;
/**
 * Plans that end on or after this day (31 October 2026, UTC) have their
 * buyers told before the closing: the day after this item was built, while
 * no plan was on sale.
 */
export const BUYER_NOTICE_FROM = Date.UTC(2026, 9, 31);
/**
 * Each buyer told takes two emails of the store's closing at the most: the
 * notice, and either "the store stays" or "your refund could not be made".
 */
export const EMAILS_PER_BUYER_PER_ENDING = 2;
/**
 * The cap on one closing's buyers, set before any of them is written to
 * (lib/closing-credit.ts): the orders a store of its plan may take in
 * BUYER_CAP_MONTHS months at full use (every buyer comes from at least one
 * order), and a free trial's orders for a store that never paid. A
 * post-cancellation funded exposure, the company's, at its cap
 * (docs/funded-exposure-review.md; tests/plan-cost-registry.ts,
 * closingBuyersCost): the price list of 18 October 2026 has no room to carry
 * it at every payment, so whether it moves into the closure line is the
 * owner's. Addresses past the cap are not written to, and are counted for
 * the creator, who is asked to tell them (never silent).
 */
export const BUYER_CAP_MONTHS = 24;

export function buyerNoticeCap(tier: Tier, paid: boolean): number {
  return paid ? (ORDERS_INCLUDED[tier] ?? ORDERS_INCLUDED.creator) * BUYER_CAP_MONTHS : TRIAL_ORDERS;
}

/**
 * Whether the plan that ended was paid for, as the store's record last said:
 * a plan that ends keeps the trial's end it last ran with (lib/store.ts,
 * setSubscription), which is none once a plan has been paid for.
 */
export function paidBefore(store: { trialEnds?: number }): boolean {
  return !(Number(store.trialEnds) > 0);
}

/** Pages of a hundred checkouts read for one store in one daily run. The rest are read the next day. */
export const BUYER_PAGES_PER_RUN = 20;
/** Pages of a hundred memberships held or released for one store in one run; the next run carries on from where this one stopped. */
export const HOLD_PAGES_PER_RUN = 50;
/** Memberships held, released or refunded at once, so one store's run stays inside the daily job's minute. */
export const MEMBERS_AT_ONCE = 5;
/**
 * The calls to the creator's Stripe account one member's closing takes at
 * the most, outside the end itself (which its order already pays for:
 * tests/plan-cost-registry.ts, ORDER_RENEWAL_STOP): its open and draft
 * invoices listed, its last paid invoice read, its hold, its release, and
 * its refund (the payment, the refunds made, the refund). One more is taken
 * for each invoice voided or kept as a draft, and for each paid one looked at
 * whose lines Stripe did not give whole. Taken from the closing's call
 * budget before each call (lib/closing-holds.ts); past it a member is not
 * held and is counted for the creator, never silently.
 */
export const STRIPE_CALLS_PER_MEMBER = 8;
/** Of those, the calls a member's refund takes (its payment, the refunds made, the refund), set aside when it is held so nothing else can use them. */
export const REFUND_CALLS_PER_MEMBER = 3;
/** The most members' payments refunded together in one request to the studio. */
export const REFUNDS_PER_REQUEST = 200;

/**
 * The fixed sentence, part 1: at checkout and on the receipt of everything a
 * buyer keeps coming back to. Drawn by the code; the creator cannot change
 * it or leave it out. Plain US English, about grade 7.
 */
export const CLOSING_ACCESS_SENTENCE =
  `Your access is provided by this store on Marktmorgen. If the store closes, we email its buyers at least ${BUYER_NOTICE_DAYS} days before, up to a limit set by its plan, so they can download what can be downloaded.`;
/** Where the Terms explain that limit, and the words that lead there (a link on a page, the address in an email). */
export const CLOSING_TERMS_PATH = "/terms#closing-members";
export const CLOSING_TERMS_WORDS = "Our Terms explain the limit";

/** The Stripe subscription fields these rules read. */
export type HeldSub = {
  id?: unknown;
  status?: unknown;
  metadata?: Record<string, string> | null;
  pause_collection?: { behavior?: unknown; resumes_at?: unknown } | null;
};

/** States a subscription can still be charged in. */
const CHARGEABLE = new Set(["active", "trialing", "past_due", "unpaid", "incomplete"]);

export function chargeable(sub: HeldSub): boolean {
  return typeof sub.status === "string" && CHARGEABLE.has(sub.status);
}

/** A payment plan (installments for one product), told apart from a membership: it buys a thing, not time. */
export function isPaymentPlan(sub: HeldSub): boolean {
  const meta = sub.metadata ?? {};
  return meta.kind === "plan" || Boolean(meta.ends_after);
}

/**
 * The update that holds one subscription's charges from the day the plan
 * ended: Stripe's pause of collection, its invoices voided, with no day to
 * resume on (resumed only by us). A pause the member chose themselves
 * (lib/membership-pause.ts) is kept in the metadata, to be put back as it
 * was; while the hold lasts its doors are open, since nothing is charged.
 */
export function holdBody(sub: HeldSub, endedAt: number): URLSearchParams {
  const body = new URLSearchParams({ "pause_collection[behavior]": "void", "metadata[store_hold]": String(endedAt) });
  const own = sub.pause_collection;
  const resumes = own && typeof own === "object" ? Number(own.resumes_at) : 0;
  if (Number.isFinite(resumes) && resumes > 0 && !sub.metadata?.store_hold) body.set("metadata[hold_member_resumes]", String(Math.floor(resumes)));
  return body;
}

/**
 * The update that lets one go again when the plan is started before the
 * closing: exactly as it was. A pause the member chose that has not ended
 * is put back with its own day; otherwise collection simply resumes, and the
 * voided invoices of the days between are never charged (Stripe: voided
 * invoices create no charge).
 */
export function releaseBody(sub: HeldSub, nowSeconds: number): URLSearchParams {
  const resumes = Number(sub.metadata?.hold_member_resumes ?? 0);
  const body = new URLSearchParams({ "metadata[store_hold]": "", "metadata[hold_member_resumes]": "" });
  if (Number.isFinite(resumes) && resumes > nowSeconds) {
    body.set("pause_collection[behavior]", "void");
    body.set("pause_collection[resumes_at]", String(Math.floor(resumes)));
  } else body.set("pause_collection", "");
  return body;
}

/** One member's last payment, kept from the day the plan ended until the closing (lib/closing-holds.ts). */
export type PaidPeriod = {
  /** The invoice paid, and the payment it was paid by when Stripe named it. */
  inv: string;
  pi?: string;
  /**
   * `pi` was proven the invoice's only payment when it was held (#4428): its own payment_intent with no list of
   * payments beside it, or the sole paid one of a whole list of rows that all read. A `pi` without it (held before
   * #4428, which kept the first paid one) is a hint only, and the refund reads the invoice's payments again (Codex X5).
   */
  one?: 1;
  /** What its membership line came to, its share of the tax with it, in the currency's smallest unit, and the currency. */
  amt: number;
  /** What the whole invoice took: a refund never goes past it. */
  tot?: number;
  cur: string;
  /** The period it paid for, in seconds. */
  ps: number;
  pe: number;
  /** The member's address, for the one email that says a refund could not be made. */
  e: string;
  /**
   * What became of the refund: done, short (the balance did not cover it:
   * tried again, until the closing day makes it final, `f`), disputed,
   * pending at Stripe, none (nothing left to give), over (past the closing's
   * call budget: counted for the creator).
   */
  r?: "done" | "short" | "disputed" | "pending" | "none" | "over";
  f?: 1;
  /** What was given back, when done or pending; what was to be, when short. */
  back?: number;
  want?: number;
  /** The member was emailed that their refund could not be made. */
  m?: 1;
  /**
   * That same letter also said the membership may keep renewing (a store closed without Stripe before its renewals
   * were stopped): the renewals letter is not sent to this address again (Claude 1 cloud's review of #3463).
   */
  n?: 1;
};

/**
 * The part of a payment a member paid for past the closing day, in the
 * currency's smallest unit: the payment times the share of its period that
 * lies after the day, rounded to the nearest unit. Nothing for a period that
 * ends by then, for a period of no length, or for a payment of nothing.
 */
export function unusedOf(paid: Pick<PaidPeriod, "amt" | "ps" | "pe">, closingDayMs: number): number {
  const day = Math.floor(closingDayMs / 1000);
  const length = paid.pe - paid.ps;
  if (!Number.isFinite(length) || length <= 0 || !(paid.amt > 0) || paid.pe <= day) return 0;
  const after = paid.pe - Math.max(day, paid.ps);
  return Math.min(paid.amt, Math.round((paid.amt * after) / length));
}

/**
 * What is given back for it, now that `refunded` has been already (by the
 * creator, at Stripe or here): never more than the unused part in all, so a
 * member is never given the same time back twice.
 */
export function stillToGive(unused: number, refunded: number): number {
  return Math.max(0, unused - Math.max(0, refunded));
}

/** A line of an invoice, as either API version gives it. */
type InvoiceLine = {
  amount?: unknown;
  discount_amounts?: { amount?: unknown }[] | null;
  proration?: unknown;
  type?: unknown;
  period?: { start?: unknown; end?: unknown } | null;
  parent?: { type?: unknown; subscription_item_details?: { proration?: unknown } | null } | null;
};

/**
 * A paid invoice's membership: the line that is the subscription's own
 * period, never a proration (a plan changed mid-period), and its period. Its
 * worth is what was really paid for it: the line's amount less its discounts
 * (a coupon), as its share of what the invoice took (amount_paid, tax and all)
 * against every line's own net. Null when there is none, or the invoice took
 * nothing.
 */
export function membershipLineOf(invoice: { lines?: { data?: InvoiceLine[]; has_more?: unknown } | null; subtotal?: unknown; total?: unknown; amount_paid?: unknown }): { amt: number; ps: number; pe: number } | null {
  const page = invoice.lines;
  // Sharing amount_paid over only one page can give the membership another item's money. A missing or cut list
  // is unknown, so the closing retries before any hold or refund; a complete empty list still has no membership.
  if (!Array.isArray(page?.data) || page.has_more !== false) {
    throw new Error("a paid invoice's complete line list could not be read");
  }
  const lines = page.data;
  // Every subscription line that is not a proration is the membership's own, read by what it is, never by whether its
  // figures read (coordinator 7405): if any of them has an amount (net, below) or a period that is text, NaN, past a
  // safe integer or missing, or an end not after its start, the membership could not be read, so it throws (the member
  // is tried again, f:) and an older invoice's period is never taken for it. Then the first that cost something once its
  // discounts are off is the paid one, so an item of US$0, or one a coupon made free, listed first never hides it
  // (coordinator 7091257612); none is no paid membership.
  const owns = lines.filter((line) => {
    // What the line is for: its type, or its parent's in newer API versions, where null is a line no subscription made.
    if (typeof line.type !== "string" && line.parent !== null && typeof line.parent?.type !== "string") throw new Error("a paid invoice line does not say what it is for");
    const prorated = line.proration ?? line.parent?.subscription_item_details?.proration;
    const proration = prorated === true;
    const subscription = line.type === "subscription" || line.parent?.type === "subscription_item_details";
    if (subscription && typeof prorated !== "boolean") throw new Error("a paid invoice line does not say whether it is a proration");
    return subscription && !proration;
  });
  for (const line of owns) {
    const start = line.period?.start, end = line.period?.end;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || (end as number) <= (start as number)) throw new Error("a paid invoice's membership period could not be read");
  }
  // Every line's money is read as whole smallest units (rule 24): an amount or a discount that is text, a fraction,
  // past a safe integer, or a negative discount, is money that could not be read, never zero, so the share is not
  // made up; it throws, and the closing tries the member again (lib/closing-holds.ts, f:). The same for what the
  // invoice took (Codex G-20261119-0634).
  const net = (line: InvoiceLine) => {
    if (!Number.isSafeInteger(line.amount)) throw new Error("a paid invoice line's amount could not be read");
    const discounts = line.discount_amounts ?? [];
    if (!Array.isArray(discounts) || discounts.some((discount) => !Number.isSafeInteger(discount?.amount) || (discount.amount as number) < 0)) throw new Error("a paid invoice line's discounts could not be read");
    const amount = discounts.reduce((sum, discount) => sum - (discount.amount as number), line.amount as number);
    if (!Number.isSafeInteger(amount)) throw new Error("a paid invoice line's net amount could not be read");
    return amount;
  };
  const own = owns.find((line) => net(line) > 0);
  if (!own) return null;
  const ps = own.period!.start as number, pe = own.period!.end as number;
  const nets = lines.reduce((sum, line) => sum + net(line), 0);
  if (!Number.isSafeInteger(nets)) throw new Error("a paid invoice's line total could not be read");
  const paid = invoice.amount_paid;
  if (!Number.isSafeInteger(paid) || (paid as number) < 0) throw new Error("what a paid invoice took could not be read");
  if (paid === 0) return null;
  // Money taken for lines that come to nothing together: which of it was the membership's cannot be told.
  if (nets <= 0) throw new Error("a paid invoice's lines could not be read against what it took");
  const amt = Math.round((net(own) * (paid as number)) / nets);
  return amt > 0 ? { amt, ps, pe } : null;
}

/** Totals by currency, for a creator to read. */
export function totalsOf(rows: { amount: number; cur: string }[]): { cur: string; amount: number }[] {
  const by = new Map<string, number>();
  for (const row of rows) if (row.amount > 0) by.set(row.cur, (by.get(row.cur) ?? 0) + row.amount);
  return [...by].map(([cur, amount]) => ({ cur, amount })).sort((a, b) => a.cur.localeCompare(b.cur));
}

/** The day the buyers' notices may start, for a closing on `day` (ms). */
export function buyersStartOn(day: number): number {
  return day - (BUYER_NOTICE_DAYS + BUYER_SEND_DAYS) * DAY_MS;
}

/** The closing day, given the day the last buyer was told: never sooner than BUYER_NOTICE_DAYS after. */
export function afterBuyersTold(day: number, toldDone: number | undefined): number {
  return toldDone ? Math.max(day, toldDone + BUYER_NOTICE_DAYS * DAY_MS) : day;
}

const dateWords = (ms: number) => new Date(ms).toLocaleDateString("en-US", { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });

export type BuyerLetter = { subject: string; text: string };

/**
 * The one service email to a buyer, BUYER_NOTICE_DAYS days before the
 * closing at the least. Not marketing: no offer, no urgency words, no figure
 * but the date and, for a member, their own amount.
 */
export function buyerNotice(input: {
  store: string;
  storeUrl: string;
  day: number;
  contact: string;
  /** For a member who paid for time past the day: what is given back, already written as money. */
  refund?: string;
  member?: boolean;
  /** Whether that member's payments were paused (lib/closing-holds.ts). One Stripe refused, or past the closing's budget, may still be charged. */
  paused?: boolean;
}): BuyerLetter {
  const day = dateWords(input.day);
  return {
    subject: `${input.store} closes on ${day}`,
    text: [
      `You bought from ${input.store}, a store on Marktmorgen. The store closes on ${day}.`,
      "",
      "After that day, what you got from it will no longer open here. Until then, you can",
      "download what can be downloaded: files, podcast episodes, course certificates and",
      "the work you handed in. Go to the store, open what you bought and save a copy:",
      "",
      input.storeUrl,
      "",
      ...(input.member
        ? [
            ...(input.paused === false
              ? [
                  "We could not pause your membership payments, so you may still be charged until that day.",
                  `If you are charged before then, ${input.store} has been asked to refund you. You keep`,
                  "your access until that day.",
                ]
              : ["Your membership payments have stopped: nothing more will be charged, and you keep", "your access until that day."]),
            ...(input.refund
              ? [`You paid for time after that day. ${input.refund} will be given back to you from the store's`, "own Stripe account by that day. If it cannot be, we will email you."]
              : []),
            "",
          ]
        : []),
      `Questions about what you bought go to ${input.store}: ${input.contact}`,
      "",
      `You are getting this one email because you bought from ${input.store} and its access`,
      "depends on the store being open. It is not a newsletter, and there is nothing to",
      "stop.",
    ].join("\n"),
  };
}

/** The short email when the store's plan was started again after the notice. */
export function staysOpenLetter(input: { store: string; storeUrl: string; contact: string }): BuyerLetter {
  return {
    subject: `${input.store} is staying open`,
    text: [
      `We wrote to you that ${input.store} would close. It is staying open: you do not need to do`,
      "anything, and what you bought works as before.",
      "",
      input.storeUrl,
      "",
      `Questions go to ${input.store}: ${input.contact}`,
    ].join("\n"),
  };
}

/** The email to a member whose refund the store's balance did not cover. */
export function refundShortLetter(input: { store: string; amount: string; contact: string }): BuyerLetter {
  return {
    subject: `Your refund from ${input.store} could not be made`,
    text: [
      `${input.store} closed today. You had paid for time after today, and ${input.amount} was to be`,
      "given back to you from the store's own Stripe account. The store's balance did not",
      "cover it, so the refund could not be made.",
      "",
      `Marktmorgen does not hold the store's money and cannot make the refund. Please contact`,
      `${input.store} directly: ${input.contact}`,
    ].join("\n"),
  };
}

/**
 * The email to a member whose refund was not made on the closing day because
 * the closing's limit of calls to Stripe did not reach it: said as that, not
 * as a balance that did not cover it. `amount` is what was left to give,
 * which the creator may have refunded already at Stripe.
 */
export function refundUnmadeLetter(input: { store: string; amount: string; contact: string }): BuyerLetter {
  return {
    subject: `Your refund from ${input.store} was not made automatically`,
    text: [
      `${input.store} closed today. You had paid for time after today, and up to ${input.amount} of it`,
      "was to be given back to you from the store's own Stripe account. We could not make this",
      "refund automatically, so it was not made.",
      "",
      `If ${input.store} has not refunded it to you already, please contact them directly: ${input.contact}`,
      "",
      "Marktmorgen does not hold the store's money and cannot make the refund.",
    ].join("\n"),
  };
}

/**
 * The email to a member whose paid time was not given back because the store's Stripe never answered by the
 * closing's deadline or was disconnected from Marktmorgen (DONO-3, lib/plan-closing.ts): said as that, with the day the store closed, never "today"
 * (it closed days before), and as a refund that may not have been made (a refund Stripe did not answer about may
 * have been made). `amount` is what was left to give.
 */
export function refundLapsedLetter(input: { store: string; amount: string; contact: string; closedOn: number; renewals?: boolean }): BuyerLetter {
  // Closed also before the renewals were stopped: both said in this one letter, so a member already told of the
  // closing gets one follow-up, the one its notice paid for (EMAILS_PER_BUYER_PER_ENDING; Claude 1 cloud on #3463).
  if (input.renewals) {
    return {
      subject: `Your refund from ${input.store} may not have been made, and your membership may keep renewing`,
      text: [
        `${input.store} closed on ${dateWords(input.closedOn)}. You had paid for time after that day, and up to ${input.amount}`,
        "of it was to be given back to you from the store's own Stripe account.",
        "We could not reach the store's Stripe account, so we could not make this refund or check whether it was made.",
        "We also could not stop your membership's renewals or check whether they were stopped. Your card may still be charged.",
        "",
        `If ${input.store} has not refunded it to you already, or to stop your membership, please contact them directly: ${input.contact}`,
        "If they do not answer about the renewals, your card issuer can stop the payments.",
        "",
        "Marktmorgen does not hold the store's money and cannot make the refund or stop these payments.",
      ].join("\n"),
    };
  }
  return {
    subject: `Your refund from ${input.store} may not have been made`,
    text: [
      `${input.store} closed on ${dateWords(input.closedOn)}. You had paid for time after that day, and up to ${input.amount}`,
      "of it was to be given back to you from the store's own Stripe account.",
      "We could not reach the store's Stripe account, so we could not make this refund or check whether it was made.",
      "",
      `If ${input.store} has not refunded it to you already, please contact them directly: ${input.contact}`,
      "",
      "Marktmorgen does not hold the store's money and cannot make the refund.",
    ].join("\n"),
  };
}

/**
 * Claude 3's M2 on #3463: a store closed without Stripe before its members' renewals were stopped there. The
 * membership lives on the creator's own Stripe account, so it may keep charging; the member is told how to stop it.
 */
export function renewalsUnstoppedLetter(input: { store: string; contact: string; closedOn: number }): BuyerLetter {
  return {
    subject: `Your membership with ${input.store} may keep renewing`,
    text: [
      `${input.store} closed on ${dateWords(input.closedOn)}.`,
      "We could not reach the store's Stripe account, so we could not stop your membership's renewals or check whether they were stopped. Your card may still be charged.",
      "",
      `To stop it, please contact ${input.store} directly: ${input.contact}`,
      "If they do not answer, your card issuer can stop the payments.",
      "",
      "Marktmorgen does not hold the store's money and cannot stop or refund these payments.",
    ].join("\n"),
  };
}

const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/**
 * A service email as HTML beside its text (accessibility AAA, AX274): the same
 * words, one paragraph a block, links as their own text, dark text on white
 * (#1c1917 on #ffffff, about 17:1) and the footer at #44403c on #f7f5f0
 * (about 9.5:1), at 16px with a line height of 1.6, no image, no layout
 * table. `postal` is the company's address, drawn under it; `subject` is the
 * document's title and the article's name (WCAG 2.4.2), and the language is the
 * English the letter is written in (3.1.1).
 */
export function letterHtml(text: string, postal: string, subject: string): string {
  const title = escape(subject.replace(/[\r\n]+/g, " ").trim().slice(0, 200));
  const blocks = text.split(/\n\s*\n/).map((block) => block.replace(/\n/g, " ").trim()).filter(Boolean);
  const linked = (block: string) => escape(block).replace(/https?:\/\/[^\s<]+/g, (url) => `<a href="${url}" style="color:#4c1d95;text-decoration:underline">${url}</a>`);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head><body style="margin:0;padding:0;background:#f7f5f0">
<div role="article" aria-roledescription="email" aria-label="${title}" lang="en" style="max-width:560px;margin:0 auto;padding:32px 16px;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.6;color:#1c1917">
<div style="background:#ffffff;border-radius:16px;padding:24px">${blocks.map((b) => `<p style="margin:0 0 16px">${linked(b)}</p>`).join("")}</div>
<p style="margin:16px 8px 0;font-size:14px;line-height:1.6;color:#44403c">Marktmorgen, ${escape(postal)}</p>
</div></body></html>`;
}
