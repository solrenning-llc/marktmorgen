/**
 * The one email that asks a buyer for a review, some days after they bought.
 *
 * Off for every store until its creator switches it on in the studio and
 * picks when it goes: 3 to 30 days after buying. It is email from the
 * creator to people, so it goes through the same sender and the same rules
 * as their other email (lib/mail.ts): Pro, a postal address in the footer,
 * the store's monthly allowance counted before it is sent, and a one-click
 * way to stop it (an unsubscribe link and the header that lets a mail app
 * offer the same), which keeps that address from being asked again by that
 * store. An address that left the creator's list is not asked either.
 *
 * What it will not do: ask twice about one order, ask about an order that
 * was refunded or has been reviewed already, or offer anything in return
 * for a review. The one exception to "once" is the creator's choice of one
 * reminder (636 [GL4](a)), 3 to 14 days after it, sent only when the order
 * is still not refunded, the buyer still may be written to and something in
 * it is still not reviewed; the first email says it will come, and the
 * reminder says it is the last. It asks for an honest one and says the review will show as
 * a verified purchase under a name the buyer chooses.
 *
 * Orders are put on the list when their purchase is confirmed
 * (lib/review-ask.ts). The five-minute job takes what is due, at most fifty
 * a run, and reads each order from Stripe again before writing, so a refund
 * made in the meantime is honoured. The delay is read when the email is due:
 * a creator who makes it longer moves the orders still waiting; one who
 * makes it shorter sends those at the old time.
 *
 *   nl:rev:ask:sent:<reference>    that order was asked ("sent:<seconds>", the time the first went out;
 *                                  "sent" alone before that time was kept), and reminded ("again"), 120 days
 *   nl:rev:ask:sent:<reference>:again   a run's claim on that order's one reminder, stretched to 120 days
 *                                  when the reminder goes and kept, so a reminder is never sent twice; a
 *                                  second mark an order with a reminder holds, priced beside the first
 *   nl:rev:off:<statsId>:<hash>    that address pressed stop, kept for good
 *   nl:rev:stop:<token>            who a stop link belongs to, 400 days
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import { deriveKey } from "@/lib/secret-box";
import { normaliseEmail } from "@/lib/auth";
import { type BatchMessage, sendBatch } from "@/lib/email";
import { stopTags } from "@/lib/mail-health-rules";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { repliesFor } from "@/lib/redis-reply";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { holdLock } from "@/lib/redis-lock";
import { canWrite, fromLine, mailDay, release, render, reserve } from "@/lib/mail";
import { leadsKey, parseContact } from "@/lib/contacts";
import { storeBase } from "@/lib/purchase-email";
import { SITE_URL } from "@/lib/site-url";
import { ASK_DUE_KEY, type AskEntry, againDueAt, dueAt, readAskMember } from "@/lib/review-ask";
import { mintReviewLink, provePurchase } from "@/lib/review-proof";
import { readReview, reviewId } from "@/lib/reviews";
import { REVIEW_SITES, parseReviewElsewhere } from "@/lib/review-elsewhere";
import { type Store, storeForHandle, withList } from "@/lib/store";
import { storeOrGone } from "@/lib/store-gone";
import { speech } from "@/lib/buyer-words";
import { givingWords } from "@/lib/buyer-words/giving";
import { noteForErasure } from "@/lib/erasure-index";
import { grantUnlessErased, orderWrite } from "@/lib/order-data";
// Kept apart from the reply helpers imported above by other work, so the two never collide by name.
import * as exactReply from "@/lib/redis-reply";
import { suppressedAmong, suppressedCommand } from "@/lib/suppression";

/** Orders looked at in one run of the job. */
export const MAX_ASKS_PER_RUN = 50;
/** An email this late after it was due is not sent at all: it would read like a mistake. */
export const LATE_SECONDS = 14 * 86_400;
/** How long a waiting order waits before it is looked at again. */
const RETRY_SECONDS = { plan: 6 * 3600, stripe: 3600, sender: 1800 };
const SENT_MARK_SECONDS = 120 * 86_400;
/**
 * How long a run's claim on an order lasts before it is sent (Codex T on #4360): a claim is written this short and
 * stretched to SENT_MARK_SECONDS, confirmed, only just before its batch goes. A run that stops, or fails to let go of a
 * claim it took, leaves a claim that lapses on its own, so the order is asked again, never dropped by a stuck mark; a
 * claim found stretched may have gone, and is never sent again.
 */
const CLAIM_SECONDS = 3600;
const STOP_LINK_SECONDS = 400 * 86_400;
export const REVIEW_STOP = /^[0-9a-f]{40}$/;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const sentKey = (reference: string) => `nl:rev:ask:sent:${reference}`;
/** A run's claim on an order's one reminder (CLAIM_SECONDS, stretched before it goes), kept beside its first's mark. */
const againKey = (reference: string) => `${sentKey(reference)}:again`;
/** That address's stop on review requests, for the person's copy to read (lib/person-copy.ts). */
export const reviewStopMarkKey = (statsId: string, email: string) => offKey(statsId, email);
const offKey = (statsId: string, email: string) => `nl:rev:off:${statsId}:${sha(`nimbus-review-off:${normaliseEmail(email)}`).slice(0, 32)}`;
const stopKey = (token: string) => `nl:rev:stop:${token}`;

/**
 * One stop link for each address a store writes to (since 18 October 2026),
 * the same in every email: so what the links keep is one record a buyer,
 * counted in the store's room when it is first made (lib/order-data.ts),
 * not one an email. Signed with a key of our own, so nobody can make the
 * link of an address; where no key is set, a new one each time, as before.
 */
function stopToken(statsId: string, email: string): string {
  const key = deriveKey("review-stop");
  return key ? createHmac("sha256", key).update(`${statsId}|${normaliseEmail(email)}`).digest("hex").slice(0, 40) : randomBytes(20).toString("hex");
}

/** The request's stop link, or null when the address was deleted from the store meanwhile: nothing is kept, and nothing may be sent. */
async function stopLink(store: Store & { listId: string }, email: string): Promise<string | null> {
  const token = stopToken(store.statsId ?? "", email);
  const grant = { s: store.statsId, e: normaliseEmail(email), h: store.handle, n: store.mail?.fromName || store.name };
  // The link itself is counted in the store's room at what it really adds,
  // once an address (lib/order-data.ts); the note that finds it again for an
  // erasure is bounded on its own (lib/erasure-index.ts). The note goes first and is confirmed, and the link is written
  // only while the address is not deleted from the store, in one step (#4464): a deletion that finished in between
  // leaves no link with the address in it that nothing would find again.
  const notes = noteForErasure(store.statsId, email, stopKey(token));
  const noted = exactReply.repliesFor(notes.length ? await redisPipeline(notes) : [], notes.length);
  if (!noted || noted.some((reply) => exactReply.countOf(reply) === null)) throw new exactReply.UnknownReplyError("the erasure note of a review request's stop link");
  return (await grantUnlessErased(store, email, ["SET", stopKey(token), JSON.stringify(grant), "EX", STOP_LINK_SECONDS])) ? token : null;
}

type StopGrant = { s: string; e: string; n?: unknown; h?: unknown };

/**
 * A stop link's grant, read from its GET reply only in its exact shape
 * (CX-123 rule 24, as lib/checkout-recovery.ts reads a reminder's): one
 * reply, text or nothing. Nothing, or text that is not a grant, is a link we
 * do not know (null); any other reply is unknown and throws, never "no such
 * link".
 */
function stopGrantOf(replies: unknown): StopGrant | null {
  const reply = exactReply.repliesFor(replies, 1);
  if (!reply || (reply[0] !== null && typeof reply[0] !== "string")) throw new exactReply.UnknownReplyError("a review stop link");
  const raw = reply[0];
  if (!raw) return null;
  try {
    const grant = JSON.parse(raw) as unknown;
    if (!grant || typeof grant !== "object") return null;
    const { s, e, n, h } = grant as { s?: unknown; e?: unknown; n?: unknown; h?: unknown };
    return typeof s === "string" && typeof e === "string" && s && e ? { s, e, n, h } : null;
  } catch {
    return null;
  }
}

/** Who a stop link belongs to, without acting on it. Throws when Redis answers in an unknown shape. */
export async function readReviewStop(token: string): Promise<{ email: string; storeName: string; stopped: boolean; handle: string } | null> {
  if (!REVIEW_STOP.test(token) || !isRedisConfigured()) return null;
  const grant = stopGrantOf(await redisPipeline([["GET", stopKey(token)]]));
  if (!grant) return null;
  // The stop mark is there (1) or not (0); anything else is unknown, never "not stopped".
  const off = exactReply.repliesFor(await redisPipeline([["EXISTS", offKey(grant.s, grant.e)]]), 1);
  const count = off ? exactReply.countOf(off[0]) : null;
  if (count !== 0 && count !== 1) throw new exactReply.UnknownReplyError("a review stop mark");
  // The store's handle, so the page can speak the store's language.
  const handle = typeof grant.h === "string" ? grant.h : "";
  return { email: grant.e, storeName: typeof grant.n === "string" ? grant.n : "", stopped: count === 1, handle };
}

/**
 * Stops every review request from that store to that address, for good.
 * Safe to press twice. True only when the stop mark's write answered "OK";
 * a reply of any other shape, or a write that failed, throws, never
 * "stopped" and never "no such link" (CX-123 rule 24).
 */
export async function stopReviewRequests(token: string): Promise<boolean> {
  if (!REVIEW_STOP.test(token) || !isRedisConfigured()) return false;
  const grant = stopGrantOf(await redisPipeline([["GET", stopKey(token)]]));
  if (!grant) return false;
  // Kept for good, so counted in the store's room at what it adds (lib/order-data.ts).
  const store = typeof grant.h === "string" && grant.h ? await storeForHandle(grant.h).catch(() => null) : null;
  const written = exactReply.repliesFor(
    await orderWrite(store && store.statsId === grant.s ? store : { statsId: grant.s }, [["SET", offKey(grant.s, grant.e), new Date().toISOString()]]),
    1,
  );
  if (!written || written[0] !== "OK") throw new exactReply.UnknownReplyError("a review stop mark");
  return true;
}

/** The words of the email, for one order and the products in it not reviewed yet, in the store's language. `stage` "again" is the one reminder. */
export function requestText(store: Store, titles: string[], paidAt: number, link: string, stage: "first" | "again" = "first"): { subject: string; body: string } {
  const name = store.mail?.fromName || store.name;
  const g = givingWords(store.language);
  const what = titles.length === 1 ? titles[0] : g.listAnd(titles.slice(0, -1).join(", "), titles[titles.length - 1]);
  // The creator's public review page, the same in every request (lib/review-elsewhere.ts): read again here, never trusted as stored.
  const elsewhere = parseReviewElsewhere(store.reviewAsk.elsewhere?.url);
  return {
    subject: (stage === "again" ? g.againSubject(titles[0]) : g.askSubject(titles[0])).slice(0, 150),
    body: [
      (stage === "again" ? g.againLead : g.askLead)(what, name, speech(store).date(paidAt * 1000)),
      "",
      g.askHow,
      link,
      ...(elsewhere ? ["", g.askElsewhere(name, REVIEW_SITES[elsewhere.site].name), elsewhere.url] : []),
      "",
      g.askShows(name),
      "",
      stage === "again" ? g.againOnly : store.reviewAsk.again ? g.askOneMore(store.reviewAsk.again) : g.askOnly,
    ].join("\n"),
  };
}

export type AskCounts = { sent: number; dropped: number; waiting: number };

/**
 * Which email an order is due for, from its mark: the first when it has none,
 * the one reminder when the first was sent and the creator chose a reminder,
 * and nothing otherwise (being sent, reminded already, or no reminder).
 */
export function askStage(mark: unknown, again: number | undefined): "first" | "again" | null {
  if (mark === null || mark === undefined) return "first";
  return (mark === "sent" || firstSentAt(mark) > 0) && again ? "again" : null;
}

/**
 * When the first email of an order went out, from its mark ("sent:<seconds>");
 * 0 for a mark kept before that time was (plain "sent") or anything else.
 */
export function firstSentAt(mark: unknown): number {
  const found = typeof mark === "string" ? /^sent:(\d{1,12})$/.exec(mark) : null;
  return found ? Number(found[1]) : 0;
}

/**
 * When an order's email is due. The first: its delay after the purchase. The
 * reminder: its days after the first actually went out, as the first email
 * promises ("If you have not reviewed it N days from now"), and never before
 * its days after the first's due day; a first held back (the plan, Stripe,
 * the allowance or the sender) therefore never brings the reminder closer.
 */
export function askDueAt(stage: "first" | "again", mark: unknown, paidAt: number, ask: { days: number; again?: number }): number {
  if (stage === "first") return dueAt(paidAt, ask.days);
  const again = ask.again ?? 0;
  return Math.max(againDueAt(paidAt, ask.days, again), firstSentAt(mark) + again * 86_400);
}

/**
 * What is written once a batch went out: each order's mark ("sent" after the
 * first, "again" after the reminder), and, after a first, the order back on
 * the list at its reminder's time when there is one, or off it when not.
 */
export function afterSent(
  items: { reference: string; member: string; paidAt: number; stage: "first" | "again" }[],
  ask: { days: number; again?: number },
  sentAt: number,
): (string | number)[][] {
  const again = ask.again ?? 0;
  const firsts = items.filter((item) => item.stage === "first");
  const mark = `sent:${Math.floor(sentAt)}`;
  return [
    ...items.map((item) => ["SET", sentKey(item.reference), item.stage === "again" ? "again" : mark, "EX", SENT_MARK_SECONDS]),
    ...(again ? firsts.map((item) => ["ZADD", ASK_DUE_KEY, "XX", askDueAt("again", mark, item.paidAt, ask), item.member]) : []),
    ...(!again && firsts.length ? [["ZREM", ASK_DUE_KEY, ...firsts.map((item) => item.member)]] : []),
  ];
}

type Ready = { entry: AskEntry; member: string; email: string; message: BatchMessage; stage: "first" | "again"; claim: string };
/** Where a ready order's claim is kept: the first's mark, or its reminder's own claim. */
const claimKeyOf = (stage: "first" | "again", reference: string) => (stage === "first" ? sentKey(reference) : againKey(reference));


/**
 * Whether a stretch holdLock did not confirm landed all the same, its acknowledgement lost (Codex V on #4360): the
 * claim still this run's token on two reads around its TTL, and that TTL past a short claim (CLAIM_SECONDS) and no
 * longer than the stretch itself. Then the claim is this run's to send, once: let go it would not be (a release can be
 * lost too), and the next run would read the long mark as an email that may have gone and drop an order never sent.
 * Another run's token, a short claim or a reply not read exactly answer false, and nothing is sent on them. Read only
 * when the stretch did not confirm: three commands for each such claim.
 */
async function stretchLanded(key: string, claim: string): Promise<boolean> {
  const replies = repliesFor(await redisPipeline([["GET", key], ["TTL", key], ["GET", key]]).catch(() => null), 3);
  if (!replies) return false;
  const [before, ttl, after] = replies;
  return before === claim && after === claim && typeof ttl === "number" && Number.isSafeInteger(ttl) && ttl > CLAIM_SECONDS && ttl <= SENT_MARK_SECONDS;
}
/**
 * Sends the review requests that are due, until the deadline or fifty
 * orders, whichever comes first. Safe to run from two places: each order is
 * claimed before it is sent.
 */
export async function sendReviewRequests(
  load: (handle: string) => Promise<Store | null>,
  deadline: number,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<AskCounts> {
  const counts: AskCounts = { sent: 0, dropped: 0, waiting: 0 };
  if (!isRedisConfigured()) return counts;
  // Read exactly (rule 24): a reply of another shape is unknown, never "nothing due"; the cron reports it failed.
  const raw = repliesFor(await redisPipeline([["ZRANGEBYSCORE", ASK_DUE_KEY, 0, nowSeconds, "LIMIT", 0, MAX_ASKS_PER_RUN]]), 1)?.[0];
  if (!Array.isArray(raw) || !raw.every((m) => typeof m === "string")) throw new exactReply.UnknownReplyError("the review requests that are due");
  const members = raw as string[];
  const stores = new Map<string, (Store & { listId: string }) | null>();
  const groups = new Map<string, { store: Store; ready: Ready[] }>();
  const drop = async (member: string) => {
    counts.dropped += 1;
    await redisPipeline([["ZREM", ASK_DUE_KEY, member]]);
  };
  const later = async (member: string, at: number) => {
    counts.waiting += 1;
    await redisPipeline([["ZADD", ASK_DUE_KEY, "XX", at, member]]);
  };
  // What a claim's TTL says, read exactly (Codex X8, X5 and U on #4360). 0 to CLAIM_SECONDS: a short claim still alive
  // (Redis rounds TTL to seconds, so its last fraction reads 0), and the order waits for it, never dropped while the run
  // that holds it can still finish without sending. Longer, or no expiry (-1): stretched just before a batch went, so
  // the email may have gone, and it is done. Gone (-2) or anything else: left in line for the next run.
  const byClaimTtl = async (member: string, ttl: unknown, firstHasReminder = false) => {
    if (typeof ttl !== "number" || !Number.isSafeInteger(ttl)) return;
    // The first sender still needs this same member for its ZADD XX. Give a recent stretch time to finish
    // without deleting either an in-flight first or the reminder it just scheduled. Older stretches still clear.
    if (firstHasReminder && ttl > SENT_MARK_SECONDS - CLAIM_SECONDS && ttl <= SENT_MARK_SECONDS) return;
    if (ttl > CLAIM_SECONDS || ttl === -1) await drop(member);
    else if (ttl >= 0) await later(member, nowSeconds + ttl + 1);
  };

  for (const member of members) {
    if (Date.now() >= deadline) break;
    // What this run took for the order before it is sent: a first's "sending:" mark, or a reminder taken off the
    // list. A throw before the email is ready (a Redis read, the review link, the stop link) undoes it below, so the
    // order is asked again by the next run, never dropped by its own stuck mark (webhooks/cron audit, Claude 1,
    // 12/11/2026).
    let held: { key: string; claim: string } | null = null;
    try {
    const entry = readAskMember(member);
    if (!entry) {
      await drop(member);
      continue;
    }
    // Only an exact nil (or a released name) at the store's address is "no store" (CX-123 rule 24, lib/store-gone.ts). A
    // read that threw or answered in another shape is not known: the order waits, as it does when Stripe cannot be read,
    // and the failure is not kept for the run, so the store's other orders are read again.
    if (!stores.has(entry.handle)) {
      const loaded = await storeOrGone(load, entry.handle).then(
        async (found) => ({ found: found?.reviewAsk.days ? await withList(found) : null }),
        (error: unknown) => {
          console.error("reading a store for a review request failed", error);
          return null;
        },
      );
      if (!loaded) {
        await later(member, nowSeconds + RETRY_SECONDS.stripe);
        continue;
      }
      stores.set(entry.handle, loaded.found);
    }
    const store = stores.get(entry.handle) ?? null;
    if (!store || store.statsId !== entry.statsId || !store.reviewAsk.days) {
      await drop(member);
      continue;
    }
    // Asked already: only the one reminder may follow, when the creator chose it; anything else is done.
    // Read exactly (CX-123 rule 24, L9): one reply, nil or text. Anything else is unknown and waits, never "not asked".
    const read = repliesFor(await redisPipeline([["GET", sentKey(entry.reference)], ["TTL", sentKey(entry.reference)]]), 2);
    if (!read || (read[0] !== null && typeof read[0] !== "string") || typeof read[1] !== "number") continue;
    const mark = read[0];
    // A first being sent, or a claim a run could not let go of (Codex T on #4360): still short, it lapses on its own
    // and the order waits for it; stretched (taken just before a batch went), the email may have gone and it is done.
    if (typeof mark === "string" && mark.startsWith("sending:")) {
      await byClaimTtl(member, read[1], Boolean(store.reviewAsk.again));
      continue;
    }
    const stage = askStage(mark, store.reviewAsk.again);
    if (!stage) {
      await drop(member);
      continue;
    }
    const due = askDueAt(stage, mark, entry.paidAt, store.reviewAsk);
    if (due > nowSeconds) {
      await later(member, due);
      continue;
    }
    if (nowSeconds - due > LATE_SECONDS) {
      await drop(member);
      continue;
    }
    if (!canWrite(store)) {
      await later(member, nowSeconds + RETRY_SECONDS.plan);
      continue;
    }
    const proof = await provePurchase(store, entry.reference);
    if (proof.state === "error") {
      await later(member, nowSeconds + RETRY_SECONDS.stripe);
      continue;
    }
    if (proof.state !== "ok" || proof.proof.refunded) {
      await drop(member);
      continue;
    }
    const email = proof.proof.email;
    const checks = await redisPipeline([
      ["EXISTS", offKey(entry.statsId, email)],
      store.listId ? ["HGET", leadsKey(store.listId), normaliseEmail(email)] : ["EXISTS", "nl:none"],
      suppressedCommand(store.listId, email),
    ]).catch(() => null);
    const recipient = reviewRecipientState(checks, Boolean(store.listId));
    if (recipient === "unknown") {
      await later(member, nowSeconds + RETRY_SECONDS.stripe);
      continue;
    }
    // Nobody who pressed stop, left the list, or was deleted from the store (lib/suppression.ts).
    if (recipient === "stopped") {
      await drop(member);
      continue;
    }
    const open = [];
    for (const product of proof.proof.products) {
      if (!(await readReview(entry.statsId, product.id, reviewId(entry.statsId, product.id, email)))) open.push(product);
    }
    if (open.length === 0) {
      await drop(member);
      continue;
    }
    // Claimed before anything is sent, so two runs never send one email twice: the first by its mark,
    // the reminder by taking the order off the list (only one run takes it).
    // Ours only on OK or our own value read back (lib/claim-mark.ts); its value still reads as "being sent" to
    // askStage. Taken by another run: dropped as before. Not known: let go if ours, left for the next run, nothing sent.
    const claim = stage === "first" ? `sending:${claimValue()}` : undefined;
    if (claim) {
      const claimed = await claimMark(sentKey(entry.reference), CLAIM_SECONDS, claim);
      if (claimed === "taken") {
        // Another run's: it may still let go without sending (a failed preparation, a refused allowance), so the order
        // stays in line and waits for that claim, as a reminder's does (Codex X5 and U on #4360).
        await byClaimTtl(member, repliesFor(await redisPipeline([["TTL", sentKey(entry.reference)]]), 1)?.[0], Boolean(store.reviewAsk.again));
        continue;
      }
      if (claimed === "unknown") {
        // It may have landed, and its "sending:" value would make the next run drop the order (askStage) though
        // nothing was sent (Claude 5 on #2722). Nothing is sent on it, so it is let go if it still holds our own
        // value (never another run's), and the order, still due, is asked again by the next run.
        await releaseMark(sentKey(entry.reference), claim);
        continue;
      }
      held = { key: sentKey(entry.reference), claim };
    } else {
      // The reminder is claimed as the first is, and stays on the list until it is sent (Codex T on #4360): taking it
      // off before sending lost it whenever putting it back failed too.
      const mine = claimValue();
      const claimed = await claimMark(againKey(entry.reference), CLAIM_SECONDS, mine);
      if (claimed === "unknown") {
        await releaseMark(againKey(entry.reference), mine);
        continue;
      }
      if (claimed === "taken") {
        // Another run's, still short: it waits for that run; stretched, it may have gone, and is done.
        await byClaimTtl(member, repliesFor(await redisPipeline([["TTL", againKey(entry.reference)]]), 1)?.[0]);
        continue;
      }
      held = { key: againKey(entry.reference), claim: mine };
    }
    const claimNow = held.claim;
    const token = await mintReviewLink(store, entry.reference, email);
    const stop = token === null ? null : await stopLink(store, email);
    // Deleted from the store since the check above: dropped, as the check drops them.
    if (token === null || stop === null) {
      await releaseMark(held.key, held.claim);
      await drop(member);
      continue;
    }
    const fromName = store.mail?.fromName || store.name;
    const words = requestText(store, open.map((p) => p.title), entry.paidAt, `${storeBase(store)}/review?ask=${token}`, stage);
    const g = givingWords(store.language);
    const page = `${SITE_URL}/unsubscribe?v=${stop}`;
    const r = render(store, words.subject, words.body, null, {
      page,
      oneClick: `${SITE_URL}/api/mail/unsubscribe?v=${stop}`,
      why: g.askWhy(fromName),
      label: g.askStopLabel,
      after: g.askStopAfter(fromName),
      line: g.askStopLine(page),
      sent: g.sentWith,
      lang: speech(store).lang.locale,
    });
    const group = groups.get(entry.handle) ?? { store, ready: [] };
    group.ready.push({
      entry,
      member,
      email,
      stage,
      claim: claimNow,
      message: { from: fromLine(store), to: email, subject: r.subject, text: r.text, html: r.html, replyTo: store.email, headers: r.headers, tags: stopTags(store) },
    });
    groups.set(entry.handle, group);
    } catch (error) {
      console.error("preparing a review request failed; it is asked again by the next run", error);
      // Its own claim let go, still on the list; a release that fails leaves a claim that lapses in CLAIM_SECONDS.
      if (held) {
        await releaseMark(held.key, held.claim);
        counts.waiting += 1;
      }
    }
  }

  for (const { store, ready: prepared } of groups.values()) {
    // Undone when nothing was sent: this run's own claims are let go (releaseMark), never one another run holds now;
    // every order is still on the list, and waits there.
    const unclaim = async (items: Ready[], at: number | null) => {
      for (const item of items) await releaseMark(claimKeyOf(item.stage, item.entry.reference), item.claim);
      if (at !== null) for (const item of items) await later(item.member, at);
    };
    // A throw before the batch went (the reservation, the stretch, the sender, or the undo of a batch not sent) undoes
    // the group's claims, so the next run asks again; one after the batch went keeps them (it was sent). Two flags, not
    // one (Claude 7 on #4360): an undo that threw part-way is finished by the catch, a finished one never runs twice.
    let sent = false;
    let undone = false;
    let maybeSent = false;
    let ready: Ready[] = prepared;
    let unheld = 0;
    // A batch refused for good went nowhere: its whole share is owed back, and the finally gives it once, so a throw in
    // its clean-up (a ZREM in drop) never keeps the month counted for an email that never went (Codex G on #4360).
    let refusedOwed = 0;
    // Every give-back goes to the day the allowance was taken from (lib/mail.ts mailDay, #3928), never to a later one.
    const day = mailDay();
    try {
    // The allowance is reserved while every claim is still short (Codex G on #4360): a refusal here, or a stop
    // before the claims are stretched, leaves claims that lapse in CLAIM_SECONDS, so the order is asked again.
    const reserved = await reserve(store, prepared.length, false, day);
    if (reserved !== "ok") {
      await unclaim(prepared, nowSeconds + RETRY_SECONDS.plan);
      undone = true;
      continue;
    }
    // Who was deleted from the store while the batch was prepared is read once more (#4464): their order leaves the
    // list. Not known: nobody's email goes now, and they are asked again later. Read while the claims are still short,
    // so a claim that cannot be let go in the same outage lapses in CLAIM_SECONDS and never reads as sent. The share of
    // the allowance of an email that does not go is given back, as for a claim not stretched.
    const erased = await suppressedAmong(store.listId, prepared.map((item) => item.email)).catch(() => null);
    const standing = prepared.filter((item) => erased !== null && !erased.has(item.email));
    const left = prepared.filter((item) => !standing.includes(item));
    unheld += left.length;
    await unclaim(left, erased === null ? nowSeconds + RETRY_SECONDS.sender : null);
    // One that does not leave the list now is dropped by the next run, which finds its person deleted: a throw here
    // would stop the others' emails with their share of the month still counted.
    if (erased !== null) for (const item of left) await drop(item.member).catch(() => undefined);
    // Each claim stretched to SENT_MARK_SECONDS, confirmed, just before its batch goes (Codex T on #4360): from here
    // on the email may have gone, and a claim found stretched is never sent again. One not stretched (another run's
    // by now, or a reply not read) goes back to waiting, its own claim let go, and is not sent on this run; its share
    // of the allowance is given back once the batch is decided.
    ready = [];
    for (const item of standing) {
      const key = claimKeyOf(item.stage, item.entry.reference);
      if ((await holdLock({ key, token: item.claim, ttlSeconds: SENT_MARK_SECONDS }).catch(() => false)) || (await stretchLanded(key, item.claim))) {
        ready.push(item);
        continue;
      }
      unheld += 1;
      await releaseMark(key, item.claim);
      await later(item.member, nowSeconds + RETRY_SECONDS.sender).catch(() => undefined);
    }
    if (!ready.length) {
      undone = true;
      continue;
    }
    const outcome = await sendBatch(
      ready.map((item) => item.message),
      `review-ask:${sha(ready.map((item) => item.entry.reference).join(","))}`, { by: "monthly" },
    );
    if (outcome === "refused") {
      // Refused for good, so nothing went: its share is owed back from here, given once by the finally even when the
      // undo below throws (Codex G on #4360), and a give-back that throws leaves the undo done (Codex X2 on #4360).
      // The order leaves the list, as on main.
      refusedOwed = ready.length;
      await unclaim(ready, null);
      for (const item of ready) await drop(item.member);
      undone = true;
      continue;
    }
    if (outcome !== "sent") {
      // "retry" may also mean the provider took the batch and its answer was lost (lib/email.ts). The claims are let
      // go only once the give-back succeeded; when it throws they stay stretched, as on main, so the order is never
      // put in another batch under another key and sent twice (Codex X2 on #4360).
      maybeSent = true;
      await release(store, ready.length, day);
      maybeSent = false;
      await unclaim(ready, nowSeconds + RETRY_SECONDS.sender);
      undone = true;
      continue;
    }
    sent = true;
    counts.sent += ready.length;
    // After the first, the order waits on the list for its one reminder, when the creator chose one.
    await redisPipeline(afterSent(ready.map((item) => ({ reference: item.entry.reference, member: item.member, paidAt: item.entry.paidAt, stage: item.stage })), store.reviewAsk, nowSeconds));
    } catch (error) {
      console.error("sending a store's review requests failed", error);
      if (!sent && !undone && !maybeSent) await unclaim(ready, nowSeconds + RETRY_SECONDS.sender).catch(() => undefined);
    } finally {
      // Nothing went for the claims not stretched, nor for a batch refused for good: their share of the allowance is
      // given back once, best effort (a give-back that fails only leaves the month counted higher, never an email sent
      // past it).
      const owed = unheld + refusedOwed;
      if (owed > 0) await release(store, owed, day).catch((error) => console.error("giving back a review request's allowance failed", error));
    }
  }
  return counts;
}

/** A missing/malformed opt-out or erasure response never grants permission to send. */
function reviewRecipientState(checks: unknown, hasList: boolean): "unknown" | "stopped" | "open" {
  if (!Array.isArray(checks) || checks.length !== 3) return "unknown";
  for (let i = 0; i < 3; i++) if (!Object.hasOwn(checks, i)) return "unknown";
  const [off, raw, erased] = checks;
  if ((off !== 0 && off !== 1) || (erased !== 0 && erased !== 1)) return "unknown";
  let unsubscribed = false;
  if (hasList) {
    if (raw !== null) {
      if (typeof raw !== "string") return "unknown";
      try {
        const value: unknown = JSON.parse(raw);
        // Legacy contacts can omit unsub; a present value must be boolean.
        if (!value || typeof value !== "object" || Array.isArray(value) ||
            ("unsub" in value && typeof value.unsub !== "boolean")) return "unknown";
      } catch { return "unknown"; }
      const contact = parseContact(raw);
      if (!contact) return "unknown";
      unsubscribed = contact.unsub;
    }
  } else if (raw !== 0 && raw !== 1) return "unknown";
  return off === 1 || unsubscribed || erased === 1 ? "stopped" : "open";
}

