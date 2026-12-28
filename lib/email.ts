/**
 * The one place that sends email.
 *
 * Everything that needs to reach an inbox goes through here, so there is a
 * single answer to "is sending switched on?" and a single place that knows
 * who sends.
 *
 * There are two senders. Amazon SES is the cheaper by nine times (lib/ses.ts
 * has the prices and the date they were read), and is used whenever Amazon
 * says the account may write to the public. Resend is the one this site
 * started on. Fallback requires a reviewed account-wide paid budget for both
 * sent and received emails; missing proof reports unavailability. Durable
 * order work waits for SES above that fallback quota. An uncertain once-only claim
 * holds both senders and reports failure instead of risking a second send.
 *
 * Nobody chooses between them by hand. Which one sends is decided here, for
 * each email, from what Amazon last said.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import { currentResendFallbackProofIsMissing, guardedResendPost, type ResendTransportRuntime } from "@/lib/resend-fallback-transport";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { SUPPORT_EMAIL } from "@/lib/creator-research";
import { atSiteAddress, creatorDomain, domainOf } from "@/lib/mail-from";
import { countSesSent, isSesConfigured, notMaybeTaken, notYetTaken, sesBatch, sesBulkRoom, sesConfig, sesDown, sesReady, sesSend } from "@/lib/ses";
import { reservePaidResourceWindow } from "@/lib/contract-resource-window";
import { type AllowanceStore, giveAllowance, takeAllowance } from "@/lib/store-allowance";
import { allowanceWindow } from "@/lib/allowance-window";
import type { ShipmentMailDispatch } from "@/lib/shipment-mail-outbox";
import { DELETE_IF_SAME } from "@/lib/redis-lock";
import { UnknownReplyError, repliesFor } from "@/lib/redis-reply";
import { stopTags } from "@/lib/mail-health-rules";

/**
 * What an email is counted against (added 17 October 2026), said by every
 * call that sends one, so no email leaves without a figure that bounds it
 * (tests/plan-cost-registry.ts, EMAIL_SITES, holds each file to the meters
 * it may name):
 *
 *   company  from us to a creator about their own account or plan: sign-in,
 *            security, plan and usage notices, the scheduled reports. Bounded
 *            by the account and by the jobs' schedules: a company cost.
 *   order    one of an order's two emails (its confirmation, and that it
 *            shipped or was delivered), inside each order's cost.
 *   monthly  taken from the store's monthly emails before it is sent
 *            (lib/mail.ts reserve or takeFromMonth, or imports' own).
 *   store    taken here, before it goes, from the store's window: its emails
 *            ("email") or its buyers' access emails ("transactional")
 *            (lib/store-allowance-rules.ts). One that does not fit is not sent.
 *            `asked`: a confirmation to an address a visitor typed, which may
 *            use only part of the access emails (ASKED_SHARE_BPS), so a
 *            stranger cannot spend the links buyers are sent.
 */
export type EmailMeter =
  | { by: "company" }
  // A buyer's email paid inside its order's own cost. `store` names the store it is about, so a bounce for good or a
  // complaint on it takes the address off that store's list (messageTags; Codex C2's HIGH on #4245): required, so a new
  // order email can never be sent without it.
  | { by: "order"; store: { listId?: string | null; email?: string | null } }
  | { by: "monthly" }
  | { by: "store"; store: AllowanceStore; kind: "email" | "transactional"; asked?: boolean };

/** A funded cohort must be admitted even before a provider usage read. */
async function meterCohortReady(meter: EmailMeter): Promise<boolean> {
  if (meter.by !== "store") return true;
  if (meter.store.period?.funded===true && (!meter.store.tier || !(await reservePaidResourceWindow({...meter.store,tier:meter.store.tier,statsId:meter.store.statsId??null})))) return false;
  return true;
}

/** Takes a store's figure for `n` emails before they go; true for the meters already counted elsewhere. */
async function metered(meter: EmailMeter, n: number, now = Date.now()): Promise<boolean> {
  if (!(await meterCohortReady(meter))) return false;
  return takeMeteredAllowance(meter, n, now);
}
async function takeMeteredAllowance(meter: EmailMeter, n: number, now = Date.now()): Promise<boolean> {
  if (meter.by !== "store") return true;
  const taken = await takeAllowance(meter.store, meter.kind, n, now, meter.asked === true);
  if (!taken.ok) console.error(`an email was not sent: the store's ${meter.kind} figure (${taken.reason})`);
  return taken.ok;
}

type MeterAuthorization = { preflight: () => Promise<boolean>; beforePost: () => Promise<boolean> };
/** Memoize only the debit of this invocation's original store/window. A
 * later variant must still prove current funding and the SAME window.
 * Refusal/throw/unknown stays sticky; this is not a durable retry receipt. */
function lazyMeter(meter: EmailMeter, n: number): MeterAuthorization {
  const selected: EmailMeter = meter.by === "store" ? { ...meter, store: { ...meter.store,
    ...(meter.store.period ? { period: { ...meter.store.period } } : {}),
  } } : { ...meter };
  const original = selected.by === "store" ? allowanceWindow(selected.store) : null;
  let debit: Promise<boolean> | undefined, refused = false;
  const sameWindow = () => {
    if (selected.by !== "store") return true;
    const current = allowanceWindow(selected.store);
    return Boolean(original && current && current.id === original.id && current.start === original.start &&
      current.end === original.end && current.billing === original.billing);
  };
  const preflight = async () => {
    if (refused) return false;
    try {
      if (sameWindow() && await meterCohortReady(selected) && sameWindow()) return true;
    } catch { /* No new debit may follow unknown authorization. */ }
    refused = true;
    return false;
  };
  return { preflight, beforePost: async () => {
    if (!(await preflight())) return false;
    try {
      debit ??= takeMeteredAllowance(selected, n);
      if (await debit === true && sameWindow()) return true;
    } catch { /* Keep the rejected debit promise and any committed effect. */ }
    refused = true;
    return false;
  } };
}

// Local tests may point this at a mock server on 127.0.0.1; nothing else is
// accepted, so a test can never reach the real sender.
const BASE = /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.RESEND_API_BASE ?? "")
  ? `${process.env.RESEND_API_BASE}`
  : "https://api.resend.com";

/** Where the sender's API is, for the one other file that reads from it (lib/inbound-mail.ts). */
export const RESEND_BASE = BASE;

export const NIMBUS_FROM =
  process.env.NIMBUS_FROM_EMAIL?.trim() || "Marktmorgen <onboarding@resend.dev>";

export const STORE_FROM =
  process.env.RECOVERY_FROM_EMAIL?.trim() ||
  "Harbor Kitchen <onboarding@resend.dev>";

/**
 * How many emails of every kind this deployment has handed to Resend in a
 * calendar month (UTC): sign-in links, receipts and creators' list email
 * together, because Resend counts them together. What Amazon took is counted
 * apart, by the hour, as Amazon counts it (lib/ses.ts).
 *
 * It is counted here, in the one place everything is sent from, so that list
 * email can be held back before the sender's own ceiling is reached
 * (lib/mail.ts, senderRoom). A count that could not be written is let go: no
 * email is ever lost, or held up, over a counter.
 */
export const sentKey = (now = new Date()) => `nl:sender:${now.toISOString().slice(0, 7)}`;

async function countSent(n: number): Promise<void> {
  if (n <= 0 || !isRedisConfigured()) return;
  const key = sentKey();
  await redisPipeline([
    ["INCRBY", key, n],
    ["EXPIRE", key, 70 * 86_400],
  ]).catch(() => {});
}

/** Confirmed sender usage this month; null when the existing read cannot prove it. */
export async function sentThisMonth(): Promise<number | null> {
  if (!isRedisConfigured()) return null;
  try {
    const reply: unknown = await redisPipeline([["GET", sentKey()]]);
    if (!Array.isArray(reply)) return null;
    const length = Object.getOwnPropertyDescriptor(reply, "length");
    if (!length || !("value" in length) || length.value !== 1) return null;
    const item = Object.getOwnPropertyDescriptor(reply, "0");
    if (!item || !("value" in item)) return null;
    if (item.value === null) return 0;
    if (typeof item.value !== "string" || !/^(0|[1-9][0-9]*)$/.test(item.value)) return null;
    const count = Number(item.value);
    return Number.isSafeInteger(count) ? count : null;
  } catch {
    return null;
  }
}

function getKey(): string | null {
  const key = process.env.RESEND_API_KEY?.trim();
  return key ? key : null;
}

/** The account usage API needs full access, which a domain-restricted send key need not have. */
function usageKey(): string | null {
  return process.env.RESEND_READ_API_KEY?.trim() || getKey();
}

/** Whether an email is from an address on the creators' domain (lib/mail-from.ts). */
function isCreators(from: string): boolean {
  const creators = creatorDomain(NIMBUS_FROM);
  return creators !== null && domainOf(from) === creators;
}

/**
 * The key an email goes to Resend with: a key held to the creators' domain
 * when the email is from an address on it and such a key was given, and the
 * site's own otherwise, which may send from every domain of the account.
 */
function keyFor(from: string): string | null {
  return (isCreators(from) && process.env.RESEND_CREATORS_API_KEY?.trim()) || getKey();
}

/** Resend's answer when a key may not send from the domain an email is from. */
const notThisDomain = (status: number) => status === 401 || status === 403;

export function isSenderConfigured(): boolean {
  return getKey() !== null || isSesConfigured();
}

/** A known global refusal, independent of any recipient or account lookup.
 * No IO, reservation or readiness check: false means unknown, never proof of
 * SES availability, a valid Resend review/binding or remaining fallback quota.
 * The actual send must still pass the existing provider and budget guards.
 */
export function serviceMailKnownUnavailable(runtime: ResendTransportRuntime = {}): boolean {
  return !isSesConfigured() && (!getKey() || currentResendFallbackProofIsMissing(runtime));
}

/** Whether Resend is there to send what Amazon does not take. */
export function hasResend(): boolean {
  return getKey() !== null;
}

/**
 * Tells the site's inbox once a day when Amazon refuses account sending.
 * The notice describes the available routes without claiming that a
 * recipient's email was delivered or that list mail used the fallback.
 */
async function tellAmazonIsDown(why: string): Promise<void> {
  try {
    console.error("Amazon SES account sending is unavailable", why || "(no reason given)");
    const day = new Date().toISOString().slice(0, 10);
    const key = `nl:ses:told:${day}`;
    const read: unknown = await redisPipeline([["GET", key]]);
    if (!Array.isArray(read)) return;
    const length = Object.getOwnPropertyDescriptor(read, "length");
    if (!length || !("value" in length) || length.value !== 1) return;
    const previous = Object.getOwnPropertyDescriptor(read, "0");
    // Only confirmed absence permits a send; an unknown read is not absence.
    if (!previous || !("value" in previous) || previous.value !== null || !hasResend()) return;
    const accepted = await viaResend({
      meter: { by: "company" },
      from: NIMBUS_FROM,
      to: SUPPORT_EMAIL,
      subject: "Amazon SES is not sending: check the account",
      text: [
        "Amazon SES refused account sending. Check its current account status and sending identity.",
        "",
        "Service email can use Resend only while the account review, credential binding and paid fallback quota are confirmed. Missing proof blocks that route. List-only email waits for SES; this notice does not confirm delivery.",
        "The account is checked again automatically. Sending resumes only when its current status allows it.",
        "",
        "What to look at: the Amazon SES console, under Account dashboard (is the account paused or under review?) and Identities (is the sending domain still verified?).",
      ].join("\n"),
    }, key);
    // A failed/uncertain send consumes no notice period. The stable sender
    // identity also protects a retry if this additional write loses its ACK.
    if (accepted === true) await redisPipeline([["SET", key, "1", "NX", "EX", 2 * 86_400]]);
  } catch (error) {
    console.error("telling the inbox Amazon SES is down failed", error);
  }
}

/** A UTF-16 surrogate without its other half. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * What goes into a header of an email, made safe to put there.
 *
 * Subjects and sender names are built from text creators and buyers typed —
 * a product title, a store name, an affiliate's address — and a line break
 * in a header is how an email is made to carry headers, or recipients, that
 * nobody wrote. The sender's API takes JSON rather than raw headers, but we
 * do not rely on it to clean what we send: every control character becomes a
 * space here, runs of space become one, and the length is capped.
 */
export function headerText(value: string, max = 250): string {
  // Half of a character outside the Basic Multilingual Plane (an emoji, cut by a caller's length cap) is not text:
  // it is dropped, and the cap here never splits one either.
  return value.replace(LONE_SURROGATE, "").replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, " ").replace(/\s{2,}/g, " ").trim().slice(0, max).replace(LONE_SURROGATE, "");
}

/** One plain address, or null: no spaces, no commas, one @, nothing that could name a second recipient. */
export function oneAddress(value: string | undefined): string | null {
  const text = (value ?? "").trim();
  if (!text || text.length > 254 || !/^[^\s@,;<>"()]+@[^\s@,;<>"()]+\.[^\s@,;<>"()]+$/.test(text)) return null;
  return text;
}

/** A From line: `Name <address>` or a bare address, with nothing that breaks the header. */
function fromLine(value: string): string {
  return headerText(value, 320);
}

function cleanHeaders(headers: Record<string, string> | undefined): Record<string, string> | undefined {
  if (!headers) return undefined;
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (/^[A-Za-z0-9-]{1,64}$/.test(name)) out[name] = headerText(value, 2000);
  }
  return out;
}

type OneMessage = {
  /** What it is counted against (EmailMeter, above). */
  meter: EmailMeter;
  from: string;
  to: string;
  subject: string;
  text: string;
  /** The same message as a page, when there is one; the text is always sent with it. */
  html?: string;
  /** Where replies go, when that is not the sender. */
  replyTo?: string;
  /** Files to attach, their content in base64. */
  attachments?: { filename: string; content: string }[];
  /** Extra headers, such as the one that lets a mail app offer unsubscribe. */
  headers?: Record<string, string>;
  /**
   * For a message that must go out once: a repeat of the same key, within a
   * day, is answered without sending it again.
   */
  idempotencyKey?: string;
  /**
   * Labels the sender gives back with what became of it (BatchMessage.tags).
   * Left out, a store's email (meter `by: "store"` or `by: "order"`) carries
   * its store's list (stopTags), so a bounce for good or a complaint takes the
   * address off it. A company or monthly email names no store, so none, and
   * neither does a store's email to the store's own address (a notice to the
   * creator is not mail to a list member). A notice to someone else on the
   * creator's side, such as a host, passes `{}`.
   */
  tags?: Record<string, string>;
};

/**
 * The tags one email goes with: its own, or, for a store's, the store's list (ALL-160), except when it goes to the
 * store's own address: a complaint about a notice to the creator must not take the creator off their own list (Codex
 * X6's LOW on #4245). Never shown to the reader.
 */
function messageTags(message: OneMessage): { name: string; value: string }[] {
  if (message.tags) return cleanTags(message.tags);
  const meter = message.meter;
  const store = meter.by === "store" || meter.by === "order" ? meter.store : undefined;
  if (!store) return [];
  const to = oneAddress(message.to)?.toLowerCase();
  const own = typeof store.email === "string" ? store.email.trim().toLowerCase() : "";
  if (to && own && to === own) return [];
  return cleanTags(stopTags(store));
}

const onceKey = (key: string) => `nl:ses:once:${createHash("sha256").update(key).digest("hex").slice(0, 40)}`;

/**
 * Claims an email for a day before it goes, for a caller whose reader may ask for the same one again: "ours" when it is
 * this call's to send, "sent" when it is known to have gone (tellOnceSent), "held" when another call holds it (it may
 * have gone, or is going). An answer lost on the way is read back by this call's own value, and one that is not
 * there, or cannot be read, is let go of and throws. Only a claim that lands after that, or that the database answers
 * nothing about, can hold an email nobody is sending, until its day is over. Whichever sender takes it, and whichever is up at the second try,
 * it goes once in that day. Let go of (letGoOnce) only when it is known not to have gone, or when it is not known to be
 * ours. `own` is this call's value: it never lets go of another's.
 */
export async function claimOnce(name: string, own = randomUUID() as string): Promise<"ours" | "sent" | "held"> {
  const claimed = await redisPipeline([["SET", onceKey(name), own, "NX", "EX", 86_400]]).then((replies) => repliesFor(replies, 1)?.[0]).catch(() => undefined);
  if (claimed === "OK") return "ours";
  const kept = await redisPipeline([["GET", onceKey(name)]]).then((replies) => repliesFor(replies, 1)?.[0]).catch(() => undefined);
  // Another's claim for certain (NX), only not read whose: it may have gone, so never told as a failure.
  if (kept === undefined && claimed === null) return "held";
  // Not known to be ours, or not there yet while our own write may still land: let go of, so it holds nobody up.
  if (kept === undefined || (kept === null && claimed === undefined)) await dropOwn(name, own).catch((error) => console.error("letting go of an email's claim that did not read failed; it holds until the day is over", error));
  if (kept === own) return "ours";
  if (kept === "sent") return "sent";
  // "1": Amazon's own claim (viaAmazon), under this name from before this one was.
  if (kept === "1" || (typeof kept === "string" && /^[0-9a-f]{8}-[0-9a-f-]{27}$/.test(kept))) return "held";
  throw new UnknownReplyError("an email's claim for the day");
}

/** The claimed email went: asked for again in the day, it is known to have. */
export async function tellOnceSent(name: string): Promise<void> {
  await redisPipeline([["SET", onceKey(name), "sent", "EX", 86_400]]);
}

/** Lets go of a claim only while it is still this call's own. */
const dropOwn = (name: string, own: string) => redisPipeline([["EVAL", DELETE_IF_SAME, 1, onceKey(name), own]]);

/**
 * The claimed email is known not to have gone. Asked twice: a claim left there would hold it for the day. The second
 * time only while it is still this call's own: the first may have let go of it, and another call taken it since.
 */
export async function letGoOnce(name: string, own: string): Promise<void> {
  await redisPipeline([["DEL", onceKey(name)]]).catch(() => dropOwn(name, own));
}

/**
 * One email through Amazon, when Amazon may be used. True when Amazon took
 * it; false when fallback is allowed; null when claim ownership or SES
 * acceptance is unknown, including a pre-existing legacy claim. A claim is
 * not proof of delivery, nor a source-funded lifetime reservation.
 */
async function viaAmazon(message: OneMessage, to: string, originalIdempotencyKey: string | undefined): Promise<boolean | null> {
  const config = sesConfig();
  if (!config || !(await sesReady())) return false;
  // Amazon keeps no record of a key, so the once-only promise is kept here.
  const once = originalIdempotencyKey ? onceKey(originalIdempotencyKey) : null;
  if (once) {
    try {
      const reply: unknown = await redisPipeline([["SET", once, "1", "NX", "EX", 86_400]]);
      // Bound the envelope before inspecting its sole own data member.
      if (!Array.isArray(reply)) return null;
      const length = Object.getOwnPropertyDescriptor(reply, "length");
      if (!length || !("value" in length) || length.value !== 1) return null;
      const fresh = Object.getOwnPropertyDescriptor(reply, "0");
      if (!fresh || !("value" in fresh)) return null;
      // This legacy marker records only a claim, not a provider ACK. It can
      // remain after a lost SET reply before any POST, so replay is unknown.
      if (fresh.value === null) return null;
      if (fresh.value !== "OK") return null;
    } catch {
      // SET may have committed. Keep the claim; neither sender may proceed.
      return null;
    }
  }
  const headers = cleanHeaders(message.headers);
  const tags = messageTags(message);
  let last: Awaited<ReturnType<typeof sesSend>> = { outcome: "busy", why: "" };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    last = await sesSend(config, {
      from: fromLine(message.from),
      to,
      subject: headerText(message.subject),
      text: message.text,
      html: message.html,
      replyTo: oneAddress(message.replyTo),
      headers,
      attachments: message.attachments,
      ...(tags.length ? { tags } : {}),
    });
    // A timeout or server error may follow acceptance. Keep any existing
    // claim, report unknown, and make no second SES attempt or Resend send.
    // This does not prove delivery or provide lifetime idempotency.
    if (last.uncertain === true) return null;
    if (last.outcome === "sent") {
      await countSesSent(1);
      return true;
    }
    // Too many a second for a moment, with a newsletter going out: a
    // sign-in link waits its turn rather than lose it.
    if (last.outcome !== "busy") break;
    if (attempt < 2) await pause(400 * (attempt + 1));
  }
  // Not taken. The key is let go of, so that Resend, or a later try, may send it.
  if (once) await redisPipeline([["DEL", once]]).catch(() => {});
  if (last.outcome === "account") {
    await sesDown(last.why);
    await tellAmazonIsDown(last.why);
  } else if (last.outcome === "refused") {
    console.error("Amazon SES refused an email; trying the other sender", last.why);
  }
  return false;
}

/**
 * What became of one email, for a caller that must not send twice:
 *
 *   sent       a sender took it;
 *   refused    known not taken: not sent at all (no sender, an address
 *              that is not one, the figure spent, a stop before any
 *              request) or a sender said no;
 *   uncertain  it may have gone: a timeout, a server error or an unknown
 *              claim after the request may have reached a sender. A job
 *              that writes once keeps its own mark on this.
 *
 * "refused" speaks for this call only. A guarded Resend send that finds its
 * attempt already reserved, dispatched or completed by another call (the
 * same body under the same idempotency key) answers "refused" (a blocked
 * post, or a stop before its own request) although that other call may have
 * been accepted. Call reminders, checkout recovery and the contact form use
 * an attempt of their own each time (a fresh key, or a new stop link in the
 * body); a caller that repeats a fixed key with the same body must not read
 * "refused" as "not sent" (Claude 2's LOW on #3377).
 *
 * sendEmail answers true only for `sent`, exactly as before (added for
 * 283 [HG2], 7 November 2026; its other callers are unchanged).
 */
export type SendOutcome = "sent" | "refused" | "uncertain";

export async function sendEmail(message: OneMessage, runtime: ResendTransportRuntime = {}): Promise<boolean> {
  return (await sendEmailOutcome(message, runtime)) === "sent";
}

/** sendEmail, telling a certain refusal from an answer that is not known (SendOutcome). */
export async function sendEmailOutcome(message: OneMessage, runtime: ResendTransportRuntime = {}): Promise<SendOutcome> {
  const to = oneAddress(message.to);
  if (!to) return "refused";
  if (!isSenderConfigured() || serviceMailKnownUnavailable(runtime)) return "refused";
  // Keep one identity across awaits and both routes. Preserve the original
  // string and the existing structural contract, including inherited keys.
  const originalIdempotencyKey = message.idempotencyKey;
  if (isSesConfigured()) {
    if (!(await metered(message.meter, 1))) return "refused";
    const amazon = await viaAmazon(message, to, originalIdempotencyKey);
    if (amazon === true) return "sent";
    if (amazon === null) return "uncertain";
    return resendOutcome(message, originalIdempotencyKey, runtime); // The existing SES path already took its allowance.
  }
  return resendOutcome(message, originalIdempotencyKey, runtime, lazyMeter(message.meter, 1));
}

/** Durable shipment work owns its lifetime claim in the outbox, not the
 * legacy one-day SES marker. The confirmed barrier immediately precedes the
 * one provider POST. Until fallback funding is verified this work waits for
 * SES; it never opens another route after an uncertain response.
 */
export function queuedShipmentMailSender(runtime: ResendTransportRuntime = {}): ShipmentMailDispatch {
  return async (message, beforePost, context) => {
    const usageCredential = usageKey() ?? "";
    const to = oneAddress(message.to);
    if (!to) return "refused";
    const config = sesConfig();
    if (!config || !(await sesReady())) {
      const result = await guardedResendPost({
        base: BASE, path: "/emails", credential: keyFor(message.from) ?? "", usageCredential,
        body: JSON.stringify({ from: fromLine(message.from), to: [to], subject: headerText(message.subject), text: message.text,
          ...(oneAddress(message.replyTo) ? { reply_to: oneAddress(message.replyTo) } : {}) }),
        idempotencyKey: `shipment:${context.id}`, recipients: 1, beforePost,
      }, runtime);
      // A receipt proves an earlier POST: its re-check never restores custody.
      if (result.kind === "accepted_receipt") return await beforePost({ afterPost: true }) === true ? "accepted" : "unknown";
      if (result.kind === "blocked") return "waiting";
      if (result.kind !== "response") return "unknown";
      if (result.response.ok) { await countSent(1); return "accepted"; }
      // A key that may not send from this domain (401/403, lib/mail-from.ts) is the account's answer, not the email's
      // own fault, as SES's "account" is below: kept queued for a later try, never refused for good (mail-queue hunt).
      return result.response.status === 429 || notThisDomain(result.response.status) ? "not_accepted" : "refused";
    }
    if (!(await beforePost())) return "unknown";
    const result = await sesSend(config, {
      from: fromLine(message.from), to, subject: headerText(message.subject),
      text: message.text, replyTo: oneAddress(message.replyTo),
    });
    if (result.uncertain === true) return "unknown";
    if (result.outcome === "sent") { await countSesSent(1); return "accepted"; }
    if (result.outcome === "account") await sesDown(result.why);
    return result.outcome === "refused" ? "refused" : "not_accepted";
  };
}
export const sendQueuedShipmentMail: ShipmentMailDispatch = queuedShipmentMailSender();

/** One email through Resend: the first sender, and the floor under the other. True only when it took it. */
async function viaResend(message: OneMessage, originalIdempotencyKey: string | undefined, runtime: ResendTransportRuntime = {}, authorization?: MeterAuthorization): Promise<boolean> {
  return (await resendOutcome(message, originalIdempotencyKey, runtime, authorization)) === "sent";
}

/**
 * viaResend, telling a certain refusal from an unknown answer: a guarded
 * post that came back unknown after its POST may have been made, a server
 * error (5xx) and a throw may follow acceptance, so they are `uncertain`; a
 * 4xx, a blocked post, a refused meter and a guard that stopped before any
 * POST (`posted: false`: the usage read, a reservation or dispatch reply,
 * the meter's last step or the deadline; Claude 2's MEDIUM 2 on #3377) are
 * `refused`.
 */
async function resendOutcome(message: OneMessage, originalIdempotencyKey: string | undefined, runtime: ResendTransportRuntime = {}, authorization?: MeterAuthorization): Promise<SendOutcome> {
  const usageCredential = usageKey() ?? "";
  const key = keyFor(message.from);
  if (!key) return "refused";
  const to = oneAddress(message.to);
  if (!to) return "refused";
  const replyTo = oneAddress(message.replyTo);
  const headers = cleanHeaders(message.headers);

  // Sent again from the site's own address if Resend will not take the
  // creators' domain: see lib/mail-from.ts.
  let from = message.from;
  // Separate intentional service calls with identical text; retries within
  // this invocation keep one stable provider key and budget identity.
  let under = originalIdempotencyKey?.trim() ? originalIdempotencyKey : `nimbus-service:${randomBytes(16).toString("hex")}`;
  const payload = {
    to: [to],
    subject: headerText(message.subject),
    text: message.text,
    ...(message.html ? { html: message.html } : {}),
    ...(message.attachments?.length ? { attachments: message.attachments.map(file => ({...file})) } : {}),
    ...(replyTo ? { reply_to: replyTo } : {}),
    ...(headers ? { headers } : {}),
  };
  // No second request without the tags on a 400 or 422: cleanTags already
  // sends only what Resend takes, and the guard does not read a refusal's
  // body, so a refusal for the recipient would be asked twice a pass.
  const tags = messageTags(message);
  const body = () => JSON.stringify({ from: fromLine(from), ...payload, ...(tags.length ? { tags } : {}) });
  let auth = key;
  // A sign-in link or a receipt must not be lost because the sender was busy
  // with a creator's newsletter a second earlier: asked to slow down, it
  // waits a moment and tries again.
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      if (authorization && !(await authorization.preflight())) return "refused";
      const result = await guardedResendPost({
        base: BASE, path: "/emails", credential: auth,
        usageCredential, body: body(),
        ...(under ? { idempotencyKey: under } : {}), recipients: 1, ...(authorization ? { beforePost: authorization.beforePost } : {}),
      }, runtime);
      if (result.kind === "accepted_receipt") return "sent";
      if (result.kind === "blocked") return "refused";
      if (result.kind !== "response") return result.posted === false ? "refused" : "uncertain";
      const response = result.response;
      if (response.ok) {
        await countSent(1);
        return "sent";
      }
      if (response.status === 429 && attempt < 2) {
        await pause(1_000 + attempt * 1_000);
        continue;
      }
      const site = getKey();
      if (notThisDomain(response.status) && isCreators(from) && site && attempt < 2) {
        console.error("Resend refused the creators' domain; sending from the site's own address", response.status);
        from = atSiteAddress(from, NIMBUS_FROM);
        auth = site;
        // No longer the same request, so not under the same key.
        under = under ? `${under}:site` : under;
        continue;
      }
      console.error("email rejected", response.status);
      // The guard answers "unknown", never a response, for a 5xx today; read here anyway as
      // possibly taken, so a later change to the guard cannot make it a refusal by accident.
      return response.status >= 500 ? "uncertain" : "refused";
    } catch (error) {
      console.error("email failed", error);
      return "uncertain";
    }
  }
  return "refused";
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export type BatchMessage = {
  from: string;
  to: string;
  subject: string;
  text: string;
  html: string;
  replyTo?: string;
  headers?: Record<string, string>;
  /**
   * Labels the sender keeps with the email and gives back when it tells us
   * what became of it: which store's it was, so a bounce can be counted for
   * that store (lib/mail-health.ts). Never shown to the reader.
   */
  tags?: Record<string, string>;
};

/** Tags as the sender takes them: ASCII letters, digits, "_" and "-" only, 256 at most; anything else is left out. */
export function cleanTags(tags: Record<string, string> | undefined): { name: string; value: string }[] {
  const ok = /^[A-Za-z0-9_-]{1,256}$/;
  return Object.entries(tags ?? {})
    .filter(([name, value]) => ok.test(name) && ok.test(value))
    .map(([name, value]) => ({ name, value }));
}

/**
 * Sends up to a hundred emails. The key makes a retry of the same batch
 * write to nobody twice: Resend keeps it for a whole request, and for what
 * Amazon took, one email at a time, it is kept here (lib/ses.ts).
 *
 * "retry" means nothing was sent and the same batch may be tried again later;
 * "refused" means the provider will not send it as it is.
 */
export async function sendBatch(
  messages: BatchMessage[],
  batchKey: string,
  /** What the batch is counted against (EmailMeter). A store's figure that cannot take the whole batch sends none of it. */
  meter: EmailMeter,
  /**
   * One sender and no other, for the daily check that each of them brings a
   * bounce back (lib/verify-mail.ts). Everything else leaves this out, and
   * the choice is made here.
   */
  only?: "resend" | "amazon",
  runtime: ResendTransportRuntime = {},
): Promise<"sent" | "retry" | "refused"> {
  const result = await dispatchBatch(messages, batchKey, meter, only, false, runtime);
  // A partial answer is a list batch's only (listOnly); never one here.
  return result === "waiting" || typeof result === "object" ? "retry" : result;
}

/**
 * What Amazon said when it refused one email for that email's own sake,
 * read as being about an address ("Illegal address", a domain it will not
 * take). Anything else (the content) is the email as it is. The account's
 * own refusals never get here (lib/ses.ts sesSend: "account"). The words
 * alone never say WHICH address: an email also carries the creator's From
 * line and Reply-To, and a refusal of either refuses every email of the
 * batch. So a refusal is the recipient's own only with proof (`recipientsOwn`).
 */
const REFUSED_ADDRESS = /\b(address|addresses|domain|recipient|mailbox)\b/i;
/** Words that put the refusal on the sender's side of the email; such a text never proves the recipient's address. */
const SENDER_SIDE = /\b(from|reply-to|replyto|sender|source|return-path)\b/i;

/** The bare address in a header value (`"Name" <a@b>` or `a@b`), lower-cased. */
function bareAddress(line: string | null | undefined): string {
  const value = line ?? "";
  return (value.match(/<([^>]+)>/)?.[1] ?? value).trim().toLowerCase();
}

/** An address's spellings as Amazon may write it back: its domain as typed and in ASCII (punycode). */
function spellingsOf(address: string): { whole: string[]; domains: string[] } {
  const at = address.lastIndexOf("@");
  if (at <= 0 || at === address.length - 1) return { whole: [], domains: [] };
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  const domains = [...new Set([domain, domainToASCII(domain)].filter((d) => d !== ""))];
  return { whole: domains.map((d) => `${local}@${d}`), domains };
}

/** Whether `text` names `term` on its own: not inside a longer address or domain ("example.com" is not named by "café-example.com"). */
function namesTerm(text: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![\\p{L}\\p{N}._%+\\-])${escaped}(?!\\.?[\\p{L}\\p{N}_\\-])`, "iu").test(text);
}

/**
 * Whether Amazon's refusal of one email of a list batch is proved to be its
 * recipient's own address, so that address may be taken off the list for
 * good. Proved when another email of the same batch, from the same From line
 * and Reply-To, was taken (the sender side is then fine), or when the text
 * names the recipient's address, or its domain when that is not also a
 * sender's, and names neither the sender side nor a sender address.
 * Anything else is not proved: nobody is taken off for it (C3, first review
 * of #3489, HIGH 1).
 */
function recipientsOwn<M extends { to: string; from: string; replyTo?: string | null; original: BatchMessage }>(
  why: string, message: M, taken: M[],
): boolean {
  if (!REFUSED_ADDRESS.test(why)) return false;
  if (taken.some((t) => t.from === message.from && (t.replyTo ?? "") === (message.replyTo ?? ""))) return true;
  if (SENDER_SIDE.test(why)) return false;
  const senders = [bareAddress(message.from), bareAddress(message.replyTo), bareAddress(message.original.from), bareAddress(message.original.replyTo)]
    .filter((a) => a !== "").map(spellingsOf);
  const senderWhole = new Set(senders.flatMap((s) => s.whole));
  const senderDomains = new Set(senders.flatMap((s) => s.domains));
  if ([...senderWhole].some((term) => namesTerm(why, term))) return false;
  const recipient = [bareAddress(message.to), bareAddress(message.original.to)].filter((a) => a !== "").map(spellingsOf);
  if (recipient.flatMap((r) => r.whole).some((a) => !senderWhole.has(a) && namesTerm(why, a))) return true;
  // A domain alone proves it only when it is not also the sender's.
  if ([...senderDomains].some((term) => namesTerm(why, term))) return false;
  return recipient.flatMap((r) => r.domains).some((d) => !senderDomains.has(d) && namesTerm(why, d));
}

/** One email of a list batch Amazon refused for good; `address` when it is proved to have refused the recipient's address itself (`recipientsOwn`). */
export type ListRefusal = { to: string; address: boolean };

/**
 * A list batch's outcome. `{ refused }`: Amazon answered for every email of
 * the batch, took every one not in `refused`, each with its `did` mark read
 * back, and refused those in it for good; none of them is uncertain.
 * "refused": Amazon refused the email as it is (not an address) and took it
 * for nobody. "waiting": nothing went, and it may be tried again whole.
 */
export type ListBatchOutcome = "sent" | "waiting" | "retry" | "refused" | { refused: ListRefusal[] };

/** List mail waits for SES; a known no-send result is distinct from unknown acceptance. */
export async function sendListBatch(
  messages: BatchMessage[], batchKey: string, meter: EmailMeter,
): Promise<ListBatchOutcome> {
  if (messages.length === 0) return "sent";
  return dispatchBatch(messages, batchKey, meter, "amazon", true);
}

async function dispatchBatch(
  messages: BatchMessage[], batchKey: string, meter: EmailMeter,
  only: "resend" | "amazon" | undefined, listOnly: boolean, runtime: ResendTransportRuntime = {},
): Promise<ListBatchOutcome> {
  if (!isSenderConfigured()) return listOnly ? "waiting" : "retry";
  if (messages.length === 0) return "sent";
  // What actually goes: a message with no address that can be written to is
  // left out below, and is not counted as sent either.
  let going = messages.slice(0, 100).filter((m) => oneAddress(m.to) !== null);
  // A store's batch that names no tags carries its store's list (stopTags,
  // ALL-160), as a single email of a store's does (messageTags).
  if (meter.by === "store") {
    const stop = stopTags(meter.store);
    if (Object.keys(stop).length) going = going.map((m) => (m.tags ? m : { ...m, tags: { ...stop } }));
  }
  const config = sesConfig();
  // Decide only a known unavailable selected route before taking its figure.
  // These synchronous observations grant no quota or provider permission.
  if (only === "amazon" && !(config && isSesConfigured())) return listOnly ? "waiting" : "retry";
  if (going.length && (only === "resend"
    ? currentResendFallbackProofIsMissing(runtime)
    : serviceMailKnownUnavailable(runtime))) return "retry";
  const resendSelected = only === "resend" || !(config && isSesConfigured());
  let authorization: MeterAuthorization | undefined;
  // What this call took from a store's own figure up front (metered, the Amazon path), given back when the batch then
  // answers "retry" or "waiting" with nothing handed to Amazon: a list sender tries such a batch again each run, and an
  // outage must never spend the store's emails on mail that never went (outage drill, 14 November 2026).
  let debited = 0;
  // The moment it was taken: given back into that same window, never the one running when the answer came (a call
  // that crossed the window's end debited the old month and would have credited the new one; Codex N1's LOW 2 on #3926).
  let debitedAt = 0;
  const nothingSent = async <T>(answer: T): Promise<T> => {
    if (debited > 0 && meter.by === "store") await giveAllowance(meter.store, meter.kind, debited, debitedAt);
    debited = 0;
    return answer;
  };
  if (going.length) {
    if (resendSelected) {
      // Keep the same recipients/content through tags/domain variants and
      // bind the lazy debit to their filtered, bounded occurrence count.
      going = going.map(message => ({ ...message,
        ...(message.headers ? { headers: { ...message.headers } } : {}),
        ...(message.tags ? { tags: { ...message.tags } } : {}),
      }));
      authorization = lazyMeter(meter, going.length);
      if (!(await authorization.preflight())) return "refused";
    } else {
      const at = Date.now();
      if (!(await metered(meter, going.length, at))) return "refused";
      if (meter.by === "store") {
        debited = going.length;
        debitedAt = at;
      }
    }
  }
  let idempotencyKey = batchKey;
  // Whether Amazon took anyone in this call. Until it has, a "retry" further down (Amazon only, the Resend handoff
  // mark, no Resend key) has handed nobody to either sender, so the store's figure is given back as above; once it
  // has, the debit stays, as on a stall after somebody was taken (review of #4530, 15 November 2026).
  let amazonTook = false;
  const nothingYet = async (): Promise<"retry"> => (amazonTook ? "retry" : nothingSent("retry"));
  if (config && isSesConfigured() && only !== "resend") {
    const all = going.length;
    // Whoever Amazon already took under this key, in a batch that was then
    // cut short and is being tried again, is not written to twice.
    const pending = await notYetTaken(batchKey, going);
    // Unreadable evidence must not release recipients to either provider.
    if (pending === null) return nothingSent("retry");
    // Nor whoever Amazon may have taken when its answer was lost: a batch tried again never writes to them twice.
    // A list batch is left out of this: it hands each uncertain address back to its caller (ListBatchOutcome), which
    // keeps it and lets the creator choose, a retry included (lib/flows.ts, held runs); a mark would turn that
    // chosen retry into "sent" with nothing sent.
    const clear = listOnly ? pending : await notMaybeTaken(batchKey, pending);
    if (clear === null) return nothingSent("retry");
    going = clear;
    // And a batch whose rest was once handed to Resend goes back to Resend,
    // under the same key: if Resend took it and the answer was lost on the
    // way, only Resend can tell, and Amazon would write to them all again.
    const handed = `nl:ses:rest:${createHash("sha256").update(batchKey).digest("hex").slice(0, 40)}`;
    let toResend = false;
    try {
      const reply: unknown = await redisPipeline([["GET", handed]]);
      if (!Array.isArray(reply)) return nothingSent("retry");
      const length = Object.getOwnPropertyDescriptor(reply, "length");
      if (!length || !("value" in length) || length.value !== 1) return nothingSent("retry");
      const marker = Object.getOwnPropertyDescriptor(reply, "0");
      // Only explicit absence or our own handoff marker can select a sender.
      // A lost or malformed read must not turn into another provider attempt.
      if (!marker || !("value" in marker)) return nothingSent("retry");
      if (marker.value === "1") toResend = true;
      else if (marker.value !== null) return nothingSent("retry");
    } catch {
      return nothingSent("retry");
    }
    if (listOnly && toResend && going.length) return nothingSent("retry"); // A prior provider handoff needs reconciliation, not another sender.
    const state = going.length && !toResend ? await sesReady() : null;
    // Whether SES was asked and definitively took nobody for a reason that is
    // not an account refusal (it was only asked to slow down).
    let throttledNoneTaken = false;
    // Many at a time use Amazon's day only up to a share of it; past that
    // they go through Resend, and the rest of the day is kept for the
    // emails that go one at a time (lib/ses.ts).
    const room = state ? await sesBulkRoom(state) : null;
    // Unknown usage cannot authorize SES or a fallback provider attempt.
    if (state && room === null) return nothingSent(listOnly ? "waiting" : "retry");
    if (listOnly && going.length && (!state || room === null || room < going.length)) return nothingSent("waiting");
    if (state && room !== null && room >= going.length) {
      const result = await sesBatch(
        config,
        state,
        going.map((m) => ({
          ...m,
          from: fromLine(m.from),
          to: oneAddress(m.to) as string,
          subject: headerText(m.subject),
          replyTo: oneAddress(m.replyTo),
          headers: cleanHeaders(m.headers),
          tags: cleanTags(m.tags),
          original: m,
        })),
        batchKey,
        { maybeMarks: !listOnly },
      );
      await countSesSent(result.taken.length);
      if (result.taken.length > 0) amazonTook = true;
      if (result.down) {
        await sesDown(result.down);
        await tellAmazonIsDown(result.down);
      }
      // A lost SES reply is not a refusal. The unresolved batch must reach
      // its caller without another SES wave or a switch to Resend. A durable
      // caller checkpoint is still needed before a later invocation.
      if (result.uncertain === true) return "retry";
      // Nor one whose marks could not be written: nothing more was asked of Amazon, and it is not Amazon's doing,
      // so the rest waits for it, never handed to Resend for good (lib/ses.ts, markMaybe).
      if (result.stalled === true) return result.taken.length === 0 ? nothingSent("retry") : "retry";
      // SES excludes definitively refused recipients from both accepted and
      // pending lists. Missing recipients cannot establish a completed list.
      if (listOnly && result.taken.length + result.left.length < going.length) {
        // Amazon answered for every email and refused some for good: those are
        // known not sent, never uncertain. That holds only with nothing left
        // over (no account stop, no time out) and every one either taken or
        // refused. Otherwise, with somebody taken, the batch holds its caller
        // as before; with nobody taken nothing went (a lost answer returned
        // above), so the batch waits and is tried again whole.
        const refusals: ListRefusal[] = result.refused.map(({ message, why }) => ({ to: message.original.to, address: recipientsOwn(why, message, result.taken) }));
        if (result.taken.length + result.left.length + refusals.length !== going.length) return "retry";
        if (result.left.length || result.down) return result.taken.length > 0 ? "retry" : "waiting";
        // Nobody taken and an email refused as it is, or for an address not
        // proved to be the recipient's (it may be the creator's own From or
        // Reply-To, which every email of the batch carries): the email's own,
        // so it stops and nobody is taken off. "refused" for a list batch means only this.
        if (!result.taken.length && refusals.some((r) => !r.address)) return "refused";
        // Who was taken is proved by the `did` mark written for each (lib/ses.ts),
        // read back exactly: each taken one marked, each refused one not. A mark
        // that did not land or does not read keeps the batch uncertain, so
        // nobody is counted as sent or taken off the list on an unproved answer.
        const unmarked = await notYetTaken(batchKey, [...result.taken, ...result.refused.map((r) => r.message)]);
        const refusedHere = new Set(result.refused.map((r) => r.message));
        if (!unmarked || unmarked.length !== refusedHere.size || unmarked.some((m) => !refusedHere.has(m))) {
          return result.taken.length > 0 ? "retry" : "waiting";
        }
        return { refused: refusals };
      }
      going = result.left.map((m) => m.original);
      throttledNoneTaken = result.taken.length === 0 && !result.down && going.length === all;
    }
    if (going.length === 0) return "sent";
    // List mail that Amazon throttled before taking anyone is known not sent: it waits in the queue for Amazon, its
    // figure given back (this PR); anything else is main's: held as "retry", given back only when Amazon took nobody.
    if (only === "amazon") return listOnly && throttledNoneTaken ? nothingSent("waiting") : nothingYet();
    if (!toResend) {
      try {
        const reply: unknown = await redisPipeline([["SET", handed, "1", "EX", 2 * 86_400]]);
        if (!Array.isArray(reply)) return nothingYet();
        const length = Object.getOwnPropertyDescriptor(reply, "length");
        if (!length || !("value" in length) || length.value !== 1) return nothingYet();
        const acknowledgement = Object.getOwnPropertyDescriptor(reply, "0");
        // An unconfirmed handoff may already be stored. Keep it, and do not
        // post to Resend until the existing marker proves the provider choice.
        if (!acknowledgement || !("value" in acknowledgement) || acknowledgement.value !== "OK") return nothingYet();
      } catch { return nothingYet(); }
    }
    // Resend answers a key it has seen with what it answered then, so a
    // different set of people must not go under the same key.
    if (going.length !== all) {
      idempotencyKey = `${batchKey}:${createHash("sha256").update(going.map((m) => m.to).sort().join(",")).digest("hex").slice(0, 16)}`;
    }
  }
  // A batch is one store's, so one address it is all from.
  const usageCredential = usageKey() ?? "";
  const key = going.length ? keyFor(going[0].from) : getKey();
  // Nothing has been posted to Resend yet: the first post is below.
  if (!key) return nothingYet();
  const tagged = going.some((m) => cleanTags(m.tags).length > 0);
  let firstPost = true;
  const post = async (withTags: boolean, under: string, auth: string = key, fromSite = false): Promise<Response | "accepted_receipt" | null> => {
    // The first Resend-selected preflight immediately precedes this path;
    // every known-refusal variant must independently precede its usage GET.
    if (!firstPost && authorization && !(await authorization.preflight())) return null;
    firstPost = false;
    const result = await guardedResendPost({
      base: BASE, path: "/emails/batch", credential: auth, usageCredential,
      idempotencyKey: under, recipients: going.length, ...(authorization ? { beforePost: authorization.beforePost } : {}),
      body: JSON.stringify(going.map((m) => {
        const replyTo = oneAddress(m.replyTo);
        const headers = cleanHeaders(m.headers);
        const tags = withTags ? cleanTags(m.tags) : [];
        return {
          from: fromLine(fromSite ? atSiteAddress(m.from, NIMBUS_FROM) : m.from),
          to: [oneAddress(m.to) as string], subject: headerText(m.subject),
          text: m.text, html: m.html,
          ...(replyTo ? { reply_to: replyTo } : {}), ...(headers ? { headers } : {}),
          ...(tags.length ? { tags } : {}),
        };
      })),
    }, runtime);
    return result.kind === "accepted_receipt" ? "accepted_receipt" : result.kind === "response" ? result.response : null;
  };
  try {
    let response = await post(true, idempotencyKey);
    if (response === "accepted_receipt") return "sent";
    if (!response) return "retry";
    if (!response.ok && tagged && (response.status === 400 || response.status === 422)) {
      // The tags are for us, not for the reader: they say whose email it was
      // on the day one bounces (lib/mail-health.ts). If the sender will not
      // take a batch that carries them, the email matters more than the
      // label, so it goes once more without them, under a key of its own
      // because it is no longer the same request.
      console.error("batch refused with its tags; sending it without them", response.status);
      response = await post(false, `${idempotencyKey}:plain`);
      if (response === "accepted_receipt") return "sent";
      if (!response) return "retry";
    }
    const site = getKey();
    if (!response.ok && notThisDomain(response.status) && site && going.some((m) => isCreators(m.from))) {
      // Resend will not take the creators' domain for the key it was given:
      // the same emails go from the site's own address (lib/mail-from.ts),
      // under a key of their own because it is no longer the same request.
      console.error("Resend refused the creators' domain for a batch; sending it from the site's own address", response.status);
      response = await post(true, `${idempotencyKey}:site`, site, true);
      if (response === "accepted_receipt") return "sent";
      if (!response) return "retry";
    }
    if (response.ok) {
      await countSent(going.length);
      return "sent";
    }
    console.error("batch rejected", response.status);
    return response.status === 429 || response.status >= 500 ? "retry" : "refused";
  } catch (error) {
    console.error("batch failed", error);
    return "retry";
  }
}

/* ------------------------------------------------------------------ */
/* One email its caller sends again under the same key                 */
/* ------------------------------------------------------------------ */

const pinKey = (key: string) => `nl:mail:pin:${createHash("sha256").update(key).digest("hex").slice(0, 40)}`;
/** How long the sender a key's email went to is kept: a day, as long as SES's once-mark and Resend's own key. */
export const PINNED_SENDER_SECONDS = 86_400;
type Sender = "ses" | "resend";

/**
 * The sender kept for a key: `wanted` when none was (SET NX, read back by the same pipeline's GET), or the one kept
 * before. Null when a reply is not exactly what those commands answer (CX-123 rule 24): no request is made then.
 */
async function keepSender(key: string, wanted: Sender): Promise<Sender | null> {
  try {
    const replies = repliesFor(await redisPipeline([["SET", pinKey(key), wanted, "NX", "EX", PINNED_SENDER_SECONDS], ["GET", pinKey(key)]]), 2);
    if (!replies || (replies[0] !== "OK" && replies[0] !== null)) return null;
    const kept = replies[1];
    if (kept !== "ses" && kept !== "resend") return null;
    return replies[0] === "OK" && kept !== wanted ? null : kept;
  } catch {
    return null;
  }
}

/** The sender kept for a key, "none" when Redis answered that none is; null when the reply is not exact. */
async function keptSender(key: string): Promise<Sender | "none" | null> {
  try {
    const replies = repliesFor(await redisPipeline([["GET", pinKey(key)]]), 1);
    const kept = replies ? replies[0] : undefined;
    return kept === null ? "none" : kept === "ses" || kept === "resend" ? kept : null;
  } catch {
    return null;
  }
}

/**
 * After Amazon said no to a key's email (viaAmazon exactly false: nothing was handed to it, and its once-mark was let
 * go of), the key is kept for Resend instead. Called only from the Resend guard's beforePost, after its reservation and
 * right before its one request, so a Resend that cannot post (no review or credential binding, budget denied, usage
 * unknown) leaves the key kept for Amazon, and a later try sends it there. Amazon's once-mark is taken again first
 * (SET NX), so no other try of the key can hand the email to Amazon from then on; only then is the kept sender moved
 * (SET XX), by the one try holding that mark. True only when both replies are exactly "OK" (CX-123 rule 24): a mark
 * another try holds, a kept sender gone, or any other reply sends nothing to Resend, and the caller tries again later.
 */
async function moveToResend(key: string): Promise<boolean> {
  try {
    const held = repliesFor(await redisPipeline([["SET", onceKey(key), "1", "NX", "EX", 86_400]]), 1);
    if (!held || held[0] !== "OK") return false;
    const moved = repliesFor(await redisPipeline([["SET", pinKey(key), "resend", "XX", "EX", PINNED_SENDER_SECONDS]]), 1);
    return !!moved && moved[0] === "OK";
  } catch {
    return false;
  }
}

/**
 * sendEmail for an email its caller tries again under the same idempotencyKey until a sender takes it (a PayPal
 * receipt, lib/paypal-delivery.ts). The sender is kept for the key (PINNED_SENDER_SECONDS) just before its first
 * request, and every later try goes only to it, so an email whose answer was lost is never sent again by the other
 * sender, which has never seen the key. A kept sender that is not ready now sends nothing: the caller tries again
 * later. A refusal Amazon gave (viaAmazon exactly false, nothing handed over) goes on to Resend in the same call, as
 * sendEmail falls over, and the key moves to Resend only in the guard's beforePost (moveToResend): a Resend that cannot
 * post leaves it kept for Amazon. An unknown answer (null) stays kept for Amazon. False
 * without a key; without Redis it is sendEmail. Every other email goes through sendEmail, unchanged.
 */
export async function sendEmailPinned(message: OneMessage, runtime: ResendTransportRuntime = {}): Promise<boolean> {
  const key = message.idempotencyKey;
  if (typeof key !== "string" || !key.trim()) return false;
  if (!isRedisConfigured()) return sendEmail(message, runtime);
  const to = oneAddress(message.to);
  if (!to) return false;
  if (!isSenderConfigured() || serviceMailKnownUnavailable(runtime)) return false;
  if (sesConfig() && (await sesReady())) {
    const kept = await keepSender(key, "ses");
    if (kept === "ses") {
      if (!(await metered(message.meter, 1))) return false;
      const amazon = await viaAmazon(message, to, key);
      if (amazon !== false) return amazon === true;
      // The key moves to Resend only once Resend is about to post (moveToResend, once; a resend of the same call after
      // a 429 finds it kept). The SES path already took its allowance, as in sendEmail.
      let moved = false;
      const toResendAfterAmazon = async () => {
        if (moved) return (await keepSender(key, "resend")) === "resend";
        moved = await moveToResend(key);
        return moved;
      };
      return viaResend(message, key, runtime, { preflight: async () => true, beforePost: toResendAfterAmazon });
    }
    if (kept !== "resend") return false;
  } else {
    // Kept as Amazon, which is not ready now, or not known: nothing goes to Resend.
    const kept = await keptSender(key);
    if (kept !== "resend" && kept !== "none") return false;
  }
  // Kept as Resend just before its request (the guard's last step before it), never in place of a kept Amazon.
  const toResend = async () => (await keepSender(key, "resend")) === "resend";
  if (isSesConfigured()) {
    if (!(await metered(message.meter, 1))) return false;
    return viaResend(message, key, runtime, { preflight: async () => true, beforePost: toResend });
  }
  const meter = lazyMeter(message.meter, 1);
  return viaResend(message, key, runtime, { preflight: meter.preflight, beforePost: async () => (await meter.beforePost()) && (await toResend()) });
}
