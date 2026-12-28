/**
 * The members of a store whose plan ended, on the creator's own Stripe
 * account (queue item 307 [EC1], parts 2 and 4; lib/closing-buyers-rules.ts
 * says why).
 *
 *   holdCharges     from the day the plan ended: every membership and payment
 *                   plan the store sold stops being charged (Stripe's pause of
 *                   collection, invoices voided, no day to resume); its open
 *                   invoices are voided and its drafts kept as drafts, so no
 *                   invoice from before is collected either; and each
 *                   member's last paid invoice is written down, for the time
 *                   they paid for past the closing day (lib/closing-refunds.ts).
 *                   Page by page from where the last run stopped; a member
 *                   that could not be held is written down and tried again
 *                   every day (retryHolds), and counted for the creator.
 *   releaseHolds    the plan was started again before the closing: each one
 *                   goes on exactly as it was, nothing charged for the days
 *                   between (voided invoices are never charged)
 *   releaseRestarted  the daily job's walk of the stores held, for the plans
 *                   started again since (the store record leaves the line of
 *                   ended plans the moment a plan runs, so the closing job
 *                   alone would never see it). A store whose closing day has
 *                   begun is not in it any more: from then on it closes.
 *
 * Read on 30 October 2026 in Stripe's documentation:
 * docs.stripe.com/billing/subscriptions/pause-payment ("the subscription
 * remains active and invoices continue to generate, but Stripe doesn't
 * collect payment"; void: "No record of charges is created for these
 * periods"; resume by unsetting pause_collection; "Invoices created before
 * you pause subscriptions continue to be retried unless you void them"; a
 * draft is not collected while its auto_advance is false);
 * docs.stripe.com/api/invoices/void ("Mark a finalized invoice as void").
 *
 *   nl:closing:paid:<folder>   hash  subscription -> its last payment (PaidPeriod), from the hold to the closing
 *   nl:closing:work:<folder>   hash  where the hold and the release stopped, the members not held yet
 *                                    ("f:<sub>"), those past the call budget ("o:<sub>"), what is
 *                                    left of the budget ("calls"), the ending it was set for ("of") and the drafts
 *                                    each hold kept ("d:<sub>")
 *   nl:closing:held            sorted set  a store's key -> when its plan ended, while its members are held
 *   nl:closing:drafts          sorted set  a draft a hold kept, its member let go since ("<account>|<sub>|<ending>|<invoice>")
 *                                    -> when it is tried next
 *   nl:closing:final           sorted set  a store's key -> when its plan ended, from its closing day's start to its end
 *
 * Every write to Stripe carries an idempotency key and every call is taken
 * from the closing's budget first (STRIPE_CALLS_PER_MEMBER for each member
 * the cap allows), but for a draft tried again after its member was let go
 * (draftsBack): that write has no key, and it, the read of its member and the
 * read of a refused draft are three calls a day at the most for a draft that
 * waits, for DRAFT_TRY_DAYS and DRAFTS_PER_RUN of them a run. A draft Stripe
 * refuses as its member is let go is read outside the budget as well, once. Nothing here is silent: what was not done is logged and
 * counted for the creator's notices.
 */
import { StripeError, onAccount } from "@/lib/stripe-account";
import { StripeListUnreadable } from "@/lib/stripe-list";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { signedOf } from "@/lib/redis-count";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { type Store, saleHandles, storeFolder, storeForRefExact, storeRef } from "@/lib/store";
import { standingOf } from "@/lib/plan-standing";
import { normaliseEmail } from "@/lib/auth";
import { forgetCredit } from "@/lib/closing-credit";
import {
  HOLD_PAGES_PER_RUN,
  type HeldSub,
  MEMBERS_AT_ONCE,
  type PaidPeriod,
  REFUND_CALLS_PER_MEMBER,
  chargeable,
  holdBody,
  isPaymentPlan,
  membershipLineOf,
  releaseBody,
} from "@/lib/closing-buyers-rules";

export const paidKey = (folder: string) => `nl:closing:paid:${folder}`;
export const workKey = (folder: string) => `nl:closing:work:${folder}`;
export const HELD_INDEX = "nl:closing:held";
/** Stores whose closing day has begun (their memberships ended at Stripe): seen through to the end, whatever the plan does since. */
export const FINAL_INDEX = "nl:closing:final";
/** The drafts holds kept whose members were let go, each until it goes on (draftsBack). */
export const DRAFTS_LINE = "nl:closing:drafts";
/** A draft that did not go on is due again after 20 hours: at the next daily run, whatever the minute it starts. */
const DRAFT_AGAIN_MS = 20 * 60 * 60 * 1000;
/** The most drafts one daily run tries again. */
export const DRAFTS_PER_RUN = 100;
/** How long after its store's plan ended a draft is still tried. */
export const DRAFT_TRY_DAYS = 90;
const SUB_ID = /^sub_[A-Za-z0-9]{6,64}$/;
const INVOICE_ID = /^in_[A-Za-z0-9]{6,64}$/;
/** An invoice's statuses once it is no longer a draft. */
const PAST_DRAFT: ReadonlySet<string> = new Set(["open", "paid", "void", "uncollectible"]);
const INTENT_ID = /^pi_[A-Za-z0-9]{6,64}$/;
/** What became of a member's refund, as PaidPeriod.r names it. */
const PAID_OUTCOMES: ReadonlySet<string> = new Set(["done", "short", "disputed", "pending", "none", "over"]);

type Row = HeldSub & Record<string, unknown>;
/**
 * Whether Stripe's reply is the object asked for, by its own id (rule 30): another's, or one with none, decides nothing.
 * A reply that is not an object (a JSON null, a string, a number) is not its own either, never a TypeError (Claude 6 on #3098).
 */
const isOwnReply = (reply: unknown, id: string): boolean =>
  reply !== null && typeof reply === "object" && Object.hasOwn(reply, "id") && (reply as { id?: unknown }).id === id;
type Cursor = { h: number; p: string };

/**
 * The rows of a list or search Stripe gave (rule 30). A reply that is not one
 * (a JSON null, a string, a number, an object with no data array) is not an
 * empty list, which would read as nothing to hold and the last page: it
 * throws, so the member is tried again and the pages read again (Claude 6 on
 * #3098, same class). The rows themselves are checked by each caller.
 */
const listOf = (reply: unknown): unknown[] => {
  if (reply === null || typeof reply !== "object" || !Array.isArray((reply as { data?: unknown }).data)) throw new StripeListUnreadable("a list or search page with no data array");
  return (reply as { data: unknown[] }).data;
};

const parseCursor = (raw: unknown): Cursor => {
  try {
    const value = typeof raw === "string" ? (JSON.parse(raw) as Cursor) : null;
    return value && Number.isInteger(value.h) && value.h >= 0 && typeof value.p === "string" ? value : { h: 0, p: "" };
  } catch {
    return { h: 0, p: "" };
  }
};

/** Runs `each` over `items`, MEMBERS_AT_ONCE at a time, stopping once `until` has passed. */
async function inTurn<T>(items: T[], until: number, each: (item: T) => Promise<void>): Promise<boolean> {
  let at = 0;
  const work = async () => {
    while (at < items.length && Date.now() <= until) {
      const item = items[at];
      at += 1;
      await each(item);
    }
  };
  await Promise.all(Array.from({ length: MEMBERS_AT_ONCE }, work));
  return at >= items.length;
}

/**
 * Every subscription the store sold, page by page on its own account, from
 * the cursor kept under `field`; bounded by `until` and HOLD_PAGES_PER_RUN.
 * Answers whether it reached the end (and lets the cursor go then).
 */
async function eachSold(store: Store, folder: string, field: string, until: number, each: (rows: Row[]) => Promise<boolean>): Promise<boolean> {
  const account = store.stripeAccountId;
  if (!account) return true;
  const handles = [...saleHandles(store)];
  const [raw] = await redisPipeline([["HGET", workKey(folder), field]]);
  let cursor = parseCursor(raw);
  for (let pages = 0; pages < HOLD_PAGES_PER_RUN; pages += 1) {
    if (cursor.h >= handles.length) {
      await redisPipeline([["HDEL", workKey(folder), field]]);
      return true;
    }
    if (Date.now() > until) return false;
    const query = new URLSearchParams({ limit: "100", query: `metadata['store']:'${handles[cursor.h]}'` });
    query.append("expand[]", "data.customer");
    if (cursor.p) query.set("page", cursor.p);
    const found = await onAccount("GET", account, `/subscriptions/search?${query}`);
    // Only the store's own sales of the handle searched (rule 30): a row the search gave that names another handle,
    // or none, is not this store's member, and is never held, let go or written down.
    const listed = listOf(found);
    // Whether there is more is said exactly, or the page is not known to be the last (Claude 6 on #3108, rule 24):
    // done on a page that does not say would leave the next pages' members never held, or held for good.
    const next = typeof found.next_page === "string" ? found.next_page : "";
    if (typeof found.has_more !== "boolean" || (found.has_more && !next)) {
      console.error("plan-closing: Stripe's search did not say whether more subscriptions follow; tried again");
      return false;
    }
    // A row that is not an object is not "another store's" (Claude 4 on #3108): the page is read again, never passed.
    if (listed.some((row) => row === null || typeof row !== "object" || Array.isArray(row))) {
      console.error("plan-closing: Stripe's search gave a subscription that could not be read; tried again");
      return false;
    }
    const rows = listed.filter((row): row is Row => (row as Row).metadata?.store === handles[cursor.h]);
    if (rows.length < listed.length) console.error(`plan-closing: Stripe's search gave ${listed.length - rows.length} subscription(s) of another store; left alone`);
    if (!(await each(rows))) return false;
    cursor = found.has_more ? { h: cursor.h, p: next } : { h: cursor.h + 1, p: "" };
    await redisPipeline([["HSET", workKey(folder), field, JSON.stringify(cursor)]]);
  }
  if (cursor.h >= handles.length) {
    await redisPipeline([["HDEL", workKey(folder), field]]);
    return true;
  }
  return false;
}

/**
 * KEYS[1] the closing's work hash; ARGV[1] the calls, ARGV[2] the ending
 * (its plan's end, in ms). Sets the budget only when the hash is not already
 * this ending's: 1 when set now (an earlier ending's work cleared first), 0
 * when it was set for this ending already (its balance, cursors and set-aside
 * calls kept), -1 when the key is not a hash (nothing deleted).
 * lib/redis-memory.ts runs it the same way.
 */
export const CALL_BUDGET_ONCE = `-- marktmorgen:closing-call-budget:v1
local t = redis.call("TYPE", KEYS[1]).ok
if t ~= "hash" and t ~= "none" then return -1 end
if redis.call("HGET", KEYS[1], "of") == ARGV[2] then return 0 end
redis.call("DEL", KEYS[1])
redis.call("HSET", KEYS[1], "calls", ARGV[1], "of", ARGV[2])
return 1`;

/**
 * Sets the closing's budget of calls to the creator's Stripe account, once an
 * ending, before any is made. The budget is owned by its ending ("of", Codex S
 * on #3309): two overlapping closeOne runs that both read no holdFrom start it
 * once, and a late start never puts back calls already taken. Resolves when
 * the script answers exactly 1 (set now) or 0 (set for this ending already);
 * anything else (-1 for a key that is not a hash, text, null, a missing or an
 * extra reply) throws UnknownReplyError (CX-123 rule 24): closeOne
 * (lib/plan-closing.ts) then writes no holdFrom, so the budget is set the next
 * day, never taken as set when it may not be there (every takeCalls would be
 * refused, and no member held).
 */
export async function startCallBudget(folder: string, calls: number, ending: number): Promise<void> {
  if (!Number.isSafeInteger(ending) || ending < 0) throw new Error("a closing's budget of Stripe calls needs the ending it is for");
  const replies = repliesFor(await redisPipeline([["EVAL", CALL_BUDGET_ONCE, 1, workKey(folder), Math.max(0, Math.floor(calls)), String(ending)]]), 1);
  const set = replies?.[0];
  if (set !== 1 && set !== 0) throw new UnknownReplyError("a closing's budget of Stripe calls");
}

/**
 * Takes `n` calls, all or none: from the budget ("calls"), or from the calls
 * set aside for refunds ("rcalls", REFUND_CALLS_PER_MEMBER for each member
 * held with a payment to give back), which nothing else may use.
 * Throws UnknownReplyError when HINCRBY's total is not a whole number
 * (CX-123 rule 24): no call is made on it, and nothing is given back, since
 * it is not known whether the take ran; the callers count the member as not
 * reached (holdRows marks it to try again, giveBackUnused stops).
 */
export async function takeCalls(folder: string, n: number, from: "calls" | "rcalls" = "calls"): Promise<boolean> {
  if (n <= 0) return true;
  const replies = repliesFor(await redisPipeline([["HINCRBY", workKey(folder), from, -n]]), 1);
  const left = replies ? signedOf(replies[0]) : null;
  if (left === null) throw new UnknownReplyError("a closing's budget of Stripe calls");
  if (left >= 0) return true;
  await redisPipeline([["HINCRBY", workKey(folder), from, n]]);
  return false;
}

/** The invoice-payment statuses Stripe documents (https://docs.stripe.com/api/invoice-payment/object); anything else is unknown. */
const PAYMENT_STATUSES: ReadonlySet<unknown> = new Set(["paid", "open", "canceled"]);

/**
 * The one payment an expanded payments list proves an invoice was paid by: "" unless the list says no more follow,
 * every row is an object in a status Stripe documents, and exactly one is paid, naming a readable payment intent.
 * A row that does not read or whose status is unknown may be another paid charge (Codex P, T and N1 on #4428), so it
 * never lets the sole readable paid row stand for the invoice's one payment. undefined when the invoice lists none.
 */
function soleListedPayment(list: unknown): string | undefined {
  if (list === undefined) return undefined;
  const page = list && typeof list === "object" && !Array.isArray(list) ? (list as { has_more?: unknown; data?: unknown }) : null;
  const rows = Array.isArray(page?.data) ? (page.data as unknown[]) : null;
  if (!page || page.has_more !== false || !rows) return "";
  const paid: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) return "";
    const { status, payment } = row as { status?: unknown; payment?: unknown };
    if (!PAYMENT_STATUSES.has(status)) return "";
    if (status !== "paid") continue;
    const id = idOf(payment && typeof payment === "object" ? (payment as { payment_intent?: unknown }).payment_intent : undefined);
    if (!INTENT_ID.test(id)) return "";
    paid.push(id);
  }
  return paid.length === 1 ? paid[0] : "";
}

/** A member's last paid invoice, as its membership line says, with the payment it was paid by. */
export function paidPeriodOf(invoice: Record<string, unknown>, email: string, intent = ""): PaidPeriod | null {
  // The payment it was paid by: on the invoice in older API versions, among its payments (expanded) in newer ones.
  // Only as the invoice's one payment (money review on #4428): exactly one paid among them, from a whole list of rows
  // that all read. An invoice paid in more than one charge keeps none here, so the refund at closing reads every one
  // of its payments (lib/closing-refunds.ts intentsOf) and gives back over all of them (#4411), never from the first.
  // The invoice's own payment_intent names a payment, never that it is the only one: beside a listed payments page it
  // is kept only when it is that page's sole paid payment (Codex P on #4428). The refund reads the invoice's payments
  // again unless `one` says it was proven so here (Codex X5).
  if (invoice.status !== "paid" || typeof invoice.id !== "string" || !INVOICE_ID.test(invoice.id)) return null;
  const line = membershipLineOf(invoice as Parameters<typeof membershipLineOf>[0]);
  const tot = typeof invoice.amount_paid === "number" ? invoice.amount_paid : 0;
  const cur = typeof invoice.currency === "string" ? invoice.currency.toLowerCase() : "";
  if (!line || !(tot > 0) || !cur) return null;
  const direct = idOf(invoice.payment_intent);
  const named = INTENT_ID.test(direct) ? direct : INTENT_ID.test(intent) ? intent : "";
  const listed = soleListedPayment(invoice.payments);
  const pi = listed === undefined ? named : listed && (!named || named === listed) ? listed : "";
  return { inv: invoice.id, ...(pi ? { pi, one: 1 as const } : {}), amt: line.amt, tot, cur, ps: line.ps, pe: line.pe, e: email };
}

/** An id as Stripe gives it: a string, or an expanded object's own id; "" when it is neither. */
const idOf = (value: unknown): string =>
  typeof value === "string" ? value : value && typeof value === "object" && typeof (value as { id?: unknown }).id === "string" ? (value as { id: string }).id : "";

/**
 * Whether an invoice Stripe listed for a member is the member's own (rule 30):
 * a readable id, its subscription the one asked for wherever the API version
 * names it (on the invoice, or under its parent in newer versions) and none
 * naming another, and its customer the member's.
 */
function isOwnInvoice(invoice: Record<string, unknown>, sub: string, customer: string): boolean {
  if (typeof invoice.id !== "string" || !INVOICE_ID.test(invoice.id)) return false;
  const parent = invoice.parent as { subscription_details?: { subscription?: unknown } | null } | null | undefined;
  const named = [idOf(invoice.subscription), idOf(parent?.subscription_details?.subscription)].filter(Boolean);
  return named.length > 0 && named.every((one) => one === sub) && customer !== "" && idOf(invoice.customer) === customer;
}

/**
 * The rows of a list Stripe gave for one member's invoices, every one checked
 * to be the member's own. One that is not (another subscription's or
 * customer's, or one naming none) is never acted on, and throws before any
 * write: the list cannot be trusted to be the member's whole, so the member is
 * tried again the next day (f:), never counted as held with its hold part done.
 * A reply that is not a list throws the same way (listOf).
 */
function ownInvoices(reply: unknown, sub: string, customer: string, what: string): Record<string, unknown>[] {
  const rows = listOf(reply);
  if (rows.some((row) => !row || typeof row !== "object" || !isOwnInvoice(row as Record<string, unknown>, sub, customer))) throw new Error(`Stripe listed ${what} that is not the member's own`);
  return rows as Record<string, unknown>[];
}

/**
 * Every invoice of one member in one status, page after page until Stripe
 * says there are no more (#4347): a list cut at its first page left the rest
 * to be collected after the store closed. The first page is one of the calls
 * holdOne takes; each page past it is taken from the budget before it is
 * asked, and "over" says the budget did not cover one. A page that does not
 * say whether more follow, that is empty while saying so, or that gives an
 * invoice again is not the whole list: it throws, before any write.
 */
async function everyInvoice(account: string, folder: string, status: "open" | "draft", sub: string, customer: string, what: string): Promise<Record<string, unknown>[] | "over"> {
  const found = new Map<string, Record<string, unknown>>();
  let after = "";
  for (;;) {
    if (after && !(await takeCalls(folder, 1))) return "over";
    const reply: unknown = await onAccount("GET", account, `/invoices?${new URLSearchParams({ subscription: sub, status, limit: "100", ...(after ? { starting_after: after } : {}) })}`);
    const rows = ownInvoices(reply, sub, customer, what);
    const more = (reply as { has_more?: unknown }).has_more;
    if (typeof more !== "boolean" || (more && !rows.length)) throw new StripeListUnreadable("a page of a member's invoices that does not say whether more follow");
    for (const row of rows) {
      const id = row.id as string;
      if (found.has(id)) throw new StripeListUnreadable("a member's invoice listed twice");
      found.set(id, row);
      after = id;
    }
    if (!more) return [...found.values()];
  }
}

/**
 * Holds one member for an ending: its open invoices voided and its drafts
 * kept as drafts (marked, so a release can let them go again), so nothing
 * issued before is collected; its last paid invoice that holds its
 * membership written down (up to ten looked back, in one call); then its
 * collection paused. Every call is taken from the budget first, and its
 * refund's calls are set aside once it is held. Throws when Stripe could not
 * be asked, or listed an invoice that is not the member's own (before any
 * write, so the member is tried again whole); answers "over" when the budget
 * did not cover it.
 */
async function holdOne(account: string, folder: string, sub: Row, endedAt: number): Promise<"held" | "over"> {
  const id = sub.id as string;
  // Its open and draft invoices listed, its paid ones read, its hold and its release; and its refund's, set aside.
  const plan = isPaymentPlan(sub);
  if (!(await takeCalls(folder, 5 + (plan ? 0 : REFUND_CALLS_PER_MEMBER)))) return "over";
  // Every list read and checked row by row before any write (ownInvoices): a row that is not the member's own decides nothing.
  const customer = idOf(sub.customer);
  // The drafts first: one Stripe finalizes meanwhile is then in the open list, read after. The other way round it would
  // be in neither, and stay to be collected. In both, it is open by now, and voided.
  const listed = await everyInvoice(account, folder, "draft", id, customer, "a draft");
  if (listed === "over") return "over";
  const open = await everyInvoice(account, folder, "open", id, customer, "an open invoice");
  if (open === "over") return "over";
  const drafts = listed.filter((draft) => !open.some((invoice) => invoice.id === draft.id));
  // One a hold kept before, and marked: a run cut short left it so, and it is to go on with the others on a release.
  const kept = drafts.filter((d) => d.auto_advance === false && Boolean((d.metadata as Record<string, unknown> | null | undefined)?.closing_draft));
  const going = drafts.filter((d) => d.auto_advance !== false);
  let paid: Record<string, unknown>[] = [];
  if (!plan) {
    const query = new URLSearchParams({ subscription: id, status: "paid", limit: "10" });
    query.append("expand[]", "data.payments");
    paid = ownInvoices(await onAccount("GET", account, `/invoices?${query}`), id, customer, "a paid invoice");
  }
  // A void each; a draft kept now and let go again on a release, or only let go, one an earlier run kept.
  if (!(await takeCalls(folder, open.length + kept.length + 2 * going.length))) return "over";
  for (const invoice of open) {
    await onAccount("POST", account, `/invoices/${encodeURIComponent(invoice.id as string)}/void`, undefined, undefined, `closing-void:${invoice.id}`);
  }
  // Written down before the first is kept, never after: one kept and written nowhere would stay a draft for good.
  if (kept.length + going.length) {
    const [noted] = repliesFor(await redisPipeline([["HSET", workKey(folder), `d:${id}`, [...kept, ...going].map((d) => d.id).join(",")]]), 1) ?? [];
    if (countOf(noted) === null) throw new UnknownReplyError("the drafts a closing's hold keeps (HSET)");
  }
  for (const invoice of going) {
    await onAccount("POST", account, `/invoices/${encodeURIComponent(invoice.id as string)}`, new URLSearchParams({ auto_advance: "false", "metadata[closing_draft]": String(endedAt) }), undefined, `closing-draft:${invoice.id}:${endedAt}`);
  }
  const email = memberEmail(sub);
  if (!plan) {
    const period = paid.map((invoice) => paidPeriodOf(invoice, email)).find((p): p is PaidPeriod => p !== null) ?? null;
    // The first reading is the one before any hold (HSETNX).
    if (period) await redisPipeline([["HSETNX", paidKey(folder), id, JSON.stringify(period)]]);
  }
  await onAccount("POST", account, `/subscriptions/${encodeURIComponent(id)}`, holdBody(sub, endedAt), undefined, `closing-hold:${id}:${endedAt}`);
  // Set aside only now that it is held: a hold that failed leaves its refund's calls spent, never a second reserve.
  if (!plan) await redisPipeline([["HINCRBY", workKey(folder), "rcalls", REFUND_CALLS_PER_MEMBER]]);
  return "held";
}

/** What a member with no address on Stripe is marked with: it cannot be told, and is counted. */
const NO_ADDRESS = "-";

/**
 * One command's reply as the list of strings Redis's REST answers (HGETALL, HKEYS, ZRANGEBYSCORE), exactly one reply
 * for the one command sent; `pairs` asks for an even length (fields and values, members and scores). Only a confirmed
 * empty list means nothing is there (CX-123 rule 24): no reply, another shape or an odd list throws UnknownReplyError,
 * so no refund, notice, release or deletion is decided on "nothing written down" read from a reply that said nothing.
 */
async function stringsOf(command: (string | number)[], what: string, pairs = false): Promise<string[]> {
  const replies = repliesFor(await redisPipeline([command]), 1);
  const list = replies ? stringList(replies[0]) : null;
  if (!list || (pairs && list.length % 2 !== 0)) throw new UnknownReplyError(what);
  return list;
}

/**
 * The members' payments a store wrote down (HSETNX on hold, savePaidPeriod since), field by field, every row read
 * exactly: a row that does not parse into a payment is unknown and throws (rule 24), never "left out", so a member's
 * refund is never settled, nor their payment deleted, on a row unread. With `subsOnly` (what the refunds act on), a
 * field that is not a subscription is unknown too: the closing writes only subscriptions there.
 */
async function paidRows(folder: string, subsOnly: boolean): Promise<[string, PaidPeriod][]> {
  const what = "a closing's members' payments (HGETALL)";
  const flat = await stringsOf(["HGETALL", paidKey(folder)], what, true);
  const out: [string, PaidPeriod][] = [];
  for (let i = 0; i < flat.length; i += 2) {
    let row: unknown;
    try {
      row = JSON.parse(flat[i + 1]);
    } catch {
      throw new UnknownReplyError(what);
    }
    const paid = row as PaidPeriod;
    if ((subsOnly && !SUB_ID.test(flat[i])) || !row || typeof row !== "object" || Array.isArray(row) || typeof paid.amt !== "number" || !Number.isFinite(paid.amt) || typeof paid.inv !== "string") throw new UnknownReplyError(what);
    out.push([flat[i], paid]);
  }
  return out;
}

/** The addresses of every member of this ending (held, past the budget or not held yet), payment plans included. */
export async function memberAddresses(folder: string): Promise<string[]> {
  return (await membersOf(folder)).emails;
}

/** Every member of this ending: the addresses, and the members with none (by subscription). Throws when it cannot be read: the members' notices then wait. */
export async function membersOf(folder: string): Promise<{ emails: string[]; missing: string[]; unpaused: string[] }> {
  if (!isRedisConfigured()) return { emails: [], missing: [], unpaused: [] };
  const flat = await stringsOf(["HGETALL", workKey(folder)], "a closing's members (HGETALL)", true);
  const fields = new Map<string, string>();
  for (let i = 0; i + 1 < flat.length; i += 2) fields.set(flat[i], flat[i + 1]);
  const out = { emails: [] as string[], missing: [] as string[], unpaused: [] as string[] };
  for (const [field, value] of fields) {
    if (!field.startsWith("m:")) continue;
    const sub = field.slice(2);
    if (value === NO_ADDRESS) {
      out.missing.push(sub);
      continue;
    }
    if (!value) continue;
    out.emails.push(value);
    // Not paused: Stripe refused it (f:) or the closing's budget did not reach it (o:). It may still be charged.
    if (fields.has(`f:${sub}`) || fields.has(`o:${sub}`)) out.unpaused.push(value);
  }
  return out;
}

/**
 * A store's score in the final line (one ZSCORE's pipeline), read exactly (CX-123 rule 24; Claude 5's second money
 * review of #3279): null when Redis says it is not in the line, else the end of its plan (ms), a positive number or
 * its numeric text, as Upstash answers a ZSCORE. Anything else, a reply missing included, is UnknownReplyError: never
 * "not in its closing day", which would let a paid plan be written down for a store already closing.
 */
/** A sorted set's score, as Redis's text of it (or a number, from a client that parses it), when it is a positive number; null for anything else. */
function positiveScore(raw: unknown): number | null {
  const value = typeof raw === "number" ? raw : typeof raw === "string" && /^-?(0|[1-9][0-9]*)(\.[0-9]+)?(e[+-]?[0-9]+)?$/i.test(raw) ? Number(raw) : Number.NaN;
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function finalScoreOf(replies: unknown): number | null {
  const reply = repliesFor(replies, 1);
  if (!reply) throw new UnknownReplyError("a store's place in the final closing line");
  const raw = reply[0];
  if (raw === null) return null;
  const value = positiveScore(raw);
  if (value === null) throw new UnknownReplyError("a store's place in the final closing line");
  return value;
}

/** Whether a store's closing day has begun: then no plan may be started for it (app/api/billing/checkout). Throws when it cannot be read. */
export async function inClosingDay(ref: string): Promise<boolean> {
  // With no database there is no closing day to be in (the line lives there); one that does not answer throws, and the caller refuses.
  if (!isRedisConfigured()) return false;
  return finalScoreOf(await redisPipeline([["ZSCORE", FINAL_INDEX, ref]])) !== null;
}

/** How the hold stands: the members it could not reach yet, and those past the budget. Throws when it cannot be read: the notice then says it could not check, never "every membership is paused". */
export async function holdCounts(folder: string): Promise<{ failed: number; over: number }> {
  if (!isRedisConfigured()) return { failed: 0, over: 0 };
  const keys = await stringsOf(["HKEYS", workKey(folder)], "how a closing's hold stands (HKEYS)");
  return { failed: keys.filter((k) => k.startsWith("f:")).length, over: keys.filter((k) => k.startsWith("o:")).length };
}

/** A member's address, from the customer Stripe expanded on its subscription. */
function memberEmail(sub: Row): string {
  const customer = sub.customer && typeof sub.customer === "object" ? (sub.customer as { email?: unknown }) : null;
  return typeof customer?.email === "string" ? normaliseEmail(customer.email) : "";
}

async function holdRows(account: string, folder: string, rows: Row[], endedAt: number, until: number): Promise<boolean> {
  const todo = rows.filter((sub) => typeof sub.id === "string" && SUB_ID.test(sub.id) && chargeable(sub) && !(sub.metadata?.store_hold === String(endedAt) && sub.pause_collection));
  // Every member's address is written down from the row itself, before any
  // budget or call, so one that is past the budget or that Stripe refused is
  // still told the store closes (lib/closing-buyers.ts); one with no address
  // is marked so, and counted as not told.
  const marks = todo.map((sub) => {
    const email = memberEmail(sub);
    return email ? ["HSET", workKey(folder), `m:${sub.id as string}`, email] : ["HSETNX", workKey(folder), `m:${sub.id as string}`, NO_ADDRESS];
  });
  if (marks.length) await redisPipeline(marks);
  return inTurn(todo, until, async (sub) => {
    const id = sub.id as string;
    try {
      const done = await holdOne(account, folder, sub, endedAt);
      await redisPipeline(done === "held" ? [["HDEL", workKey(folder), `f:${id}`, `o:${id}`]] : [["HSET", workKey(folder), `o:${id}`, "1"], ["HDEL", workKey(folder), `f:${id}`]]);
      if (done === "over") console.error("plan-closing: a member past the closing's call budget was not held; it ends on the closing day");
    } catch (error) {
      await redisPipeline([["HSET", workKey(folder), `f:${id}`, "1"]]);
      console.error("holding a member's charges after the plan ended failed; tried again tomorrow", error);
    }
  });
}

/**
 * One run of the hold for a plan that ended at `endedAt` (ms): the next pages
 * of the store's memberships. `done` once every page was read; members that
 * could not be held are tried again by retryHolds and counted, never a
 * reason to wait.
 */
export async function holdCharges(store: Store, endedAt: number, until: number): Promise<{ done: boolean; failed: number; over: number }> {
  const folder = await storeFolder(storeRef(store));
  const account = store.stripeAccountId;
  let done = true;
  if (account) done = await eachSold(store, folder, "hc", until, (rows) => holdRows(account, folder, rows, endedAt, until));
  await redisPipeline([["ZADD", HELD_INDEX, endedAt, storeRef(store)]]);
  return { done, ...(await holdCounts(folder)) };
}

/** The members not held yet, tried again: read one by one, then held. */
export async function retryHolds(store: Store, endedAt: number, until: number): Promise<{ failed: number; over: number }> {
  const folder = await storeFolder(storeRef(store));
  const account = store.stripeAccountId;
  if (!account) return holdCounts(folder);
  // Never "nobody left to try again" from a reply that said nothing: it throws, and the next run reads it again.
  const ids = (await stringsOf(["HKEYS", workKey(folder)], "the members a closing has not held yet (HKEYS)")).filter((k) => k.startsWith("f:")).map((k) => k.slice(2)).filter((id) => SUB_ID.test(id));
  await inTurn(ids, until, async (id) => {
    try {
      if (!(await takeCalls(folder, 1))) {
        await redisPipeline([["HSET", workKey(folder), `o:${id}`, "1"], ["HDEL", workKey(folder), `f:${id}`]]);
        return;
      }
      const sub = (await onAccount("GET", account, `/subscriptions/${encodeURIComponent(id)}?expand[]=customer`)) as Row;
      // Another subscription's reply, or one with no id: nothing is known of this member. It stays to be tried again
      // tomorrow (its call spent, as for any failed read), never dropped and never another subscription held in its place.
      if (!isOwnReply(sub, id)) throw new Error("Stripe answered for another subscription");
      if (!chargeable(sub) || (sub.metadata?.store_hold === String(endedAt) && sub.pause_collection)) {
        await redisPipeline([["HDEL", workKey(folder), `f:${id}`]]);
        return;
      }
      await holdRows(account, folder, [sub], endedAt, until);
    } catch (error) {
      console.error("holding a member's charges failed again; tried again tomorrow", error);
    }
  });
  return holdCounts(folder);
}

/**
 * One draft its member's hold kept, let go on as it was. Refused, it is read: a draft that is not there any more, or
 * one already finalized, paid or voided, waits for nothing of ours. Anything else throws, and it is tried again.
 */
async function draftBack(account: string, draft: string, key?: string): Promise<void> {
  const path = `/invoices/${encodeURIComponent(draft)}`;
  try {
    await onAccount("POST", account, path, new URLSearchParams({ auto_advance: "true", "metadata[closing_draft]": "" }), undefined, key);
  } catch (error) {
    if (!(error instanceof StripeError)) throw error;
    if (error.code === "resource_missing") return;
    const now: unknown = await onAccount("GET", account, path);
    if (!isOwnReply(now, draft) || !PAST_DRAFT.has(String((now as { status?: unknown }).status))) throw error;
  }
}

/** Puts drafts in their line, each due in DRAFT_AGAIN_MS; one there already keeps its day. An answer that is no count throws. */
async function lineDrafts(members: string[]): Promise<void> {
  if (!members.length) return;
  const [lined] = repliesFor(await redisPipeline([["ZADD", DRAFTS_LINE, "NX", ...members.flatMap((member) => [Date.now() + DRAFT_AGAIN_MS, member])]]), 1) ?? [];
  if (countOf(lined) === null) throw new UnknownReplyError("the drafts a closing's hold kept, put in their line (ZADD)");
}

/** Lets every held member of the store go again, as they were. `done` when every one was reached. */
export async function releaseHolds(store: Store, until: number, nowSeconds = Math.floor(Date.now() / 1000)): Promise<{ done: boolean; released: number; failed: number }> {
  const out = { done: true, released: 0, failed: 0 };
  const account = store.stripeAccountId;
  if (!account) return out;
  const folder = await storeFolder(storeRef(store));
  const stuck = new Set<string>();
  // Each held member's release was taken from the budget with its hold (STRIPE_CALLS_PER_MEMBER): it is never refused for want of it.
  const reached = await eachSold(store, folder, "rc", until, async (rows) => {
    const todo = rows.filter((sub) => typeof sub.id === "string" && SUB_ID.test(sub.id) && Boolean(sub.metadata?.store_hold) && chargeable(sub));
    let failed = 0;
    const all = await inTurn(todo, until, async (sub) => {
      const id = sub.id as string;
      const hold = sub.metadata?.store_hold as string;
      try {
        // The drafts its hold kept, read before it is let go: a reply that is neither their list nor a confirmed absent
        // field (null) is unknown (rule 24) and keeps the member held, never counted released with its drafts left behind
        // nor its record of them deleted.
        const replies = repliesFor(await redisPipeline([["HGET", workKey(folder), `d:${id}`]]), 1);
        const kept = replies ? replies[0] : undefined;
        if (kept !== null && (typeof kept !== "string" || !kept.split(",").every((d) => INVOICE_ID.test(d)))) throw new UnknownReplyError("the drafts a closing's hold kept (HGET)");
        const drafts = typeof kept === "string" ? kept.split(",").map((draft) => ({ draft, member: `${account}|${id}|${hold}|${draft}` })) : [];
        // Each draft is put in the drafts' own line before its member is let go (#4394): from then on nothing at Stripe
        // says that this member was held, and a draft whose write failed would stay a draft for good.
        await lineDrafts(drafts.map(({ member }) => member));
        await onAccount("POST", account, `/subscriptions/${encodeURIComponent(id)}`, releaseBody(sub, nowSeconds), undefined, `closing-release:${id}:${hold}`);
        out.released += 1;
        // Its drafts are in their line: what is still written here at the end is of members no hold reached.
        if (drafts.length) await redisPipeline([["HDEL", workKey(folder), `d:${id}`]]).catch((error: unknown) => console.error("a released member's drafts stay written down; they are lined again", error));
        // The drafts its hold kept as drafts go on as they were (their calls were taken with the hold); voided invoices
        // do not come back. One that fails holds nothing else: it is tried again from its line (draftsBack).
        for (const { draft, member } of drafts) {
          try {
            await draftBack(account, draft, `closing-draft-back:${draft}:${hold}`);
            await redisPipeline([["ZREM", DRAFTS_LINE, member]]);
          } catch (error) {
            console.error("a draft a closing's hold kept did not go on; tried again tomorrow", error);
          }
        }
      } catch (error) {
        failed += 1;
        stuck.add(id);
        console.error("letting a held member's charges go again failed; tried again tomorrow", error);
      }
    });
    out.failed += failed;
    // A page with a member not let go is read again the next day: its cursor does not move past it.
    return all && failed === 0;
  });
  out.done = reached && out.failed === 0;
  // A member whose drafts were kept and whose own hold then failed carries no mark at Stripe, so nothing above saw it:
  // its drafts go on from their line. Before the store is done, whose record of them is deleted next (forgetHeld), and
  // also while another member's release fails: these wait for nobody. One of a member not read yet waits in the line,
  // held, until its release (draftsBack); one whose release failed keeps its record, read again with it.
  if (out.done || stuck.size) {
    const work = await stringsOf(["HGETALL", workKey(folder)], "the drafts a closing kept (HGETALL)", true);
    const fields = new Map(work.flatMap((field, at) => (at % 2 === 0 ? [[field, work[at + 1]] as const] : [])));
    // The days a draft is tried count from the plan's end; from now when that is not written down.
    const of = fields.get("of") ?? String(Date.now());
    const left = [...fields].filter(([field]) => field.startsWith("d:") && !stuck.has(field.slice(2)));
    await lineDrafts(left.flatMap(([field, drafts]) => drafts.split(",").map((draft) => `${account}|${field.slice(2)}|${of}|${draft}`)));
    if (left.length) await redisPipeline([["HDEL", workKey(folder), ...left.map(([field]) => field)]]).catch((error: unknown) => console.error("drafts in their line stay written down too; they are lined again", error));
  }
  return out;
}

/**
 * The daily try of the drafts still to go on after their members were let go (DRAFTS_LINE), at most DRAFTS_PER_RUN, the
 * longest due first. It needs no store: one that runs again is free as soon as its members are, to move or to go.
 * A member that has left is never charged by a draft: it stays the draft it is, for the creator to send or delete on
 * Stripe, and so does one that did not go on in DRAFT_TRY_DAYS. One of a member held (its release failed, or the plan
 * ended again) waits: its hold keeps it.
 */
export async function draftsBack(until: number, now = Date.now()): Promise<{ on: number; left: number }> {
  const out = { on: 0, left: 0 };
  if (!isRedisConfigured()) return out;
  const due = await stringsOf(["ZRANGEBYSCORE", DRAFTS_LINE, "-inf", now, "LIMIT", 0, DRAFTS_PER_RUN], "the drafts still to go on (ZRANGEBYSCORE)");
  await inTurn(due, until, async (member) => {
    const [account = "", id = "", hold = "", draft = ""] = member.split("|");
    let settled = false;
    try {
      const sub = await onAccount("GET", account, `/subscriptions/${encodeURIComponent(id)}`).catch((error: unknown) => {
        if (error instanceof StripeError && error.code === "resource_missing") return null;
        throw error;
      });
      if (sub && !isOwnReply(sub, id)) throw new Error("Stripe answered for another subscription");
      const left = !sub || !chargeable(sub as Row);
      if (!left && !(sub as Row).metadata?.store_hold) {
        await draftBack(account, draft);
        out.on += 1;
        settled = true;
      } else settled = left;
    } catch (error) {
      console.error("a draft a closing's hold kept did not go on; tried again tomorrow", error);
    }
    if (!settled && !(now - Number(hold) <= DRAFT_TRY_DAYS * 86_400_000)) {
      settled = true;
      console.error(`a draft a closing's hold kept did not go on in ${DRAFT_TRY_DAYS} days; left a draft on the creator's account`, account, draft);
    }
    if (!settled) out.left += 1;
    await redisPipeline([settled ? ["ZREM", DRAFTS_LINE, member] : ["ZADD", DRAFTS_LINE, now + DRAFT_AGAIN_MS, member]]);
  });
  return out;
}

/** One written-down payment, with every field the refunds and the notices read; null for anything else. */
function paidRowOf(text: string): PaidPeriod | null {
  let row: unknown;
  try {
    row = JSON.parse(text);
  } catch {
    return null;
  }
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const r = row as Record<string, unknown>;
  // Money and times are whole smallest units and whole seconds, as paidPeriodOf and savePaidPeriod write them (rule 24:
  // an amount that does not read is unknown, never 0 or "owed nothing"; Claude 1 cloud's MEDIUM on #4454).
  const whole = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
  const amount = (v: unknown) => v === undefined || (whole(v) && v >= 0);
  if (typeof r.inv !== "string" || !INVOICE_ID.test(r.inv) || typeof r.e !== "string") return null;
  if (!whole(r.amt) || r.amt <= 0 || typeof r.cur !== "string" || !/^[a-z]{3}$/.test(r.cur)) return null;
  if (!whole(r.ps) || !whole(r.pe) || r.pe <= r.ps) return null;
  if ((r.tot !== undefined && (!whole(r.tot) || r.tot <= 0)) || !amount(r.back) || !amount(r.want)) return null;
  if (r.pi !== undefined && (typeof r.pi !== "string" || !INTENT_ID.test(r.pi))) return null;
  if (r.r !== undefined && !PAID_OUTCOMES.has(r.r as string)) return null;
  if ((r.f !== undefined && r.f !== 1) || (r.m !== undefined && r.m !== 1)) return null;
  return row as PaidPeriod;
}

/**
 * The members' last payments a store has written down, by subscription, read
 * exactly (issue #4310, CX-123 rule 24): a reply that is not a list of
 * subscription/row strings, or a row that does not read with its fields,
 * throws UnknownReplyError. It is never "no members" or a member left out:
 * the closing would then write its refunds done and delete this list, the
 * only record of what each member paid for past the closing day. Its callers
 * hold the closing and try again the next day.
 */
export async function paidPeriods(store: Store): Promise<Map<string, PaidPeriod>> {
  const out = new Map<string, PaidPeriod>();
  if (!isRedisConfigured()) return out;
  const what = "a closing's members' payments (HGETALL)";
  const replies = repliesFor(await redisPipeline([["HGETALL", paidKey(await storeFolder(storeRef(store)))]]), 1);
  const flat = replies ? stringList(replies[0]) : null;
  if (!flat || flat.length % 2 !== 0) throw new UnknownReplyError(what);
  for (let i = 0; i < flat.length; i += 2) {
    const row = paidRowOf(flat[i + 1]);
    // A hash names each field once: a subscription named twice is not the hash asked for, never a payment overwritten
    // by the other (Codex T on #4454): unknown, so the closing stays held and is read again.
    if (!SUB_ID.test(flat[i]) || !row || out.has(flat[i])) throw new UnknownReplyError(what);
    out.set(flat[i], row);
  }
  return out;
}

/** Writes back what became of one member's refund. */
export async function savePaidPeriod(store: Store, sub: string, row: PaidPeriod): Promise<void> {
  await redisPipeline([["HSET", paidKey(await storeFolder(storeRef(store))), sub, JSON.stringify(row)]]);
}

/** Once the store is closed or runs again: its written-down payments are deleted, and it leaves the line. */
export async function forgetHeld(store: Store, folder: string): Promise<void> {
  await redisPipeline([["DEL", paidKey(folder), workKey(folder)], ["ZREM", HELD_INDEX, storeRef(store)]]);
  await forgetCredit(folder);
}

export type Released = { key: string; state: "released" | "held" | "closing" | "gone" };

/**
 * The daily walk of the stores whose members are held: a store whose plan
 * runs again (or ended again, on another day) has every member let go, its
 * buyers told it stays (`staysOpen`, lib/closing-buyers.ts), and leaves the
 * line. Bounded by `deadline`; what is not reached is the next day's.
 */
export async function releaseRestarted(deadline: number, staysOpen: (store: Store, until: number) => Promise<boolean>, now = Date.now()): Promise<Released[]> {
  if (!isRedisConfigured()) return [];
  const out: Released[] = [];
  const flat: string[] = [];
  // The whole line is read exactly before any store in it is acted on (rule 24): a page that is not members and
  // scores is unknown, never "nobody is held" nor a page cut short; nothing is let go today and the line stays as it is.
  try {
    for (let from = 0; from < 100_000; from += 500) {
      const page = await stringsOf(["ZRANGEBYSCORE", HELD_INDEX, "-inf", "+inf", "WITHSCORES", "LIMIT", from, 500], "the line of held stores (ZRANGEBYSCORE)", true);
      // A score that is not the end of a plan is unknown, never "it ended on another day" (which would let a store still closing go).
      for (let i = 1; i < page.length; i += 2) if (positiveScore(page[i]) === null) throw new UnknownReplyError("the line of held stores (ZRANGEBYSCORE)");
      flat.push(...page);
      if (page.length < 1000) break;
    }
  } catch (error) {
    console.error("plan-closing: the line of held stores could not be read; no store is let go today", error);
    return out;
  }
  for (let i = 0; i + 1 < flat.length; i += 2) {
    if (Date.now() > deadline) break;
    const key = flat[i];
    const endedAt = Number(flat[i + 1]);
    // Only a record Redis says is not there (nil) is gone. One that does not read (a failed request, a record that
    // does not parse, or one under that key for another owner) is unknown (rule 24): the store stays in the line, its
    // members held and its address kept (closingUnderway, lib/store.ts), and is read again the next day.
    let store: Store | null;
    try {
      store = await storeForRefExact(key);
    } catch (error) {
      console.error("a held store's record could not be read; it stays held and is read again tomorrow", error);
      out.push({ key, state: "held" });
      continue;
    }
    if (!store) {
      await redisPipeline([["ZREM", HELD_INDEX, key]]);
      out.push({ key, state: "gone" });
      continue;
    }
    const stillClosing = standingOf(store, now / 1000) === "ended" && Date.parse(store.planEndedAt) === endedAt;
    if (stillClosing) {
      out.push({ key, state: "closing" });
      continue;
    }
    try {
      const done = await releaseHolds(store, deadline, Math.floor(now / 1000));
      const told = done.done ? await staysOpen(store, deadline) : false;
      if (!done.done || !told) {
        out.push({ key, state: "held" });
        continue;
      }
      await forgetHeld(store, await storeFolder(storeRef(store)));
      out.push({ key, state: "released" });
    } catch (error) {
      console.error("letting a restarted store's members go again failed; tried again tomorrow", error);
      out.push({ key, state: "held" });
    }
  }
  return out;
}

/**
 * While the store is closing: the last payment kept for each of a person's
 * memberships, to give back the time they paid for, for the copy of their
 * data (619 [SZ3], lib/person-copy.ts). Only reads.
 */
export async function heldPaymentsOf(store: Store, email: string): Promise<(PaidPeriod & { subscription: string })[]> {
  if (!isRedisConfigured()) return [];
  const address = email.trim().toLowerCase();
  // Throws when it cannot be read (rule 24): the person's copy is then not made, never made without their payment.
  const rows = await paidRows(await storeFolder(storeRef(store)), false);
  return rows.filter(([, row]) => typeof row.e === "string" && row.e.trim().toLowerCase() === address).map(([subscription, row]) => ({ ...row, subscription }));
}
