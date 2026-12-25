/**
 * A creator's store: the handle, and the few facts the public page shows.
 *
 * Two records in Redis, both plain and both small:
 *
 *   nl:store:handle:<handle>  -> the store's key (below), written with NX so a
 *                                handle can never be taken twice
 *   nl:store:owner:<hash>     -> the store itself, as JSON
 *
 * The handle record is the lock. It is written first and only if free, so two
 * people asking for the same name at the same moment cannot both win.
 *
 * One account may run up to five stores. Every store is found by its key:
 *
 *   - an account's first store by its owner's sign-in email, exactly as every
 *     store was before there could be more than one, so a store made then
 *     is read, written and moved the way it always was;
 *   - every other store by "#" and an id of its own, which no email can be,
 *     so the two kinds of key never meet. It does not change when the owner
 *     moves to another address, because nothing in it is the address.
 *
 * Three small records tie them together:
 *
 *   nl:account:stores:<hash>  -> the ids of an account's other stores (a set)
 *   nl:store:id:<id>          -> the key of the store with that id, so a store
 *                                can be named in a cookie or a link by an id
 *                                that says nothing about who owns it
 *
 * Each store keeps its own handle, its own Stripe account, its own plan and
 * its own folders of files; nothing is shared between two stores but the
 * person who owns them. Every function below that takes a store's key calls
 * it `email` for the first kind and works the same for the second.
 */
import { type PlanDispute, parsePlanDispute, parsePlanDisputes, withPlanDispute } from "@/lib/plan-dispute-rules";
import { MAX_NAME_LENGTH, MAX_BIO_LENGTH, MAX_ADDRESSES, isFree, type StoreJoin, MAX_JOIN_HEADING, MAX_JOIN_LINE, parseJoin } from "@/lib/store-field-rules";
export { MAX_NAME_LENGTH, MAX_BIO_LENGTH, MAX_ADDRESSES, isFree, type StoreJoin, MAX_JOIN_HEADING, MAX_JOIN_LINE, parseJoin } from "@/lib/store-field-rules";
import { MAX_LINKS, type NumbersLink, parseLinks } from "@/lib/numbers-links";
import { type ShipProblem, type Shipping, shipProblem, readShippingSku } from "@/lib/shipping";
import { type CartDeal, NO_DEAL, parseCartDeal } from "@/lib/cart-rules";
import { HELD_INDEX, type HeldLink, parseHeldLinks } from "@/lib/takedown-hold";
import { type Video, parseVideo } from "@/lib/sales-page";
import { type FaqItem, parseFaq } from "@/lib/store-faq";
import { type FaqAddRefusal, faqAddition } from "@/lib/faq-from-inbox";
import { type StoreQuote, parseQuotes } from "@/lib/store-quotes-rules";
import { type Social, parseSocials } from "@/lib/store-socials";
import type { CallPackage } from "@/lib/call-package-rules";
import type { PodcastRef } from "@/lib/podcast-rules";
import { cache } from "react";
import { pointDomain } from "@/lib/domains";
import { rememberListing } from "@/lib/directory-index";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { type FencedChange, type Held, LockBusyError, applyIfHeld, deleteIfHeldOnly, holdLock, releaseLock, releaseLockStrict, setIfHeld, takeLock } from "@/lib/redis-lock";
import { storeLockWaitMs } from "@/lib/store-lock-wait";
import {CONTRACT_ADMISSION_COVERAGE,canonicalFinancialSnapshot} from "@/lib/contract-funding-rules";
import { type ProductFile } from "@/lib/product-file";
import {
  MAX_OPTIONS,
  MAX_OPTION_LABEL_LENGTH,
  MAX_STORE_OPTIONS,
  parseDetails,
  type ProductOption,
} from "@/lib/product-option";
import { type Recurring } from "@/lib/product-recurring";
import { type StoreLook, DEFAULT_LOOK, parseLook } from "@/lib/store-look";
import { PHOTO_ID_PATTERN } from "@/lib/photo-limits";
import { deletePhotos } from "@/lib/store-photo";
import { type CallSetup } from "@/lib/call-setup";
import { type Pixels, NO_PIXELS, parsePixels } from "@/lib/pixels";
import { type TaxSetting, NO_TAX, parseTax } from "@/lib/tax";
import { type RecoverySetting, NO_RECOVERY, parseRecovery } from "@/lib/recovery-setting";
import { type SaveOffer, NO_SAVE, parseSaveOffer } from "@/lib/save-offer";
import { parsePauseMonths } from "@/lib/membership-pause-rules";
import { type Dunning, DEFAULT_DUNNING, parseDunning } from "@/lib/dunning-rules";
import { type LeaveSetting, NO_LEAVE, parseLeave } from "@/lib/leave-rules";
import { NO_NUDGE, type Nudge, parseNudge } from "@/lib/member-health-rules";
import { NO_YEARLY_ASK, type YearlyAsk, parseYearlyAsk } from "@/lib/yearly-switch-rules";
import { type WinBack, NO_WINBACK, parseWinBack } from "@/lib/winback";
import { type ReturningCode, MAX_RETURNING_CODES, parseReturningCodes } from "@/lib/returning-code-rules";
import { type WelcomeOffer, NO_WELCOME_OFFER, parseWelcomeOffer } from "@/lib/welcome-offer";
import { type InboxSetting, NO_INBOX, parseInboxSetting } from "@/lib/inbox-rules";
import { type PastSale, type StoreSale, NO_SALE, parsePastSales, parseSale, withPastSale } from "@/lib/store-sale";
import { parseTiers } from "@/lib/tier-rules";
import { type AllowanceAnchor, type BillingPeriod, anchorAfter, isAllowanceAnchor, isPeriod } from "@/lib/allowance-window";
import { ENDED_INDEX } from "@/lib/plan-standing";
import { closesStore } from "@/lib/plan-closing-rules";
import { SHARING_INDEX } from "@/lib/platform-share";
import { PAYING_INDEX } from "@/lib/free-pool-rules";
import { shortLinksBackOn } from "@/lib/short-link-rest";
import { type Cycle, type Tier, parseCycle, parseTier } from "@/lib/plan";
import { COMMUNITY_ID } from "@/lib/community-text";
import { type Bump, MAX_BUMPS, type Plan, bumpTargets, canBeBumped, isOneOff, uncoveredOption } from "@/lib/product-extras";
import { type Funnel, type FunnelProblem, funnelProblem } from "@/lib/funnel";
import { type AffiliateSetting, parseAffiliateSetting } from "@/lib/affiliate-setting";
import { type ReviewAsk, parseReviewAsk } from "@/lib/review-ask";
import { type PwywProblem, pwywProblem } from "@/lib/pay-what-you-want";
import { type CheckoutField } from "@/lib/checkout-fields";
import { type Currency, DEFAULT_CURRENCY, currencyRule, parseCurrency, priceBounds, priceInRange, readMoney } from "@/lib/money";
import { type Intro, type IntroProblem, introProblem } from "@/lib/intro-price";
import { type Yearly, type YearlyProblem, yearlyProblem } from "@/lib/yearly-price";
import { type KeySetup, canHaveKeys } from "@/lib/key-setup";
import { type BundleProblem, bundleProblem, isBundle, pickProblem } from "@/lib/bundle-rules";
import { offerableAfterPaying } from "@/lib/bundles";
import { type DisplayStyle, type ProductImage } from "@/lib/product-image";
import { type PagePart, USUAL_ORDER, parseOrder } from "@/lib/store-order";
import { NO_TIPS, type StoreTips, parseTips } from "@/lib/store-tips";
import { type StoreKit, nextKit, parseKit } from "@/lib/store-kit";

/** One piece of content taken down after a notice (lib/takedown.ts). */
export type Strike = { at: string; what: string; report: string };

/** The kept record of what was taken down, made safe; newest first, at most 50. */
export function parseStrikes(raw: unknown): Strike[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is Record<string, unknown> => Boolean(s) && typeof s === "object")
    .map((s) => ({ at: typeof s.at === "string" ? s.at.slice(0, 30) : "", what: typeof s.what === "string" ? s.what.slice(0, 200) : "", report: typeof s.report === "string" ? s.report.slice(0, 40) : "" }))
    .filter((s) => s.at && s.what)
    .slice(0, 50);
}
import {
  MAX_LINK_TITLE_LENGTH,
  MAX_STORE_LINKS,
  type LinkImage,
  type StoreLink,
  parseStoreLinks,
} from "@/lib/store-link";
import {
  type Catalog,
  type CourseRef,
  type Item,
  type Listing,
  type Product,
  KIND,
  MAX_PRODUCTS,
  MAX_SUMMARY_LENGTH,
  MAX_TITLE_LENGTH,
  StoreFullError,
  buildHead,
  catalogRecord,
  emptyCatalog,
  headFrom,
  itemOf,
  listingOf,
  parseCatalog,
  productDrops,
  productCount,
  productIdFor,
  productIds,
  productWrites,
  productBytes,
  movedMark,
  movedCount,
  idsOfKind,
  readDelivery,
  readListing,
  readListings,
  readProduct,
  readProducts,
  runWrites,
  usedIds,
  hasProduct,
} from "@/lib/catalog";
import { type Announcement, type StoreSection, parseAnnouncement, parseSections, sectionsWithout } from "@/lib/store-sections";
import { type VisitUs, parseVisitUs, readVisitUs } from "@/lib/visit-us";
import { besideHeld, besideSwept, giveBeside, giveData, markBesideSwept, noteData, poolTakeCommands, roomSlots, takeBeside, takeData, takeDataCommands } from "@/lib/store-data";
import { BESIDE_PRODUCT_BYTES as BESIDE_PRODUCT, besidePoolFor } from "@/lib/store-data-rules";
import { standingOf } from "@/lib/plan-standing";
import { type Collection, type CollectionsProblem, MAX_PAIRS, collectionsWithout, parseCollections, readCollectionsInput, readProductIds } from "@/lib/store-collections";
import { type SitePage, parseSitePages, MAX_SITE_PAGES, slugProblem } from "@/lib/site-page-rules";
import { type AnswersSetting, NO_ANSWERS, parseAnswers } from "@/lib/answers-rules";
import { type AssistantPlan, type AssistantSetting, NO_ASSISTANT, parseAssistant, parseAssistantPlan } from "@/lib/store-assistant-rules";
import { type NextOfferSetting, NO_NEXT_OFFER, parseNextOffer } from "@/lib/next-offer-rules";
import { type AssistReminderSetting, NO_ASSIST_REMINDER, parseAssistReminder } from "@/lib/assistant-reminder-rules";
import { DEFAULT_FAIR, type FairPricing, parseFair } from "@/lib/fair-price";
import { type MemberPrices, NO_MEMBER_PRICES, parseMemberPrices } from "@/lib/member-price-rules";
import { DEFAULT_LANGUAGE, type LanguageCode, parseLanguage } from "@/lib/store-language";
import { type AdsServerPlatform, parseAdsServer } from "@/lib/ad-consent";
import { ATTRIBUTION_DAYS, type AttributionDays, DEFAULT_ATTRIBUTION_DAYS, parseAttributionDays } from "@/lib/attribution-rules";
import { parseEmbedSites, readEmbedSites } from "@/lib/embed-sites";
import { type OptionalEvent, isAlwaysOn, keptOff, parseOff } from "@/lib/notify-prefs-rules";

// What the rest of the site has always imported from here.
export { MAX_PRODUCTS, MAX_SUMMARY_LENGTH, MAX_TITLE_LENGTH, StoreFullError };
export type { CourseRef, Listing, Product };

/**
 * What an address may look like: 3 to 24 characters, starting and ending with
 * a letter or a number, with dots, hyphens and underscores allowed in between.
 *
 * Those three are there on purpose. A creator whose name everywhere else is
 * maria.souza or maria_souza should be able to keep it here instead of
 * inventing a different one for this store alone.
 */
import { HANDLE_PATTERN } from "@/lib/store-handle-pattern";
import { type ExitDestination, type ExitNotice, exitDestination, exitHoldSeconds, mayChooseExit, readExitNotice, releasedValue } from "@/lib/exit-redirect-rules";
export { HANDLE_PATTERN } from "@/lib/store-handle-pattern";



/** Names the site itself uses, or may use, so a store can never shadow one. */
const RESERVED = new Set([
  "about",
  "account",
  "admin",
  "api",
  "app",
  "blog",
  "contact",
  "creators",
  "demo",
  "docs",
  "for",
  "help",
  "home",
  "invite",
  "legal",
  "login",
  "marktmorgen",
  "mission",
  "new",
  "nimbus",
  "nimbuslabs",
  "platform",
  "pricing",
  "privacy",
  "proof",
  "refunds",
  "root",
  "settings",
  "signin",
  "signup",
  "solrenning",
  "store",
  "studio",
  "support",
  "terms",
  "www",
]);

/**
 * How many addresses one store may ever hold, counting the one it uses now.
 *
 * There is no waiting between changes: a creator who mistypes a name fixes it
 * a second later. The only limit is this one, and it exists because an old
 * address stays held by the store so its published links keep working —
 * without a ceiling, a single account could sit on every good name and leave
 * nothing for anyone else. It is a ceiling on what one store holds at once:
 * letting an address go frees the slot and hands the name back.
 */


/**
 * How long a released address stays dark before anyone may take it.
 *
 * Letting go of an address frees the slot at once, but the name does not go
 * straight back on the shelf. For a month it answers nothing at all, so a link
 * still printed somewhere leads to a dead end rather than to the store of a
 * stranger. The creator waits for nothing; only the next taker does.
 */
export const RELEASE_QUARANTINE_DAYS = 30;

/** Marks a name that was let go and is not owned by anyone yet. */
const RELEASED_PREFIX = "released:";

/*
 * Prices are held as whole numbers of the store's currency's smallest unit
 * (priceCents is cents for a store in dollars, yen for one in yen), so no
 * amount is ever a rounded float. What may be typed, and how it is written,
 * is the currency's own rule, in lib/money.ts.
 */

/**
 * A price of exactly nothing is the one amount below the minimum that is
 * allowed, and it means something different: the product is not sold, it is
 * given away for an email address. Nothing about it ever reaches Stripe.
 */


/** What a list id looks like: 32 hex characters, and nothing else. */
export const LIST_ID_PATTERN = /^[0-9a-f]{32}$/;

/** A fresh, unguessable id for a store's list of addresses. */
export function newListId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

/**
 * The most one store's record may weigh, in bytes.
 *
 * The products live in records of their own (lib/catalog.ts), so the store
 * record carries only their index, a page of cards and the store's own
 * settings, and every limit keeps it far under this. It stays as the
 * backstop it always was: a change that would take the record past it, and
 * make it bigger than it was, is refused with a sentence the creator can act
 * on; a change that makes it smaller is never refused.
 */
export const MAX_STORE_BYTES = 1_000_000;

/** What every email to a creator's list carries, as the law asks. */
export type MailSettings = {
  /** The name the email is from. */
  fromName: string;
  /** A postal address where the creator can be reached. */
  address: string;
  /**
   * The creator chose to show the address on the store's public policies page too (#1824). Typed for the footer
   * of list emails, it is often where the creator lives, so it is never public by default, only when this is exactly true.
   */
  onPolicies?: true;
};

export const MAX_MAIL_NAME = 60;
export const MAX_MAIL_ADDRESS = 200;

function parseMail(raw: unknown): MailSettings | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  const fromName = typeof value.fromName === "string" ? value.fromName.trim().slice(0, MAX_MAIL_NAME) : "";
  const address = typeof value.address === "string" ? value.address.trim().slice(0, MAX_MAIL_ADDRESS) : "";
  return fromName && address ? { fromName, address, ...(value.onPolicies === true ? { onPolicies: true as const } : {}) } : null;
}

/** The creator's own domain, on Pro. */
export type StoreDomain = {
  /** The bare host name, like shop.theirname.com. */
  name: string;
  addedAt: string;
  /** When we last saw it serving the store; empty until then. */
  liveAt: string;
};

function parseDomain(raw: unknown): StoreDomain | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.name !== "string" || !/^[a-z0-9.-]{4,253}$/.test(value.name)) return null;
  return {
    name: value.name,
    addedAt: typeof value.addedAt === "string" ? value.addedAt : "",
    liveAt: typeof value.liveAt === "string" ? value.liveAt : "",
  };
}

/**
 * The part of a store's community its record carries: where the community
 * is kept (lib/community.ts) and whether it is open. Everything else about it
 * lives in its own records, so the store page learns whether to show the way
 * in without reading any of them.
 */
export type CommunityRef = { id: string; on: boolean };

function parseCommunityRef(raw: unknown): CommunityRef | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || !COMMUNITY_ID.test(value.id)) return null;
  return { id: value.id, on: value.on === true };
}

export type Store = {
  handle: string;
  name: string;
  bio: string;
  /** The owner's sign-in address, whichever of their stores this is. */
  email: string;
  /**
   * The store's own id: 32 hex characters. What names it in a cookie, a link
   * or a team record. A store made before there were several has none until
   * its owner next opens the studio (ensureStoreId), and needs none till then.
   */
  sid: string;
  /**
   * Whether this is one of an account's other stores, kept under "#<sid>"
   * rather than under the owner's address (see the top of this file).
   */
  extra: boolean;
  createdAt: string;
  /** First explicit draft publication observed after activation tracking began; absent for older stores. */
  firstOfferPublishedAt?: string;
  /** True only for stores registered after activation tracking was installed. */
  activationTracked?: boolean;
  /**
   * The new address its owner chose before the store's closing day, shown
   * for EXIT_NOTICE_DAYS at its old addresses once the store is closed
   * (queue item 97 [D2-OPEN-EXIT]; lib/exit-redirect-rules.ts). Read whole
   * or dropped.
   */
  exitNotice?: ExitNotice;
  /** Addresses this store used before. They lead here until it lets them go. */
  previousHandles: string[];
  /**
   * Addresses this store let go of. They no longer lead here, but sales made
   * under them still carry them in Stripe, so every lookup of a store's sales
   * reads them too (saleHandles). Never pruned.
   */
  releasedHandles: string[];
  renamedAt: string;
  /**
   * The creator's own Stripe account, once they have connected it.
   *
   * We keep the identifier and nothing else. The account belongs to them, the
   * money lands in it, and disconnecting is theirs to do at any time.
   */
  stripeAccountId: string | null;
  /**
   * An account being opened at Stripe and not yet written here (Codex L-20261120-0258): written before Stripe is asked,
   * with the very address, name and country it is asked with and the attempt's id, which makes its idempotency key. A
   * press again reuses it while Stripe keeps its key (STRIPE_CONNECT_REUSE_SECONDS) and gets the same account back; the
   * store is not deleted or closed for a day after each press (STRIPE_CONNECT_HOLD_SECONDS). Past that day the record
   * may go, and an account Stripe made with an answer lost is then known only to Stripe and the creator (#5095).
   */
  stripeConnecting?: StripeConnecting;
  /**
   * The attempts to open the creator's Stripe account that were replaced (past STRIPE_CONNECT_REUSE_SECONDS, or by a
   * press in another country or with another address a day after the last one) or lapsed, newest last, at most STRIPE_CONNECT_REPLACED_KEPT:
   * an account Stripe made with a lost answer can be found only by its idempotency key, which holds the attempt's id
   * (Claude 1 2as's LOW 2 on #5095). Only the id, the country and the times: never the address or the name it was asked
   * with. Kept with the store's record and gone with it.
   */
  stripeConnectReplaced?: StripeConnectReplaced[];
  /**
   * Whether Stripe last told us that account can take a payment, and when we
   * asked. Kept as a snapshot so the studio does not have to call Stripe on
   * every page load, and shown with its date so it is never read as a promise
   * about this exact moment.
   */
  stripeChargesEnabled: boolean;
  stripeCheckedAt: string;
  /**
   * What the creator pays us, on our own Stripe account — the other side of
   * the two above, which are about their account.
   *
   * The identifiers are kept so the studio can ask Stripe the current state,
   * and `subscriptionActive` is the snapshot of that answer, so a buyer
   * opening a store page never waits on a call to Stripe.
   */
  stripeCustomerId: string | null;
  subscriptionId: string | null;
  subscriptionActive: boolean;
  subscriptionCheckedAt: string;
  /**
   * Which plan, and how often it is billed, as Stripe last said. A snapshot
   * like the one above, so a Pro feature can be switched on or off without a
   * call to Stripe.
   */
  tier: Tier;
  cycle: Cycle;
  /** When the free trial ends, in seconds; 0 when not in one. A snapshot too. */
  trialEnds: number;
  /**
   * The billing period Stripe last said this store paid for, in seconds, and
   * whether it renews (added 17 October 2026). Every monthly allowance is
   * counted in the store's own billing month (lib/allowance-window.ts); a
   * store that pays and has none written down has no window, so nothing that
   * costs money starts until the studio or the daily job reads it. Absent
   * from records written before.
   */
  period?: BillingPeriod | null;
  /**
   * The window the store's allowances were counted in when the period of its
   * subscription moved without a renewal (a change of billing interval: Stripe
   * starts a new period on that day), in milliseconds (9 November 2026). Its
   * allowances go on being counted in it and in whole months after it, so a
   * switch never starts them again (lib/allowance-window.ts, anchorAfter).
   * Written only by setSubscription, with the period, in one write; kept
   * while the subscription is the same. Null or absent: the period's own
   * months. One that cannot be read is kept as read, so nothing that costs
   * money starts on it, never dropped.
   */
  allowanceAnchor?: AllowanceAnchor | null;
  /**
   * Whether the plan is at the prices that go with a share of each sale
   * (lib/plan.ts isSharedPrice), as Stripe last said. False for a store that
   * subscribed before them, which keeps its price and pays no share
   * (lib/platform-share.ts).
   */
  shared: boolean;
  /**
   * When this store's plan was first seen to be over, as a date; empty while
   * a plan runs, and for a store that never started one. What a store may
   * keep and play goes by this (lib/plan-standing.ts).
   */
  planEndedAt: string;
  /**
   * When the renewal of the plan now running was first seen unpaid (Stripe's
   * `past_due`), in seconds; 0 while it is paid up (232 [CA1] unit 4). The
   * plan has not ended: what costs us to run stops (lib/plan-standing.ts,
   * costStandingOf; lib/billing.ts, isPaidUp) and starts again the moment
   * Stripe says it is paid. Absent from records written before.
   */
  renewalUnpaidSince?: number;
  /**
   * Disputes of payments the creator made to us for the plan, as the daily
   * job read them from Stripe (lib/plan-disputes.ts, 232 [CA1] unit 5). An
   * open one, or one decided for the creator until the period it paid for
   * ends, pauses what costs us to run (lib/plan-standing.ts, costsPaused).
   * Absent from records written before.
   */
  planDisputes?: PlanDispute[];
  /** How the creator's emails to their list are signed. Null until set up. */
  mail: MailSettings | null;
  /** The creator's own domain for the store, when they added one. */
  domain: StoreDomain | null;
  /**
   * What the store lists, in the order the creator put them in: an index and
   * the first page, with each product in records of its own
   * (lib/catalog.ts). Read them with readListings and readProducts there.
   */
  catalog: Catalog;
  /**
   * Links that are not for sale: the rest of the creator's life, in the order
   * they chose. Shown under what is for sale, because somebody who came to
   * buy should reach the thing they came for first.
   */
  links: StoreLink[];
  /**
   * Whether this store had a live discount code the last time we looked.
   *
   * The codes themselves live on the creator's Stripe account and are read
   * from there; this is only the answer to "should the checkout show a box to
   * type one into". It is a snapshot so that a buyer clicking buy never waits
   * on a call to Stripe, and being wrong costs nothing worse than an empty
   * box or a hidden one — never a wrong price, because the discount itself
   * is Stripe's arithmetic and not ours.
   */
  hasDiscounts: boolean;
  /**
   * Codes only for people who already bought from this store (554 [DS1],
   * unit 2; lib/returning-code-rules.ts): the word a buyer types and the
   * creator's own Stripe coupon it applies. Never a promotion code, so
   * Stripe's own box can never take one; the server checks the buyer's
   * earlier purchase first. Empty for every store until the creator makes one.
   */
  returningCodes: ReturningCode[];
  /**
   * Where the addresses collected by free products are kept.
   *
   * An id of its own rather than anything derived from the sign-in address,
   * because that address can move and the list has to move with the store
   * without being copied. Null until the store first gives something away.
   */
  listId: string | null;
  /**
   * The theme and the colour of the public page. Stores written before either
   * existed read back as the default look, which is the page they had.
   */
  look: StoreLook;
  /**
   * The creator's photo, when there is one. The picture itself is kept under
   * this id and served from an address that never changes for it, so a
   * browser may keep it for good; a new photo gets a new id.
   */
  photoId: string | null;
  /**
   * Photos kept under this store that its page does not show, until their
   * deletion is confirmed: one written before the store was pointed at it
   * (`gone` false, left alone for PHOTO_PENDING_SECONDS, as its write may
   * still be running), and one the store stopped showing (`gone` true).
   * Named here, each is deleted by the next upload (settlePhotos), erased
   * with the store when it closes (its id is one of the store's marks,
   * lib/closed-store-data.ts) and weighed with the store's data
   * (lib/data-recount.ts). At most PHOTO_LEFT_MAX; absent when none.
   */
  photoLeft?: PhotoLeft[];
  /**
   * Where this store's booked and held call times are kept. An id of its own,
   * made the first time a call is set up, so neither a new address nor a new
   * sign-in email moves anybody's booking.
   */
  callsId: string | null;
  /**
   * Where the counts of this store's visits are kept: an id of its own, so a
   * new address or a new sign-in email carries the history along.
   */
  statsId: string | null;
  /** The creator's own ad pixels, each null until they add it. */
  pixels: Pixels;
  /** Whether Stripe Tax adds sales tax at checkout, and whether prices include it. */
  tax: TaxSetting;
  /**
   * Whether a buyer who agreed at checkout to hear from the creator, and then
   * left without paying, gets one reminder (lib/checkout-recovery.ts). Off
   * for every store until its creator switches it on.
   */
  recovery: RecoverySetting;
  /**
   * The offer made once to a member on their way out of a membership
   * (lib/save-offer.ts). Off for every store until its creator sets one.
   */
  save: SaveOffer;
  /**
   * How many months a member may pause their membership for, instead of
   * cancelling it, from the page they manage it on (lib/membership-pause.ts):
   * 1, 2 or 3; 0 is off, which every store starts as.
   */
  pause: number;
  /**
   * What members are told when a payment fails, and before their card stops
   * working (lib/dunning-rules.ts): one email per failed payment and the card
   * notice, for every store until its creator chooses otherwise.
   */
  dunning: Dunning;
  /**
   * Whether the store's own page asks a member why before they cancel, and
   * answers with a pause, a cheaper plan or a way to write (lib/leave-rules.ts).
   * Off for every store until its creator turns it on.
   */
  leaving: LeaveSetting;
  /**
   * The come-back email to members who stopped coming (lib/member-health-rules.ts).
   * Off for every store until its creator turns it on, with a postal address.
   */
  nudge: Nudge;
  /**
   * The one email that offers monthly members the same membership's yearly
   * price (lib/yearly-ask.ts). Off until its creator turns it on, with a postal address.
   */
  yearlyAsk: YearlyAsk;
  /** Whether the weekly email opens with a few sentences written by AI from the week's numbers (lib/numbers-ask.ts). Off until turned on. */
  weeklyAi: boolean;
  /**
   * The ad platforms this store sends conversions to from the server, each
   * with an access token kept sealed apart (lib/ad-events.ts). Only which
   * ones, never a token, so a checkout knows without asking Redis.
   */
  adsServer: AdsServerPlatform[];
  /**
   * How many days after a visit a sale is still credited to where that visit
   * came from (lib/attribution-rules.ts): 7, 30, 60 or 90; 30 until changed.
   */
  attributionDays: AttributionDays;
  /** Whether each sale, and each alert (lib/store-alerts.ts), is posted to the store's Slack or Discord channel (lib/chat-summary.ts). Off until turned on. */
  chatSales: boolean;
  /**
   * The optional alert emails its owner switched off (lib/notify-prefs-rules.ts, queue item 601 [KB22] U6): none
   * until changed, so every alert is emailed as before. Kept here so each alert job follows the last saved choice
   * with the store it already holds, never a second reading. Account, payment, plan and legal emails never read it.
   * null: the kept value is present but not a list (keptOff), so optional alert emails are held, and each alert job
   * says so in the log, until the owner saves again.
   */
  alertEmailsOff: OptionalEvent[] | null;
  /**
   * The creator's own websites that may open the store's checkout card and
   * sign-up form over their pages with the checkout script, and be told what
   * happened (lib/embed-sites.ts): https origins, at most ten. None until added.
   */
  embedSites: string[];
  /**
   * The come-back offer emailed to somebody whose membership ended
   * (lib/winback.ts). Off for every store until its creator sets one.
   */
  winback: WinBack;
  /**
   * The welcome offer, with a deadline of each person's own, to whoever asks
   * for a free product (lib/welcome-offer.ts). Off until the creator sets one.
   */
  welcomeOffer: WelcomeOffer;
  /** The chat on the store's pages and the inbox's saved replies (lib/inbox-rules.ts). The chat is off until turned on. */
  inbox: InboxSetting;
  /** A sale across the store, with its start and end (lib/store-sale.ts). None until the creator sets one. */
  sale: StoreSale;
  /** Sales that ran before the one set now, for the marks on the numbers (lib/auto-marks.ts). */
  pastSales: PastSale[];
  /** Memberships a member can switch between, 2 to 6 product ids, or none (lib/tier-rules.ts). */
  tiers: string[];
  /** The store's community, once the creator has made one (lib/community.ts). */
  community: CommunityRef | null;
  /**
   * The store's affiliate programme: whether it is on, what it pays and for
   * how long a click counts (lib/affiliates.ts). Off until the creator
   * switches it on. The money itself never passes through here.
   */
  affiliates: AffiliateSetting;
  /**
   * What every price in the store is written and charged in (lib/money.ts).
   * Stores written before there was a choice read back as US dollars, which
   * is what they always charged in.
   */
  currency: Currency;
  /**
   * Whether buyers are emailed once, some days after buying, to ask for a
   * review (lib/review-requests.ts). Off until the creator switches it on.
   */
  reviewAsk: ReviewAsk;
  /**
   * Whether a buyer has ever reviewed anything here (lib/reviews.ts). Set once,
   * by the first review, so the store page reads the ratings only for a store
   * that has some, and a store without any keeps the store page's round trips
   * of lib/catalog.ts exactly as they were.
   */
  reviewed: boolean;
  /**
   * How many posts the store's blog has published (lib/store-blog.ts), so the
   * store page links to the blog without asking. 0 on every store written
   * before blogs existed.
   */
  posts: number;
  /** The creator's profiles elsewhere, under their name (lib/store-socials.ts). None on stores written before. */
  socials: Social[];
  /**
   * The sign-up box on the store page (lib/store-join.ts): whether it shows,
   * and the creator's own heading and line for it ("" means the store
   * language's words, lib/buyer-words/join.ts). Off on stores written before.
   */
  join: StoreJoin;
  /** The newest reviews with words, for "What buyers say" on the store page (lib/store-quotes.ts). */
  quotes: StoreQuote[];
  /** The contact form on the store page (lib/store-contact.ts), with the same shape as the sign-up box's settings. */
  contact: StoreJoin;
  /** "Support my work" on the store page (lib/store-tips.ts). Off on every store written before it existed. */
  tips: StoreTips;
  /** The media kit at /@handle/media-kit (lib/store-kit.ts). Off on every store written before it existed. */
  kit: StoreKit;
  /** Read-only links to the store's counted numbers, each with a password and an end (lib/numbers-links.ts). */
  numbersLinks: NumbersLink[];
  /**
   * Taken down after notices (lib/takedown.ts): the day the store's pages and
   * sales were switched off ("" while they are on; "unknown" when the stored
   * value is neither, read as off: rule 24), and every piece of
   * content taken down, newest first — the record a repeat infringer is
   * judged by.
   */
  suspended: string;
  strikes: Strike[];
  /**
   * Links taken down for a copyright notice and held until the counter-notice window ends (lib/takedown-hold.ts):
   * on no page, still counted against MAX_STORE_LINKS so one can always go back. `heldUnread` keeps, as stored, an
   * entry not in its exact shape, never acted on. Absent on stores that never had one.
   */
  heldLinks?: HeldLink[];
  heldUnread?: unknown[];
  /** The store's own questions and answers, on its page (lib/store-faq.ts). */
  faq: FaqItem[];
  /**
   * A welcome video under the store's name (added 9 October 2026): YouTube,
   * Vimeo or Loom, played on the page only when a visitor presses play
   * (components/video-embed.tsx). None on stores written before.
   */
  intro: Video | null;
  /**
   * The order of the parts of the page under the creator's name
   * (lib/store-order.ts), always whole. The usual order on every store
   * written before it could be changed.
   */
  order: PagePart[];
  /**
   * The free product offered once to a visitor about to leave (lib/exit-offer.ts),
   * or null for none. Off on every store written before it existed.
   */
  exitOffer: string | null;
  /**
   * Headings among the products on the store page, each starting at one
   * product (lib/store-sections.ts). Empty on every store written before
   * they existed, which is one unbroken list as it always was.
   */
  sections: StoreSection[];
  /**
   * Named groups of the store's products, each with a page of its own
   * (lib/store-collections.ts). Absent or empty on every store written before
   * they existed.
   */
  collections?: Collection[];
  /**
   * The store's own pages — About, Start here, Work with me — beside its
   * products (lib/site-page-rules.ts). Empty on every store written before
   * they existed.
   */
  sitePages: SitePage[];
  /** One line of the creator's own news across the top of the store page, or null. */
  announcement: Announcement | null;
  /**
   * "Visit us" under the products, for a business with an address (521
   * [LB2], lib/visit-us.ts): its address, opening hours and phone, as the
   * creator typed them; null on every store until its creator writes one.
   */
  visitUs: VisitUs | null;
  /**
   * Whether visitors' questions about a product are answered from its page
   * (lib/answers-rules.ts), and the creator's notes for those answers. Off on
   * every store until its creator switches it on.
   */
  answers: AnswersSetting;
  /**
   * The Store assistant (lib/store-assistant-rules.ts): whether its chat is
   * on, and the creator's notes for it. Off on every store until its creator
   * switches it on, and it answers only while the add-on is paid for.
   */
  assistant: AssistantSetting;
  /** What Stripe last said about the add-on's own subscription, or null when the store never had one. */
  assistantPlan: AssistantPlan | null;
  /**
   * The Store assistant's next product after a purchase (lib/next-offer-rules.ts):
   * whether it is suggested on the page after paying, and in the order's
   * confirmation email too. Off on every store until its creator switches it on.
   */
  nextOffer: NextOfferSetting;
  /**
   * The Store assistant's checkout reminder (lib/assistant-reminder-rules.ts):
   * whether its box is offered at checkout. Off on every store until its
   * creator switches it on.
   */
  assistReminder: AssistReminderSetting;
  /**
   * A lower price for buyers in countries where money buys less
   * (lib/fair-price.ts), and the deepest discount the creator accepts. Off
   * on every store until its creator switches it on.
   */
  fair: FairPricing;
  /**
   * Member and past-buyer prices (lib/member-price-rules.ts, 620 [SZ4]): the
   * creator's rules that a holder of one product pays less for others. Off
   * on every store until its creator switches it on.
   */
  memberPrices: MemberPrices;
  /** Every product in a cart cheaper once it holds a few (lib/cart-rules.ts). Off on every store until switched on. */
  cartDeal: CartDeal;
  /**
   * The language the store speaks to its buyers in (lib/store-language.ts):
   * every word on its pages the creator did not write, and Stripe's payment
   * page. English on every store until its creator picks another.
   */
  language: LanguageCode;
  /**
   * The country the visitor's connection is in, for the page drawn for them
   * now (lib/fair-price.ts, readCountry). Set by the store's pages from the
   * request, never stored: a record read from the database has none.
   */
  visitorCountry?: string;
  /**
   * Whether buyers who agree to hear from the creator are sent on to the
   * creator's own email platform (lib/email-sync.ts), and for which products.
   * Only this much is kept here, so a store page can offer the box without
   * reading anything else; the platform, its key and the rest of the settings
   * live in their own record. Null when no platform takes buyers.
   */
  emailSync: EmailSyncRef | null;
  /**
   * Whether some device of someone who runs this store wants a notification
   * for each sale (lib/phone-alerts.ts), so the five-minute job looks for
   * sales on this store even when nothing else would have it look.
   */
  phoneSales: boolean;
  /**
   * Whether a sales page asks a visitor about to go without buying what is
   * stopping them (components/page-depth.tsx, added 11 October 2026). Off
   * until the creator turns it on, because it is something their visitors see.
   */
  askWhyNot: boolean;
  /**
   * Whether the store's front page and product pages show its latest real
   * purchases, one at a time, without names (lib/recent-sales.ts, added
   * 13 October 2026). Off until the creator turns it on.
   */
  recentSales: boolean;
  /**
   * Whether the creator brought past buyers over from another platform
   * (lib/imported-purchases.ts). Set once, by the first such import, so the
   * list of purchases knows to look for them without reading anything.
   */
  pastBuyers: boolean;
  /**
   * The creator's own PayPal Business account, connected through PayPal's
   * onboarding for platforms (lib/paypal-sales.ts), so buyers can pay it
   * directly. Null when PayPal is not connected.
   */
  paypalSeller: PayPalSeller | null;
  /**
   * When PayPal was last disconnected (milliseconds since the epoch; 0 never), written in the same locked write that
   * clears the seller. A connect started at or before it is never finished by its way back, even when its mark could
   * not be ended (Codex X5 on #4345; lib/paypal-sales.ts, ONBOARDING_SECONDS).
   */
  paypalStoppedAt: number;
  /**
   * The PayPal account the store sold through until the creator disconnected it, and when (`at`, in milliseconds),
   * kept so the sweep can still ask PayPal about the orders it took: a pending payment that completes is handed over,
   * a refund takes the purchase back (lib/paypal-sales.ts, paypalMerchant). Kept at most PAYPAL_PAST_SECONDS after the
   * disconnection, and cleared as soon as no order of the store is left waiting on PayPal. Absent on stores written
   * before 12 November 2026, and on stores that never disconnected one.
   */
  paypalPast?: PayPalSeller | null;
};

/** A PayPal account a store sells through: PayPal's id for it, and when it was connected. */
export type PayPalSeller = { merchant: string; at: number };

function parsePayPalSeller(raw: unknown): PayPalSeller | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.merchant !== "string" || !/^[A-Z0-9]{8,20}$/.test(value.merchant)) return null;
  return { merchant: value.merchant, at: typeof value.at === "number" ? value.at : 0 };
}

/** The part of the email platform settings a store record carries. */
export type EmailSyncRef = { buyers: "all" | "some"; products: string[] };

function parseEmailSyncRef(raw: unknown): EmailSyncRef | null {
  if (!raw || typeof raw !== "object") return null;
  const value = raw as Record<string, unknown>;
  if (value.buyers !== "all" && value.buyers !== "some") return null;
  const products = Array.isArray(value.products)
    ? value.products.filter((id): id is string => typeof id === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(id)).slice(0, MAX_PRODUCTS)
    : [];
  return { buyers: value.buyers, products };
}

/**
 * Whether a buyer of this product who ticks the box to hear from the creator
 * is sent on to the creator's email platform. The checkout offers the box
 * when this is true, as it does when the creator writes to their list here.
 */
export function syncTakesBuyer(store: Pick<Store, "emailSync">, productId: string): boolean {
  const ref = store.emailSync;
  return ref !== null && (ref.buyers === "all" || ref.products.includes(productId));
}

/** The shape Stripe gives a connected account: acct_ and then base62. */
export const STRIPE_ACCOUNT_PATTERN = /^acct_[A-Za-z0-9]{8,64}$/;

/**
 * An attempt to open the creator's Stripe account (Store.stripeConnecting). `at` is when it was first written, which
 * starts the window its idempotency key is reused in; `pressedAt` the last press that asked Stripe with it, which starts
 * the day it holds the store (Claude 1 coordinator's MEDIUM 2 on #5095, 20261122T200809Z-claude-1-coord-b0d3); `sends`
 * how many presses have asked Stripe with its key, counted before each one, so it is closed after a refusal only when
 * the key had never been sent before (MEDIUM 1, 20261122T200746Z-claude-1-coord-305c).
 */
export type StripeConnecting = { id: string; country: string; email: string; name: string; at: string; pressedAt: string; sends: number };
/** A replaced or lapsed attempt (Store.stripeConnectReplaced): its id, its country, when it was first written and when it stopped being used. */
export type StripeConnectReplaced = { id: string; country: string; at: string; until: string };
/** How many replaced or lapsed attempts a store keeps: the newest, a few hundred bytes of its record at the most. */
export const STRIPE_CONNECT_REPLACED_KEPT = 5;
/**
 * How long an open attempt holds the store against its deletion and its closing (deleteStore, lib/closed-store-data.ts
 * prepareStore), from its last press: one day, the coordinator's choice on #5095 (20261122T070141Z-claude-1-coord-ce9a),
 * so a store is not kept from its owner's deletion longer than a lost answer needs to be pressed again. The same day
 * keeps a press in another country from replacing it (20261122T200809Z-claude-1-coord-b0d3).
 */
export const STRIPE_CONNECT_HOLD_SECONDS = 24 * 60 * 60;
/**
 * How long an open attempt is reused, from when it was first written: inside the 30 days Stripe keeps an API v2
 * idempotency key ("they occur within 30 days of each other", https://docs.stripe.com/api-v2-overview, read 22 November
 * 2026), with a day to spare, so a press again in the same country always asks with a key Stripe still knows and gets
 * back the account it made. Past that, asking with it may make a second account, so a new attempt replaces it.
 */
export const STRIPE_CONNECT_REUSE_SECONDS = 29 * 24 * 60 * 60;
const CONNECT_ATTEMPT_ID = /^[0-9a-f]{32}$/;
/**
 * An attempt as kept on the record, or undefined. One past STRIPE_CONNECT_REUSE_SECONDS from its first write, and past
 * the day its last press holds the store, is read as none (the coordinator's df44 on #5095; OWNER-20261124-0350, item
 * 5): it no longer holds the store and is never reused, so the creator's address and name it was asked with go at the
 * record's next save instead of staying for good. One past its 29 days but still inside that day is kept, never reused.
 */
function readConnecting(raw: unknown, now = Date.now(), anyAge = false): StripeConnecting | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const v = raw as Record<string, unknown>;
  if (typeof v.id !== "string" || !CONNECT_ATTEMPT_ID.test(v.id) || typeof v.country !== "string" || !/^[a-z]{2}$/.test(v.country) ||
      typeof v.email !== "string" || !v.email || v.email.length > 320 || typeof v.name !== "string" || v.name.length > 200 ||
      typeof v.at !== "string" || !Number.isFinite(Date.parse(v.at))) return undefined;
  // A press and a count not written (or not readable) are read as the first press having sent the key: never as a key
  // that never left, which would let a refusal close an attempt Stripe may hold an account for.
  const pressedAt = typeof v.pressedAt === "string" && Number.isFinite(Date.parse(v.pressedAt)) ? v.pressedAt : v.at;
  const sends = typeof v.sends === "number" && Number.isSafeInteger(v.sends) && v.sends >= 1 ? v.sends : 1;
  // Kept while it is reused, and for the day its last press holds the store (OWNER-20261124-0350, item 5): a press just
  // before the 29th day holds the store its whole day, and another save in that day keeps the attempt its answer needs.
  if (!anyAge && now - Date.parse(v.at) >= STRIPE_CONNECT_REUSE_SECONDS * 1000 && now - Date.parse(pressedAt) >= STRIPE_CONNECT_HOLD_SECONDS * 1000) return undefined;
  return { id: v.id, country: v.country, email: v.email, name: v.name, at: v.at, pressedAt, sends };
}
/**
 * The store with the attempt kept on its record whatever its age, for the answer to a press (finishStripeConnect,
 * clearStripeConnect) only: a press begun a moment before the attempt turned STRIPE_CONNECT_REUSE_SECONDS old and
 * answered a moment after is still that attempt's answer (Claude 4 3Rj's NIT on #5095), so the account is written or
 * the refusal closes it, never left for a press again with a new key. Both drop the attempt in the save they make, so
 * one past its age is never written back.
 */
function withAttemptOfAnyAge(store: Store, raw: string): Store {
  let kept: StripeConnecting | undefined;
  try {
    kept = readConnecting((JSON.parse(raw) as { stripeConnecting?: unknown }).stripeConnecting, Date.now(), true);
  } catch {
    kept = undefined;
  }
  return kept ? { ...store, stripeConnecting: kept } : store;
}
const REPLACED_DAY = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;
/** The replaced or lapsed attempts kept on a record, each read whole (an entry in another shape is not one), newest last. */
function readReplaced(raw: unknown): StripeConnectReplaced[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((v): v is StripeConnectReplaced => Boolean(v) && typeof v === "object" && !Array.isArray(v) &&
    typeof v.id === "string" && CONNECT_ATTEMPT_ID.test(v.id) && typeof v.country === "string" && /^[a-z]{2}$/.test(v.country) &&
    typeof v.at === "string" && REPLACED_DAY.test(v.at) && typeof v.until === "string" && REPLACED_DAY.test(v.until))
    .map((v) => ({ id: v.id, country: v.country, at: v.at, until: v.until }))
    .slice(-STRIPE_CONNECT_REPLACED_KEPT);
}
/** `list` with `attempt` added as replaced or lapsed at `until` (once per id), the newest STRIPE_CONNECT_REPLACED_KEPT kept. */
function withReplaced(list: StripeConnectReplaced[], attempt: Pick<StripeConnecting, "id" | "country" | "at">, until: string): StripeConnectReplaced[] {
  if (list.some((r) => r.id === attempt.id)) return list;
  return [...list, { id: attempt.id, country: attempt.country, at: attempt.at, until }].slice(-STRIPE_CONNECT_REPLACED_KEPT);
}
/**
 * The replaced attempts a record keeps, with its own attempt added when it has lapsed (past STRIPE_CONNECT_REUSE_SECONDS,
 * so read as none): the next save drops the attempt's address and name and keeps its id (Claude 1 2as's LOW 2 on #5095).
 */
function replacedOf(value: { stripeConnecting?: unknown; stripeConnectReplaced?: unknown }): StripeConnectReplaced[] {
  const kept = readReplaced(value.stripeConnectReplaced);
  const any = readConnecting(value.stripeConnecting, Date.now(), true);
  if (!any || readConnecting(value.stripeConnecting)) return kept;
  return withReplaced(kept, any, new Date(Date.parse(any.at) + STRIPE_CONNECT_REUSE_SECONDS * 1000).toISOString());
}
function sinceOf(when: string | undefined, now: number): number {
  const at = when ? Date.parse(when) : NaN;
  return Number.isFinite(at) ? now - at : Infinity;
}
/** Whether an attempt still holds the store: open, and pressed less than STRIPE_CONNECT_HOLD_SECONDS ago. */
export function connectingHolds(store: Pick<Store, "stripeConnecting">, now = Date.now()): boolean {
  return sinceOf(store.stripeConnecting?.pressedAt, now) < STRIPE_CONNECT_HOLD_SECONDS * 1000;
}
/** Whether an open attempt is still reused by a press again: written less than STRIPE_CONNECT_REUSE_SECONDS ago. */
export function connectingReusable(store: Pick<Store, "stripeConnecting">, now = Date.now()): boolean {
  return sinceOf(store.stripeConnecting?.at, now) < STRIPE_CONNECT_REUSE_SECONDS * 1000;
}

/** The same, for the customer and subscription that pay us. */
export const CUSTOMER_PATTERN = /^cus_[A-Za-z0-9]{6,64}$/;
export const SUBSCRIPTION_PATTERN = /^sub_[A-Za-z0-9]{6,64}$/;

export function normaliseHandle(raw: string): string {
  return raw.trim().replace(/^@+/, "").toLowerCase();
}

export type HandleProblem = "shape" | "reserved" | null;

export function handleProblem(handle: string): HandleProblem {
  if (!HANDLE_PATTERN.test(handle)) return "shape";
  if (RESERVED.has(handle)) return "reserved";
  return null;
}

/**
 * Addresses that could pass for Marktmorgen's own (568 [GD2] (j)): never claimed, never taken in a rename. Only
 * taking an address is refused here; a store that already holds one keeps working (storeForHandle reads
 * handleProblem), so no creator's store goes dark.
 */
const IMPERSONATING = new Set([
  "official", "security", "secure", "billing", "payments", "checkout", "staff", "team", "moderator", "verify",
  "verified", "trust", "safety", "abuse", "press", "status", "noreply", "no-reply", "helpdesk",
]);

/** What stops an address from being claimed or taken: its shape, the site's own names, or passing for ours. */
export function newAddressProblem(handle: string): HandleProblem {
  const problem = handleProblem(handle);
  if (problem) return problem;
  if (IMPERSONATING.has(handle) || handle.includes("marktmorgen") || handle.includes("solrenning")) return "reserved";
  return null;
}

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export const ownerKey = async (email: string) =>
  `nl:store:owner:${(await sha256Hex(`nimbus-store:${email.toLowerCase()}`)).slice(0, 40)}`;

/**
 * A store whose erasure has begun (Codex N1's HIGH on #3156): the closing walk (lib/closed-store-data.ts, prepareStore)
 * writes one field here, through the same fence as its first delete and before anything of the live store is deleted,
 * and closeStoreRecord removes it in the same fenced step as the record. While it is there no plan starts on the store
 * (setSubscription, withRestartPublicationRecord) and a plan paid for it is returned in full like one paid on its closing
 * day (lib/closing-plan-guard.ts, closingSince): a store half erased is never opened again. The field is the hash of
 * the store's ref, as its record key is, so no address is written in it.
 */
export const ERASING_KEY = "nl:closed:erasing";
export const erasingField = async (ref: string) => (await sha256Hex(`nimbus-erasing:${ref.toLowerCase()}`)).slice(0, 40);
/**
 * When this store's erasure began (ms), or null when it has not. Read exactly (rule 24): an answer that is neither nil
 * nor a whole number of ms throws, never read as "not erasing", so a plan is never started on a guess.
 */
export async function erasingSince(ref: string): Promise<number | null> {
  const read = repliesFor(await redisPipeline([["HGET", ERASING_KEY, await erasingField(ref)]]), 1);
  const raw = read?.[0];
  if (!read || (raw !== null && typeof raw !== "string")) throw new UnknownReplyError("whether a store's erasure has begun");
  if (raw === null) return null;
  if (!/^\d{1,16}$/.test(raw)) throw new UnknownReplyError("whether a store's erasure has begun");
  return Number(raw);
}

const handleKey = (handle: string) => `nl:store:handle:${handle}`;
/**
 * Whether a handle's key, as read, still leads to a store: not free, not held
 * back after a store was deleted or closed. For a reader that asks along with
 * other keys, such as the private calendar feed (lib/calendar-sync.ts).
 */
export const storeHandleKey = handleKey;
export const handleLeadsToStore = (raw: unknown): boolean => typeof raw === "string" && raw !== "" && !raw.startsWith(RELEASED_PREFIX);

/** The ids of an account's other stores. Deliberately not under nl:store:owner:. */
const accountKey = async (email: string) =>
  `nl:account:stores:${(await sha256Hex(`nimbus-account-stores:${email.toLowerCase()}`)).slice(0, 40)}`;

const storeIdKey = (sid: string) => `nl:store:id:${sid}`;

/** A store's own id: the same shape as the other ids a store carries. */
export const STORE_ID_PATTERN = /^[0-9a-f]{32}$/;

/**
 * How many stores one account may run, the first one included.
 *
 * Each is a subscription of its own, so the ceiling is not about money. It
 * is about what one person can look after: a sixth store is usually a store
 * nobody is answering buyers for.
 */
export const MAX_STORES_PER_ACCOUNT = 5;

/** What an account's other stores are kept under: "#" and the store's id. */
function extraRef(sid: string): string {
  return `#${sid}`;
}

/**
 * The key a store is kept under (see the top of this file): its owner's
 * address for an account's first store, "#<id>" for any other.
 */
export function storeRef(store: Pick<Store, "email" | "sid" | "extra">): string {
  return store.extra && STORE_ID_PATTERN.test(store.sid) ? extraRef(store.sid) : store.email;
}

/**
 * The folder in the file store that belongs to one store.
 *
 * Derived from the store's key — the owner's email for an account's first
 * store, "#<id>" for its others — so it cannot be guessed from a store
 * address, two stores of one owner never share a folder, and it is salted
 * differently from the Redis key so that seeing one never gives the other.
 */
export async function storeFolder(email: string): Promise<string> {
  return (await sha256Hex(`nimbus-files:${email.toLowerCase()}`)).slice(0, 32);
}

/**
 * The folder a store's product pictures live in.
 *
 * Salted differently again from the folder its paid files live in, because a
 * picture's address is public and must say nothing about where the files
 * that are paid for are kept.
 */
export async function imageFolder(email: string): Promise<string> {
  return (await sha256Hex(`nimbus-images:${email.toLowerCase()}`)).slice(0, 24);
}

/** A record's held links, and the entries it could not read, kept as they are (lib/takedown-hold.ts). */
function heldOf(value: Record<string, unknown>): Pick<Store, "heldLinks" | "heldUnread"> {
  const all = [...(Array.isArray(value.heldLinks) ? value.heldLinks : []), ...(Array.isArray(value.heldUnread) ? value.heldUnread : [])];
  const { held, unread } = parseHeldLinks(all);
  return { ...(held.length ? { heldLinks: held } : {}), ...(unread.length ? { heldUnread: unread } : {}) };
}

/** How many places in the list of links held links keep (lib/takedown-hold.ts). */
const heldPlaces = (store: Pick<Store, "heldLinks" | "heldUnread">) => (store.heldLinks?.length ?? 0) + (store.heldUnread?.length ?? 0);

/**
 * A store's allowance anchor as read: none, a whole one, or one that cannot be read, kept as an anchor that is never
 * a window (lib/allowance-window.ts isAllowanceAnchor), never dropped to none.
 */
function anchorRead(value: unknown): AllowanceAnchor | null {
  if (value === undefined || value === null) return null;
  return isAllowanceAnchor(value) ? { subscriptionId: value.subscriptionId, start: value.start, end: value.end } : { subscriptionId: "", start: 0, end: 0 };
}

/** The anchor as a field of the record: absent when there is none, so a record never switched reads and saves as before. */
function anchorField(anchor: AllowanceAnchor | null): { allowanceAnchor?: AllowanceAnchor } {
  return anchor ? { allowanceAnchor: anchor } : {};
}

function parseStore(raw: unknown): Store | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Store>;
    if (!value.handle || !value.name || !value.email) return null;
    // Stores from before there could be several have neither: each of them
    // is its owner's first store, kept under the owner's address.
    const sid = typeof value.sid === "string" && STORE_ID_PATTERN.test(value.sid) ? value.sid : "";
    return {
      handle: value.handle,
      name: value.name,
      bio: value.bio ?? "",
      email: value.email,
      sid,
      extra: value.extra === true && sid !== "",
      createdAt: value.createdAt ?? "",
      activationTracked: value.activationTracked === true,
      ...(typeof value.firstOfferPublishedAt === "string" && /^\d{4}-\d{2}-\d{2}T/.test(value.firstOfferPublishedAt) && Number.isFinite(Date.parse(value.firstOfferPublishedAt)) ? { firstOfferPublishedAt: value.firstOfferPublishedAt.slice(0, 30) } : {}),
      ...((notice) => (notice ? { exitNotice: notice } : {}))(readExitNotice(value.exitNotice)),
      previousHandles: Array.isArray(value.previousHandles)
        ? value.previousHandles.filter((h) => typeof h === "string")
        : [],
      releasedHandles: Array.isArray(value.releasedHandles)
        ? value.releasedHandles.filter((h) => typeof h === "string")
        : [],
      renamedAt: value.renamedAt ?? "",
      stripeAccountId:
        typeof value.stripeAccountId === "string" &&
        STRIPE_ACCOUNT_PATTERN.test(value.stripeAccountId)
          ? value.stripeAccountId
          : null,
      ...(readConnecting(value.stripeConnecting) ? { stripeConnecting: readConnecting(value.stripeConnecting) } : {}),
      ...(replacedOf(value).length ? { stripeConnectReplaced: replacedOf(value) } : {}),
      stripeChargesEnabled: value.stripeChargesEnabled === true,
      stripeCheckedAt: value.stripeCheckedAt ?? "",
      stripeCustomerId:
        typeof value.stripeCustomerId === "string" &&
        CUSTOMER_PATTERN.test(value.stripeCustomerId)
          ? value.stripeCustomerId
          : null,
      subscriptionId:
        typeof value.subscriptionId === "string" &&
        SUBSCRIPTION_PATTERN.test(value.subscriptionId)
          ? value.subscriptionId
          : null,
      subscriptionActive: value.subscriptionActive === true,
      subscriptionCheckedAt: value.subscriptionCheckedAt ?? "",
      // Every store from before there were two plans is on the one there was.
      tier: parseTier(value.tier) ?? "creator",
      cycle: parseCycle(value.cycle) ?? "month",
      trialEnds: typeof value.trialEnds === "number" && value.trialEnds > 0 ? value.trialEnds : 0,
      // Records from before the period was kept have none: no billing month is known.
      period: isPeriod((value as { period?: unknown }).period) ? { ...((value as { period: BillingPeriod }).period) } : null,
      // Records from before it, and every plan never switched mid-period, have none. One that cannot be read stays as
      // read: lib/allowance-window.ts then lets in to nothing, never to the period's own fresh window.
      ...anchorField(anchorRead((value as { allowanceAnchor?: unknown }).allowanceAnchor)),
      // Every store from before there was a share pays none.
      shared: value.shared === true,
      // Stores written before this was kept have none: read as never ended.
      planEndedAt: typeof value.planEndedAt === "string" && !Number.isNaN(Date.parse(value.planEndedAt)) ? value.planEndedAt : "",
      // Records from before this was kept have none: read as paid up.
      renewalUnpaidSince: Number.isSafeInteger((value as { renewalUnpaidSince?: unknown }).renewalUnpaidSince) && ((value as { renewalUnpaidSince: number }).renewalUnpaidSince) > 0 ? (value as { renewalUnpaidSince: number }).renewalUnpaidSince : 0,
      // Records from before this was kept have none.
      planDisputes: parsePlanDisputes((value as { planDisputes?: unknown }).planDisputes),
      mail: parseMail(value.mail),
      domain: parseDomain(value.domain),
      // A record from before products had records of their own still
      // carries them itself, and is read from them until it is moved.
      catalog: parseCatalog((value as { catalog?: unknown }).catalog, (value as { products?: unknown }).products),
      // Stores written before links existed simply have none, which is the
      // same as a store nobody has added one to yet.
      links: parseStoreLinks(value.links),
      hasDiscounts: value.hasDiscounts === true,
      // Stores written before these existed have none; an entry in any other shape is dropped, never applied.
      returningCodes: parseReturningCodes((value as { returningCodes?: unknown }).returningCodes),
      listId:
        typeof value.listId === "string" && LIST_ID_PATTERN.test(value.listId)
          ? value.listId
          : null,
      look: parseLook(value.look),
      photoId:
        typeof value.photoId === "string" && PHOTO_ID_PATTERN.test(value.photoId)
          ? value.photoId
          : null,
      ...photoLeftOf((value as { photoLeft?: unknown }).photoLeft),
      callsId:
        typeof value.callsId === "string" && LIST_ID_PATTERN.test(value.callsId)
          ? value.callsId
          : null,
      statsId:
        typeof value.statsId === "string" && LIST_ID_PATTERN.test(value.statsId)
          ? value.statsId
          : null,
      pixels: parsePixels(value.pixels),
      tax: parseTax(value.tax),
      // Stores written before reminders existed have them off, as every
      // store does until its creator says otherwise.
      recovery: parseRecovery(value.recovery),
      // Stores written before the offer existed have none, as every store
      // does until its creator sets one.
      save: parseSaveOffer(value.save),
      pause: parsePauseMonths(value.pause),
      dunning: parseDunning(value.dunning),
      leaving: parseLeave(value.leaving),
      nudge: parseNudge(value.nudge),
      yearlyAsk: parseYearlyAsk(value.yearlyAsk),
      weeklyAi: value.weeklyAi === true,
      adsServer: parseAdsServer(value.adsServer),
      attributionDays: parseAttributionDays(value.attributionDays),
      chatSales: value.chatSales === true,
      alertEmailsOff: keptOff(value.alertEmailsOff),
      embedSites: parseEmbedSites(value.embedSites),
      winback: parseWinBack(value.winback),
      welcomeOffer: parseWelcomeOffer(value.welcomeOffer),
      inbox: parseInboxSetting(value.inbox),
      // The currency's smallest charge goes with the sale and the fair price, set again on every read (DISC-S-1).
      sale: { ...parseSale(value.sale), floorCents: currencyRule(parseCurrency(value.currency)).minCharge },
      pastSales: parsePastSales(value.pastSales),
      tiers: parseTiers(value.tiers),
      // Stores written before communities existed simply have none.
      community: parseCommunityRef(value.community),
      affiliates: parseAffiliateSetting(value.affiliates),
      currency: parseCurrency(value.currency),
      // Stores written before review requests existed do not send them.
      reviewAsk: parseReviewAsk(value.reviewAsk),
      // Stores written before reviews existed have none.
      reviewed: value.reviewed === true,
      socials: parseSocials(value.socials),
      join: parseJoin(value.join),
      quotes: parseQuotes(value.quotes),
      contact: parseJoin(value.contact),
      tips: parseTips(value.tips),
      kit: parseKit(value.kit),
      numbersLinks: parseLinks(value.numbersLinks),
      // On only when nothing or "" is stored (noteTakedown writes "" or a day). Any other value is unknown
      // and reads as switched off, never as on (rule 24); switching the store back on writes "" again.
      suspended:
        value.suspended === undefined || value.suspended === ""
          ? ""
          : typeof value.suspended === "string" && /^\d{4}-\d{2}-\d{2}/.test(value.suspended)
            ? value.suspended
            : "unknown",
      strikes: parseStrikes(value.strikes),
      ...heldOf(value as Record<string, unknown>),
      faq: parseFaq(value.faq),
      intro: parseVideo(value.intro),
      order: parseOrder(value.order),
      posts: typeof value.posts === "number" && Number.isInteger(value.posts) && value.posts > 0 ? Math.min(value.posts, 10_000) : 0,
      exitOffer: typeof value.exitOffer === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(value.exitOffer) ? value.exitOffer : null,
      sections: parseSections(value.sections),
      collections: parseCollections(value.collections),
      sitePages: parseSitePages(value.sitePages),
      announcement: parseAnnouncement(value.announcement),
      visitUs: parseVisitUs(value.visitUs),
      answers: parseAnswers(value.answers),
      assistant: parseAssistant(value.assistant),
      assistantPlan: parseAssistantPlan(value.assistantPlan),
      nextOffer: parseNextOffer(value.nextOffer),
      assistReminder: parseAssistReminder(value.assistReminder),
      fair: { ...parseFair(value.fair), floorCents: currencyRule(parseCurrency(value.currency)).minCharge },
      // Stores written before member prices existed have none.
      memberPrices: parseMemberPrices(value.memberPrices),
      cartDeal: parseCartDeal(value.cartDeal),
      // Stores written before a store could pick its language speak English.
      language: parseLanguage(value.language),
      // Stores written before either existed send nothing anywhere.
      emailSync: parseEmailSyncRef(value.emailSync),
      phoneSales: value.phoneSales === true,
      askWhyNot: value.askWhyNot === true,
      recentSales: value.recentSales === true,
      // Stores written before imports existed brought nobody over.
      pastBuyers: value.pastBuyers === true,
      // Stores written before PayPal selling existed sell through Stripe only.
      paypalSeller: parsePayPalSeller(value.paypalSeller),
      // Stores written before this existed were never disconnected after it.
      paypalStoppedAt: Number.isSafeInteger(value.paypalStoppedAt) && (value.paypalStoppedAt as number) > 0 ? (value.paypalStoppedAt as number) : 0,
      paypalPast: parsePayPalSeller(value.paypalPast),
    };
  } catch {
    return null;
  }
}

/**
 * The store kept under one key (see the top of this file): an account's first
 * store when given the owner's address, any store when given "#<id>".
 */
export async function storeForEmail(
  email: string | null,
): Promise<Store | null> {
  return storeForEmailSeen(email, null);
}

/**
 * storeForEmail, handing the one read it makes (its commands and its reply) to `seen`, for a caller that pays for
 * what that read moved (lib/affiliates.ts, the 90% cap's reads).
 */
export async function storeForEmailSeen(
  email: string | null,
  seen: ((commands: (string | number)[][], reply: unknown) => void) | null,
): Promise<Store | null> {
  if (!email || !isRedisConfigured()) return null;
  const commands: (string | number)[][] = [["GET", await ownerKey(email)]];
  const reply = await redisPipeline(commands);
  seen?.(commands, reply);
  if (!Array.isArray(reply) || reply.length !== 1) return null;
  const store = parseStore(reply[0]);
  // A readable record must belong to this exact owner key. Preserve legacy
  // first-store records and case-insensitive email lookup; extra stores must
  // still be addressed by their own persistent id.
  if (!store || typeof store.email !== "string" ||
      storeRef(store).toLowerCase() !== email.toLowerCase()) return null;
  return store;
}

/**
 * Whether a store's record is kept under this ref: false only when Redis answers that no record is there, true when
 * one is, and null for anything else (rule 24): an unknown reply is never taken for a store that is gone.
 */
export async function storeRecordKept(ref: string): Promise<boolean | null> {
  if (!ref || !isRedisConfigured()) return null;
  const replies = repliesFor(await redisPipeline([["EXISTS", await ownerKey(ref)]]), 1);
  const there = replies ? countOf(replies[0]) : null;
  return there === 0 ? false : there === 1 ? true : null;
}

/**
 * Whether an address has a store under it, by one EXISTS of its owner key and
 * nothing read: true, false, or null when the answer could not be read
 * (lib/inbound-mail.ts, the announcements' reserve for a From that has a store).
 */
export async function ownsAStore(email: string): Promise<boolean | null> {
  if (!email || !isRedisConfigured()) return null;
  try {
    const [found] = await redisPipeline([["EXISTS", await ownerKey(email)]]);
    return found === 1 ? true : found === 0 ? false : null;
  } catch {
    return null;
  }
}

/** The most store names one inbound announcement is looked up by, in its one MGET (lib/inbound-mail.ts). */
export const STORE_NAMES_LOOKED_UP = 20;

/**
 * Whether any of these names is a store's, by one MGET of their name keys and no store record read (lib/inbound-mail.ts:
 * support@ announced beside an address on the creators' domain; Codex P's review of #3481, HIGH). A name that is no
 * store name at all (handleProblem) is not looked up; a name let go (RELEASED_PREFIX) leads to no store. At most
 * STORE_NAMES_LOOKED_UP names, the first ones. False with nothing to look up, and then no command. Any reply not in
 * MGET's exact shape (one reply, a list of one string or nil per name) throws UnknownReplyError (rule 24): unknown is
 * never "no store".
 */
export async function anyStoreNamed(handles: readonly string[]): Promise<boolean> {
  const names = [...new Set(handles.map((one) => one.toLowerCase()))].filter((one) => !handleProblem(one)).slice(0, STORE_NAMES_LOOKED_UP);
  if (names.length === 0) return false;
  if (!isRedisConfigured()) throw new UnknownReplyError("store names (no database)");
  const read = repliesFor(await redisPipeline([["MGET", ...names.map(handleKey)]]), 1);
  const values = read ? repliesFor(read[0], names.length) : null;
  if (!values || !values.every((value) => value === null || typeof value === "string")) throw new UnknownReplyError("store names (MGET)");
  return values.some((value) => typeof value === "string" && value !== "" && !value.startsWith(RELEASED_PREFIX));
}

/**
 * A store's record read exactly (rule 24): the store, or null only on Redis's
 * own nil. Any other reply, or a record that does not parse, throws
 * UnknownReplyError, never "no store": the closing walk never takes a deleted
 * store whose record may still stand (lib/closed-store-data.ts, admitDeleted).
 */
export async function storeExactly(ref: string): Promise<Store | null> {
  const read = repliesFor(await redisPipeline([["GET", await ownerKey(ref)]]), 1);
  const raw = read?.[0];
  if (!read || (raw !== null && typeof raw !== "string")) throw new UnknownReplyError("a store's record");
  if (raw === null) return null;
  const store = parseStore(raw);
  if (!store) throw new UnknownReplyError("a store's record");
  return store;
}

/**
 * The store kept under one ref, read exactly (rule 24), for a caller that takes the store out of a line when it is
 * gone: null only when Redis answers nil for its key. A reply of another shape, a record that does not parse or a
 * record under that key for another owner throws UnknownReplyError, and a request that fails throws as it did; none
 * of them is "no store" (releaseRestarted, lib/closing-holds.ts; Codex G on #3672).
 */
export async function storeForRefExact(ref: string): Promise<Store | null> {
  if (!isRedisConfigured()) throw new UnknownReplyError("a store's record (no Redis)");
  const reply = repliesFor(await redisPipeline([["GET", await ownerKey(ref)]]), 1);
  if (!reply) throw new UnknownReplyError("a store's record (GET)");
  if (reply[0] === null) return null;
  const store = typeof reply[0] === "string" ? parseStore(reply[0]) : null;
  if (!store || typeof store.email !== "string" || storeRef(store).toLowerCase() !== ref.toLowerCase()) {
    throw new UnknownReplyError("a store's record (unreadable, or another owner's)");
  }
  return store;
}

/**
 * What is kept under one ref's record key, read exactly (rule 24): "gone" only when Redis answers nil; "there" with the
 * ids of the store whose record it is (this store's, or another's at the same key) only for text that reads as a store
 * record (parseStore); anything else, text included ("QUEUED", "OK", a cut record), throws UnknownReplyError (Claude 7's
 * ALTO 2 on #3643). The closing walk reads it before it walks a store, so it never erases one whose record is still
 * there, and knows whether that record is the closing store's own (Codex L, Codex P and Claude 2 cloud L on #3643).
 */
export async function storeRecordAt(ref: string): Promise<{ state: "gone" } | { state: "there"; sid: string; statsId: string | null }> {
  if (!isRedisConfigured()) throw new UnknownReplyError("a store's record (no Redis)");
  const reply = repliesFor(await redisPipeline([["GET", await ownerKey(ref)]]), 1);
  if (!reply) throw new UnknownReplyError("a store's record (GET)");
  if (reply[0] === null) return { state: "gone" };
  const store = typeof reply[0] === "string" ? parseStore(reply[0]) : null;
  if (!store || typeof store.sid !== "string") throw new UnknownReplyError("a store's record (GET, not a record)");
  return { state: "there", sid: store.sid, statsId: typeof store.statsId === "string" && store.statsId ? store.statsId : null };
}

/** One bounded read for the funded restart's final source check.
 * It cannot migrate, save, infer absence from an oversized/partial answer,
 * or turn a current-source observation into permission for another POST. */
export async function storeForRestartSource(ref: string): Promise<Store | null> {
  if (!ref || !isRedisConfigured()) return null;
  const reply = await redisPipeline([["GETRANGE", await ownerKey(ref), 0, MAX_STORE_BYTES]]);
  if (!Array.isArray(reply) || reply.length !== 1) return null;
  const entry = Object.getOwnPropertyDescriptor(reply, "0");
  if (!entry || !Object.hasOwn(entry, "value") || typeof entry.value !== "string" ||
      new TextEncoder().encode(entry.value).byteLength > MAX_STORE_BYTES) return null;
  // Financial source observations must not inherit parseStore's legacy defaults.
  let raw: Record<string, unknown>;
  try { raw = JSON.parse(entry.value); } catch { return null; }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const strings = ["handle", "statsId", "subscriptionId", "stripeCustomerId", "tier", "cycle", "email", "sid"] as const;
  if (strings.some(key => !Object.hasOwn(raw, key) || typeof raw[key] !== "string") ||
      !Object.hasOwn(raw, "subscriptionActive") || typeof raw.subscriptionActive !== "boolean" ||
      !Object.hasOwn(raw, "extra") || typeof raw.extra !== "boolean") return null;
  const store = parseStore(entry.value);
  if (!store || strings.some(key => store[key] !== raw[key]) ||
      store.subscriptionActive !== raw.subscriptionActive || store.extra !== raw.extra) return null;
  return storeRef(store).toLowerCase() === ref.toLowerCase() ? store : null;
}


export type RestartPublicationGoal={
 handle:string;statsId:string;sourceSubscriptionId:string;customerId:string;tier:Tier;
 subscriptionId:string;periodStartSeconds:number;periodEndSeconds:number;renews:boolean;shared:boolean;
};
export type RestartPublicationRecord={expected:string;next:string;store:Store};
/** Pure raw-preserving preparation; never financial authorization or a write. */
export function restartPublicationRecord(raw:unknown,ref:string,goal:RestartPublicationGoal,observedAtSeconds=Math.floor(Date.now()/1000)):RestartPublicationRecord|null{
 if(typeof raw!=="string"||!raw||byteLength(raw)>MAX_STORE_BYTES)return null;
 const snapshot=canonicalFinancialSnapshot({ref,goal,observedAtSeconds});if(!snapshot)return null;
 ({ref,goal,observedAtSeconds}=JSON.parse(snapshot));
 if(typeof raw!=="string"||!raw||byteLength(raw)>MAX_STORE_BYTES||typeof ref!=="string"||!ref||ref.length>320||
    !goal||Object.keys(goal).length!==10||["handle","statsId","sourceSubscriptionId","customerId","tier","subscriptionId"].some(key=>typeof (goal as unknown as Record<string,unknown>)[key]!=="string")||typeof goal.renews!=="boolean"||typeof goal.shared!=="boolean"||!Number.isSafeInteger(observedAtSeconds)||
    !Number.isSafeInteger(goal.periodStartSeconds)||!Number.isSafeInteger(goal.periodEndSeconds)||goal.periodStartSeconds<=0||
    goal.periodStartSeconds>observedAtSeconds||goal.periodEndSeconds<=observedAtSeconds||goal.periodEndSeconds-goal.periodStartSeconds>31*86400||
    !CUSTOMER_PATTERN.test(goal.customerId)||!SUBSCRIPTION_PATTERN.test(goal.sourceSubscriptionId)||
    !SUBSCRIPTION_PATTERN.test(goal.subscriptionId)||goal.subscriptionId===goal.sourceSubscriptionId||
    !["creator","pro","scale"].includes(goal.tier))return null;
 try{
  const value=JSON.parse(raw) as Record<string,unknown>;
  if(!value||typeof value!=="object"||Array.isArray(value))return null;
  const strings=["handle","statsId","subscriptionId","stripeCustomerId","tier","cycle","email","sid"] as const;
  if(strings.some(key=>!Object.hasOwn(value,key)||typeof value[key]!=="string")||
     !Object.hasOwn(value,"subscriptionActive")||value.subscriptionActive!==false||
     !Object.hasOwn(value,"extra")||typeof value.extra!=="boolean")return null;
  const store=parseStore(raw);
  if(!store||strings.some(key=>store[key]!==value[key])||store.extra!==value.extra||storeRef(store)!==ref||
     store.handle!==goal.handle||store.statsId!==goal.statsId||store.subscriptionId!==goal.sourceSubscriptionId||
     store.stripeCustomerId!==goal.customerId||store.tier!==goal.tier||store.cycle!=="month"||!store.catalog.id)return null;
  const catalog=value.catalog as Record<string,unknown>|null;
  if(!catalog||typeof catalog!=="object"||Array.isArray(catalog)||catalog.id!==store.catalog.id)return null;
  const nextRaw={...value,stripeCustomerId:goal.customerId,subscriptionId:goal.subscriptionId,subscriptionActive:true,
   subscriptionCheckedAt:new Date(goal.periodStartSeconds*1000).toISOString(),tier:goal.tier,cycle:"month",trialEnds:0,
   shared:goal.shared,period:{start:goal.periodStartSeconds,end:goal.periodEndSeconds,renews:goal.renews,funded:true},planEndedAt:""};
  const json=JSON.stringify(nextRaw);if(byteLength(json)>MAX_STORE_BYTES)return null;
  const saved=parseStore(json);if(!saved)return null;
  guardRecord(store,saved);
  return {expected:raw,next:json,store:saved};
 }catch{return null;}
}
/** One lock attempt and one bounded raw read, without migration/product IO.
 * Only the coupled financial publisher may use the callback as write authority.
 */
export async function withRestartPublicationRecord<T>(
 ref:string,goal:RestartPublicationGoal,
 work:(record:RestartPublicationRecord&{owner:string;held:Held})=>Promise<T>,
):Promise<T|null>{
 if(!Boolean(CONTRACT_ADMISSION_COVERAGE.pauseRestart)||!isRedisConfigured())return null;
 const snapshot=canonicalFinancialSnapshot({ref,goal});if(!snapshot)return null;
 ({ref,goal}=JSON.parse(snapshot));
 if(typeof ref!=="string"||!ref||ref.length>320)return null;
 const owner=await ownerKey(ref),held:Held={key:lockKeyOf(owner),token:"restart_"+crypto.randomUUID(),ttlSeconds:LOCK_SECONDS};
 try{
  const locked=await redisPipeline([["SET",held.key,held.token,"NX","EX",LOCK_SECONDS]]);
  if(!Array.isArray(locked)||locked.length!==1)return null;
  const ack=Object.getOwnPropertyDescriptor(locked,"0");
  if(!ack||!Object.hasOwn(ack,"value")||ack.value!=="OK")return null;
  const reply=await redisPipeline([["GETRANGE",owner,0,MAX_STORE_BYTES]]);
  if(!Array.isArray(reply)||reply.length!==1)return null;
  const entry=Object.getOwnPropertyDescriptor(reply,"0");
  if(!entry||!Object.hasOwn(entry,"value"))return null;
  const record=restartPublicationRecord(entry.value,ref,goal);if(!record)return null;
  // A store whose erasure has begun never starts again (Codex N1's HIGH on #3156).
  if((await erasingSince(ref))!==null)return null;
  return await work({...record,owner,held});
 }catch{return null;}
 finally{await releaseLockStrict(held);}
}

/**
 * What a public address holds, read once: the store behind it, or, for a
 * name that was let go, the value it is held with, in which a closed store's
 * moved notice may be (lib/exit-redirect-rules.ts, exitAnswerForValue).
 */
export type HandleLookup = { store: Store | null; released: string | null };

export async function handleLookup(handle: string): Promise<HandleLookup> {
  const none: HandleLookup = { store: null, released: null };
  if (!isRedisConfigured()) return none;
  if (handleProblem(handle)) return none;
  const [email] = await redisPipeline([["GET", handleKey(handle)]]);
  if (typeof email !== "string" || !email) return none;
  // A name that was let go is held, not owned: it leads nowhere on purpose.
  if (email.startsWith(RELEASED_PREFIX)) return { store: null, released: email };
  const [raw] = await redisPipeline([["GET", await ownerKey(email)]]);
  return { store: parseStore(raw), released: null };
}

/** The store behind a public address, or null if that handle is free. */
export async function storeForHandle(handle: string): Promise<Store | null> {
  return (await handleLookup(handle)).store;
}

/**
 * The longest string of the record a count reads (storeForHit): past it the field reads as missing. Every field the
 * script answers is held to this or is a number or a flag, so its answer is bounded whatever the record holds.
 */
export const HIT_FIELD_MAX_BYTES = 320;

/** The record's text fields a count reads (storeForHit): ids, the plan and its window, nothing a page shows. */
export const HIT_TEXT_FIELDS = ["handle", "name", "email", "sid", "statsId", "tier", "cycle", "subscriptionId", "planEndedAt"] as const;

/**
 * The most bytes storeForHit's script answers: every text field (and the anchor's subscription) at HIT_FIELD_MAX_BYTES,
 * each byte escaped at its longest (a control character is written \u00XX, six bytes), and the rest (flags, numbers,
 * the names of the fields) inside 1,024. Measured in bytes, as the wire carries it (Claude 2's independent review).
 */
export const HIT_FIELDS_MAX_BYTES = (HIT_TEXT_FIELDS.length + 1) * HIT_FIELD_MAX_BYTES * 6 + 1_024;

/**
 * The fields of a store's record a count needs (app/api/store/hit), read inside Redis: one script reads the record,
 * decodes it there and answers only them, so the rest of the record (its products, pages and words, up to
 * MAX_STORE_BYTES) never crosses the wire (#1496, option A; coordinator, 21 November 2026). Nothing is written and no
 * second copy is kept: the record stays the one source. KEYS[1] the record; ARGV the link id and the product id to
 * look for ("" for none) and HIT_FIELD_MAX_BYTES. As the whole record is read (parseStore):
 *   - a lone surrogate, which JSON.stringify writes as an escape (a text cut in an emoji's middle, as a name kept to
 *     60 characters can be) and Redis's cjson refuses, is read as U+FFFD first, so the record still decodes (Claude
 *     2's independent review: without it the store would not be counted at all);
 *   - a link is known as parseStoreLinks keeps it (lib/store-link.ts, the first MAX_STORE_LINKS kept);
 *   - a product as productIdFor names it (lib/catalog.ts, parseCatalog: the items of a catalog with its own id, or the
 *     old products list of a record from before catalogs; the first of each id, MAX_PRODUCTS at most);
 *   - a period or an anchor that parseStore would not take (a funded or renews of another kind, an anchor that is not
 *     an object) is answered so that parseStore does not take it either.
 * Modelled by lib/redis-memory.ts.
 */
export const STORE_FOR_HIT = `-- marktmorgen:store-for-hit:v1
local raw = redis.call('GET', KEYS[1])
if not raw then return false end
local bs = string.char(92)
raw = (string.gsub(raw, '(' .. bs .. '+)u([dD][89a-fA-F]%x%x)', function(slashes, hex)
  if #slashes % 2 == 1 then return string.sub(slashes, 1, -2) .. bs .. 'ufffd' end
  return nil
end))
local ok, r = pcall(cjson.decode, raw)
if not ok or type(r) ~= 'table' then return '' end
local cap = tonumber(ARGV[3])
local function str(v) if type(v) == 'string' and #v <= cap then return v end return nil end
local function num(v) if type(v) == 'number' then return v end return nil end
local function safe(v) return type(v) == 'string' and #v >= 1 and #v <= 64 and v:match('^[%w_%-]+$') ~= nil end
local out = {}
for _, k in ipairs({'${HIT_TEXT_FIELDS.join("', '")}'}) do out[k] = str(r[k]) end
out.extra = r.extra == true
out.subscriptionActive = r.subscriptionActive == true
out.trialEnds = num(r.trialEnds)
if type(r.period) == 'table' then
  local p = r.period
  out.period = {start = num(p.start), ['end'] = num(p['end'])}
  if p.renews ~= nil then if type(p.renews) == 'boolean' then out.period.renews = p.renews else out.period.renews = 0 end end
  if p.funded ~= nil then out.period.funded = (p.funded == true) end
end
if r.allowanceAnchor ~= nil and r.allowanceAnchor ~= cjson.null then
  local a = r.allowanceAnchor
  if type(a) == 'table' then
    out.allowanceAnchor = {subscriptionId = str(a.subscriptionId), start = num(a.start), ['end'] = num(a['end'])}
  else
    out.allowanceAnchor = {subscriptionId = '', start = 0, ['end'] = 0}
  end
end
out.affiliatesEnabled = type(r.affiliates) == 'table' and r.affiliates.enabled == true
out.linkKnown = false
if ARGV[1] ~= '' and type(r.links) == 'table' then
  local kept = 0
  for _, l in ipairs(r.links) do
    if type(l) == 'table' and type(l.id) == 'string' and l.id ~= '' and type(l.title) == 'string' and l.title ~= '' and type(l.url) == 'string' and (l.header == true or l.url ~= '') then
      if l.id == ARGV[1] then out.linkKnown = true break end
      kept = kept + 1
      if kept >= ${MAX_STORE_LINKS} then break end
    end
  end
end
out.productKnown = false
if ARGV[2] ~= '' then
  local c = r.catalog
  local seen, count = {}, 0
  if type(c) == 'table' and type(c.id) == 'string' and #c.id == 32 and c.id:match('^[0-9a-f]+$') then
    if type(c.items) == 'table' then
      for _, item in ipairs(c.items) do
        if type(item) == 'table' and safe(item[1]) and not seen[item[1]] then
          seen[item[1]] = true
          if item[1] == ARGV[2] then out.productKnown = true break end
          local named = false
          for i = 3, #item do if safe(item[i]) and item[i] == ARGV[2] then named = true break end end
          if named then break end
          count = count + 1
          if count >= ${MAX_PRODUCTS} then break end
        end
      end
    end
  elseif type(r.products) == 'table' then
    for _, product in ipairs(r.products) do
      if type(product) == 'table' and safe(product.id) and not seen[product.id] and type(product.title) == 'string' and product.title ~= '' and type(product.priceCents) == 'number' and product.priceCents >= 0 and product.priceCents == math.floor(product.priceCents) then
        seen[product.id] = true
        if product.id == ARGV[2] then out.productKnown = true break end
        local named = false
        if type(product.options) == 'table' then
          for _, option in ipairs(product.options) do if type(option) == 'table' and safe(option.id) and option.id == ARGV[2] then named = true break end end
        end
        if named then break end
        count = count + 1
        if count >= ${MAX_PRODUCTS} then break end
      end
    end
  end
end
return cjson.encode(out)`;

/** A store as a count reads it (storeForHit), and whether the link and the product it asked about are the store's. */
export type HitStore = { store: Store; linkKnown: boolean; productKnown: boolean };

/**
 * The store behind a public address with only the fields a count needs (STORE_FOR_HIT), or null if that handle is
 * free, let go, or its record cannot be read. The Store it gives has no links and no products: a count asks about the
 * one link or product it names (`ask`), and every field it reads is one the script answers (held in
 * tests/hit-store-fields.test.ts). Never to be saved or shown: it is not the whole record.
 */
export async function storeForHit(handle: string, ask: { link?: string; product?: string } = {}): Promise<HitStore | null> {
  if (!isRedisConfigured()) return null;
  if (handleProblem(handle)) return null;
  const [email] = await redisPipeline([["GET", handleKey(handle)]]);
  if (typeof email !== "string" || !email) return null;
  // A name that was let go is held, not owned: it leads nowhere on purpose.
  if (email.startsWith(RELEASED_PREFIX)) return null;
  const link = typeof ask.link === "string" ? ask.link.slice(0, 64) : "";
  const product = typeof ask.product === "string" ? ask.product.slice(0, 64) : "";
  const [reply] = await redisPipeline([["EVAL", STORE_FOR_HIT, 1, await ownerKey(email), link, product, HIT_FIELD_MAX_BYTES]]);
  if (typeof reply !== "string" || !reply || new TextEncoder().encode(reply).length > HIT_FIELDS_MAX_BYTES) return null;
  let fields: Record<string, unknown>;
  try {
    const parsed = JSON.parse(reply) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    fields = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const { affiliatesEnabled, linkKnown, productKnown, ...rest } = fields;
  const store = parseStore(JSON.stringify({ ...rest, affiliates: { enabled: affiliatesEnabled === true } }));
  if (!store) return null;
  return { store, linkKnown: linkKnown === true, productKnown: productKnown === true };
}

/**
 * storeForHandle on Redis's exact answer only (rule 24): null only where the
 * handle is free or was let go, or the record it leads to is truly not there;
 * a reply missing or in any other shape, and a record that is there but
 * cannot be read, throw UnknownReplyError, so a page says the store could
 * not be read rather than that there is no such store.
 */
export async function storeForHandleExact(handle: string): Promise<Store | null> {
  if (handleProblem(handle)) return null;
  // Redis not there is not knowing the store, never "no such store" (Codex X5 on #2970): the deletion page would
  // otherwise fall silently to every store.
  if (!isRedisConfigured()) unknownHandleReply();
  const [email] = repliesFor(await redisPipeline([["GET", handleKey(handle)]]), 1) ?? unknownHandleReply();
  if (email === null) return null;
  if (typeof email !== "string" || !email) unknownHandleReply();
  // A name that was let go is held, not owned: it leads nowhere on purpose.
  if (email.startsWith(RELEASED_PREFIX)) return null;
  const [raw] = repliesFor(await redisPipeline([["GET", await ownerKey(email)]]), 1) ?? unknownHandleReply();
  if (raw === null) return null;
  return (typeof raw === "string" ? parseStore(raw) : null) ?? unknownHandleReply();
}

function unknownHandleReply(): never {
  throw new UnknownReplyError("the store behind an address");
}

/**
 * What a public address holds, read once per page view: the layout, the
 * page's head and the page itself ask for it, and all three are given the
 * one answer; the moved notice of a closed store is read from it too, with
 * no read more. Only for pages; anything that writes reads afresh.
 */
export const handleForPage = cache(handleLookup);

/** The store behind a public address, from that one read per page view. */
export const storeForPage = cache(async (handle: string): Promise<Store | null> => (await handleForPage(handle)).store);

/**
 * Whether Redis says, exactly, that no store has this id: the one EXISTS reply is 0. A reply missing, cut short or of
 * another shape is not "gone" (CX-123 rule 24), so what would be deleted because the store is gone is kept.
 */
export async function storeIdGone(sid: string): Promise<boolean> {
  if (!STORE_ID_PATTERN.test(sid) || !isRedisConfigured()) return false;
  const reply = repliesFor(await redisPipeline([["EXISTS", storeIdKey(sid)]]), 1);
  return reply !== null && countOf(reply[0]) === 0;
}

/**
 * Whether a store with this id still exists: one command, the id's own key,
 * which deleting the store removes first (deleteStore, closeStoreRecord) and
 * moving its owner rewrites in place. For a write that must not outlive its
 * store (the tasks, lib/crm.ts), without reading the whole store record.
 */
export async function storeIdExists(sid: string): Promise<boolean> {
  if (!STORE_ID_PATTERN.test(sid) || !isRedisConfigured()) return false;
  const [n] = await redisPipeline([["EXISTS", storeIdKey(sid)]]);
  return Number(n) === 1;
}

/**
 * The store with this id, or null. The id comes from a cookie, a link or a
 * team record, so the store found is checked to carry that very id.
 */
export async function storeForId(sid: string): Promise<Store | null> {
  if (!STORE_ID_PATTERN.test(sid) || !isRedisConfigured()) return null;
  const [ref] = await redisPipeline([["GET", storeIdKey(sid)]]);
  return storeForIdRef(sid, ref);
}

/** The command storeForId sends to find a store by its id, for a caller that sends it in a pipeline of its own (lib/short-link-open.ts). */
export const storeIdCommand = (sid: string): [string, string] => ["GET", storeIdKey(sid)];

/** The store that storeIdCommand's reply names, checked to carry that very id, as storeForId reads it; null for anything else. */
export async function storeForIdRef(sid: string, ref: unknown): Promise<Store | null> {
  if (!STORE_ID_PATTERN.test(sid) || typeof ref !== "string" || !ref) return null;
  const store = await storeForEmail(ref);
  return store && store.sid === sid ? store : null;
}

/**
 * storeForIdRef, telling a store that is not there (null: its id or its record answered nothing, or the record is
 * another store's) from a reply that could not be read ("unknown": not one answer, or a record that does not parse),
 * which is never taken for a store gone (lib/short-link-open.ts). The same one read.
 */
export async function storeForIdRefRead(sid: string, ref: unknown): Promise<Store | null | "unknown"> {
  if (!STORE_ID_PATTERN.test(sid) || ref === null) return null;
  if (typeof ref !== "string" || !ref) return "unknown";
  let reply: unknown;
  const store = await storeForEmailSeen(ref, (_commands, seen) => { reply = seen; });
  if (store) return store.sid === sid ? store : null;
  if (!Array.isArray(reply) || reply.length !== 1) return "unknown";
  if (reply[0] === null) return null;
  return parseStore(reply[0]) ? null : "unknown";
}

/**
 * storeForId on Redis's exact answer only (rule 24; Claude 6 on #2969): null only where the id leads to no store
 * (nil), or the record it leads to is not there or is another store's; a reply missing or in another shape, and a
 * record that is there but cannot be read, throw UnknownReplyError, never "no such store". The same two GETs.
 */
export async function storeForIdExact(sid: string): Promise<Store | null> {
  if (!STORE_ID_PATTERN.test(sid) || !isRedisConfigured()) return null;
  const [ref] = repliesFor(await redisPipeline([["GET", storeIdKey(sid)]]), 1) ?? unknownIdReply();
  if (ref === null) return null;
  if (typeof ref !== "string" || !ref) unknownIdReply();
  const [raw] = repliesFor(await redisPipeline([["GET", await ownerKey(ref)]]), 1) ?? unknownIdReply();
  if (raw === null) return null;
  const store = (typeof raw === "string" ? parseStore(raw) : null) ?? unknownIdReply();
  // As storeForEmail and storeForId: a record that belongs to another owner key, or carries another id, is not this store.
  if (typeof store.email !== "string" || storeRef(store).toLowerCase() !== ref.toLowerCase()) return null;
  return store.sid === sid ? store : null;
}

function unknownIdReply(): never {
  throw new UnknownReplyError("the store behind an id");
}

/**
 * Every store an account owns, its first store first and the others in the
 * order they were made. A store whose record says it belongs to someone
 * else — which only a half-finished move could leave — is not listed.
 */
export async function accountStores(email: string): Promise<Store[]> {
  if (!isRedisConfigured()) return [];
  const address = email.toLowerCase();
  // Read exactly (rule 24): a reply cut short or of another shape throws, never a shorter list. Callers read "no
  // other store" as leave to delete what the owner's other stores share (lib/closed-store-data.ts), to make a second
  // Stripe customer (billing checkout), or to move only the first store and drop the account's list (moveAccount).
  const listed = repliesFor(await redisPipeline([
    ["GET", await ownerKey(address)],
    ["SMEMBERS", await accountKey(address)],
  ]), 2);
  const ids = listed ? storeIdList(listed[1]) : null;
  if (!listed || !ids) throw new UnknownReplyError("an account's stores");
  const records = ids.length
    ? repliesFor(await redisPipeline(await Promise.all(ids.map(async (id) => ["GET", await ownerKey(extraRef(id))]))), ids.length)
    : [];
  if (!records) throw new UnknownReplyError("an account's other stores");
  const others = records
    // A null is an id whose store is gone; anything else must be a store record.
    .map((raw) => (raw === null ? null : exactStore(raw, "an account's other store")))
    .filter((store): store is Store => store !== null && store.extra && store.email.toLowerCase() === address)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const main = listed[0] === null ? null : exactStore(listed[0], "an account's first store");
  return main ? [main, ...others] : others;
}

/**
 * An account's SMEMBERS of other store ids read exactly: a list of text in which every member is a store id this
 * version reads, or null. A member in another form (written by a later version, or damaged) is unknown, never left
 * out: a shorter list reads as "no other store", which lets a closing erase a shared Stripe account's records and a
 * move drop the account's list with that store still in it (Codex review on #3889).
 */
function storeIdList(reply: unknown): string[] | null {
  const members = stringList(reply);
  return members && members.every((id) => STORE_ID_PATTERN.test(id)) ? members : null;
}

/** A store record that must read: text that parses as a store, or UnknownReplyError. */
function exactStore(raw: unknown, what: string): Store {
  const store = parseStore(raw);
  if (!store) throw new UnknownReplyError(what);
  return store;
}

/**
 * Every store of the account, read exactly (SG2 rule 24; Claude 5's LOW 3 on #2271), for a caller that decides by
 * every store of it (app/api/auth/move: whether any of them pays). Since #3889 main's accountStores reads exactly
 * too (storeIdList, exactStore); this adds what the move needs besides: Redis not configured is unknown, never "no
 * store", and a first store's record kept under this address that names another address (only a half-finished move
 * leaves one) is left out, as storeForEmail leaves it out.
 */
export async function accountStoresExact(email: string): Promise<Store[]> {
  if (!isRedisConfigured()) throw new UnknownReplyError("an account's stores");
  const address = email.toLowerCase();
  return (await accountStores(email)).filter((store) => store.extra || storeRef(store).toLowerCase() === address);
}

/**
 * Gives a store its own id, if it has none yet, and returns it. Called from
 * the owner's own studio and before a store is first named anywhere by id,
 * so a store made before there could be several gets one the first time it
 * needs one and never a second.
 */
export async function ensureStoreId(email: string): Promise<Store | null> {
  const store = await storeForEmail(email);
  if (!store || store.sid) return store;
  return withStore(email, async (current, save) => {
    // Another request may have named it while this one waited for the lock.
    if (current.sid) return current;
    const next = await save({ ...current, sid: newListId() });
    await redisPipeline([["SET", storeIdKey(next.sid), storeRef(next)]]);
    return next;
  });
}

/**
 * One store at no setting at all: what a new store is before its creator
 * touches anything. The first store of an account and every other one start
 * from exactly the same place.
 */
async function freshStore(fields: {
  handle: string;
  name: string;
  bio: string;
  email: string;
  sid: string;
  extra: boolean;
}): Promise<Store> {
  const createdAt = new Date().toISOString();
  // Where its product records go (lib/catalog.ts), derived from the key the
  // store is kept under, so an account's stores never share one.
  const ref = fields.extra ? extraRef(fields.sid) : fields.email;
  return {
    handle: fields.handle,
    name: fields.name.trim().slice(0, MAX_NAME_LENGTH) || fields.handle,
    bio: fields.bio.trim().slice(0, MAX_BIO_LENGTH),
    email: fields.email.toLowerCase(),
    sid: fields.sid,
    extra: fields.extra,
    createdAt,
    activationTracked: true,
    previousHandles: [],
    releasedHandles: [],
    renamedAt: "",
    stripeAccountId: null,
    stripeChargesEnabled: false,
    stripeCheckedAt: "",
    stripeCustomerId: null,
    subscriptionId: null,
    subscriptionActive: false,
    subscriptionCheckedAt: "",
    tier: "creator",
    cycle: "month",
    trialEnds: 0,
    period: null,
    shared: false,
    planEndedAt: "",
    mail: null,
    domain: null,
    // A new store starts in the layout of lib/catalog.ts: nothing to move.
    catalog: emptyCatalog(await catalogIdFor(ref, createdAt)),
    links: [],
    hasDiscounts: false,
    returningCodes: [],
    listId: newListId(),
    look: { ...DEFAULT_LOOK },
    photoId: null,
    callsId: null,
    statsId: newListId(),
    pixels: { ...NO_PIXELS },
    tax: { ...NO_TAX },
    recovery: { ...NO_RECOVERY },
    save: { ...NO_SAVE },
    pause: 0,
    dunning: { ...DEFAULT_DUNNING },
    leaving: { ...NO_LEAVE, reasons: [...NO_LEAVE.reasons] },
    nudge: { ...NO_NUDGE },
    yearlyAsk: { ...NO_YEARLY_ASK },
    weeklyAi: false,
    adsServer: [],
    attributionDays: DEFAULT_ATTRIBUTION_DAYS,
    chatSales: false,
    alertEmailsOff: [],
    embedSites: [],
    winback: { ...NO_WINBACK },
    welcomeOffer: { ...NO_WELCOME_OFFER },
    inbox: { ...NO_INBOX, saved: [] },
    sale: { ...NO_SALE },
    pastSales: [],
    tiers: [],
    community: null,
    affiliates: parseAffiliateSetting(null),
    currency: DEFAULT_CURRENCY,
    reviewAsk: parseReviewAsk(null),
    reviewed: false,
    posts: 0,
    socials: [],
    join: { on: false, heading: "", line: "" },
    quotes: [],
    contact: { on: false, heading: "", line: "" },
    tips: { ...NO_TIPS },
    kit: parseKit(null),
    numbersLinks: [],
    suspended: "",
    strikes: [],
    faq: [],
    intro: null,
    order: [...USUAL_ORDER],
    exitOffer: null,
    sections: [],
    collections: [],
    sitePages: [],
    announcement: null,
    visitUs: null,
    answers: { ...NO_ANSWERS },
    assistant: { ...NO_ASSISTANT },
    assistantPlan: null,
    nextOffer: { ...NO_NEXT_OFFER },
    assistReminder: { ...NO_ASSIST_REMINDER },
    fair: { ...DEFAULT_FAIR },
    memberPrices: { ...NO_MEMBER_PRICES, rules: [] },
    cartDeal: { ...NO_DEAL },
    language: DEFAULT_LANGUAGE,
    emailSync: null,
    phoneSales: false,
    askWhyNot: false,
    recentSales: false,
    pastBuyers: false,
    paypalSeller: null,
    paypalStoppedAt: 0,
  };
}

/**
 * One step through every store, for a scheduled job that has to look at all
 * of them. `cursor` is Redis's own: "0" to begin, and "0" comes back once the
 * last store has been read. A store can be seen twice while it moves between
 * addresses, so whatever is done with each one has to be safe to repeat.
 */
export async function storesAfter(cursor: string): Promise<{ stores: Store[]; next: string }> {
  if (!isRedisConfigured()) return { stores: [], next: "0" };
  // Read exactly (CX-123 rule 24, C4-20261105-2100-C2-5): a SCAN reply out of shape is unknown, never the end of
  // the list, so a job is said as failed and its saved cursor stays where it was instead of finishing the pass.
  const scanned = repliesFor(await redisPipeline([["SCAN", cursor, "MATCH", "nl:store:owner:*", "COUNT", 200]]), 1);
  const reply = scanned ? scanned[0] : null;
  if (!Array.isArray(reply) || reply.length !== 2 || typeof reply[0] !== "string" || !/^\d+$/.test(reply[0])) throw new UnknownReplyError("a scan of stores");
  const next = reply[0];
  const keys = stringList(reply[1]);
  if (!keys) throw new UnknownReplyError("a scan of stores");
  if (keys.length === 0) return { stores: [], next };
  // One reply a store, each its record or nil (deleted since the SCAN, skipped); anything else is unknown.
  const values = repliesFor(await redisPipeline(keys.map((key) => ["GET", key])), keys.length);
  if (!values || values.some((value) => value !== null && typeof value !== "string")) throw new UnknownReplyError("a page of stores");
  const stores = values.map(parseStore).filter((store): store is Store => store !== null);
  return { stores, next };
}

// ---- Writing a store, one writer at a time ---------------------------------

/**
 * How long one write may hold its store, and how long another waits for it.
 *
 * Every write below reads the store, changes it and writes it back, and now
 * that a product's change touches its own records as well as the store's,
 * two writes at the same instant — two tabs, or an upload finishing while a
 * price is saved — must not interleave. Each takes the store's lock first;
 * the next one waits its turn rather than overwriting the first. A lock left
 * by a request that died is gone after LOCK_SECONDS.
 */
const LOCK_SECONDS = 15;
/**
 * The longest a write of a store waits for another one: a scheduled job's (lib/store-lock-wait.ts). A write made for a
 * person waits less (storeLockWaitMs, STUDIO_STORE_LOCK_WAIT_MS: #5010 row 182); the closing of a record
 * (closeStoreRecord), which only a job does, waits this. lib/read-ceilings.ts STORE_LOCK_TRIES counts its tries.
 */
const LOCK_WAIT_MS = 8_000;

/**
 * Thrown when a store stayed locked by another write for longer than we
 * wait, or when this write's lock ran out before it could land (a write held
 * up past LOCK_SECONDS is refused rather than written over a newer one).
 */
export class StoreBusyError extends Error {
  constructor() {
    super("store_busy");
  }
}

/**
 * Thrown instead of writing a store record whose product index would lose
 * products nobody asked to remove — an empty index over a full one, above
 * all. A store record is the only list of what a store sells; nothing may
 * shrink it but an explicit removal (ProductChange.drop).
 */
export class CatalogGuardError extends Error {
  constructor(message: string) {
    super(`catalog_guard: ${message}`);
  }
}

/** How long the record a store had before its move to product records is kept. */
const BEFORE_MOVE_SECONDS = 30 * 24 * 60 * 60;

const lockKeyOf = (owner: string) => owner.replace("nl:store:owner:", "nl:store:lock:");
const beforeMoveKeyOf = (owner: string) => owner.replace("nl:store:owner:", "nl:store:before-catalog:");

/** Where a store's product records are kept: derived, so moving it twice writes the same records. */
async function catalogIdFor(email: string, createdAt: string): Promise<string> {
  return (await sha256Hex(`nimbus-catalog:${email.toLowerCase()}:${createdAt}`)).slice(0, 32);
}

/** The store record as it is written: the catalog as its index and head, never inline. */
function recordJson(store: Store): string {
  return JSON.stringify({ ...store, catalog: catalogRecord(store.catalog) });
}

/**
 * A store record's fingerprint without its address: what a move writes at its
 * new address, so that a copy left behind by a broken move can be known for
 * one nobody edited since (settleDoubledStore).
 */
export async function copyPrint(store: Store): Promise<string> {
  return sha256Hex(`nimbus-move-copy:${recordJson({ ...store, email: "" })}`);
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** What a write did to the products, besides the store record itself. */
type ProductChange = {
  /** Products added or changed, written in full. A new one goes to the end. */
  put?: Product[];
  /** Products taken off. Their records are forgotten once the store no longer lists them. */
  drop?: string[];
};

type Save = (next: Store, change?: ProductChange) => Promise<Store>;

/**
 * The checks every store record passes before it is written over `before`:
 * the same catalog, and no product gone from its index unless it was named
 * in `drop`. So no path — a bug in a setter, a record read half, a move to
 * another address — can write an empty index over a full one.
 */
function guardRecord(before: Store, next: Store, drop: Set<string> = new Set()): void {
  const id = before.catalog.id;
  if (!id) throw new Error("the store has not been moved to product records");
  if (next.catalog.id !== id) throw new CatalogGuardError("another catalog");
  const kept = new Set(next.catalog.items.map((item) => item.id));
  const lost = before.catalog.items.filter((item) => !kept.has(item.id) && !drop.has(item.id));
  if (lost.length > 0) {
    console.error("refused a store write that would drop products from its index", { catalog: id, lost: lost.length });
    throw new CatalogGuardError(`${lost.length} product(s) would leave the index`);
  }
}

/**
 * Moves a store written before products had records of their own to the
 * layout of lib/catalog.ts. Called with the store's lock held.
 *
 * Nothing is lost at any step. The product records are written first, then
 * the old record is kept aside for thirty days, and only then is the store
 * record replaced, in a single write. A failure before that last write
 * leaves the old record exactly as it was, still the whole store, and the
 * next attempt writes the same records again under the same id.
 */
async function moveToRecords(owner: string, store: Store, raw: string, held: Held): Promise<Store> {
  const inline = store.catalog.inline ?? [];
  const id = await catalogIdFor(storeRef(store), store.createdAt);
  // A store that was moved once already and now reads as one from before has
  // lost its index: its record was written back by code that does not know
  // product records (a rollback to an earlier deployment). Moving it "again"
  // would write an index of only what that record still lists — usually
  // nothing — over the products it has. Refused, loudly, when it lists fewer
  // than the index did, for a person to restore from the product records.
  const listed = await movedCount(id);
  if (listed !== null && inline.length < listed) {
    console.error("a store moved to product records has lost its index; refusing to write it", { catalog: id, listed, found: inline.length });
    throw new CatalogGuardError("lost index");
  }
  if (!(await holdLock(held))) throw new StoreBusyError();
  await runWrites(inline.flatMap((product) => productWrites(id, product)));
  // Counted in the store's data room as they now are: what it already kept is
  // never refused for moving (lib/store-data.ts).
  await noteData(store, inline.map((product) => ({ slot: `p:${product.id}`, bytes: productBytes(product) + BESIDE_PRODUCT, set: true })));
  const items = inline.map(itemOf);
  const head = headFrom(items, new Map(inline.map((product) => [product.id, listingOf(product)])));
  const moved: Store = { ...store, catalog: { id, items, head, inline: null } };
  await redisPipeline([["SET", beforeMoveKeyOf(owner), raw, "EX", BEFORE_MOVE_SECONDS]]);
  if (!(await setIfHeld(held, owner, recordJson(moved)))) throw new StoreBusyError();
  await redisPipeline([movedMark(id, items.length)]);
  return moved;
}

/**
 * Writes one change: the products it touches, then the store record with its
 * index and head brought up to date — the record only while the store's lock
 * is still this write's (lib/redis-lock.ts), and never with an index that
 * lost a product nobody removed.
 */
async function commit(owner: string, held: Held, before: Store, next: Store, change: ProductChange): Promise<Store> {
  const id = before.catalog.id;
  if (!id) throw new Error("the store has not been moved to product records");
  if (next.catalog.id && next.catalog.id !== id) throw new CatalogGuardError("another catalog");
  const put = change.put ?? [];
  const drop = new Set(change.drop ?? []);
  // Refused before anything is written, like the record's own ceiling below.
  const writes = put.flatMap((product) => productWrites(id, product));

  const items: Item[] = next.catalog.items.filter((item) => !drop.has(item.id));
  for (const product of put) {
    const at = items.findIndex((item) => item.id === product.id);
    if (at >= 0) items[at] = itemOf(product);
    else items.push(itemOf(product));
  }
  // Nothing leaves the index unless it was asked to (guardRecord).
  guardRecord(before, { ...next, catalog: { ...next.catalog, id, items } }, drop);
  // The head is built from what was just written and, for the rest of the
  // first page, from the records themselves, so it can never keep a stale
  // card from an earlier write.
  const head = await buildHead(id, items, new Map(put.map((product) => [product.id, listingOf(product)])));
  const saved: Store = { ...next, catalog: { id, items, head, inline: null } };
  const json = recordJson(saved);
  // Only a write that makes the record bigger is weighed, so a store at the
  // ceiling can always remove, shorten and reorder.
  if (byteLength(json) > MAX_STORE_BYTES && byteLength(json) > byteLength(recordJson(before))) {
    throw new StoreFullError();
  }
  // Each product's records take their room in the store's data room before
  // they are written (lib/store-data.ts): a product that grows past it is
  // refused like a record past its ceiling, and one removed gives its room
  // back, all but what is kept beside it (its page's reading, which a page
  // already drawn can still write to, and its side records), which stays
  // counted (lib/store-data-rules.ts, PRODUCT_SIDE_BYTES). The record itself
  // is bounded by MAX_STORE_BYTES.
  //
  // Since C1-20261117 (2,000 products on every plan) what is kept beside a product is held, while the store pays,
  // in its beside pool (lib/store-data-rules.ts, BESIDE_POOL_BYTES) and not in its room, so the room counts the
  // product at its real size; a product whose share the pool holds keeps it there once deleted, and one the pool
  // has no room for is counted in the room as before. A product saved before the pool moves to it here.
  const gone = [...drop].filter((id) => !put.some((product) => product.id === id));
  const pooled = await besideHeld(before, [...put.map((product) => product.id), ...gone]);
  if (!pooled) throw new StoreBusyError();
  const toPool = put.map((product) => product.id).filter((id) => !pooled.has(id));
  const moved = toPool.length > 0 && (await takeBeside(before, toPool, BESIDE_PRODUCT)) ? toPool : [];
  for (const id of moved) pooled.add(id);
  const goneInRoom = gone.filter((id) => !pooled.has(id));
  const room = [
    ...put.map((product) => ({ slot: `p:${product.id}`, bytes: productBytes(product) + (pooled.has(product.id) ? 0 : BESIDE_PRODUCT), set: true })),
    ...gone.map((id) => ({ slot: `p:${id}`, bytes: 0, set: true })),
    ...(goneInRoom.length ? [{ slot: "dp", bytes: goneInRoom.length * BESIDE_PRODUCT }] : []),
  ];
  if (room.length) {
    const taken = await takeData(before, room);
    if (!taken.ok) {
      // Only "full" says the room's script wrote nothing. An unreadable answer may come after it ran (a timeout, a
      // reply not read), the product then counted in the room without the share it carries outside the pool, so the
      // share stays held: the pool looks fuller than it is, never emptier (Codex P on #4846, MEDIUM).
      if (taken.reason === "full") await giveBeside(before, moved);
      throw taken.reason === "full" ? new StoreFullError() : new StoreBusyError();
    }
  }
  // The lock is made to last another term before anything is written, and
  // the record is written only while it is still ours: a write held up past
  // its lock is refused rather than landed over whatever came after it.
  if (!(await holdLock(held))) throw new StoreBusyError();
  await runWrites(writes);
  if (!(await setIfHeld(held, owner, json))) throw new StoreBusyError();
  if (items.length !== before.catalog.items.length) await redisPipeline([movedMark(id, items.length)]);
  // Forgotten once nothing lists them; a failure here leaves records nobody reads.
  if (drop.size) await runWrites([...drop].flatMap((gone) => productDrops(id, gone))).catch(() => {});
  return saved;
}

/**
 * Runs one write on a store, with its lock held: reads the store, moves it
 * to product records first if it has not been yet, and hands `work` the store
 * and the way to save it. Returns null when the address has no store.
 */
async function withStore<T>(
  email: string,
  work: (store: Store, save: Save, held: Held) => Promise<T>,
  options: { attemptOfAnyAge?: boolean } = {},
): Promise<T | null> {
  if (!email || !isRedisConfigured()) return null;
  const owner = await ownerKey(email);
  let held: Held;
  try {
    held = await takeLock(lockKeyOf(owner), LOCK_SECONDS, storeLockWaitMs(LOCK_WAIT_MS));
  } catch (error) {
    if (error instanceof LockBusyError) throw new StoreBusyError();
    throw error;
  }
  try {
    const [raw] = await redisPipeline([["GET", owner]]);
    let store = parseStore(raw);
    if (!store) return null;
    if (!store.catalog.id) store = await moveToRecords(owner, store, raw as string, held);
    else if (options.attemptOfAnyAge && !store.stripeConnecting) store = withAttemptOfAnyAge(store, raw as string);
    let current = store;
    const save: Save = async (next, change = {}) => {
      current = await commit(owner, held, current, next, change);
      return current;
    };
    return await work(store, save, held);
  } finally {
    // Let go only of our own lock, in one step (lib/redis-lock.ts): one that
    // ran out and was taken by the next write is theirs.
    await releaseLock(held);
  }
}

/**
 * Runs `work` only while this very store is live, under the same lock closeStoreRecord takes (Codex L-20261120-1151):
 * for a write beside the record (a key of a family the closing walk deletes) that read the store before and writes
 * after. The walk writes the erasing mark and deletes the live store's data under this lock, so either the work ends
 * first and the walk deletes what it wrote, or the walk has begun (the mark is there) or ended (no record) and the work
 * does not run. Null then. The same store is the same sid, or for a store from before ids the same statsId (as
 * closeStoreRecord's sameLegacy). An erasing mark that cannot be read throws UnknownReplyError, with nothing run.
 */
export async function withLiveStore<T>(
  known: Pick<Store, "email" | "sid" | "extra" | "statsId">,
  work: (current: Store) => Promise<T>,
): Promise<T | null> {
  const ref = storeRef(known);
  return withStore(ref, async (current) => {
    const same = STORE_ID_PATTERN.test(known.sid) ? current.sid === known.sid : Boolean(known.statsId) && current.statsId === known.statsId;
    if (!same) return null;
    if ((await erasingSince(ref)) !== null) return null;
    return work(current);
  });
}

/**
 * Holds the locks of several stores at once, one inside the other, and hands
 * `work` the stores as they are with all of them held. A key with no store
 * behind it is left out. Only for a change that has to write several stores
 * in one go: moving an account's stores to a new address.
 */
async function withStores<T>(
  refs: string[],
  work: (stores: { store: Store; held: Held }[]) => Promise<T>,
  taken: { store: Store; held: Held }[] = [],
): Promise<T> {
  if (refs.length === 0) return work(taken);
  const [first, ...rest] = refs;
  const inner = await withStore(first, (store, _save, held) => withStores(rest, work, [...taken, { store, held }]));
  return inner === null ? withStores(rest, work, taken) : inner;
}

/** A write that changes the store record only. */
async function patchStore(email: string, change: (store: Store) => Partial<Store> | null): Promise<Store | null> {
  return withStore(email, async (store, save) => {
    const patch = change(store);
    return patch === null ? store : save({ ...store, ...patch });
  });
}

/**
 * Moves a store to product records now, if it has not been moved yet. Safe
 * to call again and again: a store already moved is left as it is. Returns
 * whether this call moved it.
 */
export async function moveStoreToRecords(email: string): Promise<boolean> {
  const before = await storeForEmail(email);
  if (!before || before.catalog.id) return false;
  await withStore(email, async (store) => store);
  return true;
}

/** Where the daily job's walk through the stores stopped, when its time ran out. */
const MOVE_CURSOR_KEY = "nl:catalog:move:cursor";

export type MoveCounts = { seen: number; moved: number; failed: number; complete: boolean };

/**
 * The one-time move of every store to product records, a step of which runs
 * with the daily job (app/api/cron/plans). Each store is also moved the
 * first time it is written, so this only reaches the ones nobody touches.
 * Stops at `deadline` and carries on from there the next day; a store seen
 * twice, or already moved, is left alone.
 */
export async function moveAllStores(deadline: number): Promise<MoveCounts> {
  const counts: MoveCounts = { seen: 0, moved: 0, failed: 0, complete: false };
  if (!isRedisConfigured()) return counts;
  const [saved] = await redisPipeline([["GET", MOVE_CURSOR_KEY]]);
  let cursor = typeof saved === "string" && /^\d+$/.test(saved) ? saved : "0";
  for (let step = 0; step < 10_000; step += 1) {
    if (Date.now() >= deadline) {
      await redisPipeline([["SET", MOVE_CURSOR_KEY, cursor, "EX", 7 * 86_400]]);
      return counts;
    }
    const { stores, next } = await storesAfter(cursor);
    for (const store of stores) {
      counts.seen += 1;
      if (store.catalog.id) continue;
      try {
        // An account's other stores are kept under "#<id>", not the address.
        if (await moveStoreToRecords(storeRef(store))) counts.moved += 1;
      } catch (error) {
        counts.failed += 1;
        console.error("moving a store to product records failed", error);
      }
    }
    cursor = next;
    if (cursor === "0") break;
  }
  await redisPipeline([["DEL", MOVE_CURSOR_KEY]]);
  counts.complete = true;
  return counts;
}

export type ClaimResult =
  | { ok: true; store: Store }
  | { ok: false; reason: "taken" | "reserved" | "shape" | "already" };

/**
 * Reserves a handle for a creator and creates their first store.
 *
 * The handle is the address other people will bookmark, so it is never handed
 * out twice. An account that already has its first store makes the others
 * with createStore, below.
 */
export async function claimHandle(
  email: string,
  rawHandle: string,
  rawName: string,
  rawBio: string,
): Promise<ClaimResult> {
  const handle = normaliseHandle(rawHandle);
  const problem = newAddressProblem(handle);
  if (problem) return { ok: false, reason: problem };

  const existing = await storeForEmail(email);
  if (existing) return { ok: false, reason: "already" };

  const [taken] = await redisPipeline([
    ["SET", handleKey(handle), email.toLowerCase(), "NX"],
  ]);
  if (taken === null) return { ok: false, reason: "taken" };

  const store = await freshStore({ handle, name: rawName, bio: rawBio, email, sid: newListId(), extra: false });

  try {
    await redisPipeline([
      ["SET", await ownerKey(email), recordJson(store)],
      ["SET", storeIdKey(store.sid), email.toLowerCase()],
    ]);
  } catch (error) {
    // Give the name back rather than leaving it locked to a store that does
    // not exist.
    await redisPipeline([["DEL", handleKey(handle)]]).catch(() => {});
    throw error;
  }

  return { ok: true, store };
}

export type CreateResult =
  | { ok: true; store: Store }
  | { ok: false; reason: "taken" | "reserved" | "shape" | "first" | "too_many"; limit?: number };

/** How many times a refused store id's take-back is sent before it is said to be unknown. */
const TAKE_BACK_TRIES = 3;

/**
 * Takes a refused new store id back out of its account's set, and reads that it went (Claude 4 AC's LOW on #4348).
 * A take-back that is lost leaves the id in the set for good: on a full account the set then holds
 * MAX_STORES_PER_ACCOUNT members, which the closing of that owner's stores reads as unknown, and they wait forever.
 * So the reply is read exactly, 0 or 1 (already gone counts as gone); a throw or another shape sends it again, and
 * after TAKE_BACK_TRIES the take-back is said as unknown instead of hidden.
 */
async function takeBackStoreId(account: string, sid: string): Promise<void> {
  for (let tries = 0; tries < TAKE_BACK_TRIES; tries += 1) {
    const reply = await redisPipeline([["SREM", account, sid]]).then((replies) => replies[0], () => undefined);
    if (reply === 0 || reply === 1) return;
  }
  throw new UnknownReplyError("a refused store id's take-back from its account");
}

/**
 * Makes another store for an account that already has its first.
 *
 * It starts as empty as a first store does, with a handle, a folder, a list
 * and a subscription of its own; nothing is copied from the other stores.
 * The count is taken after the new id is added, so two stores made at the
 * same instant cannot both slip under the ceiling.
 */
export async function createStore(
  email: string,
  rawHandle: string,
  rawName: string,
  rawBio: string,
): Promise<CreateResult> {
  const handle = normaliseHandle(rawHandle);
  const problem = newAddressProblem(handle);
  if (problem) return { ok: false, reason: problem };
  if (!(await storeForEmail(email))) return { ok: false, reason: "first" };

  const sid = newListId();
  const ref = extraRef(sid);
  const account = await accountKey(email);
  const added = repliesFor(await redisPipeline([
    ["SADD", account, sid],
    ["SCARD", account],
  ]), 2);
  // Read exactly (unknown is never zero): each store brings free allowances the company pays for, so a count in
  // another shape (NaN before, which passed the ceiling) takes the new id back out and makes no store.
  const count = added ? countOf(added[1]) : null;
  if (count === null) {
    await takeBackStoreId(account, sid);
    throw new UnknownReplyError("an account's count of stores");
  }
  if (count + 1 > MAX_STORES_PER_ACCOUNT) {
    await takeBackStoreId(account, sid);
    return { ok: false, reason: "too_many", limit: MAX_STORES_PER_ACCOUNT };
  }

  const [taken] = await redisPipeline([["SET", handleKey(handle), ref, "NX"]]);
  if (taken === null) {
    await takeBackStoreId(account, sid);
    return { ok: false, reason: "taken" };
  }

  const store = await freshStore({ handle, name: rawName, bio: rawBio, email, sid, extra: true });
  try {
    await redisPipeline([
      ["SET", await ownerKey(ref), recordJson(store)],
      ["SET", storeIdKey(sid), ref],
    ]);
  } catch (error) {
    await redisPipeline([
      ["DEL", handleKey(handle)],
      ["SREM", account, sid],
    ]).catch(() => {});
    throw error;
  }
  return { ok: true, store };
}

/**
 * One address of a deleted store held back for RELEASE_QUARANTINE_DAYS, only while its key still leads to that store
 * (KEYS[1] holds exactly ARGV[1], the store's key): 1 held back now, 0 left as it is (already held back by the delete,
 * or anything else). Never extends a quarantine already running, never touches an address someone else holds.
 * Modelled by lib/redis-memory.ts.
 */
export const DELETED_HOLD = `-- marktmorgen:deleted-handle-hold:v1
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', ARGV[3])
return 1`;

/**
 * What deleteStore does once a store's record is gone, done again by the closing walk when it admits the store
 * (lib/closed-store-data.ts, admitDeleted), since a delete may have answered `unsure` and nothing else tries again
 * (Claude 6's LOW 1 on #3670): its addresses held back (DELETED_HOLD) and its id out of its account's stores and the
 * company's lists. Each step can run again. True only when every reply is Redis's own; false or a throw is unknown,
 * and the walk tries again on its next run (rule 24).
 */
export async function settleDeletedStore(gone: { ref: string; sid: string; email: string; holds: string[] }): Promise<boolean> {
  if (!STORE_ID_PATTERN.test(gone.sid) || gone.ref !== extraRef(gone.sid)) return false;
  const released = `${RELEASED_PREFIX}${new Date().toISOString()}`;
  const holds = gone.holds.map((handle) => ["EVAL", DELETED_HOLD, 1, handleKey(handle), gone.ref, released, RELEASE_QUARANTINE_DAYS * 24 * 60 * 60]);
  const removals = [
    ["DEL", storeIdKey(gone.sid)],
    ["SREM", await accountKey(gone.email), gone.sid],
    ["ZREM", ENDED_INDEX, gone.ref],
    ["SREM", SHARING_INDEX, gone.ref],
  ];
  const replies = repliesFor(await redisPipeline([...holds, ...removals]), holds.length + removals.length);
  return replies !== null && replies.every((reply, i) => (i < holds.length ? reply === 0 || reply === 1 : countOf(reply) !== null));
}

export type DeleteResult =
  /** `unsure`: the record is gone, but its addresses' holds and its places' release were not confirmed (rule 24). */
  | { ok: true; store: Store; unsure?: true }
  | { ok: false; reason: "none" | "first" | "products" | "paying" | "assistant" | "assistant_due" | "domain" | "closing" | "stripe_connecting" };

/**
 * Deletes one of an account's other stores, while there is nothing in it to
 * lose.
 *
 * Only a store with no products, no subscription in good standing and no
 * domain of its own can go: a store that has sold something has buyers who
 * will come back to it, and a store that is paying would be deleted with
 * money still running. A Store assistant add-on that still renews holds the
 * store too: once its address is let go nothing finds that subscription again
 * (lib/assistant-billing.ts, applyListedAssistant reads the store by
 * `assistant_for`), so it would charge every month for a store that is gone
 * (#4080). Set to stop at the end of its month, or ended, it charges nothing
 * more and does not hold it. Its addresses are let go the way a released address
 * is — dark for a month before anyone else may take them — so a link
 * already shared leads nowhere rather than to a stranger. An account's first
 * store is its home, and is never deleted here.
 *
 * Its records named by its ids (its page photo, its list, its data room...)
 * are erased as a closed store's are, by the closing walk (Claude 6's probe
 * P3 on #3643, rule 30): `queue` is handed the store under its lock before
 * anything goes and writes the walk's entry (lib/closed-store-data.ts,
 * queueDeleted), or throws with nothing deleted, so the person can try
 * again (rule 24). Then the record goes, only while the lock is still this
 * call's, so a product added once the lock ran out is never deleted with it;
 * a delete not known to be done goes on only when Redis says the record is
 * gone, and the walk never takes a store whose record stands. Then its
 * addresses are held back and its places released, each on Redis's own
 * answer. Once the record is known gone this never throws: one of those not
 * confirmed answers `unsure`, so the caller still forgets what reaches the
 * store (its API keys, webhooks...), which a retry could never do, since it
 * finds no store (Claude 6's Q5 on #3670, rule 24).
 */
export async function deleteStore(email: string, queue: (store: Store) => Promise<unknown>): Promise<DeleteResult> {
  // Under the store's lock, so a product added in the same instant is either
  // seen here or never written.
  const result = await withStore<DeleteResult>(email, async (store, _save, held) => {
    if (!store.extra) return { ok: false, reason: "first" };
    if (productCount(store) > 0) return { ok: false, reason: "products" };
    if (store.subscriptionActive) return { ok: false, reason: "paying" };
    if (store.assistantPlan?.active && !store.assistantPlan.cancelsAtEnd) return { ok: false, reason: "assistant" };
    // Not active is not "stopped": a past_due or unpaid add-on (lib/assistant-billing.ts assistantPlanOf) is written
    // down as not active while Stripe may still charge it, and once the store is gone nothing finds it again. It holds
    // the store until it is known to stop: set to stop at the end of its month, or ended at Stripe (`terminal`). A
    // period unread or run out is not proof of an end, as Stripe renews a past_due one (Codex X6 and T on #4202).
    const plan = store.assistantPlan;
    if (plan?.subscriptionId && !plan.active && !plan.cancelsAtEnd && plan.terminal !== true) return { ok: false, reason: "assistant_due" };
    if (store.domain) return { ok: false, reason: "domain" };
    // Its Stripe account is being opened (Codex L-20261120-0258): Stripe may already hold an account with the creator's
    // address that only this record can name. Held while the attempt can still be finished with its idempotency key.
    if (connectingHolds(store)) return { ok: false, reason: "stripe_connecting" };
    // A store whose plan ended is closing: its members are held, then refunded what they paid for and lost, and
    // told, all found by its record. Deleted by hand, the daily runs dropped it as gone and its members stayed paused
    // at Stripe for good, unrefunded and never told (Claude 7's hunt). It is removed by its closing instead, as a
    // move to another sign-in is refused (closingUnderway); a line that does not read throws and deletes nothing.
    if (await closingUnderway(store)) return { ok: false, reason: "closing" };

    await queue(store);
    const owner = await ownerKey(storeRef(store));
    if (!(await deleteIfHeldOnly(held, [owner, beforeMoveKeyOf(owner)])) && (await storeExactly(storeRef(store)))) throw new StoreBusyError();
    const released = `${RELEASED_PREFIX}${new Date().toISOString()}`;
    const holds = [store.handle, ...store.previousHandles].map((handle) => ["SET", handleKey(handle), released, "EX", RELEASE_QUARANTINE_DAYS * 24 * 60 * 60]);
    const removals = [
      ["DEL", storeIdKey(store.sid)],
      ["SREM", await accountKey(store.email), store.sid],
      ["ZREM", ENDED_INDEX, storeRef(store)],
      ["SREM", SHARING_INDEX, storeRef(store)],
      ["ZREM", HELD_INDEX, storeRef(store)],
    ];
    let replies: unknown[] | null = null;
    try {
      replies = repliesFor(await redisPipeline([...holds, ...removals]), holds.length + removals.length);
    } catch (error) {
      console.error("a deleted store's addresses held back and its places released: not confirmed", error);
    }
    if (!replies || replies.some((reply, i) => (i < holds.length ? reply !== "OK" : countOf(reply) === null))) {
      console.error(new UnknownReplyError("a deleted store's addresses held back and its places released"));
      return { ok: true, store, unsure: true };
    }
    return { ok: true, store };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * The store record of a store that closed (lib/closed-store-data.ts, added
 * 18 October 2026): its addresses are held back from anybody else for
 * RELEASE_QUARANTINE_DAYS, as a deleted store's are, so a link already
 * shared leads nowhere rather than to a stranger; then the record, its id,
 * its place among its account's stores and in the company's lists go. Its
 * owner's account and sign-in stay, and may make a store again. Run after
 * everything that needed the record has read it.
 *
 * The record is read again under the store's lock right before it goes, and
 * `beforeDelete` is handed what it holds then (null when it is already gone):
 * a write that landed since the caller's own read (a photo put on, an id
 * made) is seen there, so the caller can name its keys while the record
 * still does (Codex G on #3614). A write after this waits for the lock and
 * then finds no store. A read again that does not read is never "unchanged"
 * (rule 24): it throws, with the record still there. The record goes last,
 * and only while the lock is still this call's (deleteIfHeldOnly). Answers
 * false, with nothing done, when another store (another sid) is kept at its
 * key by then: its ref and its owner's folder are that store's now, so the
 * caller must not walk them (Revisor 2 on #3643); true otherwise.
 */
export async function closeStoreRecord(
  store: Store,
  extraKeys: string[] = [],
  beforeDelete?: (fresh: Store | null, held: Held) => Promise<void>,
): Promise<boolean> {
  const owner = await ownerKey(storeRef(store));
  let held: Held;
  try {
    held = await takeLock(lockKeyOf(owner), LOCK_SECONDS, LOCK_WAIT_MS);
  } catch (error) {
    if (error instanceof LockBusyError) throw new StoreBusyError();
    throw error;
  }
  try {
    const read = repliesFor(await redisPipeline([["GET", owner]]), 1);
    const raw = read?.[0];
    // Only nil is "gone", and only a record that parses is what it holds now.
    if (!read || (raw !== null && typeof raw !== "string")) throw new UnknownReplyError("a closing store's record, read again before it goes");
    const fresh = raw === null ? null : parseStore(raw);
    if (raw !== null && !fresh) throw new UnknownReplyError("a closing store's record, read again before it goes");
    // Only this store's own record (the same sid) is this closing's to read and delete: another store at the same key
    // (Codex G on #3643) means this one's record is already gone. Nothing of the other is read, released or deleted,
    // and this returns as for a record that is gone, so the walk takes this ref out of line and never prepares the
    // other store under it a walk later (Claude 6 on #3643); this store's entry still walks only its own marks.
    // A store from before ids (sid "") given one since the walk's read (ensureStoreId) is still this store: its stats id,
    // made once and never changed, says so (Claude 7's LEVE on #3643). Only then is a different sid read as the same store.
    const sameLegacy = store.sid === "" && Boolean(store.statsId) && fresh?.statsId === store.statsId;
    if (fresh && fresh.sid !== store.sid && !sameLegacy) return false;
    // The lock held is passed on, so what the caller deletes here is made only while it is still held (lib/closed-store-data.ts, fencedBy).
    await beforeDelete?.(fresh, held);
    // Its addresses are held back (those it has now too: one moved to since is its own), its id and places go, and the
    // record last, all in the steps that read the store's lock as still ours (applyIfHeld, CLOSING_FENCED): a lock that
    // ran out before them (a paused function, a slow network) lets none of them land on a store whose plan started
    // again in that moment, which kept its address and its id (Codex M's focal M1 on #3156, on #3643's design). Its id
    // leaves its account's list at both addresses read, as one moved since is the account's now (Claude 6 on #3643). An
    // answer that is not "done" or "not ours" throws before anything is said closed (rule 24): the closing walk reads the
    // record before it walks the store, and prepares it again while it is there.
    // With a moved notice chosen, the notice goes into the same value and the addresses are held until it ends, never
    // less than the quarantine (lib/exit-redirect-rules.ts); with none, exactly as before. Read from the record as it
    // is under the lock, never from the caller's copy: a notice chosen or taken off since the caller's read is the one
    // published (Codex X6's MEDIUM on #3648). With the record already gone, the caller's copy is the last known.
    // A suspended store's old address carries no notice (review of #3730), suspended as the record says under the lock.
    const kept = fresh ?? store;
    const exitNotice = kept.suspended ? null : kept.exitNotice ?? null;
    const now = Date.now();
    const released = releasedValue(new Date(now), exitNotice);
    const hold = exitNotice ? exitHoldSeconds(exitNotice.closedAt, now, RELEASE_QUARANTINE_DAYS) : RELEASE_QUARANTINE_DAYS * 24 * 60 * 60;
    const handles = new Set([store.handle, ...store.previousHandles, ...(fresh ? [fresh.handle, ...fresh.previousHandles] : [])]);
    const accounts = new Set(await Promise.all([store.email, ...(fresh ? [fresh.email] : [])].map((email) => accountKey(email))));
    // The id this record holds now: a store from before ids given one since (sameLegacy) releases that one.
    const sid = sameLegacy && fresh ? fresh.sid : store.sid;
    const changes: FencedChange[] = [
      ...[...handles].map((handle) => ({ op: "SETEX", key: handleKey(handle), words: [released, String(hold)] })),
      ...(STORE_ID_PATTERN.test(sid) ? [{ op: "DEL", key: storeIdKey(sid), words: [] }, ...[...accounts].map((account) => ({ op: "SREM", key: account, words: [sid] }))] : []),
      { op: "ZREM", key: ENDED_INDEX, words: [storeRef(store)] },
      { op: "SREM", key: SHARING_INDEX, words: [storeRef(store)] },
      // This PR's held links (lib/takedown-hold.ts): the closing store leaves the index of stores holding one.
      { op: "ZREM", key: HELD_INDEX, words: [storeRef(store)] },
      // The record is the very last change, so it goes in the last step even when the changes take more than one
      // (applyIfHeld splits them past FENCED_KEYS or FENCED_WORDS; Claude 5's LOW on #3156).
      // The erasing mark goes in the same step as the record (Codex N1's HIGH on #3156), never before it.
      { op: "HDEL", key: ERASING_KEY, words: [await erasingField(storeRef(store))] },
      ...[beforeMoveKeyOf(owner), ...extraKeys, owner].map((key) => ({ op: "DEL", key, words: [] })),
    ];
    if (!(await applyIfHeld(held, changes))) throw new StoreBusyError();
    return true;
  } finally {
    await releaseLock(held);
  }
}

export type ExitChoice =
  | { ok: true; store: Store }
  | { ok: false; reason: "none" | "not_closing" | "suspended" | Exclude<ExitDestination, { ok: true }>["reason"] };

/**
 * Keeps, or takes away (an empty address), the new address a closing
 * store's owner gives for its moved notice (97 [D2-OPEN-EXIT];
 * lib/exit-redirect-rules.ts): only for a store that closes whole and only
 * before its closing day (mayChooseExit), with that store's own closing day,
 * under the store's lock. A refused choice changes nothing.
 */
export async function chooseExitNotice(
  ref: string,
  raw: unknown,
  closing: { endedAt: number; day: number } | null,
  now = Date.now(),
): Promise<ExitChoice> {
  const result = await withStore<ExitChoice>(ref, async (store, save) => {
    // Taken away at any time before the closing day, even by a store no longer closing (review of #3730); from that
    // day the old address may already carry it (closeStoreRecord), so it stays as the visitors see it. No closing read
    // (null) is either a closing cancelled before its day or one whose walk has gone far enough that it is no longer
    // returned: then the notice's own day decides, so a passed one is never taken away (Codex N1's MEDIUM on #3730).
    if (raw === "" || raw === null || raw === undefined) {
      const noticeDay = store.exitNotice && Number.isFinite(store.exitNotice.closedAt) ? store.exitNotice.closedAt : null;
      const closed = closing ? now >= closing.day : noticeDay !== null && now >= noticeDay;
      if (!Number.isFinite(now) || closed) return { ok: false, reason: "not_closing" };
      const { exitNotice: _gone, ...rest } = store;
      void _gone;
      return { ok: true, store: await save(rest) };
    }
    if (!closing || !mayChooseExit({ endedAt: closing.endedAt, closingDay: closing.day, now })) return { ok: false, reason: "not_closing" };
    // A store switched off after notices about its content never sends its visitors elsewhere.
    if (store.suspended) return { ok: false, reason: "suspended" };
    const checked = exitDestination(raw);
    if (!checked.ok) return { ok: false, reason: checked.reason };
    return { ok: true, store: await save({ ...store, exitNotice: { to: checked.url, host: checked.host, closedAt: closing.day, setAt: now } }) };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * The closing day, once it has begun (lib/plan-closing.ts closingDay): a moved notice chosen before it is given the day
 * the store really closed, so the copy its old address keeps (closeStoreRecord) counts its 90 days from that day, as
 * the page does (Claude 1's MEDIUM 2 on #3730). Under the store's lock. true once kept, or when there is nothing to
 * change (no notice, or that day already); false when the record could not be read or saved.
 */
export async function setExitNoticeDay(ref: string, day: number): Promise<boolean> {
  if (!Number.isFinite(day) || day <= 0) return false;
  const done = await withStore<boolean>(ref, async (store, save) => {
    if (!store.exitNotice || store.exitNotice.closedAt === day) return true;
    await save({ ...store, exitNotice: { ...store.exitNotice, closedAt: day } });
    return true;
  }).catch((error: unknown) => {
    console.error("a moved notice could not be given the real closing day", error);
    return null;
  });
  return done === true;
}

export type RenameResult =
  /** domainBehind: the store's own domain is not known to have followed to the new address (lib/domains.ts pointDomain). */
  | { ok: true; store: Store; domainBehind?: true }
  | {
      ok: false;
      reason: "taken" | "reserved" | "shape" | "none" | "same" | "too_many";
      limit?: number;
    };

/**
 * Moves a store to a new address without breaking the old one.
 *
 * The first address a creator picks is usually picked in a hurry, and by then
 * it is already in their bio, in old posts and in messages other people sent.
 * So the old address is never handed to anyone else and never stops working:
 * it keeps pointing at this store, and the page sends visitors on to the new
 * address by itself. Nothing published has to be redone.
 *
 * Nobody has to be asked, and nothing has to be waited for. The creator does
 * it alone, and it takes effect on the spot.
 */
export async function renameHandle(
  email: string,
  rawHandle: string,
): Promise<RenameResult> {
  const handle = normaliseHandle(rawHandle);
  const problem = newAddressProblem(handle);
  if (problem) return { ok: false, reason: problem };

  const result = await withStore<RenameResult>(email, async (store, save) => {
    if (store.handle === handle) return { ok: false, reason: "same" };
    let claimed = false;

    // Going back to an address this store already owns costs nothing: no new
    // lock, and no room on the shelf, because it never stopped being theirs.
    if (!store.previousHandles.includes(handle)) {
      if (store.previousHandles.length + 2 > MAX_ADDRESSES) {
        return { ok: false, reason: "too_many", limit: MAX_ADDRESSES };
      }
      const [taken] = await redisPipeline([
        ["SET", handleKey(handle), email.toLowerCase(), "NX"],
      ]);
      if (taken === null) return { ok: false, reason: "taken" };
      claimed = true;
    }

    let next: Store;
    try {
      next = await save({
        ...store,
        handle,
        previousHandles: [
          ...store.previousHandles.filter((old) => old !== handle),
          store.handle,
        ].slice(-20),
        renamedAt: new Date().toISOString(),
      });
    } catch (error) {
      // The store was not moved: give the address back, or it would stay
      // claimed by a store that never took it, for this creator and everyone.
      if (claimed) {
        const [holder] = await redisPipeline([["GET", handleKey(handle)]]);
        if (holder === email.toLowerCase()) await redisPipeline([["DEL", handleKey(handle)]]);
      }
      throw error;
    }
    // The store's own domain follows it to the new address.
    // When that is not known, the rename still stands and the creator is told (Check again moves it).
    if (next.domain && !(await pointDomain(next.domain.name, [store.handle, ...store.previousHandles], handle))) {
      return { ok: true, store: next, domainBehind: true };
    }
    return { ok: true, store: next };
  });
  return result ?? { ok: false, reason: "none" };
}

export type StripeAccountResult =
  | { ok: true; store: Store }
  | { ok: false; reason: "none" | "shape" | "moved" };

/**
 * Writes down a press that asks Stripe to open the creator's account, before Stripe is asked (Codex L-20261120-0258),
 * under the store's lock. The store's own attempt is reused while its key is (STRIPE_CONNECT_REUSE_SECONDS) and the press
 * is for its country and its address (OWNER-20261124-0350, item 2), so a press again, or a second tab, asks with the same
 * idempotency key and gets the same account. `{ held }` when the press has another address, whatever its country, or the attempt is past its
 * 29 days, and its last press was less than a day ago (item 5): nothing is asked; past that day a new attempt replaces it.
 * Each press is written on it first: its time (which starts the day it holds the store again) and its count of sends.
 * `{ other }` when an open attempt for another country, one a press for that country would still reuse, was pressed less
 * than a day ago (Claude 7 xAF on #5095): an
 * account's country is fixed for good, so nothing is asked of Stripe, and the creator is told. Past that day, a press
 * in another country replaces it (the coordinator's decision, 20261122T200809Z-claude-1-coord-b0d3): an account Stripe
 * may have made for the old one is then known only to Stripe and the creator, a residue told in #5095. Null when the
 * store is gone, is another store, already has an account, or its erasure has begun (as lib/store.ts withLiveStore:
 * a store left half erased is never held open by a new account; 20261122T200746Z-claude-1-coord-305c).
 */
export async function beginStripeConnect(
  email: string,
  sid: string,
  ask: { country: string; email: string; name: string },
  now = Date.now(),
): Promise<StripeConnecting | { other: StripeConnecting } | { held: StripeConnecting } | null> {
  return withStore(email, async (store, save) => {
    if (store.sid !== sid || store.stripeAccountId) return null;
    if ((await erasingSince(storeRef(store))) !== null) return null;
    const pressed = new Date(now).toISOString();
    const askEmail = ask.email.slice(0, 320);
    const open = store.stripeConnecting;
    let replaced = store.stripeConnectReplaced ?? [];
    if (open) {
      // Reused only for the same country and the same address it was asked with (OWNER-20261124-0350, item 2: after the
      // sign-in address changed, an account is never asked for with the old one), and while Stripe keeps its key.
      if (open.country === ask.country && open.email === askEmail && connectingReusable(store, now)) {
        const again: StripeConnecting = { ...open, pressedAt: pressed, sends: open.sends + 1 };
        await save({ ...store, stripeConnecting: again });
        return again;
      }
      // Anything else waits the day its last press holds the store: Stripe may still be opening that account, and a
      // new key now could open a second one. Another country is named to the creator; another address, or an attempt
      // past its 29 days, is held (item 5: never a new key in the day a press past the 29th day holds the store).
      // Named only when choosing it again would finish it: with this address, and while its key is kept.
      if (connectingHolds(store, now)) return open.country !== ask.country && open.email === askEmail && connectingReusable(store, now) ? { other: open } : { held: open };
      console.error("a Stripe account attempt, pressed over a day ago, is replaced", store.sid);
      // Its id stays on the record, the only way to its account's idempotency key (Claude 1 2as's LOW 2 on #5095).
      replaced = withReplaced(store.stripeConnectReplaced ?? [], open, pressed);
    }
    const attempt: StripeConnecting = {
      id: crypto.randomUUID().replace(/-/g, ""),
      country: ask.country,
      email: askEmail,
      name: ask.name.slice(0, 200),
      at: pressed,
      pressedAt: pressed,
      sends: 1,
    };
    await save({ ...store, stripeConnecting: attempt, ...(replaced.length ? { stripeConnectReplaced: replaced } : {}) });
    return attempt;
  });
}

/**
 * Writes the account Stripe opened for an attempt and closes the attempt, in one save: only while the store is the same
 * store, still has this attempt open and has no account (one written meanwhile is never written over). The store as it
 * now is; null otherwise, the attempt then left open for a press again.
 */
export async function finishStripeConnect(email: string, sid: string, attemptId: string, accountId: string): Promise<Store | null> {
  if (!STRIPE_ACCOUNT_PATTERN.test(accountId)) return null;
  return withStore(email, async (store, save) => {
    if (store.sid !== sid || store.stripeConnecting?.id !== attemptId || store.stripeAccountId) return null;
    const { stripeConnecting: _done, ...rest } = store;
    void _done;
    return save({ ...rest, stripeAccountId: accountId, stripeChargesEnabled: false, stripeCheckedAt: new Date().toISOString() });
  }, { attemptOfAnyAge: true });
}

/**
 * Closes an attempt Stripe refused outright (no account made): only the same store's same attempt, and only while its
 * key has been sent once, by the press that was refused (or, with whateverSends, for a cross-border refusal). A key sent before (a lost answer, then a refusal of the press
 * again: a key rotated, a replay Stripe no longer makes) may hold an account at Stripe, so the attempt stays for a press
 * again with the same key (MEDIUM 1, 20261122T200746Z-claude-1-coord-305c).
 */
export async function clearStripeConnect(email: string, sid: string, attemptId: string, options: { whateverSends?: boolean } = {}): Promise<boolean> {
  const done = await withStore(email, async (store, save) => {
    if (store.sid !== sid || store.stripeConnecting?.id !== attemptId) return false;
    // A refusal that says no account can be made in that country (cross-border) proves no press ever made one, so it
    // closes the attempt whatever its sends: a country Stripe refuses never holds the store from its closing.
    if (store.stripeConnecting.sends !== 1 && !options.whateverSends) return false;
    const { stripeConnecting: _gone, ...rest } = store;
    void _gone;
    await save(rest as Store);
    return true;
  }, { attemptOfAnyAge: true });
  return done === true;
}

/**
 * Writes down which Stripe account a creator connected.
 *
 * Only the identifier is kept. Marktmorgen never holds a key to that account and
 * never holds the money that lands in it.
 *
 * `expected`, when given, is the account the caller read before asking Stripe
 * (null: none yet). The write is made only while the store still points at it,
 * under the store's lock; otherwise nothing is written and the answer is
 * "moved". An account forgotten, or another one connected, while Stripe was
 * being asked is never written over (the studio's Stripe routes).
 */
export async function setStripeAccount(
  email: string,
  accountId: string,
  chargesEnabled = false,
  options: { expected?: string | null } = {},
): Promise<StripeAccountResult> {
  if (!STRIPE_ACCOUNT_PATTERN.test(accountId)) {
    return { ok: false, reason: "shape" };
  }
  let moved = false;
  const next = await patchStore(email, (store) => {
    if (options.expected !== undefined && store.stripeAccountId !== options.expected) {
      moved = true;
      return null;
    }
    return {
      stripeAccountId: accountId,
      stripeChargesEnabled: chargesEnabled,
      stripeCheckedAt: new Date().toISOString(),
    };
  });
  if (moved) return { ok: false, reason: "moved" };
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/**
 * Writes down what Stripe now says about card payments on the store's account,
 * read without the creator asking (lib/stripe-charges.ts): only while the
 * store still points at that account, so one connected meanwhile is never
 * written over. The store as it now is; null with no store or another account.
 */
export async function noteStripeCharges(ref: string, accountId: string, chargesEnabled: boolean): Promise<Store | null> {
  return withStore(ref, async (store, save) => {
    if (store.stripeAccountId !== accountId) return null;
    if (store.stripeChargesEnabled === chargesEnabled) return store;
    return save({ ...store, stripeChargesEnabled: chargesEnabled, stripeCheckedAt: new Date().toISOString() });
  });
}

/**
 * Writes down who is paying us, and whether that payment is in good standing.
 *
 * Called on the way back from checkout and every time the studio is opened,
 * so the snapshot the public store page trusts is refreshed at the moment the
 * creator would notice it being wrong.
 */
export async function setSubscription(
  email: string,
  fields: {
    customerId?: string | null;
    subscriptionId?: string | null;
    active: boolean;
    tier?: Tier;
    cycle?: Cycle;
    trialEnds?: number;
    shared?: boolean;
    /** The period paid for; null forgets it (a plan not running, a trial). Left as it is when not given. */
    period?: BillingPeriod | null;
    /**
     * Whether Stripe says the renewal now running is unpaid (232 [CA1] unit 4).
     * Not given: kept for the same subscription, cleared for another one.
     */
    renewalUnpaid?: boolean;
  },
  expected?: Pick<Store, "sid" | "statsId" | "stripeCustomerId" | "subscriptionId" | "subscriptionActive" | "tier" | "cycle">,
): Promise<Store | null> {
  // Capture the source before waiting for the writer lock. Ordinary callers
  // keep their existing behavior; a restart can refuse an intervening change.
  const source = expected ? { sid: expected.sid, statsId: expected.statsId,
    stripeCustomerId: expected.stripeCustomerId, subscriptionId: expected.subscriptionId,
    subscriptionActive: expected.subscriptionActive, tier: expected.tier, cycle: expected.cycle } : null;
  let standingAtStart: ReturnType<typeof standingOf> | null = null;
  const result = await withStore<Store | null>(email, async (store, save) => {
    standingAtStart = standingOf(store);
    // No plan runs on a store whose erasure has begun (Codex N1's HIGH on #3156): read under the store's lock, exactly,
    // so a start racing the walk's first delete is refused; a payment for it is returned (closingSince).
    if (fields.active && (await erasingSince(storeRef(store))) !== null) return null;
    if (source && (store.sid !== source.sid || store.statsId !== source.statsId ||
        store.stripeCustomerId !== source.stripeCustomerId || store.subscriptionId !== source.subscriptionId ||
        store.subscriptionActive !== source.subscriptionActive || store.tier !== source.tier || store.cycle !== source.cycle)) return null;
    const customerId =
      fields.customerId === undefined ? store.stripeCustomerId : fields.customerId;
    const subscriptionId =
      fields.subscriptionId === undefined
        ? store.subscriptionId
        : fields.subscriptionId;

    // A malformed id is refused rather than written down, for the same reason a
    // malformed account id is: a bad id here means every later question about
    // this store's subscription asks Stripe about something that is not it.
    if (customerId !== null && !CUSTOMER_PATTERN.test(customerId)) return null;
    if (subscriptionId !== null && !SUBSCRIPTION_PATTERN.test(subscriptionId)) {
      return null;
    }

    // A proved period never becomes an inferred renewal through a writer
    // that omitted its marker. New identities/plans/periods need fresh proof.
    if(fields.period!==undefined&&fields.period!==null&&!isPeriod(fields.period))return null;
    let period=!fields.active?null:fields.period===undefined?store.period??null:fields.period;
    if(fields.active&&store.period?.funded===true){
      const changed=subscriptionId!==store.subscriptionId||(fields.tier??store.tier)!==store.tier||(fields.cycle??store.cycle)!==store.cycle;
      if(changed&&fields.period?.funded!==true)return null;
      if(period?.funded!==true){
        if(!period||period.start!==store.period.start||period.end!==store.period.end)return null;
        period={...period,funded:true};
      }
    }

    // The day a plan is first seen to be over is written down once, and
    // wiped when a plan runs again. A store that never started one has none.
    const had = store.subscriptionActive || store.subscriptionId !== null || subscriptionId !== null;
    const planEndedAt = fields.active ? "" : store.planEndedAt || (had ? new Date(Date.now()).toISOString() : "");
    // The day a renewal was first seen unpaid is written down once and kept
    // while it stays unpaid; paying it, a plan not running, or another
    // subscription clears it.
    const unpaidBefore = store.subscriptionId === subscriptionId ? store.renewalUnpaidSince ?? 0 : 0;
    const unpaid = fields.active && (fields.renewalUnpaid ?? unpaidBefore > 0);
    const renewalUnpaidSince = unpaid ? unpaidBefore || Math.floor(Date.now() / 1000) : 0;

    const next: Store = {
      ...store,
      stripeCustomerId: customerId,
      subscriptionId,
      subscriptionActive: fields.active,
      subscriptionCheckedAt: new Date().toISOString(),
      tier: fields.tier ?? store.tier,
      cycle: fields.cycle ?? store.cycle,
      trialEnds: fields.trialEnds ?? store.trialEnds,
      shared: fields.shared ?? store.shared,
      // A plan that is not running has no period to follow.
      period,
      planEndedAt,
      renewalUnpaidSince,
    };
    // A period that moved without a renewal (an interval switch) keeps the window that was open: written in this same
    // write as the period, never after it, so no reader ever sees the new period without it (lib/allowance-window.ts).
    // Undefined is not written (JSON), so a record with no anchor saves as before.
    const saved = await save({ ...next, allowanceAnchor: undefined, ...anchorField(anchorAfter(store, next, Date.now())) });
    // Kept in line by the day its plan ended, for the daily job that looks
    // at what such a store still keeps (lib/plan-closing.ts), and taken out
    // of line the moment a plan runs again. Only when it changes: this is
    // written every time a studio is opened.
    if (planEndedAt !== store.planEndedAt) {
      await redisPipeline([
        planEndedAt ? ["ZADD", ENDED_INDEX, Date.parse(planEndedAt), storeRef(saved)] : ["ZREM", ENDED_INDEX, storeRef(saved)],
      ]).catch((error) => console.error("could not keep the line of ended plans", error));
    }
    // The stores that pay us, for the shared ceiling on stores that do not
    // (lib/free-pool-rules.ts): it grows only with them. A trial pays
    // nothing yet, and a plan with no subscription behind it pays nothing.
    const nowSeconds = Date.now() / 1000;
    // A renewal Stripe could not collect pays nothing until it is paid.
    const paysNow = (record: Store) => record.subscriptionActive && Boolean(record.subscriptionId) && !(record.trialEnds > nowSeconds) && !((record.renewalUnpaidSince ?? 0) > 0);
    await redisPipeline([[paysNow(saved) ? "SADD" : "SREM", PAYING_INDEX, storeRef(saved)]]).catch((error) =>
      console.error("could not keep the list of stores that pay", error),
    );
    // A store that starts paying, or whose plan changes: its short links open again at once, and the studio is told
    // when they had been turned off (lib/short-link-rest.ts, the owner's decision 14 on #3330). Only when it changes.
    if (paysNow(saved) && (!paysNow(store) || saved.tier !== store.tier || saved.subscriptionId !== store.subscriptionId || saved.period?.start !== store.period?.start)) {
      await shortLinksBackOn(saved.sid).catch((error) => console.error("could not turn the store's short links back on", error));
    }
    // The stores whose sales pay a share, for the daily job that keeps what
    // was taken to what is owed (lib/share-settle.ts). Only when it changes.
    const sharing = saved.shared && saved.subscriptionActive;
    if (sharing !== (store.shared && store.subscriptionActive)) {
      await redisPipeline([[sharing ? "SADD" : "SREM", SHARING_INDEX, storeRef(saved)]]).catch((error) =>
        console.error("could not keep the list of stores that pay a share", error),
      );
    }
    return saved;
  });
  // A store that starts paying (from a trial, from nothing, back from an end): what its products keep beside them moves
  // to its beside pool, after the lock is let go (moveBesideToPool takes it a batch at a time). Never on a write that
  // finds it paying already, so opening the studio sweeps nothing; a sweep that fails leaves the room fuller.
  // A sweep that cannot run is caught here (Claude 4's LOW on #4847): the plan is saved, and what stays in the room
  // errs fuller and moves when it is saved again.
  if (result && standingAtStart !== "paid" && standingOf(result) === "paid") {
    await moveBesideToPool(email).catch((error) => console.error("sweeping a store's products into its beside pool failed", error));
  }
  return result ?? null;
}

/** Forgets the connection here. Returns the account that was let go. */
export async function clearStripeAccount(
  email: string,
): Promise<{ store: Store; was: string | null } | null> {
  return withStore(email, async (store, save) => {
    const was = store.stripeAccountId;
    const next = await save({
      ...store,
      stripeAccountId: null,
      stripeChargesEnabled: false,
      stripeCheckedAt: "",
    });
    return { store: next, was };
  });
}

export type MoveResult =
  | { ok: true; store: Store }
  | { ok: false; reason: "none" | "same" | "taken" | "closing" };

/**
 * The closing's final line, the walk's line and the line of stores whose members are held, by value: the same keys as
 * FINAL_INDEX and HELD_INDEX (lib/closing-holds.ts) and DUE_KEY (lib/closed-store-data.ts), which import this file;
 * tests/closing-moved-owner.test.ts puts stores in them by those names and fails when these differ.
 */
const CLOSING_FINAL_LINE = "nl:closing:final";
const CLOSING_WALK_LINE = "nl:closed:due";
const CLOSING_HELD_LINE = "nl:closing:held";
/**
 * A break's record and the line of breaks, by value: the same keys as recordKey and DUE in lib/plan-pause.ts, which
 * imports this file; tests/closing-moved-owner.test.ts sets a break by those names and fails when these differ.
 */
const breakKey = (ref: string) => `nl:pause:${ref}`;
const BREAK_LINE = "nl:pause:due";

/** EXISTS as Redis answers it for one key: 0 or 1 (a string of one over REST). */
const existsReply = (reply: unknown): 0 | 1 | null =>
  reply === 0 || reply === "0" ? 0 : reply === 1 || reply === "1" ? 1 : null;

/** A sorted set's score as Redis answers ZSCORE: nil, or a number (a string of one over REST). */
const isScore = (reply: unknown): boolean =>
  reply === null || (typeof reply === "number" && Number.isFinite(reply)) || (typeof reply === "string" && reply.trim() !== "" && Number.isFinite(Number(reply)));

/**
 * Whether a home store is in its closing (lib/plan-closing.ts): its plan ended on or after KEEP_NOTHING_FROM and does
 * not run, or it is in the final line (its closing day began, so it is seen through whatever the plan does since) or
 * in line for the walk that erases its records (lib/closed-store-data.ts). Everything that sees it through is keyed
 * by its ref, its owner's address: its place in those lines and in the line of ended plans, its closing state, and
 * its folder's holds, paid periods, notices and credit. A move gives it another ref, so the walk read the old one as
 * nil and dropped the store, the daily run took it out of every line as gone, and its record stayed at the new
 * address, never erased (Claude 6's probes P6 and P7 on #3643). Read under the store's own lock, so its plan cannot
 * change meanwhile, and a store whose plan runs enters neither line. Its members are held under its ref too, from the
 * day its plan ended (holdCharges, lib/closing-holds.ts): a plan that runs again is let go only by the daily
 * releaseRestarted, which finds the store by that ref, so a store still in that line keeps its address until then; a
 * move before it left the members paused for good and the buyers never told (Claude 1's review on #3672). A break the
 * creator set is kept under the ref too (lib/plan-pause.ts: its record and its place in the line of breaks): the
 * closing waits for it (onBreak, lib/plan-closing.ts) and the daily run of breaks finds the store by that ref to start
 * its plan again, so a store with a break set, begun or not, keeps its address until the break is taken back or over;
 * a move before it left the break at the old address and the closing began on the day the plan stopped (Revisor 2 on
 * #3672). A line or a break that does not read is never "not in it" (rule 24): it throws, and nothing moves.
 */
async function closingUnderway(store: Store): Promise<boolean> {
  if (!store.subscriptionActive && closesStore(Date.parse(store.planEndedAt))) return true;
  const ref = storeRef(store);
  const scores = repliesFor(await redisPipeline([["ZSCORE", CLOSING_FINAL_LINE, ref], ["ZSCORE", CLOSING_WALK_LINE, ref], ["ZSCORE", CLOSING_HELD_LINE, ref]]), 3);
  if (!scores || !scores.every(isScore)) throw new UnknownReplyError("a store's place in the closing lines (ZSCORE)");
  if (scores.some((score) => score !== null)) return true;
  const kept = repliesFor(await redisPipeline([["EXISTS", breakKey(ref)], ["ZSCORE", BREAK_LINE, ref]]), 2);
  const record = kept ? existsReply(kept[0]) : null;
  if (!kept || record === null || !isScore(kept[1])) throw new UnknownReplyError("a store's break (EXISTS, ZSCORE)");
  return record === 1 || kept[1] !== null;
}

/**
 * Moves a store from one sign-in address to another.
 *
 * The address is the key to everything here, which is kind right up until the
 * day a creator loses that inbox. This is the door out, and it only opens from
 * the inside: they move the store while they can still sign in.
 *
 * The new record is written before the old one is deleted, so an interrupted
 * move leaves the store findable rather than gone. The products stay where
 * they are: their records are filed under the catalog's own id, which the
 * record carries along.
 *
 * Files already attached keep working. Their paths were written down when they
 * were uploaded and are read back as written, so they stay reachable in the
 * folder of the old address; only new uploads land in the new one. The
 * account's other stores keep their folders as they are, because their keys
 * never held the address.
 */
/** Deletes only the unchanged losing copy, with both locks, the handle and stable id still agreeing. */
const SETTLE_MOVE_COPY = '-- marktmorgen:move-copy-settle:v1\nif redis.call("GET", KEYS[1]) ~= ARGV[1] or redis.call("GET", KEYS[2]) ~= ARGV[2] then return 0 end\nif redis.call("GET", KEYS[3]) ~= ARGV[3] or redis.call("GET", KEYS[4]) ~= ARGV[3] or redis.call("GET", KEYS[5]) ~= ARGV[4] then return 0 end\nreturn redis.call("DEL", KEYS[5])';

/**
 * A move that wrote the store at its new address and could not take it off
 * the old one leaves it on both (lib/move-repair.ts). With both stores' locks
 * held: the address the store's handle points to (written in the same step
 * that takes the old record away) is the store; the copy on the other is
 * deleted (fenced), and the account's other stores, rewritten for the new
 * address before that step, are written back to it or listed under it. The
 * copy is deleted when it is still what the move wrote (`copy`, its
 * copyPrint noted with the move's record, and its whole stored record exactly
 * what its reader gives back, at its own address), however the store itself changed
 * since (its daily jobs and Stripe's answers write to it by its id); without
 * that print, only when the two records are the same but for the address.
 * A copy somebody edited is never deleted: null is answered and the record
 * stays for a person (scripts/move-repair.mjs). Answers the address that
 * keeps it, or null when that cannot be told.
 */
export async function settleDoubledStore(fromEmail: string, toEmail: string, copy?: string): Promise<string | null> {
  const from = fromEmail.toLowerCase();
  const to = toEmail.toLowerCase();
  const settled = await withStore(from, (a, _saveA, heldA) =>
    withStore(to, async (b, _saveB, heldB): Promise<string | null> => {
      if (!a.handle || a.handle !== b.handle || !STORE_ID_PATTERN.test(a.sid) || a.sid !== b.sid || a.email.toLowerCase() !== from || b.email.toLowerCase() !== to) return null;
      const identity = repliesFor(await redisPipeline([["GET", handleKey(a.handle)], ["GET", storeIdKey(a.sid)]]), 2);
      if (!identity) throw new UnknownReplyError("a doubled store's identity");
      const [points, byId] = identity;
      const home = typeof points === "string" ? points.toLowerCase() : "";
      if ((home !== from && home !== to) || byId !== home) return null;
      // The copy left behind: deleted only while it is still what the move wrote (review of #2140), or, with no
      // print noted, while both records are the same but for the address.
      const left = home === from ? b : a;
      const leftAt = home === from ? to : from;
      // With a print, the whole stored record is compared too, not only its print, which is taken without the
      // address (Claude 7 on #2271, MEDIUM): the copy is deleted only while the record kept there is exactly what
      // its reader gives back, at its own address, so a field the reader drops or another address in it is kept.
      const record = repliesFor(await redisPipeline([["GET", await ownerKey(leftAt)]]), 1);
      if (!record) throw new UnknownReplyError("a doubled store's losing copy");
      const untouched = record[0] === recordJson(left) && (copy
        ? (await copyPrint(left)) === copy
        : recordJson({ ...a, email: "" }) === recordJson({ ...b, email: "" }));
      if (!untouched) return null;
      const read = repliesFor(await redisPipeline([["SMEMBERS", await accountKey(from)]]), 1);
      // Rule 30: the same exact read as accountStores; an unknown member stops the repair before any write.
      const extras = read ? storeIdList(read[0]) : null;
      if (!extras) throw new UnknownReplyError("an account's stores");
      for (const sid of extras) {
        const back = await withStore(extraRef(sid), async (extra, _save, held) => {
          if (!extra.extra || extra.sid !== sid || ![from, to].includes(extra.email.toLowerCase())) {
            throw new UnknownReplyError("a doubled store's other-store identity");
          }
          if (extra.email.toLowerCase() === home) return true;
          return setIfHeld(held, await ownerKey(extraRef(sid)), recordJson({ ...extra, email: home }));
        });
        if (back !== true) throw new StoreBusyError();
      }
      if (home === to && extras.length) {
        // A pipeline is not a transaction: retain the source index until its destination is confirmed.
        const added = repliesFor(await redisPipeline([["SADD", await accountKey(to), ...extras]]), 1);
        const count = added ? countOf(added[0]) : null;
        if (count === null || count > extras.length) throw new UnknownReplyError("a repaired account's destination index");
        const removed = repliesFor(await redisPipeline([["DEL", await accountKey(from)]]), 1);
        if (removed?.[0] !== 1) throw new UnknownReplyError("a repaired account's source index");
      }
      // Identity, both locks and the whole losing record are checked together with deletion.
      // A late change after the reads above is kept for manual repair, never deleted.
      const receipt = repliesFor(await redisPipeline([["EVAL", SETTLE_MOVE_COPY, 5,
        heldA.key, heldB.key, handleKey(a.handle), storeIdKey(left.sid), await ownerKey(leftAt),
        heldA.token, heldB.token, home, recordJson(left),
      ]]), 1);
      if (receipt?.[0] !== 1) throw new StoreBusyError();
      return home;
    }),
  );
  return typeof settled === "string" ? settled : null;
}

export async function moveAccount(
  fromEmail: string,
  toEmail: string,
  /** Told, before the old record is taken away, the fingerprint of what was written at the new address (copyPrint). */
  onCopy?: (print: string) => Promise<void>,
): Promise<MoveResult> {
  const from = fromEmail.toLowerCase();
  const to = toEmail.toLowerCase();
  if (from === to) return { ok: false, reason: "same" };
  if (!isRedisConfigured()) return { ok: false, reason: "none" };

  const result = await withStore<MoveResult>(from, async (store, _save, held) => {
    // A store in its closing keeps its address until its records are erased, or its plan runs again and its members are let go; one with a break set, until the break is taken back or over (closingUnderway).
    if (await closingUnderway(store)) return { ok: false, reason: "closing" };
    // The address it is moving to must not already own a store of its own.
    const read = repliesFor(await redisPipeline([
      ["GET", await ownerKey(to)],
      ["SCARD", await accountKey(to)],
    ]), 2);
    // A count that does not read is unknown (rule 24), never NaN passed as "it owns no store".
    const theirs = read ? countOf(read[1]) : null;
    if (!read || theirs === null) throw new UnknownReplyError("the stores of the address moved to");
    const existing = read[0];
    if ((typeof existing === "string" && existing) || theirs > 0) {
      return { ok: false, reason: "taken" };
    }

    // The account's other stores go with it. Their keys do not contain the
    // address, so only the owner written inside each one changes — each read
    // and written under its own lock, taken inside this one, so a change
    // made to one of them in the same instant is neither lost nor undone.
    const refs = (await accountStores(from)).filter((other) => other.extra).map(storeRef);
    return withStores(refs, async (others) => {
      const next: Store = { ...store, email: to };
      const moved = others.map(({ store: other, held: lock }) => ({ before: other, next: { ...other, email: to }, lock }));
      // The same checks as every other write (guardRecord), before anything is
      // written: each record keeps its catalog and every product in it.
      guardRecord(store, next);
      for (const one of moved) guardRecord(one.before, one.next);
      // Every lock made to last another term, then each record written only
      // while its lock is still ours (lib/redis-lock.ts). The new address's
      // record only where there is none: a store made there in the meantime
      // is never written over. A write refused here leaves the old records
      // as they were, still the account, at its old address.
      // What will be written at the new address is noted with the move's record first (lib/auth.ts noteMoveCopy),
      // so a repair can tell the copy left behind from the store edited since, and the call to note it is never in
      // the window between the last lock renewal and the writes (Claude 5 on #2271, LOW 1). Noted before the record
      // exists there, it is harmless: the repair compares only when both records are there. Best effort: without
      // it the repair compares the two records whole.
      if (onCopy) await onCopy(await copyPrint(next)).catch((error) => console.error("noting a move's copy failed", error));
      for (const lock of [held, ...moved.map((one) => one.lock)]) {
        if (!(await holdLock(lock))) throw new StoreBusyError();
      }
      if (!(await setIfHeld(held, await ownerKey(to), recordJson(next), { absent: true }))) {
        return { ok: false, reason: "taken" };
      }
      const written: typeof moved = [];
      for (const one of moved) {
        if (!(await setIfHeld(one.lock, await ownerKey(storeRef(one.before)), recordJson(one.next)))) {
          // Everything written so far is taken back, so the account is not
          // left half at each address.
          for (const done of written) {
            await setIfHeld(done.lock, await ownerKey(storeRef(done.before)), recordJson(done.before)).catch(() => false);
          }
          await redisPipeline([["DEL", await ownerKey(to)]]).catch(() => {});
          throw new StoreBusyError();
        }
        written.push(one);
      }
      // The last step deletes the old record unfenced: the old address's lock is made to last again right before it,
      // after the other stores' writes, which hold their own locks, not this one. A lock that ran out meanwhile, and
      // a write that may have landed on the old address with it, stops the move here as busy, the old record kept,
      // so the route keeps the move marked for a repair (Claude 5 on #2271, LOW 1 and its rule 30 sibling).
      if (!(await holdLock(held))) throw new StoreBusyError();
      const handles = [store.handle, ...store.previousHandles];
      await redisPipeline([
        ...handles.map((handle) => ["SET", handleKey(handle), to]),
        ...(store.sid ? [["SET", storeIdKey(store.sid), to]] : []),
        ...(moved.length ? [["SADD", await accountKey(to), ...moved.map((one) => one.before.sid)]] : []),
        ["DEL", await accountKey(from)],
        ["DEL", await ownerKey(from)],
      ]);
      return { ok: true, store: next };
    });
  });
  return result ?? { ok: false, reason: "none" };
}

export type ReleaseResult =
  | { ok: true; store: Store }
  | { ok: false; reason: "none" | "current" | "unknown" };

/**
 * Lets go of an address the store used before.
 *
 * This is the one destructive thing a creator can do to their own audience,
 * so it is never automatic and never implied: a link still printed under that
 * name stops working the moment it is released, and a month later the name
 * may belong to somebody else. It exists because the opposite is worse. An
 * address mistyped and abandoned a minute later, never published anywhere,
 * would otherwise sit on a slot for good.
 *
 * Freeing the slot costs the name: it goes back on the shelf rather than
 * staying quietly in this account. That is what keeps the ceiling honest —
 * nobody can pile up names by releasing them.
 */
export async function releaseHandle(
  email: string,
  rawHandle: string,
): Promise<ReleaseResult> {
  const handle = normaliseHandle(rawHandle);

  const result = await withStore<ReleaseResult>(email, async (store, save) => {
    if (store.handle === handle) return { ok: false, reason: "current" };
    if (!store.previousHandles.includes(handle)) {
      return { ok: false, reason: "unknown" };
    }

    await redisPipeline([
      [
        "SET",
        handleKey(handle),
        `${RELEASED_PREFIX}${new Date().toISOString()}`,
        "EX",
        RELEASE_QUARANTINE_DAYS * 24 * 60 * 60,
      ],
    ]);

    const next = await save({
      ...store,
      previousHandles: store.previousHandles.filter((old) => old !== handle),
      releasedHandles: [...store.releasedHandles.filter((old) => old !== handle), handle],
    });
    return { ok: true, store: next };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Every address this store's sales may be recorded under in Stripe: the one
 * it has, the ones that still lead here, and the ones it let go of.
 */
export function saleHandles(store: Pick<Store, "handle" | "previousHandles" | "releasedHandles">): Set<string> {
  return new Set([store.handle, ...store.previousHandles, ...(store.releasedHandles ?? [])]);
}

export type DetailsResult =
  | { ok: true; store: Store }
  | { ok: false; reason: "none" | "name" };

/**
 * Changes the name and the description the public page shows.
 *
 * The address is deliberately not touched here: it is the part other people
 * have written down, so it has a door of its own with its own warnings.
 */
export async function updateDetails(
  email: string,
  rawName: string,
  rawBio: string,
): Promise<DetailsResult> {
  const name = rawName.trim().slice(0, MAX_NAME_LENGTH);
  if (!name) return { ok: false, reason: "name" };
  const next = await patchStore(email, () => ({ name, bio: rawBio.trim().slice(0, MAX_BIO_LENGTH) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

// ---- Changing one product ---------------------------------------------------

type Refusal<R extends string> = { ok: false; reason: R };

function refused<R extends string>(value: unknown): value is Refusal<R> {
  return typeof value === "object" && value !== null && (value as { ok?: unknown }).ok === false;
}

/**
 * Reads one product in full under the store's lock, lets `change` rewrite it
 * or refuse, and saves it. `extra` changes the store record in the same
 * write. What comes back is the store and the product as saved, and the
 * product as it was.
 */
async function onProduct<R extends string>(
  email: string,
  id: string,
  change: (product: Product, store: Store) => Product | Refusal<R> | Promise<Product | Refusal<R>>,
  extra: (store: Store, product: Product) => Partial<Store> = () => ({}),
  after?: (store: Store, product: Product) => Promise<void>,
): Promise<{ ok: true; store: Store; product: Product; before: Product } | Refusal<R | "none" | "unknown">> {
  const result = await withStore(email, async (store, save) => {
    const product = await readProduct(store, id);
    if (!product) return { ok: false as const, reason: "unknown" as const };
    const changed = await change(product, store);
    if (refused<R>(changed)) return changed;
    const saved = await save({ ...store, ...extra(store, changed) }, { put: [changed] });
    // Still under the lock: what has to be written with the record, so no other write of the product comes between.
    if (after) await after(saved, changed);
    return { ok: true as const, store: saved, product: changed, before: product };
  });
  return result ?? { ok: false, reason: "none" };
}

export type CallResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | "free" | "recurring" | "options" | "delivery" | "course" | "pwyw" | "bundle" | "lengths_package" | "lengths_price" };

/**
 * Makes a product a paid call, changes when it can be booked, or turns it
 * back into an ordinary product.
 *
 * A product can become a call only when nothing else is attached to it: no
 * file, no link, no price options and no schedule of payments. Those would
 * all be things the buyer is promised and never sent.
 */
export async function setProductCall(
  email: string,
  id: string,
  setup: CallSetup | null,
): Promise<CallResult> {
  return onProduct<"free" | "recurring" | "options" | "delivery" | "course" | "pwyw" | "bundle" | "lengths_package" | "lengths_price">(
    email,
    id,
    (product) => {
      // Several lengths (lib/call-lengths.ts), read again on the record as it is now, under its write: never with a package,
      // whose sessions are free once bought, and only while the first is still at the product's price.
      if (setup?.lengths?.length) {
        if (product.callPackage) return { ok: false, reason: "lengths_package" };
        if (setup.lengths[0].cents !== product.priceCents) return { ok: false, reason: "lengths_price" };
      }
      if (setup) {
        if (isFree(product)) return { ok: false, reason: "free" };
        // A bundle hands over its products; a time in a calendar is not one.
        if (isBundle(product)) return { ok: false, reason: "bundle" };
        if (product.recurring) return { ok: false, reason: "recurring" };
        if (product.options.length > 0) return { ok: false, reason: "options" };
        if (product.file || product.link || product.shipping) return { ok: false, reason: "delivery" };
        if (product.course || product.podcast) return { ok: false, reason: "course" };
        if (product.pwyw) return { ok: false, reason: "pwyw" };
      }
      return { ...product, call: setup };
    },
    (store) => ({ callsId: store.callsId ?? (setup ? newListId() : null) }),
  );
}

export type CourseResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | "free" | "options" | "delivery" | "call" | "not_empty" | "bundle" };

/**
 * Makes a product a course, or turns an empty course back into an ordinary
 * product.
 *
 * Like a call, a course can only be made from a product with nothing else
 * attached, because it delivers its own lessons. It can only be turned back
 * once its lessons are gone, so a course full of work is never lost to one
 * press; the course record itself is the caller's to create and drop.
 */
export async function setProductCourse(
  email: string,
  id: string,
  course: CourseRef | null,
): Promise<CourseResult> {
  return onProduct<"free" | "options" | "delivery" | "call" | "not_empty" | "bundle">(email, id, (product) => {
    if (course) {
      if (isFree(product)) return { ok: false, reason: "free" };
      if (isBundle(product)) return { ok: false, reason: "bundle" };
      if (product.options.length > 0) return { ok: false, reason: "options" };
      if (product.file || product.link) return { ok: false, reason: "delivery" };
      if (product.call) return { ok: false, reason: "call" };
      if (product.podcast) return { ok: false, reason: "call" };
      // A physical product delivers what is shipped (lib/shipping.ts).
      if (product.shipping) return { ok: false, reason: "delivery" };
    } else if (product.course && product.course.lessons > 0) {
      return { ok: false, reason: "not_empty" };
    }
    return { ...product, course };
  });
}

export type PodcastResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | "free" | "options" | "delivery" | "call" | "course" | "not_empty" | "bundle" };

/**
 * Makes a product a private podcast, or turns an empty one back into an
 * ordinary product. The same rules as a course: it delivers its own
 * episodes, so nothing else may be attached, and one with episodes is never
 * turned back by one press. A podcast may be sold once or as a membership.
 */
export async function setProductPodcast(email: string, id: string, podcast: PodcastRef | null): Promise<PodcastResult> {
  return onProduct<"free" | "options" | "delivery" | "call" | "course" | "not_empty" | "bundle">(email, id, (product) => {
    if (podcast) {
      if (isFree(product)) return { ok: false, reason: "free" };
      if (isBundle(product)) return { ok: false, reason: "bundle" };
      if (product.options.length > 0) return { ok: false, reason: "options" };
      if (product.file || product.link) return { ok: false, reason: "delivery" };
      if (product.call) return { ok: false, reason: "call" };
      if (product.course) return { ok: false, reason: "course" };
      if (product.shipping) return { ok: false, reason: "delivery" };
    } else if (product.podcast && product.podcast.episodes > 0) {
      return { ok: false, reason: "not_empty" };
    }
    return { ...product, podcast };
  });
}

/** Keeps the episode count a product carries in step with its podcast. */
export async function setPodcastEpisodes(email: string, id: string, episodes: number): Promise<void> {
  const store = await storeForEmail(email);
  if (!store) return;
  const current = await readListing(store, id);
  if (!current?.podcast || current.podcast.episodes === episodes) return;
  await onProduct<never>(email, id, (product) =>
    product.podcast ? { ...product, podcast: { id: product.podcast.id, episodes } } : product,
  );
}

/**
 * Offers a weekly call as a package of sessions too, or stops offering it
 * (null). Only a call booked in weekly hours: dated live sessions are bought
 * one date at a time.
 */
export async function setCallPackage(email: string, id: string, pkg: CallPackage | null): Promise<{ ok: true; store: Store; product: Product } | { ok: false; reason: "none" | "unknown" | "call" | "lengths" }> {
  return onProduct<"call" | "lengths">(email, id, (product) => {
    if (pkg && product.call?.kind !== "weekly") return { ok: false, reason: "call" };
    // A package's sessions are free once bought, so a call with several lengths (lib/call-lengths.ts) has none: a long one would be had at a short one's price.
    if (pkg && product.call?.lengths?.length) return { ok: false, reason: "lengths" };
    return { ...product, callPackage: pkg };
  });
}

/** Keeps the lesson count a product carries in step with its course. */
export async function setCourseLessons(email: string, id: string, lessons: number): Promise<void> {
  const store = await storeForEmail(email);
  if (!store) return;
  const current = await readListing(store, id);
  if (!current?.course || current.course.lessons === lessons) return;
  await onProduct<never>(email, id, (product) =>
    product.course ? { ...product, course: { id: product.course.id, lessons } } : product,
  );
}

/**
 * Gives the store its community, or switches it on or off. The id is made
 * once and kept, so switching off and on again finds every post where it was.
 */
export async function setCommunity(email: string, on: boolean): Promise<Store | null> {
  return patchStore(email, (store) => ({
    community: { id: store.community?.id ?? crypto.randomUUID().replace(/-/g, ""), on },
  }));
}

/** Saves how the creator's emails are signed. */
export async function setMailSettings(email: string, mail: MailSettings): Promise<Store | null> {
  return patchStore(email, (store) => ({ mail, listId: store.listId ?? newListId() }));
}

/** Records the store's own domain, or takes it off (null). */
export async function setDomain(email: string, domain: StoreDomain | null): Promise<Store | null> {
  return patchStore(email, () => ({ domain }));
}

/** Gives a store its list, the first time something needs one. */
export async function ensureListId(email: string): Promise<Store | null> {
  const store = await storeForEmail(email);
  if (!store || store.listId) return store;
  return patchStore(email, (current) => (current.listId ? null : { listId: newListId() }));
}

export type ExtrasResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | "kind" | "target" | "price" | "plan_price" | "sold_with" | "twice" | "full" | "slot" };

/**
 * Sets or clears a product's limited quantity and its order bump.
 *
 * Both apply to one-off paid products only. The product offered in the box
 * must be another one-off of the same store with one price and one delivery,
 * and it can never cost more that way than on its own.
 */
/** Whether a product is also sold inside a bundle, in a checkout box or as an offer after paying. */
async function soldWithOthers(store: Store, id: string): Promise<boolean> {
  const others = (await readListings(store)).filter((p) => p.id !== id);
  if (others.some((p) => (p.bundle ?? []).includes(id) || bumpTargets(p).includes(id))) return true;
  const withFunnel = await readProducts(store, idsOfKind(store, "funnel").filter((other) => other !== id));
  return withFunnel.some((p) => (p.funnel?.steps ?? []).some((step) => step.productId === id));
}

export async function setProductExtras(
  email: string,
  id: string,
  /**
   * `bump` sets the box at `slot` (0 for the first; one past the last adds a
   * box), or takes it away when null, moving the ones after it up.
   */
  change: { stock?: number | null; bump?: Bump | null; slot?: number; plan?: Plan | null },
): Promise<ExtrasResult> {
  return onProduct<"kind" | "target" | "price" | "plan_price" | "sold_with" | "twice" | "full" | "slot">(
    email,
    id,
    async (product, store) => {
      const next: Product = { ...product };
      if (change.stock !== undefined) {
        if (change.stock !== null && !isOneOff(product)) return { ok: false, reason: "kind" };
        // Only a checkout of its own counts a sale against the number: a
        // product also sold inside a bundle, in a checkout box or as an offer
        // after paying would be sold past it.
        if (change.stock !== null && product.stock === null && (await soldWithOthers(store, product.id))) {
          return { ok: false, reason: "sold_with" };
        }
        next.stock = change.stock;
      }
      if (change.bump !== undefined) {
        const slot = change.slot ?? 0;
        if (!Number.isInteger(slot) || slot < 0 || slot > product.bumps.length) return { ok: false, reason: "slot" };
        if (change.bump !== null) {
          // The amount a buyer chooses has to be the checkout's only line.
          if (!isOneOff(product) || product.pwyw) return { ok: false, reason: "kind" };
          if (slot >= MAX_BUMPS) return { ok: false, reason: "full" };
          const target = await readListing(store, change.bump.productId);
          if (!target || target.id === product.id || !canBeBumped(target)) return { ok: false, reason: "target" };
          // One product, one box: the same thing offered twice is one offer.
          if (product.bumps.some((other, at) => at !== slot && other.productId === target.id)) return { ok: false, reason: "twice" };
          if (change.bump.priceCents > target.priceCents) return { ok: false, reason: "price" };
          // Stripe's smallest charge in the store's currency (lib/money.ts).
          if (change.bump.priceCents < currencyRule(store.currency).minCharge) return { ok: false, reason: "price" };
          const bumps = [...product.bumps];
          bumps[slot] = change.bump;
          next.bumps = bumps;
        } else {
          if (slot >= product.bumps.length) return { ok: false, reason: "slot" };
          next.bumps = product.bumps.filter((_, at) => at !== slot);
        }
      }
      if (change.plan !== undefined) {
        let plan = change.plan;
        if (plan !== null) {
          // A physical product is paid in full (lib/shipping.ts).
          if (!isOneOff(product) || product.pwyw || product.shipping) return { ok: false, reason: "kind" };
          if (product.options.length > 0) {
            // Several prices: a payment for each, kept only for prices the
            // product has, every one the buyer can pick covered in full.
            const ids = new Set(product.options.map((option) => option.id));
            const options = Object.fromEntries(Object.entries(plan.options ?? {}).filter(([id]) => ids.has(id)));
            const each = Object.values(options);
            if (each.length === 0) return { ok: false, reason: "plan_price" };
            plan = { payments: plan.payments, interval: plan.interval, amountCents: Math.min(...each), options };
            if (uncoveredOption(product, plan)) return { ok: false, reason: "plan_price" };
          } else {
            plan = { payments: plan.payments, interval: plan.interval, amountCents: plan.amountCents };
            if (plan.payments * plan.amountCents < product.priceCents) return { ok: false, reason: "price" };
          }
          // Stripe's smallest charge in the store's currency (lib/money.ts); amountCents is the smallest payment.
          if (plan.amountCents < currencyRule(store.currency).minCharge) return { ok: false, reason: "price" };
        }
        next.plan = plan;
      }
      return next;
    },
    (store) => ({ statsId: store.statsId ?? newListId() }),
  );
}

/** Switches sales tax on or off for the store's checkouts. */
export async function setTax(
  email: string,
  tax: TaxSetting,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ tax: parseTax(tax) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/**
 * Switches the abandoned-checkout reminder on or off. The store is also given
 * the id its reminders are counted and stopped under, if it has none yet.
 */
export async function setRecovery(
  email: string,
  recovery: RecoverySetting,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, (store) => ({ recovery: parseRecovery(recovery), statsId: store.statsId ?? newListId() }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Saves the offer made to members on their way out, or takes it away. */
export async function setSaveOffer(
  email: string,
  save: SaveOffer,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ save: parseSaveOffer(save) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Saves how many months members may pause for, 0 to switch it off. */
export async function setPauseMonths(email: string, months: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" | "months" }> {
  const pause = parsePauseMonths(months);
  if (pause !== months) return { ok: false, reason: "months" };
  const next = await patchStore(email, () => ({ pause }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/**
 * Saves the question asked before a member cancels (lib/leave-rules.ts). A
 * reason of the creator's own keeps its id while its words stay, so its
 * answers keep adding up; a new one is given an id here.
 */
export async function setLeaving(email: string, raw: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" | "leaving" }> {
  const value = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  const own = (Array.isArray(value.own) ? value.own : []).map((item) => {
    const o = item && typeof item === "object" ? (item as { id?: unknown; text?: unknown }) : {};
    return { id: typeof o.id === "string" && o.id ? o.id : `own_${crypto.randomUUID().replace(/-/g, "").slice(0, 6)}`, text: o.text };
  });
  const leaving = parseLeave({ ...value, own });
  if (own.filter((o) => typeof o.text === "string" && o.text.trim()).length !== leaving.own.length) return { ok: false, reason: "leaving" };
  const next = await patchStore(email, () => ({ leaving }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Whether each sale and each alert is posted to the store's chat (lib/chat-summary.ts). */
export async function setChatSales(email: string, on: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ chatSales: on === true }));
}

/**
 * The optional alert emails switched off (lib/notify-prefs-rules.ts): the whole list, replacing the one before; `[]`
 * turns every one back on. An always-on notice is refused as such, and anything that is not a list of distinct
 * optional events as invalid; nothing is written either way.
 */
export async function setAlertEmailsOff(email: string, raw: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "invalid" | "always_on" | "none" }> {
  if (Array.isArray(raw) && raw.some(isAlwaysOn)) return { ok: false, reason: "always_on" };
  const off = parseOff(raw);
  if (!off) return { ok: false, reason: "invalid" };
  const next = await patchStore(email, () => ({ alertEmailsOff: off }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** The sites that may open the store's checkout with the checkout script (lib/embed-sites.ts): the whole list, as typed. */
export async function setEmbedSites(email: string, value: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "invalid" | "too_many" | "none"; line?: string }> {
  const read = readEmbedSites(value);
  if (!read.ok) return read;
  const next = await patchStore(email, () => ({ embedSites: read.sites }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** How long after a visit a sale is still credited to it (lib/attribution-rules.ts). */
export async function setAttributionDays(email: string, days: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "invalid" | "none" }> {
  const n = typeof days === "string" ? Number(days) : days;
  if (!(ATTRIBUTION_DAYS as readonly unknown[]).includes(n)) return { ok: false, reason: "invalid" };
  const next = await patchStore(email, () => ({ attributionDays: parseAttributionDays(n) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Which ad platforms get conversions from the server (lib/ad-events.ts): set when a token is saved or removed. */
export async function setAdsServer(email: string, platforms: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ adsServer: parseAdsServer(platforms) }));
}

/** Whether the weekly email opens with a summary written by AI (lib/numbers-ask.ts). */
export async function setWeeklyAi(email: string, on: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ weeklyAi: on === true }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Saves the come-back email to members who stopped coming (lib/member-health-rules.ts). */
export async function setNudge(email: string, raw: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" | "address" }> {
  const nudge = parseNudge(raw);
  const asked = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (asked.on === true && !nudge.on) return { ok: false, reason: "address" };
  const next = await patchStore(email, () => ({ nudge }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Saves the one email offering monthly members the yearly price (lib/yearly-ask.ts). */
export async function setYearlyAsk(email: string, raw: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" | "address" }> {
  const yearlyAsk = parseYearlyAsk(raw);
  const asked = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (asked.on === true && !yearlyAsk.on) return { ok: false, reason: "address" };
  const next = await patchStore(email, () => ({ yearlyAsk }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Saves what members are told when a payment fails (lib/dunning-rules.ts). */
export async function setDunning(email: string, raw: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" | "dunning" }> {
  const dunning = parseDunning(raw);
  const asked = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
  if (dunning.reminders !== asked.reminders || dunning.cardNotice !== asked.cardNotice) return { ok: false, reason: "dunning" };
  const next = await patchStore(email, () => ({ dunning }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

export async function setWinBack(
  email: string,
  winback: WinBack,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ winback: parseWinBack(winback) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

export async function setWelcomeOffer(
  email: string,
  offer: WelcomeOffer,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ welcomeOffer: parseWelcomeOffer(offer) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

export async function setInboxSetting(
  email: string,
  inbox: InboxSetting,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ inbox: parseInboxSetting(inbox) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

export async function setStoreSale(
  email: string,
  sale: StoreSale,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, (current) => {
    const parsed = parseSale(sale);
    return { sale: parsed, pastSales: withPastSale(current.pastSales ?? [], current.sale, parsed, Math.floor(Date.now() / 1000)) };
  });
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Sets the memberships members can switch between; fewer than two is none. */
export async function setStoreTiers(email: string, tiers: string[]): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ tiers: parseTiers(tiers) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

export type FunnelResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | FunnelProblem };

/**
 * Sets or clears what is offered after paying for one product. Checked
 * against the store as it is now (lib/funnel.ts), so a funnel that could not
 * be shown to a buyer is refused here rather than skipped on the thanks page.
 */
export async function setProductFunnel(email: string, id: string, funnel: Funnel | null): Promise<FunnelResult> {
  return onProduct<FunnelProblem>(email, id, async (product, store) => {
    if (funnel) {
      // A bundle holding a course is not offered in one click (lib/bundles.ts).
      const offered = await offerableAfterPaying(store, await readListings(store, funnel.steps.map((step) => step.productId)));
      const problem = funnelProblem(funnel, offered, product);
      if (problem) return { ok: false, reason: problem };
      // Each offer is a charge of its own: not under Stripe's smallest one in
      // the store's currency (lib/money.ts).
      const least = currencyRule(store.currency).minCharge;
      if (funnel.steps.some((step) => step.priceCents < least)) return { ok: false, reason: "price" };
    }
    return { ...product, funnel };
  });
}

/**
 * How many products have a price. Everything else that carries an amount —
 * a price option, an offer at checkout or after paying, a plan's payment, a
 * suggested price — is only live on a product with a price, so a free
 * product counts for nothing. Answered from the store record's index
 * (lib/catalog.ts): a product with price options is always a paid one.
 */
export function pricedProducts(store: Store): number {
  return store.catalog.items.filter((item) => (item.kind & KIND.paid) !== 0 || item.options.length > 0).length;
}

/** One amount that would fall below the smallest charge of the currency a store is moving to. */
export type CurrencyShortfall = {
  productId: string;
  /** The product it is on. */
  title: string;
  /**
   * What it is: the product's price, the floor of a price the buyer chooses,
   * a price option, the offer at checkout, an offer after paying, one
   * payment of a payment plan, or the deposit on an in-person booking
   * (lib/call-deposit.ts).
   */
  what: "price" | "minimum" | "option" | "bump" | "offer" | "plan" | "deposit" | "length";
  /** The option's label, or the title of the product offered; "" otherwise. */
  label: string;
  /** In the smallest unit, the same number in either currency. */
  amount: number;
};

/**
 * Every amount of these products that would be a charge Stripe refuses in
 * `currency` (lib/money.ts, minCharge): a price, a pay-what-you-want floor
 * (the product's price), a price option, the offer at checkout, each offer
 * after paying and each payment of a plan. Free products and free options
 * are not charges and are left out.
 */
export function chargesBelow(products: Product[], currency: Currency): CurrencyShortfall[] {
  const least = currencyRule(currency).minCharge;
  const titles = new Map(products.map((p) => [p.id, p.title]));
  const out: CurrencyShortfall[] = [];
  for (const p of products) {
    const on = (what: CurrencyShortfall["what"], label: string, amount: number) =>
      out.push({ productId: p.id, title: p.title, what, label, amount });
    if (p.priceCents > 0 && p.priceCents < least) on(p.pwyw ? "minimum" : "price", "", p.priceCents);
    for (const option of p.options) if (option.priceCents > 0 && option.priceCents < least) on("option", option.label, option.priceCents);
    for (const bump of p.bumps) if (bump.priceCents < least) on("bump", titles.get(bump.productId) ?? "", bump.priceCents);
    for (const step of p.funnel?.steps ?? []) if (step.priceCents < least) on("offer", titles.get(step.productId) ?? "", step.priceCents);
    if (p.plan && p.plan.amountCents < least) on("plan", "", p.plan.amountCents);
    // A deposit below the smallest charge would quietly become the whole price (lib/call-deposit.ts, chargeNow): said instead.
    if (p.call?.deposit && p.call.deposit < least) on("deposit", "", p.call.deposit);
    // A call's other lengths (lib/call-lengths.ts) are charged at their own prices: each one below the smallest charge is said too.
    for (const length of (p.call?.lengths ?? []).slice(1)) if (length.cents < least) on("length", `${length.minutes} minutes`, length.cents);
  }
  return out;
}

export type CurrencyResult =
  | { ok: true; store: Store }
  | { ok: false; reason: "none" | "decimals" }
  | { ok: false; reason: "minimum"; items: CurrencyShortfall[] };

/**
 * Changes what the store charges in.
 *
 * Every saved amount keeps its number: a product at 49 is 49 in the new
 * currency, which the studio says in plain words before the creator agrees.
 * That only holds between two currencies written with the same decimals. A
 * price of 49.99 has no meaning in yen, and 4999 yen read back as dollars
 * would be a price a hundred times what was meant, so a store with prices
 * cannot move between the yen and a two-decimal currency: it is refused
 * rather than rounded behind the creator's back. A free product may still
 * hold an offer, a plan or a suggested price from when it had one; on such a
 * move they are dropped, so none comes back to life in the wrong scale — each
 * such product read and written in its own record, under the store's lock.
 * Between two currencies with the same decimals, a move is refused while any
 * amount would fall below the new currency's smallest charge (chargesBelow):
 * 5.00 is a fine price in dollars and a charge Stripe refuses in kronor, and
 * the creator fixes those first rather than meeting it at a buyer's checkout.
 * The route asks the rest — the creator's agreement, and that no membership
 * or plan is running on Stripe in the old currency (app/api/store/currency).
 */
export async function setCurrency(email: string, currency: Currency): Promise<CurrencyResult> {
  const result = await withStore<CurrencyResult>(email, async (store, save) => {
    if (store.currency === currency) return { ok: true, store };
    const rescaled = currencyRule(store.currency).decimals !== currencyRule(currency).decimals;
    if (rescaled && pricedProducts(store) > 0) return { ok: false, reason: "decimals" };
    if (!rescaled && pricedProducts(store) > 0) {
      const items = chargesBelow(await readProducts(store), currency);
      if (items.length) return { ok: false, reason: "minimum", items };
    }
    const put = rescaled
      ? (await readProducts(store))
          .filter((p) => p.bumps.length || p.plan || p.funnel || p.pwyw)
          .map((p) => ({ ...p, bumps: [], plan: null, funnel: null, pwyw: null }))
      : [];
    return { ok: true, store: await save({ ...store, currency }, { put }) };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Saves the affiliate programme's terms. The store is also given the id its
 * affiliates, clicks and sales are kept under, if it has none yet.
 */
export async function setAffiliateSetting(
  email: string,
  setting: AffiliateSetting,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" | "listing" }> {
  const next = await patchStore(email, (store) => {
    const known = new Set(productIds(store));
    const parsed = parseAffiliateSetting(setting);
    const rates = Object.fromEntries(Object.entries(parsed.rates).filter(([id]) => known.has(id)));
    return { affiliates: { ...parsed, rates }, statsId: store.statsId ?? newListId() };
  });
  // Whether this creator's program is listed in the affiliate directory, kept
  // in step on the save rather than reconstructed by walking every store
  // (lib/directory-index.ts); the save also drops the directory's kept rows.
  // A rejected index write is never a saved answer (Codex N1 on #3062): the program is saved, but a creator who left the
  // directory would stay listed until a rebuild, so they are told to save again. The same save sent again writes the
  // same program and keeps the index in step.
  if (next) {
    const kept = await rememberListing(next).then(() => true, (error: unknown) => {
      console.error("remembering a directory listing failed", error);
      return false;
    });
    if (!kept) return { ok: false, reason: "listing" };
  }
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Saves the creator's ad pixels. */
export async function setPixels(
  email: string,
  pixels: Pixels,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ pixels: parsePixels(pixels) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Keeps the store's copy of which buyers go to its email platform (lib/email-sync.ts). */
export async function setEmailSyncRef(email: string, ref: EmailSyncRef | null): Promise<Store | null> {
  return patchStore(email, (store) => {
    const emailSync = parseEmailSyncRef(ref);
    return JSON.stringify(emailSync) === JSON.stringify(store.emailSync) ? null : { emailSync };
  });
}

/** Whether the store shows its latest real purchases (lib/recent-sales.ts). */
export async function setRecentSales(email: string, on: boolean): Promise<Store | null> {
  return patchStore(email, (store) => (store.recentSales === on ? null : { recentSales: on }));
}

/** Keeps the store's note of whether a device wants each sale (lib/phone-alerts.ts). */
export async function setAskWhyNot(email: string, on: boolean): Promise<Store | null> {
  return patchStore(email, (store) => (store.askWhyNot === on ? null : { askWhyNot: on }));
}

export async function setPhoneSales(email: string, on: boolean): Promise<Store | null> {
  return patchStore(email, (store) => (store.phoneSales === on ? null : { phoneSales: on }));
}

/**
 * Gives a store written before visits were counted the id they are counted
 * under. Called from the owner's own studio, so it never races a visitor.
 */
export async function ensureStatsId(email: string): Promise<Store | null> {
  const store = await storeForEmail(email);
  if (!store) return null;
  if (store.statsId) return store;
  return patchStore(email, (current) => (current.statsId ? null : { statsId: newListId() }));
}

/** Changes the theme and the colour of the public page. */
export async function updateLook(
  email: string,
  look: StoreLook,
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, () => ({ look: parseLook(look) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** A photo the store keeps and does not show (Store.photoLeft): its id, when it was named (seconds), and whether the page stopped showing it. */
export type PhotoLeft = { id: string; at: number; gone: boolean };

/** How long a photo written and not put on yet is left alone: longer than any function may run (800 s at most on Vercel), and far longer than the store lock its pointing holds. */
export const PHOTO_PENDING_SECONDS = 15 * 60;
/** The most photos a store names without showing: past it a new upload waits (lib/store-data-registry). */
export const PHOTO_LEFT_MAX = 2;

/** Reads the photos a record names without showing; every well-formed name is kept, so none is lost to a read. */
function photoLeftOf(raw: unknown): { photoLeft?: PhotoLeft[] } {
  if (!Array.isArray(raw)) return {};
  const out: PhotoLeft[] = [];
  for (const row of raw as unknown[]) {
    if (!row || typeof row !== "object") continue;
    const { id, at, gone } = row as { id?: unknown; at?: unknown; gone?: unknown };
    if (typeof id !== "string" || !PHOTO_ID_PATTERN.test(id) || out.some((left) => left.id === id)) continue;
    out.push({ id, at: Number.isSafeInteger(at) && (at as number) > 0 ? (at as number) : 0, gone: gone === true });
  }
  return out.length ? { photoLeft: out } : {};
}

const leftOrNone = (left: PhotoLeft[]): PhotoLeft[] | undefined => (left.length ? left : undefined);

/**
 * Under the store's lock: deletes each photo the store names and does not
 * show that may go now (one it stopped showing, or one written more than
 * PHOTO_PENDING_SECONDS ago and never put on), and answers the names that
 * stay. The deletion is confirmed before a name is dropped; when it is not,
 * this throws and every name stays.
 */
async function settleLeft(store: Store, nowSeconds: number): Promise<{ due: boolean; kept: PhotoLeft[] }> {
  const left = store.photoLeft ?? [];
  const shown = (left: PhotoLeft) => left.id === store.photoId;
  const due = left.filter((entry) => !shown(entry) && (entry.gone || entry.at <= nowSeconds - PHOTO_PENDING_SECONDS));
  if (due.length) await deletePhotos(due.map((entry) => entry.id));
  const kept = left.filter((entry) => !shown(entry) && !due.includes(entry));
  return { due: kept.length !== left.length, kept };
}

/**
 * Names a photo about to be written for the page in the store record, before
 * anything is written under its id, so a write or a pointing that fails
 * never leaves it where nothing finds it. Deletes first what may go now.
 * "busy" when PHOTO_LEFT_MAX are still waiting: the creator tries again in a
 * few minutes. Throws when a deletion or the record's write is not confirmed.
 */
export async function notePhotoUpload(
  email: string,
  id: string,
  now = Date.now(),
): Promise<{ ok: true } | { ok: false; reason: "none" | "busy" }> {
  const nowSeconds = Math.floor(now / 1000);
  const result = await withStore(email, async (store, save) => {
    const { due, kept } = await settleLeft(store, nowSeconds);
    if (kept.length >= PHOTO_LEFT_MAX) {
      if (due) await save({ ...store, photoLeft: leftOrNone(kept) });
      return { ok: false as const, reason: "busy" as const };
    }
    await save({ ...store, photoLeft: [...kept, { id, at: nowSeconds, gone: false }] });
    return { ok: true as const };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Deletes, and stops naming, what the store keeps and does not show that may
 * go now. Throws when a deletion is not confirmed: the names stay, for the
 * next try or the closing walk.
 */
export async function settlePhotos(email: string, now = Date.now()): Promise<void> {
  await withStore(email, async (store, save) => {
    const { due, kept } = await settleLeft(store, Math.floor(now / 1000));
    if (due) await save({ ...store, photoLeft: leftOrNone(kept) });
  });
}

/**
 * Deletes a photo named for an upload whose write failed, so the store was
 * never pointed at it, and stops naming it once the deletion is confirmed.
 * Never one the store shows. Throws when not confirmed: the name stays.
 */
export async function dropPhotoUpload(email: string, id: string): Promise<void> {
  await withStore(email, async (store, save) => {
    const left = store.photoLeft ?? [];
    if (id === store.photoId || !left.some((entry) => entry.id === id && !entry.gone)) return;
    await deletePhotos([id]);
    await save({ ...store, photoLeft: leftOrNone(left.filter((entry) => entry.id !== id)) });
  });
}

/**
 * Points the store at a photo, or at none, and says which one it replaced so
 * the caller can delete the old picture once nothing refers to it. In the
 * same write the new photo stops being named as waiting and the old one is
 * named as no longer shown (Store.photoLeft), so its picture is found again
 * when its deletion fails. `deleted` is a photo whose deletion the caller has
 * already confirmed: it is not named again.
 */
export async function setPhotoId(
  email: string,
  photoId: string | null,
  now = Date.now(),
  deleted: string | null = null,
): Promise<{ ok: true; store: Store; was: string | null } | { ok: false; reason: "none" }> {
  const result = await withStore(email, async (store, save) => {
    const was = store.photoId && store.photoId !== photoId ? store.photoId : null;
    const left = (store.photoLeft ?? []).filter((entry) => entry.id !== photoId && entry.id !== was && entry.id !== deleted);
    if (was && was !== deleted) left.push({ id: was, at: Math.floor(now / 1000), gone: true });
    const next = await save({ ...store, photoId, photoLeft: leftOrNone(left) });
    return { ok: true as const, store: next, was };
  });
  return result ?? { ok: false, reason: "none" };
}

export type ProductResult =
  | { ok: true; store: Store; product: Product }
  | {
      ok: false;
      reason: "none" | "title" | "price" | "free" | "too_many" | "unknown" | "call" | "course" | "pwyw" | "bundle" | "shipped";
      limit?: number;
      /** When the choose-your-price setting was refused: why. */
      pwyw?: PwywProblem;
    };

/** An id nothing else in this store is using. */
function freshId(store: Store): string {
  // Products and links are separate lists, but an id is read from a form and
  // an id shared between the two is an accident waiting to be found by
  // somebody else. Products, their options and links are all counted.
  const taken = usedIds(store);
  for (const link of store.links) taken.add(link.id);
  // A held link goes back under its own id (lib/takedown-hold.ts): never given to another one meanwhile.
  for (const held of store.heldLinks ?? []) taken.add(held.link.id);
  for (let attempt = 0; attempt < 50; attempt += 1) {
    const id = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
    if (!taken.has(id)) return id;
  }
  return `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Checks a title and a typed price, and returns the price in the smallest
 * unit of the store's currency.
 */
function readFields(
  rawTitle: string,
  rawPrice: string,
  currency: Currency,
): { title: string; priceCents: number } | "title" | "price" {
  const title = rawTitle.trim().slice(0, MAX_TITLE_LENGTH);
  if (!title) return "title";
  const priceCents = readMoney(rawPrice, currency);
  if (priceCents === null) return "price";
  // Zero is allowed and means free. Anything between zero and the minimum is
  // not: Stripe will not charge it, and a buyer would meet a card form that
  // cannot work.
  if (priceCents === 0) return { title, priceCents };
  if (!priceInRange(priceCents, currency)) return "price";
  return { title, priceCents };
}

/**
 * The suggested price of a product whose buyer chooses what to pay, as
 * typed, read in the store's currency. Null when nothing was sent.
 */
function readSuggested(raw: string | null, currency: Currency): number | null | "bad" {
  if (raw === null) return null;
  const amount = readMoney(raw, currency);
  return amount === null ? "bad" : amount;
}

/** Adds something to the store, at the end of the list. */
export async function addProduct(
  email: string,
  rawTitle: string,
  rawSummary: string,
  rawPrice: string,
  recurring: Recurring | null = null,
  /** The suggested price as typed, when the buyer chooses what to pay. */
  rawSuggested: string | null = null,
  /** AI setup can create a draft atomically, with no briefly public intermediate product. */
  asDraft = false,
): Promise<ProductResult> {
  const result = await withStore<ProductResult>(email, async (store, save) => {
    // Read in the store's own currency, as the store is under the lock:
    // "27.50" is cents for dollars, and not a price at all for yen.
    const fields = readFields(rawTitle, rawPrice, store.currency);
    if (typeof fields === "string") return { ok: false, reason: fields };
    // Something given away is given once. A membership that charges nothing
    // would be a subscription to nothing, so the two cannot be combined.
    if (fields.priceCents === 0 && recurring) return { ok: false, reason: "free" };
    const pwywCents = readSuggested(rawSuggested, store.currency);
    if (pwywCents === "bad") return { ok: false, reason: "pwyw", pwyw: "suggested" };

    if (store.catalog.items.length >= MAX_PRODUCTS) {
      return { ok: false, reason: "too_many", limit: MAX_PRODUCTS };
    }

    const product: Product = {
      id: freshId(store),
      title: fields.title,
      summary: rawSummary.trim().slice(0, MAX_SUMMARY_LENGTH),
      priceCents: fields.priceCents,
      createdAt: new Date().toISOString(),
      file: null,
      link: null,
      recurring,
      options: [],
      call: null,
      stock: null,
      bumps: [],
      funnel: null,
      plan: null,
      course: null,
      image: null,
      display: "button",
      fields: [],
      pwyw: null,
      about: false,
      keys: null,
      stamp: false,
      preview: 0,
      page: false,
      bundle: null,
      hidden: asDraft,
    };
    if (pwywCents !== null) {
      const problem = pwywProblem(product, pwywCents, store.currency);
      if (problem) return { ok: false, reason: "pwyw", pwyw: problem };
      product.pwyw = { suggestedCents: pwywCents };
    }

    const next = await save(
      {
        ...store,
        // Stores opened before free products existed get their list the first
        // time they give something away, in the creator's own write, so no
        // visitor's request ever has to write the store record.
        listId: store.listId ?? (fields.priceCents === 0 ? newListId() : null),
        ...(!asDraft && store.activationTracked && !store.firstOfferPublishedAt && !store.catalog.items.some(item => (item.kind & KIND.hidden) === 0) ? { firstOfferPublishedAt: product.createdAt } : {}),
      },
      { put: [product] },
    );
    return { ok: true, store: next, product };
  });
  return result ?? { ok: false, reason: "none" };
}

/** Changes something already on the store, keeping its place in the list. */
export async function editProduct(
  email: string,
  id: string,
  rawTitle: string,
  rawSummary: string,
  rawPrice: string,
  recurring: Recurring | null = null,
  rawSuggested: string | null = null,
): Promise<ProductResult> {
  let pwywWhy: PwywProblem | undefined;
  let refusal: "title" | "price" | null = null;
  // Written only when the product is changed, so the store's own list id is
  // what a free product gets (below) whatever the price turned out to be.
  let freeNow = false;
  const result = await onProduct<"free" | "call" | "course" | "pwyw" | "title" | "price" | "bundle" | "shipped">(
    email,
    id,
    (product, store) => {
      // Read in the store's own currency, as the store is under the lock.
      const fields = readFields(rawTitle, rawPrice, store.currency);
      if (typeof fields === "string") {
        refusal = fields;
        return { ok: false, reason: fields };
      }
      if (fields.priceCents === 0 && recurring) return { ok: false, reason: "free" };
      const pwywCents = readSuggested(rawSuggested, store.currency);
      if (pwywCents === "bad") {
        pwywWhy = "suggested";
        return { ok: false, reason: "pwyw" };
      }
      freeNow = fields.priceCents === 0;
      // A product with several prices cannot become free: the buyer would be
      // shown prices for a thing the page says costs nothing. Take the options
      // off first, and the choice is the creator's rather than ours.
      if (fields.priceCents === 0 && product.options.length > 0) return { ok: false, reason: "free" };
      // A call is one paid booking. It cannot be given away or charged monthly.
      if (product.call && (fields.priceCents === 0 || recurring)) return { ok: false, reason: "call" };
      // A course is sold. Giving lessons away for an email address is not built.
      if ((product.course || product.podcast) && fields.priceCents === 0) return { ok: false, reason: "course" };
      // A bundle is one sale of several things at one price: never free, never
      // charged again and again, never priced by its buyer (lib/bundle-rules.ts).
      if (isBundle(product) && (fields.priceCents === 0 || recurring || pwywCents !== null)) return { ok: false, reason: "bundle" };
      // A physical product is sold once, for a price (lib/shipping.ts): shipped by the creator. The price may be
      // one the buyer chooses, at or above this one (514 [PF2]), checked by pwywProblem below as on any product.
      if (product.shipping && (fields.priceCents === 0 || recurring)) return { ok: false, reason: "shipped" };
      const next: Product = {
        ...product,
        title: fields.title,
        summary: rawSummary.trim().slice(0, MAX_SUMMARY_LENGTH),
        priceCents: fields.priceCents,
        recurring,
        pwyw: null,
      };
      if (pwywCents !== null) {
        const problem = pwywProblem(next, pwywCents, store.currency);
        if (problem) {
          pwywWhy = problem;
          return { ok: false, reason: "pwyw" };
        }
        next.pwyw = { suggestedCents: pwywCents };
      }
      return next;
    },
    (store) => ({ listId: store.listId ?? (freeNow ? newListId() : null) }),
  );
  if (!result.ok) {
    if (result.reason === "pwyw") return { ok: false, reason: "pwyw", pwyw: pwywWhy };
    if (refusal) return { ok: false, reason: refusal };
    return result;
  }
  return { ok: true, store: result.store, product: result.product };
}

/**
 * A product's title alone, for a change the creator confirmed from the AI
 * agent's proposals (631 [AA1] (c), lib/agent-kinds.ts): its price, terms and
 * everything else stay exactly as they are. Empty is refused, as on the
 * studio's own form. The words checks are the caller's (descriptionRefusal).
 */
export async function setProductTitle(email: string, id: string, rawTitle: string, only?: { expected: string }): Promise<ProductResult | { ok: false; reason: "changed" }> {
  const title = rawTitle.trim().slice(0, MAX_TITLE_LENGTH);
  // `only.expected`: written only while the title is still that, checked under the store's lock (an agent's
  // proposal confirmed or undone, lib/agent-kinds.ts); "changed" when it is not, and nothing is written.
  const result = await onProduct<"title" | "changed">(email, id, (product) =>
    only && product.title !== only.expected ? { ok: false, reason: "changed" } : title ? { ...product, title } : { ok: false, reason: "title" },
  );
  return result.ok ? { ok: true, store: result.store, product: result.product } : result;
}

/** A product's short summary alone, as setProductTitle: everything else stays. Empty is allowed, as on the studio's form. */
export async function setProductSummary(email: string, id: string, rawSummary: string, only?: { expected: string }): Promise<ProductResult | { ok: false; reason: "changed" }> {
  const summary = rawSummary.trim().slice(0, MAX_SUMMARY_LENGTH);
  // `only.expected`, as setProductTitle: written only while the summary is still that.
  const result = await onProduct<"changed">(email, id, (product) => (only && (product.summary ?? "") !== only.expected ? { ok: false, reason: "changed" } : { ...product, summary }));
  return result.ok ? { ok: true, store: result.store, product: result.product } : result;
}

/** How many products the beside pool's sweep moves a lock at the most (C1-20261117-1500-c6c4-1, PR 2). */
export const MOVE_BESIDE_BATCH = 250;
/**
 * The most batches one sweep runs: enough for MAX_PRODUCTS. Each batch, under the store's lock, at the most: the lock
 * taken, counted at every SET NX try of its LOCK_WAIT_MS wait (STORE_LOCK_TRIES_AT_MOST, which tests check equals
 * lib/read-ceilings.ts STORE_LOCK_TRIES, as CLOSE_RECORD_COMMANDS counts it), the store read (withStore, one GET), the
 * pool's fields and the room's slots read (two HMGETs), the lock held on (holdLock: EVAL, GET, EXPIRE), then the pool's
 * TAKE_DATA taking the batch's shares and the room's giving them back, each at its inner commands as Upstash bills them
 * (lib/store-data.ts, poolTakeCommands and takeDataCommands; Claude 4's MEDIUM on #4847), and the lock let go (EVAL,
 * GET, DEL; Claude 3's LOW on #4847). Once a sweep: the store read that opens it (storeForEmail, one GET of up to
 * MAX_STORE_BYTES), the sweep's mark read and the mark written when it ends.
 */
export const MOVE_BESIDE_BATCHES = Math.ceil(MAX_PRODUCTS / MOVE_BESIDE_BATCH);
/** Every SET NX try of the store lock's LOCK_WAIT_MS wait (20, 40, 80 and 160 ms, then every 250 ms), and the last. */
const STORE_LOCK_TRIES_AT_MOST = 4 + Math.ceil((LOCK_WAIT_MS - (20 + 40 + 80 + 160)) / 250) + 1;
export const MOVE_BESIDE_BATCH_COMMANDS = STORE_LOCK_TRIES_AT_MOST + 1 + 2 + 3 + 3 + poolTakeCommands(MOVE_BESIDE_BATCH) + takeDataCommands(MOVE_BESIDE_BATCH);
export const MOVE_BESIDE_SWEEP_COMMANDS = 3;

/**
 * Moves the beside share of a paying store's products that were counted whole in its room (saved before it paid) to
 * its beside pool, MOVE_BESIDE_BATCH products a lock, letting the lock go between batches so no edit waits long.
 * Only a product whose room slot holds the whole share moves, and its slot comes down by exactly that share, so the
 * room never counts less than it holds. The pool is taken first and the room given back after: a give-back that is
 * lost leaves both counting it, fuller, never emptier. Stops at a batch the pool cannot take (full or unknown) or the
 * store cannot be read: what is left stays counted in the room, as before, and moves when it is saved again (lazily,
 * in commit). A store sweeps once: a sweep that started is marked when it ends, however it ended, so a store that
 * starts paying again reads one field and sweeps nothing (MOVE_BESIDE_SWEEP_COMMANDS); a mark that cannot be read is
 * not "not swept". Returns how many products moved.
 */
export async function moveBesideToPool(email: string): Promise<number> {
  const first = await storeForEmail(email);
  if (!first || besidePoolFor(first) <= 0 || (await besideSwept(first)) !== false) return 0;
  let moved = 0;
  for (let batch = 0; batch < MOVE_BESIDE_BATCHES; batch += 1) {
    const step = await withStore<number | "end" | "stop">(email, async (store, _save, held) => {
      if (besidePoolFor(store) <= 0) return "stop";
      const ids = store.catalog.items.slice(batch * MOVE_BESIDE_BATCH, (batch + 1) * MOVE_BESIDE_BATCH).map((item) => item.id);
      if (ids.length === 0) return "end";
      const pooled = await besideHeld(store, ids);
      const slots = pooled ? await roomSlots(store, ids.map((id) => `p:${id}`)) : null;
      if (!pooled || !slots) return "stop";
      const toPool = ids.filter((id, i) => !pooled.has(id) && slots[i] > BESIDE_PRODUCT);
      if (toPool.length === 0) return ids.length < MOVE_BESIDE_BATCH ? "end" : 0;
      if (!(await holdLock(held))) return "stop";
      if (!(await takeBeside(store, toPool, BESIDE_PRODUCT))) return "stop";
      await giveData(store, toPool.map((id) => ({ slot: `p:${id}`, bytes: BESIDE_PRODUCT })));
      moved += toPool.length;
      return ids.length < MOVE_BESIDE_BATCH ? "end" : toPool.length;
    }).catch((error) => {
      console.error("moving a store's products beside its room stopped", error);
      return "stop" as const;
    });
    if (step === null || step === "stop" || step === "end") break;
  }
  await markBesideSwept(first);
  return moved;
}

/** Takes something off the store. Returns the product as it was, for its files. */
export async function removeProduct(
  email: string,
  id: string,
  before?: (product: Product, store: Store) => Promise<boolean>,
): Promise<{ ok: true; store: Store; product: Product } | { ok: false; reason: "none" | "unknown" | "unavailable" }> {
  const result = await withStore(email, async (store, save) => {
    const product = await readProduct(store, id);
    if (!product) return { ok: false as const, reason: "unknown" as const };
    if (before && !(await before(product, store))) {
      return { ok: false as const, reason: "unavailable" as const };
    }
    // A bundle that held it holds it no more, in the same write, so no bundle
    // goes on promising a product the store no longer has. Whoever bought the
    // bundle before kept its list on their order (lib/bundle-rules.ts).
    const holders = (await readProducts(store, idsOfKind(store, "bundle"))).filter((p) => p.bundle?.includes(id));
    const put = holders.map((p) => {
      const left = (p.bundle ?? []).filter((item) => item !== id);
      return { ...p, bundle: left.length ? left : null };
    });
    // A section that started at it starts at the next product now, and a line
    // of news that led to it leads nowhere (lib/store-sections.ts).
    const tidied: Store = {
      ...store,
      sections: sectionsWithout(store.sections, productIds(store), id),
      // Taken out of every collection it was in; one left empty goes (lib/store-collections.ts).
      collections: collectionsWithout(store.collections ?? [], id),
      announcement: store.announcement?.product === id ? { ...store.announcement, product: null } : store.announcement,
      // A page of the store's own whose buttons led to it leads to the store now (lib/site-page-rules.ts).
      sitePages: store.sitePages.map((page) => (page.target === id ? { ...page, target: "" } : page)),
    };
    const next = await save(tidied, { drop: [id], put });
    return { ok: true as const, store: next, product };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Moves something one place up or down, or straight to the top or the end.
 *
 * The order is the creator's, not ours: the first thing on the page is the
 * thing they want read first, so nothing here sorts by price or by date.
 */
export async function moveProduct(
  email: string,
  id: string,
  direction: "up" | "down" | "top" | "bottom",
): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" | "unknown" }> {
  const result = await withStore(email, async (store, save) => {
    const items = store.catalog.items;
    const at = items.findIndex((item) => item.id === id);
    if (at < 0) return { ok: false as const, reason: "unknown" as const };

    // With a long list, one place at a time is a lot of presses to reach the
    // top, so the two ends are one press each.
    const to =
      direction === "top" ? 0 : direction === "bottom" ? items.length - 1 : direction === "up" ? at - 1 : at + 1;
    if (to < 0 || to >= items.length || to === at) return { ok: true as const, store };

    const moved = [...items];
    const [moving] = moved.splice(at, 1);
    moved.splice(to, 0, moving);
    const next = await save({ ...store, catalog: { ...store.catalog, items: moved } });
    return { ok: true as const, store: next };
  });
  return result ?? { ok: false, reason: "none" };
}

export type FileResult =
  | { ok: true; store: Store; removed: ProductFile | null }
  | { ok: false; reason: "none" | "unknown" | "invalid" | "call" | "course" | "bundle" | "shipped" | "changed" };

/** What is handed over when something is paid for. One or the other. */
export type Delivery = { file: ProductFile | null; link: string | null };

/**
 * Whether this store owns that id, asked before any upload is signed.
 *
 * Option ids are unique across the whole store, so one id is enough to find
 * either a product or one of its options, and the store record's index
 * answers without reading either.
 */
export function ownsDeliveryId(store: Store, id: string): boolean {
  return productIdFor(store, id) !== null;
}

/**
 * Rewrites the delivery an id names on its product: the product's own, or
 * one of its options'. Returns the product as changed and what was there
 * before, so the caller can release the storage the old file used once the
 * record that replaced it is safely written.
 */
function rewriteDelivery(
  product: Product,
  id: string,
  change: (current: Delivery) => Delivery,
): { product: Product; previous: Delivery } | null {
  if (product.id === id) {
    const previous: Delivery = { file: product.file, link: product.link };
    return { product: { ...product, ...change(previous) }, previous };
  }
  const at = product.options.findIndex((option) => option.id === id);
  if (at < 0) return null;
  const option = product.options[at];
  const previous: Delivery = { file: option.file, link: option.link };
  const options = [...product.options];
  options[at] = { ...option, ...change(previous) };
  return { product: { ...product, options }, previous };
}

/** Changes the delivery an id names, under the lock, with the rules both setters share. */
async function changeDelivery(
  email: string,
  id: string,
  giving: boolean,
  change: (current: Delivery) => Delivery,
  onlyIf?: (product: Product) => boolean,
): Promise<{ ok: true; store: Store; previous: Delivery } | { ok: false; reason: "none" | "unknown" | "call" | "course" | "bundle" | "shipped" | "changed" }> {
  const result = await withStore(email, async (store, save) => {
    const owner = productIdFor(store, id);
    const product = owner ? await readProduct(store, owner) : null;
    if (!product) return { ok: false as const, reason: "unknown" as const };
    // A caller that checked the product before slow work checks it again here, under the same lock as the write
    // (Codex X3/X6 MEDIUM on #3474): one that no longer passes is left exactly as it is.
    if (onlyIf && !onlyIf(product)) return { ok: false as const, reason: "changed" as const };
    // A call delivers a booking, a course its lessons and a bundle its
    // products, not a file or a link of their own.
    if (giving && product.id === id && product.call) return { ok: false as const, reason: "call" as const };
    if (giving && product.id === id && (product.course || product.podcast)) return { ok: false as const, reason: "course" as const };
    if (giving && product.id === id && isBundle(product)) return { ok: false as const, reason: "bundle" as const };
    // A physical product delivers what the creator ships (lib/shipping.ts).
    // Nor on one of its sizes or versions: each ships the same way.
    if (giving && product.shipping) return { ok: false as const, reason: "shipped" as const };
    const done = rewriteDelivery(product, id, change);
    if (!done) return { ok: false as const, reason: "unknown" as const };
    const next = await save(store, { put: [done.product] });
    return { ok: true as const, store: next, previous: done.previous };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Puts a file on a product or on one of its price options, or takes it off.
 *
 * The blob itself is written and deleted by the route, because that talks to
 * the file store over the network and this does not. What comes back is the
 * file that was displaced, so the caller can delete it once the record that
 * pointed at it is safely written. Deleting it first would risk a product
 * pointing at nothing if the write then failed.
 */
export async function setProductFile(
  email: string,
  id: string,
  file: ProductFile | null,
  onlyIf?: (product: Product) => boolean,
): Promise<FileResult> {
  // A file replaces a link. One thing is delivered, never two.
  const done = await changeDelivery(email, id, file !== null, (current) => ({
    file,
    link: file ? null : current.link,
  }), onlyIf);
  if (!done.ok) return done;
  return { ok: true, store: done.store, removed: done.previous.file };
}

/**
 * Points a product or option at a link instead of a file, or takes it away.
 *
 * Mirrors setProductFile, including the part that matters: setting one clears
 * the other. It returns the file that was displaced so the caller can release
 * the storage it used, once the record that pointed at it is safely written.
 */
export async function setProductLink(
  email: string,
  id: string,
  link: string | null,
): Promise<FileResult> {
  const done = await changeDelivery(email, id, link !== null, (current) => ({
    link,
    file: link ? null : current.file,
  }));
  if (!done.ok) return done;
  // Taking a link off displaces nothing; putting one on displaces the file.
  return { ok: true, store: done.store, removed: link ? done.previous.file : null };
}

/**
 * The file an id names, or null. Used before serving a download.
 *
 * Reaches an option's file as readily as a product's, so a creator can open
 * each price option and check that the right thing is behind it.
 */
export async function productFile(
  email: string,
  id: string,
): Promise<{ product: Listing; file: ProductFile } | null> {
  const store = await storeForEmail(email);
  if (!store) return null;
  const found = await readDelivery(store, id);
  if (!found) return null;
  const file = found.option ? found.option.file : found.product.file;
  return file ? { product: found.product, file } : null;
}

/** Every file a product holds, its options included. Read before removing it. */
export function filesOnProduct(product: Listing): ProductFile[] {
  const files = product.file ? [product.file] : [];
  for (const option of product.options) {
    if (option.file) files.push(option.file);
  }
  return files;
}

export type LinkResult =
  | { ok: true; store: Store; removed?: LinkImage | null }
  | {
      ok: false;
      reason: "none" | "title" | "too_many" | "unknown";
      limit?: number;
    };

/**
 * Adds a link to the page, at the end of the list.
 *
 * The address arrives already checked and normalised by readLink, because the
 * route that took it from the creator is the place that knows how to tell them
 * which way it was wrong. What is left to check here is the title, which is
 * the only thing a visitor reads before deciding to follow it.
 */
export async function addStoreLink(
  email: string,
  rawTitle: string,
  url: string,
  extras: Pick<StoreLink, "spotlight" | "from" | "until" | "play" | "header"> = {},
): Promise<LinkResult> {
  const title = rawTitle.trim().slice(0, MAX_LINK_TITLE_LENGTH);
  if (!title) return { ok: false, reason: "title" };

  const result = await withStore<LinkResult>(email, async (store, save) => {
    // A link held after a copyright notice keeps its place, so it can always go back (lib/takedown-hold.ts).
    if (store.links.length + heldPlaces(store) >= MAX_STORE_LINKS) {
      return { ok: false, reason: "too_many", limit: MAX_STORE_LINKS };
    }
    const link: StoreLink = {
      id: freshId(store),
      title,
      url,
      addedAt: new Date().toISOString(),
      ...extras,
    };
    return { ok: true, store: await save({ ...store, links: [...store.links, link] }) };
  });
  return result ?? { ok: false, reason: "none" };
}

/** Changes a link already on the page, keeping its place in the list. */
export async function editStoreLink(
  email: string,
  id: string,
  rawTitle: string,
  url: string,
  extras: Pick<StoreLink, "spotlight" | "from" | "until" | "play" | "header"> = {},
): Promise<LinkResult> {
  const title = rawTitle.trim().slice(0, MAX_LINK_TITLE_LENGTH);
  if (!title) return { ok: false, reason: "title" };

  const result = await withStore<LinkResult>(email, async (store, save) => {
    const at = store.links.findIndex((link) => link.id === id);
    if (at < 0) return { ok: false, reason: "unknown" };
    const links = [...store.links];
    // Its picture stays through an edit; a link turned into a heading gives it up. An archived one stays archived (423 [LT1]).
    const image = extras.header ? undefined : links[at].image;
    links[at] = { id: links[at].id, addedAt: links[at].addedAt, title, url, ...extras, ...(image ? { image } : {}), ...(links[at].archived ? { archived: true as const } : {}) };
    return { ok: true, store: await save({ ...store, links }), removed: extras.header ? (store.links[at].image ?? null) : null };
  });
  return result ?? { ok: false, reason: "none" };
}

/** Takes a link off the page. Nothing else changes. */
export async function removeStoreLink(
  email: string,
  id: string,
): Promise<LinkResult> {
  const result = await withStore<LinkResult>(email, async (store, save) => {
    const going = store.links.find((link) => link.id === id);
    if (!going) return { ok: false, reason: "unknown" };
    // Its picture is returned for the caller to delete once this is written.
    return { ok: true, store: await save({ ...store, links: store.links.filter((link) => link.id !== id) }), removed: going.image ?? null };
  });
  return result ?? { ok: false, reason: "none" };
}

export type HoldResult = { ok: true } | { ok: false; reason: "none" | "unknown" | "changed" };

/**
 * Takes a link off the page and keeps it, held after a copyright notice (lib/takedown-hold.ts): at the end of the
 * list of held links, with its place, its notice and where its picture is kept. "unknown" when the link is not on
 * the page; "changed" when its picture is no longer `picture`, the one copied before this (lib/takedown.ts).
 */
export async function holdStoreLink(email: string, id: string, picture: string | null, entry: Omit<HeldLink, "link" | "place">): Promise<HoldResult> {
  const result = await withStore<HoldResult>(email, async (store, save) => {
    const place = store.links.findIndex((link) => link.id === id && !link.header);
    if (place < 0) return { ok: false, reason: "unknown" };
    const link = store.links[place];
    if ((link.image?.path ?? null) !== picture) return { ok: false, reason: "changed" };
    await save({ ...store, links: store.links.filter((l) => l.id !== id), heldLinks: [...(store.heldLinks ?? []), { link, place, ...entry }] });
    return { ok: true };
  });
  return result ?? { ok: false, reason: "none" };
}

const sameHold = (held: HeldLink, report: string, id: string, heldAt: string) => held.report === report && held.link.id === id && held.heldAt === heldAt;

/**
 * Puts a held link back at its place, under its own id, with its picture at its old address (copied back first,
 * lib/takedown.ts). "none" when it is not held any more.
 */
export async function restoreHeldLink(email: string, report: string, id: string, heldAt: string): Promise<{ ok: true } | { ok: false; reason: "none" | "full" }> {
  const result = await withStore<{ ok: true } | { ok: false; reason: "none" | "full" }>(email, async (store, save) => {
    const held = (store.heldLinks ?? []).find((h) => sameHold(h, report, id, heldAt));
    if (!held) return { ok: false, reason: "none" };
    // Its place was kept (addStoreLink counts it), so this is never past the list's limit; a record that somehow is
    // keeps it held rather than lose a link when the list is read (parseStoreLinks stops at MAX_STORE_LINKS).
    if (store.links.length >= MAX_STORE_LINKS) return { ok: false, reason: "full" };
    const taken = store.links.some((l) => l.id === held.link.id);
    const link = taken ? { ...held.link, id: freshId(store) } : held.link;
    const links = [...store.links];
    links.splice(Math.min(held.place, links.length), 0, link);
    const rest = (store.heldLinks ?? []).filter((h) => h !== held);
    const { heldLinks: _was, ...without } = store;
    void _was;
    await save({ ...without, links, ...(rest.length ? { heldLinks: rest } : {}) });
    return { ok: true };
  });
  return result ?? { ok: false, reason: "none" };
}

/** Forgets a held link, once its picture is deleted (lib/takedown.ts). False when it is not held any more. */
export async function dropHeldLink(email: string, report: string, id: string, heldAt: string): Promise<boolean> {
  const result = await withStore<boolean>(email, async (store, save) => {
    const rest = (store.heldLinks ?? []).filter((h) => !sameHold(h, report, id, heldAt));
    if (rest.length === (store.heldLinks ?? []).length) return false;
    const { heldLinks: _was, ...without } = store;
    void _was;
    await save({ ...without, ...(rest.length ? { heldLinks: rest } : {}) });
    return true;
  });
  return result ?? false;
}

/** Writes on a held link that its counter-notice came in, or that the sender went to court; the entry as it is now. */
export async function markHeldLink(email: string, report: string, id: string, heldAt: string, mark: { counter: string } | { court: true }): Promise<HeldLink | null> {
  const result = await withStore<HeldLink | null>(email, async (store, save) => {
    const all = store.heldLinks ?? [];
    const at = all.findIndex((h) => sameHold(h, report, id, heldAt));
    if (at < 0) return null;
    const next = { ...all[at], ...mark };
    await save({ ...store, heldLinks: all.map((h, i) => (i === at ? next : h)) });
    return next;
  });
  return result ?? null;
}

/**
 * Puts a picture on a link, or takes it off (null). What comes back is the
 * picture it displaced, for the caller to delete once this is written —
 * deleting it first would leave the page pointing at nothing if the write
 * then failed. A heading takes no picture.
 */
export async function setLinkImage(email: string, id: string, image: LinkImage | null): Promise<LinkResult> {
  const result = await withStore<LinkResult>(email, async (store, save) => {
    const at = store.links.findIndex((link) => link.id === id);
    if (at < 0 || store.links[at].header) return { ok: false, reason: "unknown" };
    const links = [...store.links];
    const { image: was, ...rest } = links[at];
    links[at] = image ? { ...rest, image } : rest;
    return { ok: true, store: await save({ ...store, links }), removed: was ?? null };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Keeps a link (or a heading) back from the page, or shows it again (423
 * [LT1]): nothing else about it changes, its times included, so showing it
 * again never shows it outside them.
 */
export async function setLinkArchived(email: string, id: string, archived: boolean): Promise<LinkResult> {
  const result = await withStore<LinkResult>(email, async (store, save) => {
    const at = store.links.findIndex((link) => link.id === id);
    if (at < 0) return { ok: false, reason: "unknown" };
    if (Boolean(store.links[at].archived) === archived) return { ok: true, store };
    const links = [...store.links];
    const next: StoreLink = { ...links[at] };
    if (archived) next.archived = true;
    else delete next.archived;
    links[at] = next;
    return { ok: true, store: await save({ ...store, links }) };
  });
  return result ?? { ok: false, reason: "none" };
}

/** Moves a link one place up or down, the way a product moves. */
export async function moveStoreLink(
  email: string,
  id: string,
  direction: "up" | "down",
): Promise<LinkResult> {
  const result = await withStore<LinkResult>(email, async (store, save) => {
    const at = store.links.findIndex((link) => link.id === id);
    if (at < 0) return { ok: false, reason: "unknown" };
    const to = direction === "up" ? at - 1 : at + 1;
    if (to < 0 || to >= store.links.length) return { ok: true, store };
    const links = [...store.links];
    [links[at], links[to]] = [links[to], links[at]];
    return { ok: true, store: await save({ ...store, links }) };
  });
  return result ?? { ok: false, reason: "none" };
}

export type OptionResult =
  | { ok: true; store: Store; removed: ProductFile[] }
  | {
      ok: false;
      reason: "none" | "label" | "price" | "free" | "too_many" | "store_too_many" | "unknown" | "call" | "course" | "pwyw" | "bundle" | "sku" | "sku_kind";
      limit?: number;
    };

/** Checks a label and a typed price for one option, in the store's currency. */
function readOption(
  rawLabel: string,
  rawPrice: string,
  currency: Currency,
): { label: string; priceCents: number } | "label" | "price" {
  const label = rawLabel.trim().slice(0, MAX_OPTION_LABEL_LENGTH);
  if (!label) return "label";
  const priceCents = readMoney(rawPrice, currency);
  if (priceCents === null) return "price";
  if (!priceInRange(priceCents, currency)) return "price";
  return { label, priceCents };
}

/** Adds a price option to a product, at the end of its list. */
export async function addOption(
  email: string,
  productId: string,
  rawLabel: string,
  rawPrice: string,
  more: { details?: unknown; best?: boolean; sku?: unknown } = {},
): Promise<OptionResult> {
  const result = await withStore<OptionResult>(email, async (store, save) => {
    const fields = readOption(rawLabel, rawPrice, store.currency);
    if (typeof fields === "string") return { ok: false, reason: fields };
    const product = await readProduct(store, productId);
    if (!product) return { ok: false, reason: "unknown" };
    // Several prices on something given away would put a price on it.
    if (isFree(product)) return { ok: false, reason: "free" };
    if (product.call) return { ok: false, reason: "call" };
    // A course or a private podcast may be sold at several prices (7 October
    // 2026): each option opens the same lessons or feed, and a file or link
    // on one is what that one adds. A membership course stays at one price,
    // because what a member pays each month is what the course is.
    if ((product.course || product.podcast) && product.recurring) return { ok: false, reason: "course" };
    // A bundle has one price for everything in it.
    if (isBundle(product)) return { ok: false, reason: "bundle" };
    // The buyer would be choosing a price twice.
    if (product.pwyw) return { ok: false, reason: "pwyw" };
    if (product.options.length >= MAX_OPTIONS) {
      return { ok: false, reason: "too_many", limit: MAX_OPTIONS };
    }
    // Counted across the store, because that is what the index weighs
    // (lib/product-option.ts, MAX_STORE_OPTIONS).
    const held = store.catalog.items.reduce((sum, item) => sum + item.options.length, 0);
    if (held >= MAX_STORE_OPTIONS) {
      return { ok: false, reason: "store_too_many", limit: MAX_STORE_OPTIONS };
    }
    const sku = readShippingSku(more.sku);
    if (sku === null) return { ok: false, reason: "sku" };
    if (sku && !product.shipping) return { ok: false, reason: "sku_kind" };
    const option: ProductOption = {
      id: freshId(store),
      label: fields.label,
      priceCents: fields.priceCents,
      ...(sku ? { sku } : {}),
      file: null,
      link: null,
      details: parseDetails(more.details),
      best: more.best === true,
    };
    // One pick per product: a new pick un-picks the one before it.
    const kept = option.best ? product.options.map((entry) => (entry.best ? { ...entry, best: false } : entry)) : product.options;
    const next = await save(store, { put: [{ ...product, options: [...kept, option] }] });
    return { ok: true, store: next, removed: [] };
  });
  return result ?? { ok: false, reason: "none" };
}

/** Reads the product an option id belongs to, under the lock, with the option. */
async function onOption(
  email: string,
  id: string,
  change: (product: Product, at: number, store: Store) => { product: Product; removed: ProductFile[] } | OptionResult | null,
): Promise<OptionResult> {
  const result = await withStore<OptionResult>(email, async (store, save) => {
    const owner = productIdFor(store, id);
    const product = owner && owner !== id ? await readProduct(store, owner) : null;
    const at = product ? product.options.findIndex((option) => option.id === id) : -1;
    if (!product || at < 0) return { ok: false, reason: "unknown" };
    const done = change(product, at, store);
    if (!done) return { ok: true, store, removed: [] };
    if ("ok" in done) return done;
    const next = await save(store, { put: [done.product] });
    return { ok: true, store: next, removed: done.removed };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Changes an option's label, price, what it includes and whether it is the
 * creator's pick, keeping its place and its delivery.
 *
 * `details` and `best` are left as they are when not sent, so an older
 * screen that only knows label and price cannot wipe them by saving.
 */
export async function editOption(
  email: string,
  id: string,
  rawLabel: string,
  rawPrice: string,
  more: { details?: unknown; best?: boolean; sku?: unknown } = {},
): Promise<OptionResult> {
  return onOption(email, id, (product, at, store) => {
    // Read in the store's own currency, as the store is under the lock.
    const fields = readOption(rawLabel, rawPrice, store.currency);
    if (typeof fields === "string") return { ok: false, reason: fields };
    const sku = more.sku === undefined ? product.options[at].sku : readShippingSku(more.sku);
    if (sku === null) return { ok: false, reason: "sku" };
    if (more.sku !== undefined && sku && !product.shipping) return { ok: false, reason: "sku_kind" };
    const best = more.best ?? product.options[at].best;
    const options = product.options.map((option, index) =>
      index === at
        ? {
            ...option,
            label: fields.label,
            sku: sku || undefined,
            priceCents: fields.priceCents,
            details: more.details === undefined ? option.details : parseDetails(more.details),
            best,
          }
        : // One pick per product: choosing this one un-picks the other.
          best && option.best
          ? { ...option, best: false }
          : option,
    );
    return { product: { ...product, options }, removed: [] };
  });
}

/**
 * Takes an option off a product.
 *
 * The file it held is handed back rather than deleted here, for the same
 * reason every other delivery change works that way: the record stops
 * pointing at it first, and only then is the storage released.
 */
export async function removeOption(
  email: string,
  id: string,
): Promise<OptionResult> {
  return onOption(email, id, (product, at) => {
    const option = product.options[at];
    return {
      product: { ...product, options: product.options.filter((entry) => entry.id !== id) },
      removed: option.file ? [option.file] : [],
    };
  });
}

/** Moves an option one place up or down within its own product. */
export async function moveOption(
  email: string,
  id: string,
  direction: "up" | "down",
): Promise<OptionResult> {
  return onOption(email, id, (product, at) => {
    const to = direction === "up" ? at - 1 : at + 1;
    if (to < 0 || to >= product.options.length) return null;
    const options = [...product.options];
    [options[at], options[to]] = [options[to], options[at]];
    return { product: { ...product, options }, removed: [] };
  });
}

/**
 * Records whether this store has a live discount code.
 *
 * Only a snapshot of an answer that lives on the creator's Stripe account, so
 * the buyer's checkout does not have to ask Stripe on every click. It is
 * written whenever the creator's own screen has just read the real list.
 */
export async function setHasDiscounts(
  email: string,
  hasDiscounts: boolean,
): Promise<Store | null> {
  const store = await storeForEmail(email);
  if (!store) return null;
  if (store.hasDiscounts === hasDiscounts) return store;
  return patchStore(email, (current) => (current.hasDiscounts === hasDiscounts ? null : { hasDiscounts }));
}

/**
 * Writes the store's codes for people who already bought here (554 [DS1],
 * unit 2), read through the same strict reader as every load, so nothing in
 * another shape is ever kept. At most MAX_RETURNING_CODES.
 */
export async function setReturningCodes(email: string, codes: ReturningCode[]): Promise<Store | null> {
  const kept = parseReturningCodes(codes.slice(0, MAX_RETURNING_CODES));
  return patchStore(email, () => ({ returningCodes: kept }));
}

export type ProductPartResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" };

/** Changes one product in place with `change`, and saves the store. */
async function changeProduct(
  email: string,
  id: string,
  change: (product: Product) => Product,
  extra: (store: Store) => Partial<Store> = () => ({}),
): Promise<ProductPartResult> {
  const done = await onProduct<never>(email, id, (product) => change(product), (store) => extra(store));
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

/**
 * Puts a picture on a product, or takes it off. Returns the picture it
 * replaced, so the caller can delete it from the file store once the record
 * that pointed at it is safely written.
 */
export async function setProductImage(
  email: string,
  id: string,
  image: ProductImage | null,
): Promise<{ ok: true; store: Store; removed: ProductImage | null } | { ok: false; reason: "none" | "unknown" }> {
  const done = await onProduct<never>(email, id, (product) => ({
    ...product,
    image,
    // A picture added to a product still drawn as a plain card shows as a
    // callout, which is where a picture earns its place. Taking the picture
    // off puts the plain card back.
    display: image && !product.image && product.display === "button" ? "callout" : image ? product.display : "button",
  }));
  if (!done.ok) return done;
  return { ok: true, store: done.store, removed: done.before.image };
}

/**
 * Points a product's picture at the copies of its files under new names (lib/picture-withdraw.ts), only while the
 * product still shows exactly the files the copies were made from: "changed" when the creator replaced or removed
 * the picture since, and nothing is written. A smaller copy with no new name (`to.small` null) is dropped. Everything
 * else about the picture is kept as it is now; it is no longer marked as copied to the pictures' own bucket, which
 * holds the old names only, and it is marked `withdrawn`. A "changed" answer names the files the product shows now,
 * which are never deleted.
 */
export async function moveProductImage(
  email: string,
  id: string,
  from: { path: string; small: string | null; thumb?: string | null },
  to: { path: string; small: string | null; thumb?: string | null },
): Promise<{ ok: true } | { ok: false; reason: "none" | "unknown" } | { ok: false; reason: "changed"; shown: string[] }> {
  let shown: string[] = [];
  const done = await onProduct<"changed">(email, id, (product) => {
    const image = product.image;
    shown = image ? [image.path, ...(image.small ? [image.small.path] : []), ...(image.thumb ? [image.thumb.path] : [])] : [];
    if (!image || image.path !== from.path || (image.small?.path ?? null) !== from.small || (image.thumb?.path ?? null) !== (from.thumb ?? null)) {
      return { ok: false, reason: "changed" } as const;
    }
    const { r2: _r2, thumb: _thumb, ...rest } = image;
    void _r2;
    void _thumb;
    // The thumbnail copy moves with the picture (#2801); one with no new name is dropped, never left at its old name.
    const thumb = image.thumb && to.thumb ? { thumb: { ...image.thumb, path: to.thumb } } : {};
    return { ...product, image: { ...rest, path: to.path, small: image.small && to.small ? { ...image.small, path: to.small } : null, ...thumb, withdrawn: true as const } };
  });
  if (done.ok) return { ok: true };
  return done.reason === "changed" ? { ok: false, reason: "changed", shown } : { ok: false, reason: done.reason };
}

/** Changes the words a screen reader says instead of the picture. */
export async function setImageAlt(email: string, id: string, alt: string): Promise<ProductPartResult> {
  return changeProduct(email, id, (product) =>
    product.image ? { ...product, image: { ...product.image, alt } } : product,
  );
}

/** Changes how the product's card is drawn on the store page. */
export async function setProductDisplay(email: string, id: string, display: DisplayStyle): Promise<ProductPartResult> {
  return changeProduct(email, id, (product) => ({ ...product, display }));
}

/** Replaces the questions asked at checkout. An empty list asks none. */
export async function setProductFields(email: string, id: string, fields: CheckoutField[]): Promise<ProductPartResult> {
  return changeProduct(email, id, (product) => ({ ...product, fields }));
}

/**
 * Marks whether a product has a long description. The text itself is written
 * by lib/product-about.ts under the store's statsId, which is made here for a
 * store written before it had one.
 */
export async function setProductAbout(email: string, id: string, has: boolean): Promise<ProductPartResult> {
  return changeProduct(
    email,
    id,
    (product) => ({ ...product, about: has }),
    (store) => ({ statsId: store.statsId ?? newListId() }),
  );
}

export type KeysResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | "kind" };

/**
 * Switches license keys on for a product, changes how they are made, or
 * switches them off (null). Only a paid product sold once can have them. The
 * store is given the id its keys are kept under, if it has none yet.
 */
export async function setProductKeys(email: string, id: string, keys: KeySetup | null): Promise<KeysResult> {
  const done = await onProduct<"kind">(
    email,
    id,
    (product) => (keys && !canHaveKeys(product) ? { ok: false, reason: "kind" } : { ...product, keys }),
    (store) => ({ statsId: store.statsId ?? newListId() }),
  );
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

/**
 * Marks whether a product's page is built from blocks. The blocks themselves
 * are written by lib/sales-page-store.ts under the store's statsId, which is
 * made here for a store written before it had one.
 */
export async function setProductPage(email: string, id: string, has: boolean): Promise<ProductPartResult>;
export async function setProductPage<R extends string>(
  email: string,
  id: string,
  has: boolean,
  held: { refuse: (product: Product) => R | null; write: (store: Store) => Promise<void> },
): Promise<{ ok: true; store: Store; product: Product } | { ok: false; reason: "none" | "unknown" | R }>;
/**
 * With `held`, the page is checked against the product as it is now and written under the same lock that
 * publishes it (setProductHidden), so a draft published meanwhile never takes a page its check refused
 * (754 [STN1], Codex P on #3693): `refuse` names why it is not saved, and nothing is written then.
 */
export async function setProductPage<R extends string>(
  email: string,
  id: string,
  has: boolean,
  held?: { refuse: (product: Product) => R | null; write: (store: Store) => Promise<void> },
): Promise<{ ok: true; store: Store; product: Product } | { ok: false; reason: "none" | "unknown" | R }> {
  const done = await onProduct<R>(
    email,
    id,
    (product) => {
      const why = held?.refuse(product) ?? null;
      return why === null ? { ...product, page: has } : { ok: false, reason: why };
    },
    (store) => ({ statsId: store.statsId ?? newListId() }),
    held ? (store) => held.write(store) : undefined,
  );
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

/**
 * Switches the review-request email on (3 to 30 days after buying) or off
 * (0). The store is given the id its reviews are kept under, if it has none.
 */
export async function setReviewAsk(email: string, ask: ReviewAsk): Promise<Store | null> {
  return patchStore(email, (store) => ({ reviewAsk: parseReviewAsk(ask), statsId: store.statsId ?? newListId() }));
}

/**
 * Notes that the store has a review, the first time one is written. A buyer's
 * request writes the store record here, once in the store's life, under its
 * lock; every later review finds it set and writes nothing.
 */
export async function setReviewed(email: string): Promise<Store | null> {
  return patchStore(email, (store) => (store.reviewed ? null : { reviewed: true }));
}

/** Saves the welcome video under the store's name, or takes it away (null). */
export async function setIntro(email: string, video: Video | null): Promise<Store | null> {
  return patchStore(email, () => ({ intro: video }));
}

/** Saves the order of the parts of the store page (lib/store-order.ts), made whole first. */
export async function setOrder(email: string, order: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ order: parseOrder(order) }));
}

/** Saves the store's own questions and answers (lib/store-faq.ts). */
export async function setFaq(email: string, raw: unknown): Promise<Store | null> {
  const faq = parseFaq(raw);
  return patchStore(email, () => ({ faq }));
}

/** Adds one question and its answer at the end of the store's own (lib/faq-from-inbox.ts), read and written as one change. */
export async function addFaq(email: string, raw: unknown): Promise<{ ok: true; faq: FaqItem[] } | { ok: false; reason: FaqAddRefusal | "none" }> {
  let refused: FaqAddRefusal | null = null;
  const store = await patchStore(email, (current) => {
    const added = faqAddition(current.faq, raw);
    refused = added.ok ? null : added.reason;
    return added.ok ? { faq: added.faq } : null;
  });
  if (!store) return { ok: false, reason: "none" };
  return refused ? { ok: false, reason: refused } : { ok: true, faq: store.faq };
}

/** Switches the store page's contact form and saves its words (lib/store-contact.ts). */
export async function setContact(email: string, raw: unknown): Promise<Store | null> {
  const contact = parseJoin(raw);
  return patchStore(email, () => ({ contact }));
}

/** Switches "Support my work" on the store page and saves its words and amounts (lib/store-tips.ts). */
export async function setTips(email: string, tips: StoreTips): Promise<Store | null> {
  return patchStore(email, () => ({ tips: parseTips(tips) }));
}

/** Saves the media kit (lib/store-kit.ts), dated today when any of its numbers changed. */
/**
 * Adds a read-only link to the store's numbers (lib/numbers-links.ts): links
 * that have ended are let go first; no more than MAX_LINKS at once.
 */
export async function addNumbersLink(email: string, link: NumbersLink, now = Date.now()): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" | "full" }> {
  let full = false;
  const next = await patchStore(email, (store) => {
    const live = (store.numbersLinks ?? []).filter((l) => l.expires > Math.floor(now / 1000));
    if (live.length >= MAX_LINKS) {
      full = true;
      return null;
    }
    return { numbersLinks: [...live, link] };
  });
  if (full) return { ok: false, reason: "full" };
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

/** Takes a link back: it stops opening at once. */
export async function removeNumbersLink(email: string, id: string): Promise<{ ok: true; store: Store } | { ok: false; reason: "none" }> {
  const next = await patchStore(email, (store) => ({ numbersLinks: (store.numbersLinks ?? []).filter((l) => l.id !== id) }));
  return next ? { ok: true, store: next } : { ok: false, reason: "none" };
}

export async function setKit(email: string, sent: unknown, today = new Date().toISOString().slice(0, 10)): Promise<Store | null> {
  return patchStore(email, (store) => ({ kit: nextKit(sent, store.kit, today) }));
}

/** Writes down a piece of content taken down after a notice, and switches the store off or on when asked (lib/takedown.ts). */
export async function noteTakedown(email: string, strike: Strike | null, suspended?: boolean): Promise<Store | null> {
  return patchStore(email, (store) => ({
    ...(strike ? { strikes: [strike, ...store.strikes].slice(0, 50) } : {}),
    ...(suspended === undefined ? {} : { suspended: suspended ? new Date().toISOString() : "" }),
  }));
}

/** Keeps the newest reviews to quote on the store page (lib/store-quotes.ts). */
export async function setQuotes(email: string, raw: unknown): Promise<Store | null> {
  const quotes = parseQuotes(raw);
  return patchStore(email, (store) => (JSON.stringify(store.quotes) === JSON.stringify(quotes) ? null : { quotes }));
}

/**
 * Keeps the store page's quotes as `read` works them out with the store's lock held (lib/store-quotes.ts,
 * refreshStoreQuotes). A change that takes a review's words off takes this lock after its own change (dropQuotes),
 * so a list read before that change is written before it, never after. Writes nothing when the list is the same.
 * Null when no store is read.
 */
export async function keepQuotes(email: string, read: (store: Store) => Promise<unknown>): Promise<Store | null> {
  return withStore(email, async (store, save) => {
    const quotes = parseQuotes(await read(store));
    return JSON.stringify(store.quotes) === JSON.stringify(quotes) ? store : save({ ...store, quotes });
  });
}

/**
 * Takes the quotes `gone` picks off the store page's "What buyers say", from the list as it is under the store's
 * lock (lib/store-quotes.ts, dropReviewQuote); writes nothing when it picks none. Null when no store is read.
 */
export async function dropQuotes(email: string, gone: (quote: StoreQuote) => boolean): Promise<Store | null> {
  return patchStore(email, (store) => (store.quotes.some(gone) ? { quotes: store.quotes.filter((quote) => !gone(quote)) } : null));
}

/** Switches the store page's sign-up box and saves its words. */
export async function setJoin(email: string, raw: unknown): Promise<Store | null> {
  const join = parseJoin(raw);
  return patchStore(email, () => ({ join }));
}

/** Saves the creator's profiles elsewhere (lib/store-socials.ts), made safe; says how many were kept. */




/** The sign-up box's settings, as kept or as sent, made safe. */


export async function setSocials(email: string, raw: unknown): Promise<Store | null> {
  const socials = parseSocials(raw);
  return patchStore(email, () => ({ socials }));
}

/** Keeps how many blog posts are published (lib/store-blog.ts) on the store's record; writes nothing when it is already so. */
export async function setPostCount(email: string, count: number): Promise<Store | null> {
  const posts = Math.max(0, Math.min(Math.floor(count), 10_000));
  return patchStore(email, (store) => (store.posts === posts ? null : { posts }));
}

/** Switches stamping the buyer's email into a product's PDFs on or off. */
export async function setProductStamp(email: string, id: string, on: boolean): Promise<ProductPartResult> {
  return changeProduct(email, id, (product) => ({ ...product, stamp: on }));
}

/**
 * The creator's answer to whether a product is an electronically supplied publication, for VAT (lib/catalog.ts,
 * Product.publication; 789 [IV1] step 3, unit 5a): `true` or `false` is kept as answered, `null` clears it back to not
 * answered. The route (app/api/store/publication/route.ts) refuses anything else, so a bad value never reads as "not a
 * publication".
 */
export async function setProductPublication(email: string, id: string, value: boolean | null): Promise<ProductPartResult> {
  return changeProduct(email, id, (product) => {
    const rest: Product = { ...product };
    delete rest.publication;
    return value === null ? rest : { ...rest, publication: value };
  });
}

/** How many first pages of a product's PDF anyone may read before buying (lib/pdf-preview.ts); 0 switches it off. */
export async function setProductPreview(email: string, id: string, pages: number): Promise<ProductPartResult> {
  const kept = Number.isInteger(pages) && pages > 0 ? Math.min(pages, 10) : 0;
  return changeProduct(email, id, (product) => ({ ...product, preview: kept }));
}


// ---- Bundles and drafts -------------------------------------------------------

export type BundleResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | BundleProblem };

/**
 * Makes a product a bundle of other products of this store, changes what is
 * in it, or turns it back into an ordinary product (null). Checked under the
 * store's lock against the products as they are (lib/bundle-rules.ts), so a
 * bundle can never be saved holding something that cannot be handed over.
 * Buyers who already paid keep the list that was on their order.
 */
export async function setProductBundle(email: string, id: string, items: string[] | null, pick: number | null = null): Promise<BundleResult> {
  return onProduct<BundleProblem>(email, id, async (product, store) => {
    if (items === null) return { ...product, bundle: null, pick: null };
    const listed = await readListings(store, items);
    const problem = bundleProblem(items, listed, product);
    if (problem) return { ok: false, reason: problem };
    // Buyers choose from the list: fewer than it holds (lib/bundle-rules.ts).
    if (pickProblem(pick, items.length)) return { ok: false, reason: "pick" };
    return { ...product, bundle: [...items], pick };
  });
}

export type IntroResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | `intro_${IntroProblem}` };

/**
 * Gives a membership an introductory price (lib/intro-price.ts), changes it,
 * or takes it off (null). Checked under the store's lock against the product
 * as it is, in the store's own currency.
 */
export async function setProductIntro(email: string, id: string, intro: Intro | null): Promise<IntroResult> {
  const done = await onProduct<`intro_${IntroProblem}`>(email, id, (product, store) => {
    if (intro === null) return { ...product, intro: null };
    const problem = introProblem(product, intro, priceBounds(store.currency).min, store.tiers);
    if (problem) return { ok: false, reason: `intro_${problem}` };
    return { ...product, intro: { cents: intro.cents, count: intro.count } };
  });
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

export type YearlyResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | `yearly_${YearlyProblem}` };

/** Gives a monthly membership a yearly price beside it (lib/yearly-price.ts), changes it, or takes it off (null). */
export async function setProductYearly(email: string, id: string, yearly: Yearly | null): Promise<YearlyResult> {
  const done = await onProduct<`yearly_${YearlyProblem}`>(email, id, (product, store) => {
    if (yearly === null) return { ...product, yearly: null };
    const problem = yearlyProblem(product, yearly, priceBounds(store.currency).min, store.tiers);
    if (problem) return { ok: false, reason: `yearly_${problem}` };
    return { ...product, yearly: { cents: yearly.cents } };
  });
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

export type ShippingResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | `ship_${ShipProblem}` | "ship_price" | "ship_sku" };

/**
 * Makes a product a physical one the creator ships (lib/shipping.ts), changes
 * where to and what shipping costs, or makes it an ordinary product again
 * (null). Checked under the store's lock against the product as it is.
 */
export async function setProductShipping(email: string, id: string, shipping: Shipping | null): Promise<ShippingResult> {
  const done = await onProduct<`ship_${ShipProblem}` | "ship_price" | "ship_sku">(email, id, (product, store) => {
    if (shipping === null) return { ...product, shipping: null };
    const problem = shipProblem(product);
    if (problem) return { ok: false, reason: `ship_${problem}` };
    // Free, or at least what Stripe charges in the store's currency.
    if (shipping.cents > 0 && shipping.cents < currencyRule(store.currency).minCharge) return { ok: false, reason: "ship_price" };
    const sku = readShippingSku(shipping.sku);
    if (sku === null) return { ok: false, reason: "ship_sku" };
    // Older clients changing shipping omit this field; preserve their existing reference.
    const keptSku = shipping.sku === undefined ? product.shipping?.sku : sku;
    return { ...product, shipping: { cents: shipping.cents, region: shipping.region, countries: [...shipping.countries], note: shipping.note, ...(keptSku ? { sku: keptSku } : {}) } };
  });
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

/** Marks whether a product has a note for after paying (lib/thanks-note.ts); the note itself is kept apart. */
export async function setProductNote(email: string, id: string, note: boolean): Promise<{ ok: true; store: Store; product: Product } | { ok: false; reason: "none" | "unknown" }> {
  const done = await onProduct<never>(email, id, (product) => ({ ...product, note }));
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

export type HiddenResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | "held" };

/**
 * Publishes a draft, or takes a product off the store without removing it.
 * A hidden product keeps everything it has, its buyers keep what they bought,
 * and a bundle that holds it still hands it over.
 */
export async function setProductHidden(
  email: string,
  id: string,
  hidden: boolean,
  mayPublish?: (store: Store, product: Product) => Promise<boolean>,
): Promise<HiddenResult> {
  // `mayPublish` looks again, under the lock a product's page is saved under, at what a draft would publish:
  // false answers "held", and the product stays as it was (754 [STN1], Codex P on #3693).
  const done = await onProduct<"held">(email, id, async (product, store) => (!hidden && mayPublish && !(await mayPublish(store, product)) ? { ok: false, reason: "held" } : { ...product, hidden }), (store) => {
    // Same existing bounded store write: no event table, extra command or provider call.
    // Older stores with a visible offer have unknown historical timing, never backfilled as now.
    if (!store.activationTracked || hidden || store.firstOfferPublishedAt || store.catalog.items.some(item => (item.kind & KIND.hidden) === 0)) return {};
    return { firstOfferPublishedAt: new Date().toISOString() };
  });
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

/** One product an import makes, already checked (lib/imports.ts). */
export type DraftProduct = {
  title: string;
  summary: string;
  /** In the store currency's smallest unit; 0 for free. */
  priceCents: number;
  /** Where the buyer is sent, already read by lib/product-link.ts; null for none yet. */
  link: string | null;
  /** Whether a long description is written for it, in its own record, by the caller. */
  about?: boolean;
};

export type DraftsResult =
  | { ok: true; store: Store; ids: string[] }
  | { ok: false; reason: "none" | "too_many"; limit: number; room: number };

/**
 * Adds several products at once, each a draft the store does not show until
 * the creator publishes it, at the end of the list, in one write under the
 * store's lock. All of them or none: when they would take the store past its
 * ceiling nothing is added, and the answer says how much room there is.
 */
export async function addDraftProducts(email: string, drafts: DraftProduct[]): Promise<DraftsResult> {
  const result = await withStore<DraftsResult>(email, async (store, save) => {
    const room = MAX_PRODUCTS - store.catalog.items.length;
    if (drafts.length > room) return { ok: false, reason: "too_many", limit: MAX_PRODUCTS, room: Math.max(0, room) };
    const createdAt = new Date().toISOString();
    const taken = usedIds(store);
    for (const link of store.links) taken.add(link.id);
    const made: Product[] = [];
    for (const draft of drafts) {
      let id = "";
      for (let attempt = 0; attempt < 50 && (!id || taken.has(id)); attempt += 1) {
        id = crypto.randomUUID().replace(/-/g, "").slice(0, 10);
      }
      taken.add(id);
      made.push({
        id,
        title: draft.title.trim().slice(0, MAX_TITLE_LENGTH),
        summary: draft.summary.trim().slice(0, MAX_SUMMARY_LENGTH),
        priceCents: draft.priceCents,
        createdAt,
        file: null,
        link: draft.link,
        recurring: null,
        options: [],
        call: null,
        stock: null,
        bumps: [],
        funnel: null,
        plan: null,
        course: null,
        image: null,
        display: "button",
        fields: [],
        pwyw: null,
        about: draft.about === true,
        keys: null,
        stamp: false,
      preview: 0,
        page: false,
        bundle: null,
        hidden: true,
      });
    }
    const anyFree = made.some((p) => p.priceCents === 0);
    const next = await save(
      { ...store, listId: store.listId ?? (anyFree ? newListId() : null), statsId: store.statsId ?? newListId() },
      { put: made },
    );
    return { ok: true, store: next, ids: made.map((p) => p.id) };
  });
  return result ?? { ok: false, reason: "none", limit: MAX_PRODUCTS, room: 0 };
}

export type CopiedResult =
  | { ok: true; store: Store; made: string[]; held: string[] }
  | { ok: false; reason: "none" | "too_many"; limit: number; room: number };

/**
 * Adds products copied from another store of the same account
 * (lib/store-copy.ts), each already a draft with the id the copy gave it, at
 * the end of the list, in one write under the store's lock. A product whose
 * id the store already has is one this same copy already wrote, and is left
 * as it is: so writing the same step again adds nothing. All of the rest or
 * none: past the store's ceiling nothing is added. Each one's records take
 * their room in the data room before they are written, as every product's do.
 */
export async function addCopiedProducts(email: string, products: Product[]): Promise<CopiedResult> {
  const result = await withStore<CopiedResult>(email, async (store, save) => {
    const have = usedIds(store);
    for (const link of store.links) have.add(link.id);
    const held = products.filter((p) => have.has(p.id)).map((p) => p.id);
    const fresh = products.filter((p) => !have.has(p.id));
    const room = MAX_PRODUCTS - store.catalog.items.length;
    if (fresh.length > room) return { ok: false, reason: "too_many", limit: MAX_PRODUCTS, room: Math.max(0, room) };
    if (!fresh.length) return { ok: true, store, made: [], held };
    const anyFree = fresh.some((p) => p.priceCents === 0);
    const next = await save(
      { ...store, listId: store.listId ?? (anyFree ? newListId() : null), statsId: store.statsId ?? newListId() },
      { put: fresh.map((p) => ({ ...p, hidden: true })) },
    );
    return { ok: true, store: next, made: fresh.map((p) => p.id), held };
  });
  return result ?? { ok: false, reason: "none", limit: MAX_PRODUCTS, room: 0 };
}

/** The store page's setup a copy brings, already mapped to this store's products (lib/store-copy-rules.ts, copiedSetup). */
export type SetupCopy = {
  bio: string;
  look: { theme: string; accent: string; font: string; backdrop: string };
  links: StoreLink[];
  socials: Social[];
  faq: FaqItem[];
  order: PagePart[];
  sections: StoreSection[];
  announcement: Announcement | null;
};

/**
 * Puts a copied setup on this store, in one write under its lock: each part
 * read through the same rules the studio's own setters use, a section only
 * when this store has its product, the line of news only with a product it
 * has, the colors and letters without touching whether the store shows its
 * badge or its counts (those go with the plan, and with this store's own
 * choice), and the links with ids of their own.
 */
export async function applyCopiedSetup(email: string, setup: SetupCopy): Promise<Store | null> {
  return withStore(email, async (store, save) => {
    const look = parseLook({ ...store.look, theme: setup.look.theme, accent: setup.look.accent, font: setup.look.font, backdrop: setup.look.backdrop });
    const taken = usedIds(store);
    const links = parseStoreLinks(
      setup.links.map((link, i) => {
        let id = link.id;
        if (taken.has(id)) id = `${link.id.slice(0, 6)}${i.toString(36).padStart(4, "0")}`;
        taken.add(id);
        return { ...link, id };
      }),
    );
    const sections = parseSections(setup.sections).filter((section) => hasProduct(store, section.at));
    const read = parseAnnouncement(setup.announcement);
    const announcement = read ? { text: read.text, product: read.product && hasProduct(store, read.product) ? read.product : null } : null;
    return save({
      ...store,
      bio: setup.bio.slice(0, MAX_BIO_LENGTH),
      look: { ...look, badge: store.look.badge, sold: store.look.sold },
      links,
      socials: parseSocials(setup.socials),
      faq: parseFaq(setup.faq),
      order: parseOrder(setup.order),
      sections,
      announcement,
    });
  });
}

/**
 * Notes that some buyers were brought over from another platform
 * (lib/imported-purchases.ts), so the store's list of purchases answers them
 * even before — or without — a Stripe account. Set once, like `reviewed`.
 */
export async function setPastBuyers(email: string): Promise<Store | null> {
  return patchStore(email, (store) => (store.pastBuyers ? null : { pastBuyers: true }));
}

/** Connects (or, with null, disconnects) the PayPal account a store sells through. */
export async function setPayPalSeller(email: string, merchant: string | null): Promise<Store | null> {
  const seller = merchant ? parsePayPalSeller({ merchant, at: Date.now() }) : null;
  if (merchant && !seller) return null;
  // A disconnect is written with its moment, in the same locked write: an older connect never finishes after it.
  return patchStore(email, () => (seller ? { paypalSeller: seller } : { paypalSeller: null, paypalStoppedAt: Date.now() }));
}

/**
 * Connects a PayPal seller on the way back from PayPal's onboarding only while `still()` says that connect is still
 * the store's current one, asked under the store's write lock: a disconnect (which ends the connect before clearing the
 * seller) or a newer connect made while PayPal was being asked is never undone. "stale" when it no longer is; null when
 * the store is missing, the merchant id is not one, or `still()` cannot tell (rule 24).
 */
export async function connectPayPalSellerIf(
  email: string,
  merchant: string,
  still: () => Promise<boolean | "unknown">,
  startedAt: number,
): Promise<Store | "stale" | null> {
  const seller = parsePayPalSeller({ merchant, at: Date.now() });
  if (!seller || !Number.isSafeInteger(startedAt) || startedAt <= 0) return null;
  return withStore<Store | "stale" | null>(email, async (store, save) => {
    // A disconnect at or after this connect began wins, whatever its end of the connect's mark came back as.
    if (store.paypalStoppedAt >= startedAt) return "stale";
    const current = await still();
    if (current === "unknown") return null;
    if (!current) return "stale";
    return save({ ...store, paypalSeller: seller });
  });
}

/**
 * Stops selling through the creator's PayPal (app/api/store/paypal/disconnect) and keeps the account it sold through
 * as paypalPast, so the orders PayPal still holds are answered: handed over when a pending payment completes, taken
 * back when refunded, cancelled with a notice when never confirmed (lib/paypal-sales.ts, watchPayPal).
 */
export async function disconnectPayPalSeller(email: string): Promise<Store | null> {
  // Written with its moment, in the same locked write (as setPayPalSeller's disconnect): a connect started at or before
  // it is never finished by its way back (connectPayPalSellerIf, paypalStoppedAt).
  return patchStore(email, (store) => ({
    paypalSeller: null,
    paypalStoppedAt: Date.now(),
    paypalPast: store.paypalSeller && store.paypalSeller.merchant ? { merchant: store.paypalSeller.merchant, at: Date.now() } : (store.paypalPast ?? null),
  }));
}

/** Forgets the disconnected PayPal account once nothing of it is left to ask about; only the one written at `at`. */
export async function forgetPayPalPast(email: string, at: number): Promise<Store | null> {
  return patchStore(email, (store) => (store.paypalPast && store.paypalPast.at === at ? { paypalPast: null } : null));
}

export type ExitOfferResult = { ok: true; store: Store } | { ok: false; reason: "none" | "unknown" | "not_free" };

export type SectionsResult = { ok: true; store: Store } | { ok: false; reason: "none" | "unknown" };

/**
 * Sets the store's own pages: all of them, in the order sent (lib/site-page-rules.ts).
 * A page whose buttons lead to a product the store no longer has is refused
 * by name. The store is given the id its pages' blocks are kept under, if it
 * has none yet.
 */
export async function setSitePages(email: string, raw: unknown): Promise<SectionsResult> {
  const result = await withStore<SectionsResult>(email, async (store, save) => {
    const sitePages = parseSitePages(raw);
    if (sitePages.some((page) => page.target && !hasProduct(store, page.target))) return { ok: false, reason: "unknown" };
    return { ok: true, store: await save({ ...store, sitePages, statsId: store.statsId ?? newListId() }) };
  });
  return result ?? { ok: false, reason: "none" };
}

export type SitePagesChange = { ok: true; store: Store } | { ok: false; reason: string };

/**
 * Changes the store's own pages from the list as it is under the store's write lock, never from a copy a request
 * read before it: `change` gets the latest pages and the store, and answers the whole new list, or a reason to
 * refuse that is passed back as it is (nothing is written). The new list is held to the same rules as setSitePages.
 */
export async function changeSitePages(
  email: string,
  change: (pages: SitePage[], store: Store) => SitePage[] | { refuse: string },
): Promise<SitePagesChange> {
  const result = await withStore<SitePagesChange>(email, async (store, save) => {
    const next = change(store.sitePages, store);
    if (!Array.isArray(next)) return { ok: false, reason: next.refuse };
    const sitePages = parseSitePages(next);
    if (sitePages.length !== next.length || sitePages.some((page) => page.target && !hasProduct(store, page.target))) return { ok: false, reason: "unknown" };
    return { ok: true, store: await save({ ...store, sitePages, statsId: store.statsId ?? newListId() }) };
  });
  return result ?? { ok: false, reason: "none" };
}

/** Adds pages to the latest store under its existing fenced write lock.
 * Never replaces pages with a request's older snapshot or silently drops an addition.
 */
export async function appendSitePages(email: string, raw: unknown): Promise<SectionsResult> {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SITE_PAGES) return { ok: false, reason: "unknown" };
  const added = parseSitePages(raw);
  if (added.length !== raw.length) return { ok: false, reason: "unknown" };
  const result = await withStore<SectionsResult>(email, async (store, save) => {
    if (store.sitePages.length + added.length > MAX_SITE_PAGES) return { ok: false, reason: "unknown" };
    const pages = [...store.sitePages];
    for (const page of added) {
      if (pages.some(held => held.id === page.id) || slugProblem(page.slug, pages) !== null
        || (page.target && !hasProduct(store, page.target))) return { ok: false, reason: "unknown" };
      pages.push(page);
    }
    return { ok: true, store: await save({ ...store, sitePages: pages, statsId: store.statsId ?? newListId() }) };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Sets the store page's sections: all of them at once, in the order sent.
 * Each has to start at a product this store still has; one that does not is
 * refused by name rather than quietly dropped, so the studio never says
 * "saved" about a heading that was not kept.
 */
export async function setSections(email: string, raw: unknown): Promise<SectionsResult> {
  const result = await withStore<SectionsResult>(email, async (store, save) => {
    const sections = parseSections(raw);
    if (sections.some((section) => !hasProduct(store, section.at))) return { ok: false, reason: "unknown" };
    return { ok: true, store: await save({ ...store, sections }) };
  });
  return result ?? { ok: false, reason: "none" };
}

export type CollectionsResult = { ok: true; store: Store } | { ok: false; reason: "none" | CollectionsProblem };

/**
 * Sets the store's collections (lib/store-collections.ts): all of them at
 * once, in the order sent. Each product named has to be one this store has;
 * anything else is refused as a whole, never quietly dropped.
 */
export async function setCollections(email: string, raw: unknown): Promise<CollectionsResult> {
  const result = await withStore<CollectionsResult>(email, async (store, save) => {
    const read = readCollectionsInput(raw, store.collections ?? [], (id) => hasProduct(store, id));
    if (!read.ok) return read;
    return { ok: true, store: await save({ ...store, collections: read.collections }) };
  });
  return result ?? { ok: false, reason: "none" };
}

export type PairsResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | "target" | "too_many" };

/**
 * Sets the products that go well with a product (lib/store-collections.ts),
 * up to MAX_PAIRS, in the order sent; an empty list for none. Each has to be
 * another product of this store.
 */
export async function setProductPairs(email: string, id: string, raw: unknown): Promise<PairsResult> {
  if (!Array.isArray(raw)) return { ok: false, reason: "target" };
  if (raw.length > MAX_PAIRS) return { ok: false, reason: "too_many" };
  const pairs = readProductIds(raw, MAX_PAIRS, id);
  if (pairs.length !== raw.length) return { ok: false, reason: "target" };
  const done = await onProduct<"target">(email, id, (product, store) => {
    if (pairs.some((other) => !hasProduct(store, other))) return { ok: false, reason: "target" };
    return { ...product, pairs };
  });
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}

/** Switches the answers to visitors' questions on or off, and keeps the creator's notes for them (lib/answers-rules.ts). */
export async function setAnswers(email: string, raw: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ answers: parseAnswers(raw) }));
}

/** Switches the Store assistant's chat on or off, and keeps the creator's notes for it (lib/store-assistant-rules.ts). */
export async function setAssistant(email: string, raw: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ assistant: parseAssistant(raw) }));
}

/** Switches the Store assistant's next product after a purchase on or off, and its line in the confirmation email (lib/next-offer-rules.ts). */
export async function setNextOffer(email: string, raw: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ nextOffer: parseNextOffer(raw) }));
}

/** Switches the Store assistant's checkout reminder box on or off (lib/assistant-reminder-rules.ts). */
export async function setAssistReminder(email: string, raw: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ assistReminder: parseAssistReminder(raw) }));
}

/** Writes down what Stripe says about the store's add-on subscription (lib/assistant-billing.ts); null forgets it. */
export async function setAssistantPlan(email: string, plan: AssistantPlan | null): Promise<Store | null> {
  return patchStore(email, (store) => {
    const next = plan === null ? null : parseAssistantPlan(plan);
    if (plan !== null && next === null) return null;
    // A dispute, once written down, stays: the add-on is not sold to that store again.
    if (next && store.assistantPlan?.disputedAt && !next.disputedAt) next.disputedAt = store.assistantPlan.disputedAt;
    return { assistantPlan: next };
  });
}

/**
 * Writes one dispute of a plan payment on the store's record (232 [CA1]
 * unit 5, lib/plan-disputes.ts): a new one is added, a known one takes its
 * new status. Answers the store as it is now, or null when it is gone.
 */
export async function recordPlanDispute(email: string, entry: PlanDispute, nowSeconds = Date.now() / 1000): Promise<Store | null> {
  const parsed = parsePlanDispute(entry);
  if (!parsed) return null;
  return patchStore(email, (store) => {
    const before = store.planDisputes ?? [];
    const next = withPlanDispute(before, parsed, nowSeconds);
    return JSON.stringify(next) === JSON.stringify(before) ? null : { planDisputes: next };
  });
}

/** Switches fair prices by country on or off, with the deepest discount the creator accepts (lib/fair-price.ts). */
/** Saves the store's deal for buying more in one cart (lib/cart-rules.ts). */
export async function setCartDeal(email: string, raw: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ cartDeal: parseCartDeal(raw) }));
}

export async function setFair(email: string, raw: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ fair: parseFair(raw) }));
}

/** Sets member and past-buyer prices (lib/member-price-rules.ts, 620 [SZ4]): read from anything as the rules allow. */
export async function setMemberPrices(email: string, raw: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ memberPrices: parseMemberPrices(raw) }));
}

/** Sets the language the store speaks to its buyers in (lib/store-language.ts). */
export async function setLanguage(email: string, raw: unknown): Promise<Store | null> {
  return patchStore(email, () => ({ language: parseLanguage(raw) }));
}

/**
 * Sets the "Visit us" block (lib/visit-us.ts), or takes it away when
 * nothing is in it. Says which part cannot be kept, and changes nothing then.
 */
export async function setVisitUs(email: string, raw: unknown): Promise<{ ok: true; store: Store } | { ok: false; reason: "place" | "hours" | "phone" | "none" }> {
  const read = readVisitUs(raw);
  if (typeof read === "string") return { ok: false, reason: read };
  const store = await patchStore(email, () => ({ visitUs: read }));
  return store ? { ok: true, store } : { ok: false, reason: "none" };
}

/** Sets the line of news across the top of the store page, or takes it away (null or empty). */
export async function setAnnouncement(email: string, raw: unknown): Promise<SectionsResult> {
  const result = await withStore<SectionsResult>(email, async (store, save) => {
    const announcement = parseAnnouncement(raw);
    if (announcement?.product && !hasProduct(store, announcement.product)) return { ok: false, reason: "unknown" };
    return { ok: true, store: await save({ ...store, announcement }) };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Chooses the free product offered to a visitor about to leave, or none
 * (null). Only something the store can give away for an address: a paid
 * product here would be an offer to pay on the way out, which is not what
 * this is for (lib/exit-offer.ts).
 */
export async function setExitOffer(email: string, productId: string | null): Promise<ExitOfferResult> {
  const result = await withStore<ExitOfferResult>(email, async (store, save) => {
    if (productId === null) return { ok: true, store: store.exitOffer === null ? store : await save({ ...store, exitOffer: null }) };
    const product = await readListing(store, productId);
    if (!product) return { ok: false, reason: "unknown" };
    if (!isFree(product) || product.hidden) return { ok: false, reason: "not_free" };
    return { ok: true, store: await save({ ...store, exitOffer: product.id }) };
  });
  return result ?? { ok: false, reason: "none" };
}

/**
 * Takes one price option off sale, or puts it back (642 [WG2]). Only the
 * flag changes: the option keeps its id, price, file, link and lines, so
 * whoever already bought it keeps what they have and a membership on it is
 * billed exactly as before (Stripe is never called here). Off sale, it leaves
 * every page and checkout (sellableOptions); back on sale, the flag is gone.
 * Asking for what it already is changes nothing.
 */
export async function setOptionOnSale(email: string, id: string, onSale: boolean): Promise<OptionResult> {
  return onOption(email, id, (product, at) => {
    if ((product.options[at].offSale === true) !== onSale) return null;
    const options = product.options.map((option, index) => {
      if (index !== at) return option;
      if (!onSale) return { ...option, offSale: true as const };
      const kept = { ...option };
      delete kept.offSale;
      return kept;
    });
    return { product: { ...product, options }, removed: [] };
  });
}

/** What putting an option back on sale, or taking it off, answers when the plan rule is decided in the write. */
export type OptionSaleResult =
  | { ok: true; store: Store; removed: ProductFile[]; planStopped: boolean }
  | Extract<OptionResult, { ok: false }>
  | { ok: false; reason: "plan_pauses"; limit?: undefined };

/**
 * setOptionOnSale, with the payment plan decided under the same store lock as
 * the write (Claude 5 on #2690): the studio asks before a price put back on
 * sale stops the plan, but from its own copy of the product, which another tab
 * may have outdated. `stopsPlan` reads the product as it is stored right then
 * (planPausedByRestore in lib/product-extras.ts, passed by the route); when
 * putting the price back would stop the plan and `stopConfirmed` is not
 * exactly true, nothing is written and the answer is "plan_pauses".
 * `planStopped` says whether this write did stop it, so the studio's words are
 * true either way. Taking a price off sale never asks.
 */
export async function setOptionOnSaleChecked(
  email: string,
  id: string,
  onSale: boolean,
  stopsPlan: (product: Product, optionId: string) => boolean,
  stopConfirmed: boolean,
): Promise<OptionSaleResult> {
  let refused = false;
  let planStopped = false;
  const result = await onOption(email, id, (product, at) => {
    refused = false;
    planStopped = false;
    if ((product.options[at].offSale === true) !== onSale) return null;
    if (onSale) {
      planStopped = stopsPlan(product, id);
      if (planStopped && stopConfirmed !== true) {
        refused = true;
        return { ok: false, reason: "none" };
      }
    }
    const options = product.options.map((option, index) => {
      if (index !== at) return option;
      if (!onSale) return { ...option, offSale: true as const };
      const kept = { ...option };
      delete kept.offSale;
      return kept;
    });
    return { product: { ...product, options }, removed: [] };
  });
  if (refused) return { ok: false, reason: "plan_pauses" };
  return result.ok ? { ...result, planStopped } : result;
}

export type LegalResult =
  | { ok: true; store: Store; product: Product }
  | { ok: false; reason: "none" | "unknown" | "ship_first" | "quantity_price" };

/**
 * Saves the legal information of a product the creator ships (618 [SZ2];
 * lib/physical-legal-record.ts), already checked field by field, or clears it
 * (null). On the product record, under the store's write: only while the
 * product is shipped, and a net quantity only for a price it has now.
 */
export async function setProductLegal(email: string, id: string, legal: import("@/lib/physical-legal-record").PhysicalLegal | null): Promise<LegalResult> {
  const done = await onProduct<"ship_first" | "quantity_price">(email, id, (product) => {
    if (legal === null) return { ...product, legal: null };
    if (!product.shipping) return { ok: false, reason: "ship_first" };
    const prices = new Set(["", ...product.options.map((option) => option.id)]);
    if (legal.quantities.some((quantity) => !prices.has(quantity.price))) return { ok: false, reason: "quantity_price" };
    return { ...product, legal };
  });
  return done.ok ? { ok: true, store: done.store, product: done.product } : done;
}
