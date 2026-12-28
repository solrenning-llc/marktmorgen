/**
 * A creator's affiliates: people who send buyers to the store and earn a
 * share of what those buyers pay.
 *
 * The one rule this file is built around: Marktmorgen never holds, moves or pays
 * out any of this money. Every sale is paid to the creator's own Stripe
 * account, in full, like every other sale here. What is kept is the record —
 * who applied, who the creator let in, which sale came through whose link,
 * what that earns and what the creator says they have paid — and the creator
 * pays their affiliates themselves, however they like. The studio says so,
 * and so does every page an affiliate sees.
 *
 * How a sale is credited:
 *
 *   - an affiliate's link is the store's address with ?via=<code>. Following
 *     it leaves a first-party cookie on the store's own address (proxy.ts)
 *     holding the code and the time. The last link followed wins;
 *   - when the buyer opens a checkout within the store's window, and the code
 *     belongs to someone the creator approved, the affiliate and the share
 *     the product earns today travel with the charge in its metadata. Only
 *     one-off payments are credited: memberships and payment plans are not;
 *   - once Stripe says the checkout is settled, the sale is written down here
 *     with what was paid before tax, read from Stripe. The thanks page and
 *     the five-minute job both do this, so a buyer who never comes back is
 *     still counted, and each sale is written once;
 *   - what it earns is worked out when it is shown, against the refunds on
 *     the creator's Stripe account, so a refunded sale earns nothing and a
 *     partly refunded one earns on what was kept. A chargeback counts the
 *     same way (added 17 October 2026): while the bank holds the disputed
 *     money, and for good once the dispute is lost, that money was not kept,
 *     so it earns nothing; a dispute the creator wins earns again;
 *   - a membership or a payment plan, where the creator credits them (added
 *     12 October 2026, lib/affiliate-setting.ts recurring), carries the
 *     affiliate on its subscription, and each of its paid invoices is read
 *     from the creator's Stripe account when the book is: a membership's
 *     while it is within the months agreed when it was sold, a plan's every
 *     one. Nothing is written for them here;
 *   - a bonus for each goal reached in a calendar month is worked out from
 *     the same lines, so a refund that takes the month back under the goal
 *     takes the bonus back too.
 *
 * What stops it being gamed:
 *
 *   - nobody earns on their own purchase: a sale paid with the affiliate's own
 *     address is written down as such and earns nothing, and a browser signed
 *     in as that affiliate is not credited at all;
 *   - the creator cannot be their own affiliate;
 *   - a click counts once per visitor per day, clicks from one connection are
 *     capped per hour, and the creator's own clicks and known robots are not
 *     counted;
 *   - two affiliates paid at the same address, or signing up with the same
 *     inbox written two ways (a "+" tag, Gmail's dots), and an affiliate
 *     whose link was reached from a paid search ad where the creator does
 *     not allow those, have what they are owed held, out of every payment,
 *     until the creator looks and releases it;
 *   - a purchase paid from the affiliate's inbox written another way is
 *     their own purchase all the same;
 *   - applying needs the address to be real — the application only exists
 *     once its emailed link is opened — and is capped per hour, per
 *     connection and per address.
 *   - where the creator lets buyers join on their own, the proof is the
 *     order itself: the checkout's id, which only the thanks page and the
 *     purchase email carry, is read back from the creator's Stripe account,
 *     and the address that paid is the one that joins.
 *
 * Records, under the store's own stats id so they move with the store:
 *
 *   nl:aff:<id>:people   hash  affiliate id -> the affiliate
 *   nl:aff:<id>:emails   hash  address -> affiliate id
 *   nl:aff:<id>:codes    hash  code -> affiliate id
 *   nl:aff:<id>:clicks   hash  affiliate id -> clicks counted
 *   nl:aff:<id>:paid     hash  affiliate id -> clicks counted that came from a paid search ad
 *   nl:aff:<id>:sales    hash  Stripe reference -> the sale
 *   nl:aff:<id>:payouts  hash  payout id -> what the creator says they paid
 */
import { windowCount, windowCountOf } from "@/lib/window-count";
import { rememberAffiliate } from "@/lib/affiliate-hub";
import { BOOK_KEPT_SLICE, type Paid, backKey as paypalBackKey, paypalPaymentId, readPaidExact, refundedKey as paypalRefundedKey } from "@/lib/paypal-sales";
import { ERASING_KEY, MAX_STORE_BYTES, erasingField, saleHandles, storeForEmailSeen, storeForId, storeIdCommand, storeRef } from "@/lib/store";
import { setWhileStoreLive } from "@/lib/store-live-cache";
import { storeForIdExactly } from "@/lib/store-exact";
import { createHash, randomBytes } from "node:crypto";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
// Every cell of the book follows the platform's one cell rule: quoted always, a leading formula character defused after spaces.
import { csvCell } from "@/lib/csv";
import { NIMBUS_FROM, type SendOutcome, isSenderConfigured, sendEmail, sendEmailOutcome } from "@/lib/email";
import { REFUSED_TRIES, countRefusal, refusedTooOften } from "@/lib/refused-tries";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { giveData, needData } from "@/lib/store-data";
import { orderWrite, orderWriteIfStoreLive } from "@/lib/order-data";
import { dataBytes } from "@/lib/store-data-rules";
import { affiliatePromotionFrom, readAffiliatePromotion, type AffiliatePromotion } from "@/lib/affiliate-promotion";
import { StripeError, onAccount } from "@/lib/stripe-account";
import { STRIPE_LIST_VERSION, hasOwnField, ownField, plainObject, readStripePage, StripeListUnreadable, type StripePage } from "@/lib/stripe-list";
import { STRIPE_TIMEOUT_MS } from "@/lib/fetch-timeout";
import { DISPUTE_SETTLED, DISPUTE_TAKES } from "@/lib/retained-revenue";
import { isSettled } from "@/lib/instant-pay";
import { SITE_URL } from "@/lib/site-url";
import {
  AFFILIATE_CODE_PATTERN,
  type AffiliateSetting,
  MAX_AFFILIATES,
  MAX_COMMISSION,
  MIN_COMMISSION,
  commissionOn,
  commissionRate,
  creditsContacts,
  RECURRING_ALWAYS,
  readViaCookie,
  type Via,
} from "@/lib/affiliate-setting";
import { type Card, productIds, readCardsFor, readListing, readListings } from "@/lib/catalog";
import type { HeldOne, HeldWhy } from "@/lib/affiliate-bulk-words";
import { type BookSizes, IDLE_INVOICES_STUDIO_UNITS, KEPT_INVOICES_STUDIO_UNITS, REFUND_MARKS_PER_READ } from "@/lib/api-read-rules";
import { takeAllowance } from "@/lib/store-allowance";
import { affiliateForCodes, codeOwners, promoCodesOn } from "@/lib/affiliate-codes";
import { MAX_COMMITTED_SHARE, type PartnerShare, type ShareProblem, parsePartnerShare, shareOn, shareProblem, shareReadsExactly } from "@/lib/partner-share";
import {
  NO_TERMS,
  type PartnerTerms,
  type WaitingChange,
  changeNeeds,
  changeOpen,
  endedAt,
  lastDaySeconds,
  readTerms,
  sameShare,
  settleTerms,
  shareRunning,
  stepOf,
  withStep,
} from "@/lib/partner-terms-rules";
import { type Held, LockBusyError, holdLock, withLock } from "@/lib/redis-lock";
import { bondFor, forgetBondCommand, rememberBuyer } from "@/lib/affiliate-bond";
import { offerPartnership } from "@/lib/partner-invites";
import type { Store } from "@/lib/store";
import { plainAmount } from "@/lib/money";
import { alertCreator } from "@/lib/phone-alerts";
import { bumpsFromMeta } from "@/lib/bundle-rules";
import { affiliatesWords } from "@/lib/buyer-words/affiliates";
import { type LeadKind, type LeadReason, type LeadStatus, type SettledLead, leadsKey, parseLead, readRefundMark, settleLeads } from "@/lib/affiliate-lead-rules";
import { readMoves } from "@/lib/call-records";
import { leadWords } from "@/lib/buyer-words/affiliate-leads";
import { formatMoney } from "@/lib/money";
import { LANGUAGES, parseLanguage } from "@/lib/store-language";
import { idleStep, readIdleDays } from "@/lib/affiliate-idle-rules";
import { limitAddress } from "@/lib/request-guard";

/** How long the emailed link to apply or sign in keeps working. */
export const AFFILIATE_LINK_SECONDS = 24 * 60 * 60;
/** How long an affiliate stays signed in on one browser. */
export const AFFILIATE_SESSION_SECONDS = 30 * 24 * 60 * 60;
export const AFFILIATE_TOKEN_PATTERN = /^[0-9a-f]{64}$/;
export const AFFILIATE_ID_PATTERN = /^[0-9a-f]{12}$/;
export const MAX_NOTE_LENGTH = 200;
export const MAX_REFERENCE_LENGTH = 80;
/** Applications from one connection to one store, and for one inbox, per hour. */
const APPLY_IP_LIMIT = 10;
const APPLY_ADDRESS_LIMIT = 5;
/** Clicks counted from one connection to one store per hour. */
const CLICK_IP_LIMIT = 30;
const RATE_WINDOW_SECONDS = 60 * 60;
/** How many pages of a hundred refunds are read when the book is opened. */
export const REFUND_PAGES = 10;
/** And of a hundred disputes, which are far fewer. */
export const DISPUTE_PAGES = 3;
/**
 * Days after a sale (a booked call: after the later of its booking and its call) during which a refund or a dispute
 * can still take its money back, for a sale paid into another Stripe account than the store's, whose refunds readBook
 * cannot read: the longest dispute window the code reads (lib/checkup.ts DISPUTE_DAYS, 180), longer than the plan
 * charges' (lib/refund-reserve-rules.ts DISPUTE_DAYS, 120) and than any hold a creator may set on sales or leads (90).
 * tests/affiliate-book-account-switch.test.ts holds it at least as long as each of them.
 */
export const OTHER_ACCOUNT_DAYS = 180;
// DISPUTE_TAKES, the dispute states that take the money, is lib/retained-revenue.ts's: the numbers read the same set.

/** The cookie an affiliate's own browser is signed in with, one per store. */
export function affiliateCookieName(handle: string): string {
  return `nl_aff_${handle.replace(/[^a-z0-9._-]/g, "")}`;
}

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const peopleKey = (id: string) => `nl:aff:${id}:people`;
const emailsKey = (id: string) => `nl:aff:${id}:emails`;
const codesKey = (id: string) => `nl:aff:${id}:codes`;
const clicksKey = (id: string) => `nl:aff:${id}:clicks`;
const paidClicksKey = (id: string) => `nl:aff:${id}:paid`;
const salesKey = (id: string) => `nl:aff:${id}:sales`;
const payoutsKey = (id: string) => `nl:aff:${id}:payouts`;
/** The sales whose second tier waits for their buyer (buyerUnknown): each reference, scored by when it is next read. */
const unconfirmedKey = (id: string) => `nl:aff:${id}:unconf`;
/** A partner's share of one sale, keyed "<sale reference>:<partner id>". */
const sharesKey = (id: string) => `nl:aff:${id}:shares`;
const linkKey = (token: string) => `nl:aff:link:${sha(`nimbus-aff-link:${token}`).slice(0, 40)}`;
const sessionKey = (token: string) => `nl:aff:session:${sha(`nimbus-aff-session:${token}`).slice(0, 40)}`;
const seenKey = (parts: string) => `nl:aff:seen:${sha(`nimbus-aff-seen:${parts}`).slice(0, 40)}`;
// Counted by the address's connection, as every limit is (lib/request-guard.ts, limitAddress; #4628, Claude 7 on
// #4637): an IPv6 client that steps through its own /64 is one counter, so it cannot add clicks or apply again.
const clickIpKey = (ip: string, id: string) => `nl:rl:aff:click:${sha(`nimbus-aff-click:${limitAddress(ip)}:${id}`).slice(0, 32)}`;
const applyIpKey = (ip: string, handle: string) => `nl:rl:aff:ip:${sha(`nimbus-aff-ip:${limitAddress(ip)}:${handle}`).slice(0, 32)}`;
const applyAddressKey = (email: string) => `nl:rl:aff:addr:${sha(`nimbus-aff-addr:${email}`).slice(0, 32)}`;

export type AffiliateStatus = "pending" | "approved" | "declined" | "removed";

export type Affiliate = {
  id: string;
  email: string;
  /** What their link carries: ?via=<code>. */
  code: string;
  status: AffiliateStatus;
  /** When they applied, and when the creator last decided, in ms. */
  appliedAt: number;
  decidedAt: number;
  /** Where they said they would share the store, in their words. */
  note: string;
  /**
   * A share the creator set for this affiliate alone, in percent, replacing
   * the store's and each product's (lib/affiliate-setting.ts commissionRate).
   * Null: the program's own shares.
   */
  rate: number | null;
  /**
   * When that share last changed (epoch ms, withRate), so a sale confirmed later knows whether the share it was made
   * at is still the one held (owner's decision 6). Absent on a record whose share has not changed since 9 November
   * 2026: a share set then is of an unknown date.
   */
  rateAt?: number;
  /** The PayPal address they asked to be paid at; empty: the address they joined with. */
  paypal: string;
  /**
   * A standing share of every sale of certain products, whoever brought the
   * buyer — what Hotmart calls co-production (lib/partner-share.ts). Null for
   * an ordinary affiliate, which is almost everybody. Somebody can hold both:
   * the two add up, and the cap counts them together.
   */
  share: PartnerShare | null;
  /**
   * When `share` came into force, in whole seconds (Codex G's point 3 on #1924): a sale paid before it is never
   * credited at it (shareAt). Absent on a share that came into force before this was kept, which is taken as in force
   * before any sale noted now, as it always was.
   */
  shareFrom?: number;
  /**
   * The share in force just before `share` came into force (null: none), with when that one came into force (absent:
   * before this was kept), so a sale paid before shareFrom and noted after it earns what was agreed when it was paid
   * (shareAt; Codex G's point 3 on #1924, option c1). One level only: a sale paid before `from` is unknown and waits.
   */
  shareBefore?: { share: PartnerShare | null; from?: number };
  /**
   * What the creator looked at and let through (releaseHold): the paid-search
   * clicks there were then, and the affiliates they shared an address with
   * then. Somebody new sharing it holds it again. Null for anybody never held.
   */
  cleared: { paid: number; with: string[] } | null;
  /**
   * The affiliate whose invitation link they joined through, and the second
   * tier's percent as it stood when they joined (lib/affiliate-setting.ts
   * secondTier). That affiliate earns it on each sale this one brings, on top
   * of this one's own share. Null for everybody else.
   */
  by: { id: string; percent: number } | null;
  /**
   * When they were last warned that they would be removed for bringing no
   * sale and no lead (630 [HN6](3), idleSweep), in seconds; 0 if never.
   */
  warned?: number;
  /**
   * A change to `share` waiting for the partner's yes, and the agreement's
   * history (630 [HN6](39); lib/partner-terms-rules.ts). Absent when there is
   * neither, which is everybody before that item.
   */
  terms?: PartnerTerms;
};

/**
 * What tied a sale to an affiliate:
 *
 *   "click"  they followed the affiliate's link (lib/affiliate-setting.ts);
 *   "code"   they typed a discount code given to that affiliate, with no
 *            click anywhere (lib/affiliate-codes.ts);
 *   "buyer"  they had been credited to that affiliate before, and the creator
 *            asked for their buyers to stay theirs (lib/affiliate-bond.ts);
 *   "contact" nothing else credited it, and the buyer is a confirmed lead
 *            that affiliate brought, where the creator asked for contacts to
 *            earn their affiliate (lib/affiliate-leads.ts contactFor; 630 [HN6](1));
 *   "partner" nobody brought this buyer to them: they hold a standing share
 *            of the product itself (lib/partner-share.ts);
 *   "recurring" a payment of a membership or payment plan sold through their
 *            link, read from its invoice;
 *   "bonus"  a goal reached in a month, not a sale at all;
 *   "tier2"  a sale brought by somebody who joined through their invitation
 *            link: the second tier, worked out when the book is read;
 *   "lead"   not a sale: a confirmed lead, earning the program's fixed amount
 *            per lead (lib/affiliate-leads.ts, added 18 October 2026).
 */
export type Credit = "click" | "code" | "buyer" | "partner" | "contact" | "recurring" | "bonus" | "tier2" | "lead";

/** A sale that came through an affiliate's link. */
export type Referral = {
  /** The Checkout Session, or the one-click payment, that paid for it. */
  ref: string;
  /** The payment behind it, which is what a refund is made against. */
  pi: string;
  aff: string;
  /** When it was paid, in seconds. */
  at: number;
  product: string;
  title: string;
  /** What was paid before tax, in the currency's smallest unit: what the share is taken of. */
  base: number;
  /** What was paid in all, tax included, in the currency's smallest unit. */
  total: number;
  /**
   * What it was paid in, as Stripe says. Sales written down before stores
   * had a choice have none, and were in US dollars.
   */
  currency: string;
  /** The share it earns, in percent, as it was when the buyer paid. */
  rate: number;
  /** Paid with the affiliate's own address: written down, earns nothing. */
  self: boolean;
  /** What credited it: a click, a code, or the buyer being theirs already. */
  how: Credit;
  /** Optional campaign labels recorded at checkout; absent on older records. */
  promotion?: AffiliatePromotion | null;
  /**
   * The second tier on this sale, decided when it was written down (tierFor), since who invited its affiliate is
   * known then: 1 when its buyer is the inviting affiliate or the recruit themselves (inbox or payout address), so no
   * second tier is earned on it. No mark of the buyer is kept. Best effort: a purchase made with another inbox is not
   * recognized. Absent on sales written before 9 November 2026, which are read as they always were.
   */
  tierOff?: 1;
  /**
   * 1 on a sale written since 9 November 2026 whose order named no buyer (or whose affiliates could not be read):
   * its second tier is neither paid nor denied, it waits as "buyer not confirmed", out of what is paid automatically
   * (owner, through Claude 1, 9 November 2026, 15h42); the creator may pay it by hand.
   */
  buyerUnknown?: 1;
  /**
   * The connected Stripe account a Stripe sale was paid into, written with the
   * sale since 13 November 2026; absent on PayPal sales and older records. Its
   * refunds and disputes can only be read there (readBook).
   */
  acct?: string;
  /**
   * 1 together with buyerUnknown when the first tier cannot be judged either: the buyer is not known, or the
   * affiliate's own record does not read, so whether this was their own purchase is not known. Their commission waits
   * as the second tier does (rule 30 on #3485); the re-read decides both.
   */
  selfUnknown?: 1;
};

/**
 * A partner's share of one sale (lib/partner-share.ts).
 *
 * Written for every sale of a product they share in, whoever brought the
 * buyer — which is the whole difference from a Referral, and why it is kept
 * apart rather than squeezed into one. One sale can produce several of these
 * and a Referral besides: the affiliate who brought the buyer, and each
 * partner who shares in the product. They all end up in the same row of the
 * same book, and are paid in the same batch.
 */
export type PartnerEarning = {
  /** The Checkout Session, or one-click payment, that paid for it. */
  ref: string;
  /** The payment behind it, which is what a refund is made against. */
  pi: string;
  /** The partner. */
  aff: string;
  /** When it was paid, in seconds. */
  at: number;
  product: string;
  title: string;
  /** What was paid before tax, in the currency's smallest unit. */
  base: number;
  /** What was paid in all, tax included. */
  total: number;
  currency: string;
  /** The share it earns, in percent, as it stood when the buyer paid. */
  percent: number;
  /** Bought by the partner themselves: written down, earns nothing. */
  self: boolean;
  /** The connected Stripe account the sale was paid into, as on Referral; absent on PayPal sales and older records. */
  acct?: string;
  /**
   * Set when `base` is the part of some lines of an order (notePartners, `lines`): what the whole order paid before
   * tax. A refund names no line, so it is settled against this (settleLine). Absent: `base` is the whole order.
   */
  whole?: number;
};

export type Payout = {
  id: string;
  aff: string;
  /** In the currency's smallest unit. */
  cents: number;
  /** The store's currency when it was written down; US dollars before there was a choice. */
  currency: string;
  /** The day the creator paid it, as they typed it: YYYY-MM-DD. */
  date: string;
  /** Their own note of it: a PayPal id, a bank reference, "cash". */
  reference: string;
  at: number;
};

/** Whether the programme is on and can keep its records. */
export function affiliatesOn(store: Store): boolean {
  return store.affiliates.enabled && Boolean(store.statsId) && isRedisConfigured();
}

/**
 * Whether the programme takes anybody new: on, and the store not switched off after notices about its content
 * (lib/takedown.ts). The one place every way in reads (canApply, buyersJoin, acceptPartnership, openAffiliateLink,
 * invitePartner), so a direct POST is refused as the page is; an affiliate the store already has keeps signing in.
 */
export function takesNewAffiliates(store: Store): boolean {
  return affiliatesOn(store) && !store.suspended;
}

/** Whether people can apply: the programme takes anybody new and its emails can be sent. */
export function canApply(store: Store): boolean {
  return takesNewAffiliates(store) && isSenderConfigured();
}

function parseAffiliate(raw: unknown): Affiliate | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<Affiliate>;
    if (typeof value.id !== "string" || !AFFILIATE_ID_PATTERN.test(value.id)) return null;
    if (typeof value.email !== "string" || typeof value.code !== "string") return null;
    const status: AffiliateStatus =
      value.status === "approved" || value.status === "declined" || value.status === "removed" ? value.status : "pending";
    return {
      id: value.id,
      email: value.email,
      code: value.code,
      status,
      appliedAt: typeof value.appliedAt === "number" ? value.appliedAt : 0,
      decidedAt: typeof value.decidedAt === "number" ? value.decidedAt : 0,
      note: typeof value.note === "string" ? value.note : "",
      rate:
        typeof value.rate === "number" && Number.isInteger(value.rate) && value.rate >= MIN_COMMISSION && value.rate <= MAX_COMMISSION
          ? value.rate
          : null,
      paypal: typeof value.paypal === "string" && EMAIL_PATTERN.test(value.paypal) ? value.paypal : "",
      share: parsePartnerShare(value.share),
      cleared:
        value.cleared && typeof value.cleared === "object"
          ? {
              paid: Math.max(0, Number((value.cleared as { paid?: unknown }).paid) || 0),
              with: (Array.isArray((value.cleared as { with?: unknown }).with) ? ((value.cleared as { with: unknown[] }).with) : [])
                .filter((id): id is string => typeof id === "string" && AFFILIATE_ID_PATTERN.test(id))
                .slice(0, 50),
            }
          : null,
      by: (() => {
        const by = value.by as { id?: unknown; percent?: unknown } | null | undefined;
        if (!by || typeof by !== "object" || typeof by.id !== "string" || !AFFILIATE_ID_PATTERN.test(by.id) || by.id === value.id) return null;
        const percent = Number(by.percent);
        return Number.isInteger(percent) && percent >= 1 && percent <= MAX_COMMISSION ? { id: by.id, percent } : null;
      })(),
      warned: Number.isInteger(value.warned) && Number(value.warned) > 0 ? Number(value.warned) : 0,
      ...(Number.isSafeInteger(value.rateAt) && Number(value.rateAt) > 0 ? { rateAt: Number(value.rateAt) } : {}),
      ...(typeof value.shareFrom === "number" && Number.isSafeInteger(value.shareFrom) && value.shareFrom > 0 ? { shareFrom: value.shareFrom } : {}),
      ...(() => {
        const before = value.shareBefore as { share?: unknown; from?: unknown } | undefined;
        if (!before || typeof before !== "object") return {};
        const from = typeof before.from === "number" && Number.isSafeInteger(before.from) && before.from > 0 ? { from: before.from } : {};
        return { shareBefore: { share: parsePartnerShare(before.share), ...from } };
      })(),
      ...(() => {
        const terms = readTerms(value.terms);
        return terms.change || terms.history.length ? { terms } : {};
      })(),
    };
  } catch {
    return null;
  }
}

/** Where an affiliate is paid through PayPal: the address they asked for, or the one they joined with. */
export function payAddress(affiliate: Pick<Affiliate, "email" | "paypal">): string {
  return affiliate.paypal || affiliate.email;
}

/**
 * Sets, or clears with null, the share one affiliate earns. Written over exactly the record read (changeAffiliate),
 * so a share or a decision written meanwhile is kept.
 *
 * A share of their own that only goes down is written at once: it never raises what a sale promises. A move between
 * their own share and the program's is judged under the program's partner lock, against the terms read exactly now:
 * one that pays no more on any product (paysNoMore: the program's 30% for an own 20%, say) is a reduction too, written
 * without reading the program's people and never refused for them. Any other change is checked against the partners
 * and the commission read exactly now (commissionProblem, #2995 follow-up): over the 90% cap on a product with
 * partners, ShareCapError and nothing written. Unknown reply: UnknownReplyError; the lock not held: LockBusyError;
 * nothing written either way.
 */
/** An affiliate's record with its own share set to `rate`, and the moment it changed when it did (rateAt). */
function withRate(affiliate: Affiliate, rate: number | null): Affiliate {
  return affiliate.rate === rate ? { ...affiliate, rate } : { ...affiliate, rate, rateAt: Date.now() };
}

export async function setAffiliateRate(store: Store, id: string, rate: number | null, charge: Charge = PAID): Promise<Affiliate | null> {
  if (rate !== null && (!Number.isInteger(rate) || rate < MIN_COMMISSION || rate > MAX_COMMISSION)) return null;
  const lowers = (a: Affiliate) => rate !== null && a.rate !== null && rate <= a.rate;
  const plain = await changeAffiliate(store, id, (affiliate) => (lowers(affiliate) ? withRate(affiliate, rate) : null));
  if (!plain) return null;
  if (plain.next) return plain.next;
  if (plain.before.rate === rate) return plain.before;
  return withPartnerLock(store, async (held) => {
    const now = await storeNow(store);
    const lost = () => new LockBusyError("the partner lock was lost before an affiliate's share was written");
    // The terms cannot change while the lock is held (every save of them takes it), so "pays no more" stays true.
    if (!(await holdLock(held))) throw lost();
    const lowered = await changeAffiliate(store, id, (affiliate) => (paysNoMore(now.affiliates, affiliate.rate, rate) ? withRate(affiliate, rate) : null));
    if (!lowered) return null;
    if (lowered.next) return lowered.next;
    if (lowered.before.rate === rate) return lowered.before;
    const problem = await commissionProblem(now, { rate: { id, rate } }, charge);
    if (problem) throw new ShareCapError(problem);
    if (!(await holdLock(held))) throw lost();
    return (await changeAffiliate(store, id, (affiliate) => withRate(affiliate, rate)))?.next ?? null;
  });
}

/**
 * Sets, or clears with null, a partner's standing share of certain products.
 *
 * Whether the share is allowed at all — the cap over everything promised on
 * one product, affiliate commission included — is decided by the caller with
 * lib/partner-share.ts shareProblem, which needs the other partners and the
 * programme's own rates. This only writes what it is given.
 *
 * Shares already earned are untouched by a change here: each one was written
 * down with the percentage it was made at, exactly as a commission is.
 */
export async function setPartnerShare(store: Store, id: string, share: PartnerShare | null): Promise<Affiliate | null> {
  return (await changeAffiliate(store, id, (affiliate) => ({ ...affiliate, share })))?.next ?? null;
}

// ---- A partnership's term: an end date or until revoked (630 [HN6](39)) ----

export type ShareProposal =
  | { ok: true; state: "started" | "same" | "applied" | "waiting" }
  | { ok: false; reason: "unknown" }
  /** The share asked for does not fit what its products already promise (lib/partner-share.ts shareProblem). */
  | { ok: false; reason: "cap"; problem: ShareProblem };

/** Whether two reads of one record hold the same agreement: its status, its share and its terms. */
function sameCommitment(a: Affiliate, b: Affiliate): boolean {
  return a.status === b.status && JSON.stringify(a.share) === JSON.stringify(b.share) && (a.shareFrom ?? null) === (b.shareFrom ?? null) && JSON.stringify(a.shareBefore ?? null) === JSON.stringify(b.shareBefore ?? null) && JSON.stringify(a.terms ?? null) === JSON.stringify(b.terms ?? null);
}

/** What a record keeps of the share it had when another comes into force (shareBefore): that share and its start. */
function beforeOf(affiliate: Pick<Affiliate, "share" | "shareFrom">): { share: PartnerShare | null; from?: number } {
  return { share: affiliate.share, ...(affiliate.shareFrom !== undefined ? { from: affiliate.shareFrom } : {}) };
}

/** A record with these terms, or without the field when there is nothing to keep. */
function withTerms(affiliate: Affiliate, terms: PartnerTerms): Affiliate {
  const { terms: _old, ...rest } = affiliate;
  void _old;
  return terms.change || terms.history.length ? { ...rest, terms } : rest;
}

/** What a proposal makes of the record as it stands (proposePartnerShare). Pure. */
function proposed(affiliate: Affiliate, next: PartnerShare | null, nowSeconds: number): { next: Affiliate; state: "started" | "same" | "applied" | "waiting" } {
  const terms = settleTerms(affiliate.terms ?? NO_TERMS, nowSeconds);
  const current = affiliate.share;
  const withdrawn = (): PartnerTerms =>
    terms.change ? { change: null, history: withStep(terms.history, stepOf("withdrawn", "creator", terms.change.share, nowSeconds)) } : terms;
  let share = current;
  // A share that comes into force here starts earning now (shareAt): an end moved earlier keeps when its share began.
  let from = affiliate.shareFrom;
  let before = affiliate.shareBefore;
  let kept: PartnerTerms;
  let state: "started" | "same" | "applied" | "waiting";
  if (current === null || !shareRunning(current, nowSeconds)) {
    // Nothing runs (no share, or one over by its date or ended by the store): a new share starts at once, as it
    // always has for somebody with none; the one over stays on the record as it ended.
    if (next === null) {
      kept = withdrawn();
      state = "same";
    } else {
      share = next;
      from = nowSeconds;
      before = beforeOf(affiliate);
      kept = { change: null, history: withStep(terms.history, stepOf("started", "creator", next, nowSeconds)) };
      state = "started";
    }
  } else {
    const needs = changeNeeds(current, next, nowSeconds);
    if (needs === "same") {
      kept = withdrawn();
      state = "same";
    } else if (needs === "now") {
      // Only ending a share until revoked gets here while it runs: it ends now, its end kept, so a sale paid before
      // this moment and written down later still earns ("What was already earned is still paid").
      share = next === null ? endedAt(current, nowSeconds) : next;
      if (next !== null) {
        from = nowSeconds;
        before = beforeOf(affiliate);
      }
      kept = { change: null, history: withStep(terms.history, stepOf(next === null ? "revoked" : "changed", "creator", next, nowSeconds)) };
      state = "applied";
    } else {
      kept = { change: { share: next, asked: nowSeconds }, history: withStep(terms.history, stepOf("asked", "creator", next, nowSeconds)) };
      state = "waiting";
    }
  }
  return { next: withTerms({ ...affiliate, share, ...(from !== undefined ? { shareFrom: from } : {}), ...(before !== undefined ? { shareBefore: before } : {}) }, kept), state };
}

/**
 * The creator setting, changing or ending a partner's share under the rules of lib/partner-terms-rules.ts (630
 * [HN6](39)): a new share starts at once; ending one that runs until revoked applies at once (it ends now, its end
 * kept); every other change waits for the partner's yes (answerShareChange) and the share in force stays as it is
 * until then. Saving the share in force again withdraws a waiting change.
 *
 * Under the program's partner lock (withPartnerLock), like every write of a standing share: the share asked for is
 * checked against what its products already promise (partnerShareProblem, this partner's own replaced), the lock
 * confirmed, and the record written over exactly the record read (changeAffiliate), only while its agreement is
 * still the one decided on. Over the cap: "cap", nothing written. The record changed meanwhile, or the lock lost:
 * LockBusyError; an unknown reply: UnknownReplyError; nothing written either way (a lost swap answer is
 * UnknownReplyError: it may have landed). `nowSeconds` is the time of the save.
 */
export async function proposePartnerShare(
  store: Store,
  id: string,
  next: PartnerShare | null,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  charge: Charge = PAID,
): Promise<ShareProposal> {
  if (!store.statsId || !isRedisConfigured() || !AFFILIATE_ID_PATTERN.test(id)) return { ok: false, reason: "unknown" };
  return withPartnerLock(store, async (held) => {
    const found = await readAffiliateExact(store, id);
    if (!found) return { ok: false, reason: "unknown" };
    const plan = proposed(found, next, nowSeconds);
    // What is asked for is checked now, whether it starts at once or waits for a yes (and checked again at the yes).
    if (next !== null && plan.state !== "same") {
      const problem = await partnerShareProblem(store, next, id, charge, nowSeconds);
      if (problem) return { ok: false, reason: "cap", problem };
      if (!(await holdLock(held))) throw new LockBusyError("the partner lock was lost before a partner's share was written");
    }
    const changed = await changeAffiliate(store, id, (now) => {
      if (!sameCommitment(now, found)) throw new LockBusyError("a partner's agreement changed while it was decided");
      const again = proposed(now, next, nowSeconds).next;
      return JSON.stringify(again) === JSON.stringify(now) ? null : again;
    });
    if (!changed) return { ok: false, reason: "unknown" };
    return { ok: true, state: plan.state };
  });
}

/** "cap": a yes the cap no longer allows; "none": nothing (or not the change read) waits for this partner. */
export type ShareAnswer = { ok: true; state: "changed" | "declined" } | { ok: false; reason: "none" | "cap" };

/**
 * Which waiting change a partner read: a digest of the share it proposes and when it was asked. The partner's page
 * sends it with the answer, so a yes (or a no) only ever applies to the very change the partner was shown, never to
 * one the store put in its place after the page was opened.
 */
export function changeIdentity(change: WaitingChange): string {
  const share = change.share ? { percent: change.share.percent, products: [...change.share.products].sort(), until: change.share.until ?? null } : null;
  return createHash("sha256").update(JSON.stringify({ asked: change.asked, share })).digest("hex").slice(0, 32);
}

/**
 * The partner answering a change the creator asked for. Yes applies it, after `allowed` checks the cap again with what
 * the product promises today (a change asked weeks ago may no longer fit); a yes to ending it ends the share now, its
 * end kept. No keeps the share in force. `seen` is the changeIdentity of the change the partner read: when the change
 * waiting now is another one, nothing is applied and the answer is "none". Nothing already earned moves either way.
 *
 * Under the program's partner lock, written over exactly the record read and only while its agreement is the one
 * answered (changeAffiliate): the store changing it meanwhile (a removal needs no lock) means nothing is written and
 * LockBusyError; an unknown reply, UnknownReplyError (the write may have landed).
 */
export async function answerShareChange(
  store: Store,
  id: string,
  yes: boolean,
  seen: string,
  nowSeconds: number,
  allowed: (share: PartnerShare) => Promise<boolean>,
): Promise<ShareAnswer> {
  const none: ShareAnswer = { ok: false, reason: "none" };
  if (!store.statsId || !isRedisConfigured() || !AFFILIATE_ID_PATTERN.test(id)) return none;
  return withPartnerLock(store, async (held) => {
    const found = await readAffiliateExact(store, id);
    // Only a partner still in the program answers; someone removed has nothing left to agree to.
    if (!found || found.status !== "approved") return none;
    const terms = settleTerms(found.terms ?? NO_TERMS, nowSeconds);
    const change = terms.change;
    if (change === null) {
      // A change left unanswered past its wait is written down as lapsed, once.
      if (found.terms?.change) {
        await changeAffiliate(store, id, (now) => (sameCommitment(now, found) ? withTerms(now, settleTerms(now.terms ?? NO_TERMS, nowSeconds)) : null));
      }
      return none;
    }
    if (seen !== changeIdentity(change)) return none;
    let apply: (now: Affiliate) => Affiliate;
    if (!yes) {
      apply = (now) => withTerms(now, { change: null, history: withStep(terms.history, stepOf("declined", "partner", change.share, nowSeconds)) });
    } else {
      if (change.share !== null && !(await allowed(change.share))) return { ok: false, reason: "cap" };
      if (!(await holdLock(held))) throw new LockBusyError("the partner lock was lost before a partner's answer was written");
      const share = change.share ?? (found.share ? endedAt(found.share, nowSeconds) : null);
      // A changed share earns from the yes on (shareAt); an ending keeps when its share began, its end says the rest.
      const from = (now: Affiliate) => (change.share !== null ? { shareFrom: nowSeconds, shareBefore: beforeOf(now) } : {});
      apply = (now) => withTerms({ ...now, share, ...from(now) }, { change: null, history: withStep(terms.history, stepOf("changed", "partner", change.share, nowSeconds)) });
    }
    const changed = await changeAffiliate(store, id, (now) => {
      // The partner's own check ran on what was read; it is never applied over something else behind their back.
      if (!sameCommitment(now, found)) throw new LockBusyError("a partner's agreement changed while they answered");
      return apply(now);
    });
    if (!changed?.next) return none;
    return { ok: true, state: yes ? "changed" : "declined" };
  });
}

/**
 * For the partner's own page: the time it is read at, the change to their share still waiting for their answer (null
 * when none, or when it lapsed), and that change's products by name.
 */
export async function partnerChangeFor(
  store: Store,
  affiliate: Affiliate | null,
): Promise<{ nowSeconds: number; change: WaitingChange | null; titles: string[] }> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const waiting = affiliate?.terms?.change ?? null;
  const change = waiting && changeOpen(waiting, nowSeconds) ? waiting : null;
  const titles = change?.share ? (await readListings(store, change.share.products)).filter((p) => p.priceCents > 0).map((p) => p.title) : [];
  return { nowSeconds, change, titles };
}

/**
 * Whether this partner's share runs to a set end date and still earns. Such a partnership is not ended by the store
 * alone (lib/partner-terms-rules.ts): the store asks for the change, which the partner must accept, or waits for the
 * end date. Only a share "until revoked", or one already over, can be.
 */
export function heldByTerm(affiliate: Pick<Affiliate, "share">, nowSeconds: number): boolean {
  return affiliate.share !== null && affiliate.share.until !== undefined && shareRunning(affiliate.share, nowSeconds);
}

/**
 * Somebody declined or removed by the store. Their share stays on the record as it is: somebody removed earns nothing
 * (notePartners credits only those approved), and letting them back in counts it again against the cap (decide), as
 * it always has on main. A change still waiting for their answer is taken back, and that is written in the history.
 * Pure; never called on a dated share in force (heldByTerm), which the caller refuses first.
 */
function takenOut(affiliate: Affiliate, status: AffiliateStatus, nowSeconds: number): Affiliate {
  const next: Affiliate = { ...affiliate, status, decidedAt: Date.now() };
  if (!affiliate.terms) return next;
  const terms = settleTerms(affiliate.terms, nowSeconds);
  const history = terms.change ? withStep(terms.history, stepOf("withdrawn", "creator", terms.change.share, nowSeconds)) : terms.history;
  return withTerms(next, { change: null, history });
}

/** A share the partner accepted from an invitation, written as the start of its history; any change waiting is replaced. */
function startedBy(terms: PartnerTerms, share: PartnerShare): PartnerTerms {
  return { change: null, history: withStep(terms.history, stepOf("started", "partner", share, Math.floor(Date.now() / 1000))) };
}

/** The last day a share earns on, in the store's language. */
function lastDayIn(store: Store, until: number): string {
  return new Date(lastDaySeconds(until) * 1000).toLocaleDateString(LANGUAGES[parseLanguage(store.language)].locale, {
    month: "long",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  });
}

/**
 * Everybody in this programme who holds a standing share of something, read exactly, for the sales it earns on
 * (notePartners). A record whose share does not read exactly (commitmentReads: parseAffiliate would keep the rest of
 * such a share and drop an end it cannot read, which would earn on sales after the agreement really ended; Codex M on
 * #1924) is unknown, never "no end": UnknownReplyError, so nothing is credited on this read and the sweep keeps the
 * order for its next run, as for any reply it cannot read.
 */
export async function listPartners(store: Store): Promise<Affiliate[]> {
  return [...commitmentsExact(await peopleExact(store)).values()]
    .map((one) => one.affiliate)
    .filter((a) => a.share !== null)
    .sort((a, b) => b.appliedAt - a.appliedAt);
}

/**
 * Whether the fields of a stored record that the cap and the earnings read are exact (Codex G on #1924): its share
 * (lib/partner-share.ts shareReadsExactly) and, when it holds one, its status. parseAffiliate makes a share that does
 * not read null, drops an end it cannot read, and makes an unknown status "pending": each would drop a running
 * commitment from the cap, or make an ended one earn. Records from before shares existed have no share and still read.
 */
function commitmentReads(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const { share, status, shareFrom, shareBefore } = value as { share?: unknown; status?: unknown; shareFrom?: unknown; shareBefore?: unknown };
    if (!shareReadsExactly(share)) return false;
    // When the share came into force decides which sales it earns on (shareAt): absent, or a moment, never guessed.
    if (shareFrom !== undefined && !(typeof shareFrom === "number" && Number.isSafeInteger(shareFrom) && shareFrom > 0)) return false;
    // The share before it, read whole or not at all: its share exactly, and when it came into force absent or a moment.
    if (shareBefore !== undefined) {
      if (!shareBefore || typeof shareBefore !== "object" || Array.isArray(shareBefore)) return false;
      const before = shareBefore as { share?: unknown; from?: unknown };
      if (!("share" in before) || !shareReadsExactly(before.share)) return false;
      if (before.from !== undefined && !(typeof before.from === "number" && Number.isSafeInteger(before.from) && before.from > 0)) return false;
    }
    return share === undefined || share === null || status === "pending" || status === "approved" || status === "declined" || status === "removed";
  } catch {
    return false;
  }
}

/** The people as read, or UnknownReplyError when one of them holds a commitment that does not read exactly. */
function commitmentsExact(people: Map<string, Read>): Map<string, Read> {
  for (const one of people.values()) if (!commitmentReads(one.raw)) throw new UnknownReplyError("a partner's share");
  return people;
}

/** The program's partner lock: every write of a standing share takes it, so the cap is checked against what is there. */
const partnerLockKey = (statsId: string) => `nl:aff:${statsId}:partners:lock`;
const PARTNER_LOCK_SECONDS = 15;
const PARTNER_LOCK_WAIT_MS = 3_000;

/**
 * Runs `work` holding this program's partner lock (lib/redis-lock.ts). A share set from the studio and a partnership
 * accepted (an invitation's emailed link or the invitee's studio) each check the cap and write under it, so two of
 * them at the same instant cannot each read the other's room and both pass (#2995 review). Throws LockBusyError when
 * the lock stays taken, or its receipt is unknown: nothing is written then.
 */
export async function withPartnerLock<T>(store: Store, work: (held: Held) => Promise<T>): Promise<T> {
  return withLock(partnerLockKey(store.statsId as string), PARTNER_LOCK_SECONDS, PARTNER_LOCK_WAIT_MS, work);
}

/**
 * Whether `share` may be held by the affiliate `self` (null for somebody not yet in the program), against the
 * program's other approved partners as read exactly now and the affiliate commission on each product
 * (lib/partner-share.ts shareProblem). `self`'s own current share is replaced, not added. Throws UnknownReplyError
 * when the people could not be read exactly: never "nobody".
 */
export async function partnerShareProblem(
  store: Store,
  share: PartnerShare,
  self: string | null,
  charge: Charge = PAID,
  atSeconds: number = Math.floor(Date.now() / 1000),
): Promise<ShareProblem | null> {
  // The commission as it is now, not as the request read it before the lock: a raise saved meanwhile counts.
  const now = await storeNow(store);
  // The people read paid for first at their worst and settled at what was read (paidPeople, rule 30).
  return shareProblemAmong(now.affiliates, await paidPeople(now, charge), share, self, atSeconds);
}

/**
 * partnerShareProblem against `people` and `terms` already read (a batch checks many against one read). Only shares
 * still running at `atSeconds` count (lib/partner-terms-rules.ts shareRunning): one past its end earns nothing more.
 */
function shareProblemAmong(
  terms: CommissionTerms,
  people: readonly Affiliate[],
  share: PartnerShare,
  self: string | null,
  atSeconds: number = Math.floor(Date.now() / 1000),
): ShareProblem | null {
  const others: Record<string, number[]> = {};
  for (const other of people) {
    if (other.id === self || other.status !== "approved" || !other.share || !shareRunning(other.share, atSeconds)) continue;
    for (const product of other.share.products) (others[product] ??= []).push(other.share.percent);
  }
  // The most an affiliate can earn on each product: the program's, the product's, or one affiliate's own (rule 30).
  const affiliatePercent: Record<string, number> = {};
  for (const product of share.products) affiliatePercent[product] = topCommission(terms, people, product);
  return shareProblem({ percent: share.percent, products: share.products, others, affiliatePercent });
}

/**
 * The store as it is this moment, read again, never the copy a request read before taking the partner lock. Throws
 * UnknownReplyError when it cannot be read, or reads as another program: the cap is never checked against a guess.
 */
async function storeNow(store: Store, meter?: Meter): Promise<Store> {
  const now = await storeForEmailSeen(storeRef(store), (commands, reply) => counted(meter, commands, reply));
  if (!now || now.statsId !== store.statsId) throw new UnknownReplyError("the store's affiliate commission");
  return now;
}

type CommissionTerms = Pick<AffiliateSetting, "percent" | "rates">;

/**
 * The most any affiliate can earn on one product: the program's share, the product's own, or one affiliate's own
 * (lib/affiliate-setting.ts commissionRate), whatever their status, since a decision can make anybody approved again.
 * A product set to 0% stays out for everyone.
 */
export function topCommission(terms: CommissionTerms, people: readonly Pick<Affiliate, "rate">[], product: string): number {
  let top = commissionRate(terms, product);
  for (const person of people) if (person.rate !== null) top = Math.max(top, commissionRate(terms, product, person.rate));
  return top;
}

/** Whether `after` pays more than `before` anywhere: the program's share, or any product's own. */
export function commissionRaised(before: CommissionTerms, after: CommissionTerms): boolean {
  if (after.percent > before.percent) return true;
  for (const id of new Set([...Object.keys(before.rates), ...Object.keys(after.rates)])) {
    if (commissionRate(after, id) > commissionRate(before, id)) return true;
  }
  return false;
}

/**
 * Whether an affiliate earning `to` (their own share, or null for the program's) instead of `from` is paid no more on
 * any product under `terms`: on each product with a share of its own, and on every other (the program's share).
 * A product set to 0% stays at 0 either way (commissionRate).
 */
export function paysNoMore(terms: CommissionTerms, from: number | null, to: number | null): boolean {
  if (from === to) return true;
  // "" is no product's id (lib/catalog.ts ids are never empty): it reads as any product with no share of its own.
  return [...Object.keys(terms.rates), ""].every((product) => commissionRate(terms, product, to) <= commissionRate(terms, product, from));
}

/**
 * Whether moving from (`terms`, `people`) to (`nextTerms`, `nextPeople`) makes a product with approved partners
 * promise more than MAX_COMMITTED_SHARE of a sale: its partners' shares plus the most an affiliate can earn on it.
 * Only a rise is refused: a change that lowers what a product promises, or leaves it, passes even where an older
 * state is already over the cap, so a creator can always come back under it.
 */
export function commissionCapProblem(input: {
  terms: CommissionTerms;
  people: Affiliate[];
  nextTerms: CommissionTerms;
  nextPeople: Affiliate[];
  /** When the change is saved, in seconds: a share past its end promises nothing more. */
  at?: number;
}): ShareProblem | null {
  const at = input.at ?? Math.floor(Date.now() / 1000);
  const partners = new Map<string, number>();
  for (const person of input.nextPeople) {
    if (person.status !== "approved" || !person.share || !shareRunning(person.share, at)) continue;
    for (const product of person.share.products) partners.set(product, (partners.get(product) ?? 0) + person.share.percent);
  }
  for (const [product, shared] of partners) {
    const before = shared + topCommission(input.terms, input.people, product);
    const after = shared + topCommission(input.nextTerms, input.nextPeople, product);
    if (after > MAX_COMMITTED_SHARE && after > before) return "committed";
  }
  return null;
}

/**
 * Whether a change of commission may be saved (#2995 follow-up): the program's terms (`terms`) or one affiliate's
 * own share (`rate`), against `now` (the store read under the partner lock, which the caller holds) and the
 * program's people read exactly now. Throws UnknownReplyError when the people could not be read.
 */
export async function commissionProblem(
  now: Store,
  change: { terms?: CommissionTerms; rate?: { id: string; rate: number | null } },
  charge: Charge = PAID,
): Promise<ShareProblem | null> {
  // Paid for first at its worst and settled at what was read (paidPeople, rule 30).
  const people = await paidPeople(now, charge);
  const rate = change.rate;
  const nextPeople = rate ? people.map((person) => (person.id === rate.id ? { ...person, rate: rate.rate } : person)) : people;
  return commissionCapProblem({ terms: now.affiliates, people, nextTerms: change.terms ?? now.affiliates, nextPeople });
}

/**
 * The affiliate choosing the PayPal address they are paid at, from their own
 * signed-in page. Where money goes is the one thing on that page worth taking
 * over, so the address they joined with is told every time it changes.
 */
export async function setPayAddress(store: Store, affiliate: Affiliate, raw: string): Promise<{ ok: true } | { ok: false; reason: "email" }> {
  const typed = raw.trim().slice(0, MAX_EMAIL_LENGTH);
  const paypal = typed ? normaliseEmail(typed) : "";
  if (paypal && !EMAIL_PATTERN.test(paypal)) return { ok: false, reason: "email" };
  const valueFor = (a: Affiliate) => (paypal === normaliseEmail(a.email) ? "" : paypal);
  // Only the address is changed, over exactly the record read: a share or a decision written meanwhile is kept.
  const changed = await changeAffiliate(store, affiliate.id, (now) => (valueFor(now) === now.paypal ? null : { ...now, paypal: valueFor(now) }));
  if (!changed?.next) return { ok: true };
  const value = changed.next.paypal;
  if (isSenderConfigured()) {
    const a = affiliatesWords(store.language);
    await sendEmail({ meter: { by: "store", store: store, kind: "email" },
      from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
      to: affiliate.email,
      subject: a.payChangedSubject(store.name),
      text: [
        a.payChangedLine(store.name, value || affiliate.email),
        "",
        a.payChangedIfNot,
        `${SITE_URL}/@${store.handle}/affiliates`,
      ].join("\n"),
      replyTo: store.email,
    }).catch((error) => console.error("telling an affiliate their pay address changed failed", error));
  }
  return { ok: true };
}

function parseReferral(raw: unknown): Referral | null {
  if (typeof raw !== "string") return null;
  try {
    // `byCode` is not on Referral any more: it is the older spelling of
    // `how`, still read so a sale written down then keeps its credit.
    const value = JSON.parse(raw) as Partial<Referral> & { byCode?: unknown };
    if (typeof value.ref !== "string" || typeof value.aff !== "string") return null;
    const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
    return {
      ref: value.ref,
      pi: typeof value.pi === "string" ? value.pi : "",
      aff: value.aff,
      at: n(value.at),
      product: typeof value.product === "string" ? value.product : "",
      title: typeof value.title === "string" ? value.title : "",
      base: n(value.base),
      total: n(value.total),
      currency: readCurrencyCode(value.currency),
      rate: n(value.rate),
      self: value.self === true,
      ...(readAffiliatePromotion(value.promotion) ? { promotion: readAffiliatePromotion(value.promotion) } : {}),
      // A mark that does not read is not known, as on a sale written down before there was one.
      ...(value.tierOff === 1 ? { tierOff: 1 as const } : {}),
      ...(value.buyerUnknown === 1 ? { buyerUnknown: 1 as const } : {}),
      // Kept exactly as written: any other value is still another account than the store's, never "the same one".
      ...(value.acct !== undefined ? { acct: typeof value.acct === "string" ? value.acct : "" } : {}),
      ...(value.selfUnknown === 1 ? { selfUnknown: 1 as const } : {}),
      // Sales written down before a code or a bond could credit anybody have
      // neither field, and every one of those came from a click. `byCode` is
      // read for the ones written in between.
      how:
        value.how === "code" || value.how === "buyer" || value.how === "partner" || value.how === "contact"
          ? value.how
          : value.byCode === true
            ? "code"
            : "click",
    };
  } catch {
    return null;
  }
}

function parsePartnerEarning(raw: unknown): PartnerEarning | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<PartnerEarning>;
    if (typeof value.ref !== "string" || typeof value.aff !== "string") return null;
    const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0);
    return {
      ref: value.ref,
      pi: typeof value.pi === "string" ? value.pi : "",
      aff: value.aff,
      at: n(value.at),
      product: typeof value.product === "string" ? value.product : "",
      title: typeof value.title === "string" ? value.title : "",
      base: n(value.base),
      total: n(value.total),
      currency: readCurrencyCode(value.currency),
      percent: n(value.percent),
      self: value.self === true,
      ...(value.acct !== undefined ? { acct: typeof value.acct === "string" ? value.acct : "" } : {}),
      // Written by notePartners as whole cents; one that does not read is settled as if the refund were all before tax.
      ...(value.whole !== undefined ? { whole: Number.isSafeInteger(value.whole) && (value.whole as number) >= 0 ? (value.whole as number) : Number.MAX_SAFE_INTEGER } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * A payout as its writers leave it (addPayout: the route, "Mark as paid", PayPal's settlement), or null. Every one
 * writes a whole number of at least one cent and a currency code, or none before there was a choice: a negative,
 * fractional or unsafe amount would lower what the book says was paid and send it again (Codex G and Codex M on
 * #3051), so it does not read, and the book that holds it is unknown (bookRecords). The same for its affiliate:
 * addPayout writes only one readAffiliate found, so only an AFFILIATE_ID_PATTERN id; anything else (" ", the id
 * padded or in capitals) would take the payout off the real affiliate's paid total and pay them again (Codex G).
 */
function parsePayout(raw: unknown): Payout | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<Payout>;
    if (typeof value.id !== "string" || !value.id || typeof value.aff !== "string" || !AFFILIATE_ID_PATTERN.test(value.aff)) return null;
    if (!Number.isSafeInteger(value.cents) || (value.cents as number) < 1) return null;
    if (value.currency !== undefined && (typeof value.currency !== "string" || !/^[a-z]{3}$/.test(value.currency))) return null;
    return {
      id: value.id,
      aff: value.aff,
      cents: value.cents as number,
      currency: readCurrencyCode(value.currency),
      date: typeof value.date === "string" ? value.date : "",
      reference: typeof value.reference === "string" ? value.reference : "",
      at: typeof value.at === "number" ? value.at : 0,
    };
  } catch {
    return null;
  }
}

/** A three-letter currency code as Stripe writes it; US dollars when absent. */
function readCurrencyCode(raw: unknown): string {
  return typeof raw === "string" && /^[a-z]{3}$/.test(raw) ? raw : "usd";
}

/**
 * A HGETALL reply as pairs, read exactly: one reply for the one command, a list of strings with an even count, or
 * UnknownReplyError (CX-123 rule 24). HGETALL answers an empty list for a hash with nothing in it, so a reply missing,
 * cut short or of another shape is never "nobody".
 */
function hashPairsExact(replies: unknown, what: string): [string, string][] {
  return hashesExact(replies, 1, what)[0];
}

/**
 * Several HGETALL replies as pairs, each read exactly as hashPairsExact reads one: one reply a command, each a list
 * of strings with an even count, or UnknownReplyError. The book's reads (readBook, idleSweep) used to take a reply of
 * another shape for an empty hash, so a payouts hash that did not read showed every payout ever made as owed again,
 * and a sales hash that did not read made an affiliate look idle (rule 24 sweep of Claude 4, cloud F).
 */
function hashesExact(replies: unknown, count: number, what: string): [string, string][][] {
  const all = repliesFor(replies, count);
  if (!all) throw new UnknownReplyError(what);
  return all.map((reply) => {
    const list = stringList(reply);
    if (!list || list.length % 2 !== 0) throw new UnknownReplyError(what);
    const out: [string, string][] = [];
    for (let i = 0; i < list.length; i += 2) out.push([list[i], list[i + 1]]);
    return out;
  });
}

/**
 * Every record of the program, newest first. Throws UnknownReplyError when the people could not be read exactly:
 * the partner-share cap, a hold's release, the export and the duplicate-inbox check must never read "nobody" from a
 * reply they do not understand (docs/reviews/c5-sweep-app1.md finding 1).
 */
export async function listAffiliates(store: Store): Promise<Affiliate[]> {
  return [...(await peopleExact(store)).values()].map((one) => one.affiliate).sort((a, b) => b.appliedAt - a.appliedAt);
}

/** One pipeline, counted on `meter` when there is one (what a paid part of a change moved). */
async function piped(meter: Meter | undefined, commands: (string | number)[][]): Promise<unknown[]> {
  const replies = await redisPipeline(commands);
  counted(meter, commands, replies);
  return replies;
}

/** One record as read, with the text it was read as, so it can be written over exactly that (changeAffiliate). */
type Read = { raw: string; affiliate: Affiliate };

/** Every record of the program by its field (its id), each with its text (one HGETALL). Throws UnknownReplyError like listAffiliates. */
async function peopleExact(store: Store, meter?: Meter): Promise<Map<string, Read>> {
  const out = new Map<string, Read>();
  if (!store.statsId || !isRedisConfigured()) return out;
  for (const [field, raw] of hashPairsExact(await piped(meter, [["HGETALL", peopleKey(store.statsId)]]), "an affiliate program's people")) {
    const affiliate = parseAffiliate(raw);
    if (affiliate) out.set(field, { raw, affiliate });
  }
  return out;
}

/**
 * The records of these people, in one HMGET, each with its text; null for one not there (or not readable as a
 * record). Throws UnknownReplyError when the reply is not exactly one string or nil for each: never "nobody".
 */
async function recordsExact(store: Store, ids: readonly string[], meter?: Meter): Promise<Map<string, Read | null>> {
  const out = new Map<string, Read | null>();
  if (!ids.length) return out;
  const reply = repliesFor(await piped(meter, [["HMGET", peopleKey(store.statsId as string), ...ids]]), 1);
  const slots = reply ? repliesFor(reply[0], ids.length) : null;
  if (!slots) throw new UnknownReplyError("an affiliate program's records");
  ids.forEach((id, i) => {
    const raw = slots[i];
    if (raw !== null && typeof raw !== "string") throw new UnknownReplyError("an affiliate's record");
    const affiliate = raw === null ? null : parseAffiliate(raw);
    out.set(id, raw !== null && affiliate?.id === id ? { raw, affiliate } : null);
  });
  return out;
}

/** How many records the program keeps (one HLEN), read exactly: UnknownReplyError otherwise. */
async function peopleCount(store: Store, meter?: Meter): Promise<number> {
  const reply = repliesFor(await piped(meter, [["HLEN", peopleKey(store.statsId as string)]]), 1);
  const count = reply ? countOf(reply[0]) : null;
  if (count === null) throw new UnknownReplyError("how many records an affiliate program keeps");
  return count;
}

export async function readAffiliate(store: Store, id: string): Promise<Affiliate | null> {
  if (!store.statsId || !isRedisConfigured() || !AFFILIATE_ID_PATTERN.test(id)) return null;
  // Read exactly (rule 24): only an exact null is "no such affiliate"; a reply cut short or of another shape throws,
  // never "no such affiliate", which wrote an affiliate's own purchase with a commission. A stored record that does not
  // parse is still none, as before.
  const read = repliesFor(await redisPipeline([["HGET", peopleKey(store.statsId), id]]), 1);
  const raw = read?.[0];
  if (!read || (raw !== null && typeof raw !== "string")) throw new UnknownReplyError("an affiliate's record");
  return parseAffiliate(raw);
}

/**
 * An affiliate's record read exactly (rule 24): null only when Redis confirms there is none; a reply of another shape,
 * or text that does not read as a record, throws UnknownReplyError. For a caller whose "none" moves money.
 */
async function readAffiliateExact(store: Store, id: string): Promise<Affiliate | null> {
  if (!store.statsId || !AFFILIATE_ID_PATTERN.test(id)) throw new Error("an affiliate's record needs a store and an affiliate id");
  const reply = repliesFor(await redisPipeline([["HGET", peopleKey(store.statsId), id]]), 1);
  const raw = reply?.[0];
  if (reply && raw === null) return null;
  // The commitment is read exactly from the text, before parseAffiliate, which drops an end it cannot read: a dated
  // share would read as one until revoked, and a write over it would lose which one was in force (Codex X4 on #1924).
  if (!reply || typeof raw !== "string" || !commitmentReads(raw)) throw new UnknownReplyError("an affiliate's record");
  const affiliate = parseAffiliate(raw);
  if (!affiliate) throw new UnknownReplyError("an affiliate's record");
  return affiliate;
}

/**
 * One affiliate's record read exactly (rule 24; the money reviews of #3485, M2), for a caller that waits when it is
 * not known: the record, null only when Redis answers that there is none, and undefined when it is not known (no
 * answer, a reply that is not text, text that is not a record: readAffiliateExact throws), never taken for "no such
 * affiliate". readAffiliateExact keeps its own contract, which throws, for a caller whose "none" moves money.
 */
async function readAffiliateKnown(store: Store, id: string): Promise<Affiliate | null | undefined> {
  if (!store.statsId || !isRedisConfigured() || !AFFILIATE_ID_PATTERN.test(id)) return undefined;
  try {
    return await readAffiliateExact(store, id);
  } catch {
    return undefined;
  }
}

/**
 * An address claimed for a new affiliate and that affiliate's record, written together in one script, so an
 * address never points at an id with no record (rules 24 and 30). Before, the address was claimed (HSETNX) and
 * the record written after: a dropped connection in between, on the code's claim or on the record's HSET, left
 * the address pointing at nothing, and every later attempt by that person lost the claim, read that id, found no
 * record and was refused for good. Answers "ok" when written; the id already held when the address points at a
 * record that is there; an address pointing at an id with no record (left by the old order of writes) is taken.
 */
export const AFFILIATE_CLAIM = `-- marktmorgen:affiliate-claim:v1
local held = redis.call("HGET", KEYS[1], ARGV[1])
if held and redis.call("HEXISTS", KEYS[2], held) == 1 then return held end
redis.call("HSET", KEYS[1], ARGV[1], ARGV[2])
redis.call("HSET", KEYS[2], ARGV[2], ARGV[3])
return "ok"`;

/** A code claimed for an id that lost its address's claim, given back only while it still names that id. */
export const AFFILIATE_CODE_RELEASE = `-- marktmorgen:affiliate-code-release:v1
if redis.call("HGET", KEYS[1], ARGV[1]) == ARGV[2] then return redis.call("HDEL", KEYS[1], ARGV[1]) end
return 0`;

/**
 * A code claimed for an id given back only while it still names that id AND that id has no record (Claude 7's LEVE on
 * #3809): after an unknown reply from AFFILIATE_CLAIM, the script may have run (the record exists, and the code is
 * the new affiliate's) or not (the code is held for nobody). Only the second is let go. Modelled by lib/redis-memory.ts.
 */
export const AFFILIATE_CODE_ORPHAN_RELEASE = `-- marktmorgen:affiliate-code-orphan-release:v1
if redis.call("HGET", KEYS[1], ARGV[1]) == ARGV[2] and redis.call("HEXISTS", KEYS[2], ARGV[2]) == 0 then
  return redis.call("HDEL", KEYS[1], ARGV[1])
end
return 0`;

/**
 * A new affiliate for this address, made whole or not at all: the record `build` makes from a fresh id and its
 * code, written with the address's claim (AFFILIATE_CLAIM). `other` when the address already belongs to a record
 * (a second press, another link): that id, with the code claimed here given back. An unknown reply throws.
 */
async function makeAffiliate(store: Store, email: string, build: (id: string, code: string) => Affiliate): Promise<{ made: Affiliate } | { other: string }> {
  const statsId = store.statsId as string;
  const id = randomBytes(6).toString("hex");
  const code = await claimCode(store, email, id);
  const affiliate = build(id, code);
  const reply = repliesFor(await redisPipeline([["EVAL", AFFILIATE_CLAIM, 2, emailsKey(statsId), peopleKey(statsId), email, id, JSON.stringify(affiliate)]]), 1)?.[0];
  if (reply === "ok") {
    // Found again from their own page across every store (lib/affiliate-hub.ts).
    await rememberAffiliate(store.sid, affiliate.email);
    return { made: affiliate };
  }
  if (typeof reply === "string" && AFFILIATE_ID_PATTERN.test(reply) && reply !== id) {
    await redisPipeline([["EVAL", AFFILIATE_CODE_RELEASE, 1, codesKey(statsId), code, id]]).catch((error) => console.error("an unused affiliate code was not given back", error));
    return { other: reply };
  }
  // Unknown: the claim may or may not have run. The code is given back only if its id has no record, so a code is
  // never held for nobody and a real new affiliate never loses theirs; a failure here only logs.
  await redisPipeline([["EVAL", AFFILIATE_CODE_ORPHAN_RELEASE, 2, codesKey(statsId), peopleKey(statsId), code, id]]).catch((error) =>
    console.error("an affiliate code claimed for an unknown claim was not given back", error),
  );
  throw new UnknownReplyError("a new affiliate's claim of their address");
}

/**
 * The swap of a record was answered in a shape that cannot be read: the write may or may not have landed. An
 * UnknownReplyError like any other (nothing is decided on it), told apart so a caller can say "could not confirm"
 * rather than "nothing was saved" (review of #1924).
 */
export class UnknownWriteError extends UnknownReplyError {}

/**
 * Writes one affiliate's record only when it is still exactly the text read, in one script: a compare-and-set.
 * Modelled by lib/redis-memory.ts. 1 written, 0 not (changed or gone meanwhile).
 */
export const AFFILIATE_SWAP = `-- marktmorgen:affiliate-swap:v1
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
  return 1
end
return 0`;

/**
 * AFFILIATE_SWAP, only while the program's sales, leads and payments are as many as when they were read (idleSweep):
 * one written meanwhile may be this affiliate's, so nobody is removed on a book read before it. KEYS: the affiliates,
 * the sales, the leads, the payments. ARGV: the affiliate, the text read, the text to write, and the three counts.
 * Modelled by lib/redis-memory.ts. 1 written, 0 the record changed, 2 the book did.
 */
export const AFFILIATE_SWAP_BOOK = `-- marktmorgen:affiliate-swap-book:v1
for i = 2, 4 do
  if redis.call('HLEN', KEYS[i]) ~= tonumber(ARGV[i + 2]) then return 2 end
end
if redis.call('HGET', KEYS[1], ARGV[1]) == ARGV[2] then
  redis.call('HSET', KEYS[1], ARGV[1], ARGV[3])
  return 1
end
return 0`;

/** What rememberAffiliate's two commands move at the most, both ways: two keys of a hash, a store's id, an expiry. */
const REMEMBER_BYTES = 600;

/** How many times a change reads again after the record changed under it, before it gives up. */
const SWAP_ATTEMPTS = 5;

/**
 * Changes one affiliate's record with `change`, written over exactly the record read (AFFILIATE_SWAP). When another
 * write landed in between, it reads again and applies `change` to what is there now, so it never puts back a share,
 * a decision or an address that write made (#2995 follow-up: a share lowered meanwhile came back whole).
 *
 * `change` returns the record to write, or null to write nothing. Returns the record as read and as written (`next`
 * null when nothing was written), or null when there is no such record. Throws UnknownReplyError when the read or the
 * swap was answered in an unknown shape, and LockBusyError when the record kept changing: nothing written either way.
 */
async function changeAffiliate(
  store: Store,
  id: string,
  change: (now: Affiliate) => Affiliate | null,
  /**
   * `known`: the record's text as a batch already read it, written over without reading it again. With it, a single
   * attempt: when the record changed meanwhile, one HEXISTS tells "gone" (null) from "changed" (LockBusyError), so a
   * batch never reads a record twice and its cost stays what it took for it (bulkUnits).
   */
  known?: string,
  /** What the write moved, counted for a batch that pays for it (settle). */
  meter?: Meter,
): Promise<{ before: Affiliate; next: Affiliate | null } | null> {
  if (!store.statsId || !isRedisConfigured() || !AFFILIATE_ID_PATTERN.test(id)) return null;
  const key = peopleKey(store.statsId);
  if (known !== undefined) {
    const before = parseAffiliate(known);
    if (!before) return null;
    const next = change(before);
    if (!next) return { before, next: null };
    const swapped = repliesFor(await piped(meter, [["EVAL", AFFILIATE_SWAP, 1, key, id, known, JSON.stringify(next)]]), 1);
    const written = swapped ? countOf(swapped[0]) : null;
    if (written === 1) {
      await rememberAffiliate(store.sid, next.email);
      // The hub's two commands (lib/affiliate-hub.ts), counted at their widest: a key, the store's id and an expiry.
      if (meter) {
        meter.commands += 2;
        meter.bytes += REMEMBER_BYTES;
      }
      return { before, next };
    }
    if (written !== 0) throw new UnknownWriteError("an affiliate's record swap");
    const there = repliesFor(await piped(meter, [["HEXISTS", key, id]]), 1);
    const exists = there ? countOf(there[0]) : null;
    if (exists === 0) return null;
    if (exists !== 1) throw new UnknownReplyError("whether an affiliate's record is there");
    throw new LockBusyError("an affiliate's record changed while a batch wrote it");
  }
  for (let attempt = 0; attempt < SWAP_ATTEMPTS; attempt += 1) {
    const read = repliesFor(await redisPipeline([["HGET", key, id]]), 1);
    if (!read || (read[0] !== null && typeof read[0] !== "string")) throw new UnknownReplyError("an affiliate's record");
    const raw = read[0];
    const before = raw === null ? null : parseAffiliate(raw);
    if (raw === null || !before) return null;
    const next = change(before);
    if (!next) return { before, next: null };
    const swapped = repliesFor(await redisPipeline([["EVAL", AFFILIATE_SWAP, 1, key, id, raw, JSON.stringify(next)]]), 1);
    const written = swapped ? countOf(swapped[0]) : null;
    if (written === 1) {
      // Found again from their own page across every store (lib/affiliate-hub.ts).
      await rememberAffiliate(store.sid, next.email);
      return { before, next };
    }
    if (written !== 0) throw new UnknownWriteError("an affiliate's record swap");
  }
  throw new LockBusyError("an affiliate's record kept changing while it was written");
}

/**
 * The record the address index names, only when it is that index's own: the record's id is the id the field held and
 * its address is the one looked up (Codex G's MEDIUM on #3573). An index that points an address at another
 * affiliate's record (a partial write, old data) names nobody, so it never signs one person in to another's page.
 */
function ownRecord(affiliate: Affiliate | null, id: string, email: string): Affiliate | null {
  if (!affiliate || affiliate.id !== id) return null;
  return canonicalEmail(affiliate.email) === canonicalEmail(email) ? affiliate : null;
}

/** The affiliate this store has under an address, or null (also when the index names another affiliate's record). */
export async function affiliateByEmail(store: Store, email: string): Promise<Affiliate | null> {
  if (!store.statsId || !isRedisConfigured()) return null;
  const [id] = await redisPipeline([["HGET", emailsKey(store.statsId), normaliseEmail(email)]]);
  return typeof id === "string" && id ? ownRecord(await readAffiliate(store, id), id, email) : null;
}

/**
 * A link that signs an affiliate this store already has in to its page, made
 * for an address whose owner has just proved it (lib/affiliate-hub.ts): the
 * same one-off link the store's own form emails, handed over instead of sent.
 * Null for an address the store does not have, so it never makes an
 * application nobody asked for.
 */
export async function signInLinkFor(store: Store, email: string, origin: string): Promise<string | null> {
  if (!affiliatesOn(store)) return null;
  const affiliate = await affiliateByEmail(store, email);
  if (!affiliate) return null;
  const token = randomBytes(32).toString("hex");
  const grant: LinkGrant = { s: store.statsId as string, e: affiliate.email, n: "" };
  await redisPipeline([["SET", linkKey(token), JSON.stringify(grant), "EX", AFFILIATE_LINK_SECONDS]]);
  return `${origin}/@${store.handle}/affiliates?token=${token}`;
}

/**
 * Whether one more request fits in the hour: true or false on a count read in
 * its exact shape, null when the answer is missing, cut short or of another
 * shape, which is never taken as room (CX-123 rule 24).
 */
async function within(key: string, limit: number): Promise<boolean | null> {
  const count = windowCountOf(await redisPipeline(windowCount(key, RATE_WINDOW_SECONDS)));
  return count === null ? null : count <= limit;
}

/** A name that can sit inside the quotes of an email's From line. */
function displayName(name: string): string {
  return name.replace(/["\\<>\r\n]/g, "").trim().slice(0, 60) || "A store";
}

/** The address part of NIMBUS_FROM, whatever form it was written in. */
function senderAddress(): string {
  const match = NIMBUS_FROM.match(/<([^>]+)>/);
  return (match ? match[1] : NIMBUS_FROM).trim();
}


/** The address an affiliate shares: the store's own domain when it has one live. */
export function affiliateLink(store: Store, code: string): string {
  const base = store.domain?.liveAt ? `https://${store.domain.name}` : `${SITE_URL}/@${store.handle}`;
  return `${base}${store.domain?.liveAt ? "/" : ""}?via=${code}`;
}

// ---- Applying and signing in ---------------------------------------------

export type ApplyRequest = "sent" | "email" | "limited" | "unavailable" | "owner" | "error";

/**
 * What an emailed link stands for.
 *
 * `s` the store, `e` the address it was sent to, `n` what they wrote about
 * where they would share it. And for a partner the creator invited rather than
 * somebody who applied: `k` marks it an invitation, so opening it makes a
 * record that is already approved, and `p` is the share that comes with it.
 *
 * A partner is not an applicant. Hotmart has the producer send the invitation,
 * and that is the right way round: somebody who helped make the product should
 * not have to apply to an affiliate programme to be paid for it.
 *
 * `r` is the affiliate whose invitation link they applied through, when the
 * programme has a second tier (lib/affiliate-setting.ts secondTier).
 *
 * `t` is when an invitation (`k`) was made, in ms, read against a later
 * removal or decline (invitedAfter, #4045).
 */
type LinkGrant = { s: string; e: string; n: string; k?: 1; p?: PartnerShare; r?: string; t?: number };

/**
 * Whether an invitation was made after the record's last decision, so it is the creator changing their mind about
 * somebody they declined or removed. An invitation made before the removal is not (#4045): the removal came later
 * and stands. Either time missing or unreadable is not known to be later, so it never lets them back in.
 */
function invitedAfter(grant: LinkGrant, affiliate: Affiliate): boolean {
  const made = grant.t;
  const decided = affiliate.decidedAt;
  return typeof made === "number" && Number.isSafeInteger(made) && made > 0 && Number.isSafeInteger(decided) && decided > 0 && made > decided;
}

/** Somebody declined or removed whom this invitation does not let back in (invitedAfter). */
const refusedBy = (grant: LinkGrant, affiliate: Affiliate) =>
  grant.k === 1 && (affiliate.status === "removed" || affiliate.status === "declined") && !invitedAfter(grant, affiliate);

/**
 * The affiliate whose invitation link this is, when it may bring anybody: the
 * programme has a second tier, they are approved, and they are not inviting
 * themselves under another address.
 */
export async function recruiterFor(store: Store, code: string, email: string): Promise<Affiliate | null> {
  if (!store.statsId || store.affiliates.secondTier <= 0 || !AFFILIATE_CODE_PATTERN.test(code)) return null;
  const [id] = await redisPipeline([["HGET", codesKey(store.statsId), code]]);
  const affiliate = typeof id === "string" ? await readAffiliate(store, id) : null;
  if (!affiliate || affiliate.status !== "approved") return null;
  return canonicalEmail(affiliate.email) === canonicalEmail(email) ? null : affiliate;
}

/** An affiliate's invitation link: the programme's page, carrying their code. */
export function recruitLink(store: Store, code: string): string {
  return `${SITE_URL}/@${store.handle}/affiliates?by=${encodeURIComponent(code)}`;
}

/**
 * Emails a link to the address typed. Opening it is what makes the
 * application — so every applicant has proved the address is theirs — and it
 * is also how a returning affiliate signs in to see their numbers.
 */
export async function requestAffiliateLink(input: {
  store: Store;
  email: string;
  note: string;
  ip: string;
  origin: string;
  /** The code of the affiliate whose invitation link they came through, if any. */
  by?: string;
}): Promise<ApplyRequest> {
  const { store, ip, origin } = input;
  const raw = input.email.trim();
  if (!raw || raw.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(raw)) return "email";
  const email = normaliseEmail(raw);
  if (!canApply(store)) return "unavailable";
  if (canonicalEmail(email) === canonicalEmail(store.email)) return "owner";
  // A count that could not be read sends nothing and keeps nothing; it is said as an error, never as too many requests.
  const byConnection = await within(applyIpKey(ip, store.handle), APPLY_IP_LIMIT);
  if (byConnection === null) return "error";
  if (!byConnection) return "limited";
  const byAddress = await within(applyAddressKey(email), APPLY_ADDRESS_LIMIT);
  if (byAddress === null) return "error";
  if (!byAddress) return "limited";

  const [known] = await redisPipeline([["HGET", emailsKey(store.statsId as string), email]]);
  const token = randomBytes(32).toString("hex");
  const note = input.note.replace(/\s+/g, " ").trim().slice(0, MAX_NOTE_LENGTH);
  const recruiter = input.by ? await recruiterFor(store, input.by, email) : null;
  const grant: LinkGrant = { s: store.statsId as string, e: email, n: note, ...(recruiter ? { r: recruiter.id } : {}) };
  await redisPipeline([["SET", linkKey(token), JSON.stringify(grant), "EX", AFFILIATE_LINK_SECONDS]]);

  const name = store.name;
  const a = affiliatesWords(store.language);
  const link = `${origin}/@${store.handle}/affiliates?token=${token}`;
  // A new applicant's address is one only they have said is theirs: it takes
  // only the share of access emails kept for those (ASKED_SHARE_BPS).
  const sent = await sendEmail({ meter: { by: "store", store: store, kind: "transactional", asked: typeof known !== "string" },
    from: `"${displayName(name)} via Marktmorgen" <${senderAddress()}>`,
    to: email,
    subject: typeof known === "string" ? a.yourPageFor(name) : a.linkSubjectNew(name),
    text: [
      typeof known === "string" ? a.linkIntroKnown(name) : a.linkIntroNew(name),
      "",
      link,
      "",
      typeof known === "string" ? a.linkShowsKnown : a.linkAboutNew(name, store.affiliates.days),
      "",
      a.paidByStore(name),
      "",
      a.linkExpires,
    ].join("\n"),
  });
  return sent ? "sent" : "error";
}

export type InviteResult = "sent" | "waiting" | "email" | "owner" | "unavailable" | "full" | "error";

/**
 * Invites somebody to be a partner on certain products, at a share.
 *
 * Nothing is written down until they open the link, so an address typed wrong
 * leaves no half-made partner behind. Opening it makes a record that is
 * already approved, with the share attached — they agreed to it by opening an
 * email that states it, which is the whole point of sending the terms in the
 * message rather than afterwards.
 *
 * Whether the share is allowed — the cap over everything promised on a
 * product — is the caller's to check with lib/partner-share.ts, the same as
 * setting one on somebody already in the programme.
 */
export async function invitePartner(input: {
  store: Store;
  email: string;
  share: PartnerShare;
  titles: Map<string, string>;
  origin: string;
  /** True when this address already has a store here, so the studio asks instead. */
  alreadyHere?: boolean;
}): Promise<InviteResult> {
  const { store, share, origin } = input;
  const raw = input.email.trim();
  if (!raw || raw.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(raw)) return "email";
  // Taking nobody new (takesNewAffiliates, as a store switched off after notices about its content): no email is sent.
  if (!takesNewAffiliates(store) || !isSenderConfigured()) return "unavailable";
  const email = normaliseEmail(raw);
  if (email === normaliseEmail(store.email)) return "owner";

  const statsId = store.statsId as string;
  const [known] = await redisPipeline([["HGET", emailsKey(statsId), email]]);
  if (typeof known !== "string") {
    // Read exactly (rule 24): an unknown count throws before anything is written or sent, never "room left".
    if ((await peopleCount(store)) >= MAX_AFFILIATES) return "full";
  }

  const named = share.products.map((id) => input.titles.get(id) ?? "a product").slice(0, 12);
  // The same list in the email, in the store's language; the studio's copy stays English.
  const a = affiliatesWords(store.language);
  const listed = share.products.map((id) => input.titles.get(id) ?? a.someProduct).slice(0, 12);

  // Somebody who already has a store here has a better place to be asked than
  // an inbox: their own studio (lib/partner-invites.ts). The offer waits there
  // with the terms written out. This moves the agreement, it does not skip it —
  // nothing is written into this programme until they accept.
  if (input.alreadyHere) {
    const left = await offerPartnership(email, {
      sid: store.sid,
      storeName: store.name,
      handle: store.handle,
      share,
      titles: named,
    });
    if (!left.ok) return left.reason === "full" ? "full" : "error";
    await sendEmail({ meter: { by: "store", store: store, kind: "email" },
      from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
      to: email,
      subject: a.partnerSubject(store.name),
      text: [
        a.partnerOffer(store.name, share.percent),
        "",
        ...listed.map((title) => `  • ${title}`),
        "",
        a.partnerRuns(share.until === undefined ? null : lastDayIn(store, share.until)),
        "",
        a.partnerInStudio,
        "",
        `${SITE_URL}/studio/affiliates`,
        "",
        a.partnerAnswer,
      ].join("\n"),
      replyTo: store.email,
    }).catch((error) => console.error("telling a creator about a partnership offer failed", error));
    return "waiting";
  }

  const token = randomBytes(32).toString("hex");
  const grant: LinkGrant = { s: statsId, e: email, n: "Invited as a partner", k: 1, p: share, t: Date.now() };
  await redisPipeline([["SET", linkKey(token), JSON.stringify(grant), "EX", AFFILIATE_LINK_SECONDS]]);
  const sent = await sendEmail({ meter: { by: "store", store: store, kind: "email" },
    from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
    to: email,
    subject: a.partnerSubject(store.name),
    text: [
      a.partnerOffer(store.name, share.percent),
      "",
      ...listed.map((title) => `  • ${title}`),
      "",
      a.partnerTerms(share.percent),
      // How long it runs, which they agree to by opening it (630 [HN6](39)).
      a.partnerRuns(share.until === undefined ? null : lastDayIn(store, share.until)),
      "",
      a.partnerOpen,
      "",
      `${origin}/@${store.handle}/affiliates?token=${token}`,
      "",
      a.partnerPays(store.name),
      "",
      a.partnerExpires,
    ].join("\n"),
    replyTo: store.email,
  });
  return sent ? "sent" : "error";
}

/**
 * Writes in a partner who has just accepted, from their own studio.
 *
 * The only path that makes a partner without an emailed link, and it is not a
 * shortcut: the person pressed the button, on a page showing the share and the
 * products. That is a better record of agreement than a link opened in a mail
 * app, not a worse one. It goes through the same grant the email would have
 * carried, so the record is made exactly as it is made everywhere else.
 */
export async function acceptPartnership(
  store: Store,
  email: string,
  share: PartnerShare,
  charge: Charge = PAID,
  /**
   * When the offer was made (PartnerInvite.at), in ms: a record declined or removed after it stays out (#4045). The
   * studio's answer always passes its offer's time (0 when that time is unreadable, which never lets anybody back
   * in); left out, the offer is one made now.
   */
  invitedAt: number = Date.now(),
): Promise<OpenResult> {
  if (!takesNewAffiliates(store)) return { ok: false, reason: "unavailable" };
  const token = randomBytes(32).toString("hex");
  const grant: LinkGrant = { s: store.statsId as string, e: normaliseEmail(email), n: "Accepted a partnership", k: 1, p: share, t: invitedAt };
  await redisPipeline([["SET", linkKey(token), JSON.stringify(grant), "EX", 600]]);
  return openAffiliateLink(store, token, charge);
}

function parseGrant(raw: unknown): LinkGrant | null {
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as Partial<LinkGrant>;
    if (typeof value.s !== "string" || typeof value.e !== "string") return null;
    const share = parsePartnerShare(value.p);
    return {
      s: value.s,
      e: value.e,
      n: typeof value.n === "string" ? value.n : "",
      ...(value.k === 1 ? { k: 1 as const } : {}),
      ...(share ? { p: share } : {}),
      ...(typeof value.r === "string" && AFFILIATE_ID_PATTERN.test(value.r) ? { r: value.r } : {}),
      ...(typeof value.t === "number" && Number.isSafeInteger(value.t) && value.t > 0 ? { t: value.t } : {}),
    };
  } catch {
    return null;
  }
}

/** The address an emailed link is for, while it still works. For the page. */
export async function linkEmail(store: Store, token: string): Promise<string | null> {
  if (!AFFILIATE_TOKEN_PATTERN.test(token) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", linkKey(token)]]);
  const grant = parseGrant(raw);
  return grant && grant.s === store.statsId ? grant.e : null;
}

/**
 * Whether a link may be opened now: any, while the programme takes anybody new (takesNewAffiliates); otherwise only a
 * plain link of an affiliate the store already has, which signs them in, never one that would make an application or
 * approve the creator's invitation (grant.k). Reads only.
 */
async function grantOpens(store: Store, grant: LinkGrant): Promise<boolean> {
  return takesNewAffiliates(store) || (grant.k !== 1 && (await affiliateByEmail(store, grant.e)) !== null);
}

/** grantOpens for an emailed link, for its page: false for a link that is not this store's or no longer works. */
export async function linkOpens(store: Store, token: string): Promise<boolean> {
  if (!AFFILIATE_TOKEN_PATTERN.test(token) || !isRedisConfigured()) return false;
  const [raw] = await redisPipeline([["GET", linkKey(token)]]);
  const grant = parseGrant(raw);
  return Boolean(grant && grant.s === store.statsId && (await grantOpens(store, grant)));
}

/** A readable code for a new affiliate, from their address, not yet taken here. */
async function claimCode(store: Store, email: string, id: string): Promise<string> {
  const stem = (email.split("@")[0] ?? "").replace(/[^a-z0-9]/g, "").slice(0, 14);
  const first = stem.length >= 3 ? stem : `${stem}aff`.slice(0, 14);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const code = attempt === 0 ? first : `${first}${Math.floor(10 + Math.random() * (attempt < 4 ? 90 : 9990))}`;
    if (!AFFILIATE_CODE_PATTERN.test(code)) continue;
    const [won] = await redisPipeline([["HSETNX", codesKey(store.statsId as string), code, id]]);
    if (Number(won) === 1) return code;
  }
  const code = randomBytes(5).toString("hex");
  await redisPipeline([["HSETNX", codesKey(store.statsId as string), code, id]]);
  return code;
}

export type OpenResult =
  | { ok: true; session: string; affiliate: Affiliate; created: boolean }
  /** "committed" and "crowded": an accepted share no longer fits the cap (lib/partner-share.ts); the link or offer is kept. */
  /** "resting": the requests that pay for reading the program's people were not taken; nothing read or written, the link or offer kept. */
  /** "withdrawn": an invitation made before the creator declined or removed this person (#4045); nothing written. */
  | { ok: false; reason: "expired" | "full" | "unavailable" | "committed" | "crowded" | "resting" | "withdrawn" };

type Recorded = { ok: true; affiliate: Affiliate; created: boolean } | { ok: false; reason: "expired" | "full" | "committed" | "crowded" | "withdrawn" };

/**
 * The record an opened link (or an accepted studio offer) makes or approves. With `fence`, the grant carries a share:
 * it runs under the program's partner lock, re-checks the cap against the partners read exactly now (this person's
 * own current share replaced, not added) and confirms the lock is still held before the first write. Over the cap,
 * nothing is written. UnknownReplyError and LockBusyError are thrown before any write.
 */
async function recordFromLink(store: Store, grant: LinkGrant, fence: { share: PartnerShare; held: Held; charge: Charge } | null): Promise<Recorded> {
  const statsId = store.statsId as string;
  let affiliate: Affiliate | null = null;
  let created = false;
  const [knownId] = await redisPipeline([["HGET", emailsKey(statsId), grant.e]]);
  // Only the index's own record (ownRecord): one under another address is never this link's (Codex G on #3573).
  if (typeof knownId === "string") {
    affiliate = ownRecord(await readAffiliate(store, knownId), knownId, grant.e);
    if (!affiliate && knownId) return { ok: false, reason: "expired" };
  }
  // Declined or removed after this invitation was made: the later decision stands, before anything is read or paid.
  if (affiliate && refusedBy(grant, affiliate)) return { ok: false, reason: "withdrawn" };
  if (fence) {
    // The people read paid for first, by whoever pays for this path (openAffiliateLink's `charge`), rule 30.
    const problem = await partnerShareProblem(store, fence.share, affiliate?.id ?? null, fence.charge);
    if (problem) return { ok: false, reason: problem === "crowded" ? "crowded" : "committed" };
    if (!(await holdLock(fence.held))) throw new LockBusyError("the partner lock was lost before the share was written");
  }
  // An invitation the creator sent (grant.k) arrives already decided: opening
  // it approves them and attaches the share the email stated. Somebody the
  // creator had declined or removed is let back in by it only when it was made
  // after that decision, because then inviting them is the creator changing
  // their mind, in their own words; an older invitation is not (#4045).
  if (affiliate && grant.k === 1) {
    // Only the decision and the share are changed, over exactly the record read: an address set meanwhile is kept.
    // The partner said yes to the share the email stated: that is where its history starts (630 [HN6](39)).
    // Checked again on that record, so a removal written meanwhile is never overwritten by an older invitation.
    let refused = false;
    const changed = await changeAffiliate(store, affiliate.id, (now) => {
      if (refusedBy(grant, now)) {
        refused = true;
        return null;
      }
      // An invitation's share earns from this yes on (shareAt), unless it is the very share already in force.
      const starts = grant.p && !(now.share && sameShare(now.share, grant.p)) ? { shareFrom: Math.floor(Date.now() / 1000), shareBefore: beforeOf(now) } : {};
      const next: Affiliate = { ...now, status: "approved", decidedAt: Date.now(), share: grant.p ?? now.share, ...starts };
      return grant.p ? withTerms(next, startedBy(now.terms ?? NO_TERMS, grant.p)) : next;
    });
    if (refused) return { ok: false, reason: "withdrawn" };
    if (!changed?.next) return { ok: false, reason: "expired" };
    affiliate = changed.next;
  }
  if (!affiliate) {
    // Read exactly (rule 24): an unknown count throws before anything is written, never "room left".
    if ((await peopleCount(store)) >= MAX_AFFILIATES) return { ok: false, reason: "full" };
    const invited = grant.k === 1;
    // Checked again now, because the programme or the recruiter may have changed since the email went out.
    const recruiter = grant.r && !invited ? await readAffiliate(store, grant.r) : null;
    const by =
      recruiter && store.affiliates.secondTier > 0 && recruiter.status === "approved" && canonicalEmail(recruiter.email) !== canonicalEmail(grant.e)
        ? { id: recruiter.id, percent: store.affiliates.secondTier }
        : null;
    // One application per address, however many links are opened at once: the address and the record together.
    const now = Date.now();
    const made = await makeAffiliate(store, grant.e, (id, code) => ({
      id,
      email: grant.e,
      code,
      status: invited ? "approved" : "pending",
      appliedAt: now,
      decidedAt: invited ? now : 0,
      note: grant.n,
      rate: null,
      paypal: "",
      share: invited ? grant.p ?? null : null,
      cleared: null,
      by,
      ...(invited && grant.p ? { terms: startedBy(NO_TERMS, grant.p), shareFrom: Math.floor(now / 1000), shareBefore: { share: null } } : {}),
    }));
    if ("other" in made) {
      // Only the index's own record (ownRecord): one under another address is never this link's (Codex G on #3573).
      affiliate = ownRecord(await readAffiliate(store, made.other), made.other, grant.e);
      if (!affiliate) return { ok: false, reason: "expired" };
    } else {
      affiliate = made.made;
      created = true;
    }
  }

  return { ok: true, affiliate, created };
}

/**
 * The button on the page an emailed link opens. The first time for an
 * address, it makes the application; every time, it signs this browser in.
 */
export async function openAffiliateLink(store: Store, token: string, charge: Charge = PAID): Promise<OpenResult> {
  if (!affiliatesOn(store)) return { ok: false, reason: "unavailable" };
  if (!AFFILIATE_TOKEN_PATTERN.test(token)) return { ok: false, reason: "expired" };
  const statsId = store.statsId as string;
  const [raw] = await redisPipeline([["GET", linkKey(token)]]);
  const grant = parseGrant(raw);
  if (!grant || grant.s !== statsId) return { ok: false, reason: "expired" };
  // Taking nobody new (takesNewAffiliates): refused before anything is written, the link kept (grantOpens).
  if (!(await grantOpens(store, grant))) return { ok: false, reason: "unavailable" };

  // A share carried by an invitation is checked again now, against the partners there are now, under the program's
  // partner lock (#2995 review): each invitation was inside the cap alone when sent, and two accepted could promise
  // 160% of a sale. Over the cap: refused, nothing written, the link (or the studio offer) kept. The people read
  // unknown (UnknownReplyError) or the lock not held (LockBusyError): thrown before any write, the link kept.
  // Reading the people for it is paid first, at its worst, and given back down to what was read (paidPeople): from the
  // store's public requests for an emailed link, from the answering creator's studio requests in their studio (the
  // caller's `charge`). Not taken: "resting", nothing read or written, the link or offer kept. Not known whether taken
  // (the charge threw): UnknownReplyError, never "resting", nothing read or written, the link or offer kept.
  const share = grant.k === 1 ? grant.p : undefined;
  let made: Recorded;
  try {
    made = share
      ? await withPartnerLock(store, (held) => recordFromLink(store, grant, { share, held, charge }))
      : await recordFromLink(store, grant, null);
  } catch (error) {
    if (error instanceof StudioNotPaidError) return { ok: false, reason: "resting" };
    throw error;
  }
  if (!made.ok) return made;
  let { affiliate } = made;
  const { created } = made;

  // Somebody who joined before their page across every store existed is found from their next sign-in.
  await rememberAffiliate(store.sid, affiliate.email);
  const session = randomBytes(32).toString("hex");
  await redisPipeline([
    ["SET", sessionKey(session), JSON.stringify({ s: statsId, a: affiliate.id }), "EX", AFFILIATE_SESSION_SECONDS],
    // Spent: an emailed link signs in once.
    ["DEL", linkKey(token)],
  ]);

  // Approved at once when the creator chose it (624 [SZ8](35)): through the same decision as by hand, so the
  // approval email with their link goes as usual. Only a new application; someone declined or removed stays out,
  // and so does the same inbox written another way (a dot or a "+" tag): an application whose address matches any
  // other record, declined and removed included, waits for the creator instead.
  // The store's own address (the owner's, as it is now) waits too: the owner is never their own affiliate.
  // The choice is read again from the store as it is now, and the application again, so a creator who turned
  // approval off, or declined or removed this person, in the meantime is not overruled.
  const autoChosen = created && grant.k !== 1 && store.affiliates.autoApprove === true && affiliate.status === "pending";
  // A list of the program that could not be read is not "no other inbox": the application waits, said as such.
  const sameInbox = autoChosen
    ? await sameInboxAsAnother(store, affiliate.email, affiliate.id).catch((error: unknown) => {
        if (error instanceof UnknownReplyError) return null;
        throw error;
      })
    : false;
  const knownInbox = sameInbox === true;
  const unreadList = sameInbox === null;
  const ownersInbox = autoChosen && canonicalEmail(affiliate.email) === canonicalEmail(store.email);
  let autoApproved = false;
  if (autoChosen && !knownInbox && !unreadList && !ownersInbox) {
    const now = store.sid ? await storeForId(store.sid) : null;
    const still = now?.affiliates.autoApprove === true ? await readAffiliate(store, affiliate.id) : null;
    if (still?.status === "pending") {
      affiliate = (await decide(store, affiliate.id, "approve")) ?? affiliate;
      autoApproved = affiliate.status === "approved";
    }
  }

  if (created && isSenderConfigured() && grant.k !== 1) {
    const studioLink = `${SITE_URL}/studio/affiliates${store.sid ? `?store=${store.sid}` : ""}`;
    await sendEmail({ meter: { by: "store", store: store, kind: "transactional" },
      from: `Marktmorgen <${senderAddress()}>`,
      to: store.email,
      subject: autoApproved ? `New affiliate: ${affiliate.email}` : `New affiliate application: ${affiliate.email}`,
      text: [
        autoApproved
          ? `${affiliate.email} joined as an affiliate of ${store.name}, approved at once because you chose to approve every application.`
          : `${affiliate.email} applied to be an affiliate of ${store.name}.`,
        ...(knownInbox
          ? ["It was not approved at once: the address matches one already on your list (including people you declined or removed), written the same way or another way, so it waits for your decision."]
          : []),
        ...(ownersInbox ? ["It was not approved at once: it is this store's own address, so it waits for your decision."] : []),
        ...(unreadList
          ? ["It was not approved at once: your list of affiliates could not be checked for the same address just now, so it waits for your decision."]
          : []),
        ...(affiliate.note ? [`Where they will share it: ${affiliate.note}`] : []),
        "",
        autoApproved ? `Remove them in your studio if you would rather not: ${studioLink}` : `Approve or decline them in your studio: ${studioLink}`,
        "",
        autoApproved
          ? "Commissions are paid by you, directly, never by Marktmorgen."
          : "Nothing changes until you decide. Commissions are paid by you, directly, never by Marktmorgen.",
      ].join("\n"),
    }).catch((error) => console.error("telling a creator about an application failed", error));
  }
  // And their phone, when a device of theirs asked for applications
  // (lib/phone-alerts.ts): no address on a lock screen, only that one came.
  if (created) {
    await alertCreator(
      store,
      "affiliate",
      grant.k === 1
        ? { title: "Your partner accepted", body: `Somebody you invited as a partner on ${store.name} opened their link.`, url: store.sid ? `/studio/affiliates?store=${store.sid}` : "/studio/affiliates" }
        : autoApproved
          ? { title: "New affiliate", body: `Someone joined as an affiliate of ${store.name}, approved at once as you chose.`, url: store.sid ? `/studio/affiliates?store=${store.sid}` : "/studio/affiliates" }
          : { title: "New affiliate application", body: `Someone applied to promote ${store.name}. Approve or decline them in your studio.`, url: store.sid ? `/studio/affiliates?store=${store.sid}` : "/studio/affiliates" },
      { seed: affiliate.id },
    ).catch((error) => console.error("an application notification failed", error));
  }
  return { ok: true, session, affiliate, created };
}

/**
 * Whether another record of this store than `self`, in any state (declined
 * and removed included), reaches the same inbox as `address`, by its address
 * or its payout address, written the same or another way (canonicalEmail).
 * Throws UnknownReplyError when the program's people could not be read.
 */
async function sameInboxAsAnother(store: Store, address: string, self: string | null): Promise<boolean> {
  const mine = canonicalEmail(address);
  return (await listAffiliates(store)).some(
    (other) => other.id !== self && (canonicalEmail(other.email) === mine || canonicalEmail(payAddress(other)) === mine),
  );
}

/** Whether buyers may join this store's programme on their own (lib/affiliate-setting.ts). */
export function buyersJoin(store: Store): boolean {
  return takesNewAffiliates(store) && store.affiliates.buyers;
}

const SESSION_ID = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;

/**
 * The address that paid for a checkout of this store, read from the creator's
 * own Stripe account, or null. The checkout's id is what the thanks page and
 * the purchase email already carry as the buyer's proof of the order, so it
 * proves the same thing here: this is the person who paid.
 */
export async function buyerOfOrder(store: Store, sessionId: string): Promise<string | null> {
  if (!SESSION_ID.test(sessionId) || !store.stripeAccountId) return null;
  let session: Record<string, unknown>;
  try {
    session = await onAccount("GET", store.stripeAccountId, `/checkout/sessions/${encodeURIComponent(sessionId)}`);
  } catch {
    return null;
  }
  const meta = (session.metadata ?? {}) as Record<string, string>;
  if (!saleHandles(store).has(meta.store ?? "")) return null;
  if (!isSettled(session)) return null;
  const details = session.customer_details as { email?: unknown } | null | undefined;
  const email = typeof details?.email === "string" ? details.email : typeof session.customer_email === "string" ? session.customer_email : "";
  return email && EMAIL_PATTERN.test(email) ? normaliseEmail(email) : null;
}

export type JoinResult =
  | { ok: true; session: string; affiliate: Affiliate; created: boolean }
  | { ok: false; reason: "unavailable" | "order" | "owner" | "declined" | "full" }
  /** Already an affiliate here: an order is no sign-in, so the caller emails their link (MM-SA-34). */
  | { ok: false; reason: "known"; email: string; affiliate: Affiliate };

/**
 * A buyer taking their own link, where the creator lets buyers join: made
 * and approved at once, or — for a buyer who had applied and was waiting —
 * approved now. Somebody the creator declined or removed is not let back in
 * this way: that decision was theirs.
 */
export async function joinAsBuyer(store: Store, sessionId: string): Promise<JoinResult> {
  if (!buyersJoin(store)) return { ok: false, reason: "unavailable" };
  const email = await buyerOfOrder(store, sessionId);
  if (!email) return { ok: false, reason: "order" };
  if (canonicalEmail(email) === canonicalEmail(store.email)) return { ok: false, reason: "owner" };
  const statsId = store.statsId as string;

  let affiliate: Affiliate | null = null;
  let created = false;
  const [knownId] = await redisPipeline([["HGET", emailsKey(statsId), email]]);
  if (typeof knownId === "string") affiliate = await readAffiliate(store, knownId);
  // The same inbox as another record, declined and removed included, written another way (a "+" tag, dots at
  // Gmail): not let in by an order; an application waits for the creator instead (624 [SZ8](35)).
  const knownInbox = await sameInboxAsAnother(store, email, affiliate?.id ?? null);
  if (affiliate) {
    if (affiliate.status === "declined" || affiliate.status === "removed") return { ok: false, reason: "declined" };
    // Somebody waiting who holds a share stays waiting: approving them makes the share count, and that is the
    // creator's decision, checked against the cap (decide), never an order's (#2995, rule 30).
    if (affiliate.status === "pending" && !knownInbox && affiliate.share === null) {
      // Over exactly the record read, and only while it still waits with no share.
      const changed = await changeAffiliate(store, affiliate.id, (now) =>
        now.status === "pending" && now.share === null ? { ...now, status: "approved", decidedAt: Date.now() } : null,
      );
      affiliate = changed?.next ?? changed?.before ?? affiliate;
    }
  } else {
    // Read exactly (rule 24): an unknown count throws before anything is written, never "room left".
    if ((await peopleCount(store)) >= MAX_AFFILIATES) return { ok: false, reason: "full" };
    const now = Date.now();
    const made = await makeAffiliate(store, email, (id, code) =>
      knownInbox
        ? { id, email, code, status: "pending", appliedAt: now, decidedAt: 0, note: "Joined after buying", rate: null, paypal: "", share: null, cleared: null, by: null }
        : { id, email, code, status: "approved", appliedAt: now, decidedAt: now, note: "Joined after buying", rate: null, paypal: "", share: null, cleared: null, by: null },
    );
    if ("other" in made) {
      // The same buyer pressing twice at once: the other press made them.
      affiliate = await readAffiliate(store, made.other);
      if (!affiliate) return { ok: false, reason: "order" };
    } else {
      affiliate = made.made;
      created = true;
    }
  }

  // An order's id travels in the purchase email, the thanks page's address and the ad pixels' events
  // (MM-SA-25), and is honored here for as long as Stripe keeps the checkout: it proves who paid, not
  // who holds the browser now. It makes a new affiliate, never a session on one that was already there,
  // with its address, earnings and where their money is paid: that one signs in by the emailed link (MM-SA-34).
  if (!created) return { ok: false, reason: "known", email: affiliate.email, affiliate };

  const session = randomBytes(32).toString("hex");
  await redisPipeline([["SET", sessionKey(session), JSON.stringify({ s: statsId, a: affiliate.id }), "EX", AFFILIATE_SESSION_SECONDS]]);
  if (created) {
    await alertCreator(
      store,
      "affiliate",
      affiliate.status === "pending"
        ? { title: "New affiliate application", body: `Someone who bought from ${store.name} asked for a link. Their address matches one already on your list, so it waits for you.`, url: store.sid ? `/studio/affiliates?store=${store.sid}` : "/studio/affiliates" }
        : { title: "A buyer became an affiliate", body: `Someone who bought from ${store.name} took their own link to share it.`, url: store.sid ? `/studio/affiliates?store=${store.sid}` : "/studio/affiliates" },
      { seed: affiliate.id },
    ).catch((error) => console.error("a new-affiliate notification failed", error));
  }
  return { ok: true, session, affiliate, created };
}

/** The affiliate a browser is signed in as, on this store, or null. */
export async function affiliateForSession(store: Store, session: string | undefined): Promise<Affiliate | null> {
  if (!session || !AFFILIATE_TOKEN_PATTERN.test(session) || !store.statsId || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", sessionKey(session)]]);
  if (typeof raw !== "string") return null;
  try {
    const value = JSON.parse(raw) as { s?: unknown; a?: unknown };
    if (value.s !== store.statsId || typeof value.a !== "string") return null;
    return await readAffiliate(store, value.a);
  } catch {
    return null;
  }
}

export async function endAffiliateSession(session: string | undefined): Promise<void> {
  if (!session || !AFFILIATE_TOKEN_PATTERN.test(session) || !isRedisConfigured()) return;
  // 0 or 1 is done; any other answer leaves the session possibly open, so the sign-out never says it ended (rule 24).
  const deleted = countOf(repliesFor(await redisPipeline([["DEL", sessionKey(session)]]), 1)?.[0]);
  if (deleted === null || deleted > 1) throw new UnknownReplyError("the affiliate session's delete");
}

// ---- The creator's decisions ---------------------------------------------

export type Decision = "approve" | "decline" | "remove" | "restore";

/** A share that would pass the cap if its holder became approved now (lib/partner-share.ts). Nothing was written. */
export class ShareCapError extends Error {
  constructor(readonly problem: ShareProblem) {
    super(`a partner share would pass the cap: ${problem}`);
    this.name = "ShareCapError";
  }
}

/**
 * Lets someone in, turns them down, or takes them out. Their history stays.
 *
 * Somebody holding a share who becomes approved (a removed partner restored, a pending person approved) makes that
 * share count again, so the cap is checked again first, under the program's partner lock, against the partners read
 * exactly now (#2995, rule 30). Over it: ShareCapError, nothing written. Unknown reply: UnknownReplyError; the lock
 * not held: LockBusyError; nothing written either way.
 *
 * Declining or removing somebody whose dated share still runs is refused (heldByTerm, 630 [HN6](39)): taken out, they
 * would earn nothing before the end both agreed to. Checked on the record as it is written: null here, "term" from
 * decideWhy. Anybody else is taken out with their share kept as it is and a waiting change taken back (takenOut).
 * `nowSeconds` is the time of the decision.
 */
export async function decide(
  store: Store,
  id: string,
  decision: Decision,
  charge: Charge = PAID,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): Promise<Affiliate | null> {
  try {
    return await decideOn(store, id, decision, charge, nowSeconds);
  } catch (error) {
    if (error instanceof TermHeldError) return null;
    throw error;
  }
}

/** Thrown inside a decision on a partner whose dated share still runs: nothing is written. */
class TermHeldError extends Error {
  constructor() {
    super("a partner's dated share still runs");
    this.name = "TermHeldError";
  }
}

export type DecideResult =
  | { ok: true; affiliate: Affiliate }
  /** "term": their dated share still runs (heldByTerm), so the store does not take them out alone. */
  | { ok: false; reason: "unknown" | "term" }
  /** Letting back in somebody whose share still runs, when it no longer fits what its products promise. */
  | { ok: false; reason: "cap"; problem: ShareProblem };

/** As decide, saying why nothing was done. UnknownReplyError and LockBusyError are still thrown: nothing written. */
export async function decideWhy(
  store: Store,
  id: string,
  decision: Decision,
  nowSeconds: number = Math.floor(Date.now() / 1000),
  charge: Charge = PAID,
): Promise<DecideResult> {
  try {
    const affiliate = await decideOn(store, id, decision, charge, nowSeconds);
    return affiliate ? { ok: true, affiliate } : { ok: false, reason: "unknown" };
  } catch (error) {
    if (error instanceof TermHeldError) return { ok: false, reason: "term" };
    if (error instanceof ShareCapError) return { ok: false, reason: "cap", problem: error.problem };
    throw error;
  }
}

async function decideOn(store: Store, id: string, decision: Decision, charge: Charge, nowSeconds: number): Promise<Affiliate | null> {
  const found = await readAffiliate(store, id);
  if (!found) return null;
  const status: AffiliateStatus =
    decision === "approve" || decision === "restore" ? "approved" : decision === "decline" ? "declined" : "removed";
  const takesOut = status !== "approved";
  if (takesOut && heldByTerm(found, nowSeconds)) throw new TermHeldError();
  // Only a share still running counts again (lib/partner-terms-rules.ts): one past its end promises nothing more.
  const counts = (a: Affiliate) => status === "approved" && a.status !== "approved" && shareRunning(a.share, nowSeconds);
  // Only the decision is changed, over exactly the record read (changeAffiliate): a share, a rate or an address
  // written meanwhile is kept. `checked` is the share the cap was checked with: when the record now holds another
  // (it can only change under the partner lock this decision holds), nothing is written. With no lock (`checked`
  // undefined), a record that now holds a share this decision would make count is never written: the decision goes
  // again under the lock (NeedsPartnerLock), so a share given meanwhile is checked against the cap (pre-review M1).
  const write = async (checked: PartnerShare | null | undefined) => {
    const changed = await changeAffiliate(store, id, (now) => {
      if (checked === undefined && counts(now)) throw new NeedsPartnerLock();
      if (checked !== undefined && JSON.stringify(now.share) !== JSON.stringify(checked)) {
        throw new LockBusyError("a partner's share changed while the decision was written");
      }
      // Read again as it is written: a dated share given meanwhile is never taken out by this decision.
      if (takesOut && heldByTerm(now, nowSeconds)) throw new TermHeldError();
      return takesOut ? takenOut(now, status, nowSeconds) : { ...now, status, decidedAt: Date.now() };
    });
    return changed?.next ? { affiliate: changed.before, next: changed.next } : null;
  };
  const locked = () =>
    withPartnerLock(store, async (held) => {
      // Read again under the lock: the share or the status may have changed since.
      const now = await readAffiliate(store, id);
      if (!now) return null;
      if (counts(now) && now.share) {
        const problem = await partnerShareProblem(store, now.share, now.id, charge, nowSeconds);
        if (problem) throw new ShareCapError(problem);
        if (!(await holdLock(held))) throw new LockBusyError("the partner lock was lost before the decision was written");
      }
      return write(now.share);
    });
  const written = counts(found)
    ? await locked()
    : await write(undefined).catch((error: unknown) => {
        if (error instanceof NeedsPartnerLock) return locked();
        throw error;
      });
  if (!written) return null;
  const { affiliate, next } = written;
  if (decision === "approve" && affiliate.status === "pending") await tellApproved(store, affiliate);
  return next;
}

/** Thrown inside a change written with no partner lock that turns out to need it: the caller goes again under it. */
class NeedsPartnerLock extends Error {
  constructor() {
    super("the change needs the partner lock");
    this.name = "NeedsPartnerLock";
  }
}

/** Emails somebody just approved their link and the program's terms, when the store can send. Never throws. */
async function tellApproved(store: Store, affiliate: Affiliate): Promise<void> {
  if (isSenderConfigured()) {
    const a = affiliatesWords(store.language);
    await sendEmail({ meter: { by: "store", store: store, kind: "email" },
      from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
      to: affiliate.email,
      subject: a.approvedSubject(store.name),
      text: [
        a.approvedIntro(store.name),
        "",
        affiliateLink(store, affiliate.code),
        "",
        a.approvedTerms(
          store.affiliates.days,
          affiliate.rate ?? store.affiliates.percent,
          affiliate.rate === null && Object.keys(store.affiliates.rates).length > 0,
        ),
        "",
        a.termDisclose,
        // Pay per lead, when the program pays it (lib/affiliate-leads.ts): its terms and its own disclosure.
        ...(store.affiliates.lead.kind !== "none"
          ? (() => {
              const lw = leadWords(store.language);
              const amount = (cents: number) => formatMoney(cents, store.currency, LANGUAGES[parseLanguage(store.language)].locale);
              return ["", lw.term(store.affiliates.lead.kind, amount(store.affiliates.lead.cents), store.name), lw.termRules(store.affiliates.lead.hold, store.affiliates.lead.daily, amount(store.affiliates.lead.budget), store.name), "", lw.disclose];
            })()
          : []),
        "",
        a.approvedPage(`${SITE_URL}/@${store.handle}/affiliates`),
        "",
        a.paidByStore(store.name),
      ].join("\n"),
    }).catch((error) => console.error("telling an affiliate they were approved failed", error));
  }
}

// ---- Several decisions at once, with undo (630 [HN6](4), unit 1) ----------

/** The most applications one press decides, and how long its undo lasts. */
export const MAX_BULK_DECISIONS = 100;
export const BULK_UNDO_MS = 10 * 60_000;

/** How one affiliate stood before a decision in bulk: what an undo puts back. */
export type Before = { id: string; status: AffiliateStatus; decidedAt: number };

// ---- What a change in bulk reads, and the studio requests it takes first (pre-review M2) ----

/**
 * What one more studio request covers of a change in bulk (tests/plan-cost-registry.test.ts holds both under
 * UNIT_COST.studio, at a light request's shape): STUDIO_UNIT_COMMANDS commands, or STUDIO_UNIT_BYTES bytes through the
 * database, as lib/segments.ts counts a megabyte read. A change in bulk takes, before each part of it, the studio
 * requests that part costs at its worst size (bulkUnits), on top of the one its press took;
 * tests/affiliate-bulk-cost.test.ts measures every command and byte of a batch inside what it took.
 */
export const STUDIO_UNIT_COMMANDS = 20;
export const STUDIO_UNIT_BYTES = 1_000_000;

/**
 * The most bytes one affiliate's record can take as JSON, by the caps it is written and read with (parseAffiliate):
 * two addresses of MAX_EMAIL_LENGTH and a note of MAX_NOTE_LENGTH characters, each character at its widest (a control
 * character, six bytes escaped), a share of 200 product ids of 40 characters, 50 ids let through and the rest, and
 * a partner's terms (630 [HN6](39)): a change waiting as wide as a share, and MAX_TERM_HISTORY steps of history.
 * tests/affiliate-bulk-cost.test.ts holds the widest record under it (28,091 bytes at 32,000; with shareFrom and the
 * share before it, as wide as a share, 36,821 bytes, so 40,000 since Codex G's point 3 on #1924, option c1).
 */
export const AFFILIATE_RECORD_MAX_BYTES = 40_000;

/**
 * Commands the partner lock takes at the most: a try every 20 ms, doubling up to 250 ms, for PARTNER_LOCK_WAIT_MS;
 * keeping it before the first write and every BATCH_HOLD_EVERY writes after; letting it go.
 */
const LOCK_COMMANDS = 16 + Math.ceil(MAX_BULK_DECISIONS / 25) + 2;
/** How many writes of a batch go between two checks that the partner lock is still held. */
const BATCH_HOLD_EVERY = 25;
/** Commands one write of a batch takes at the most: the swap, the HEXISTS that says gone or changed, the hub's two. */
const WRITE_COMMANDS = 4;

/**
 * Studio requests that cover `commands` commands and `bytes` bytes through the database: each request covers a share
 * of either, and the shares add up, so together they cover both (and a light request's own time, each).
 */
export function bulkUnits(commands: number, bytes: number): number {
  return Math.ceil(commands / STUDIO_UNIT_COMMANDS + bytes / STUDIO_UNIT_BYTES);
}

/**
 * Bytes a record read moves, at most: its text inside a JSON reply, each character escaped at most to two bytes
 * (Upstash answers JSON), and the reply's framing.
 */
const readBytes = (records: number) => records * (2 * AFFILIATE_RECORD_MAX_BYTES + 64);
/** Bytes one write moves, at most: the script, the record as read and as written, escaped, and the hub's commands. */
const writeBytes = (raw: number, next: number) => 2 * (raw + next) + 1_200;
const utf8 = (text: string) => Buffer.byteLength(text, "utf8");

/**
 * What a part of a change has read and written so far, measured as it went: its commands, and the bytes of their
 * JSON sent and of the replies' JSON answered (lib/redis.ts sends and reads JSON), never less than moved.
 */
export type Meter = { commands: number; bytes: number; /** A reply was not understood: what moved is not known, nothing is given back. */ unsure?: boolean };
const meterOf = (): Meter => ({ commands: 0, bytes: 0 });
/** Counts one pipeline on `meter` as Upstash moves it. */
function counted(meter: Meter | undefined, commands: readonly (readonly (string | number)[])[], replies: unknown): void {
  if (!meter) return;
  meter.commands += commands.length;
  meter.bytes += utf8(JSON.stringify(commands)) + utf8(JSON.stringify(replies ?? null)) + 16 * commands.length;
}

/** Studio requests taken before a reading; `give(n)` gives back `n` of them, in the window they were taken in. */
export type Hold = {
  /** Gives back `units` taken and not needed, never more than were taken. */
  give: (units: number) => Promise<void>;
  /**
   * Counts `units` more, already used by a read that moved more than was taken for it, past the figure if it must
   * (lib/store-allowance.ts forceAllowance): a read is never refused after it was made.
   */
  force: (units: number) => Promise<void>;
};
/**
 * Takes this many of the store's studio requests before the work they pay for: null when they were not taken. A
 * charge that cannot tell whether they were taken throws: that is unknown, never "used up" (rule 24).
 */
export type Charge = (units: number) => Promise<Hold | null>;
/** For a caller that already paid for the work, or a test of the work alone. */
const PAID: Charge = async () => ({ give: async () => {}, force: async () => {} });
/** Commands one take of studio requests uses itself, and its give-back (lib/studio-route.ts holdStudio). */
const TAKE_COMMANDS = 6;
type Taken = { units: number; hold: Hold };
/**
 * Takes, before the work, the studio requests `commands` commands and `bytes` bytes cost at most, with the take's own:
 * null when they were not taken. A charge that threw is not known to have taken them or not (rule 24): logged and
 * thrown as UnknownReplyError, never read as "used up"; nothing is read or written for it and nothing given back.
 */
async function take(charge: Charge, commands: number, bytes: number): Promise<Taken | null> {
  if (commands <= 0 && bytes <= 0) return { units: 0, hold: { give: async () => {}, force: async () => {} } };
  const units = bulkUnits(commands + TAKE_COMMANDS, bytes);
  let hold: Hold | null;
  try {
    hold = await charge(units);
  } catch (error) {
    console.error("taking studio requests for an affiliate reading answered unknown", error);
    throw error instanceof UnknownReplyError ? error : new UnknownReplyError("a take of studio requests");
  }
  return hold ? { units, hold } : null;
}
/** As take, for a batch that names who it left out: "used" when not taken, "unavailable" when not known. */
async function takeOrWhy(charge: Charge, commands: number, bytes: number): Promise<Taken | "used" | "unavailable"> {
  try {
    return (await take(charge, commands, bytes)) ?? "used";
  } catch (error) {
    if (error instanceof UnknownReplyError) return "unavailable";
    throw error;
  }
}
/**
 * Once the part is done and measured, gives back what was taken beyond the measure, rounded up: the store pays what
 * was really read and written, never less (coordinator, 2026-11-07). A part that moved more than it took (records
 * added between the count and the read) is counted at what it really read, past the figure if it must (Hold.force,
 * lib/store-allowance.ts forceAllowance): never refused after the read, since it was read.
 */
async function settle(taken: Taken, meter: Meter): Promise<void> {
  if (meter.unsure) return;
  const needed = bulkUnits(meter.commands + TAKE_COMMANDS, meter.bytes);
  if (needed < taken.units) await taken.hold.give(taken.units - needed).catch(() => {});
  else if (needed > taken.units) await taken.hold.force(needed - taken.units).catch(() => {});
}

/** The studio requests a reading needs were not taken (used up, or not counted just now): nothing was read or written. */
export class StudioNotPaidError extends Error {
  constructor() {
    super("the studio requests this reading needs were not taken");
    this.name = "StudioNotPaidError";
  }
}

/**
 * The program's people, read for the 90% cap: counted first (HLEN), the read taken at its worst (that many records of
 * AFFILIATE_RECORD_MAX_BYTES), then settled at what it moved. StudioNotPaidError when not taken, nothing read;
 * UnknownReplyError as listAffiliates. A caller that pays nothing (PAID) reads as listAffiliates does.
 */
async function paidPeople(store: Store, charge: Charge): Promise<Affiliate[]> {
  // A share that does not read exactly is unknown to the cap, never "no share" (commitmentsExact, Codex G on #1924).
  if (charge === PAID || !store.statsId || !isRedisConfigured()) {
    return [...commitmentsExact(await peopleExact(store)).values()].map((one) => one.affiliate).sort((a, b) => b.appliedAt - a.appliedAt);
  }
  const meter = meterOf();
  const count = await peopleCount(store, meter);
  const taken = await take(charge, 2, readBytes(count));
  if (!taken) throw new StudioNotPaidError();
  const people = await peopleExact(store, meter);
  await settle(taken, meter);
  return [...commitmentsExact(people).values()].map((one) => one.affiliate).sort((a, b) => b.appliedAt - a.appliedAt);
}

type BatchWrite = { id: string; raw: string; change: (now: Affiliate) => Affiliate | null };
type BatchResult = { before: Affiliate; next: Affiliate } | HeldWhy | null;

/**
 * Writes each change over exactly the record as the batch read it (changeAffiliate with `known`): no record is read
 * again. Per id: the record before and after, null when `change` wrote nothing, or why not ("gone": no longer there;
 * "unavailable": changed meanwhile, an unknown reply, or the partner lock lost). With `held`, the lock is confirmed
 * before the first write and every BATCH_HOLD_EVERY after; once lost, nothing more is written. What it moved is
 * counted on `meter`.
 */
async function writeBatch(store: Store, writes: readonly BatchWrite[], meter: Meter, held?: Held): Promise<Map<string, BatchResult>> {
  const out = new Map<string, BatchResult>();
  let lost = false;
  for (const [i, one] of writes.entries()) {
    if (held && !lost && i % BATCH_HOLD_EVERY === 0) {
      // One script that keeps the lock: its key, token and term, both ways.
      meter.commands += 1;
      meter.bytes += 400;
      if (!(await holdLock(held))) lost = true;
    }
    if (lost) {
      out.set(one.id, "unavailable");
      continue;
    }
    try {
      const changed = await changeAffiliate(store, one.id, one.change, one.raw, meter);
      out.set(one.id, changed === null ? "gone" : changed.next ? { before: changed.before, next: changed.next } : null);
    } catch (error) {
      if (error instanceof UnknownReplyError) meter.unsure = true;
      if (error instanceof UnknownReplyError || error instanceof LockBusyError) out.set(one.id, "unavailable");
      else throw error;
    }
  }
  return out;
}

/** The people a batch asks about, at most MAX_BULK_DECISIONS, once each, in order. */
const batchIds = (ids: readonly string[]) => [...new Set(ids)].slice(0, MAX_BULK_DECISIONS);

/**
 * The records a batch asks about (one HMGET), taken first at their worst and settled at what was read: null when the
 * studio requests were not taken ("used"), or the take or the reply was not exact ("unavailable", nothing given back).
 */
async function batchRecords(store: Store, ids: readonly string[], charge: Charge): Promise<Map<string, Read | null> | "used" | "unavailable"> {
  const taken = await takeOrWhy(charge, 1, readBytes(ids.length));
  if (typeof taken === "string") return taken;
  const meter = meterOf();
  const records = await recordsExact(store, ids, meter).catch((error: unknown) => {
    if (error instanceof UnknownReplyError) return null;
    throw error;
  });
  if (!records) return "unavailable";
  await settle(taken, meter);
  return records;
}

/**
 * Runs `work` under the partner lock with the store read again exactly now, the lock's commands and the store's read
 * taken first at their worst (LOCK_COMMANDS, MAX_STORE_BYTES) and settled once the store is read. False when the
 * studio requests were not taken: nothing done.
 */
async function withPaidStore(store: Store, charge: Charge, work: (now: Store, lock: Held) => Promise<void>): Promise<boolean> {
  const taken = await take(charge, LOCK_COMMANDS + 1, 2 * MAX_STORE_BYTES);
  if (!taken) return false;
  // The lock's own commands are counted at their most (its tries are not counted one by one).
  const meter: Meter = { commands: LOCK_COMMANDS, bytes: LOCK_COMMANDS * 300 };
  let entered = false;
  try {
    await withPartnerLock(store, async (lock) => {
      entered = true;
      const now = await storeNow(store, meter);
      await settle(taken, meter);
      await work(now, lock);
    });
  } finally {
    // The lock never taken: the store was not read, so what was set aside for it is given back. Taken but the store
    // not read exactly: what moved is not known, so nothing is given back.
    if (!entered) await settle(taken, meter);
  }
  return true;
}

/**
 * The program's people, read under the partner lock for the cap: counted (HLEN), taken at their worst, read (HGETALL)
 * and settled at what was read. "used" when not taken: nothing read.
 */
async function batchPeople(now: Store, charge: Charge): Promise<Map<string, Read> | "used"> {
  const meter = meterOf();
  const count = await peopleCount(now, meter);
  const taken = await take(charge, 2, readBytes(count));
  if (!taken) return "used";
  const people = await peopleExact(now, meter);
  await settle(taken, meter);
  // A share that does not read exactly is unknown to the cap (commitmentsExact): the batch leaves those it checks out.
  return commitmentsExact(people);
}

/**
 * Approves or declines several pending applications at once. Only pending ones are touched; anybody already decided
 * is left as they are. Each approval emails its link, as one at a time does. Returns how each stood before, for an
 * undo, and who was left out and why (lib/affiliate-bulk-words.ts), never a silent gap in the count.
 *
 * One read of the people asked for (HMGET). Approving somebody who holds a share makes it count, so those are
 * checked, together, under ONE partner lock, against ONE read of the store and of the program's people: each one in
 * turn against the partners as they would stand with the ones before it approved (pre-review M2). Each part is taken
 * in studio requests first at its worst (`charge`, bulkUnits) and, once done, settled at what it really moved; one
 * that was not taken is left out as "used", one not known to be taken as "unavailable", nothing read or written for it.
 */
export async function decideMany(
  store: Store,
  ids: string[],
  decision: "approve" | "decline",
  charge: Charge = PAID,
): Promise<{ before: Before[]; held: HeldOne[] }> {
  const status: AffiliateStatus = decision === "approve" ? "approved" : "declined";
  const asked = batchIds(ids);
  const held: HeldOne[] = [];
  const outcome = new Map<string, BatchResult>();
  const email = new Map<string, string>();
  const leave = (list: readonly string[], why: HeldWhy) => list.forEach((id) => outcome.set(id, why));
  const finish = () => {
    const before: Before[] = [];
    for (const id of asked) {
      const result = outcome.get(id);
      if (result === undefined || result === null) continue;
      if (typeof result === "string") held.push({ id, email: email.get(id) ?? "", why: result });
      else before.push({ id, status: result.before.status, decidedAt: result.before.decidedAt });
    }
    return { before, held };
  };
  leave(asked.filter((id) => !AFFILIATE_ID_PATTERN.test(id)), "gone");
  const valid = asked.filter((id) => AFFILIATE_ID_PATTERN.test(id));
  if (!valid.length) return finish();
  if (!store.statsId || !isRedisConfigured()) return (leave(valid, "unavailable"), finish());
  const records = await batchRecords(store, valid, charge);
  if (typeof records === "string") return (leave(valid, records), finish());

  const plain: BatchWrite[] = [];
  const shared: string[] = [];
  const atSeconds = Math.floor(Date.now() / 1000);
  // A decline takes back a change waiting for their answer (takenOut, 630 [HN6](39)).
  const decided = (now: Affiliate): Affiliate => (status === "approved" ? { ...now, status, decidedAt: Date.now() } : takenOut(now, status, atSeconds));
  for (const id of valid) {
    const read = records.get(id);
    if (!read) {
      outcome.set(id, "gone");
      continue;
    }
    email.set(id, read.affiliate.email);
    if (read.affiliate.status !== "pending") continue;
    // Somebody waiting whose dated share still runs is not declined by the store alone: named, nothing written.
    if (status !== "approved" && heldByTerm(read.affiliate, atSeconds)) {
      outcome.set(id, "term");
      continue;
    }
    // Over exactly the record read (no running share then): one given a share meanwhile is not written.
    if (status === "approved" && shareRunning(read.affiliate.share, atSeconds)) shared.push(id);
    else plain.push({ id, raw: read.raw, change: (now) => (now.status === "pending" ? decided(now) : null) });
  }
  const writing = plain.reduce((sum, one) => sum + writeBytes(utf8(one.raw), utf8(one.raw) + 64), 0) + shared.length * writeBytes(AFFILIATE_RECORD_MAX_BYTES, AFFILIATE_RECORD_MAX_BYTES);
  const writes = await takeOrWhy(charge, WRITE_COMMANDS * (plain.length + shared.length), writing);
  if (typeof writes === "string") return (leave([...plain.map((one) => one.id), ...shared], writes), finish());
  const wrote = meterOf();
  for (const [id, result] of await writeBatch(store, plain, wrote)) outcome.set(id, result);

  if (shared.length) {
    try {
      const ran = await withPaidStore(store, charge, async (now, lock) => {
        const everyone = await batchPeople(now, charge);
        if (everyone === "used") return leave(shared, "used");
        const people = [...everyone.values()].map((one) => one.affiliate);
        const at = new Map(people.map((one, i) => [one.id, i]));
        const approving: BatchWrite[] = [];
        for (const id of shared) {
          const read = everyone.get(id);
          const i = at.get(id);
          if (!read || i === undefined) {
            outcome.set(id, "gone");
            continue;
          }
          const share = read.affiliate.share;
          if (read.affiliate.status !== "pending") continue;
          if (share) {
            // Against the partners as they stand with those approved before it in this batch.
            const problem = shareProblemAmong(now.affiliates, people, share, id, atSeconds);
            if (problem) {
              outcome.set(id, problem === "crowded" ? "crowded" : "cap");
              continue;
            }
          }
          people[i] = { ...read.affiliate, status };
          approving.push({ id, raw: read.raw, change: (x) => (x.status === "pending" ? decided(x) : null) });
        }
        for (const [id, result] of await writeBatch(store, approving, wrote, lock)) outcome.set(id, result);
      });
      if (!ran) leave(shared, "used");
    } catch (error) {
      if (!(error instanceof UnknownReplyError || error instanceof LockBusyError)) throw error;
    }
    // Not reached for an unknown reply, or the lock held elsewhere: nothing was written for them.
    leave(shared.filter((id) => !outcome.has(id)), "unavailable");
  }
  await settle(writes, wrote);
  if (status === "approved") {
    for (const id of asked) {
      const result = outcome.get(id);
      if (result && typeof result === "object" && result.before.status === "pending") await tellApproved(store, result.before);
    }
  }
  return finish();
}

/**
 * Puts back how each affiliate stood before a decision in bulk, for those
 * still exactly as that decision left them and within BULK_UNDO_MS of it: a
 * later decision by hand is never overwritten. An approval email already
 * sent is not taken back; the studio says so. One read of them all (HMGET); each part taken first and settled once
 * done, like the decision (decideMany). Returns how many were put back (`undone`), how many could not be just now
 * (`left`: a reply not understood, or the record changed meanwhile) and whether the studio requests it needs were not
 * taken (`used`: nothing read or written, so the caller must not say anything was put back).
 */
export async function undoMany(store: Store, before: Before[], decision: "approve" | "decline", now = Date.now(), charge: Charge = PAID): Promise<UndoResult> {
  const left: AffiliateStatus = decision === "approve" ? "approved" : "declined";
  const entries = new Map<string, Before>();
  for (const entry of before.slice(0, MAX_BULK_DECISIONS)) if (entry.status === "pending" && AFFILIATE_ID_PATTERN.test(entry.id)) entries.set(entry.id, entry);
  if (!entries.size) return { undone: 0, left: 0, used: false };
  if (!store.statsId || !isRedisConfigured()) return { undone: 0, left: entries.size, used: false };
  const records = await batchRecords(store, [...entries.keys()], charge);
  if (records === "used") return { undone: 0, left: entries.size, used: true };
  if (records === "unavailable") return { undone: 0, left: entries.size, used: false };
  const writes: BatchWrite[] = [];
  for (const [id, entry] of entries) {
    const read = records.get(id);
    if (!read) continue;
    // Over exactly the record read, and only while it is still as the bulk decision left it.
    writes.push({
      id,
      raw: read.raw,
      change: (affiliate) =>
        affiliate.status !== left || now - affiliate.decidedAt > BULK_UNDO_MS || affiliate.decidedAt < entry.decidedAt
          ? null
          : // Somebody given a share (or asked about one) since the approval is a partner now: sending them back to
            // waiting would end it with no step in its history, so the undo leaves them as they are (630 [HN6](39)).
            affiliate.share !== null || affiliate.terms?.change
            ? null
            : { ...affiliate, status: entry.status, decidedAt: entry.decidedAt },
    });
  }
  const taken = await takeOrWhy(charge, WRITE_COMMANDS * writes.length, writes.reduce((sum, one) => sum + writeBytes(utf8(one.raw), utf8(one.raw) + 64), 0));
  // Not known whether taken: nothing written, all of them left to try again, and not said to be used up.
  if (typeof taken === "string") return { undone: 0, left: writes.length, used: taken === "used" };
  const wrote = meterOf();
  let undone = 0;
  let notNow = 0;
  for (const result of (await writeBatch(store, writes, wrote)).values()) {
    if (result && typeof result === "object") undone += 1;
    else if (result === "unavailable") notNow += 1;
  }
  await settle(taken, wrote);
  return { undone, left: notNow, used: false };
}

/**
 * What an undo in bulk did: how many were put back, how many could not be just now (an undo may be pressed again for
 * them), and whether nothing was done because the studio requests it needs were not taken.
 */
export type UndoResult = { undone: number; left: number; used: boolean };

/** How one affiliate's own share stood before a change in bulk: what an undo puts back. */
export type RateBefore = { id: string; rate: number | null };

/** One affiliate's share a batch changes: to `rate`, only while `when` holds for their record. */
type RateAsk = { id: string; rate: number | null; when: (now: Affiliate) => boolean };

/**
 * Changes several affiliates' own shares at once (setRatesMany, undoRates). One read of them all (HMGET); a share of
 * their own that only goes down is written at once. Every other change is judged together, under ONE partner lock,
 * against ONE read of the store: one that pays no more on any product (paysNoMore) is written without reading the
 * people; the rest are checked against the cap with ONE read of the program's people, each in turn against the
 * program as it stands with the ones before it changed (pre-review M2). Each part is taken in studio requests first
 * at its worst (`charge`) and settled once done at what it really moved; one that was not taken is left out as
 * "used". Returns those written, with their share before, and who was left out and why.
 */
async function changeRates(store: Store, asks: readonly RateAsk[], charge: Charge): Promise<{ done: RateBefore[]; held: HeldOne[] }> {
  const outcome = new Map<string, BatchResult>();
  const email = new Map<string, string>();
  const leave = (list: readonly string[], why: HeldWhy) => list.forEach((id) => outcome.set(id, why));
  const finish = () => {
    const done: RateBefore[] = [];
    const held: HeldOne[] = [];
    for (const { id } of asks) {
      const result = outcome.get(id);
      if (result === undefined || result === null) continue;
      if (typeof result === "string") held.push({ id, email: email.get(id) ?? "", why: result });
      else done.push({ id, rate: result.before.rate });
    }
    return { done, held };
  };
  leave(asks.filter((ask) => !AFFILIATE_ID_PATTERN.test(ask.id)).map((ask) => ask.id), "gone");
  const valid = asks.filter((ask) => AFFILIATE_ID_PATTERN.test(ask.id));
  const ids = valid.map((ask) => ask.id);
  if (!valid.length) return finish();
  if (!store.statsId || !isRedisConfigured()) return (leave(ids, "unavailable"), finish());
  const records = await batchRecords(store, ids, charge);
  if (typeof records === "string") return (leave(ids, records), finish());

  const plain: BatchWrite[] = [];
  const judged: RateAsk[] = [];
  for (const ask of valid) {
    const read = records.get(ask.id);
    if (!read) {
      outcome.set(ask.id, "gone");
      continue;
    }
    email.set(ask.id, read.affiliate.email);
    const was = read.affiliate.rate;
    if (!ask.when(read.affiliate) || was === ask.rate) continue;
    // Down from a share of their own to a lower one: lower on every product whatever the terms (commissionRate).
    if (was !== null && ask.rate !== null && ask.rate <= was) plain.push({ id: ask.id, raw: read.raw, change: (now) => (ask.when(now) ? withRate(now, ask.rate) : null) });
    else judged.push(ask);
  }
  const writing = plain.reduce((sum, one) => sum + writeBytes(utf8(one.raw), utf8(one.raw) + 8), 0) + judged.length * writeBytes(AFFILIATE_RECORD_MAX_BYTES, AFFILIATE_RECORD_MAX_BYTES);
  const writes = await takeOrWhy(charge, WRITE_COMMANDS * (plain.length + judged.length), writing);
  if (typeof writes === "string") return (leave([...plain.map((one) => one.id), ...judged.map((ask) => ask.id)], writes), finish());
  const wrote = meterOf();
  for (const [id, result] of await writeBatch(store, plain, wrote)) outcome.set(id, result);

  if (judged.length) {
    try {
      const ran = await withPaidStore(store, charge, async (now, lock) => {
        const terms = now.affiliates;
        const changes: BatchWrite[] = [];
        const write = (ask: RateAsk, raw: string) => changes.push({ id: ask.id, raw, change: (x) => (ask.when(x) ? withRate(x, ask.rate) : null) });
        // Paying no more anywhere, under the terms as they are now (they cannot change while the lock is held).
        const lower = judged.filter((ask) => paysNoMore(terms, records.get(ask.id)?.affiliate.rate ?? null, ask.rate));
        const raise = judged.filter((ask) => !lower.includes(ask));
        for (const ask of lower) write(ask, records.get(ask.id)?.raw as string);
        if (raise.length) {
          const everyone = await batchPeople(now, charge);
          if (everyone === "used") leave(raise.map((ask) => ask.id), "used");
          else {
            const people = [...everyone.values()].map((one) => one.affiliate);
            const at = new Map(people.map((one, i) => [one.id, i]));
            for (const ask of lower) {
              const i = at.get(ask.id);
              if (i !== undefined) people[i] = withRate(people[i], ask.rate);
            }
            for (const ask of raise) {
              const read = everyone.get(ask.id);
              const i = at.get(ask.id);
              if (!read || i === undefined) {
                outcome.set(ask.id, "gone");
                continue;
              }
              if (!ask.when(read.affiliate) || read.affiliate.rate === ask.rate) continue;
              // Against the program as it stands with those changed before it in this batch.
              const next = people.slice();
              next[i] = withRate(people[i], ask.rate);
              if (commissionCapProblem({ terms, people, nextTerms: terms, nextPeople: next })) {
                outcome.set(ask.id, "cap");
                continue;
              }
              people[i] = next[i];
              write(ask, read.raw);
            }
          }
        }
        for (const [id, result] of await writeBatch(store, changes, wrote, lock)) outcome.set(id, result);
      });
      if (!ran) leave(judged.map((ask) => ask.id), "used");
    } catch (error) {
      if (!(error instanceof UnknownReplyError || error instanceof LockBusyError)) throw error;
    }
    // Not reached for an unknown reply, or the lock held elsewhere: nothing was written for them.
    leave(judged.map((ask) => ask.id).filter((id) => !outcome.has(id)), "unavailable");
  }
  await settle(writes, wrote);
  return finish();
}

/**
 * Sets, or clears with null, the share of several approved affiliates at once (630 [HN6](4), unit 2): it applies to
 * sales from now on, and a sale keeps the share it was made at. Checked against the cap like one at a time
 * (setAffiliateRate), all together (changeRates). Returns how each stood before, leaving out those already at it, and
 * who was left out and why.
 */
export async function setRatesMany(store: Store, ids: string[], rate: number | null, charge: Charge = PAID): Promise<{ before: RateBefore[]; refused: HeldOne[] } | null> {
  if (rate !== null && (!Number.isInteger(rate) || rate < MIN_COMMISSION || rate > MAX_COMMISSION)) return null;
  const asks = batchIds(ids).map((id) => ({ id, rate, when: (a: Affiliate) => a.status === "approved" && a.rate !== rate }));
  const { done, held } = await changeRates(store, asks, charge);
  return { before: done, refused: held };
}

/**
 * Puts back each share still exactly as the change left it; one changed by hand since is never overwritten. Putting
 * back a higher share is checked against the cap like any raise; over it, or unchecked, it stays. Returns as undoMany:
 * `left` counts each one not put back for the cap or a reply not understood, `used` that the studio requests were
 * not taken for any of them.
 */
export async function undoRates(store: Store, before: RateBefore[], rate: number | null, charge: Charge = PAID): Promise<UndoResult> {
  const asks: RateAsk[] = [];
  const seen = new Set<string>();
  for (const entry of before.slice(0, MAX_BULK_DECISIONS)) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    asks.push({ id: entry.id, rate: entry.rate, when: (a) => a.rate === rate });
  }
  const { done, held } = await changeRates(store, asks, charge);
  const left = held.filter((one) => one.why !== "gone").length;
  return { undone: done.length, left, used: done.length === 0 && held.some((one) => one.why === "used") };
}

type PayoutInput = { aff: string; cents: number; currency: string; date: string; reference: string };

/** A payout's reference as it is written down: spaces folded, at most MAX_REFERENCE_LENGTH characters. */
export function payoutReference(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_REFERENCE_LENGTH);
}

function payoutOf(input: PayoutInput, id: string): Payout {
  return { id, aff: input.aff, cents: input.cents, currency: input.currency, date: input.date, reference: payoutReference(input.reference), at: Date.now() };
}

export async function addPayout(store: Store, input: PayoutInput): Promise<Payout | null> {
  if (!(await readAffiliate(store, input.aff))) return null;
  const payout = payoutOf(input, randomBytes(6).toString("hex"));
  // What the creator writes down takes room in the store's data room first (DataRoomError when it does not fit).
  const json = JSON.stringify(payout);
  await needData(store, [{ slot: PAYOUTS_SLOT, bytes: dataBytes([payout.id, json], 1) }]);
  // Written only on HSET's exact 1, a new field (rule 24): a reply missing or of another shape may have written
  // nothing, and a book still owing what was paid pays it again (the next payout file, PayPal on payday); 0 means
  // another payout under the same id was overwritten. Thrown either way; the room stays counted (more, never less).
  const reply = repliesFor(await redisPipeline([["HSET", payoutsKey(store.statsId as string), payout.id, json]]), 1);
  if (!reply || reply[0] !== 1) throw new UnknownReplyError("a payout written down");
  return payout;
}

/**
 * The id of the payout that writes down one PayPal payout item (lib/paypal-payouts.ts, settlePayPal): the same item
 * gives the same id, 12 hex characters like any payout's. It is never removed (removePayout, #4606).
 */
export function payoutIdForItem(item: string): string {
  return createHash("sha256").update(`paypal-payout-item|${item}`).digest("hex").slice(0, 12);
}

/**
 * Writes down a payout under an id that names what it pays (payoutIdForItem), once (Claude 2 on #3272, finding 1):
 * HSETNX, read exactly. 1 is "written"; 0 is "held", that payout in the book already, and the room taken for this
 * copy is given back; "gone" only when Redis confirms the affiliate has no record (Claude 5 on #3272, finding 1: a
 * record read in another shape throws, it is never "gone"). A payout already in the book (HEXISTS, read exactly) is
 * "held" before any room is taken, so a full data room never keeps it waiting (finding 2). Any other answer may have
 * written it or not, so UnknownReplyError is thrown, as DataRoomError is when the store's data room is full: the
 * caller keeps what it pays waiting and asks again, and an answer of 0 then says it was written.
 */
export async function addPayoutOnce(store: Store, input: PayoutInput & { id: string }): Promise<"written" | "held" | "gone"> {
  if (!store.statsId || !/^[0-9a-f]{12}$/.test(input.id)) throw new Error("a payout written once needs a store and a 12-hex id");
  if (!(await readAffiliateExact(store, input.aff))) return "gone";
  const there = repliesFor(await redisPipeline([["HEXISTS", payoutsKey(store.statsId), input.id]]), 1);
  if (there && there[0] === 1) return "held";
  if (!there || there[0] !== 0) throw new UnknownReplyError("whether a payout is written down");
  const payout = payoutOf(input, input.id);
  const json = JSON.stringify(payout);
  const room = [{ slot: PAYOUTS_SLOT, bytes: dataBytes([payout.id, json], 1) }];
  await needData(store, room);
  const reply = repliesFor(await redisPipeline([["HSETNX", payoutsKey(store.statsId), payout.id, json]]), 1);
  if (reply && reply[0] === 1) return "written";
  if (reply && reply[0] === 0) {
    await giveData(store, room);
    return "held";
  }
  throw new UnknownReplyError("a payout written down once");
}

/**
 * The references of every payout written in the store's book, read exactly; UnknownReplyError when the reply is not
 * a list of field and value pairs. A value that does not read as a payout is not counted in the book (readBook), so
 * it is left out here too.
 */
export async function payoutReferences(store: Store): Promise<Set<string>> {
  if (!store.statsId) throw new Error("a store's payouts need its statsId");
  const reply = repliesFor(await redisPipeline([["HGETALL", payoutsKey(store.statsId)]]), 1);
  const flat = reply ? stringList(reply[0]) : null;
  if (!flat || flat.length % 2 !== 0) throw new UnknownReplyError("the payouts written down");
  const references = new Set<string>();
  for (let i = 1; i < flat.length; i += 2) {
    const payout = parsePayout(flat[i]);
    if (payout) references.add(payout.reference);
  }
  return references;
}

export async function removePayout(store: Store, id: string): Promise<boolean | "sent"> {
  if (!store.statsId || !/^[0-9a-f]{12}$/.test(id)) return false;
  // A payout PayPal sent is never taken off the book (#4606): the book would owe it again, and the next payday (or
  // "Pay now") would send the same money a second time from the creator's PayPal. Only a payout the creator wrote
  // down by hand is undone. Read first; a value of any other shape is not removed either.
  const [held] = await redisPipeline([["HGET", payoutsKey(store.statsId), id]]);
  if (held === null || held === undefined) return false;
  if (typeof held !== "string") throw new UnknownReplyError("a payout before it is taken off");
  const payout = parsePayout(held);
  // Text that does not read as a payout may be one PayPal sent: never taken off on a guess (Claude 4 cloud Z on #4614).
  if (!payout) throw new UnknownReplyError("a payout before it is taken off");
  if ((await sentThroughPayPal([payout]))[0]) return "sent";
  const [removed] = await redisPipeline([["HDEL", payoutsKey(store.statsId), id]]);
  if (Number(removed) === 1) await giveData(store, [{ slot: PAYOUTS_SLOT, bytes: dataBytes([id, held], 1) }]);
  return Number(removed) === 1;
}

/**
 * Whether a payout in the book is one PayPal sent (lib/paypal-payouts.ts, settlePayPal): written under the id of its
 * PayPal item (payoutIdForItem) with the reference "PayPal <item>". A payout the creator wrote down by hand has a
 * random id, so a reference they typed as "PayPal ..." is still theirs to undo.
 */
export function paidThroughPayPal(payout: Payout): boolean {
  const item = paypalItemOf(payout);
  return item !== null && payoutIdForItem(item) === payout.id;
}

/** The PayPal item a payout's reference names ("PayPal <item>"), or null. */
const paypalItemOf = (payout: Payout): string | null => /^PayPal (\S+)$/.exec(payout.reference)?.[1] ?? null;

/**
 * Whether each payout is one PayPal sent, also for those written before 08/11/2026 (Claude 2 cloud H on #4614): a run
 * then wrote a PayPal payout under a random id with the reference "PayPal <item>", and marked the item
 * nl:pp:item:<item> (lib/paypal-payouts.ts, earlierItemMark: the same key). Such a payout is sent when its item's
 * mark is there. The marks are read exactly, in one round trip, and only for payouts with a PayPal reference whose id
 * is not their item's: nil is not sent; any text is sent; any other answer throws UnknownReplyError, so nothing is
 * taken off the book on a guess.
 */
export async function sentThroughPayPal(payouts: Payout[]): Promise<boolean[]> {
  const answers = payouts.map((payout) => paidThroughPayPal(payout));
  const asked = payouts.map((payout, i) => ({ i, item: answers[i] ? null : paypalItemOf(payout) })).filter((a): a is { i: number; item: string } => a.item !== null);
  if (!asked.length) return answers;
  const replies = repliesFor(await redisPipeline(asked.map(({ item }) => ["GET", `nl:pp:item:${item}`])), asked.length);
  if (!replies) throw new UnknownReplyError("a PayPal payout item's mark");
  asked.forEach(({ i }, k) => {
    const mark = replies[k];
    if (mark === null) return;
    if (typeof mark === "string" && mark !== "") answers[i] = true;
    else throw new UnknownReplyError("a PayPal payout item's mark");
  });
  return answers;
}

/** Where what the creator says they paid their affiliates is counted in the store's data room (lib/store-data.ts). */
const PAYOUTS_SLOT = "aff:payouts";

// ---- Clicks and the checkout ---------------------------------------------

/** The approved affiliate behind a code, or null. */
async function approvedByCode(store: Store, code: string): Promise<Affiliate | null> {
  if (!affiliatesOn(store) || !AFFILIATE_CODE_PATTERN.test(code)) return null;
  const [id] = await redisPipeline([["HGET", codesKey(store.statsId as string), code]]);
  if (typeof id !== "string") return null;
  const affiliate = await readAffiliate(store, id);
  return affiliate?.status === "approved" ? affiliate : null;
}

/**
 * Counts a click on an affiliate's link: once per visitor per day, a limited
 * number per connection per hour, and not from the affiliate's own browser.
 * The caller has already left out the creator and known robots.
 */
export async function recordClick(
  store: Store,
  code: string,
  visitor: { ip: string; userAgent: string; session: string | undefined; paid?: boolean },
): Promise<boolean> {
  const affiliate = await approvedByCode(store, code);
  if (!affiliate) return false;
  const own = await affiliateForSession(store, visitor.session);
  if (own?.id === affiliate.id) return false;
  const statsId = store.statsId as string;
  // A count that could not be read counts no click; thrown so the visit's log says why (lib/visit.ts).
  const allowed = await within(clickIpKey(visitor.ip, statsId), CLICK_IP_LIMIT);
  if (allowed === null) throw new UnknownReplyError("an affiliate click count");
  if (!allowed) return false;
  const day = Math.floor(Date.now() / 86_400_000);
  const [fresh] = await redisPipeline([
    ["SET", seenKey(`${statsId}|${affiliate.id}|${visitor.ip}|${visitor.userAgent}|${day}`), "1", "NX", "EX", 2 * 86_400],
  ]);
  if (fresh === null) return false;
  await redisPipeline([
    ["HINCRBY", clicksKey(statsId), affiliate.id, 1],
    // Reached from a paid search ad (lib/affiliate-setting.ts paidSearch): counted apart, so it can be held.
    ...(visitor.paid ? [["HINCRBY", paidClicksKey(statsId), affiliate.id, 1]] : []),
  ]);
  return true;
}

/**
 * Who a checkout is credited to, read from the click cookie: an approved
 * affiliate, within the store's window — and never the browser of that
 * affiliate themselves.
 *
 * Which click is read is the store's own rule (lib/affiliate-setting.ts):
 * the latest link followed, or the first one the visitor ever followed. The
 * window is counted from whichever click that is, so a store on first click
 * gives its affiliates a window that starts when the buyer was found, not one
 * that restarts every time they come back.
 *
 * `rate` is this product's own share, and it may be 0. That is deliberate.
 * An order can hold more than this product: a bump rides in the same charge
 * and earns its own product's share. So whether the order earns anything at
 * all is not knowable here, only where the order is finally assembled, and
 * the guard belongs there — in lib/store-checkout.ts for a checkout, in
 * lib/calls.ts for a booking. Deciding it here voided the bump's commission
 * whenever the main product happened to be set to 0%, which is exactly the
 * case a creator uses to pay on the add-on and not on the front offer.
 */
export async function attributionFor(
  store: Store,
  productId: string,
  cookies: { via: string | undefined; session: string | undefined },
): Promise<{ aff: string; rate: number; own: number | null } | null> {
  const affiliate = await attributedAffiliate(store, cookies);
  return affiliate ? { aff: affiliate.id, rate: commissionRate(store.affiliates, productId, affiliate.rate), own: affiliate.rate } : null;
}

/**
 * The approved affiliate a visit is credited to by its click cookie, under
 * the store's rule and window, never the affiliate's own browser: what a
 * checkout is credited by (attributionFor), and a lead (lib/affiliate-leads.ts).
 */
export async function attributedAffiliate(
  store: Store,
  cookies: { via: string | undefined; session: string | undefined },
): Promise<Affiliate | null> {
  if (!affiliatesOn(store)) return null;
  const via = readViaCookie(cookies.via);
  if (!via) return null;
  const now = Math.floor(Date.now() / 1000);
  const inWindow = (c: { at: number }) => c.at <= now + 60 && now - c.at <= store.affiliates.days * 86_400;
  const first = store.affiliates.rule === "first";
  const click = first ? via.first : via.last;
  // A click past its window credits nobody, on either rule. On first click the sale is not moved to a later affiliate:
  // that changes who is paid a commission and needs the owner's decision (Codex X3 7004858529 and Codex L 7029564415
  // on #4413), so the rule before stays until then.
  if (!inWindow(click)) return null;
  let affiliate = await approvedByCode(store, click.code);
  // On first click, somebody the creator has since declined or removed leaves
  // the sale to the affiliate who actually brought the buyer back, rather than
  // taking it away from everyone.
  if (!affiliate && first && (via.last.code !== click.code || via.last.at !== click.at)) {
    const back = via.last;
    if (inWindow(back)) {
      affiliate = await approvedByCode(store, back.code);
    }
  }
  if (!affiliate) return null;
  const own = await affiliateForSession(store, cookies.session);
  if (own?.id === affiliate.id) return null;
  return affiliate;
}

// ---- A link the checkout could not read: charged now, credited later -----

/**
 * The metadata key an order carries when the affiliate behind its click could not be read at checkout (owner's
 * decision 6, 9 November 2026: the sale is charged and the affiliate is linked afterwards). Its value is
 * "<last>~<first>~<own>~<shares>": the two clicks as the visit's cookie held them, the affiliate this browser was
 * signed in as ("-" for nobody, "?" when that did not read either), and the shares the program held at the sale
 * (shareSnapshot), so a sale confirmed later keeps the share it was made at. It credits nothing by itself: nothing is
 * credited on it until a later read answers (notePendingLinks; creditPayPalSale for a PayPal order).
 */
export const VIA_PENDING_META = "via_pending";

/**
 * How long a pending link is read again before the creator is told, from when the order is first seen paid (a
 * checkout stays open a day, and a buyer may pay late in it). The five-minute sweep (lib/checkout-sweep.ts) reads it
 * at each pass: two hours is 24 passes, enough to outlast a passing fault of the database. It never runs past the
 * day for which the sweep reads a checkout at all (CONFIRM_WITHIN_SECONDS, lib/purchase-email.ts) less the notice's
 * tries (PENDING_TELL_MARGIN), and the link is always read once before anyone is told. Once told, nothing is credited
 * automatically any more: a creator who pays the affiliate by hand is never paid over by a late read.
 */
export const PENDING_LINK_SECONDS = 2 * 60 * 60;

/** The most commands one pending order's read takes in a sweep's run: a code and a record, twice on first click. */
export const PENDING_LINK_COMMANDS = 4;

/** How long the mark of a decided link stays: past the sweep's day of reading, so an order is never decided twice. */
const PENDING_MARK_SECONDS = 2 * 86_400;
/** What the deadline leaves before the sweep stops reading a checkout: the notice's tries, one a pass, and one pass more. */
export const PENDING_TELL_MARGIN = (REFUSED_TRIES + 1) * 300;
/** The day the sweep reads a checkout for (CONFIRM_WITHIN_SECONDS, lib/purchase-email.ts; held equal by the test). */
export const PENDING_SWEEP_SECONDS = 24 * 60 * 60;
const pendingKey = (statsId: string, ref: string) => `nl:aff:pend:${statsId}:${ref}`;

/** What the checkout's read of the visit's affiliate came to: known (somebody or nobody), or not known and kept. */
export type Attribution =
  | { known: true; via: { aff: string; rate: number; own: number | null } | null }
  | { known: false; pending: string };

/** The approved affiliate behind a code, read exactly (rule 24): null for nobody approved, UnknownReplyError otherwise. */
async function approvedByCodeExact(store: Store, code: string): Promise<Affiliate | null> {
  if (!AFFILIATE_CODE_PATTERN.test(code)) return null;
  const statsId = store.statsId as string;
  const id = repliesFor(await redisPipeline([["HGET", codesKey(statsId), code]]), 1)?.[0];
  if (id === null) return null;
  if (typeof id !== "string" || !AFFILIATE_ID_PATTERN.test(id)) throw new UnknownReplyError("which affiliate a code belongs to");
  const raw = repliesFor(await redisPipeline([["HGET", peopleKey(statsId), id]]), 1)?.[0];
  if (raw === null) return null;
  const affiliate = typeof raw === "string" ? parseAffiliate(raw) : null;
  // A record that does not read is not "nobody": the sale may well be theirs.
  if (!affiliate || affiliate.id !== id) throw new UnknownReplyError("an affiliate's record");
  return affiliate.status === "approved" ? affiliate : null;
}

/** The affiliate a browser is signed in as on this store, read exactly: "-" for nobody, their id, UnknownReplyError otherwise. */
async function ownIdExact(store: Store, session: string | undefined): Promise<string> {
  if (!session || !AFFILIATE_TOKEN_PATTERN.test(session)) return "-";
  const raw = repliesFor(await redisPipeline([["GET", sessionKey(session)]]), 1)?.[0];
  if (raw === null) return "-";
  if (typeof raw !== "string") throw new UnknownReplyError("an affiliate's session");
  let value: { s?: unknown; a?: unknown };
  try {
    value = JSON.parse(raw) as { s?: unknown; a?: unknown };
  } catch {
    throw new UnknownReplyError("an affiliate's session");
  }
  if (value.s !== store.statsId) return "-";
  if (typeof value.a !== "string" || !AFFILIATE_ID_PATTERN.test(value.a)) throw new UnknownReplyError("an affiliate's session");
  return value.a;
}

/** Who the clicks credit at `atSeconds`, under the store's rule and window, as attributedAffiliate decides; read exactly. */
async function creditedByClicks(store: Store, via: Via, atSeconds: number): Promise<Affiliate | null> {
  const inWindow = (click: Via["last"]) => click.at <= atSeconds + 60 && atSeconds - click.at <= store.affiliates.days * 86_400;
  const click = store.affiliates.rule === "first" ? via.first : via.last;
  if (!inWindow(click)) return null;
  const affiliate = await approvedByCodeExact(store, click.code);
  if (affiliate || store.affiliates.rule !== "first" || via.last.code === click.code || !inWindow(via.last)) return affiliate;
  return approvedByCodeExact(store, via.last.code);
}

/** A product id as a checkout writes it (lib/catalog.ts). */
const SNAPSHOT_ID = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * The shares the program holds now for the products an order may hold, and its months on renewals, as the pending
 * mark keeps them: "<months>;<id>=<percent>;<id>=x", "x" for a product the creator took out (0% for everyone, an
 * affiliate's own share included). An affiliate's own share is not known yet: it is read at the confirmation.
 * Kept short (Stripe takes 500 characters a value, a PayPal order 200, and holds one product): products past the
 * room are left out, and a sale holding one left out is not credited automatically: its share at the sale is not
 * known (rule 24), so the creator is told as for a link that never read.
 */
function shareSnapshot(store: Store, products: readonly string[]): string {
  const parts = [String(store.affiliates.recurring)];
  let room = 300;
  for (const id of new Set(products)) {
    if (!SNAPSHOT_ID.test(id)) continue;
    const entry = `${id}=${store.affiliates.rates[id] === 0 ? "x" : commissionRate(store.affiliates, id, null)}`;
    if (entry.length + 1 > room) break;
    parts.push(entry);
    room -= entry.length + 1;
  }
  return parts.join(";");
}

/**
 * Who a checkout is credited to, as attributionFor, except that a read that does not answer is never "nobody" (owner's
 * decision 6): it answers { known: false } with the visit's clicks and the program's shares now for `products` (the
 * order's products; productId alone when not given), which the checkout carries on the order (pendingChannel) so the
 * sale is charged as usual and credited once a later read answers. Never throws: a checkout route opens the payment
 * page whatever it answers.
 */
export async function attributionOrPending(
  store: Store,
  productId: string,
  cookies: { via: string | undefined; session: string | undefined },
  products: readonly string[] = [productId],
): Promise<Attribution> {
  const via = affiliatesOn(store) ? readViaCookie(cookies.via) : null;
  if (!via) return { known: true, via: null };
  try {
    const affiliate = await creditedByClicks(store, via, Math.floor(Date.now() / 1000));
    if (!affiliate) return { known: true, via: null };
    if ((await ownIdExact(store, cookies.session)) === affiliate.id) return { known: true, via: null };
    return { known: true, via: { aff: affiliate.id, rate: commissionRate(store.affiliates, productId, affiliate.rate), own: affiliate.rate } };
  } catch (error) {
    console.error("an affiliate's link could not be read at checkout; the sale goes on with it pending", store.handle, error instanceof Error ? error.message : "");
    const own = await ownIdExact(store, cookies.session).catch(() => "?");
    const shares = shareSnapshot(store, [productId, ...products]);
    return { known: false, pending: `${via.last.code}.${via.last.at}~${via.first.code}.${via.first.at}~${own}~${shares}` };
  }
}

/** The metadata a checkout adds for a link it could not read: the pending clicks, and nothing when it knows. */
export function pendingChannel(attribution: Attribution): Record<string, string> {
  return attribution.known ? {} : { [VIA_PENDING_META]: attribution.pending };
}

type Pending = { via: Via; own: string; months: number | null; shares: Map<string, number | "x"> };

/** A pending mark as the checkout wrote it, or null for one that does not read. */
function readPending(raw: unknown): Pending | null {
  if (typeof raw !== "string") return null;
  const parts = raw.split("~");
  if (parts.length !== 3 && parts.length !== 4) return null;
  const via = readViaCookie(`${parts[0]}~${parts[1]}`);
  const own = parts[2];
  if (!via || !(own === "-" || own === "?" || AFFILIATE_ID_PATTERN.test(own))) return null;
  const shares = new Map<string, number | "x">();
  let months: number | null = null;
  if (parts.length === 4) {
    const [first, ...entries] = parts[3].split(";");
    if (!/^\d{1,4}$/.test(first)) return null;
    months = Number(first);
    for (const entry of entries) {
      const [id, share] = entry.split("=");
      if (!id || !SNAPSHOT_ID.test(id) || !(share === "x" || /^\d{1,3}(\.\d+)?$/.test(share ?? ""))) return null;
      shares.set(id, share === "x" ? "x" : Number(share));
    }
  }
  return { via, own, months, shares };
}

/**
 * The share a product of a pending sale earns: the program's at the sale, the affiliate's own share read now in its
 * place, 0 for a product taken out; null when the sale's share for it was not kept (never the share of today, which a
 * change since could have raised or cut).
 */
function saleShare(pending: Pending, productId: string, own: number | null): number | null {
  const kept = pending.shares.get(productId);
  if (kept === undefined) return null;
  return kept === "x" ? 0 : own ?? kept;
}

type PendingOutcome =
  | { kind: "credit"; affiliate: Affiliate; pending: Pending }
  | { kind: "share"; affiliate: Affiliate }
  | { kind: "own"; affiliate: Affiliate }
  | { kind: "none" }
  | { kind: "unknown" };

/**
 * Whether the affiliate's own share may have changed since the sale at `atSeconds` (withRate): changed after it, or
 * set at a date not kept. The share the sale was made at is then not known, and nothing is credited on its own.
 */
function ownShareChangedSince(affiliate: Affiliate, atSeconds: number): boolean {
  return affiliate.rateAt !== undefined ? affiliate.rateAt > atSeconds * 1000 : affiliate.rate !== null;
}

/**
 * A pending link read again, against the sale's own time: credited, nobody, still not known, or ("share") read but
 * sold at an own share of the affiliate's that has changed since. Never throws.
 */
async function decidePending(store: Store, raw: unknown, atSeconds: number): Promise<PendingOutcome> {
  const pending = readPending(raw);
  if (!pending) return { kind: "unknown" };
  try {
    const affiliate = await creditedByClicks(store, pending.via, atSeconds);
    // Who is approved is read now, at the confirmation, not at the sale: an affiliate approved in between is
    // credited, one declined or removed in between is not (at most PENDING_SWEEP_SECONDS after the checkout opened).
    if (!affiliate || pending.own === affiliate.id) return { kind: "none" };
    // Every product of the order taken out of the program earns nothing, whatever the affiliate's own share.
    if (pending.shares.size && [...pending.shares.values()].every((kept) => kept === "x")) return { kind: "none" };
    // Their own browser could not be told apart at checkout, and never will be: not credited automatically, and the
    // creator is told at once (never read again for nothing).
    if (pending.own === "?") return { kind: "own", affiliate };
    if (ownShareChangedSince(affiliate, atSeconds)) return { kind: "share", affiliate };
    return { kind: "credit", affiliate, pending };
  } catch (error) {
    console.error("a pending affiliate link still does not read", store.handle, error instanceof Error ? error.message : "");
    return { kind: "unknown" };
  }
}

/**
 * A pending link's mark (PENDING_MARK_SECONDS), one an order:
 *   seen:<t>          first seen paid at t, read at least once, not decided yet;
 *   offers:<aff>:<t>  credited to <aff>, its offers after paying not all read yet (they follow it meanwhile);
 *   lead:<aff>:<t>    credited to <aff>, its booking's lead not written yet (tried again, then told);
 *   credited:<aff>    credited to <aff>: its offers after paying follow it (notePendingOffer);
 *   none              nobody's;
 *   tell:<why>        a notice due, refused fewer than REFUSED_TRIES times, tried again at the next pass;
 *   told              the notice was sent;
 *   uncertain         its send is not known: never sent again blindly (rule 24);
 *   untold            refused REFUSED_TRIES times, said in the sweep's log.
 * From the moment a notice is due, nothing about the sale is credited automatically, whatever a later read says.
 */
type TellWhy = "unread" | "membership" | "unsure" | "lead" | "share" | "first" | "own" | "offers";
type PendingMark =
  | `seen:${number}`
  | `offers:${string}:${number}`
  | `lead:${string}:${number}`
  | `credited:${string}`
  | "none"
  | `tell:${TellWhy}`
  | "told"
  | "uncertain"
  | "untold";
const TELL_WHYS: readonly TellWhy[] = ["unread", "membership", "unsure", "lead", "share", "first", "own", "offers"];

/** A pending link's mark, read exactly: null when nothing was decided, UnknownReplyError for an answer of another shape. */
async function readPendingMark(statsId: string, ref: string): Promise<string | null> {
  const mark = repliesFor(await redisPipeline([["GET", pendingKey(statsId, ref)]]), 1)?.[0];
  if (mark === null || typeof mark === "string") return mark;
  throw new UnknownReplyError("a pending affiliate link's mark");
}

/** Writes a pending link's mark, kept PENDING_MARK_SECONDS. */
async function writePendingMark(statsId: string, ref: string, mark: PendingMark): Promise<void> {
  const reply = repliesFor(await redisPipeline([["SET", pendingKey(statsId, ref), mark, "EX", PENDING_MARK_SECONDS]]), 1)?.[0];
  if (reply !== "OK") throw new UnknownReplyError("a pending affiliate link's mark");
}

/** The affiliate a mark says the order was credited to, its offers following it: "" for none. */
function creditedTo(mark: string | null): string {
  const found = mark?.match(/^(?:credited:([0-9a-f]{12})|(?:offers|lead):([0-9a-f]{12}):\d+)$/);
  return found ? found[1] ?? found[2] ?? "" : "";
}

/** Sends one email and says how it went, as lib/email.ts sendEmailOutcome does: handed in by the tests. */
export type PendingSend = (message: Parameters<typeof sendEmailOutcome>[0]) => Promise<SendOutcome>;

type Told = "told" | "uncertain" | "refused" | "untold" | "credited";

/** What the creator is told about a sale whose affiliate link was never confirmed (tellPending): by email and on the phone. Pure. */
export function pendingNotice(
  store: Pick<Store, "name" | "email" | "sid" | "affiliates">,
  ref: string,
  raw: unknown,
  why: TellWhy,
): { to: string; subject: string; text: string; title: string; body: string } {
  const pending = readPending(raw);
  const code = pending ? (store.affiliates.rule === "first" ? pending.via.first.code : pending.via.last.code) : "unknown";
  const studio = `${SITE_URL}/studio/affiliates${store.sid ? `?store=${store.sid}` : ""}`;
  const first = {
    unread: `An order on ${store.name} came through an affiliate's link that could not be read when the buyer paid, and it still could not be read when it was checked again later. The code on the link was ${code}.`,
    share: `An order on ${store.name} came through the link of the affiliate with the code ${code}. The link was read later, but the share it was sold at is not known now: the program's share for it was not kept, or the affiliate has a share of their own that is not known to date from before the sale (it may have been set or moved after it, or its date was not kept). So it was not credited automatically.`,
    first: `A membership or payment plan on ${store.name} came through the link of the affiliate with the code ${code}. The affiliate is on its subscription, so its renewals are credited to them, but the payment its first invoice was paid by could not be read, so that first payment is not counted.`,
    own: `An order on ${store.name} came through the link of the affiliate with the code ${code}. The link was read later, but we could not tell whether the buyer was the affiliate themselves, whose own purchases never earn, so it was not credited automatically.`,
    offers: `An order on ${store.name} came through the link of the affiliate with the code ${code} and was credited to them, but the offers the buyer took after paying could not all be read, so those offers are not counted.`,
    membership: `A membership or payment plan on ${store.name} came through the link of the affiliate with the code ${code}. The link could not be read when the buyer paid, or could not be put on the subscription later, so its payments are not credited to them.`,
    unsure: `A membership or payment plan on ${store.name} came through the link of the affiliate with the code ${code}. We could not confirm whether the affiliate was put on its subscription: Stripe did not answer.`,
    lead: `A call booked on ${store.name} came through the link of the affiliate with the code ${code}. The sale was credited to them, but its lead could not be written down, so the lead is not counted.`,
  }[why];
  const what = {
    unread: "It was not credited to any affiliate, so no commission is counted for it, nor for an offer the buyer took after paying. The buyer was charged as usual and has their purchase.",
    share: "No commission is counted for it, nor for an offer the buyer took after paying. The buyer was charged as usual and has their purchase.",
    membership: "No commission is counted for its payments. The buyer was charged as usual and has their membership.",
    unsure: "Before paying anything for it, look in your affiliates' book: if its payments appear there under the affiliate, they are counted already.",
    lead: "No lead payment is counted for it.",
    first: "No commission is counted for the first payment; the ones after it are counted as usual.",
    own: "No commission is counted for it, nor for an offer the buyer took after paying. The buyer was charged as usual and has their purchase.",
    offers: "The order itself is counted as usual; no commission is counted for its offers.",
  }[why];
  return {
    to: store.email,
    subject: why === "unsure" ? `An affiliate link on a membership on ${store.name} could not be confirmed` : `An affiliate link on an order on ${store.name} was not credited`,
    text: [
      first,
      `The order: ${ref}`,
      "",
      what,
      why === "unsure"
        ? "If it is not there and you decide it is theirs, pay them outside Marktmorgen: a payout written down in your studio is taken off what they earn next."
        : "If you decide it is theirs, pay them outside Marktmorgen: a payout written down in your studio is taken off what they earn next, so it would not settle this sale.",
      `Your affiliates: ${studio}`,
    ].join("\n"),
    title: why === "unsure" ? "An affiliate link could not be confirmed" : "An affiliate link was not credited",
    body: why === "unsure" ? `A membership came through the code ${code}; check your affiliates' book before paying anything for it.` : `An order came through the code ${code}, which could not be credited. Pay the affiliate outside Marktmorgen if it is theirs.`,
  };
}

/**
 * Tells the creator about a sale whose affiliate link was never confirmed: by email from the store's own figure (line
 * store-email), and on the phone where they asked for affiliate notices (alertCreator, once a sale by its own seed).
 * Never about a sale already credited. The notice is final only when the email was sent ("told"); a send that is not
 * known is marked "uncertain" and never sent again blindly; one refused for certain leaves the notice due
 * ("tell:<why>") for the next pass, and at REFUSED_TRIES refusals (lib/refused-tries.ts) it is "untold" and said in
 * the log. Its mark is set before the email goes, so no later read credits the sale on its own.
 */
async function tellPending(store: Store, ref: string, raw: unknown, why: TellWhy, send: PendingSend): Promise<Told> {
  const statsId = store.statsId as string;
  if (why === "unread" || why === "share" || why === "own") {
    // Credited already (a pass whose mark did not write): marked credited to its affiliate, so its offers follow it.
    const written = repliesFor(await redisPipeline([["HGET", salesKey(statsId), ref]]), 1)?.[0];
    if (typeof written === "string") {
      const aff = parseReferral(written)?.aff ?? "";
      if (!AFFILIATE_ID_PATTERN.test(aff)) throw new UnknownReplyError("a sale already credited");
      await writePendingMark(statsId, ref, `credited:${aff}`);
      return "credited";
    }
    if (written !== null) throw new UnknownReplyError("whether a sale was credited");
  }
  const name = `aff-pending:${statsId}:${ref}`;
  if (await refusedTooOften(name)) {
    await writePendingMark(statsId, ref, "untold");
    console.error("a creator could not be told about an unconfirmed affiliate link: the email was refused too often", store.handle, ref);
    return "untold";
  }
  await writePendingMark(statsId, ref, `tell:${why}`);
  const notice = pendingNotice(store, ref, raw, why);
  const outcome = await send({ meter: { by: "store", store: store, kind: "email" },
    from: `"Marktmorgen" <${senderAddress()}>`,
    to: notice.to,
    subject: notice.subject,
    text: notice.text,
    idempotencyKey: `nimbus-aff-pending:${statsId}:${ref}`,
  }).catch((error: unknown): SendOutcome => {
    console.error("telling a creator about an unconfirmed affiliate link failed", error);
    return "uncertain";
  });
  await alertCreator(
    store,
    "affiliate",
    { title: notice.title, body: notice.body, url: store.sid ? `/studio/affiliates?store=${store.sid}` : "/studio/affiliates" },
    { seed: `pending:${ref}` },
  ).catch((error) => console.error("an unconfirmed-affiliate notification failed", error));
  if (outcome === "sent") {
    await writePendingMark(statsId, ref, "told");
    return "told";
  }
  if (outcome === "uncertain") {
    await writePendingMark(statsId, ref, "uncertain");
    console.error("a creator's notice about an unconfirmed affiliate link may or may not have gone; not sent again", store.handle, ref);
    return "uncertain";
  }
  if (await countRefusal(name)) return "refused";
  await writePendingMark(statsId, ref, "untold");
  console.error(`a creator could not be told about an unconfirmed affiliate link: the email was refused ${REFUSED_TRIES} times`, store.handle, ref);
  return "untold";
}

/** The order's metadata as if its link had read at checkout: the affiliate, and each product's share at the sale; null when one is not known. */
function creditedMeta(meta: Record<string, string>, affiliate: Affiliate, pending: Pending): { meta: Record<string, string>; earns: boolean } | null {
  const front = saleShare(pending, meta.product ?? "", affiliate.rate);
  if (front === null) return null;
  const out: Record<string, string> = { ...meta, via: affiliate.id, via_rate: String(front) };
  let earns = front > 0;
  for (const { key, id } of bumpsFromMeta(meta)) {
    const rate = saleShare(pending, id, affiliate.rate);
    if (rate === null) return null;
    out[`${key}_rate`] = String(rate);
    earns ||= rate > 0;
  }
  return { meta: out, earns };
}

/** The pass's time was spent before Stripe could be asked: nothing is known, nothing is said, the order waits for the next pass. */
export class PassTimeSpent extends Error {
  constructor() {
    super("the pass's time was spent before Stripe could be asked");
    this.name = "PassTimeSpent";
  }
}

/** Stripe answered a pending link's read in a shape not known, or not at all (rule 24): never taken for an answer. */
export class StripeUnknownError extends Error {
  constructor(what: string) {
    super(`Stripe answered ${what} in an unknown shape`);
    this.name = "StripeUnknownError";
  }
}

/** How long a Stripe request may take inside the pass's deadline; PassTimeSpent when none is left (rule 24: the order waits). */
function pendingWait(deadline: number | undefined): number {
  const wait = stripeWait(deadline);
  if (wait === null) throw new PassTimeSpent();
  return wait;
}

/**
 * Credits an offer taken after paying (lib/upsell.ts, which calls noteCharge) on an order whose link was pending, to
 * `aff` or, not given, to whom that order's mark says it was credited (creditedTo): at the share the offer's product
 * earns in the program now, as lib/upsell.ts credits an offer on an order whose link read, whether the program is on
 * now or not (the order was sold while it was). Nothing while the order is still pending, or nobody's, or for an
 * affiliate since declined or removed.
 */
async function notePendingOffer(store: Store, pi: Record<string, unknown>, parent: string, aff?: string): Promise<void> {
  if (!store.statsId || typeof pi.id !== "string" || pi.status !== "succeeded") return;
  const to = aff ?? creditedTo(await readPendingMark(store.statsId, parent));
  if (!AFFILIATE_ID_PATTERN.test(to)) return;
  const affiliate = await readAffiliate(store, to);
  if (affiliate?.status !== "approved") return;
  const meta = (pi.metadata ?? {}) as Record<string, string>;
  const rate = commissionRate(store.affiliates, meta.product ?? "", affiliate.rate);
  if (rate <= 0) return;
  await noteCharge(store, { ...pi, metadata: { ...meta, via: to, via_rate: String(rate) } });
}

/** Pages of a buyer's payments read for an order's offers after paying, at the most (as lib/upsell.ts OFFER_PAGES_IN_JOB). */
export const PENDING_OFFER_PAGES = 5;

/**
 * The offers after paying already paid on an order confirmed now, read from the buyer's payments on the creator's
 * account, page by page up to PENDING_OFFER_PAGES; a page that does not read, or more than that, throws, and the
 * order's offers are read again at the next pass (its mark says offers:<aff>, which offers noted meanwhile follow).
 */
async function creditOffersOf(store: Store, row: SessionLike & { id: string }, aff: string, deadline?: number): Promise<void> {
  if (typeof row.customer !== "string" || !row.customer || !store.stripeAccountId) return;
  let after = "";
  for (let page = 0; page < PENDING_OFFER_PAGES; page += 1) {
    const query = new URLSearchParams({ customer: row.customer, limit: "100" });
    if (after) query.set("starting_after", after);
    const read = readStripePage(await onAccount("GET", store.stripeAccountId, `/payment_intents?${query}`, undefined, STRIPE_LIST_VERSION, undefined, pendingWait(deadline)));
    for (const pi of read.rows) {
      const meta = pi.metadata as Record<string, unknown> | null | undefined;
      if (meta?.kind === "upsell" && meta.parent === row.id) await notePendingOffer(store, pi, row.id, aff);
    }
    if (!read.hasMore) {
      if (read.unreadable) throw new StripeUnknownError("a buyer's payment");
      return;
    }
    if (!read.lastId) throw new StripeUnknownError("a page of a buyer's payments");
    after = read.lastId;
  }
  throw new StripeUnknownError("more of a buyer's payments than are read");
}

/** A Stripe subscription's own affiliate (metadata via), read exactly: "" for none, UnknownReplyError when it does not answer. */
async function subscriptionVia(store: Store, subscription: string, deadline?: number): Promise<{ via: string; rate: string }> {
  const read = await onAccount("GET", store.stripeAccountId as string, `/subscriptions/${subscription}`, undefined, AFF_SUB_STRIPE_VERSION, undefined, pendingWait(deadline));
  const meta = read.metadata as Record<string, unknown> | null | undefined;
  if (read.id !== subscription || !meta || typeof meta !== "object") throw new StripeUnknownError("a membership's subscription");
  return { via: typeof meta.via === "string" ? meta.via : "", rate: typeof meta.via_rate === "string" ? meta.via_rate : "" };
}

/**
 * Credits a membership's first payment, already made before the affiliate was on its subscription, as a renewal of
 * it, with the payment its invoice was paid by (read from the invoice, pinned as recurringReferrals reads them), so a
 * refund or a dispute takes it back (settleLine). An invoice that does not answer, or names no payment, throws: not
 * credited, read again at the next pass.
 */
async function creditFirstPayment(store: Store, row: SessionLike & { id: string }, aff: string, rate: number, deadline?: number): Promise<void> {
  const meta = row.metadata ?? {};
  // A total or a tax that is not a number is not known (rule 24): never 0, which would mark the order credited with
  // nothing written, or work the commission out on the buyer's tax. The order waits for the next pass. A real 0 (a
  // trial) has nothing to credit; a session with no total_details at all is read as no tax, as noteSession reads it.
  if (typeof row.amount_total !== "number" || !Number.isSafeInteger(row.amount_total)) throw new StripeUnknownError("a membership's first payment's total");
  const taxRead = row.total_details ? row.total_details.amount_tax : 0;
  if (typeof taxRead !== "number" || !Number.isSafeInteger(taxRead) || taxRead < 0) throw new StripeUnknownError("a membership's first payment's tax");
  const total = row.amount_total;
  if (total <= 0) return;
  const invoice = typeof row.invoice === "string" ? row.invoice : "";
  if (!/^in_[A-Za-z0-9]{3,250}$/.test(invoice)) throw new StripeUnknownError("a membership's first invoice");
  const read = (await onAccount("GET", store.stripeAccountId as string, `/invoices/${invoice}?expand[]=payments`, undefined, AFF_SUB_STRIPE_VERSION, undefined, pendingWait(deadline))) as {
    id?: unknown;
    payments?: { data?: { status?: unknown; payment?: { payment_intent?: unknown } | null }[] } | null;
  };
  const pi = read.id === invoice ? (read.payments?.data ?? []).filter((p) => p.status === undefined || p.status === "paid").map((p) => p.payment?.payment_intent).find((x): x is string => typeof x === "string" && /^pi_/.test(x)) : undefined;
  if (!pi) throw new StripeUnknownError("a membership's first payment");
  const tax = taxRead;
  const buyer = typeof row.customer_details?.email === "string" ? row.customer_details.email : "";
  await writeReferral(store, {
    ref: invoice,
    pi,
    aff,
    at: typeof row.created === "number" ? row.created : Math.floor(Date.now() / 1000),
    product: meta.product ?? "",
    title: (meta.title ?? "").slice(0, 200),
    base: Math.max(0, total - tax),
    total,
    currency: readCurrencyCode(row.currency),
    rate,
    self: await isSelf(store, aff, buyer),
    promotion: affiliatePromotionFrom(meta) ?? undefined,
    how: "recurring",
    // With its buyer's mark, as every other writer: the second tier is kept off the inviter's own membership.
  }, buyer);
}

/**
 * Puts a membership's affiliate on its subscription, as a checkout whose link read does (lib/store-checkout.ts), so
 * its renewals earn (recurringReferrals), and credits its first payment (creditFirstPayment). The change is one
 * idempotent request; an answer that is lost, or refused (the same key with another share answers 400), is checked
 * by reading the subscription back: the affiliate on it is a change made. Not known, it throws and is read again.
 * False when there is nothing to put (no renewals in the program at the sale, or a share of 0); null when the share
 * at the sale is not known.
 */
async function creditMembership(store: Store, row: SessionLike & { id: string }, affiliate: Affiliate, pending: Pending, deadline?: number): Promise<boolean | null> {
  const meta = row.metadata ?? {};
  const months = pending.months ?? store.affiliates.recurring;
  const rate = saleShare(pending, meta.product ?? "", affiliate.rate);
  if (rate === null) return null;
  if (months <= 0 || rate <= 0) return false;
  const subscription = typeof row.subscription === "string" ? row.subscription : "";
  if (!/^sub_[A-Za-z0-9]{3,250}$/.test(subscription) || !store.stripeAccountId) throw new StripeUnknownError("a membership's subscription");
  const at = typeof row.created === "number" ? row.created : Math.floor(Date.now() / 1000);
  const body = new URLSearchParams({
    "metadata[via]": affiliate.id,
    "metadata[via_rate]": String(rate),
    "metadata[via_months]": String(months),
    "metadata[via_at]": String(at),
  });
  let put = false;
  try {
    const answer = await onAccount("POST", store.stripeAccountId, `/subscriptions/${subscription}`, body, undefined, `nimbus-aff-pending-sub:${row.id}`, pendingWait(deadline));
    const kept = answer.metadata as Record<string, unknown> | null | undefined;
    put = answer.id === subscription && kept?.via === affiliate.id && kept?.via_rate === String(rate);
  } catch (error) {
    console.error("putting an affiliate on a membership's subscription did not answer; read back", row.id, error instanceof Error ? error.message : "");
  }
  if (!put && (await subscriptionVia(store, subscription, deadline)).via !== affiliate.id) throw new StripeUnknownError("a membership's subscription changed");
  await creditFirstPayment(store, row, affiliate.id, rate, deadline);
  return true;
}

/** A booking's lead where the store pays per booked call, as the link would have written it: true once written (or not owed). */
async function pendingLead(store: Store, row: SessionLike & { id: string }, aff: string): Promise<boolean> {
  const meta = row.metadata ?? {};
  const end = Number(meta.end);
  const email = typeof row.customer_details?.email === "string" ? row.customer_details.email : "";
  if (meta.kind !== "call" || store.affiliates.lead.kind !== "booking" || !email || !Number.isFinite(end)) return true;
  // Read lazily: that file reads this one.
  const { recordLead } = await import("@/lib/affiliate-leads");
  const pi = typeof row.payment_intent === "string" ? row.payment_intent : "";
  const paid = typeof row.amount_total === "number" ? row.amount_total : 0;
  const result = await recordLead(store, { aff, kind: "booking", email, end: Math.floor(end / 1000), ref: row.id, pi, paid, title: meta.title ?? "" });
  // Written, written before, or not owed at all (their own booking, the program no longer paying leads): done. The
  // program's cap reached or a read that did not answer: not written, so tried again (rule 24).
  return result === "recorded" || result === "duplicate" || result === "self" || result === "off";
}

export type PendingCounts = { credited: number; none: number; waiting: number; told: number; refused: number; uncertain: number; untold: number; failed: string[] };

const countTold = (counts: PendingCounts, told: Told) => {
  if (told === "told") counts.told += 1;
  else if (told === "uncertain") counts.uncertain += 1;
  else if (told === "refused") counts.refused += 1;
  else if (told === "untold") counts.untold += 1;
  else counts.credited += 1;
};

/**
 * Every store's pending Stripe orders not decided yet, one list for the company, by when each was last read (seconds):
 * members "<store id>|<checkout>". The sweep reads it by itself (notePendingDue), so an order the day's listing no
 * longer brings (past its day, a store whose pass was cut, more checkouts than the pages read) is still decided or
 * told about. Each member leaves it once its order is decided; a member whose mark has expired leaves it too.
 */
const PENDING_DUE_KEY = "nl:aff:pend:due";
/** Orders of the list read in one run of the five-minute job, at the most. */
export const PENDING_DUE_BATCH = 20;
/** An order the listing read within this long is left to it, not read again from the list in the same run. */
const PENDING_DUE_IDLE = 600;
/** An order read within this long was read in this run already (the job runs every five minutes): not read again. */
const PENDING_READ_AGAIN = 240;

const isFinal = (mark: string) => /^(credited:[0-9a-f]{12}|none|told|uncertain|untold)$/.test(mark);

/**
 * Decides the pending links of a page of settled checkouts (lib/checkout-sweep.ts, every five minutes, whether the
 * program is on now or not: the sale was made while it was). An order is read at its first sight, and again at each
 * pass until PENDING_LINK_SECONDS after it (never past PENDING_SWEEP_SECONDS less PENDING_TELL_MARGIN after the
 * checkout opened: at that point one still unknown is told at once), against the sale's own time. Answered: credited
 * to the affiliate at the shares of the sale, through noteSession, once (HSETNX and a mark), with its offers after
 * paying, a membership's subscription and a booking's lead; read but sold at a share not known now, told at once;
 * or, nobody, left to a code, a bond or a contact as any sale is. Past the deadline it is not read any more: the
 * creator is told (tellPending), and a refused notice is tried again at the next passes, REFUSED_TRIES at most. The
 * marks of a page are read in one MGET; an order is counted in `failed` when anything about it did not read. Every
 * order not decided stays on the company's list (PENDING_DUE_KEY); Stripe is asked nothing past `deadline` (ms).
 */
export async function notePendingLinks(
  store: Store,
  rows: SessionLike[],
  now = Math.floor(Date.now() / 1000),
  owners?: Map<string, string>,
  partners?: Affiliate[],
  send: PendingSend = sendEmailOutcome,
  deadline?: number,
): Promise<PendingCounts> {
  const counts: PendingCounts = { credited: 0, none: 0, waiting: 0, told: 0, refused: 0, uncertain: 0, untold: 0, failed: [] };
  if (!store.statsId || !isRedisConfigured()) return counts;
  const statsId = store.statsId;
  const handles = saleHandles(store);
  const marked = rows.filter(
    (row): row is SessionLike & { id: string } =>
      typeof row.id === "string" && isSettled(row) && handles.has(row.metadata?.store ?? "") && typeof row.metadata?.[VIA_PENDING_META] === "string",
  );
  if (!marked.length) return counts;
  // Each order's mark, and when the sweep last read it (its score on the company's list), in one round trip.
  const lastRead = store.sid ? marked.map((row) => ["ZSCORE", PENDING_DUE_KEY, `${store.sid}|${row.id}`]) : [];
  const reply = repliesFor(await redisPipeline([["MGET", ...marked.map((row) => pendingKey(statsId, row.id))], ...lastRead]), 1 + lastRead.length);
  const marks = reply ? repliesFor(reply[0], marked.length) : null;
  if (!reply || !marks) {
    counts.failed.push(...marked.map((row) => row.id));
    return counts;
  }
  for (const [i, row] of marked.entries()) {
    const mark = marks[i];
    // Read already in this run (through the company's list, before the store's listing): not read twice, so a
    // refused notice is tried once a run (REFUSED_TRIES) and a read is never paid for twice.
    const readAt = store.sid ? Number(reply[1 + i]) : NaN;
    if (reply[1 + i] !== null && Number.isFinite(readAt) && readAt > now - PENDING_READ_AGAIN && readAt <= now) continue;
    const final = await notePendingOne(store, row, mark, now, counts, owners, partners, send, deadline).catch((error: unknown) => {
      counts.failed.push(row.id);
      console.error("a pending affiliate link was left for the next run", row.id, error instanceof Error ? error.message : "");
      return false;
    });
    // On the company's list while not decided, last read now; off it once decided. Best effort: the listing still
    // brings it for its day, and a member left behind leaves once its mark has expired.
    if (store.sid) {
      const member = `${store.sid}|${row.id}`;
      await redisPipeline([final ? ["ZREM", PENDING_DUE_KEY, member] : ["ZADD", PENDING_DUE_KEY, now, member], ["EXPIRE", PENDING_DUE_KEY, PENDING_MARK_SECONDS]]).catch((error) =>
        console.error("keeping a pending affiliate link on the sweep's list failed", row.id, error instanceof Error ? error.message : ""),
      );
    }
  }
  return counts;
}

/** One pending order of notePendingLinks; true once it is decided for good (its mark final). */
async function notePendingOne(
  store: Store,
  row: SessionLike & { id: string },
  mark: unknown,
  now: number,
  counts: PendingCounts,
  owners: Map<string, string> | undefined,
  partners: Affiliate[] | undefined,
  send: PendingSend,
  deadline: number | undefined,
): Promise<boolean> {
  const statsId = store.statsId as string;
  const meta = row.metadata ?? {};
  const raw = meta[VIA_PENDING_META];
  const once = row.mode === undefined || row.mode === "payment";
  const finalNow = async () => isFinal((await readPendingMark(statsId, row.id)) ?? "");
  if (mark !== null && typeof mark !== "string") {
    counts.failed.push(row.id);
    return false;
  }
  if (typeof mark === "string" && isFinal(mark)) return true;
  if (mark?.startsWith("tell:")) {
    // A notice still due: tried again, never read again.
    const why = mark.slice(5) as TellWhy;
    countTold(counts, await tellPending(store, row.id, raw, TELL_WHYS.includes(why) ? why : "unread", send));
    return finalNow();
  }
  const step = mark?.match(/^(offers|lead):([0-9a-f]{12}):(\d+)$/) ?? null;
  const seenAt = mark === null ? now : step ? Number(step[3]) : mark.startsWith("seen:") ? Number(mark.slice(5)) : NaN;
  if (!Number.isFinite(seenAt)) {
    counts.failed.push(row.id);
    return false;
  }
  if (mark === null) await writePendingMark(statsId, row.id, `seen:${now}`);
  const at = typeof row.created === "number" ? row.created : now;
  const lastCall = at + PENDING_SWEEP_SECONDS - PENDING_TELL_MARGIN;
  const due = Math.min(seenAt + PENDING_LINK_SECONDS, lastCall);
  if (step) {
    // Credited already: its offers or its lead are what is left.
    const aff = step[2];
    if (step[1] === "offers") {
      // Offers that still cannot be read past the deadline: the creator is told, the sale itself staying credited;
      // never retried for ever. Before it, or with the pass's time spent, read again at the next pass.
      const read = await creditOffersOf(store, row, aff, deadline).then(
        () => true,
        (error: unknown) => {
          if (error instanceof PassTimeSpent || now < due) throw error;
          return false;
        },
      );
      if (!read) {
        countTold(counts, await tellPending(store, row.id, raw, "offers", send));
        return finalNow();
      }
    }
    const doneNow = await pendingLead(store, row, aff);
    if (doneNow) {
      await writePendingMark(statsId, row.id, `credited:${aff}`);
      counts.credited += 1;
      return true;
    }
    if (step[1] === "offers") await writePendingMark(statsId, row.id, `lead:${aff}:${seenAt}`);
    if (now >= due) {
      countTold(counts, await tellPending(store, row.id, raw, "lead", send));
      return finalNow();
    }
    counts.waiting += 1;
    return false;
  }
  // Past the deadline, after at least one read: told, never read again; a membership's subscription read back first.
  if (mark !== null && now >= due) {
    if (!once) return tellMembership(store, row, raw, counts, send, deadline);
    countTold(counts, await tellPending(store, row.id, raw, "unread", send));
    return finalNow();
  }
  const outcome = await decidePending(store, raw, at);
  if (outcome.kind === "unknown") {
    // Read once now and still unknown, with the checkout about to leave the sweep's day: told now.
    if (now >= lastCall) {
      countTold(counts, await tellPending(store, row.id, raw, once ? "unread" : "membership", send));
      return finalNow();
    }
    counts.waiting += 1;
    return false;
  }
  // A membership whose subscription already carries an affiliate (a pass that put it, then failed on its first invoice)
  // is credited, its first payment with it, never told otherwise on a decision read again (Claude 1's money review of
  // #3479, MEDIUM 2): its renewals are credited in the book from the subscription, so a notice that no commission is
  // counted would have the creator pay it twice. A subscription that does not answer throws: the order waits.
  if (!once && (outcome.kind === "share" || outcome.kind === "own" || outcome.kind === "none") && (await carriesAffiliate(store, row, deadline))) {
    return tellMembership(store, row, raw, counts, send, deadline);
  }
  if (outcome.kind === "share" || outcome.kind === "own") {
    // Read, but sold at a share not known now, or to a buyer who may be the affiliate: it will not become known, so
    // the creator is told at once.
    countTold(counts, await tellPending(store, row.id, raw, outcome.kind, send));
    return finalNow();
  }
  const rest = Object.fromEntries(Object.entries(meta).filter(([key]) => key !== VIA_PENDING_META));
  if (outcome.kind === "none") {
    // Nobody's link: the sale is any other sale.
    if (once) await noteSession(store, { ...row, metadata: rest }, owners, partners);
    await writePendingMark(statsId, row.id, "none");
    counts.none += 1;
    return true;
  }
  const aff = outcome.affiliate.id;
  if (!once) {
    // A membership or a payment plan: the affiliate goes on its subscription, its first payment credited now.
    const put = await creditMembership(store, row, outcome.affiliate, outcome.pending, deadline);
    if (put === null) {
      countTold(counts, await tellPending(store, row.id, raw, "share", send));
      return finalNow();
    }
    await writePendingMark(statsId, row.id, put ? `credited:${aff}` : "none");
    if (put) counts.credited += 1;
    else counts.none += 1;
    return true;
  }
  // Credited as a link that read would have, at the shares of the sale; one that earns nothing leaves the sale to a
  // code, a bond or a contact.
  const credit = creditedMeta(rest, outcome.affiliate, outcome.pending);
  if (!credit) {
    countTold(counts, await tellPending(store, row.id, raw, "share", send));
    return finalNow();
  }
  await noteSession(store, { ...row, metadata: credit.earns ? credit.meta : rest }, owners, partners);
  if (!credit.earns) {
    await writePendingMark(statsId, row.id, "none");
    counts.none += 1;
    return true;
  }
  // The offers follow it from here (creditedTo), before the ones already paid are read: none is missed in between.
  await writePendingMark(statsId, row.id, `offers:${aff}:${seenAt}`);
  await creditOffersOf(store, row, aff, deadline);
  if (!(await pendingLead(store, row, aff))) {
    await writePendingMark(statsId, row.id, `lead:${aff}:${seenAt}`);
    counts.waiting += 1;
    return false;
  }
  await writePendingMark(statsId, row.id, `credited:${aff}`);
  counts.credited += 1;
  return true;
}

/** Whether a membership's subscription already names an affiliate (subscriptionVia); one with no subscription, none. */
async function carriesAffiliate(store: Store, row: SessionLike & { id: string }, deadline: number | undefined): Promise<boolean> {
  const subscription = typeof row.subscription === "string" ? row.subscription : "";
  if (!/^sub_[A-Za-z0-9]{3,250}$/.test(subscription) || !store.stripeAccountId) return false;
  return AFFILIATE_ID_PATTERN.test((await subscriptionVia(store, subscription, deadline)).via);
}

/**
 * A membership past its deadline: its subscription read back first. The affiliate on it: the change was made (an
 * answer lost), so it is credited, its first payment with it. Nobody on it: told it is not credited. Not answered:
 * told only that it could not be confirmed, never that it is not credited (rule 24).
 */
async function tellMembership(store: Store, row: SessionLike & { id: string }, raw: unknown, counts: PendingCounts, send: PendingSend, deadline: number | undefined): Promise<boolean> {
  const statsId = store.statsId as string;
  const subscription = typeof row.subscription === "string" ? row.subscription : "";
  let on: { via: string; rate: string } | null = null;
  // The pass's time spent is not Stripe failing to answer: it is thrown, and the order waits for the next pass.
  const notTimeSpent = <T>(error: unknown): T | null => {
    if (error instanceof PassTimeSpent) throw error;
    return null;
  };
  if (/^sub_[A-Za-z0-9]{3,250}$/.test(subscription) && store.stripeAccountId) {
    on = await subscriptionVia(store, subscription, deadline).catch(notTimeSpent<{ via: string; rate: string }>);
  } else {
    on = { via: "", rate: "" };
  }
  if (on && AFFILIATE_ID_PATTERN.test(on.via) && /^\d{1,3}(\.\d+)?$/.test(on.rate)) {
    // On the subscription, so its renewals are credited; its first payment too, unless its invoice still names no
    // payment at the deadline: then the creator is told that one is not counted, never left untold (rule 24).
    const first = await creditFirstPayment(store, row, on.via, Number(on.rate), deadline).then(() => true, notTimeSpent<boolean>);
    if (!first) {
      countTold(counts, await tellPending(store, row.id, raw, "first", send));
      return isFinal((await readPendingMark(statsId, row.id)) ?? "");
    }
    await writePendingMark(statsId, row.id, `credited:${on.via}`);
    counts.credited += 1;
    return true;
  }
  countTold(counts, await tellPending(store, row.id, raw, on ? "membership" : "unsure", send));
  return isFinal((await readPendingMark(statsId, row.id)) ?? "");
}

/**
 * The sweep's own pass over the company's list of pending Stripe orders (PENDING_DUE_KEY): at most PENDING_DUE_BATCH
 * not read by a store's listing for PENDING_DUE_IDLE, each read again from Stripe (its checkout, by GET) and decided
 * as notePendingLinks does. One whose store is gone, or whose mark has expired, leaves the list; one that does not
 * read stays for the next run. Stripe is asked nothing past `deadline` (ms). Returns how many did not read.
 */
export async function notePendingDue(now = Math.floor(Date.now() / 1000), deadline?: number, send: PendingSend = sendEmailOutcome): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const read = repliesFor(await redisPipeline([["ZRANGEBYSCORE", PENDING_DUE_KEY, "-inf", now - PENDING_DUE_IDLE, "LIMIT", 0, PENDING_DUE_BATCH]]), 1);
  const members = read ? stringList(read[0]) : null;
  if (!members) throw new UnknownReplyError("the pending affiliate links' list");
  let failed = 0;
  for (const member of members) {
    const [sid, session] = member.split("|");
    try {
      // Read exactly (rule 24; Claude 4 on #3479): only a store answered for sure as absent takes its order off the
      // list; one that does not read is kept for the next run, never dropped as gone.
      const found = sid ? await storeForIdExactly(sid) : "none";
      if (found === "unknown") throw new UnknownReplyError("the store of a pending affiliate link");
      const store = found === "none" ? null : found;
      const valid = Boolean(store?.statsId && store.stripeAccountId && /^cs_[A-Za-z0-9_]{3,250}$/.test(session ?? ""));
      const mark = valid ? await readPendingMark(store!.statsId as string, session) : null;
      // Its store gone, or decided already: off the list.
      if (!valid || (mark !== null && isFinal(mark))) {
        await redisPipeline([["ZREM", PENDING_DUE_KEY, member]]);
        continue;
      }
      let row: Record<string, unknown> | null = null;
      try {
        row = await onAccount("GET", store!.stripeAccountId as string, `/checkout/sessions/${session}`, undefined, undefined, undefined, pendingWait(deadline));
        if (row.id !== session) throw new StripeUnknownError("a pending order's checkout");
      } catch (error) {
        // Its mark expired (two days undecided) and its checkout does not read either: the creator is told, with
        // what is known, before it leaves the list; never dropped untold. Otherwise read again at the next run.
        if (mark !== null || error instanceof PassTimeSpent) throw error;
        await tellPending(store!, session, undefined, "unread", send);
        if (isFinal((await readPendingMark(store!.statsId as string, session)) ?? "")) await redisPipeline([["ZREM", PENDING_DUE_KEY, member]]);
        continue;
      }
      const counts = await notePendingLinks(store!, [row as SessionLike], now, undefined, undefined, send, deadline);
      if (counts.failed.length) failed += 1;
    } catch (error) {
      failed += 1;
      await redisPipeline([["ZADD", PENDING_DUE_KEY, now, member]]).catch(() => undefined);
      console.error("a pending affiliate link on the sweep's list was left for the next run", member, error instanceof Error ? error.message : "");
    }
  }
  return failed;
}

/** The PayPal orders whose affiliate link waits to be decided, by when they are next due (seconds). */
const paypalPendingKey = (statsId: string) => `nl:aff:pend:pp:${statsId}`;

/** PayPal orders with a pending link the five-minute sweep tries in one run of a store, at the most. */
export const PAYPAL_PENDING_BATCH = 10;

/** Keeps a PayPal order on the list of pending links, due at the next pass; the list lasts as a mark does. */
async function paypalDue(statsId: string, order: string, at: number): Promise<void> {
  const key = paypalPendingKey(statsId);
  const replies = repliesFor(await redisPipeline([["ZADD", key, at, order], ["EXPIRE", key, PENDING_MARK_SECONDS]]), 2);
  if (!replies || countOf(replies[0]) === null) throw new UnknownReplyError("the PayPal orders whose affiliate link is pending");
}

async function paypalDone(statsId: string, order: string): Promise<void> {
  await redisPipeline([["ZREM", paypalPendingKey(statsId), order]]);
}

/**
 * A PayPal order's pending link (owner's decision 6), as notePendingLinks decides a Stripe one, whether the program
 * is on now or not: put on the store's list first, so whatever fails after leaves it there for the sweep's next pass
 * (notePayPalPendings); read at its hand-over against the time it was paid, and again until PENDING_LINK_SECONDS after
 * it, credited once at the share of the sale, or nobody's; read but sold at a share not known now, or past the
 * deadline, the creator is told with the same retries. Off the list once decided. Answers the affiliate the sale is
 * credited to through its link, by this call or an earlier one (so the sweep can take back a bond written for a person
 * deleted meanwhile), or null.
 */
async function settlePayPalPending(store: Store, paid: Paid, title: string, now: number, send: PendingSend, remember = true): Promise<string | null> {
  const statsId = store.statsId as string;
  const raw = paid.meta?.[VIA_PENDING_META];
  const ref = `paypal:${paid.order}`;
  await paypalDue(statsId, paid.order, now);
  const mark = await readPendingMark(statsId, ref);
  if (mark !== null && isFinal(mark)) {
    await paypalDone(statsId, paid.order);
    // Already credited: the affiliate is answered again, so a sweep that could not take back a deleted person's bond
    // (notePayPalPendings) tries again; nothing is written again.
    return mark.startsWith("credited:") ? mark.slice("credited:".length) || null : null;
  }
  const tell = async (why: TellWhy) => {
    const told = await tellPending(store, ref, raw, why, send);
    if (told !== "refused") await paypalDone(statsId, paid.order);
  };
  if (mark?.startsWith("tell:")) {
    await tell(mark === "tell:share" ? "share" : mark === "tell:own" ? "own" : "unread");
    return null;
  }
  // Read at its hand-over first (seen:0 marks that it was), then told past the deadline.
  if (mark === "seen:0" && now - paid.at >= PENDING_LINK_SECONDS) {
    await tell("unread");
    return null;
  }
  const outcome = await decidePending(store, raw, paid.at);
  if (outcome.kind === "unknown") {
    if (mark === null) await writePendingMark(statsId, ref, "seen:0");
    return null;
  }
  if (outcome.kind === "share" || outcome.kind === "own") {
    await tell(outcome.kind);
    return null;
  }
  const share = outcome.kind === "credit" ? saleShare(outcome.pending, paid.product, outcome.affiliate.rate) : 0;
  if (share === null) {
    await tell("share");
    return null;
  }
  const rate = share;
  if (outcome.kind === "credit" && rate > 0) {
    const sale = { ref, pi: paypalPaymentId(paid.capture), at: paid.at, product: paid.product, title: title.slice(0, 200), base: paid.cents, total: paid.cents, currency: readCurrencyCode(paid.currency) };
    await writeReferral(store, { ...sale, aff: outcome.affiliate.id, rate, self: await isSelf(store, outcome.affiliate.id, paid.email), promotion: affiliatePromotionFrom(paid.meta) ?? undefined, how: "click" }, paid.email);
    // Not for a person deleted at their own request (creditPayPalSale's `remember`, lib/paypal-delivery.ts).
    if (remember) await rememberBuyer(store, paid.email, outcome.affiliate.id, store.affiliates.rule).catch((error) => console.error("remembering an affiliate's buyer failed", error));
  }
  const credited = outcome.kind === "credit" && rate > 0 ? outcome.affiliate.id : null;
  await writePendingMark(statsId, ref, credited ? `credited:${credited}` : "none");
  await paypalDone(statsId, paid.order);
  return credited;
}

/**
 * The five-minute sweep's pass over a store's PayPal orders whose link is pending (lib/checkout-sweep.ts): at most
 * PAYPAL_PENDING_BATCH due ones, oldest first, each settled as at its hand-over, whether the program is on now or not.
 * One whose paid record is gone leaves the list; one that does not read waits for the next pass. Returns how many
 * did not read.
 */
export async function notePayPalPendings(store: Store, now = Math.floor(Date.now() / 1000), send: PendingSend = sendEmailOutcome): Promise<number> {
  if (!store.statsId || !store.paypalSeller || !isRedisConfigured()) return 0;
  const statsId = store.statsId;
  const read = repliesFor(await redisPipeline([["ZRANGEBYSCORE", paypalPendingKey(statsId), "-inf", now, "LIMIT", 0, PAYPAL_PENDING_BATCH]]), 1);
  const orders = read ? stringList(read[0]) : null;
  if (!orders) throw new UnknownReplyError("the PayPal orders whose affiliate link is pending");
  let failed = 0;
  // The store's list of deleted people, read once a run at the first order that needs it (lib/paypal-delivery.ts,
  // imported here when needed: it imports this file).
  let deletions: { listId: string; erasedSincePaid: (listId: string, paid: Paid, own?: boolean) => Promise<boolean> } | null = null;
  for (const order of orders) {
    try {
      const paid = await readPaidExact(order);
      if (paid === "unknown") throw new UnknownReplyError("a PayPal order's paid record");
      if (!paid) {
        await paypalDone(statsId, order);
        continue;
      }
      // The person deleted from the store at their own request since paying (Claude 4 cloud AB, MEDIUM on #3479): a link
      // confirmed now credits the sale paid, with nothing that names them (no bond), as the hand-over and creditAgain do.
      // A mark that does not read throws (rule 24): the order stays on the list, uncredited, for the next pass.
      if (!deletions) {
        const delivery = await import("@/lib/paypal-delivery");
        deletions = { listId: await delivery.deletionListId(store), erasedSincePaid: delivery.erasedSincePaid };
      }
      const erased = await deletions.erasedSincePaid(deletions.listId, paid, true);
      const listing = await readListing(store, paid.product).catch(() => null);
      const credited = await settlePayPalPending(store, paid, listing?.title ?? "", now, send, !erased);
      // Read once more after the bond, as creditAgain does: a deletion that wrote its mark between the read above and
      // the bond did not see that bond, so it is taken back here; also when the first read said erased, so a bond an
      // earlier try wrote before stopping goes too. The forget's reply is read exactly: anything but 0 or 1 throws, and
      // the order is put back on the list, so the next pass, finding it credited (its mark final, nothing credited
      // twice), reads and takes back again.
      if (credited && (erased || (await deletions.erasedSincePaid(deletions.listId, paid, true)))) {
        try {
          const replies = repliesFor(await redisPipeline([forgetBondCommand(statsId, paid.email, credited)]), 1);
          if (!replies || (replies[0] !== 0 && replies[0] !== 1)) throw new UnknownReplyError("taking back the bond of a person deleted during a pending PayPal link's sweep");
        } catch (error) {
          await paypalDue(statsId, paid.order, now).catch(() => undefined);
          throw error;
        }
      }
    } catch (error) {
      failed += 1;
      console.error("a PayPal order's pending affiliate link was left for the next run", order, error instanceof Error ? error.message : "");
    }
  }
  return failed;
}

/** The share an offer after paying earns the affiliate the order came through. */
export async function funnelRate(store: Store, affId: string, productId: string): Promise<number> {
  if (!affiliatesOn(store)) return 0;
  // An id that cannot name an affiliate, or a store with no records, has none: nothing to read.
  if (!store.statsId || !isRedisConfigured() || !AFFILIATE_ID_PATTERN.test(affId)) return 0;
  // Read exactly (rule 24; Claude 1's MEDIUM on #2897): this share is charged on at once and cannot be added later,
  // so only Redis's own "none" (null) is no affiliate. A reply of another shape, or text that does not read as a
  // record, throws before the offer is claimed or charged, never charged without the affiliate's share.
  const reply = repliesFor(await redisPipeline([["HGET", peopleKey(store.statsId), affId]]), 1);
  if (!reply) throw new UnknownReplyError("an affiliate's record for an offer's share (HGET)");
  if (reply[0] === null) return 0;
  const affiliate = parseAffiliate(reply[0]);
  if (!affiliate) throw new UnknownReplyError("an affiliate's record for an offer's share, unreadable");
  if (affiliate.status !== "approved") return 0;
  return commissionRate(store.affiliates, productId, affiliate.rate);
}

async function writeReferral(store: Store, referral: Referral, buyer: string): Promise<void> {
  if (!store.statsId || !isRedisConfigured()) return;
  // The second tier decided now, never the buyer's address or a mark of it (tierFor).
  const tier = await tierFor(store, referral.aff, buyer);
  // Once per sale, whichever of the thanks page and the five-minute job is
  // first, counted in the store's room at what it really adds (lib/order-data.ts).
  // A Stripe sale names the account it was paid into, so its refunds are never looked for on another one (readBook).
  const paidInto = !referral.pi.startsWith("paypal:") && store.stripeAccountId ? { acct: store.stripeAccountId } : {};
  // A sale whose buyer is not confirmed goes on the list the five-minute job reads again (settleUnconfirmed), in the same
  // write and before the sale: a reference with no sale, or already decided, is dropped from it by the job unread.
  const written = await orderWrite(store, [
    ...(tier.buyerUnknown ? [["ZADD", unconfirmedKey(store.statsId), Math.floor(Date.now() / 1000), referral.ref]] : []),
    ["HSETNX", salesKey(store.statsId), referral.ref, JSON.stringify({ ...referral, ...tier, ...paidInto })],
  ]);
  if (tier.buyerUnknown && written[written.length - 1] === 1) await countUnconfirmed({ waited: 1 });
}

/**
 * Writes down every partner's share of one sale.
 *
 * Called for every settled sale of the store, not only the ones an affiliate
 * brought — a partner shares in the product, so the buyer's route to it is
 * beside the point. Each line is written once per sale per partner, so the
 * thanks page and the five-minute sweep can both call this and the second one
 * changes nothing.
 *
 * A sale of a product nobody shares in writes nothing and costs one read of
 * the programme's people, which is why the caller passes `partners` in when it
 * is looking at a page of sales at a time (from listPartners: a share that does
 * not read exactly is unknown, never "no end"). A share with an end earns on a
 * sale paid before it (`sale.at`, in seconds), never on one paid at or after it,
 * however late the sale is written down (630 [HN6](39)).
 */
export async function notePartners(
  store: Store,
  sale: {
    ref: string; pi: string; at: number; product: string; title: string; base: number; total: number; currency: string; buyer: string;
    /**
     * An order of several lines (orderLines): each product and what its line was charged. A partner's base is then
     * the part of `base` their products' lines were charged, rounded down; left out, the sale is all `product`'s.
     */
    lines?: { product: string; cents: number }[];
    /**
     * With `lines`: the order's shipping held in `base` (shippingOf), one amount for the order and no product, so it
     * is taken out before the lines are shared and no partner on some lines earns on it. A partner on every line keeps
     * `base` whole, as an order of one product always has.
     */
    shipping?: number;
  },
  partners?: Affiliate[],
): Promise<void> {
  if (!store.statsId || !isRedisConfigured() || !sale.ref || !sale.product) return;
  const lines = sale.lines ?? [{ product: sale.product, cents: 1 }];
  const charged = lines.reduce((sum, line) => sum + line.cents, 0);
  const goods = Math.max(0, sale.base - (sale.shipping ?? 0));
  const holders = (partners ?? (await listPartners(store))).filter((partner) => partner.status === "approved");
  // One inbox however it is written (canonicalEmail), as an affiliate's own purchase is matched: the partner's inbox or
  // their payout address (payAddress), as an own lead is (lib/affiliate-leads.ts isOwn; issue #4046, part 2).
  const buyer = sale.buyer ? canonicalEmail(sale.buyer) : "";
  const commands: (string | number)[][] = [];
  for (const partner of holders) {
    // The share in force when the sale was paid, never one that came into force since (Codex G's point 3 on #1924).
    const held = shareAt(partner, sale.at, lines);
    const theirs = lines.filter((line) => shareOn(held, line.product, sale.at) > 0);
    if (!theirs.length) continue;
    const weight = theirs.reduce((sum, line) => sum + line.cents, 0);
    // The whole order: every line that was charged is theirs (an order whose every line is free, only when every line is).
    const whole = weight === charged && (charged > 0 || theirs.length === lines.length);
    const earning: PartnerEarning = {
      ref: sale.ref,
      pi: sale.pi,
      aff: partner.id,
      at: sale.at,
      product: theirs[0].product,
      title: sale.title.slice(0, 200),
      base: whole ? sale.base : charged > 0 ? Math.floor((goods * weight) / charged) : 0,
      total: sale.total,
      currency: readCurrencyCode(sale.currency),
      percent: shareOn(held, theirs[0].product, sale.at),
      // A 50% partner buying their own product at 50% off is not a sale.
      self: Boolean(buyer) && (canonicalEmail(partner.email) === buyer || canonicalEmail(payAddress(partner)) === buyer),
      // The account a Stripe sale was paid into, as writeReferral writes it (readBook).
      ...(!sale.pi.startsWith("paypal:") && store.stripeAccountId ? { acct: store.stripeAccountId } : {}),
      ...(whole ? {} : { whole: sale.base }),
    };
    commands.push(["HSETNX", sharesKey(store.statsId), `${sale.ref}:${partner.id}`, JSON.stringify(earning)]);
  }
  await orderWrite(store, commands);
}

/**
 * A sale paid with PayPal (lib/paypal-sales.ts), credited as a Stripe one is
 * (added 13 October 2026): to the affiliate whose link the visit carried, at
 * the share it had when the buyer paid, and to every partner who shares in
 * the product. Once per order, whichever of the return page and the sweep
 * hands it over first. A refund in full on PayPal takes it back in the book
 * (readBook, through the refunds kept for good, lib/paypal-sales.ts backKey).
 * `remember` false: the buyer is not tied to the affiliate (rememberBuyer),
 * the rest is credited.
 */
export async function creditPayPalSale(store: Store, paid: Paid, title: string, remember = true, send: PendingSend = sendEmailOutcome): Promise<void> {
  if (!store.statsId || !isRedisConfigured()) return;
  const sale = {
    ref: `paypal:${paid.order}`,
    pi: paypalPaymentId(paid.capture),
    at: paid.at,
    product: paid.product,
    title: title.slice(0, 200),
    base: paid.cents,
    total: paid.cents,
    currency: readCurrencyCode(paid.currency),
  };
  // A link the checkout could not read (owner's decision 6) is put on the sweep's list first (Claude 1's money review
  // of #3479, MEDIUM 1): the partners' shares failing on an unknown read no longer drops it, and the hand-over that
  // logs that failure marks the order handed over with its link still due. Then the partners, whatever the link; then
  // the link read again at the hand-over against the time it was paid, and, still unknown, kept for the sweep's next
  // passes (notePayPalPendings), as a Stripe order is; whether the program is on now or not.
  const pending = !paid.via && typeof paid.meta?.[VIA_PENDING_META] === "string";
  const now = Math.floor(Date.now() / 1000);
  // Each step runs whatever the one before it did (Claude 4's MEDIUM, cloud G): a sweep's list not confirmed must not
  // drop the partners' shares, which nothing else writes for a PayPal sale; the first error is thrown at the end, so
  // the hand-over logs it. settlePayPalPending puts the order on the list again itself.
  let first: unknown = null;
  const keep = (error: unknown) => {
    first ??= error;
  };
  if (pending) await paypalDue(store.statsId, paid.order, now).catch(keep);
  // The partners' shares do not wait on the affiliate's: an unknown read of the affiliate (readAffiliate, rule 24)
  // throws below only after they are written, and the caller keeps the sale to credit it again (both writes are
  // HSETNX, so crediting it again changes nothing that was written).
  await notePartners(store, { ...sale, buyer: paid.email }).catch(keep);
  // A pending link and a link read at checkout never go together (pending needs no `via`), so settling the pending
  // one here, before the affiliate's referral below, changes nothing for a sale whose link was read.
  if (pending) await settlePayPalPending(store, paid, title, now, send, remember).catch(keep);
  if (first) throw first;
  if (paid.via && affiliatesOn(store) && paid.via.rate > 0) {
    await writeReferral(store, { ...sale, aff: paid.via.aff, rate: paid.via.rate, self: await isSelf(store, paid.via.aff, paid.email), promotion: affiliatePromotionFrom(paid.meta) ?? undefined, how: "click" }, paid.email);
    // Not for a person deleted at their own request (lib/paypal-delivery.ts): the bond names them, the referral does not.
    if (remember) await rememberBuyer(store, paid.email, paid.via.aff, store.affiliates.rule, paid.at).catch((error) => console.error("remembering an affiliate's buyer failed", error));
  }
}

async function isSelf(store: Store, aff: string, buyer: string): Promise<boolean> {
  if (!buyer) return false;
  const affiliate = await readAffiliate(store, aff);
  // Their inbox or their payout address, as isOwn reads it: "your own purchases never earn" (lib/buyer-words/affiliates.ts),
  // and the creator buying from their own store (ownPurchase).
  return Boolean(affiliate) && ownPurchase(store, affiliate!, buyer);
}

/**
 * Whether `buyer` is the affiliate themselves, or the creator, buying: the affiliate's inbox or payout address as main's
 * ownAddress reads them, or the store's own address (as the lead rule's isOwn, lib/affiliate-leads.ts, and
 * sameInboxAsAnother take them). Neither earns a commission on their own purchase.
 */
export function ownPurchase(store: Pick<Store, "email">, affiliate: Pick<Affiliate, "email" | "paypal">, buyer: string): boolean {
  const person = canonicalEmail(buyer);
  if (!person) return false;
  return ownAddress(affiliate, buyer) || (Boolean(store.email) && canonicalEmail(store.email ?? "") === person);
}

/**
 * One inbox however it is written: lower case, without a "+" tag, and for
 * Gmail without its dots, which Gmail itself ignores. Two addresses that
 * come out the same here reach the same person.
 */
export function canonicalEmail(raw: string): string {
  const email = normaliseEmail(raw);
  const at = email.lastIndexOf("@");
  if (at < 1) return email;
  let name = email.slice(0, at).split("+")[0];
  // "example.com." is the same domain as "example.com".
  let domain = email.slice(at + 1).replace(/\.+$/, "");
  if (domain === "googlemail.com") domain = "gmail.com";
  if (domain === "gmail.com") name = name.replace(/\./g, "");
  return `${name}@${domain}`;
}

type SessionLike = {
  id?: unknown;
  mode?: unknown;
  status?: unknown;
  payment_status?: unknown;
  created?: unknown;
  amount_total?: unknown;
  amount_subtotal?: unknown;
  currency?: unknown;
  total_details?: { amount_tax?: unknown; amount_shipping?: unknown } | null;
  payment_intent?: unknown;
  metadata?: Record<string, string> | null;
  customer_details?: { email?: unknown } | null;
  /** The codes typed into it, which can credit an affiliate on their own. */
  discounts?: unknown;
  /** The buyer's customer, whose payments hold an offer taken after paying; a membership's subscription and first invoice. */
  customer?: unknown;
  subscription?: unknown;
  invoice?: unknown;
};

/** Stripe's answer about a paid order in a shape not known: asking again later reads it whole. */
class UnknownStripeAmount extends Error {
  constructor(what: string) {
    super(`Stripe gave ${what} in an unknown shape`);
    this.name = "UnknownStripeAmount";
  }
}
/**
 * What Stripe says a paid order or charge was, in its exact shape: whole cents
 * from 0, and its money as three lower-case letters. Anything else, missing
 * included, is not known and throws UnknownStripeAmount: never $0, never untaxed
 * and never dollars, which writeReferral and notePartners would keep for good
 * (HSETNX). The sweep keeps the order for its next run.
 */
function paidCents(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new UnknownStripeAmount(what);
  return value;
}
function paidCurrency(value: unknown, what: string): string {
  if (typeof value !== "string" || !/^[a-z]{3}$/.test(value)) throw new UnknownStripeAmount(what);
  return value;
}
/** A paid checkout's amount, its tax (Stripe's `total_details.amount_tax`, 0 only when Stripe says 0) and its money. */
function paidOrder(session: SessionLike): { total: number; tax: number; currency: string } {
  const total = paidCents(session.amount_total, "a paid order's amount");
  const tax = paidCents(session.total_details?.amount_tax, "a paid order's tax");
  if (tax > total) throw new UnknownStripeAmount("a paid order's tax");
  return { total, tax, currency: paidCurrency(session.currency, "a paid order's money") };
}

/**
 * The share an order carries for the affiliate whose link it came through
 * (`metadata[via_rate]`), as every writer sets it beside `via`: `String(rate)`,
 * a percent from 0 to MAX_COMMISSION ("0" when only the products added earn).
 * Anything else, missing included, is not known, and throws UnknownReplyError:
 * never 0%, which writeReferral would keep for good (Claude 5, round 30).
 */
export function linkShare(value: unknown): number {
  const share = typeof value === "string" && /^\d{1,3}(\.\d+)?$/.test(value) ? Number(value) : NaN;
  if (!(share >= 0 && share <= MAX_COMMISSION)) throw new UnknownReplyError("an order's commission share");
  return share;
}

/**
 * What a product ticked at checkout was charged (`metadata[<bump>_cents]`), as
 * every writer sets it beside the bump: `String(cents)`, whole cents from 0.
 * Anything else, missing included, throws UnknownReplyError: never skipped,
 * which would weigh its part at the front product's share.
 */
function bumpCents(value: unknown): number {
  const cents = typeof value === "string" && /^\d{1,15}$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(cents)) throw new UnknownReplyError("the price of a product checked at checkout");
  return cents;
}

/**
 * The share a partner held at a moment (Codex G's point 3 on #1924): the one in force, unless it came into force after
 * that moment (shareFrom); then the one before it (shareBefore), when that one had begun, or none when nothing was
 * kept. A sale is credited at what was agreed when it was paid, never at a share accepted since. A share kept from
 * before shareFrom was recorded is in force throughout. Paid before two changes: UnknownReplyError, and it waits.
 */
function shareAt(
  partner: Pick<Affiliate, "share" | "shareFrom" | "shareBefore">,
  atSeconds: number,
  lines: readonly { product: string }[],
): PartnerShare | null {
  if (partner.shareFrom === undefined || atSeconds > partner.shareFrom) return partner.share;
  if (atSeconds === partner.shareFrom) {
    // A charge and an acceptance in the same second cannot be ordered from these timestamps.
    const before = partner.shareBefore;
    if (!before || before.from === atSeconds || lines.some(({ product }) =>
      shareOn(before.share, product, atSeconds) !== shareOn(partner.share, product, atSeconds)
    )) {
      throw new UnknownReplyError("the order of a payment and a partner's share change");
    }
    return partner.share;
  }
  // Paid before the share in force began: the one before it, when that one had begun (option c1).
  const before = partner.shareBefore;
  if (!before) return null;
  if (before.from === undefined || atSeconds > before.from) return before.share;
  // Paid before two changes: what was agreed then is not kept, so it is not known (rule 24), never guessed or zero.
  throw new UnknownReplyError("the share a partner held when a sale was paid");
}

/**
 * When the buyer paid, for a partner's end (630 [HN6](39)): the time of the payment's settled charge
 * (`payment_intent.latest_charge`, expanded by the sweep), succeeded and paid. Neither the intent's own `created` (made
 * before the buyer pays) nor the checkout's opening is a payment time (Codex G on #1924): without a settled charge's
 * time this is null, not known. A sale's own `at` stays the checkout's, as it always was.
 */
function paidAtOf(session: SessionLike): number | null {
  const intent = session.payment_intent && typeof session.payment_intent === "object" ? (session.payment_intent as { latest_charge?: unknown }) : null;
  const charge = intent?.latest_charge && typeof intent.latest_charge === "object" ? (intent.latest_charge as { status?: unknown; paid?: unknown; balance_transaction?: unknown }) : null;
  if (!charge || charge.status !== "succeeded" || charge.paid !== true) return null;
  // The settlement is the charge's balance transaction, made when the charge succeeds; the charge object's own
  // `created` comes first for a payment that settles later (Codex T on #1924).
  const settled = charge.balance_transaction && typeof charge.balance_transaction === "object" ? (charge.balance_transaction as { created?: unknown }).created : undefined;
  return typeof settled === "number" && Number.isSafeInteger(settled) && settled > 0 ? settled : null;
}

/** A Stripe time in whole seconds, or null when it is missing or not one. */
const exactSeconds = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null);

/**
 * The time a partner's dated end is compared with (Codex G on #1924): the settled charge's (paidAtOf). Without it, a
 * partner whose share of any of the order's products ends after the checkout opened may have been paid for after the
 * end, so the sale is not known: UnknownReplyError, and the sweep leaves it for the next run (failOrder), never
 * credited on the checkout's time. A checkout opened after every such end was paid after it too, so the checkout's
 * time serves.
 */
async function paidForPartners(store: Store, session: SessionLike, opened: number | null, fallback: number, base: number, products: string[], partners?: Affiliate[]): Promise<number> {
  const proven = paidAtOf(session);
  if (proven !== null) return proven;
  // A store with no partners' records (notePartners writes none) has no end to wait on.
  if (base > 0 && products.length && store.statsId && isRedisConfigured()) {
    const listed = partners ?? (await listPartners(store));
    // A checkout with no exact opening time is never taken as opened after an end (Codex G on #1924). Every product of
    // the order counts, the lines added at checkout too (orderLines), not only its main one (Codex G on #1924, point 1).
    // A share that came into force after the checkout opened (shareFrom) is the same doubt from the other side: paid
    // before it or after it is not known (Codex G's point 3 on #1924).
    const straddles = listed.some(
      (a) =>
        a.status === "approved" &&
        a.share !== null &&
        [a.share, a.shareBefore?.share ?? null].some((held) => held !== null && held.products.some((p) => products.includes(p))) &&
        [a.share.until, a.shareFrom].some((moment) => moment !== undefined && (opened === null || opened < moment)),
    );
    if (straddles) throw new UnknownReplyError("when a sale near a partner's end was paid");
  }
  return opened ?? fallback;
}

/**
 * The lines of an order that holds products added at checkout or a cart: each added product at what it was
 * charged (`<bump>_cents`, bumpCents) and the order's own product at the rest of the subtotal (`amount_subtotal`,
 * before codes, shipping and tax, so what a code took off is shared the same way; the shipping is taken out first,
 * shippingOf). Undefined for an order of one product. A subtotal that is not whole cents, or added prices above it, throw UnknownReplyError.
 */
function orderLines(meta: Record<string, string>, subtotal: unknown): { product: string; cents: number }[] | undefined {
  const added = bumpsFromMeta(meta);
  if (!added.length) return undefined;
  if (typeof subtotal !== "number" || !Number.isSafeInteger(subtotal) || subtotal < 0) throw new UnknownReplyError("an order's subtotal");
  const lines = added.map(({ key, id }) => ({ product: id, cents: bumpCents(meta[`${key}_cents`]) }));
  const own = subtotal - lines.reduce((sum, line) => sum + line.cents, 0);
  if (own < 0) throw new UnknownReplyError("the lines of an order");
  return [{ product: meta.product ?? "", cents: own }, ...lines];
}

/**
 * The shipping an order paid (`total_details.amount_shipping`), one flat amount for the order (lib/store-checkout.ts,
 * lib/cart-shipping.ts): whole cents from 0, never above `base`, what was paid before tax. Stripe sends it on every
 * checkout session, as a number or null; null is no shipping only on an order no shipping was asked for (no
 * `metadata[ship]`, which every checkout that sends a shipping rate sets). Anything else, missing included, and null
 * on a shipped order, throws UnknownReplyError: never read as no shipping, which would share it among the lines.
 */
function shippingOf(details: SessionLike["total_details"], base: number, shipped: boolean): number {
  const shipping = details && typeof details === "object" ? details.amount_shipping : undefined;
  if (shipping === null && !shipped) return 0;
  if (typeof shipping !== "number" || !Number.isSafeInteger(shipping) || shipping < 0 || shipping > base) throw new UnknownReplyError("an order's shipping");
  return shipping;
}

/**
 * The record of `id` for noteSession's code, bond and contact steps, or null for no id. One whose status is not
 * approved leaves the sale to the next step, as a removed first click does (attributedAffiliate). Read exactly
 * (rule 24; Claude 6 on #4413): null only when Redis confirms there is no record. An unreadable one throws, so the
 * sweep keeps the order and reads it again, and the sale never passes to the next step on an unknown answer, which
 * would credit the wrong affiliate for good (the credit is written once).
 */
async function approvedOf(store: Store, id: string): Promise<Affiliate | null> {
  if (!id || !store.statsId || !isRedisConfigured() || !AFFILIATE_ID_PATTERN.test(id)) return null;
  return readAffiliateExact(store, id);
}

/**
 * A paid order whose payment does not read is never written for good (HSETNX) with no payment: no refund or dispute
 * could ever meet it, so its commission would stand on money given back (AFF-E2E-3). Only a checkout Stripe says
 * took no payment (payment_intent null, nothing charged) has none. Throws UnknownReplyError, and the sweep keeps the
 * order for its next run (failOrder).
 */
function paymentRead(raw: unknown, pi: string, total: number): void {
  if (!pi && !(raw === null && total === 0)) throw new UnknownReplyError("an order's payment");
}

/**
 * Writes down a settled checkout that came through an affiliate's link.
 * Anything else is left alone, so it is safe to call on every checkout.
 *
 * `owners` is the store's given-away discount codes (lib/affiliate-codes.ts),
 * passed in by a caller looking at many orders so they are read once. Left
 * out, they are read here. An order with no affiliate in its metadata is
 * credited from the code typed into it, if that code was given to somebody —
 * which is how a sale made on a podcast or from a stage earns anything at all.
 */
export async function noteSession(
  store: Store,
  session: SessionLike,
  owners?: Map<string, string>,
  partners?: Affiliate[],
): Promise<void> {
  const meta = session.metadata ?? {};
  if (typeof session.id !== "string") return;
  if (session.mode !== undefined && session.mode !== "payment") return;
  if (!isSettled(session)) return;
  const handles = saleHandles(store);
  if (!handles.has(meta.store ?? "")) return;

  // Read before anything is written (rule 24): never set down at $0, untaxed or in dollars for good (paidOrder).
  const { total, tax, currency } = paidOrder(session);
  const pi =
    typeof session.payment_intent === "string"
      ? session.payment_intent
      : session.payment_intent && typeof session.payment_intent === "object" && typeof (session.payment_intent as { id?: unknown }).id === "string"
        ? ((session.payment_intent as { id: string }).id)
        : "";
  paymentRead(session.payment_intent, pi, total);
  const buyer = typeof session.customer_details?.email === "string" ? session.customer_details.email : "";
  const base = total - tax;
  const opened = exactSeconds(session.created);
  const at = opened ?? Math.floor(Date.now() / 1000);
  const orderProducts = [meta.product ?? "", ...bumpsFromMeta(meta).map((b) => b.id)].filter(Boolean);

  // Partners first, and whatever happens next. A partner shares in the
  // product, so how the buyer arrived is beside the point — and this is the
  // one part that has to run for a sale no affiliate brought at all, which is
  // most of them (lib/partner-share.ts).
  // On an order of several lines, each partner earns on the lines of their own products (orderLines), the shipping
  // taken out first (shippingOf); a line or a shipping amount that does not read writes no partner's share for the
  // order, never a guessed base. A partner step that failed is thrown
  // once the affiliate's step is done (`settle`), so the sweep keeps the order for its next run (lib/checkout-sweep.ts,
  // failOrder) instead of losing the share; both writes are once per order (HSETNX), so the next run adds nothing twice.
  let partnerFailure: { error: unknown } | null = null;
  const settle = (): void => {
    if (partnerFailure) throw partnerFailure.error;
  };
  try {
    const paidAt = await paidForPartners(store, session, opened, at, base, orderProducts, partners);
    const lines = orderLines(meta, session.amount_subtotal);
    const shipping = lines ? shippingOf(session.total_details, base, meta.ship === "yes") : undefined;
    await notePartners(
      store,
      { ref: session.id, pi, at: paidAt, product: meta.product ?? "", title: meta.title ?? "", base, total, currency, buyer, lines, shipping },
      partners,
    );
  } catch (error) {
    console.error("noting a partner's share failed; the order waits for the next run", error);
    partnerFailure = { error };
  }

  // Then the affiliate. The click first: a buyer who followed a link and then
  // typed a code they saw elsewhere still belongs to the affiliate whose link
  // they followed.
  let aff = meta.via ?? "";
  let own: number | null = null;
  // How the sale found its affiliate, which the creator's book and the
  // affiliate's own page both say out loud.
  let how: Credit = "click";
  if (!AFFILIATE_ID_PATTERN.test(aff)) {
    if (meta[VIA_PENDING_META] !== undefined) return; // a pending click: notePendingLinks decides
    if (!affiliatesOn(store)) return settle(); // off, as in the sweep
    // Then the code the buyer typed, which is the only trace a sale made on a
    // podcast or from a stage leaves at all (lib/affiliate-codes.ts). Read only
    // for a sale that carries a code: a sale with none never waits on that read.
    const given = promoCodesOn(session).length ? (owners ?? (await codeOwners(store))) : new Map<string, string>();
    let found = affiliateForCodes(session, given);
    let who = await approvedOf(store, found);
    how = "code";
    // And last, the buyer themselves: somebody who was credited to an
    // affiliate once and whose creator asked for them to stay credited
    // (lib/affiliate-bond.ts). No cookie, no window, any device.
    if (who?.status !== "approved" && buyer) {
      found = await bondFor(store, buyer);
      who = await approvedOf(store, found);
      how = "buyer";
    }
    // Then the affiliate who brought this buyer as a confirmed lead, where the
    // creator asked for that (lib/affiliate-leads.ts contactFor). Read lazily:
    // that file reads this one.
    if (who?.status !== "approved" && buyer && creditsContacts(store.affiliates)) {
      const { contactFor } = await import("@/lib/affiliate-leads");
      // Only a lead confirmed before this checkout was opened, and never the
      // lead this very checkout made (a paid booking is one): a sale written
      // down again later must not reach back to a lead that came after it.
      found = await contactFor(store, buyer, at, session.id);
      who = await approvedOf(store, found);
      how = "contact";
    }
    // A code, a bond or a contact only ever credits somebody the creator approves today.
    // An affiliate they declined or removed keeps their record — it is
    // history — and earns nothing more through either.
    if (!found) return settle();
    if (who?.status !== "approved") return settle();
    aff = found;
    own = who.rate;
  }
  // Through a link, the shares were worked out and written onto the order when
  // the buyer started paying, and those are the ones that stand — the creator
  // changing a share afterwards does not reach back into a sale already made.
  // Through a code there was no such moment, because nothing knew an affiliate
  // was involved until the code was typed, so the shares are the ones the
  // programme holds now. The affiliate's page says which of the two it was.
  // A share that does not read is not 0% (rule 24): linkShare throws before anything is written, so a sale is never
  // set down at 0% for good (HSETNX); the sweep keeps the order for its next run and the commission waits, unpaid.
  let rate = how === "click" ? linkShare(meta.via_rate) : commissionRate(store.affiliates, meta.product ?? "", own);
  // Each product ticked at checkout earns its own product's share, none when
  // the creator left that product out: the one rate kept for the sale is the
  // shares together, each weighed by its part of the whole.
  const subtotal = typeof session.amount_subtotal === "number" ? session.amount_subtotal : 0;
  if (subtotal > 0 && base > 0) {
    let blended = 0;
    let taken = 0;
    for (const { key, id } of bumpsFromMeta(meta)) {
      // Each product ticked carries what it was charged and, through a link, its own share, written beside it by
      // every writer (lib/store-checkout.ts, lib/cart-checkout.ts). One that does not read is not skipped, which
      // would weigh its part at the front share and set that down for good (HSETNX): it throws before anything is
      // written, as via_rate does (linkShare), and the commission waits (Claude 5, pre-review of round 30).
      const cents = bumpCents(meta[`${key}_cents`]);
      const share = how === "click" ? linkShare(meta[`${key}_rate`]) : commissionRate(store.affiliates, id, own);
      // A free product has no part of the order to weigh.
      if (cents === 0) continue;
      const part = Math.min(1 - taken, cents / subtotal);
      blended += share * part;
      taken += part;
    }
    if (taken > 0) rate = Math.round((rate * (1 - taken) + blended) * 100) / 100;
  }
  await writeReferral(store, {
    ref: session.id,
    pi,
    aff,
    at,
    product: meta.product ?? "",
    title: (meta.title ?? "").slice(0, 200),
    base,
    total,
    currency,
    rate,
    self: await isSelf(store, aff, buyer),
    promotion: affiliatePromotionFrom(meta) ?? undefined,
    how,
  }, buyer);

  // And the buyer stays with them, where the creator asked for that. Written
  // after the sale, so a bond that fails costs a future commission rather than
  // one already earned (lib/affiliate-bond.ts).
  if (buyer) {
    await rememberBuyer(store, buyer, aff, store.affiliates.rule, at).catch((error) =>
      console.error("remembering an affiliate's buyer failed", error),
    );
  }
  settle();
}

/** Writes down a paid offer after paying that follows an affiliate's sale. */
export async function noteCharge(store: Store, pi: Record<string, unknown>): Promise<void> {
  const meta = (pi.metadata ?? {}) as Record<string, string>;
  if (pi.status !== "succeeded" || typeof pi.id !== "string") return;
  // Read before anything is written (rule 24): never a $0 or a dollars sale set down for good (paidCents).
  const amount = paidCents(pi.amount, "a paid offer's amount");
  const currency = paidCurrency(pi.currency, "a paid offer's money");
  const buyer = typeof pi.receipt_email === "string" ? pi.receipt_email : "";
  const made = exactSeconds(pi.created);
  const at = made ?? Math.floor(Date.now() / 1000);
  // A partner's dated end is compared with when the offer was paid: its settled charge's time, never the intent's own
  // `created` (made before the charge) nor the clock (Codex G on #1924, point 2). Without it, near an end, the offer
  // is unknown and thrown, so the five-minute job reads its payment again with the charge (lib/upsell.ts creditAgain).
  // The partners are read once, for both the end's check and the shares, and only when that check needs them.
  const paid = { payment_intent: pi } as SessionLike;
  // A partner shares in the product whether or not an affiliate's link was
  // involved, and an offer taken after paying is a sale of a product. A partner step that fails is thrown once the
  // affiliate's step is done, so the job credits the offer again (creditCharge); both writes are once (HSETNX).
  let partnerFailure: { error: unknown } | null = null;
  try {
    const partners = paidAtOf(paid) === null && amount > 0 && meta.product && store.statsId && isRedisConfigured() ? await listPartners(store) : undefined;
    const paidAt = await paidForPartners(store, paid, made, at, amount, meta.product ? [meta.product] : [], partners);
    await notePartners(store, {
      ref: pi.id,
      pi: pi.id,
      at: paidAt,
      product: meta.product ?? "",
      title: `${(meta.title ?? "").slice(0, 180)} (added after paying)`,
      // A one-click charge never carries tax: the whole amount is the base.
      base: amount,
      total: amount,
      currency,
      buyer,
    }, partners);
  } catch (error) {
    console.error("noting a partner's share failed; the offer is credited again by the job", error);
    partnerFailure = { error };
  }
  const settle = (): void => {
    if (partnerFailure) throw partnerFailure.error;
  };

  // An offer on an order whose link was pending follows that order once it is credited (owner's decision 6).
  // A partner's step that failed above is rethrown here too (settle), so the job credits the offer again (Claude 4 on #3485).
  if (!AFFILIATE_ID_PATTERN.test(meta.via ?? "") && meta.kind === "upsell" && typeof meta.parent === "string") {
    await notePendingOffer(store, pi, meta.parent);
    return settle();
  }
  const aff = meta.via ?? "";
  if (!AFFILIATE_ID_PATTERN.test(aff)) return settle();
  // Read before anything is written: a share that does not read throws, and no 0% sale is set down (linkShare).
  const rate = linkShare(meta.via_rate);
  await writeReferral(store, {
    ref: pi.id,
    pi: pi.id,
    aff,
    at,
    product: meta.product ?? "",
    title: `${(meta.title ?? "").slice(0, 180)} (added after paying)`,
    // A one-click charge never carries tax: the whole amount is the base.
    base: amount,
    total: amount,
    currency,
    rate,
    self: await isSelf(store, aff, buyer),
    promotion: affiliatePromotionFrom(meta) ?? undefined,
    // An offer taken after paying follows the order it rides on, and that
    // order is only ever reached through a link.
    how: "click",
  }, buyer);
  settle();
}

// ---- The book ------------------------------------------------------------

export type LineStatus = "earned" | "partly refunded" | "refunded" | "own purchase" | "buyer not confirmed" | LeadStatus;

export type Line = Referral & {
  /** Given back to the buyer, in cents, as Stripe says today. */
  refunded: number;
  /** What it earns now, in cents. */
  commission: number;
  status: LineStatus;
  /** For a lead (how "lead"): which, what kind, whose address, and when it can be approved. */
  lead?: LeadView;
  /**
   * Its refunds could not be read: paid into another Stripe account than the store's (or while none is connected),
   * past OTHER_ACCOUNT_DAYS, and never read on its own account before (readBook's refund mark). What it earns is not
   * known, so it is never payable (Row.payable leaves it out), while the rest of the book still is.
   */
  unchecked?: true;
  /**
   * 1 while this line waits for its buyer to be confirmed, whatever else happened to it (a partial refund too): it is
   * counted as waiting, never payable, and listed for the creator to approve.
   */
  unconfirmed?: 1;
};

/** A lead as the book shows it (lib/affiliate-lead-rules.ts). The address is masked on an affiliate's own page. */
export type LeadView = { id: string; kind: LeadKind; email: string; readyAt: number; why: LeadReason | "" };

/** A lead as one line of the book, beside the sales: its fixed amount, never a share. */
export function leadLine(settled: SettledLead): Line {
  const { lead } = settled;
  return {
    ref: `lead:${lead.id}`,
    pi: lead.pi,
    aff: lead.aff,
    at: lead.at,
    product: lead.kind === "signup" ? "" : lead.kind === "free" ? lead.ref : "",
    title: lead.title,
    base: 0,
    total: 0,
    currency: lead.currency,
    rate: 0,
    self: false,
    how: "lead",
    refunded: 0,
    commission: settled.commission,
    status: settled.status,
    lead: { id: lead.id, kind: lead.kind, email: lead.email, readyAt: settled.readyAt, why: lead.why },
  };
}

export type Row = {
  affiliate: Affiliate;
  clicks: number;
  /** Sales that still earn something. */
  sales: number;
  earned: number;
  paid: number;
  /** earned - paid; below zero when refunds came after a payout. */
  owed: number;
  /**
   * Of what is owed, the part still inside the creator's wait, and so not in
   * a batch yet. Never below zero. It is 0 for every store that set no wait,
   * which is what every store did before there was one.
   */
  waiting: number;
  /**
   * What can be paid today: owed less what is still waiting, floored at what
   * is owed so a payout made ahead of time is not counted twice. Below zero
   * when refunds landed after a payout, exactly as `owed` is.
   */
  payable: number;
  /**
   * Of what is owed, the part held for the creator to look at (`flags` says
   * why): left out of `payable`, and so of every payment, until they release
   * it. 0 for anybody not held.
   */
  held: number;
  /** Why it is held: a click from a paid search ad, or an address another affiliate shares. */
  flags: HoldFlag[];
  /** Clicks that came from a paid search ad. */
  paidClicks: number;
};

export type HoldFlag = "paid-search" | "same-address";

export type Book = {
  rows: Row[];
  lines: Line[];
  /** `sent` when PayPal sent it (paidThroughPayPal): never undone, so the studio shows it without Undo (#4606). */
  payouts: (Payout & { sent?: boolean })[];
  /**
   * What the rows' totals are in: the store's currency. Sales and payouts in
   * another one — from before the store changed its currency — are listed
   * with their own currency and left out of the totals, because adding euros
   * to dollars gives a number that means nothing.
   */
  currency: string;
  /** How many sales and payouts are in another currency, and so not in the totals. */
  elsewhere: number;
  /** How many sales wait for their second tier because their buyer was not confirmed (buyerUnknown): a count, no person. */
  unconfirmed?: number;
  /** False when Stripe could not be asked about refunds and disputes, or not all of them. */
  refundsChecked: boolean;
  /** False when the invoices of memberships and plans could not all be read. */
  invoicesChecked: boolean;
  /**
   * Paid membership and plan invoices read whole that could not be linked to
   * one payment intent (paid in parts, by a charge or a payment record, or none
   * paid listed, its payments read to the end): left out of the book,
   * no commission on them, and reading again does not change that. Absent
   * means none (an affiliate's own slice of a kept book).
   */
  unlinkedInvoices?: number;
  /**
   * True when the invoices were not all read because the store has more paid membership and plan invoices than the
   * book can keep between readings (INVOICES_KEPT_MAX_LINES or INVOICES_KEPT_MAX_BYTES): reloading does not help, so
   * the creator is told so, not "try again in a moment" (review of #3378 by Claude 2, MEDIUM). Only with
   * invoicesChecked false; absent means false.
   */
  invoicesPastCeiling?: boolean;
};

/** A Stripe reply not in its exact shape: an UnknownReplyError, with Stripe named in what is logged. */
class UnknownStripeReplyError extends UnknownReplyError {
  constructor(what: string) {
    super(what);
    this.message = `Stripe gave ${what} in an unknown shape`;
  }
}

/**
 * One page of a Stripe list as Stripe gave it (CX-123 rule 24, found reviewing #3048), the same reading as
 * lib/checkout-sweep.ts and lib/winback-send.ts: `data` a list of objects, `has_more` a yes or no, and when there is
 * more, the last row's id to go on from (`next`, null when the list is whole). Anything else throws, so a page that
 * cannot be read is never "the whole list, and nothing on it", and the affiliate book says invoicesChecked false.
 */
function stripePage(listed: { object?: unknown; data?: unknown; has_more?: unknown }, what: string): { rows: Record<string, unknown>[]; next: string | null } {
  // A list says it is one (object "list"): a page without it is not "the whole list".
  if (listed.object !== "list" || !Array.isArray(listed.data) || typeof listed.has_more !== "boolean") throw new UnknownStripeReplyError(what);
  const rows = listed.data as unknown[];
  if (!rows.every((row) => row !== null && typeof row === "object" && !Array.isArray(row))) throw new UnknownStripeReplyError(what);
  if (!listed.has_more) return { rows: rows as Record<string, unknown>[], next: null };
  const last = (rows.at(-1) as Record<string, unknown> | undefined)?.id;
  if (typeof last !== "string" || !last) throw new UnknownStripeReplyError(`${what} with no last one to go on from`);
  return { rows: rows as Record<string, unknown>[], next: last };
}

/** An amount in cents Stripe gave: a whole number, never below zero; null for anything else. */
function knownCents(raw: unknown): number | null {
  return typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0 ? raw : null;
}

/** The statuses Stripe gives an invoice payment (API 2026-08-26.dahlia). */
const INVOICE_PAYMENT_STATES = new Set(["open", "paid", "canceled"]);
/** The kinds of payment an invoice payment names that are not a payment intent: a refund could not be matched to them. */
const UNLINKED_PAYMENT_TYPES = new Set(["charge", "payment_record"]);
/** An invoice read whole that has no one payment intent to link it to (invoiceIntentOf). */
const UNLINKED = "unlinked" as const;

/**
 * How many more pages of one invoice's payments are read past the page the invoice gives (GET /v1/invoice_payments,
 * a hundred a page), and only within the invoice pages the book already waits on (INVOICE_PAGES: recurringReferrals
 * shares them), so BOOK_STRIPE_PAGES, and what a reading of the book costs, do not move. An invoice whose payments
 * are not read whole within them is not known (invoicesChecked false), never "unlinked".
 */
export const INVOICE_PAYMENT_PAGES = 3;

/** What an invoice's payments read so far say: the payment intents paid, and whether a paid one is not a payment intent. */
type PaymentTally = { intents: Set<string>; unlinked: boolean };

/**
 * Adds one page of an invoice's payments to `tally`. False when a row does not read: not an invoice payment with a
 * status Stripe gives one, a paid row naming a payment intent with no id, or a kind of payment not known. Open and
 * canceled attempts are passed over.
 */
function tallyPayments(rows: readonly unknown[], tally: PaymentTally): boolean {
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return false;
    const { status, payment } = row as { status?: unknown; payment?: unknown };
    if (typeof status !== "string" || !INVOICE_PAYMENT_STATES.has(status)) return false;
    if (status !== "paid") continue;
    if (!payment || typeof payment !== "object" || Array.isArray(payment)) return false;
    const { type, payment_intent: raw } = payment as { type?: unknown; payment_intent?: unknown };
    if (typeof type === "string" && UNLINKED_PAYMENT_TYPES.has(type)) {
      tally.unlinked = true;
      continue;
    }
    if (type !== undefined && type !== "payment_intent") return false;
    const id = typeof raw === "string" ? raw : raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as { id?: unknown }).id : undefined;
    if (typeof id !== "string" || !id) return false;
    tally.intents.add(id);
  }
  return true;
}

/**
 * The one payment intent a paid invoice was paid by, from its expanded `payments` list (API 2026-08-26.dahlia) and,
 * when that list says there is more (has_more true), the rest of it from GET /v1/invoice_payments?invoice=…, followed
 * with starting_after from the last payment read, up to INVOICE_PAYMENT_PAGES pages and only while the book's shared
 * `budget` of Stripe pages and its `deadline` (stripeWait) allow: the paid one can be past ten failed or canceled
 * attempts (third money pre-review of claude5/affiliate-refund-list-exact2).
 *
 * null when the list is not known whole: it cannot be read (not a list, `has_more` not a yes or no, a row that does not
 * read: tallyPayments), a page asked for does not read as a list of this invoice's payments, the call fails, there is
 * more with no last id to go on from, or the ceiling, the budget or the deadline comes first. The book is then not
 * whole, and the next reading tries again. UNLINKED when it reads whole and names no one payment intent: paid in parts
 * by two, by a charge or a payment record, or no paid payment at all; the payment its refund would name is not known,
 * so no commission is paid on it, and reading it again would give the same (recurringReferrals counts it apart). A list
 * already shown to be paid in parts or by a charge is UNLINKED without asking for the rest, which could not undo that.
 */
async function invoiceIntentOf(
  store: Store,
  invoice: string,
  payments: unknown,
  budget: { pages: number },
  deadline: number | undefined,
): Promise<string | typeof UNLINKED | null> {
  if (!payments || typeof payments !== "object" || Array.isArray(payments)) return null;
  const listed = payments as { data?: unknown; has_more?: unknown };
  if (!Array.isArray(listed.data) || typeof listed.has_more !== "boolean") return null;
  const tally: PaymentTally = { intents: new Set<string>(), unlinked: false };
  if (!tallyPayments(listed.data as unknown[], tally)) return null;
  let more = listed.has_more;
  let last = (listed.data.at(-1) as { id?: unknown } | undefined)?.id;
  for (let page = 0; more; page += 1) {
    if (tally.unlinked || tally.intents.size > 1) return UNLINKED;
    if (typeof last !== "string" || !last) return null;
    if (page >= INVOICE_PAYMENT_PAGES || budget.pages < 1) return null;
    const wait = stripeWait(deadline);
    if (wait === null) return null;
    budget.pages -= 1;
    let read: StripePage;
    try {
      const reply: unknown = await onAccount(
        "GET",
        store.stripeAccountId as string,
        `/invoice_payments?${new URLSearchParams({ invoice, limit: "100", starting_after: last })}`,
        undefined,
        AFF_SUB_STRIPE_VERSION,
        undefined,
        wait,
      );
      if (!plainObject(reply) || ownField(reply, "object") !== "list") return null;
      // Every row an invoice payment of this invoice, with its id: a row of another invoice proves nothing of this one.
      read = readStripePage(reply, (row) => {
        const of = ownField(row, "invoice");
        const named = typeof of === "string" ? of : plainObject(of) ? ownField(of, "id") : undefined;
        return ownField(row, "object") === "invoice_payment" && named === invoice;
      });
    } catch (error) {
      console.error("reading the rest of an invoice's payments for the affiliate book failed", store.handle, error);
      return null;
    }
    if (read.unreadable || !tallyPayments(read.rows, tally)) return null;
    more = read.hasMore;
    last = read.lastId ?? undefined;
  }
  return !tally.unlinked && tally.intents.size === 1 ? [...tally.intents][0] : UNLINKED;
}

/** An invoice's tax in cents, from `total_taxes` (a list of amounts); null when it cannot be read. */
function invoiceTaxOf(raw: unknown): number | null {
  if (!Array.isArray(raw)) return null;
  let sum = 0;
  for (const tax of raw as unknown[]) {
    const cents = tax && typeof tax === "object" ? knownCents((tax as { amount?: unknown }).amount) : null;
    if (cents === null) return null;
    sum += cents;
  }
  return sum;
}

/**
 * Adds one refund or dispute Stripe listed to what was taken back from its
 * payment, in that payment's cents. False when the row cannot be counted
 * exactly — no id, an amount that is not a whole number of cents, no
 * currency, or a currency other than the sale's (`currencyOf`, by payment;
 * cents of another currency added to the sale's mean nothing) — and the
 * reading is then not complete: a refund that cannot be counted is never
 * counted as nothing, so no commission is paid on it (rule 24). The same id
 * listed twice counts once.
 */
function takenBack(
  byIntent: Map<string, number>,
  seen: Set<string>,
  row: Record<string, unknown>,
  pi: string,
  currencyOf: ReadonlyMap<string, string>,
): boolean {
  const { id, amount, currency } = row;
  if (typeof id !== "string" || !id) return false;
  if (typeof amount !== "number" || !Number.isSafeInteger(amount) || amount < 0) return false;
  if (typeof currency !== "string" || !currency) return false;
  const sale = currencyOf.get(pi);
  if (sale !== undefined && sale.toLowerCase() !== currency.toLowerCase()) return false;
  if (seen.has(id)) return true;
  seen.add(id);
  byIntent.set(pi, (byIntent.get(pi) ?? 0) + amount);
  return true;
}

/**
 * Every status Stripe gives a refund and a dispute (the Refund and Dispute
 * objects in Stripe's API reference; the same sets lib/refunds.ts reads,
 * CX-123). A row whose status is not one of them proves nothing, so the
 * reading is not complete (rule 24): it is never "not refunded".
 */
const REFUND_STATES = new Set(["pending", "requires_action", "succeeded", "failed", "canceled"]);
const DISPUTE_STATES = new Set(["warning_needs_response", "warning_under_review", "warning_closed", "needs_response", "under_review", "won", "lost", "prevented", "charge_refunded"]);
/**
 * The refund states that give the money back: made, whether it has left the
 * balance yet (pending) or waits on the buyer (requires_action, as
 * lib/plan-refund-write.ts and lib/refund-reserve-rules.ts read it). Failed
 * and canceled are the only states that give nothing back.
 */
const REFUND_TAKES = new Set(["pending", "requires_action", "succeeded"]);

/**
 * The payment a refund or dispute names: its id, as text or expanded; null
 * when it says it names none, by an explicit null (a charge made without a
 * PaymentIntent cannot be on the book, which is keyed by payment); undefined
 * when it does not read, and when the field is missing altogether: Stripe's
 * Refund and Dispute objects give it as a nullable field, so a row without it
 * says nothing (rule 24; Codex G's G97-LPI on #3189).
 */
function paymentOf(row: Record<string, unknown>): string | null | undefined {
  if (!hasOwnField(row, "payment_intent")) return undefined;
  const raw = ownField(row, "payment_intent");
  if (raw === null) return null;
  if (typeof raw === "string") return raw || undefined;
  if (!plainObject(raw)) return undefined;
  const id = ownField(raw, "id");
  return typeof id === "string" && id ? id : undefined;
}

/**
 * What one Stripe list took back, by payment, from the oldest sale on the
 * book on. Complete only when every page read as a list (`object` "list",
 * `data` a list, `has_more` true or false: readStripePage), every row as a
 * row of its kind with a status Stripe gives, every counted row's payment and
 * amount exactly (takenBack), and the last page said there was no more. A
 * page that says there is more without a readable last row, or a list still
 * not finished after `pages` pages, is not complete, never "nothing more".
 * For disputes, beside it, for the refund mark only (AFFILIATE_REFUND_MARK):
 * `settled`, what was taken in a state that never changes again
 * (DISPUTE_SETTLED), and `open`, every payment with a dispute that can still
 * change, so a mark never keeps a dispute that may yet be won as if it were
 * final. A dispute that can still change whose payment does not read leaves
 * the reading not complete.
 */
async function takenSince(
  store: Store,
  list: "refunds" | "disputes",
  pages: number,
  since: number,
  deadline: number | undefined,
  currencyOf: ReadonlyMap<string, string>,
): Promise<{ byIntent: Map<string, number>; settled: Map<string, number>; open: Set<string>; complete: boolean }> {
  const byIntent = new Map<string, number>();
  const settled = new Map<string, number>();
  const open = new Set<string>();
  const seen = new Set<string>();
  const seenSettled = new Set<string>();
  const incomplete = { byIntent, settled, open, complete: false };
  if (!store.stripeAccountId) return incomplete;
  const kind = list === "refunds" ? "refund" : "dispute";
  const states = list === "refunds" ? REFUND_STATES : DISPUTE_STATES;
  const takes: ReadonlySet<string> = list === "refunds" ? REFUND_TAKES : DISPUTE_TAKES;
  const legible = (row: Record<string, unknown>) => {
    const status = ownField(row, "status");
    return ownField(row, "object") === kind && typeof status === "string" && states.has(status);
  };
  let after = "";
  for (let page = 0; page < pages; page += 1) {
    const wait = stripeWait(deadline);
    if (wait === null) return incomplete;
    const listed: unknown = await onAccount(
      "GET",
      store.stripeAccountId,
      `/${list}?limit=100&created[gte]=${since}${after ? `&starting_after=${encodeURIComponent(after)}` : ""}`,
      undefined,
      undefined,
      undefined,
      wait,
    );
    if (!plainObject(listed) || ownField(listed, "object") !== "list") return incomplete;
    let read: StripePage;
    try {
      read = readStripePage(listed, legible);
    } catch (error) {
      if (error instanceof StripeListUnreadable) return incomplete;
      throw error;
    }
    if (read.unreadable > 0) return incomplete;
    for (const row of read.rows) {
      const status = row.status as string;
      const final = list === "disputes" && DISPUTE_SETTLED.has(status);
      if (list === "disputes" && !final) {
        const pi = paymentOf(row);
        if (pi === undefined) return incomplete;
        if (pi !== null) open.add(pi);
      }
      if (!takes.has(status)) continue;
      const pi = paymentOf(row);
      if (pi === undefined) return incomplete;
      if (pi !== null && !takenBack(byIntent, seen, row, pi, currencyOf)) return incomplete;
      if (pi !== null && final && !takenBack(settled, seenSettled, row, pi, currencyOf)) return incomplete;
    }
    if (!read.hasMore) return { byIntent, settled, open, complete: true };
    if (!read.lastId) return incomplete;
    after = read.lastId;
  }
  return incomplete;
}

/**
 * What has been refunded, by payment, on the creator's account, from the
 * oldest sale on the book on. Pending refunds, and refunds waiting on the
 * buyer, count: the creator already gave the money back.
 */
function refundsSince(
  store: Store,
  since: number,
  deadline: number | undefined,
  currencyOf: ReadonlyMap<string, string>,
): Promise<{ byIntent: Map<string, number>; complete: boolean }> {
  return takenSince(store, "refunds", REFUND_PAGES, since, deadline, currencyOf);
}

/**
 * What chargebacks have taken, by payment, on the creator's account, from the
 * oldest sale on the book on: the disputed amount of every dispute the bank
 * is holding or the buyer won (DISPUTE_TAKES). Read beside the refunds, so a
 * sale charged back earns its affiliate nothing, as a sale refunded does.
 * Beside it, for the refund mark only (AFFILIATE_REFUND_MARK): `settled`, what
 * was taken in a state that never changes again (DISPUTE_SETTLED), and `open`,
 * every payment with a dispute that can still change or whose state does not
 * read, so a mark never keeps a dispute that may yet be won as if it were final.
 */
export function disputesSince(
  store: Store,
  since: number,
  deadline: number | undefined,
  currencyOf: ReadonlyMap<string, string>,
): Promise<{ byIntent: Map<string, number>; settled: Map<string, number>; open: Set<string>; complete: boolean }> {
  return takenSince(store, "disputes", DISPUTE_PAGES, since, deadline, currencyOf);
}

/**
 * A refund read on the account a Stripe sale, a partner's share of it or a booked call's lead was paid into, kept on
 * its record, so it still counts once the creator moved to another account and it can no longer be read (readBook).
 * The mark is one field, `rf`: what was refunded then, plus what disputes took in a state that never changes again
 * (DISPUTE_SETTLED: lost, prevented), in cents, written in base 36 as a string
 * (REFUND_MARK_MAX_BYTES at the most, counted in an order's parts and a lead's room). The account it was read on is
 * the record's own `acct`, the account the line was paid into, written once with it and never changed: a mark is only
 * written while that `acct` is the store's account, into the same text, so it names exactly that account and can
 * never be taken for another one; a record without `acct` has no mark. Each record's field is written only over
 * exactly the text read (its SHA-1), with `rf` the larger of what was kept and what was read, so it only ever rises:
 * a record changed in between is left for the next reading. A dispute that can still change (an inquiry, one the bank
 * holds, one whose state does not read) is not kept: while one is open on the payment the record keeps no mark, and a
 * mark kept before it opened is taken off, so after a move the line is held (unchecked), never settled as if the
 * dispute were lost or as if it never came. Never on a line, a file, a kept book or a person's copy.
 */
export const AFFILIATE_REFUND_MARK = `-- marktmorgen:affiliate-refund-mark:v1
local n = 0
for i = 1, #ARGV, 3 do
  local cur = redis.call('HGET', KEYS[1], ARGV[i])
  if cur and redis.sha1hex(cur) == ARGV[i + 1] then
    redis.call('HSET', KEYS[1], ARGV[i], ARGV[i + 2])
    n = n + 1
  end
end
return n`;

type RefundMark = { rf: number; rfa: string };

/**
 * A record's kept refund (AFFILIATE_REFUND_MARK), read exactly: whole cents from 0 up in base 36 and the record's own
 * account (`acct`, a string that is not empty); else none.
 */
function refundMarkOf(raw: string): RefundMark | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    const rf = typeof value.rf === "string" ? readRefundMark(value.rf) : null;
    return rf !== null && typeof value.acct === "string" && value.acct !== "" ? { rf, rfa: value.acct } : null;
  } catch {
    return null;
  }
}

/** A sale without the account it was paid into (Referral.acct), which only readBook's check reads. */
function withoutAccount(referral: Referral): Referral {
  if (referral.acct === undefined) return referral;
  const line = { ...referral };
  delete line.acct;
  return line;
}

/**
 * A sale as it stands today, after any refund. `whole` is set for a partner's share of some lines of an order
 * (PartnerEarning.whole): a refund names no line, so it may be all on theirs, and they keep only what no reading of
 * it can take, the order's refunded part before tax off their base, never below 0; never a guessed line.
 */
export function settleLine(referral: Referral, refunded: number, whole?: number): Line {
  const back = Math.min(Math.max(0, refunded), referral.total);
  const keptOf = (base: number) => (referral.total > 0 ? Math.round((base * (referral.total - back)) / referral.total) : 0);
  const order = Math.min(whole ?? 0, referral.total);
  const kept = whole === undefined || back === 0 ? keptOf(referral.base) : Math.max(0, referral.base - (order - keptOf(order)));
  const status: LineStatus = referral.self
    ? "own purchase"
    : back >= referral.total && referral.total > 0
      ? "refunded"
      : back > 0
        ? "partly refunded"
        : "earned";
  // Its buyer not known (rule 30 on #3485): the affiliate's own commission waits whatever its refund status (unconfirmed),
  // out of what is paid automatically and out of a month's bonus count, until the job or the creator decides it.
  return { ...referral, refunded: back, commission: referral.self ? 0 : commissionOn(kept, referral.rate), status, ...(referral.selfUnknown && !referral.self ? { unconfirmed: 1 as const } : {}) };
}

/**
 * How big the program is, counted before it is read, so a reading that pays
 * for itself by its size (the API's affiliates, lib/api-read.ts) can take
 * what readBook will cost first: the seven records it reads whole, by their
 * entries, the PayPal refunds it reads one by one, the products it may read
 * and whether Stripe is connected. One pipeline of counts, nothing else. Null
 * when a count did not come back as one: unknown is never read as small.
 */
// Accepted race: between this count and readBook's HGETALL the records can grow for a few milliseconds and be
// read past what was paid for, bounded by how fast the store writes them.
export async function bookSizes(store: Store): Promise<BookSizes | null> {
  const stripe = Boolean(store.stripeAccountId);
  const products = productIds(store).length;
  if (!store.statsId || !isRedisConfigured()) return { kept: false, entries: 0, people: 0, leads: 0, paypalRefunds: 0, stripe, products };
  const id = store.statsId;
  const replies = await redisPipeline([
    ["HLEN", peopleKey(id)],
    ["HLEN", clicksKey(id)],
    ["HLEN", salesKey(id)],
    ["HLEN", payoutsKey(id)],
    ["HLEN", sharesKey(id)],
    ["HLEN", paidClicksKey(id)],
    ["HLEN", leadsKey(id)],
    ["ZCARD", paypalRefundedKey(id)],
  ]);
  const counts = replies.map((r) => (typeof r === "number" || (typeof r === "string" && /^\d{1,12}$/.test(r)) ? Number(r) : NaN));
  if (counts.length !== 8 || counts.some((n) => !Number.isSafeInteger(n) || n < 0)) return null;
  return {
    kept: true,
    entries: counts.slice(0, 7).reduce((a, b) => a + b, 0),
    people: counts[0],
    leads: counts[6],
    paypalRefunds: counts[7],
    stripe,
    products,
  };
}

/**
 * Everything the studio shows about the programme — and, filtered to one
 * person, what an affiliate sees: their clicks, the sales through their link
 * with what each earns after refunds, and what the creator says they paid.
 */
/**
 * How much the book would read, counted before it is read (4 November 2026,
 * lib/public-read-rules.ts): the fields of every hash readBook reads whole,
 * and the records it then reads one command each, PayPal's refunds and the
 * open bookings of the leads, at its caps. Eight commands whatever the size;
 * null when they cannot be counted, which reads nothing.
 */
export async function bookSize(store: Store): Promise<{ fields: number; rows: number } | null> {
  if (!store.statsId || !isRedisConfigured()) return { fields: 0, rows: 0 };
  const statsId = store.statsId;
  try {
    const replies = await redisPipeline([
      ["HLEN", peopleKey(statsId)],
      ["HLEN", clicksKey(statsId)],
      ["HLEN", salesKey(statsId)],
      ["HLEN", payoutsKey(statsId)],
      ["HLEN", sharesKey(statsId)],
      ["HLEN", paidClicksKey(statsId)],
      ["HLEN", leadsKey(statsId)],
      ["ZCARD", paypalRefundedKey(statsId)],
    ]);
    // Each count exactly (rule 24): null or a list is not 0 or a number, and one not known reads nothing.
    const counts = replies.map(countOf).filter((n): n is number => n !== null);
    if (replies.length !== 8 || counts.length !== 8) return null;
    const fields = counts.slice(0, 7).reduce((sum, n) => sum + n, 0);
    return { fields, rows: Math.min(counts[7], 500) + Math.min(counts[6], 200) };
  } catch {
    return null;
  }
}

/**
 * How long the next call to Stripe may wait before `deadline` (epoch
 * milliseconds): its full STRIPE_TIMEOUT_MS when there is none, what is left
 * otherwise, and null when less than a second is, so the read stops there
 * and what it read is incomplete.
 */
export function stripeWait(deadline: number | undefined, now = Date.now()): number | null {
  if (deadline === undefined) return STRIPE_TIMEOUT_MS;
  const left = deadline - now;
  return left < 1_000 ? null : Math.min(STRIPE_TIMEOUT_MS, Math.floor(left));
}

/**
 * One HGETALL of the commission book, read exactly (CX-123 rule 24; Claude 5's review of #2844): a list of strings
 * with an even count, as pairs, or UnknownReplyError. A reply missing, cut short or of another shape is never an
 * empty hash: read as one, a payment already made vanished from the book and was sent a second time.
 */
function bookPairs(reply: unknown, what: string): [string, string][] {
  const list = stringList(reply);
  if (!list || list.length % 2 !== 0) throw new UnknownReplyError(what);
  const out: [string, string][] = [];
  for (let i = 0; i < list.length; i += 2) out.push([list[i], list[i + 1]]);
  return out;
}

/**
 * Every record of one hash of the book, or UnknownReplyError: a record that does not read is never dropped. `seen`
 * is told the field and text each record was read from (main's refund marks, AFFILIATE_REFUND_MARK, keep them).
 */
function bookRecords<T>(reply: unknown, parse: (raw: string) => T | null, what: string, seen?: (record: T, field: string, raw: string) => void): T[] {
  return bookPairs(reply, what).map(([field, raw]) => {
    const record = parse(raw);
    if (record === null) throw new UnknownReplyError(what);
    seen?.(record, field, raw);
    return record;
  });
}

/** A hash of counts (HINCRBY): each a whole number as Redis writes it, or UnknownReplyError, never a zero. */
function bookCounts(reply: unknown, what: string): Map<string, number> {
  return new Map(
    bookPairs(reply, what).map(([id, raw]) => {
      if (!/^\d{1,15}$/.test(raw)) throw new UnknownReplyError(what);
      return [id, Number(raw)];
    }),
  );
}

/**
 * Keeps each refund read on its own account on its record (AFFILIATE_REFUND_MARK): the record's text with `rf` set, written only over exactly the text read, one script per hash, all in one pipeline. Only records whose
 * kept refund rises are sent, REFUND_MARKS_PER_READ at the most, so what a reading costs stays bounded: a kept refund
 * that rises first (one kept lower would be paid on after a move), then those never kept, newest first; the rest at
 * the next reading. A reading with none sends nothing.
 */
async function markRefunds(account: string, marks: { key: string; field: string; raw: string; rf: number | null; at: number; rises: boolean }[]): Promise<void> {
  if (!marks.length) return;
  const chosen = [...marks].sort((a, b) => Number(b.rises) - Number(a.rises) || b.at - a.at).slice(0, REFUND_MARKS_PER_READ);
  const byKey = new Map<string, (string | number)[]>();
  for (const m of chosen) {
    let next: string;
    try {
      const record = JSON.parse(m.raw) as Record<string, unknown>;
      // Only into a record that names this account as its own (the mark's account is its `acct`).
      if (record.acct !== account) continue;
      // `null` takes the mark off (a dispute that can still change opened since it was kept).
      if (m.rf === null) {
        const { rf: _taken, ...rest } = record;
        void _taken;
        next = JSON.stringify(rest);
      } else {
        if (!Number.isSafeInteger(m.rf) || m.rf < 0) continue;
        next = JSON.stringify({ ...record, rf: m.rf.toString(36) });
      }
    } catch {
      continue;
    }
    const script = byKey.get(m.key) ?? ["EVAL", AFFILIATE_REFUND_MARK, 1, m.key];
    script.push(m.field, createHash("sha1").update(m.raw).digest("hex"), next);
    byKey.set(m.key, script);
  }
  const commands = [...byKey.values()];
  if (commands.length) await redisPipeline(commands);
}

/**
 * The program's book, or one affiliate's (`only`). With `deadline` (epoch
 * milliseconds), Stripe is asked nothing past it, and what was not read is
 * marked incomplete (invoicesChecked, refundsChecked): the affiliate page's
 * refresh stops so (lib/affiliate-book-snapshot.ts, BOOK_READ_SECONDS).
 * With `titles: false`, a membership's or plan's payment is not named after its
 * product (its title is ""), and nothing is read for the names: for a reader
 * that prints no product, as the payout file (lib/affiliate-payouts.ts).
 */
export async function readBook(store: Store, only?: string, limits: { deadline?: number; titles?: boolean; keptPaid?: boolean; payoutUndo?: boolean } = {}): Promise<Book> {
  if (!store.statsId || !isRedisConfigured()) return { rows: [], lines: [], payouts: [], refundsChecked: true, invoicesChecked: true, unlinkedInvoices: 0, currency: store.currency, elsewhere: 0 };
  const statsId = store.statsId;
  // Read exactly, every reply and every record (rule 24): the book decides what is paid (payWithPayPal, the payday,
  // the payout file and "Mark as paid"), so a book that does not read whole throws, and nothing is paid on it.
  const replies = repliesFor(await redisPipeline([
    ["HGETALL", peopleKey(statsId)],
    ["HGETALL", clicksKey(statsId)],
    ["HGETALL", salesKey(statsId)],
    ["HGETALL", payoutsKey(statsId)],
    ["HGETALL", sharesKey(statsId)],
    ["HGETALL", paidClicksKey(statsId)],
    // Confirmed leads (lib/affiliate-leads.ts), all of them: the caps and the budget are counted across the program.
    ["HGETALL", leadsKey(statsId)],
  ]), 7);
  if (!replies) throw new UnknownReplyError("the affiliate book");
  const [people, clicks, sales, payouts, shares, paidClicks, leadsReply] = replies;
  // Everybody, for the checks that compare one affiliate with the others (an unreadable one could share an address).
  const everyone = bookRecords(people, parseAffiliate, "the affiliates in the book");
  const affiliates = everyone.filter((a) => !only || a.id === only);
  // Whose sales are read: one affiliate's own, and, for their second tier,
  // those of the people who joined through their invitation link.
  const recruits = new Set(everyone.filter((a) => only && a.by?.id === only).map((a) => a.id));
  const mine = (aff: string) => !only || aff === only || recruits.has(aff);
  const clickCount = bookCounts(clicks, "the affiliate clicks");
  // Paid-search clicks hold an affiliate's payment (holdFlags): a count not read is never a zero.
  const paidCount = bookCounts(paidClicks, "the affiliate paid-search clicks");
  // Where each kept sale, partner share and lead was read from, for its refund mark (AFFILIATE_REFUND_MARK).
  const origins = new Map<object, { key: string; field: string; raw: string; mark: RefundMark | null }>();
  const from = (key: string) => (record: object, field: string, raw: string) => origins.set(record, { key, field, raw, mark: refundMarkOf(raw) });
  const referrals = bookRecords(sales, parseReferral, "the sales in the book", from(salesKey(statsId))).filter((r) => mine(r.aff));
  // A partner's standing share of a sale reads as one more Referral, credited
  // "partner" (lib/partner-share.ts). Keeping the shape means the payouts, the
  // batches, the spreadsheet and the partner's own page all work unchanged,
  // and one sale can produce several of these alongside a commission.
  // A share of some lines of an order is settled against the whole order's base (settleLine), kept beside the line.
  const partOf = new Map<string, number>();
  const shareLines: Referral[] = bookRecords(shares, parsePartnerEarning, "the partner shares in the book", from(sharesKey(statsId)))
    .map((e) => {
      if (e.whole !== undefined) partOf.set(`${e.ref}:${e.aff}`, e.whole);
      const line: Referral = {
      ref: `${e.ref}:${e.aff}`,
      pi: e.pi,
      aff: e.aff,
      at: e.at,
      product: e.product,
      title: e.title,
      base: e.base,
      total: e.total,
      currency: e.currency,
      rate: e.percent,
      self: e.self,
      how: "partner" as const,
      ...(e.acct !== undefined ? { acct: e.acct } : {}),
      };
      const origin = origins.get(e);
      if (origin) origins.set(line, origin);
      return line;
    });
  const partnerLines = shareLines.filter((e) => !only || e.aff === only);
  // The other partners' shares are not shown on one affiliate's page, but they still count toward the cap their
  // second tier is held under (tierLines), so the page owes what the creator's book does. Settled without the account
  // they were paid into, as every line is (withoutAccount).
  const otherShares = only ? shareLines.filter((e) => e.aff !== only).map((r) => settleLine(withoutAccount(r), 0)) : [];
  // Each payout row read exactly as addPayout writes it (exactPayout): a row that does not read makes the book unknown,
  // never "not paid", so a payout already made is never shown as owed again (Revisor 1 on #3719).
  // A payout that does not read could be the one that paid this affiliate: never dropped, so never paid again.
  const paid = bookRecords(payouts, exactPayout, "the payouts in the book")
    .filter((p) => !only || p.aff === only)
    .sort((a, b) => (b.date || "").localeCompare(a.date || "") || b.at - a.at);

  // Each payment of a membership or plan sold through a link, read from its invoice.
  let invoicesChecked = true;
  let invoicesPastCeiling = false;
  let unlinkedInvoices = 0;
  let recurringLines: Referral[] = [];
  if (store.stripeAccountId && everyone.length) {
    try {
      // The invoices kept between readings are read and written back whole (BOOK_INVOICES_KEPT_BYTES each way). A
      // reading counted ahead says so (keptPaid: the API and MCP readers, bookWork; the affiliate's own page,
      // affiliatePageCost); any other takes KEPT_INVOICES_STUDIO_UNITS of the store's studio requests first, and one
      // that cannot reads no invoice: the book is then not checked, so nothing is paid from it (Claude 7's MEDIUM on #3378).
      if (!limits.keptPaid && !(await takeAllowance(store, "studio", KEPT_INVOICES_STUDIO_UNITS)).ok) {
        throw new Error("the kept invoices' studio requests could not be taken");
      }
      const read = await recurringReferrals(store, everyone, Math.min(...everyone.map((a) => Math.floor(a.appliedAt / 1000))) - 86_400, limits.deadline, limits.titles !== false);
      recurringLines = read.lines.filter((r) => mine(r.aff));
      invoicesChecked = read.complete;
      invoicesPastCeiling = !read.complete && read.pastCeiling;
      unlinkedInvoices = read.unlinked.filter((aff) => !only || aff === only).length;
    } catch (error) {
      console.error("reading invoices for the affiliate book failed", error);
      invoicesChecked = false;
    }
  }
  // A payment already written down as a sale (a membership's first payment credited when its pending link was
  // confirmed, lib/affiliates.ts creditFirstPayment) is never read again from its invoice: one line, never two.
  const written = new Set(referrals.map((r) => r.ref));
  const everything = [...referrals, ...partnerLines, ...recurringLines.filter((r) => !written.has(r.ref))];
  // All of them, read whole: the caps and the budget are counted across the program.
  const leads = bookRecords(leadsReply, parseLead, "the leads in the book", from(leadsKey(statsId)));
  // A booking's lead is reversed by a refund in full of its booking, read with the sales' refunds.
  const bookings = leads.filter((l) => l.kind === "booking" && l.pi);
  let refunds = new Map<string, number>();
  let refundsChecked = true;
  // Whether Stripe's refunds and disputes were both read in full on the store's account: only then is a mark written.
  let stripeRefundsRead = false;
  let stripeDisputesRead = false;
  // What a mark keeps (AFFILIATE_REFUND_MARK): Stripe's refunds, which only ever grow, and disputes taken in a state
  // that never changes again; a payment with a dispute that can still change is kept with no mark at all.
  let finalTaken = new Map<string, number>();
  let disputeOpen = new Set<string>();
  // Lines on another account past the window, never read on their own (held: not payable), by ref; and what was kept
  // of those that were (their refund mark), by the line or lead.
  const unchecked = new Set<string>();
  const kept = new Map<object, number>();
  if (everything.length || bookings.length) {
    const since = Math.min(...[...everything, ...bookings].map((r) => r.at));
    // Each payment's currency, so a refund or dispute in another one is never added to its cents.
    // Two records of one payment that disagree on it leave its currency
    // unknown ("", which no refund's currency equals): a refund on it then
    // holds the book, rather than one record deciding.
    const currencyOf = new Map<string, string>();
    for (const r of [...everything, ...bookings]) {
      if (!r.pi) continue;
      const currency = r.currency.toLowerCase();
      const was = currencyOf.get(r.pi);
      currencyOf.set(r.pi, was === undefined || was === currency ? currency : "");
    }
    try {
      const read = store.stripeAccountId ? await refundsSince(store, since, limits.deadline, currencyOf) : { byIntent: new Map<string, number>(), complete: true };
      refunds = read.byIntent;
      finalTaken = new Map(read.byIntent);
      refundsChecked = read.complete;
      stripeRefundsRead = Boolean(store.stripeAccountId) && read.complete;
      // PayPal's refunds in full (9 November 2026, pre-review of the PayPal partial refund and of its fix): the book's
      // lines are kept for good, so it asks about its own PayPal payments only, never lists the store's refunds since
      // its oldest line (a listing capped at PAYPAL_REFUNDS_READ that a busy store passes for good, P4 and the
      // pre-review's A). Two questions, both cut in slices of BOOK_KEPT_SLICE: the refunds kept for good
      // (lib/paypal-sales.ts, backKey, by payment), and the set's marks (refundedKey, by order), which a refund seen
      // before backKey existed, or one whose lasting record is being written again, has alone. A mark or a kept record
      // is a refund in full: the whole amount of the payment's lines, the sale's and each partner's share, once, with
      // no paid record needed. Lines of one payment that do not agree, or any reply not exactly one answer per name
      // (null, or text), leave what is owed unknown (refundsChecked), never a refund of nothing (rule 24).
      const paypalSales = new Map<string, { currency: string; total: number }[]>();
      // The order each PayPal payment on the book was paid by: a sale's line is "paypal:<order>", a partner's share of
      // it "paypal:<order>:<partner>" (an order id has no colon).
      const paypalOrders = new Map<string, string>();
      for (const r of everything) {
        if (!r.pi.startsWith("paypal:")) continue;
        paypalSales.set(r.pi, [...(paypalSales.get(r.pi) ?? []), { currency: r.currency.toLowerCase(), total: r.total }]);
        if (r.ref.startsWith("paypal:")) paypalOrders.set(r.ref.slice("paypal:".length).split(":")[0], r.pi);
      }
      const paypalSeen = new Set<string>();
      const refundedInFull = (pi: string) => {
        const sales = paypalSales.get(pi) ?? [];
        if (!sales.length || paypalSeen.has(pi)) return;
        if (sales.some((sale) => sale.currency !== sales[0].currency || sale.total !== sales[0].total)) {
          refundsChecked = false;
          return;
        }
        paypalSeen.add(pi);
        refunds.set(pi, (refunds.get(pi) ?? 0) + sales[0].total);
      };
      const pis = [...paypalSales.keys()];
      const orders = [...paypalOrders.keys()];
      if (pis.length) {
        const slices = <T,>(list: T[]) => Array.from({ length: Math.ceil(list.length / BOOK_KEPT_SLICE) }, (_, i) => list.slice(i * BOOK_KEPT_SLICE, (i + 1) * BOOK_KEPT_SLICE));
        const kept = slices(pis).map((names) => ["HMGET", paypalBackKey(statsId), ...names]);
        const marked = slices(orders).map((names) => ["ZMSCORE", paypalRefundedKey(statsId), ...names]);
        const replies = repliesFor(await redisPipeline([...kept, ...marked]), kept.length + marked.length);
        const answers = (from: number, commands: (string | number)[][]) => {
          const out: unknown[] = [];
          commands.forEach((command, i) => {
            const reply = replies?.[from + i];
            if (Array.isArray(reply) && reply.length === command.length - 2) out.push(...reply);
            else out.push(undefined);
          });
          return out;
        };
        const back = answers(0, kept);
        const seen = answers(kept.length, marked);
        const answer = (v: unknown) => v === null || typeof v === "string";
        if (!replies || back.length !== pis.length || seen.length !== orders.length || !back.every(answer) || !seen.every(answer)) refundsChecked = false;
        else {
          for (const [i, pi] of pis.entries()) if (back[i] !== null) refundedInFull(pi);
          for (const [i, order] of orders.entries()) if (seen[i] !== null) refundedInFull(paypalOrders.get(order) as string);
        }
      }
    } catch (error) {
      console.error("reading refunds for the affiliate book failed", error);
      refundsChecked = false;
    }
    // A chargeback takes the money back as a refund does (disputesSince).
    // Judged with the refunds: when either could not be read in full, what
    // is owed is not known (refundsChecked), and no payout is made on it.
    if (store.stripeAccountId) {
      try {
        const disputed = await disputesSince(store, since, limits.deadline, currencyOf);
        for (const [pi, cents] of disputed.byIntent) refunds.set(pi, (refunds.get(pi) ?? 0) + cents);
        for (const [pi, cents] of disputed.settled) finalTaken.set(pi, (finalTaken.get(pi) ?? 0) + cents);
        disputeOpen = disputed.open;
        refundsChecked = refundsChecked && disputed.complete;
        stripeDisputesRead = disputed.complete;
      } catch (error) {
        console.error("reading disputes for the affiliate book failed", error);
        refundsChecked = false;
      }
    }
    // Refunds and disputes are read on the account the store names now. A Stripe sale paid into another one (the
    // creator disconnected it or moved to a new one since), or any Stripe sale while none is connected, cannot be
    // judged there: what it earns is not known (refundsChecked), so no payout is made on a refund nobody read.
    // A booking's lead is reversed by its refund in the same way (settleLeads), so it is judged with the sales.
    // Only while a refund or a dispute can still come (OTHER_ACCOUNT_DAYS): a sale past it is settled for good, so one
    // old sale on a former account never holds every affiliate's payout for ever. A time that does not read is inside.
    const account = store.stripeAccountId;
    const cut = Math.floor(Date.now() / 1000) - OTHER_ACCOUNT_DAYS * 86_400;
    const open = (at: number) => !(Number.isFinite(at) && at > 0) || at >= cut;
    const unread = (r: { pi: string; acct?: string }) => r.pi !== "" && !r.pi.startsWith("paypal:") && (!account || (r.acct !== undefined && r.acct !== account));
    if (everything.some((r) => unread(r) && open(r.at)) || bookings.some((l) => unread(l) && (open(l.at) || open(Math.max(l.at, l.end))))) {
      refundsChecked = false;
    }
    // A line on another account uses the refund kept when it was last read on its own (AFFILIATE_REFUND_MARK). Past
    // the window, with that mark it is checked; without one, what it earns is not known: only that line is held, not
    // payable, never read as a refund of nothing, and the rest of the book stays payable.
    const markOf = (r: object & { acct?: string }) => {
      const mark = origins.get(r)?.mark;
      return mark && r.acct !== undefined && mark.rfa === r.acct ? mark : null;
    };
    for (const r of everything) {
      if (!unread(r)) continue;
      const mark = markOf(r);
      if (mark) kept.set(r, mark.rf);
      else if (!open(r.at)) unchecked.add(r.ref);
    }
    for (const l of bookings) {
      if (!unread(l)) continue;
      const mark = markOf(l);
      if (mark) kept.set(l, mark.rf);
      else if (!(open(l.at) || open(Math.max(l.at, l.end)))) unchecked.add(`lead:${l.id}`);
    }
    // Read in full on the account each was paid into: what was given back is kept on its record, rising only.
    if (account && stripeRefundsRead && stripeDisputesRead) {
      try {
        await markRefunds(account, [
          ...[...referrals, ...partnerLines].map((r) => ({ r, cap: r.total })),
          ...bookings.map((l) => ({ r: l, cap: l.paid > 0 ? l.paid : Number.MAX_SAFE_INTEGER })),
        ].flatMap(({ r, cap }): { key: string; field: string; raw: string; rf: number | null; at: number; rises: boolean }[] => {
          const origin = origins.get(r);
          if (!origin || r.acct !== account || r.pi === "" || r.pi.startsWith("paypal:")) return [];
          const before = origin.mark && origin.mark.rfa === account ? origin.mark.rf : -1;
          // A dispute that can still be won is not a refund: while one is open the record keeps no mark, so after a
          // move it is held (unchecked), never settled on what the dispute took for now nor on a mark kept before it.
          if (disputeOpen.has(r.pi)) return before >= 0 ? [{ ...origin, rf: null, at: r.at, rises: true }] : [];
          const read = Math.min(Math.max(0, finalTaken.get(r.pi) ?? 0), cap);
          return read > before ? [{ ...origin, rf: read, at: r.at, rises: before >= 0 }] : [];
        }));
      } catch (error) {
        // Not kept this time: the next reading on the same account writes it. Until then nothing is read from it.
        console.error("keeping the affiliate book's refunds failed", error);
      }
    }
  }
  // The account a sale was paid into is for the check above only: never on a line, so no page, file or kept book shows it.
  const refundOf = (r: Referral) => kept.get(r) ?? (r.pi ? refunds.get(r.pi) ?? 0 : 0);
  const settled = everything.map((r) => ({
    ...settleLine(withoutAccount(r), refundOf(r), r.how === "partner" ? partOf.get(r.ref) : undefined),
    ...(unchecked.has(r.ref) ? { unchecked: true as const } : {}),
  }));
  // Each lead as it stands: the program's caps and budget counted across every affiliate's, then only the ones asked for.
  let ends = new Map<string, number>();
  const openBookings = leads.filter((l) => l.kind === "booking" && l.state === "open" && l.ref && mine(l.aff)).slice(0, 200);
  if (openBookings.length) {
    try {
      for (const [session, move] of await readMoves(openBookings.map((l) => l.ref))) ends.set(session, Math.floor(move.e / 1000));
    } catch (error) {
      console.error("reading moved bookings for the affiliate book failed", error);
      ends = new Map();
    }
  }
  // A booking on another account is settled with its kept refund (by its payment, as settleLeads asks).
  const keptByPayment = new Map(bookings.filter((l) => kept.has(l)).map((l) => [l.pi, kept.get(l) as number]));
  const leadLines = settleLeads(leads, Math.floor(Date.now() / 1000), (pi) => keptByPayment.get(pi) ?? refunds.get(pi) ?? 0, ends)
    .filter((s) => !only || s.lead.aff === only)
    .map((s) => (unchecked.has(`lead:${s.lead.id}`) ? { ...leadLine(s), unchecked: true as const } : leadLine(s)));
  const flagsOf = holdFlags(store, everyone, paidCount);
  // A goal reached in a month adds its bonus, and a sale by somebody an
  // affiliate brought adds their second tier, both worked out from the sales
  // as they stand after refunds. Then only the one affiliate's, when it is one.
  // A second tier on a held sale is held with it, and so is a bonus of a month with a held sale among its sales.
  const heldMonths = new Set(settled.filter((l) => l.unchecked).map((l) => `${l.aff}:${new Date(l.at * 1000).toISOString().slice(0, 7)}:`));
  const derived = [...bonusLines(store, settled), ...tierLines(everyone, [...settled, ...otherShares], flagsOf)].map((l) =>
    (l.how === "tier2" && unchecked.has(l.ref.slice("tier2:".length))) || (l.how === "bonus" && [...heldMonths].some((m) => l.ref.startsWith(`bonus:${m}`)))
      ? { ...l, unchecked: true as const }
      : l,
  );
  const lines = [...settled, ...derived, ...leadLines]
    .filter((l) => !only || l.aff === only)
    .sort((a, b) => b.at - a.at);

  // A sale made less than the creator's wait ago is not payable yet, so their
  // refund window can pass before the money leaves them. `hold` is 0 for a
  // store that set none, and then `until` is now and nothing is ever waiting.
  const until = Math.floor(Date.now() / 1000) - store.affiliates.hold * 86_400;
  const rows = affiliates
    .map((affiliate): Row => {
      const own = lines.filter((l) => l.aff === affiliate.id && l.currency === store.currency);
      const earned = own.reduce((sum, l) => sum + l.commission, 0);
      const out = paid.filter((p) => p.aff === affiliate.id && p.currency === store.currency).reduce((sum, p) => sum + p.cents, 0);
      // A lead waits until the creator approves it (lib/affiliate-leads.ts decideLeads); a sale, until the store's wait has passed.
      // A second tier whose buyer was not confirmed is never paid automatically: the creator may pay it by hand.
      // A line whose buyer is not confirmed (either tier, rule 30 on #3485) waits whatever its refund status (M1).
      const waits = (l: Line) => (l.how === "lead" ? l.status !== "approved" : l.at > until || l.unconfirmed === 1 || l.status === "buyer not confirmed");
      const waiting = own.filter(waits).reduce((sum, l) => sum + l.commission, 0);
      // A held line (its refunds never read) is never paid, whether or not it is still waiting; one that also waits is
      // subtracted once, through waiting (Claude 6's LOW on 8c01646e5d: held by tests/affiliate-tier-review-c3c4.test.ts).
      const holding = own.filter((l) => l.unchecked && !waits(l)).reduce((sum, l) => sum + Math.max(0, l.commission), 0);
      const owed = earned - out;
      const flags = flagsOf.get(affiliate.id) ?? [];
      const payable = owed <= 0 ? owed : Math.max(0, Math.min(owed, earned - waiting - holding - out));
      return {
        affiliate,
        clicks: clickCount.get(affiliate.id) ?? 0,
        sales: own.filter((l) => l.commission > 0 && l.how !== "bonus" && l.how !== "tier2" && l.how !== "lead").length,
        earned,
        paid: out,
        owed,
        waiting,
        // What has cleared, less what has been paid — never more than is owed
        // in all, and never a negative number of its own making: a creator who
        // has already paid past what cleared simply has nothing to pay today.
        // Owing nothing, or being owed money back after a refund, is `owed`'s
        // to say, and is carried through unchanged.
        // Held for the creator to look at: nothing of it goes into a payment until they release it.
        payable: flags.length && payable > 0 ? 0 : payable,
        held: flags.length ? Math.max(0, owed) : 0,
        flags,
        paidClicks: paidCount.get(affiliate.id) ?? 0,
      };
    })
    .sort((a, b) => b.owed - a.owed || b.affiliate.appliedAt - a.affiliate.appliedAt);
  const elsewhere =
    lines.filter((l) => l.currency !== store.currency).length + paid.filter((p) => p.currency !== store.currency).length;
  // Sales, not lines: a sale waiting on both tiers is one.
  const unconfirmed = new Set(lines.filter((l) => l.unconfirmed === 1 && l.commission > 0).map((l) => l.ref.replace(/^tier2:/, ""))).size;
  // Each payout says whether PayPal sent it (#4606), also an older one under a random id with its item's mark: the
  // studio draws no Undo on those. Marks that cannot be read draw no Undo either; the route refuses all the same.
  // Only the studio's Undo asks (payoutUndo; Codex V's MEDIUM on #4614): every other reader (the payout file, the API,
  // the rebuild) reads no legacy item mark, so its cost never grows with the older payouts, outside bookWork.
  const sent = limits.payoutUndo ? await sentThroughPayPal(paid).catch(() => paid.map(() => true)) : null;
  const shownPayouts = sent ? paid.map((payout, i) => ({ ...payout, sent: sent[i] })) : paid;
  return { rows, lines, payouts: shownPayouts, refundsChecked, invoicesChecked, invoicesPastCeiling, unlinkedInvoices, currency: store.currency, elsewhere, unconfirmed };
}

/** How many invoice pages of a hundred are read when the book is opened. */
export const INVOICE_PAGES = 10;
/** The most pages of the creator's Stripe account one reading of the book waits on: invoices, refunds and disputes (lib/api-read-rules.ts, bookWork). */
export const BOOK_STRIPE_PAGES = INVOICE_PAGES + REFUND_PAGES + DISPUTE_PAGES;
const AFF_SUB_STRIPE_VERSION = "2026-08-26.dahlia";

type InvoiceLike = {
  id?: unknown;
  status?: unknown;
  amount_paid?: unknown;
  currency?: unknown;
  customer_email?: unknown;
  created?: unknown;
  status_transitions?: { paid_at?: unknown } | null;
  total_taxes?: { amount?: unknown }[] | null;
  parent?: { subscription_details?: { metadata?: Record<string, string> | null } | null } | null;
  payments?: unknown;
};

/** Whether a payment made at `paidAt` falls within `months` of `from`, both in seconds. */
export function withinMonths(from: number, paidAt: number, months: number): boolean {
  if (months >= RECURRING_ALWAYS) return true;
  const start = new Date(from * 1000);
  const end = Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + months, start.getUTCDate(), start.getUTCHours(), start.getUTCMinutes(), start.getUTCSeconds()) / 1000;
  return paidAt < end;
}

/**
 * The paid invoices of this store's memberships and payment plans that were
 * sold through an affiliate's link, as Referrals: read from the creator's
 * Stripe account, pinned to one API version so their shape is known. A
 * membership's payment counts while it falls within the months agreed when it
 * was sold; a plan's every payment counts.
 *
 * Every relevant invoice is reached in a bounded number of readings, each
 * within the same INVOICE_PAGES pages (audit A1, 9 November 2026: only the
 * thousand newest paid invoices of the account were ever read, so an
 * affiliate's older renewals fell out of the book). What one reading read
 * whole is kept for the next (invoiceKeepKey, an affiliate's line a paid
 * invoice, never the buyer's address), and the reading goes on from where the
 * last one stopped:
 *
 *  - `kept`: every paid invoice created from `since` up to its `top`, read
 *    whole; the newer ones, created after `top`, are read again each reading
 *    (they may still be paid), and the book is whole only when those are.
 *  - `walk`: a reading of a span of the account (created after `from`, up to
 *    `top`) that did not end, with where it stopped (`after`). A catch-up walk
 *    (`full` false, or no `kept` yet) is what the book waits on: it is read
 *    first, then added to `kept`. A full one reads everything again from
 *    `since` every INVOICE_REBUILD_SECONDS, with the pages the newer invoices
 *    leave, keeping only the invoices `kept` does not have, and adds them to
 *    it when it ends, so an older invoice paid late (an open one paid weeks
 *    after it was made) is counted then; while it runs, `kept` and the newer
 *    invoices are the book.
 *
 * A record that does not read, of another account, another set of the
 * store's handles or a later `since`, is not taken: the reading starts again.
 * A record past INVOICE_KEPT_MAX_BYTES is not kept, and the book then says it
 * did not read every invoice (invoicesChecked false): the declared ceiling,
 * past which nothing is paid by itself, nor a batch file handed out or
 * recorded (lib/paypal-payouts.ts, lib/affiliate-payday.ts, unsettledBook).
 * What was kept is replaced by a mark of when it went past (`over`), carried
 * by the readings that begin again until one keeps every invoice whole, so
 * every reading in between says `pastCeiling` and the creator is told that
 * reloading will not help (review of #3378 by Claude 2, MEDIUM). A store
 * whose invoices fit in one reading keeps nothing and reads as it always did.
 */
async function recurringReferrals(store: Store, everyone: Affiliate[], since: number, deadline?: number, named = true): Promise<{ lines: Referral[]; complete: boolean; unlinked: string[]; pastCeiling: boolean; allSince: number }> {
  const statsId = store.statsId as string;
  const account = store.stripeAccountId as string;
  const handles = saleHandles(store);
  const byId = new Map(everyone.map((a) => [a.id, a]));
  const tag = [...handles].sort().join(" ");
  const start = Math.floor(Date.now() / 1000);
  // The Stripe pages this reading may wait on (INVOICE_PAGES): the invoice pages, then the rest of an invoice's
  // payments (invoiceIntentOf), so following those never adds a page to BOOK_STRIPE_PAGES.
  const budget = { pages: INVOICE_PAGES };
  const take = (row: Record<string, unknown>) => takeInvoice(store, row as InvoiceLike, handles, byId, budget, deadline);
  const walk = (range: { gt: number; lte: number }, after: string, into: InvoiceSet) => walkPaid(store, range, after, budget, deadline, take, into);
  const loaded = await readInvoiceKeep(statsId, account, tag, since);
  // A record with nothing kept and no walk (one dropped after failing, or the mark of a store past the ceiling) is
  // begun again; the mark is carried by the readings that begin again, until one keeps every invoice whole.
  let keep = loaded && (loaded.kept || loaded.walk) ? loaded : null;
  let over = loaded?.over ?? null;
  /** The invoices newer than what is kept, read this time. */
  const live = emptySet();
  let complete = false;
  let changed = false;
  try {
    if (!keep) {
      // Nothing kept: everything since the oldest affiliate joined. Whole within the pages: nothing to keep.
      const read = await walk({ gt: since - 1, lte: start }, "", live);
      if (read.done) {
        complete = live.whole;
        // Read in one go: nothing needs keeping, so the store is not past the ceiling.
        over = null;
      } else {
        keep = { v: 1, account, handles: tag, since, kept: null, walk: { ...live, from: since - 1, top: start, at: start, after: read.after, full: true, fails: 0 }, over };
        changed = true;
      }
    } else if (keep.walk && (!keep.walk.full || !keep.kept)) {
      // A catch-up walk: the book waits on it, so it has the pages first.
      const w = keep.walk;
      const read = await walk({ gt: w.from, lte: w.top }, w.after, w);
      w.after = read.after;
      w.fails = 0;
      changed = true;
      if (read.done) {
        const done: KeptSet = keep.kept && !w.full
          ? { lines: [...keep.kept.lines, ...w.lines], unlinked: [...keep.kept.unlinked, ...w.unlinked], whole: keep.kept.whole && w.whole, top: w.top, at: keep.kept.at }
          : { lines: w.lines, unlinked: w.unlinked, whole: w.whole, top: w.top, at: w.at };
        keep.kept = done;
        keep.walk = null;
        const tail = await walk({ gt: done.top, lte: start }, "", live);
        if (tail.done) complete = done.whole && live.whole;
        else keep.walk = { ...live, from: done.top, top: start, at: start, after: tail.after, full: false, fails: 0 };
      }
    } else if (keep.kept) {
      const kept = keep.kept;
      const tail = await walk({ gt: kept.top, lte: start }, "", live);
      // Not one of the newer invoices read (the time was up before Stripe answered): what is kept, and the reading of
      // them all under way, stay as they are for the next time, and the book is not whole now.
      if (!tail.done && tail.after === "") complete = false;
      // The time was up partway, with pages left: the reading of them all is not given up for it, but only so many times in
      // a row, or newer invoices that never fit in the time would never be read to their end.
      else if (!tail.done && budget.pages > 0 && keep.walk?.full && keep.walk.fails + 1 < INVOICE_WALK_TRIES) {
        keep.walk.fails += 1;
        changed = true;
      } else if (!tail.done) {
        // More newer invoices than the pages: they become a catch-up walk, read on next time (a full walk is dropped).
        keep.walk = { ...live, from: kept.top, top: start, at: start, after: tail.after, full: false, fails: 0 };
        changed = true;
      } else {
        complete = kept.whole && live.whole;
        if (!keep.walk && (start - kept.at >= INVOICE_REBUILD_SECONDS || !kept.whole)) {
          keep.walk = { ...emptySet(), from: since - 1, top: start, at: start, after: "", full: true, fails: 0 };
          changed = true;
        }
        const w = keep.walk;
        if (w && budget.pages > 0) {
          const read = await walk({ gt: w.from, lte: w.top }, w.after, w);
          w.after = read.after;
          w.fails = 0;
          changed = true;
          if (read.done) {
            // What it found that was not kept joins what was (pre-review, 9 November 2026: replacing `kept` with it
            // meant keeping both whole while it ran, which past half INVOICES_KEPT_MAX_LINES never fitted, so it was
            // dropped each time and an old invoice paid late was never counted on a book said to be whole). Whole
            // only if every invoice read whole this time.
            keep.kept = { lines: [...kept.lines, ...w.lines], unlinked: [...kept.unlinked, ...w.unlinked], whole: w.whole, top: w.top, at: w.at };
            keep.walk = null;
            // An invoice it could not read (an old one paid late with a tax that does not read): this reading is not
            // whole either (review of #3378 by Claude 2, LOW), not only the next one.
            complete = complete && w.whole;
          }
        }
      }
    }
  } catch (error) {
    // A page that does not read (stripePage) or a call that fails: the book is not whole, as it always was. A walk
    // that fails INVOICE_WALK_TRIES times in a row is dropped, so a cursor Stripe no longer knows is not asked for ever.
    if (keep?.walk) {
      keep.walk.fails += 1;
      if (keep.walk.fails >= INVOICE_WALK_TRIES) keep.walk = null;
      await writeInvoiceKeep(store, statsId, keep).catch(() => undefined);
    }
    throw error;
  }
  if (changed && keep) {
    const wrote = await writeInvoiceKeep(store, statsId, keep);
    if (wrote === "ceiling") over = start;
    else if (wrote === "kept" && keep.kept) over = null;
    if (wrote !== "kept") complete = false;
  }

  // What the book shows: what is kept, a catch-up walk's part read so far, and the newer invoices read now; each
  // invoice once, and none made before `since`.
  const shown = [keep?.kept, keep?.walk && (!keep.walk.full || !keep.kept) ? keep.walk : null, live].filter((s): s is InvoiceSet => Boolean(s));
  const seen = new Set<string>();
  const kept: KeptLine[] = [];
  const unlinked: string[] = [];
  for (const set of shown) {
    for (const line of set.lines) if (line[4] >= since && !seen.has(line[0]) && seen.add(line[0])) kept.push(line);
    for (const [invoice, aff, created] of set.unlinked) if (created >= since && !seen.has(invoice) && seen.add(invoice)) unlinked.push(aff);
  }
  const ids = [...new Set(kept.map((line) => line[5]).filter(Boolean))];
  // Named from the products' cards, not their whole listings (a title, not up to MAX_PRODUCT_BYTES a product). A
  // reading that fails, or answers in a shape not known, leaves the names empty and every line in, as it always did.
  const titles = new Map([...(named && ids.length ? await readCardsFor(store, ids).catch(() => new Map<string, Card>()) : new Map<string, Card>())].map(([id, card]) => [id, card.title]));
  const lines: Referral[] = kept.map((line) => referralOfKept(line, titles));
  // When the last reading of every invoice began: an older one paid since is not known until the next (idleSweep).
  return { lines, complete, unlinked, pastCeiling: !complete && over !== null, allSince: keep ? (keep.kept?.at ?? 0) : start };
}

/** One kept invoice line as the book's Referral, named from `titles` (recurringReferrals, approveRenewal). */
function referralOfKept([ref, pi, aff, at, , product, base, total, currency, rate, self, promotion, tier]: KeptLine, titles: Map<string, string>): Referral {
  return {
    ref,
    pi,
    aff,
    at,
    product,
    title: (titles.get(product) ?? "").slice(0, 200),
    base,
    total,
    currency,
    rate,
    self: self === 1,
    how: "recurring" as const,
    promotion: promotion ?? undefined,
    ...(tier & KEPT_TIER_OFF ? { tierOff: 1 as const } : {}),
    ...(tier & KEPT_BUYER_UNKNOWN ? { buyerUnknown: 1 as const } : {}),
    ...(tier & KEPT_SELF_UNKNOWN ? { selfUnknown: 1 as const } : {}),
  };
}

/** Where the paid invoices read whole are kept between readings of the book (recurringReferrals). */
const invoiceKeepKey = (statsId: string) => `nl:aff:${statsId}:invoices`;
/**
 * The most a store's kept invoices may take: INVOICES_KEPT_MAX_LINES paid invoices (each line and each unlinked one,
 * what is kept and a reading under way together, a full reading again keeping only what is not kept) and
 * INVOICES_KEPT_MAX_BYTES (UTF-8 bytes of the record). Past either, nothing is kept and the book is not whole
 * (invoicesChecked false), never a book that leaves out what did not fit. Counted in lib/api-read-rules.ts (BOOK_INVOICES_KEPT_BYTES,
 * BOOK_INVOICES_KEPT_LINES), tests/plan-cost-registry.ts and tests/store-data-registry.ts.
 */
export const INVOICES_KEPT_MAX_LINES = 5_000;
export const INVOICES_KEPT_MAX_BYTES = 2_000_000;
/** The longest id, product or currency kept, so a line is never more than a few hundred bytes. */
const KEPT_TEXT_MAX = 255;
/** How long the kept invoices outlive the last reading that wrote them: past it, the next reading starts again. */
export const INVOICE_KEEP_SECONDS = 8 * 24 * 60 * 60;
/** How often everything kept is read again whole, so an older invoice paid late is counted: a day. */
export const INVOICE_REBUILD_SECONDS = 24 * 60 * 60;
/** Readings in a row whose walk fails, or whose time the newer invoices took, before the walk is dropped and begun again. */
const INVOICE_WALK_TRIES = 3;

/**
 * One paid invoice read whole: [invoice, payment intent, affiliate, paid at, created, product, before tax, in all,
 * currency, rate, paid with the affiliate's own address (1) or not (0), the campaign's labels or null, the second tier
 * as decided when the invoice was read (KEPT_TIER_OFF, KEPT_BUYER_UNKNOWN, KEPT_SELF_UNKNOWN, added together)].
 * A line kept before the last field existed does not read (keptLineOf), so the invoices are read again from Stripe,
 * never shown with a second tier nobody decided.
 */
type KeptLine = [string, string, string, number, number, string, number, number, string, number, 0 | 1, AffiliatePromotion | null, number];
const KEPT_TIER_OFF = 1;
const KEPT_BUYER_UNKNOWN = 2;
const KEPT_SELF_UNKNOWN = 4;
const keptTierOf = (tier: { tierOff?: 1; buyerUnknown?: 1; selfUnknown?: 1 }): number =>
  (tier.tierOff ? KEPT_TIER_OFF : 0) + (tier.buyerUnknown ? KEPT_BUYER_UNKNOWN : 0) + (tier.selfUnknown ? KEPT_SELF_UNKNOWN : 0);
/** One paid invoice read whole with no one payment intent to link it to: [invoice, affiliate, created]. */
type KeptUnlinked = [string, string, number];
/** Invoices read, and whether each one read whole (an invoice that did not makes the set not whole). */
type InvoiceSet = { lines: KeptLine[]; unlinked: KeptUnlinked[]; whole: boolean };
type KeptSet = InvoiceSet & { top: number; at: number };
type WalkSet = InvoiceSet & { from: number; top: number; at: number; after: string; full: boolean; fails: number };
/** `over`: when the invoices last went past the ceiling (epoch seconds), until a reading keeps every one whole; null otherwise. */
type InvoiceKeep = { v: 1; account: string; handles: string; since: number; kept: KeptSet | null; walk: WalkSet | null; over: number | null };

const emptySet = (): InvoiceSet => ({ lines: [], unlinked: [], whole: true });
const safeInt = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n);
const isText = (s: unknown): s is string => typeof s === "string";

function keptLineOf(raw: unknown): KeptLine | null {
  if (!Array.isArray(raw) || raw.length !== 13) return null;
  const [ref, pi, aff, at, created, product, base, total, currency, rate, self, promotion, tier] = raw as unknown[];
  // Only the marks tierOfInvoice gives: none, tierOff alone, or both waiting marks together.
  if (tier !== 0 && tier !== KEPT_TIER_OFF && tier !== KEPT_BUYER_UNKNOWN + KEPT_SELF_UNKNOWN) return null;
  if (!isText(ref) || !ref || !isText(pi) || !pi || !isText(aff) || !AFFILIATE_ID_PATTERN.test(aff) || !safeInt(at) || !safeInt(created) || !isText(product)) return null;
  if ([ref, pi, product, currency].some((t) => typeof t === "string" && t.length > KEPT_TEXT_MAX)) return null;
  if (!safeInt(base) || base < 0 || !safeInt(total) || total < 0 || !isText(currency) || typeof rate !== "number" || !Number.isFinite(rate) || (self !== 0 && self !== 1)) return null;
  const labels = promotion === null ? null : readAffiliatePromotion(promotion);
  if (promotion !== null && !labels) return null;
  return [ref, pi, aff, at, created, product, base, total, currency, rate, self, labels, tier];
}

function setOf(raw: unknown): InvoiceSet | null {
  if (!plainObject(raw)) return null;
  const { lines, unlinked, whole: read } = raw as { lines?: unknown; unlinked?: unknown; whole?: unknown };
  if (!Array.isArray(lines) || !Array.isArray(unlinked) || typeof read !== "boolean") return null;
  const out: KeptLine[] = [];
  for (const line of lines) {
    const ok = keptLineOf(line);
    if (!ok) return null;
    out.push(ok);
  }
  const apart: KeptUnlinked[] = [];
  for (const u of unlinked) {
    if (!Array.isArray(u) || u.length !== 3 || !isText(u[0]) || !u[0] || u[0].length > KEPT_TEXT_MAX || !isText(u[1]) || !AFFILIATE_ID_PATTERN.test(u[1]) || !safeInt(u[2])) return null;
    apart.push([u[0], u[1], u[2]]);
  }
  return { lines: out, unlinked: apart, whole: read };
}

/**
 * The kept invoices of this account, these handles and a `since` no later than this one; null when there are none,
 * or what is there does not read whole in this shape (it is then read again from Stripe, never taken as "none").
 */
async function readInvoiceKeep(statsId: string, account: string, tag: string, since: number): Promise<InvoiceKeep | null> {
  const [raw] = await redisPipeline([["GET", invoiceKeepKey(statsId)]]);
  if (typeof raw !== "string") return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!plainObject(value)) return null;
    const v = value as Record<string, unknown>;
    if (v.v !== 1 || v.account !== account || v.handles !== tag || !safeInt(v.since) || v.since > since) return null;
    let kept: KeptSet | null = null;
    if (v.kept !== null) {
      const set = setOf(v.kept);
      const { top, at } = v.kept as { top?: unknown; at?: unknown };
      if (!set || !safeInt(top) || !safeInt(at)) return null;
      kept = { ...set, top, at };
    }
    let walking: WalkSet | null = null;
    if (v.walk !== null) {
      const set = setOf(v.walk);
      const { from, top, at, after, full, fails } = v.walk as Record<string, unknown>;
      if (!set || !safeInt(from) || !safeInt(top) || !safeInt(at) || !isText(after) || typeof full !== "boolean" || !safeInt(fails) || fails < 0) return null;
      walking = { ...set, from, top, at, after, full, fails };
    }
    // Absent in a record written before the mark existed: not past the ceiling.
    const over = v.over === undefined || v.over === null ? null : safeInt(v.over) ? v.over : undefined;
    if (over === undefined) return null;
    return { v: 1, account, handles: tag, since: v.since, kept, walk: walking, over };
  } catch {
    return null;
  }
}

/**
 * The kept invoices (or the mark of going past their ceiling) written only while the store is live (Codex
 * L-20261119-1003; lib/store-live-cache.ts setWhileStoreLive): the store's own key is there (its id key, or for a store
 * kept from before ids its record under its owner's address, Claude 4's MEDIUM on #4951) and its erasure has not begun
 * (ERASING_KEY, written before anything of the store is deleted, removed with its record and its id in the same fenced
 * step, lib/store.ts). A reading that started before the erasure and writes after it, or after it has finished, writes
 * nothing, so the invoice, payment and affiliate ids never come back. EVAL, EXISTS, HGET and SET: four commands in
 * place of the SET.
 */
async function keepIfLive(store: Store, statsId: string, value: string): Promise<boolean> {
  return (await setWhileStoreLive(store, invoiceKeepKey(statsId), value, INVOICE_KEEP_SECONDS)) === "kept";
}

/**
 * Keeps them for the next reading, only while the store is live (keepIfLive): "kept"; "ceiling" when they are past
 * INVOICES_KEPT_MAX_LINES or INVOICES_KEPT_MAX_BYTES, and only the mark of it is kept; "failed" when Redis does not
 * say it kept them, the store's erasure included.
 */
async function writeInvoiceKeep(store: Store, statsId: string, keep: InvoiceKeep): Promise<"kept" | "ceiling" | "failed"> {
  const once = (set: InvoiceSet): InvoiceSet => {
    const seen = new Set<string>();
    return {
      lines: set.lines.filter((line) => !seen.has(line[0]) && Boolean(seen.add(line[0]))),
      unlinked: set.unlinked.filter((u) => !seen.has(u[0]) && Boolean(seen.add(u[0]))),
      whole: set.whole,
    };
  };
  const kept = keep.kept && { ...keep.kept, ...once(keep.kept) };
  // A full reading again keeps only the invoices not kept already: it adds them to `kept` when it ends.
  const known = new Set(keep.walk?.full && kept ? [...kept.lines.map((line) => line[0]), ...kept.unlinked.map((u) => u[0])] : []);
  const fresh = (set: InvoiceSet): InvoiceSet => ({ lines: set.lines.filter((line) => !known.has(line[0])), unlinked: set.unlinked.filter((u) => !known.has(u[0])), whole: set.whole });
  const walking = keep.walk && { ...keep.walk, ...once(fresh(keep.walk)) };
  const count = (set: InvoiceSet | null) => (set ? set.lines.length + set.unlinked.length : 0);
  const fits = (value: string, sets: (InvoiceSet | null)[]) => Buffer.byteLength(value, "utf8") <= INVOICES_KEPT_MAX_BYTES && sets.reduce((n, set) => n + count(set), 0) <= INVOICES_KEPT_MAX_LINES;
  // Every invoice kept whole once more clears the mark of having gone past the ceiling.
  const value = JSON.stringify({ ...keep, kept, walk: walking, over: kept ? null : keep.over });
  if (!fits(value, [kept, walking])) {
    console.error("the affiliate book's kept invoices are past their ceiling: nothing kept, the book not whole", statsId);
    // Only the mark of it, in place of what was kept (one command, as the DEL it replaces): the readings that begin
    // again carry it, so the creator is told reloading will not help, not "try again in a moment".
    const mark = JSON.stringify({ v: 1, account: keep.account, handles: keep.handles, since: keep.since, kept: null, walk: null, over: Math.floor(Date.now() / 1000) });
    await keepIfLive(store, statsId, mark).catch(() => undefined);
    return "ceiling";
  }
  return (await keepIfLive(store, statsId, value)) ? "kept" : "failed";
}

/** What one invoice listed gives the book. */
type InvoiceTaken =
  | { kind: "skip" }
  | { kind: "line"; line: KeptLine }
  | { kind: "unlinked"; unlinked: KeptUnlinked }
  /** Not read whole: an amount, a tax, a date or its payments that do not read. The set is not whole. */
  | { kind: "unknown" }
  /** Its payments could not be read before the pages or the time ran out: read again next time, from it. */
  | { kind: "stopped" };

/**
 * One paid invoice of the account, read for the book: skipped when it is not this store's sale through an affiliate's
 * link, or a membership's payment past the months agreed, or nothing was paid. A payment that counts is read whole or
 * not counted, and the set it is in is then not whole (invoicesChecked false): an amount or a tax that cannot be read
 * is not 0, and a payment whose payment intent is not known could never be matched to its refund.
 */
async function takeInvoice(store: Store, invoice: InvoiceLike, handles: Set<string>, byId: Map<string, Affiliate>, budget: { pages: number }, deadline: number | undefined): Promise<InvoiceTaken> {
  const meta = invoice.parent?.subscription_details?.metadata ?? {};
  if (!meta.via || !AFFILIATE_ID_PATTERN.test(meta.via) || !handles.has(meta.store ?? "")) return { kind: "skip" };
  const paidAt = Number(invoice.status_transitions?.paid_at) || Number(invoice.created) || 0;
  const plan = meta.kind === "plan";
  if (!plan) {
    // These are the terms saved at checkout, not a new choice of commission. Unknown terms never mean "none".
    const months = typeof meta.via_months === "string" && /^\d{1,4}$/.test(meta.via_months) ? Number(meta.via_months) : NaN;
    if (!safeInt(months) || months < 0 || months > RECURRING_ALWAYS) return { kind: "unknown" };
    if (months === 0) return { kind: "skip" };
    const soldAt = typeof meta.via_at === "string" && /^\d{1,12}$/.test(meta.via_at) ? Number(meta.via_at) : NaN;
    if (!safeInt(soldAt) || soldAt <= 0) return { kind: "unknown" };
    if (!withinMonths(soldAt, paidAt, months)) return { kind: "skip" };
  }
  const total = knownCents(invoice.amount_paid);
  const created = invoice.created;
  const currency = invoice.currency;
  if (typeof invoice.id !== "string" || !invoice.id || invoice.id.length > KEPT_TEXT_MAX || (meta.product ?? "").length > KEPT_TEXT_MAX) return { kind: "unknown" };
  if (invoice.status !== "paid" || total === null || !safeInt(created) || typeof currency !== "string" || !/^[a-z]{3}$/.test(currency)) return { kind: "unknown" };
  if (total === 0) return { kind: "skip" };
  let rate: number;
  try {
    rate = linkShare(meta.via_rate);
  } catch {
    return { kind: "unknown" };
  }
  const tax = invoiceTaxOf(invoice.total_taxes);
  // A tax that does not read leaves the invoice out before any more of its payments is asked for.
  if (tax === null) return { kind: "unknown" };
  const pi = await invoiceIntentOf(store, invoice.id, invoice.payments, budget, deadline);
  if (pi === null) return budget.pages < 1 || stripeWait(deadline) === null ? { kind: "stopped" } : { kind: "unknown" };
  // Read whole, but no refund could ever be matched to it: left out, no commission, and said so (unlinkedInvoices),
  // never "not read", which would ask for a reload that changes nothing.
  if (pi === UNLINKED) return { kind: "unlinked", unlinked: [invoice.id, meta.via, created] };
  if (pi.length > KEPT_TEXT_MAX) return { kind: "unknown" };
  const affiliate = byId.get(meta.via);
  // A removed affiliate's link no longer earns: a renewal or an instalment paid after the removal is not theirs, as
  // tierLines holds a removed recruiter to the payments made before it. Declined or pending never earn (#4413).
  if (affiliate && affiliate.status !== "approved" && (affiliate.status !== "removed" || paidAt * 1000 > affiliate.decidedAt)) return { kind: "skip" };
  const buyer = typeof invoice.customer_email === "string" ? invoice.customer_email : "";
  // The affiliate's own address or PayPal address, or the creator's (ownPurchase), as a sale is judged when written down.
  const self = Boolean(affiliate && buyer) && ownPurchase(store, affiliate!, buyer);
  return {
    kind: "line",
    // Decided with the invoice, as a sale is when written down (tierOff); with no address on an invoice paid since
    // TIER_BUYER_FROM, it waits (buyerUnknown), as a new sale with none does.
    line: [invoice.id, pi, meta.via, paidAt, created, meta.product ?? "", Math.max(0, total - tax), total, currency, rate, self ? 1 : 0, affiliatePromotionFrom(meta), keptTierOf(tierOfInvoice(byId, meta.via, buyer, paidAt))],
  };
}

/**
 * Reads the account's paid invoices created after `range.gt` and up to `range.lte`, newest first, on from `after`
 * (an invoice already read, or "" for the newest), into `into`, while the book's `budget` of Stripe pages and its
 * `deadline` allow. `done` once the last page is read; else `after` is the last invoice taken, the next reading goes
 * on from it. A page that does not read throws (stripePage): it is not "no membership payments".
 */
async function walkPaid(
  store: Store,
  range: { gt: number; lte: number },
  after: string,
  budget: { pages: number },
  deadline: number | undefined,
  take: (row: Record<string, unknown>) => Promise<InvoiceTaken>,
  into: InvoiceSet,
): Promise<{ done: boolean; after: string }> {
  for (;;) {
    if (budget.pages < 1) return { done: false, after };
    const wait = stripeWait(deadline);
    if (wait === null) return { done: false, after };
    const query = new URLSearchParams({ limit: "100", status: "paid", "created[gt]": String(Math.max(-1, range.gt)), "created[lte]": String(range.lte) });
    query.append("expand[]", "data.payments");
    if (after) query.set("starting_after", after);
    budget.pages -= 1;
    let listed: { data?: unknown; has_more?: unknown };
    try {
      listed = await onAccount("GET", store.stripeAccountId as string, `/invoices?${query}`, undefined, AFF_SUB_STRIPE_VERSION, undefined, wait);
    } catch (error) {
      // No answer (lib/fetch-timeout.ts) because this reading's own time ran out: stopped there, as above, not failed.
      if (error instanceof TypeError && stripeWait(deadline) === null) return { done: false, after };
      throw error;
    }
    const { rows, next } = stripePage(listed, "a page of paid invoices");
    for (const row of rows) {
      const got = await take(row);
      if (got.kind === "stopped") return { done: false, after };
      if (got.kind === "line") into.lines.push(got.line);
      else if (got.kind === "unlinked") into.unlinked.push(got.unlinked);
      else if (got.kind === "unknown") into.whole = false;
      if (typeof row.id === "string" && row.id) after = row.id;
    }
    if (next === null) return { done: true, after };
    after = next;
  }
}

/**
 * Each goal an affiliate reaches in a calendar month (UTC): its bonus once,
 * dated at the sale that reached it. Counted from the sales that earn after
 * refunds, in the store's currency, not partner shares; a refund that takes
 * the month back under the goal takes the bonus away with it.
 */
export function bonusLines(store: Pick<Store, "affiliates" | "currency">, lines: Line[]): Line[] {
  // A store record made before bonuses existed has none.
  const goals = store.affiliates.bonuses ?? [];
  if (!goals.length) return [];
  const months = new Map<string, Line[]>();
  for (const line of lines) {
    // A sale whose buyer is not confirmed counts once it is decided (rule 30 on #3485), never toward a bonus before.
    if (line.commission <= 0 || line.unconfirmed === 1 || line.how === "partner" || line.how === "bonus" || line.how === "tier2" || line.how === "lead" || line.currency !== store.currency) continue;
    const key = `${line.aff}|${new Date(line.at * 1000).toISOString().slice(0, 7)}`;
    months.set(key, [...(months.get(key) ?? []), line]);
  }
  const out: Line[] = [];
  for (const [key, sold] of months) {
    const [aff, month] = key.split("|");
    const inOrder = [...sold].sort((a, b) => a.at - b.at);
    for (const goal of goals) {
      if (inOrder.length < goal.sales) continue;
      out.push({
        ref: `bonus:${aff}:${month}:${goal.sales}`,
        pi: "",
        aff,
        at: inOrder[goal.sales - 1].at,
        product: "",
        title: `Bonus: ${goal.sales} ${goal.sales === 1 ? "sale" : "sales"} in ${new Date(`${month}-01T00:00:00Z`).toLocaleDateString("en-US", { timeZone: "UTC", month: "long", year: "numeric" })}`,
        base: 0,
        total: 0,
        currency: store.currency,
        rate: 0,
        self: false,
        how: "bonus",
        refunded: 0,
        commission: goal.cents,
        status: "earned",
      });
    }
  }
  return out;
}

/** What a line credited this way is: a sale somebody brought, as opposed to a share, a bonus or a second tier. */
const BROUGHT: readonly Credit[] = ["click", "code", "buyer", "contact", "recurring"];

/** Whether this address is the affiliate's own: their inbox or their payout address, written any way (as isOwn in lib/affiliate-leads.ts). */
function ownAddress(affiliate: Pick<Affiliate, "email" | "paypal">, email: string): boolean {
  const person = canonicalEmail(email);
  return person === canonicalEmail(affiliate.email) || person === canonicalEmail(payAddress(affiliate));
}

/** Whether a buyer is the recruit or the affiliate who invited them, so no second tier is earned on their purchase. */
function tierOwn(recruit: Affiliate, up: Affiliate | undefined, email: string): boolean {
  return ownAddress(recruit, email) || Boolean(up && ownAddress(up, email));
}

/**
 * The second tier of a sale, decided when it is written down: {} for none to decide (an affiliate nobody invited) or
 * a buyer who is somebody else; tierOff when the buyer is the recruit or their inviter; buyerUnknown when the order
 * named no buyer, or the affiliates do not read (never denied nor paid on a guess). Two record reads at the most.
 */
async function tierFor(store: Store, aff: string, buyer: string): Promise<{ tierOff?: 1; buyerUnknown?: 1; selfUnknown?: 1; self?: true }> {
  const decided = await decideBuyer(store, aff, buyer);
  // Not known: both tiers wait (rule 30 on #3485), and the five-minute job reads the buyer again (settleUnconfirmed).
  if (decided === "unknown") return { buyerUnknown: 1, selfUnknown: 1 };
  // The affiliate's own purchase, as this exact read finds it. The writers' isSelf reads a stored record that does not
  // parse as no affiliate (self false), but this read finds it unknown (selfUnknown), so the sale waits out of what is
  // paid (settleLine, unconfirmed) until the job's re-read of the waiting sale or the creator decides it (Codex X6 on
  // #4413; tests/affiliate-tier-review.test.ts, M2).
  return { ...(decided.tierOff ? { tierOff: 1 as const } : {}), ...(decided.self ? { self: true as const } : {}) };
}

/**
 * Whether a buyer is the affiliate themselves (self) and whether the second tier is off (tierOff: the recruit or their
 * inviter), or "unknown" when the buyer is not known or a record does not read exactly (readAffiliateKnown, M2 of the
 * reviews of #3485: never "no such affiliate"). An affiliate with no record at all is nobody's: nothing to decide.
 * Two record reads at the most.
 */
async function decideBuyer(store: Store, aff: string, buyer: string): Promise<{ self: boolean; tierOff: boolean } | "unknown"> {
  const recruit = await readAffiliateKnown(store, aff);
  if (recruit === undefined) return "unknown";
  if (!recruit) return { self: false, tierOff: false };
  if (!buyer) return "unknown";
  const self = ownAddress(recruit, buyer);
  if (!recruit.by) return { self, tierOff: false };
  const up = await readAffiliateKnown(store, recruit.by.id);
  if (up === undefined) return "unknown";
  return { self, tierOff: tierOwn(recruit, up ?? undefined, buyer) };
}

/** Invoices paid from this time (epoch seconds, 9 November 2026 00:00 UTC) with no buyer's address wait for their second tier. */
export const TIER_BUYER_FROM = 1_794_182_400;

/** The second tier of a membership's invoice, decided as it is read (recurringReferrals). */
function tierOfInvoice(byId: Map<string, Affiliate>, aff: string, buyer: string, paidAt: number): { tierOff?: 1; buyerUnknown?: 1; selfUnknown?: 1 } {
  const recruit = byId.get(aff);
  if (!recruit) return {};
  // No address on an invoice paid since TIER_BUYER_FROM waits on both tiers (rule 30 on #3485) until the creator approves
  // it (approveUnconfirmed: approveRenewal writes it down, and the book then reads that sale, never the invoice again).
  if (!buyer) return paidAt >= TIER_BUYER_FROM ? { buyerUnknown: 1, selfUnknown: 1 } : {};
  return recruit.by && tierOwn(recruit, byId.get(recruit.by.id), buyer) ? { tierOff: 1 } : {};
}

const UNCONFIRMED_COUNTS = ["waited", "decided", "approved", "failed", "reads"] as const;
type UnconfirmedCount = (typeof UNCONFIRMED_COUNTS)[number];
const unconfirmedMonthKey = (month: string) => `nl:aff:unc:month:${month}`;
const UNCONFIRMED_MONTH_SECONDS = 400 * 86_400;

/**
 * The month's counts of the sales whose second tier waited for their buyer, for the owner's monthly report: numbers
 * only, no store and no person (the key is the month; a count is a whole number). Best effort and never throws: a
 * count that is lost is a count short, not a sale changed. waited: written waiting; decided: by the five-minute job;
 * approved: by the creator in person; failed: a read that did not answer; reads: requests made to find an address.
 */
async function countUnconfirmed(counts: Partial<Record<UnconfirmedCount, number>>, nowMs = Date.now()): Promise<void> {
  const key = unconfirmedMonthKey(new Date(nowMs).toISOString().slice(0, 7));
  const commands: (string | number)[][] = UNCONFIRMED_COUNTS.filter((name) => (counts[name] ?? 0) > 0).map((name) => ["HINCRBY", key, name, counts[name] as number]);
  if (!commands.length) return;
  await redisPipeline([...commands, ["EXPIRE", key, UNCONFIRMED_MONTH_SECONDS]]).catch((error) => console.error("counting the sales whose buyer was not confirmed failed", error instanceof Error ? error.message : ""));
}

/** The counts of one month ("2026-11"), each a whole number (0 when never counted), or null when not read. */
export async function unconfirmedMonth(month: string): Promise<Record<UnconfirmedCount, number> | null> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month) || !isRedisConfigured()) return null;
  try {
    // Read exactly (hashPairsExact): a reply missing or of another shape throws and reads as null, never as zero counts.
    const held = new Map(hashPairsExact(await redisPipeline([["HGETALL", unconfirmedMonthKey(month)]]), "the month's unconfirmed counts"));
    const out = {} as Record<UnconfirmedCount, number>;
    for (const name of UNCONFIRMED_COUNTS) {
      const raw = held.get(name);
      const n = raw === undefined ? 0 : Number(raw);
      if (!Number.isSafeInteger(n) || n < 0) return null;
      out[name] = n;
    }
    return out;
  } catch {
    return null;
  }
}

/**
 * Writes a waiting sale's decision only over exactly the text read (AFFILIATE_SWAP, a compare-and-set on the sales
 * hash), so the creator's approval and the sweep never write over each other and a sale deleted meanwhile never comes
 * back (the reviews of #3485, LOW). The decision only takes "buyerUnknown" away and may add "tierOff", so it is never
 * longer than what was read and takes no more of the store's room than the sale already holds; one that would be
 * longer is refused. "written", "changed" (another write or a deletion came first) or "unknown" (any other answer).
 */
async function decideOnce(statsId: string, ref: string, was: string, next: string): Promise<"written" | "changed" | "unknown"> {
  if (Buffer.byteLength(next, "utf8") > Buffer.byteLength(was, "utf8")) throw new Error("a sale's decision is never longer than the sale read");
  const reply = repliesFor(await redisPipeline([["EVAL", AFFILIATE_SWAP, 1, salesKey(statsId), ref, was, next]]), 1);
  if (reply?.[0] === 1) return "written";
  if (reply?.[0] === 0) return "changed";
  return "unknown";
}

/**
 * The creator approves in person the second tier of one sale whose buyer was not confirmed (the studio's "tier-confirm"):
 * the sale stops waiting, with no tierOff, so its tier joins the next payment batch. `ref` is the line's reference
 * ("tier2:<sale>") or the sale's own. "not-waiting" when it already was decided, "gone" when no such sale, "unknown"
 * when it is not a reference or the store does not answer. One read, then one write and a removal from the list.
 */
export async function approveUnconfirmed(store: Store, ref: string): Promise<"approved" | "not-waiting" | "gone" | "unknown"> {
  const sale = ref.startsWith("tier2:") ? ref.slice(6) : ref;
  if (!store.statsId || !isRedisConfigured() || !/^[A-Za-z0-9_:.-]{3,250}$/.test(sale)) return "unknown";
  const read = repliesFor(await redisPipeline([["HGET", salesKey(store.statsId), sale]]), 1);
  if (!read || (read[0] !== null && typeof read[0] !== "string")) return "unknown";
  // A membership's renewal is never written down: it is read from its invoice (M3 of the reviews of #3485).
  if (read[0] === null) return sale.startsWith("in_") ? approveRenewal(store, sale) : "gone";
  const kept = parseReferral(read[0]);
  if (!kept) return "unknown";
  if (!kept.buyerUnknown) return "not-waiting";
  const whole = JSON.parse(read[0]) as Record<string, unknown>;
  delete whole.buyerUnknown;
  delete whole.selfUnknown;
  // Written only over exactly the sale read: one decided meanwhile by the sweep, or deleted, is left as it is.
  const swapped = await decideOnce(store.statsId, sale, read[0], JSON.stringify(whole));
  if (swapped === "unknown") return "unknown";
  if (swapped === "changed") return "not-waiting";
  await redisPipeline([["ZREM", unconfirmedKey(store.statsId), sale]]).catch(() => undefined);
  await countUnconfirmed({ approved: 1 });
  return "approved";
}

/**
 * The creator approves a membership's renewal whose second tier waits because its invoice named no buyer (M3 of the
 * reviews of #3485): its invoice is read again from the creator's Stripe account, as recurringReferrals reads it, and
 * when its line still waits it is written down as a sale with no wait (HSETNX): from then the book reads that line,
 * never the invoice's again (readBook: one line, never two), so its tier joins the next payment batch. "gone" when
 * the invoice is not one of the store's lines, "not-waiting" when it does not wait (or was written meanwhile),
 * "unknown" when Stripe or a record does not answer for sure.
 */
async function approveRenewal(store: Store, invoiceId: string): Promise<"approved" | "not-waiting" | "gone" | "unknown"> {
  if (!store.stripeAccountId || !/^in_[A-Za-z0-9]{3,250}$/.test(invoiceId)) return "gone";
  let invoice: InvoiceLike;
  try {
    invoice = (await onAccount("GET", store.stripeAccountId, `/invoices/${invoiceId}?expand[]=payments`, undefined, AFF_SUB_STRIPE_VERSION)) as InvoiceLike;
  } catch (error) {
    if (error instanceof StripeError && error.status === 404) return "gone";
    console.error("reading a renewal to approve its second tier failed", error instanceof Error ? error.message : "");
    return "unknown";
  }
  if (!invoice || invoice.id !== invoiceId) return "unknown";
  const meta = invoice.parent?.subscription_details?.metadata ?? {};
  if (!meta.via || !AFFILIATE_ID_PATTERN.test(meta.via) || !saleHandles(store).has(meta.store ?? "")) return "gone";
  const recruit = await readAffiliateKnown(store, meta.via);
  if (recruit === undefined) return "unknown";
  if (recruit === null) return "gone";
  const up = recruit.by ? await readAffiliateKnown(store, recruit.by.id) : null;
  if (up === undefined) return "unknown";
  const byId = new Map<string, Affiliate>([[recruit.id, recruit], ...(up ? [[up.id, up] as [string, Affiliate]] : [])]);
  const titles = new Map([...(meta.product ? await readCardsFor(store, [meta.product]).catch(() => new Map<string, Card>()) : new Map<string, Card>())].map(([id, card]) => [id, card.title]));
  // Read exactly as the book reads it (takeInvoice), so the approval writes down the line the book showed waiting.
  const taken = await takeInvoice(store, invoice, saleHandles(store), byId, { pages: INVOICE_PAGES }, undefined);
  if (taken.kind === "unknown" || taken.kind === "stopped") return "unknown";
  if (taken.kind !== "line") return "gone";
  const line = referralOfKept(taken.line, titles);
  if (!line.buyerUnknown) return "not-waiting";
  const { buyerUnknown: _waits, selfUnknown: _self, ...decided } = line;
  void _waits;
  void _self;
  const written = await orderWriteIfStoreLive(
    store,
    [["HSETNX", salesKey(store.statsId as string), invoiceId, JSON.stringify(decided)]],
    storeIdCommand(store.sid)[1],
    ERASING_KEY,
    await erasingField(storeRef(store)),
  );
  if (!written) return "gone";
  if (written[0] !== 1) return written[0] === 0 ? "not-waiting" : "unknown";
  await countUnconfirmed({ approved: 1 });
  return "approved";
}

/** Orders of a store the five-minute job reads again for their buyer's address in one run (settleUnconfirmed). */
export const UNCONFIRMED_BATCH = 5;
/** Seconds before an order that gave no address is read again; an order Stripe or Redis did not answer for is read again after an hour. */
export const UNCONFIRMED_READ_AGAIN = 24 * 60 * 60;
/** Days after the sale that an order is read again by itself; past them it waits for the creator's own approval (approveUnconfirmed). */
export const UNCONFIRMED_DAYS = 14;
const UNCONFIRMED_RETRY = 60 * 60;
/** A read that failed is tried again within the hour for the sale's first day, then daily: about 37 reads of a sale at the most. */
const retryAfter = (saleAt: number, now: number): number => (now - saleAt < 86_400 ? UNCONFIRMED_RETRY : UNCONFIRMED_READ_AGAIN);

/**
 * The address the buyer of one sale gave, read from where the sale was made: "" when that record names none, a thrown
 * error when it does not answer or answers for another record. Stripe: one request (the checkout, the payment with its
 * charge, or the invoice); PayPal: the paid record; nothing else is asked.
 */
async function buyerOf(store: Store, ref: string, deadline: number | undefined): Promise<string> {
  const text = (x: unknown) => (typeof x === "string" ? x : "");
  if (ref.startsWith("paypal:")) {
    const paid = await readPaidExact(ref.slice(7));
    if (paid === "unknown") throw new UnknownReplyError("a PayPal order's paid record");
    return paid ? paid.email : "";
  }
  if (!store.stripeAccountId) throw new StripeUnknownError("a sale's account");
  const path = ref.startsWith("cs_") ? `/checkout/sessions/${ref}` : ref.startsWith("pi_") ? `/payment_intents/${ref}?expand[]=latest_charge` : ref.startsWith("in_") ? `/invoices/${ref}` : "";
  if (!path || !/^[A-Za-z0-9_]{3,250}$/.test(ref)) throw new StripeUnknownError("a sale's kind");
  const read = (await onAccount("GET", store.stripeAccountId, path, undefined, AFF_SUB_STRIPE_VERSION, undefined, pendingWait(deadline))) as Record<string, unknown>;
  if (!read || read.id !== ref) throw new StripeUnknownError("a sale's order");
  if (ref.startsWith("cs_")) return text((read.customer_details as { email?: unknown } | null | undefined)?.email);
  if (ref.startsWith("in_")) return text(read.customer_email);
  const charge = read.latest_charge && typeof read.latest_charge === "object" ? (read.latest_charge as { billing_details?: { email?: unknown } | null }) : null;
  return text(read.receipt_email) || text(charge?.billing_details?.email);
}

/**
 * The five-minute job's pass over a store's sales whose second tier waits as "buyer not confirmed" (buyerUnknown; owner,
 * through Claude 1, 9 November 2026, 15h42): at most UNCONFIRMED_BATCH due ones a run, each one request to where the
 * sale was made (buyerOf), decided as a new sale is (tierFor). An address found: the sale is rewritten without the
 * waiting mark, and with tierOff when the buyer is the recruit or their inviter; no address: read again after
 * UNCONFIRMED_READ_AGAIN; not answered: after an hour. Past UNCONFIRMED_DAYS, or already decided, a sale leaves the
 * list unread and, still waiting, stays for the creator (approveUnconfirmed). Nothing personal is kept. Run by the
 * sweep (lib/checkout-sweep.ts) for a store whose program is on.
 */
export async function settleUnconfirmed(store: Store, now = Math.floor(Date.now() / 1000), deadline?: number): Promise<{ decided: number; waiting: number; failed: number }> {
  const out = { decided: 0, waiting: 0, failed: 0 };
  const tally = { reads: 0 };
  try {
    return await settleUnconfirmedRun(store, now, deadline, out, tally);
  } finally {
    // What the run asked and what it decided, for the month's report, even when it ended on an error.
    await countUnconfirmed({ decided: out.decided, failed: out.failed, reads: tally.reads }, now * 1000);
  }
}

async function settleUnconfirmedRun(store: Store, now: number, deadline: number | undefined, out: { decided: number; waiting: number; failed: number }, tally: { reads: number }): Promise<{ decided: number; waiting: number; failed: number }> {
  if (!store.statsId || !isRedisConfigured()) return out;
  const statsId = store.statsId;
  const list = repliesFor(await redisPipeline([["ZRANGEBYSCORE", unconfirmedKey(statsId), "-inf", now, "LIMIT", 0, UNCONFIRMED_BATCH]]), 1);
  const refs = list ? stringList(list[0]) : null;
  if (!refs) throw new UnknownReplyError("the sales whose buyer is not confirmed");
  if (!refs.length) return out;
  const raws = repliesFor(await redisPipeline(refs.map((ref) => ["HGET", salesKey(statsId), ref])), refs.length);
  if (!raws) throw new UnknownReplyError("the sales whose buyer is not confirmed");
  const later = (ref: string, seconds: number) => ["ZADD", unconfirmedKey(statsId), now + seconds, ref];
  for (const [i, ref] of refs.entries()) {
    const raw = raws[i];
    if (raw !== null && typeof raw !== "string") {
      out.failed += 1;
      // Moved like a failed read (Claude 7's LEVE on #3485), so five such replies never hold the batch's place.
      await redisPipeline([later(ref, UNCONFIRMED_RETRY)]).catch(() => undefined);
      continue;
    }
    const sale = parseReferral(raw);
    // Not there any more, or decided already (by the creator, or by an earlier pass that lost its last write): off the list.
    if (!sale || !sale.buyerUnknown || sale.at < now - UNCONFIRMED_DAYS * 86_400) {
      await redisPipeline([["ZREM", unconfirmedKey(statsId), ref]]).catch(() => undefined);
      continue;
    }
    try {
      // Counted before it is asked, so a request that fails is counted too.
      tally.reads += 1;
      const buyer = await buyerOf(store, ref, deadline);
      if (!buyer) {
        await redisPipeline([later(ref, UNCONFIRMED_READ_AGAIN)]);
        out.waiting += 1;
        continue;
      }
      const decided = await decideBuyer(store, sale.aff, buyer);
      if (decided === "unknown") {
        await redisPipeline([later(ref, retryAfter(sale.at, now))]);
        out.waiting += 1;
        continue;
      }
      const whole = JSON.parse(raw as string) as Record<string, unknown>;
      delete whole.buyerUnknown;
      delete whole.selfUnknown;
      if (decided.tierOff) whole.tierOff = 1;
      if (decided.self) whole.self = true;
      // Written only over exactly the sale read: one the creator approved meanwhile, or deleted, is left as it is.
      const swapped = await decideOnce(statsId, ref, raw as string, JSON.stringify(whole));
      if (swapped === "unknown") throw new UnknownReplyError("a sale's tiers decided");
      if (swapped === "written") out.decided += 1;
      await redisPipeline([["ZREM", unconfirmedKey(statsId), ref]]).catch(() => undefined);
    } catch (error) {
      if (error instanceof PassTimeSpent) break;
      out.failed += 1;
      console.error("a sale's buyer could not be read; left waiting", ref, error instanceof Error ? error.message : "");
      await redisPipeline([later(ref, retryAfter(sale.at, now))]).catch(() => undefined);
    }
  }
  return out;
}

/** Whether a sale earns its affiliate's inviter a second tier: never on tierOff, waiting on buyerUnknown (tierLines, idleSweep). */
function tierOf(sale: Pick<Referral, "tierOff" | "buyerUnknown">): "off" | "waits" | "earns" {
  return sale.tierOff ? "off" : sale.buyerUnknown ? "waits" : "earns";
}

/**
 * The second tier: for each sale an affiliate brought that earns them
 * something, the affiliate who invited them earns the percent fixed when they
 * joined (Affiliate.by), of what was kept after refunds — on top, never out of
 * the first share. Three things keep it honest:
 *
 *   - one level only: it is read from sales the recruit brought, never from
 *     another second tier, a partner share or a bonus;
 *   - everything promised on one sale — both shares and any partner's —
 *     never passes the programme's cap;
 *   - nothing is earned on a recruit's sales while that recruit is held for
 *     the creator to look at, nor on sales made after the inviting affiliate
 *     was declined or removed;
 *   - nothing on what the inviting affiliate bought themselves through their
 *     recruit's link (the sale's tierOff), which would hand back to the two
 *     of them a share of their own money (Claude 5's audit, 9 November 2026).
 */
export function tierLines(everyone: Affiliate[], lines: Line[], flags: Map<string, HoldFlag[]>): Line[] {
  const byId = new Map(everyone.map((a) => [a.id, a]));
  // What partners take of each sale (written "<sale>:<partner>"), so all the shares of one sale stay under the cap together.
  const partners = new Map<string, number>();
  for (const line of lines) {
    if (line.how !== "partner") continue;
    const sale = line.ref.slice(0, line.ref.lastIndexOf(":"));
    partners.set(sale, (partners.get(sale) ?? 0) + line.rate);
  }
  const out: Line[] = [];
  for (const line of lines) {
    if (line.self || line.commission <= 0 || !BROUGHT.includes(line.how)) continue;
    const recruit = byId.get(line.aff);
    if (!recruit?.by || (flags.get(recruit.id) ?? []).length) continue;
    const up = byId.get(recruit.by.id);
    if (!up || up.id === recruit.id) continue;
    if (up.status !== "approved" && (up.status !== "removed" || line.at * 1000 > up.decidedAt)) continue;
    // Never on a purchase of the inviting affiliate's own through their recruit's link, nor of the recruit's own with
    // their payout address (tierOff, decided when it was written); waiting when its buyer was not known (buyerUnknown).
    const tier = tierOf(line);
    if (tier === "off") continue;
    const percent = Math.min(recruit.by.percent, MAX_COMMISSION - line.rate - (partners.get(line.ref) ?? 0));
    if (percent <= 0) continue;
    const settled = settleLine({ ref: `tier2:${line.ref}`, pi: line.pi, aff: up.id, at: line.at, product: line.product, title: line.title, base: line.base, total: line.total, currency: line.currency, rate: percent, self: false, how: "tier2" }, line.refunded);
    // Waiting whatever its refund or dispute status (M1 of the reviews of #3485): a partial refund never puts a tier
    // whose buyer is not confirmed in what is paid automatically (its own flag, unconfirmed, read by readBook's waiting).
    // Refunded in full it has nothing left to wait for.
    out.push(tier === "waits" && settled.commission > 0 ? { ...settled, status: "buyer not confirmed", unconfirmed: 1 as const } : settled);
  }
  return out;
}

/**
 * Why each affiliate's commission is held, if it is: a click from a paid
 * search ad the creator does not allow, since they last released it; or a
 * payout address, or an inbox written another way, that another affiliate
 * also has, unless the creator cleared it.
 */
export function holdFlags(store: Pick<Store, "affiliates">, everyone: Affiliate[], paidCount: Map<string, number>): Map<string, HoldFlag[]> {
  const out = new Map<string, HoldFlag[]>();
  for (const a of everyone) {
    const flags: HoldFlag[] = [];
    if (!store.affiliates.paidSearch && (paidCount.get(a.id) ?? 0) > (a.cleared?.paid ?? 0)) flags.push("paid-search");
    if (sharersOf(a, everyone).some((id) => !(a.cleared?.with ?? []).includes(id))) flags.push("same-address");
    if (flags.length) out.set(a.id, flags);
  }
  return out;
}

/**
 * The other records with this one's inbox or payout address, written any way:
 * approved, waiting, and also declined or removed, so a payout address set to
 * the inbox of someone the creator turned away is held too.
 */
function sharersOf(a: Affiliate, everyone: Affiliate[]): string[] {
  const mine = new Set([canonicalEmail(a.email), canonicalEmail(payAddress(a))]);
  return everyone
    .filter((b) => b.id !== a.id)
    .filter((b) => mine.has(canonicalEmail(b.email)) || mine.has(canonicalEmail(payAddress(b))))
    .map((b) => b.id);
}

/** The creator looked and lets what is held through: the paid-search clicks so far, and a shared address. */
export async function releaseHold(store: Store, id: string): Promise<Affiliate | null> {
  if (!store.statsId || !AFFILIATE_ID_PATTERN.test(id)) return null;
  const affiliate = await readAffiliate(store, id);
  if (!affiliate) return null;
  const [paid] = await redisPipeline([["HGET", paidClicksKey(store.statsId), id]]);
  const everyone = await listAffiliates(store);
  // Only what was released is changed, over exactly the record read: a share lowered meanwhile is kept.
  const changed = await changeAffiliate(store, id, (now) => ({ ...now, cleared: { paid: Number(paid) || 0, with: sharersOf(now, everyone) } }));
  return changed?.next ?? null;
}

/** What each kind of lead is called in the book's spreadsheet. */
const LEAD_KIND_WORDS: Record<LeadKind, string> = { signup: "Lead: email sign-up", free: "Lead: free product claimed", booking: "Lead: call that took place" };


/** The whole book as a spreadsheet: every sale and every payout, one per line. */
export function bookCsv(book: Book, all: Affiliate[]): string {
  const who = new Map(all.map((a) => [a.id, a]));
  const day = (seconds: number) => new Date(seconds * 1000).toISOString().slice(0, 10);
  const header = [
    "type",
    "date",
    "affiliate_email",
    "affiliate_code",
    "reference",
    "product",
    "paid_before_tax",
    "refunded",
    "commission_rate_percent",
    "commission",
    "status",
    "payout",
    "payout_reference",
    "currency",
    "campaign_channel",
    "campaign_name",
    "post_variant",
  ];
  const rows: (string | number)[][] = [
    ...book.lines.map((l) => [
      l.how === "tier2" ? "second tier" : l.how === "lead" ? "lead" : "sale",
      day(l.at),
      who.get(l.aff)?.email ?? "",
      who.get(l.aff)?.code ?? "",
      l.ref,
      l.how === "lead" ? `${LEAD_KIND_WORDS[l.lead?.kind ?? "signup"]}${l.title ? `: ${l.title}` : ""}` : l.title,
      plainAmount(l.base, l.currency),
      plainAmount(l.refunded, l.currency),
      l.rate,
      plainAmount(l.commission, l.currency),
      l.status,
      "",
      "",
      l.currency.toUpperCase(),
      l.promotion?.source ?? "",
      l.promotion?.campaign ?? "",
      l.promotion?.content ?? "",
    ]),
    ...book.payouts.map((p) => [
      "payout",
      p.date,
      who.get(p.aff)?.email ?? "",
      who.get(p.aff)?.code ?? "",
      p.id,
      "",
      "",
      "",
      "",
      "",
      "paid by you",
      plainAmount(p.cents, p.currency),
      p.reference,
      p.currency.toUpperCase(),
      "", "", "",
    ]),
  ];
  return [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") + "\r\n";
}

/**
 * A program's own numbers, for the affiliate directory when its creator
 * allowed them (lib/affiliate-setting.ts, AffiliateSetting.numbers): what an
 * affiliate deciding whether to apply most wants to know, and the thing no
 * program elsewhere shows before they join.
 *
 * Read from the same records the creator's book is (readBook), counted the
 * same way: clicks once per visitor a day; sales credited to an affiliate,
 * never their own purchases; what those sales earned at the share each was
 * made at, before any refund, because refunds are read from the creator's
 * Stripe account only when the book is opened; and what the creator wrote
 * down as paid. Only amounts in the store's own currency are added up.
 */
export type ProgramNumbers = {
  /** Affiliates approved today. */
  affiliates: number;
  /** Clicks counted, and the sales credited to a click. */
  clicks: number;
  clickSales: number;
  /** What the sales credited to a click earned, before refunds. */
  clickEarnedCents: number;
  /** Every sale credited to an affiliate (a click, a code or a buyer kept), and what they earned before refunds. */
  sales: number;
  earnedCents: number;
  /** What the creator wrote down as paid to affiliates. */
  paidCents: number;
  /** When the first affiliate was approved, in ms; 0 when none is. */
  since: number;
};

/**
 * A HGETALL reply as pairs, read exactly: a list of strings with an even
 * count, or UnknownReplyError. Never an empty hash from a reply that is
 * missing, cut short or of another shape (lib/redis-reply.ts).
 */
function exactPairs(reply: unknown, what: string): [string, string][] {
  const list = stringList(reply);
  if (!list || list.length % 2 !== 0) throw new UnknownReplyError(what);
  const out: [string, string][] = [];
  for (let i = 0; i < list.length; i += 2) out.push([list[i], list[i + 1]]);
  return out;
}

/** Whole cents from `least` up, held exactly (`1e999` parses to Infinity, `2 ** 53` is past exact). */
const wholeCents = (value: unknown, least: number): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= least;

/** A share as its writers store it: 0 to MAX_COMMISSION, two decimals when blended. */
const exactShare = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_COMMISSION;

/**
 * How a sale found its affiliate, as writeReferral writes it; absent on older records (then `byCode`, or a click).
 * "recurring" is a membership's first payment credited when its pending link was decided (creditFirstPayment;
 * Claude 4 on #3479): refused here, it made the program's numbers unreadable for good.
 */
const STORED_HOW = new Set<unknown>(["click", "code", "buyer", "partner", "contact", "recurring"]);

/** A total of the public numbers, or UnknownReplyError when it is not a whole number held exactly (never "$∞" or "$0"). */
function exactTotal(total: number, what: string): number {
  if (!Number.isSafeInteger(total) || total < 0) throw new UnknownReplyError(what);
  return total;
}

/** Absent (older records, in US dollars) or a three-letter code as Stripe writes it; anything else is of an unknown shape. */
const exactCurrency = (value: unknown): boolean => value === undefined || (typeof value === "string" && /^[a-z]{3}$/.test(value));

/**
 * One record of a program's public numbers, read exactly: what the shared
 * parser reads, or UnknownReplyError. The shared parsers drop a record they
 * cannot read and default a missing number to 0, which their other callers
 * rely on; the public numbers never show such a record as nothing or as 0.
 */
function exactAffiliate(raw: string): Affiliate {
  const affiliate = parseAffiliate(raw);
  if (!affiliate) throw new UnknownReplyError("a program's affiliate");
  return affiliate;
}

/**
 * A sale, read exactly as writeReferral writes it: its base in whole cents
 * from 0 up, its share from 0 to MAX_COMMISSION, its currency absent or
 * Stripe's code, `self` absent or true/false, `how` absent or one it writes
 * (`byCode` absent or true/false on older records).
 */
function exactReferral(raw: string): Referral {
  const referral = parseReferral(raw);
  const value = referral ? (JSON.parse(raw) as Record<string, unknown>) : null;
  if (
    !referral ||
    !value ||
    !wholeCents(value.base, 0) ||
    !exactShare(value.rate) ||
    !exactCurrency(value.currency) ||
    (value.self !== undefined && typeof value.self !== "boolean") ||
    (value.how !== undefined && !STORED_HOW.has(value.how)) ||
    (value.byCode !== undefined && typeof value.byCode !== "boolean")
  ) {
    throw new UnknownReplyError("a program's sale");
  }
  return referral;
}

/** A payment the creator wrote down, read exactly as addPayout writes it: whole cents from 1 up, its currency absent or Stripe's code. */
function exactPayout(raw: string): Payout {
  const payout = parsePayout(raw);
  const value = payout ? (JSON.parse(raw) as Record<string, unknown>) : null;
  if (!payout || !value || !wholeCents(payout.cents, 1) || !exactCurrency(value.currency)) throw new UnknownReplyError("a program's payment");
  return payout;
}

/**
 * Throws UnknownReplyError when a reply, or a record inside it, is not in its
 * exact shape, so the directory shows the program without numbers, never
 * with zeros (lib/affiliate-directory.ts, readDirectory).
 */
export async function programNumbers(store: Store): Promise<ProgramNumbers | null> {
  if (!store.statsId || !isRedisConfigured()) return null;
  const statsId = store.statsId;
  const replies = repliesFor(
    await redisPipeline([
      ["HGETALL", peopleKey(statsId)],
      ["HGETALL", clicksKey(statsId)],
      ["HGETALL", salesKey(statsId)],
      ["HGETALL", payoutsKey(statsId)],
    ]),
    4,
  );
  if (!replies) throw new UnknownReplyError("a program's numbers");
  const people = exactPairs(replies[0], "a program's affiliates");
  const clicks = exactPairs(replies[1], "a program's clicks").map(([, n]) => {
    // Written only by HINCRBY: a whole number from zero up, or of an unknown shape.
    const count = /^\d+$/.test(n) ? countOf(Number(n)) : null;
    if (count === null) throw new UnknownReplyError("a program's click count");
    return count;
  });
  const sales = exactPairs(replies[2], "a program's sales");
  const payouts = exactPairs(replies[3], "a program's payments");
  const approved = people.map(([, raw]) => exactAffiliate(raw)).filter((a) => a.status === "approved");
  const currency = store.currency.toLowerCase();
  const referrals = sales
    .map(([, raw]) => exactReferral(raw))
    .filter((r) => !r.self && (r.currency || "usd").toLowerCase() === currency);
  // Every sum is checked as it grows: once past exact, adding more can never bring it back.
  const total = (values: number[], what: string) => values.reduce((sum, n) => exactTotal(sum + exactTotal(n, what), what), 0);
  // commissionOn multiplies before it divides: past exact, the product rounds, and so would the commission.
  const earned = (r: Referral) => {
    if (!(r.base * r.rate <= Number.MAX_SAFE_INTEGER)) throw new UnknownReplyError("a program's earnings");
    return commissionOn(r.base, r.rate);
  };
  const byClick = referrals.filter((r) => r.how === "click");
  return {
    affiliates: approved.length,
    clicks: total(clicks, "a program's clicks"),
    clickSales: byClick.length,
    clickEarnedCents: total(byClick.map(earned), "a program's earnings"),
    sales: referrals.length,
    earnedCents: total(referrals.map(earned), "a program's earnings"),
    paidCents: total(
      payouts
        .map(([, raw]) => exactPayout(raw))
        .filter((p) => (p.currency || "usd").toLowerCase() === currency)
        .map((p) => p.cents),
      "a program's payments",
    ),
    since: approved.reduce((first, a) => (first === 0 || (a.decidedAt > 0 && a.decidedAt < first) ? a.decidedAt : first), 0),
  };
}

/** The most warnings and removals one store's sweep does in one run; the rest wait for the next day. */
export const MAX_IDLE_STEPS = 25;

/**
 * Whether a program can have idle affiliates removed at all (630 [HN6](3)):
 * not while it credits memberships and payment plans, whose payments are read
 * from Stripe's invoices when the book is opened and never written down as
 * sales, so an affiliate who brings only members would look idle.
 */
export function idleRemovalAllowed(setting: { recurring: number }): boolean {
  return !(setting.recurring > 0);
}

/** How long the idle sweep takes somebody its last reading of the invoices held as still held, without reading them again. */
export const IDLE_HELD_SECONDS = 7 * 24 * 60 * 60;
/** Who that reading held, and how many payments the creator had written down then: one more, and it is read again. */
const idleHeldKey = (statsId: string) => `nl:aff:${statsId}:held`;
function idleHeld(raw: unknown, payouts: number): Set<string> {
  try {
    const note: unknown = typeof raw === "string" ? JSON.parse(raw) : null;
    if (plainObject(note) && note.payouts === payouts && Array.isArray(note.ids)) return new Set(note.ids.filter(isText));
  } catch {
    // Not read as a note: the invoices are asked, as with none.
  }
  return new Set();
}

/** The four hashes the idle sweep judges by, and who its last reading held, read in one trip: the affiliates, the sales, the leads, the payments. */
async function readIdleBook(statsId: string): Promise<unknown[]> {
  // Read exactly (rule 24), as readBook reads them: a sale, lead or payment not read would take somebody still owed
  // for somebody owed nothing, and warn them out. Throws UnknownReplyError, and the store waits for tomorrow.
  const replies = repliesFor(await redisPipeline([
    ["HGETALL", peopleKey(statsId)],
    ["HGETALL", salesKey(statsId)],
    ["HGETALL", leadsKey(statsId)],
    ["HGETALL", payoutsKey(statsId)],
    ["GET", idleHeldKey(statsId)],
  ]), 5);
  if (!replies) throw new UnknownReplyError("the affiliate book");
  return replies;
}

/** Whether the store holds as many sales, leads and payments as `counts` says. Read exactly: a count that is not one throws. */
async function sameCounts(statsId: string, counts: { sales: number; leads: number; payouts: number }): Promise<boolean> {
  const now = repliesFor(await redisPipeline([salesKey, leadsKey, payoutsKey].map((key) => ["HLEN", key(statsId)])), 3)?.map(countOf);
  if (!now?.every((count) => count !== null)) throw new UnknownReplyError("the size of the affiliate book");
  return now[0] === counts.sales && now[1] === counts.leads && now[2] === counts.payouts;
}

/**
 * Who would be warned or removed (idleSweep), from the four hashes just read and, with `invoices`, what the paid
 * invoices earned; with it, how many sales, leads and payments that was judged on (sameCounts, AFFILIATE_SWAP_BOOK).
 * An invoice already written down as a sale (creditFirstPayment, approveUnconfirmed) is counted once, as the
 * sale says it, as in readBook.
 */
function idleBook(store: Store, replies: unknown[], now: number, days: number, invoices?: { lines: Referral[]; unlinked: string[] }) {
  const [peopleReply, salesReply, leadsReply, payoutsReply] = replies;
  const everyone = bookRecords(peopleReply, parseAffiliate, "the affiliates in the book");
  const inviter = new Map(everyone.filter((a) => a.by).map((a) => [a.id, a.by as { id: string; percent: number }]));
  const lastActive = new Map<string, number>();
  const owedHigh = new Map<string, number>();
  const foreign = new Set<string>();
  const active = (id: string, at: number) => lastActive.set(id, Math.max(lastActive.get(id) ?? 0, at));
  const earn = (id: string, cents: number) => owedHigh.set(id, (owedHigh.get(id) ?? 0) + Math.max(0, Math.ceil(cents)));
  const salesByMonth = new Map<string, number>();
  /** One sale, or one payment read from an invoice: activity, and what it could have earned, by the rules readBook pays by. */
  const count = (sale: Referral) => {
    if (sale.self) return;
    active(sale.aff, sale.at);
    if (sale.currency !== store.currency) foreign.add(sale.aff);
    earn(sale.aff, (sale.base * sale.rate) / 100);
    const up = inviter.get(sale.aff);
    // The second tier by the rule readBook pays it by (tierOf): none on the inviter's own purchase.
    if (up && tierOf(sale) !== "off") {
      active(up.id, sale.at);
      if (sale.currency !== store.currency) foreign.add(up.id);
      earn(up.id, (sale.base * up.percent) / 100);
    }
    if (sale.rate <= 0) return;
    // The month's goals (bonusLines), each once, at the sale that reaches it.
    const month = `${sale.aff}:${new Date(sale.at * 1000).toISOString().slice(0, 7)}`;
    const sold = (salesByMonth.get(month) ?? 0) + 1;
    salesByMonth.set(month, sold);
    for (const goal of store.affiliates.bonuses) if (sold === goal.sales) earn(sale.aff, goal.cents);
  };
  const sales = bookRecords(salesReply, parseReferral, "the sales in the book");
  const leads = bookRecords(leadsReply, parseLead, "the leads in the book");
  const payouts = bookRecords(payoutsReply, parsePayout, "the payouts in the book");
  for (const sale of sales) count(sale);
  const written = new Set(sales.map((sale) => sale.ref));
  for (const line of invoices?.lines ?? []) if (!written.has(line.ref)) count(line);
  // An invoice whose payment cannot be told is left out of the book, and the creator is told to check it by hand
  // (unlinkedInvoices): what it earned may be owed, to the affiliate and to who invited them.
  for (const aff of invoices?.unlinked ?? []) for (const id of [aff, inviter.get(aff)?.id]) if (id) foreign.add(id);
  for (const lead of leads) {
    active(lead.aff, lead.at);
    if (lead.state !== "reversed") earn(lead.aff, lead.cents);
    if (lead.currency !== store.currency) foreign.add(lead.aff);
  }
  const paid = new Map<string, number>();
  for (const payout of payouts) {
    if (payout.currency === store.currency) paid.set(payout.aff, (paid.get(payout.aff) ?? 0) + payout.cents);
  }
  const mayBeOwed = (id: string) => foreign.has(id) || (owedHigh.get(id) ?? 0) > (paid.get(id) ?? 0);
  const steps = everyone
    .filter((a) => a.status === "approved" && a.share === null && !mayBeOwed(a.id))
    .map((affiliate) => ({
      affiliate,
      step: idleStep(
        {
          status: affiliate.status,
          // Counted from their approval, or from when the creator switched this on, changed it or switched the
          // program back on, whichever is later: nobody is removed for a stretch that came before the rule.
          since: Math.max(Math.floor(affiliate.decidedAt / 1000), store.affiliates.idleOn ?? 0),
          lastSale: lastActive.get(affiliate.id) ?? 0,
          lastLead: 0,
          warnedAt: affiliate.warned ?? 0,
          onSince: store.affiliates.idleOn ?? 0,
        },
        days,
        now,
      ),
    }))
    .filter(({ step }) => step.do === "remove" || step.do === "warn");
  return { everyone, steps, counts: { sales: sales.length, leads: leads.length, payouts: payouts.length } };
}

/**
 * Removes an idle affiliate as the creator's "Remove" does (decide), over exactly the record read again and only while
 * the book has as many sales, leads and payments as it was judged on: "book" when it has not. "kept" when their record
 * is not the one judged any more (`same`), or they hold a dated share still running.
 */
async function removeIdle(
  store: Store,
  affiliate: Affiliate,
  counts: { sales: number; leads: number; payouts: number },
  now: number,
  same: (fresh: Affiliate) => boolean,
): Promise<"removed" | "kept" | "book"> {
  const statsId = store.statsId as string;
  const read = repliesFor(await redisPipeline([["HGET", peopleKey(statsId), affiliate.id]]), 1);
  if (!read || (read[0] !== null && typeof read[0] !== "string")) throw new UnknownReplyError("an affiliate's record");
  const fresh = read[0] === null ? null : parseAffiliate(read[0]);
  if (read[0] === null || !fresh || !same(fresh) || heldByTerm(fresh, now)) return "kept";
  const next = JSON.stringify(takenOut(fresh, "removed", now));
  const swapped = repliesFor(
    await redisPipeline([
      ["EVAL", AFFILIATE_SWAP_BOOK, 4, peopleKey(statsId), salesKey(statsId), leadsKey(statsId), payoutsKey(statsId), affiliate.id, read[0], next, counts.sales, counts.leads, counts.payouts],
    ]),
    1,
  );
  if (swapped?.[0] === 2) return "book";
  if (swapped?.[0] === 0) return "kept";
  if (swapped?.[0] !== 1) throw new UnknownWriteError("an affiliate's record swap");
  await rememberAffiliate(store.sid, fresh.email);
  return "removed";
}

/**
 * Removing approved affiliates who bring nothing, where the creator asked for
 * it (630 [HN6](3), lib/affiliate-idle-rules.ts idleStep): run once a day by
 * the affiliates' schedule (app/api/cron/affiliates), until `deadline` (ms).
 *
 * What it reads, five commands for the whole store: the affiliates, the
 * sales, the leads and the payments the creator wrote down, already kept and
 * bounded by the store's data room, with the note of who the invoices held the
 * last time; and, only when somebody not in it would be warned or removed, the
 * store's paid invoices (as readBook reads them), for IDLE_INVOICES_STUDIO_UNITS
 * of its studio requests, taken first. Whom they hold is noted for
 * IDLE_HELD_SECONDS, or until the creator writes a payment down, so somebody
 * owed for months does not cost the store those requests every day. A sale counts
 * from when it was credited, unless it was the affiliate's own purchase, and
 * counts for the affiliate who
 * invited its affiliate too (their second tier); a lead from when it was
 * confirmed, whatever was decided on it later, so a refund or a reversal never
 * brings an old warning back to life.
 *
 * Who is never warned or removed by it:
 *   - a partner holding a standing share (lib/partner-share.ts): their shares
 *     come from every sale of the product, not through a link;
 *   - anybody who may still be owed something: what their sales, second tier,
 *     leads, monthly goals and the instalments and membership payments read
 *     from the creator's Stripe invoices could have earned, before refunds and
 *     so on the high side, is more than the creator wrote down as paid to them
 *     (a sale in another currency counts as owed, and so does an invoice whose
 *     payment cannot be told). Removal takes them out of
 *     every later payment batch, so it waits until they are paid; and while
 *     those invoices were not all read, nobody is warned or removed. Nor while
 *     the creator's Stripe account is disconnected: what is owed is not known (a
 *     store that never had one has none to read). Removal waits, too, until every
 *     invoice was read again since the warning, so an old one paid late counts;
 *   - anybody, once a sale, a lead or a payment is added after the reading:
 *     they are counted again once Stripe answered, before the first warning
 *     (sameCounts), and in the same step as each removal (AFFILIATE_SWAP_BOOK),
 *     and the store waits for the next run. Only their number is compared: one
 *     already read and changed in those seconds, such as a reversed lead opened
 *     again, is not seen, and the creator can restore them;
 *   - every affiliate of a program that credits memberships (idleRemovalAllowed).
 *
 * The count starts no earlier than when the creator switched this on, changed
 * it or switched the program back on (idleOn), so nobody is removed for a
 * stretch that came before the rule or during a pause.
 *
 * What it does, at most MAX_IDLE_STEPS a run: removals first, then warnings.
 * A warning is sent only after the affiliate's record is read again and still
 * matches, by email in the store's language from the store's own emails; the
 * first one refused (the store's emails spent, or the provider declining)
 * ends the store's run for the day. Only a warning that went out is written
 * down, on the affiliate's record read again just before, as every writer of
 * that record does. On that date or after it, with still nothing, the same removal
 * as the creator's "Remove" (decide): their record stays, and the creator can
 * restore them, which starts the count again.
 *
 * `waiting`, and only then present, when the store was not looked at to the end: the
 * invoices were not all read (no time, no studio requests, or more of them than
 * one reading takes: the next goes on from there), its time ran out, or the book
 * changed. Not for those past MAX_IDLE_STEPS or a warning refused: that is a day's
 * work done. A reading that fails throws: the store was not swept.
 */
export async function idleSweep(store: Store, nowMs: number = Date.now(), deadline = Number.POSITIVE_INFINITY): Promise<{ warned: number; removed: number; waiting?: true }> {
  const done: { warned: number; removed: number; waiting?: true } = { warned: 0, removed: 0 };
  const began = Date.now();
  const wait = () => ({ ...done, waiting: true as const });
  const days = readIdleDays(store.affiliates.idle);
  if (days === 0 || !affiliatesOn(store) || !idleRemovalAllowed(store.affiliates)) return done;
  const statsId = store.statsId as string;
  const now = Math.floor(nowMs / 1000);
  const replies = await readIdleBook(statsId);
  let book = idleBook(store, replies, now, days);
  if (!book.steps.length) return done;
  // The instalments of a payment plan, and a membership's payments, earn too. They are read from the creator's Stripe
  // invoices, never written down as sales (recurringReferrals), and a plan sold while the program credited them goes on
  // paying after the creator turned that off. So before anybody is warned or removed they are counted as the sales
  // are: one paid is activity, and what it earned may still be owed. Read as readBook reads them, taking the store's
  // studio requests first. Not all read, or no room for the reading: what is owed is not known, which is never "nothing
  // owed", so nobody is warned or removed this run. A store that never had a Stripe account has none to read; one whose
  // account is disconnected (clearStripeAccount leaves when it was last asked) has some that cannot be. After another
  // account is connected, only that one's are read, here and in the book the creator pays from: what an instalment on
  // the one before it earned is in neither, and holds nobody.
  if (!store.stripeAccountId && store.stripeCheckedAt) return done;
  let allSince = Number.POSITIVE_INFINITY;
  if (store.stripeAccountId) {
    const held = idleHeld(replies[4], book.counts.payouts);
    const asked = book.steps.map(({ affiliate }) => affiliate.id);
    if (asked.every((id) => held.has(id))) return done;
    if (stripeWait(deadline) === null) return wait();
    if (!(await takeAllowance(store, "studio", IDLE_INVOICES_STUDIO_UNITS)).ok) return wait();
    const read = await recurringReferrals(store, book.everyone, Math.min(...book.everyone.map((a) => Math.floor(a.appliedAt / 1000))) - 86_400, deadline, false);
    if (!read.complete) return wait();
    // Stripe was waited on, for seconds. What was read before it still holds only while nothing was added to it.
    if (!(await sameCounts(statsId, book.counts))) return wait();
    book = idleBook(store, replies, now, days, read);
    allSince = read.allSince;
    const open = new Set(book.steps.map(({ affiliate }) => affiliate.id));
    const ids = asked.filter((id) => !open.has(id));
    // Only a saving: not written, the invoices are read again tomorrow.
    if (ids.length || held.size) await setWhileStoreLive(store, idleHeldKey(statsId), JSON.stringify({ payouts: book.counts.payouts, ids }), IDLE_HELD_SECONDS).catch((error) => console.error("noting who the invoices hold failed", error));
  }
  const steps = book.steps
    // Removals first: they were warned longest ago.
    .sort((x, y) => (x.step.do === y.step.do ? 0 : x.step.do === "remove" ? -1 : 1))
    .slice(0, MAX_IDLE_STEPS);

  const a = affiliatesWords(store.language);
  const locale = LANGUAGES[parseLanguage(store.language)].locale;
  const leads = store.affiliates.lead.kind !== "none";
  // Read again and still the very affiliate the snapshot saw: approved, not decided on, warned as it was.
  const same = (fresh: Affiliate | null, seen: Affiliate): fresh is Affiliate =>
    fresh !== null && fresh.status === "approved" && fresh.share === null && fresh.decidedAt === seen.decidedAt && (fresh.warned ?? 0) === (seen.warned ?? 0);
  for (const { affiliate, step } of steps) {
    if (Date.now() >= deadline) return wait();
    if (step.do === "remove") {
      // An invoice older than those last read whole may have been paid since the warning. Each day's reading goes on
      // with the whole of them, and this waits for it. One that began in the second of the warning came before it.
      if (allSince <= (affiliate.warned ?? 0)) {
        done.waiting = true;
        continue;
      }
      const removed = await removeIdle(store, affiliate, book.counts, now, (fresh) => same(fresh, affiliate));
      if (removed === "book") return wait();
      if (removed === "removed") done.removed += 1;
      continue;
    }
    const fresh = await readAffiliate(store, affiliate.id);
    if (!same(fresh, affiliate)) continue;
    if (step.do !== "warn" || !isSenderConfigured()) continue;
    const date = new Date(step.removeOn * 1000).toLocaleDateString(locale, { year: "numeric", month: "long", day: "numeric", timeZone: "UTC" });
    const sent = await sendEmail({
      meter: { by: "store", store, kind: "email" },
      from: `"${displayName(store.name)} via Marktmorgen" <${senderAddress()}>`,
      replyTo: store.email,
      to: fresh.email,
      subject: a.idleSubject(store.name, date),
      text: [a.idleBody(store.name, days, date, leads), "", a.approvedPage(`${SITE_URL}/@${store.handle}/affiliates`)].join("\n"),
    }).catch((error) => {
      console.error("warning an idle affiliate failed", error);
      return false;
    });
    // Refused past the store's emails, or not delivered: nobody is warned, so nobody is removed, and the store waits for tomorrow.
    if (sent !== true) break;
    // Only the warning is written, over exactly the record read, and only while it is still the affiliate the
    // snapshot saw: a share, a rate or an address written meanwhile is kept. Dated when it is written, not when this
    // run began: the invoices read in between were read before it (allSince).
    const warned = Math.floor((nowMs + Date.now() - began) / 1000);
    const changed = await changeAffiliate(store, affiliate.id, (again) => (same(again, affiliate) ? { ...again, warned } : null));
    if (changed?.next) done.warned += 1;
  }
  return done;
}
