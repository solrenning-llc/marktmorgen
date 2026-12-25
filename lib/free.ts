/**
 * Giving something away for an email address, and the list that builds.
 *
 * The flow is the one every creator store has, with two differences that are
 * the point of doing it here:
 *
 *   1. The copy is sent to the address typed, and the address joins the list
 *      only when the link in that email is used. So every address on the list
 *      is one somebody really holds — no typos, no strangers signed up by a
 *      prankster — and a creator who later writes to the list is not writing
 *      into a void that hurts their sender reputation.
 *   2. Asking for the file and agreeing to hear from the creator are two
 *      different things, and the list keeps them apart. The box is never
 *      ticked for the visitor, and the export says, address by address, who
 *      ticked it.
 *
 * Records in Redis, every key hashed so no raw token or address rests in a
 * key name:
 *
 *   nl:free:claim:<hash>          -> who asked for what, 7 days
 *   nl:free:uses:<hash>           -> how often that link was used, 7 days
 *   nl:store:leads:<listId>       -> the list: address -> what we know
 *   nl:store:leads:<listId>:agreed -> how many on it ticked the box
 *
 * The list is keyed by the store's own list id, not by the sign-in address,
 * so moving the account to another address takes the list along untouched.
 */
import { admitOrders, settleAdmitted } from "@/lib/order-admission";
import { PERSON_ARG_BYTES, readFieldsWhole, valuesOf } from "@/lib/crm";
import { personKey } from "@/lib/person-key";
import { countOrder, storeOrdersThisMonth } from "@/lib/orders";
import { freeCopiesLimitFor } from "@/lib/order-rules";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, scanPage } from "@/lib/redis-reply";
import { isPaidUp } from "@/lib/billing";
import { csvCell } from "@/lib/csv";
import { type Listing, type Store, isFree } from "@/lib/store";
import { storeLiveFence } from "@/lib/store-live-cache";
import { givingWords } from "@/lib/buyer-words/giving";
import {
  type AddResult,
  LIST_PAGE_READ_BYTES,
  type ListRead,
  MAX_LEADS,
  agreedKey,
  leadsKey,
  mailable,
  parseContact,
  upsertContact,
  orderRoom,
  unsubKey,
  plainRead,
} from "@/lib/contacts";
import { INDEX_SECONDS, notesKey } from "@/lib/erasure-index";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { personReturned } from "@/lib/crm";
import { contactOpen } from "@/lib/store-contact";

export { MAX_LEADS };

/** How long the emailed link keeps working. */
export const CLAIM_TTL_SECONDS = 7 * 24 * 60 * 60;

/**
 * How many times one emailed link may be used.
 *
 * Enough for a download that fails halfway, a second device and a change of
 * mind. Not enough for a link pasted into a forum to become a public mirror
 * whose every download is counted against the creator's month.
 */
export const MAX_CLAIM_USES = 10;

/** Requests from one connection to one store, per hour. */
const IP_LIMIT = 20;
/**
 * Requests for one inbox, per hour, across every store.
 *
 * This is the one that matters: it is what stops anyone from using this form
 * to bury somebody else's inbox in emails they did not ask for.
 */
const ADDRESS_LIMIT = 5;
const RATE_WINDOW_SECONDS = 60 * 60;

async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function randomToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return Array.from(bytes)
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

export const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

const claimKey = async (token: string) =>
  `nl:free:claim:${(await sha256Hex(`nimbus-free-claim:${token}`)).slice(0, 40)}`;
const usesKey = async (token: string) =>
  `nl:free:uses:${(await sha256Hex(`nimbus-free-uses:${token}`)).slice(0, 40)}`;
const ipKey = async (ip: string, handle: string) =>
  `nl:rl:free:ip:${(await sha256Hex(`nimbus-free-ip:${ip}:${handle}`)).slice(0, 32)}`;
const addressKey = async (email: string) =>
  `nl:rl:free:addr:${(await sha256Hex(`nimbus-free-addr:${email}`)).slice(0, 32)}`;

/**
 * Whether a product can be given away from this store right now.
 *
 * Free is not the same as outside the subscription: handing files out costs
 * delivery, and the email that carries each one costs a send. So a free
 * product needs what a paid one needs from the creator — a subscription in
 * good standing, the trial included — and something behind it to hand over.
 * It does not need a Stripe account, because no money moves.
 */
export function canGiveProduct(store: Store, product: Listing): boolean {
  return (
    isFree(product) &&
    // A draft is not given away until it is published.
    !product.hidden &&
    product.recurring === null &&
    product.options.length === 0 &&
    (product.file !== null || product.link !== null) &&
    store.listId !== null &&
    isPaidUp(store) &&
    isRedisConfigured() &&
    isSenderConfigured()
  );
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

/** A whole number from one up after INCR, or null when the reply is not exactly that. */
function incremented(reply: unknown): number | null {
  const count = countOf(reply);
  return count !== null && count >= 1 ? count : null;
}

/**
 * Whether one more request fits in the hour: true or false on a count read in
 * its exact shape, null when the answer is missing, cut short or of another
 * shape, which is never taken as room (CX-123 rule 24).
 */
async function within(key: string, limit: number): Promise<boolean | null> {
  const both = repliesFor(
    await redisPipeline([
      ["SET", key, "0", "EX", RATE_WINDOW_SECONDS, "NX"],
      ["INCR", key],
    ]),
    2,
  );
  if (!both || (both[0] !== "OK" && both[0] !== null)) return null;
  const count = incremented(both[1]);
  return count === null ? null : count <= limit;
}

export type RequestResult = "sent" | "email" | "limited" | "unavailable" | "error";

export type Claim = {
  /** The store's address when the copy was asked for. */
  h: string;
  /** The product. */
  p: string;
  /** The address the copy was sent to. */
  e: string;
  /** Whether the box was ticked. */
  c: boolean;
  /** Whether the second box was ticked too, allowing their link use to be seen (lib/mail-clicks.ts). */
  k?: boolean;
  /** When it was asked for. */
  at: string;
  /** The affiliate the visit was credited to, where the store pays per free product claimed (lib/affiliate-leads.ts). */
  a?: string;
};

/** How long a deletion of a person may still be running after its first step, its print: lib/waitlist.ts ERASURE_SECONDS, longer than any function may run. */
const DELETION_SECONDS = 15 * 60;

/**
 * An emailed link's claim kept with its note (lib/erasure-index.ts noteForErasure), only while its person was not
 * deleted from the store in the last ARGV[3] seconds, on Redis's clock (#4683): a deletion writes its print first and
 * then takes what is noted, so a request that began before it leaves no address behind. KEYS: the claim, the store's
 * prints, the store's live key and the erasing index (lib/live-fence.ts: a claim is not kept either for a store erased
 * meanwhile) and, for a store that keeps notes, the person's; ARGV: the claim, its seconds, the fence's seconds, the
 * print, the store's ref ("" for a store from before ids, told by its statsId, when it has one), its erasing field and
 * that statsId, then the note's time, the time notes are let go before, and their seconds. 1 kept, -1 deleted that
 * recently or the store gone, -2 a print that is not whole seconds or a record that does not read: nothing written.
 * Billed 1 + 8.
 */
export const KEEP_CLAIM = `-- marktmorgen:free-claim-keep:v1
local at = redis.call("HGET", KEYS[2], ARGV[4])
if at then
  if not string.match(at, "^%d+$") then return -2 end
  if tonumber(at) >= tonumber(redis.call("TIME")[1]) - tonumber(ARGV[3]) then return -1 end
end
local held = redis.call("GET", KEYS[3])
if not held or redis.call("HEXISTS", KEYS[4], ARGV[6]) == 1 then return -1 end
if ARGV[5] ~= "" then
  if held ~= ARGV[5] then return -1 end
else
  local ok, record = pcall(cjson.decode, held)
  if not ok or type(record) ~= "table" then return -2 end
  if ARGV[7] ~= "" and record["statsId"] ~= ARGV[7] then return -1 end
end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[2])
if KEYS[5] then
  redis.call("ZADD", KEYS[5], ARGV[8], KEYS[1])
  redis.call("ZREMRANGEBYSCORE", KEYS[5], "-inf", ARGV[9])
  redis.call("EXPIRE", KEYS[5], ARGV[10])
end
return 1`;

/**
 * Whether the claim was kept; false when its person's deletion may still be running, or its store is gone or being
 * erased. Throws when that is not known. A store with no list gives nothing (canGiveProduct).
 */
async function keepClaim(store: Store, claimed: string, claim: Claim, startedAt: number): Promise<boolean> {
  const now = Date.now();
  const listId = store.listId as string;
  const fence = await storeLiveFence(store);
  const keys = [claimed, suppressedKey(listId), fence.live, fence.erasing, ...(store.statsId ? [notesKey(store.statsId, claim.e)] : [])];
  const seconds = DELETION_SECONDS + Math.max(0, Math.ceil((now - startedAt) / 1000));
  const reply = repliesFor(await redisPipeline([["EVAL", KEEP_CLAIM, keys.length, ...keys, JSON.stringify(claim), CLAIM_TTL_SECONDS, seconds, suppressionPrint(listId, claim.e), fence.statsId === "" ? fence.ref : "", fence.field, fence.statsId ?? "", now, now - INDEX_SECONDS * 1000, INDEX_SECONDS]]), 1)?.[0];
  if (reply !== 1 && reply !== -1) throw new UnknownReplyError("the keeping of a free copy's link");
  return reply === 1;
}

/**
 * Sends a free copy to the address typed.
 *
 * Nothing is added to the creator's list here. The address is only on its
 * way to being checked, and it joins the list when the link in the email is
 * used — which is the proof that whoever typed it holds that inbox.
 */
export async function requestCopy(input: {
  store: Store;
  product: Listing;
  email: string;
  consent: boolean;
  /** The second box, allowing their link use in sequences to be seen; only with the first. */
  clicks?: boolean;
  ip: string;
  origin: string;
  /** The affiliate a claim would be credited to once the link is used (lib/affiliate-leads.ts leadAffiliate). */
  lead?: string | null;
}): Promise<RequestResult> {
  const startedAt = Date.now();
  const { store, product, consent, ip, origin } = input;
  const raw = input.email.trim();
  if (!raw || raw.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(raw)) {
    return "email";
  }
  const email = normaliseEmail(raw);
  if (!canGiveProduct(store, product)) return "unavailable";

  const byConnection = await within(await ipKey(ip, store.handle), IP_LIMIT);
  if (byConnection === null) return "error";
  if (!byConnection) return "limited";
  const byAddress = await within(await addressKey(email), ADDRESS_LIMIT);
  if (byAddress === null) return "error";
  if (!byAddress) return "limited";
  // Free copies stop at what the month allows (lib/order-rules.ts): a trial's
  // figure in a free trial, nothing without a plan, and for a store that pays
  // its plan's figure, admitted with its paid orders (lib/order-admission.ts).
  const cap = freeCopiesLimitFor(store);
  // Unknown (a paying store whose billing window is not known): none given.
  const counted = await storeOrdersThisMonth(store);
  if (counted === null || counted >= cap) return "unavailable";
  const admitted = await admitOrders(store, 1);
  if (!admitted.ok) return "unavailable";

  const token = randomToken();
  const claim: Claim = {
    h: store.handle,
    p: product.id,
    e: email,
    c: consent,
    ...(consent && input.clicks ? { k: true } : {}),
    at: new Date().toISOString(),
    ...(input.lead && /^[0-9a-f]{12}$/.test(input.lead) ? { a: input.lead } : {}),
  };
  const claimed = await claimKey(token);
  if (!(await keepClaim(store, claimed, claim, startedAt))) {
    await settleAdmitted(store, admitted.hour);
    return "error";
  }

  const name = store.name;
  const g = givingWords(store.language);
  const link = `${origin}/@${store.handle}/free?token=${token}`;
  const sent = await sendEmail({ meter: { by: "order", store },
    from: `"${displayName(name)} via Marktmorgen" <${senderAddress()}>`,
    to: email,
    subject: g.freeSubject(product.title),
    text: [
      g.freeAsked(name, product.title),
      "",
      link,
      "",
      g.freeOpen,
      "",
      consent ? g.freeConsented(name) : g.freeNotConsented(name),
      "",
      g.freeIgnore,
      "",
      // Replies do not reach the store, and its own address is never handed to whoever typed one: when its page has
      // the contact form open (lib/store-contact.ts), this is how to write to it (755 [STN2]).
      ...(contactOpen(store) ? [g.freeContact(name, `${origin}/@${store.handle}#contact`), ""] : []),
      g.freeSentBy(name),
    ].join("\n"),
  });
  // One of the month's orders (lib/orders.ts): nothing was paid, so it always counts. A count not confirmed keeps
  // the room it was admitted with until its hours end, never given back as if counted. A free copy has no recount:
  // past those hours that one copy is in neither the count nor the room (one per copy whose every try failed).
  const tally = sent ? await countOrder(store, `free:${token}`, 0) : false;
  if (tally !== "unknown") await settleAdmitted(store, admitted.hour);
  return sent ? "sent" : "error";
}

/** What an emailed link names, without spending anything. For the page. */
export async function readClaim(
  token: string,
): Promise<{ handle: string; productId: string } | null> {
  if (!TOKEN_PATTERN.test(token) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", await claimKey(token)]]);
  const claim = parseClaim(raw);
  return claim ? { handle: claim.h, productId: claim.p } : null;
}

/** The whole of what an emailed link names, address included, without spending anything. */
export async function readClaimFull(token: string): Promise<Claim | null> {
  if (!TOKEN_PATTERN.test(token) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", await claimKey(token)]]);
  return parseClaim(raw);
}

function parseClaim(raw: unknown): Claim | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Claim>;
    if (typeof value.h !== "string" || typeof value.p !== "string") return null;
    if (typeof value.e !== "string" || !EMAIL_PATTERN.test(value.e)) return null;
    return {
      h: value.h,
      p: value.p,
      e: value.e,
      c: value.c === true,
      ...(value.c === true && value.k === true ? { k: true } : {}),
      at: typeof value.at === "string" ? value.at : "",
      ...(typeof value.a === "string" && /^[0-9a-f]{12}$/.test(value.a) ? { a: value.a } : {}),
    };
  } catch {
    return null;
  }
}

export type UseResult =
  | { ok: true; claim: Claim }
  | { ok: false; reason: "expired" | "spent" };

/**
 * Counts one use of an emailed link, and says whether it is still good.
 *
 * Each reply is read only in its exact shape (CX-123 rule 24): a claim that is
 * not a string or nothing, or a use count that is not a whole number, throws
 * UnknownReplyError. A count nobody read is never a good link: `Number(x) >
 * MAX_CLAIM_USES` was false for NaN, so a used-up link answered good again
 * (sweep A2). The download route says it as a temporary error.
 */
export async function spendClaim(token: string): Promise<UseResult> {
  if (!TOKEN_PATTERN.test(token) || !isRedisConfigured()) {
    return { ok: false, reason: "expired" };
  }
  const key = await claimKey(token);
  const read = repliesFor(await redisPipeline([["GET", key]]), 1);
  if (!read || (read[0] !== null && typeof read[0] !== "string")) throw new UnknownReplyError("a free copy's claim");
  const claim = parseClaim(read[0]);
  if (!claim) return { ok: false, reason: "expired" };

  const uses = await usesKey(token);
  const both = repliesFor(
    await redisPipeline([
      ["INCR", uses],
      ["EXPIRE", uses, CLAIM_TTL_SECONDS],
    ]),
    2,
  );
  // A use that cannot be counted hands nothing out; it is neither "expired"
  // nor "spent", so it is said as not done (CX-123 rule 24).
  const count = both ? incremented(both[0]) : null;
  if (count === null) throw new UnknownReplyError("a free link's uses");
  if (count > MAX_CLAIM_USES) return { ok: false, reason: "spent" };
  return { ok: true, claim };
}

/**
 * Puts a confirmed address on the store's list.
 *
 * Called when the emailed link is used, never before. Agreeing is kept once
 * given: asking for a second free thing without ticking the box again is not
 * a withdrawal, and withdrawing is done by unsubscribing from the creator's
 * own emails, which is where that choice belongs.
 *
 * Never throws. A list that cannot be written must not cost somebody the file
 * they were promised.
 */
export async function recordLead(
  store: Store,
  claim: Claim,
  title: string,
): Promise<AddResult | null> {
  if (!store.listId || !isRedisConfigured()) return null;
  // A free product claimed through the emailed link: they came back on their own, so the CRM may keep fields about them
  // again (lib/crm.ts, personReturned; C3-125).
  // When they asked for the copy, not when the link was used: an old link used again is not a return (Codex D, #2287).
  await personReturned(store.statsId, claim.e, Date.parse(claim.at));
  try {
    // A free copy is an order: its contact is counted at what it really adds (lib/order-data.ts).
    const result = await upsertContact(store.listId, claim.e, {
      agreed: claim.c,
      explicit: claim.c,
      clicks: claim.k === true,
      source: "free",
      sid: store.sid,
      productId: claim.p,
      title,
      at: claim.at,
    }, orderRoom(store));
    if (result.full) console.error("a store's list is full", store.handle);
    return result;
  } catch (error) {
    console.error("could not record an address on a list", error);
    return null;
  }
}

export type ListSize = { total: number; agreed: number; full: boolean };

/** A counter kept with GET/INCR: nothing yet is 0; a whole number as Redis sends it; anything else unknown (null). */
function counterOf(reply: unknown): number | null {
  if (reply === null) return 0;
  if (typeof reply === "number") return Number.isSafeInteger(reply) ? reply : null;
  if (typeof reply !== "string" || !/^-?\d{1,15}$/.test(reply)) return null;
  return Number(reply);
}

/**
 * How many addresses the list holds, and how many may be written to.
 *
 * The same counts as lib/contacts.ts listCounts, read only in their exact
 * shape: an unknown read throws (UnknownReplyError, or the read's own error),
 * never a list of 0, because the store export is priced from this total
 * (lib/store-export.ts exportShape) and the studio shows it (sweep A2).
 */
export async function listSize(store: Store): Promise<ListSize> {
  if (!store.listId || !isRedisConfigured()) return { total: 0, agreed: 0, full: false };
  const replies = repliesFor(
    await redisPipeline([
      ["HLEN", leadsKey(store.listId)],
      ["GET", agreedKey(store.listId)],
      ["GET", unsubKey(store.listId)],
    ]),
    3,
  );
  const total = replies ? countOf(replies[0]) : null;
  const agreed = replies ? counterOf(replies[1]) : null;
  const left = replies ? counterOf(replies[2]) : null;
  if (total === null || agreed === null || left === null) throw new UnknownReplyError("a list's size");
  const a = Math.min(total, agreed);
  const l = Math.min(a, Math.max(0, left));
  return { total, agreed: a - l, full: total >= MAX_LEADS };
}

/**
 * One spreadsheet cell.
 *
 * Quoted always, and a leading character a spreadsheet would read as a
 * formula is defused, because an address, a product name — or a name or a
 * label an import brought from another platform's file (lib/imports.ts) — is
 * text somebody else typed and it must never run as a command on the
 * creator's computer. The rule is lib/csv.ts's, which also looks past
 * leading spaces (" =HYPERLINK(…)").
 */
function cell(value: string): string {
  return csvCell(value);
}

/**
 * The people whose fields' values listAsCsv reads in one go: a read a field
 * for each of them, gathered across the walk's pages, so the reads never
 * depend on how many contacts a page of HSCAN holds (COUNT is only a hint;
 * third cost review of #3354).
 */
export const LIST_VALUES_PER_READ = 1_000;

/**
 * What listAsCsv reads beside the list's own pages: the store's fields'
 * values for the people on it, a read a field for each LIST_VALUES_PER_READ
 * of them, each person's key sent with each field once (lib/crm.ts,
 * valuesOf). Priced into a whole export before it is read
 * (lib/store-export.ts, exportShape). The fields and the list's length are
 * read exactly (CX-123 rule 24): an unknown answer throws, never a shape
 * without them (second cost review of #3354).
 */
export async function listValuesShape(store: Store): Promise<{ bytes: number; commands: number }> {
  const fields = (await readFieldsWhole(store.statsId)).length;
  if (!fields || !store.listId || !isRedisConfigured()) return { bytes: 0, commands: 0 };
  const contacts = countOf(repliesFor(await redisPipeline([["HLEN", leadsKey(store.listId)]]), 1)?.[0]);
  if (contacts === null) throw new UnknownReplyError("a list's HLEN");
  return { bytes: contacts * fields * PERSON_ARG_BYTES, commands: Math.ceil(contacts / LIST_VALUES_PER_READ) * fields };
}

/**
 * The whole list as CSV, ready for any email tool.
 *
 * Read in pages, so a large list never has to fit in one answer from Redis.
 * With `onlyAgreed`, the file holds only the people who ticked the box —
 * the ones a creator in Europe may write to about anything new.
 *
 * Whole or not at all (rules 24 and 30, review of #2921): a page that does not
 * read, or a walk not at its end after its page ceiling, throws
 * UnknownReplyError, never a shorter list handed over as the list. The
 * download then answers that the list could not be read just now
 * (app/api/store/leads/route.ts), and the store's whole export says that part
 * could not be read (lib/store-export.ts).
 *
 * The store's fields' values are read for the people the file holds only
 * (lib/crm.ts, valuesOf), never the whole of a field's values, which outlive
 * a person's leaving the list (second cost review of #3354): gathered across
 * the walk's pages, LIST_VALUES_PER_READ people at a read, and each address
 * read once however often HSCAN hands it back, as listValuesShape prices
 * them (third cost review of #3354);
 * the fields themselves are read exactly too, so a file never goes without a
 * column it should have. Every read goes through `through`: a download's
 * metered read holds its units before it is made (lib/list-download.ts).
 */
export async function listAsCsv(store: Store, onlyAgreed: boolean, through: ListRead = plainRead): Promise<string> {
  const fields = await readFieldsWhole(store.statsId);
  const rows = [
    // And the store's own fields, each a column of its own (lib/crm-rules.ts).
    ["email", "agreed_to_emails", "agreed_at", "first_at", "last_at", "asked_for", "unsubscribed_at", "name", "tags", "source", "imported_at", ...fields.map((f) => f.name)]
      .map(cell)
      .join(","),
  ];
  if (!store.listId || !isRedisConfigured()) return `${rows.join("\r\n")}\r\n`;

  const key = leadsKey(store.listId);
  const statsId = store.statsId;
  // By address: HSCAN may hand the same field back twice during a walk, and the file holds each address once, as
  // last read: its contact's cells, or null when that reading is not one the file holds.
  const byEmail = new Map<string, string | null>();
  // An address's fields' values, as cells, once read: a later reading of it keeps them, never reads them again.
  const valued = new Map<string, string>();
  // The addresses whose values are still to be read, in the order they came.
  const waiting = new Set<string>();
  const readValues = async (count: number) => {
    const batch = [...waiting].slice(0, count);
    for (const email of batch) waiting.delete(email);
    const values = statsId && fields.length ? await valuesOf(statsId, fields, batch.map((email) => personKey(statsId, email)), through) : {};
    batch.forEach((email, k) => valued.set(email, fields.map((f) => cell(values[f.id]?.[k] ?? "")).join(",")));
  };
  // Kept but unreadable, by address (a later reading of the same field that reads takes it off): counted and said.
  const unreadable = new Set<string>();
  let cursor = "0";
  // Bounded, so a cursor that never comes back to zero cannot hold the
  // function forever; a list not read to its end by then is unknown.
  const pages = Math.ceil(MAX_LEADS / 500) + 10;
  for (let page = 0; ; page += 1) {
    // At or past it, a whole number of pages whatever MAX_LEADS is (review of #3134, L4).
    if (page >= pages) throw new UnknownReplyError(`a list's HSCAN, not at its end after ${pages} pages,`);
    const read = scanPage(await through([["HSCAN", key, cursor, "COUNT", 1000]], LIST_PAGE_READ_BYTES));
    if (!read || read.items.length % 2 !== 0) throw new UnknownReplyError("a list's HSCAN");
    cursor = read.next;
    const flat = read.items;
    for (let i = 0; i + 1 < flat.length; i += 2) {
      const email = flat[i];
      const lead = parseContact(flat[i + 1]);
      if (!lead) {
        unreadable.add(email);
        byEmail.delete(email);
        // Left out of the file, so its values are not read (a later reading that reads puts it back in line).
        waiting.delete(email);
        continue;
      }
      unreadable.delete(email);
      if (onlyAgreed && !mailable(lead)) {
        byEmail.set(email, null);
        waiting.delete(email);
        continue;
      }
      byEmail.set(
        email,
        [
          email,
          lead.agreed ? "yes" : "no",
          lead.agreedAt,
          lead.firstAt,
          lead.lastAt,
          lead.titles.join("; "),
          lead.unsubAt,
          lead.name,
          lead.tags.join("; "),
          lead.source,
          lead.importedAt,
        ]
          .map(cell)
          .join(","),
      );
      if (!valued.has(email)) waiting.add(email);
    }
    while (waiting.size >= LIST_VALUES_PER_READ) await readValues(LIST_VALUES_PER_READ);
    if (cursor === "0") break;
  }
  if (waiting.size) await readValues(waiting.size);
  for (const [email, row] of byEmail) if (row !== null) rows.push(fields.length ? `${row},${valued.get(email)}` : row);
  const csv = `${rows.join("\r\n")}\r\n`;
  if (unreadable.size) throw new ListNotWholeError(csv, unreadable.size);
  return csv;
}

/**
 * listAsCsv's list holds contacts kept but unreadable (CX-123 rule 24): the
 * file of the readable ones is never handed over as the whole list without a
 * word. It carries that file and how many could not be read, so a caller
 * that can say so hands it over saying so (the download's "-partial" file,
 * app/api/store/leads/route.ts; the store export's contactsNote,
 * lib/store-export.ts), and any other caller fails as for a list it could
 * not read.
 */
export class ListNotWholeError extends Error {
  readonly csv: string;
  readonly unreadable: number;
  constructor(csv: string, unreadable: number) {
    super(`${unreadable} contact(s) on a list could not be read`);
    this.name = "ListNotWholeError";
    this.csv = csv;
    this.unreadable = unreadable;
  }
}
