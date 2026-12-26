/**
 * A store's list: everyone who gave the creator their address, and whether
 * they agreed to hear more.
 *
 * Three ways onto it as someone the creator may write to, and none of them is
 * a box ticked for anyone:
 *
 *   - asking for something free and ticking "also send me emails", then using
 *     the link we emailed (so the address is proved);
 *   - buying something and ticking the same box on the store page;
 *   - being imported by the creator, who confirms each time that the people
 *     on their file agreed to hear from them.
 *
 * One way off of their own: the unsubscribe link in every email, which works
 * in one press and is kept for good. Nothing — an import, a later purchase
 * without the box — puts somebody back on who left, except that person
 * ticking the box again.
 *
 * And one way off that is not theirs to press: an address the sender could
 * not deliver to, for good, or whose owner marked an email as spam, is taken
 * off the same way and for the same length of time (stopWriting, below, and
 * lib/mail-health.ts for why).
 *
 *   nl:store:leads:<listId>          address -> Contact (JSON)
 *   nl:store:leads:<listId>:agreed   how many agreed, ever
 *   nl:store:leads:<listId>:unsub    how many of those have since left
 *   nl:mail:unsub:<token>            listId|address|handle, for the link in an email
 *   nl:erased:<listId>               one-way fingerprints of the addresses deleted from the store (lib/suppression.ts)
 *
 * And one way off for good, by the person or the creator: deleting them
 * (lib/person-erasure.ts). Their row and its token go; what stays is a
 * fingerprint of the address, so nothing but their own yes, given again,
 * puts them back on as someone who may be written to (forgetContactPerson).
 */
import { stringList } from "@/lib/redis-reply";
import { createHash, randomBytes } from "node:crypto";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor } from "@/lib/redis-reply";
import { MAX_CONTACT_NAME, MAX_IMPORT, MAX_LEADS, leadsKey, readTags } from "@/lib/contact-rules";
import { liftCommand, suppressCommand, suppressedAmongCommand, suppressedKey, suppressionPrint, wholeErasedReply } from "@/lib/suppression";
import { NO_COMPANY_MARK, companyGoneKey } from "@/lib/crm-companies";
import { joinedCommands } from "@/lib/joined-stores";
import { DataRoomError, type DataStore, countData, dataKey, giveData, needData } from "@/lib/store-data";
import { type DataOwner, fieldReleaseBytes, orderWriteIfSame, releaseOrderData } from "@/lib/order-data";
import { CONTACT_IMPORT_WORK } from "@/lib/contact-import-rules";
import { DATA_STEP_BYTES, dataBytes, utf8Length } from "@/lib/store-data-rules";
import { UnknownReply, exactReplies, replyCount } from "@/lib/redis-exact";

/** How many product names one address keeps. */
const MAX_TITLES = 20;

// Re-exported so the many callers that import them from here keep working;
// they are declared in lib/contact-rules.ts, which a page may import too.
export { MAX_IMPORT, MAX_LEADS };

export type ContactSource = "free" | "buyer" | "import";

export type Contact = {
  /** Agreed to hear from the creator. */
  agreed: boolean;
  agreedAt: string;
  firstAt: string;
  lastAt: string;
  /** What they asked for or bought, by the name it had at the time. */
  titles: string[];
  /** The same, by product id, so a list can be narrowed to one product. */
  ids: string[];
  /** How they first agreed. */
  source: ContactSource | "";
  /** Left through the unsubscribe link, or was taken off (see `gone`). Kept for good. */
  unsub: boolean;
  unsubAt: string;
  /**
   * Why, when it was not their own unsubscribe: the address bounced for
   * good, they marked an email as spam, or the email service refused the
   * address itself when an email to the list was handed to it (lib/mail.ts
   * sendTo). Absent when they left themselves.
   */
  gone?: "bounced" | "complained" | "refused";
  /** The token in their unsubscribe link, made the first time they are sent to. */
  t: string;
  /** Their name, when an import brought one (lib/imports.ts). "" when unknown. */
  name: string;
  /** Labels an import brought with them, as the creator's old platform had them. */
  tags: string[];
  /** When an import brought them or marked them as agreeing; "" when none did. */
  importedAt: string;
  /**
   * When they allowed the creator to see which links in a sequence's emails
   * they use (lib/mail-clicks.ts), by ticking a box of its own when they
   * joined; absent when they did not, or took it back. Never set by an import.
   */
  clicks?: string;
  /**
   * Where the contact's room is counted (lib/store-data.ts): "c" the
   * contacts' slot (a sign-up, an import, the API), "o" the orders' part (put
   * on the list by an order, lib/order-data.ts). Set when the contact is
   * first written and kept for good, so deleting it gives its room back
   * where it was taken. Absent on contacts written before 4 November 2026,
   * whose room is not known to be in either and is left counted.
   */
  r?: "c" | "o";
};

// Labels' rules live with the list's other pure rules, so a page may read them too (99 [E2-TAG-BROADCAST]).
export { MAX_CONTACT_NAME, MAX_CONTACT_TAGS, MAX_TAG_LENGTH, readTags } from "@/lib/contact-rules";

/**
 * What contacts take in the store's data room (lib/store-data.ts), all in
 * one slot. A contact put on the list by an order is part of what the order
 * left, so those writes pass `room` as orderRoom(store) and are written by
 * lib/order-data.ts, which charges the room what each really adds (a buyer
 * already on the list, only what their record grew by); every other way on
 * (a sign-up, an import, the API, labels a sequence adds) takes what it grows
 * the list by first, and is refused with DataRoomError when it does not fit.
 * A contact counts for its record and, from the start, the unsubscribe link
 * it will be given (TOKEN_BYTES) and the few flags leaving adds. `room` null
 * is for the company's own lists, which are not a store's.
 */
const CONTACTS_SLOT = "ct";
/** The orders' part of the room (lib/order-data.ts), where a contact an order put on the list is counted. */
const ORDERS_SLOT = "o";
export const TOKEN_BYTES = dataBytes(["0".repeat(40), "x".repeat(40 + 254 + 40)], 1) + 64;
/**
 * A contact's record as the contacts' slot counts it: without its
 * unsubscribe token and what leaving adds, which TOKEN_BYTES holds for it
 * from the start and which are written without being counted again. So what
 * the slot holds for a contact is always contactBytes of it, and deleting it
 * gives back exactly that.
 */
function countedJson(contact: Contact): string {
  const { t: _t, unsub: _u, unsubAt: _a, gone: _g, ...rest } = contact;
  void _t;
  void _u;
  void _a;
  void _g;
  return JSON.stringify(rest);
}
const contactBytes = (contact: Contact | null) => (contact ? dataBytes([countedJson(contact)], 1) + TOKEN_BYTES : 0);

/**
 * What a write grows a contact counted in the orders' part by, the way
 * lib/order-data.ts counts a value made longer: what it grew by and a quarter
 * more, rounded up. A record made shorter gives nothing back there, as an
 * order's own write does not, so what a deletion gives back (its field's own
 * share, rounded down) is never more than all its writes took.
 */
function orderGrowth(before: Contact, next: Contact): number {
  const grown = utf8Length(JSON.stringify(next)) - utf8Length(JSON.stringify(before));
  return grown > 0 ? Math.ceil((grown * 5) / 4 / DATA_STEP_BYTES) * DATA_STEP_BYTES : 0;
}

/** A contact as it is written: where its room is counted, set once when it is first written (Contact.r). */
function placed(next: Contact, before: Contact | null, byOrder: boolean): Contact {
  const { r: _r, ...rest } = next;
  void _r;
  const r = before ? before.r : byOrder ? "o" : "c";
  return r ? { ...rest, r } : rest;
}

type ContactPair = { before: Contact | null; next: Contact };
const inOrders = (pair: ContactPair) => pair.before?.r === "o";
/** What one write takes first: in the orders' part for a contact counted there, in the contacts' slot otherwise. */
const pairCharge = (pair: ContactPair) => (inOrders(pair) ? orderGrowth(pair.before!, pair.next) : Math.max(0, contactBytes(pair.next) - contactBytes(pair.before)));

/** The changes to the room for these amounts, by where each pair is counted. */
function roomChanges(pairs: ContactPair[], amount: (pair: ContactPair) => number): { slot: string; bytes: number }[] {
  const contacts = pairs.filter((p) => !inOrders(p)).reduce((sum, p) => sum + amount(p), 0);
  const orders = pairs.filter(inOrders).reduce((sum, p) => sum + amount(p), 0);
  return [...(contacts > 0 ? [{ slot: CONTACTS_SLOT, bytes: contacts }] : []), ...(orders > 0 ? [{ slot: ORDERS_SLOT, bytes: orders }] : [])];
}

/**
 * An order's writes, marked as such by orderRoom and nothing else. It used to
 * be told apart by having an `order` field, but every store record has one
 * (the order of its page's parts), so a write passed the whole store was taken
 * for an order's: not charged first, and written through lib/order-data.ts
 * with no owner, so never counted (edge tests of 4 November 2026).
 */
const ORDER_ROOM: unique symbol = Symbol("an order's contact writes");
export type OrderRoom = { readonly [ORDER_ROOM]: true; readonly order: DataStore };
/**
 * The room for contacts an order puts on the list: charged by
 * lib/order-data.ts at what each really adds; a contact already counted in
 * the contacts' slot stays counted there, at what the order changed.
 */
export function orderRoom(owner: DataStore): OrderRoom {
  return { [ORDER_ROOM]: true, order: owner };
}
const isOrderRoom = (room: ContactRoom): room is OrderRoom => room !== null && (room as Partial<OrderRoom>)[ORDER_ROOM] === true;

/** Who a contact's write is counted for: the store's room, an order of the store's (orderRoom), or nobody (the company's own lists). */
export type ContactRoom = DataStore | OrderRoom | null;

/** Takes what writing these contacts over what they were grows the list by; nothing when the writes are an order's. */
async function needContacts(room: ContactRoom, pairs: ContactPair[]): Promise<void> {
  if (!room || isOrderRoom(room)) return;
  const changes = roomChanges(pairs, pairCharge);
  if (changes.length) await needData(room, changes);
}

/**
 * Puts the room right after writes needContacts was charged for: gives back
 * the growth of each one not written (it lost the race, and is charged again
 * when tried again), and what each one written shrank the record by (a label
 * taken off). Nothing when the writes are an order's.
 */
async function settleContacts(room: ContactRoom, pairs: ContactPair[], written: boolean[]): Promise<void> {
  if (!room || isOrderRoom(room)) return;
  const at = new Map(pairs.map((p, i) => [p, i]));
  // Not written: what it took goes back. Written smaller: only the contacts' slot gives the difference back.
  const back = roomChanges(pairs, (p) => (written[at.get(p)!] ? (inOrders(p) ? 0 : Math.max(0, contactBytes(p.before) - contactBytes(p.next))) : pairCharge(p)));
  if (back.length) await giveData(room, back);
}

/**
 * An order's write to a contact counted in the contacts' slot: never refused
 * (the order's room was held at its checkout and what it did not use is let
 * go), and counted there at what it changes. What it grows by is counted
 * BEFORE the write, and the write is made only once that count is confirmed
 * (Codex X6 on #2576: counted after, a lost count left the stored growth
 * uncounted): an unknown count throws UnknownReplyError, nothing written,
 * the slot erring fuller if it landed after all. Returns the growth, for
 * settleOrderWrite. A store with no room's key has nothing to count.
 */
async function countOrderWrite(owner: DataStore, before: Contact, next: Contact): Promise<number> {
  const grown = contactBytes(next) - contactBytes(before);
  if (grown > 0 && dataKey(owner) && !(await countData(owner, [{ slot: CONTACTS_SLOT, bytes: grown }])).ok) {
    throw new UnknownReplyError("the contacts' room, counted before an order's write");
  }
  return grown;
}

/**
 * After that write: written smaller, the slot gives back what it shrank by;
 * not written, what was counted before goes back. A give-back that is lost
 * leaves the slot fuller, never emptier.
 */
async function settleOrderWrite(owner: DataStore, grown: number, written: boolean): Promise<void> {
  const back = written ? -grown : grown;
  if (back > 0 && dataKey(owner)) await giveData(owner, [{ slot: CONTACTS_SLOT, bytes: back }]);
}

// The list's key lives in lib/contact-rules.ts (no imports), so a sender that only needs to read a row, such as the
// community announcements (lib/community-mail.ts), does not pull in sign-in and email.
export { leadsKey };
export const agreedKey = (listId: string) => `nl:store:leads:${listId}:agreed`;
export const unsubKey = (listId: string) => `nl:store:leads:${listId}:unsub`;
export const tokenKey = (token: string) => `nl:mail:unsub:${token}`;
export const UNSUB_TOKEN = /^[0-9a-f]{40}$/;

export function parseContact(raw: unknown): Contact | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    const value = JSON.parse(raw) as Partial<Contact> | null;
    // Another value, or a leaving that is neither yes nor no, is not a contact: read as one, it would be one who never left.
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    if (value.unsub !== undefined && typeof value.unsub !== "boolean") return null;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((t): t is string => typeof t === "string").slice(-MAX_TITLES) : []);
    return {
      agreed: value.agreed === true,
      agreedAt: typeof value.agreedAt === "string" ? value.agreedAt : "",
      firstAt: typeof value.firstAt === "string" ? value.firstAt : "",
      lastAt: typeof value.lastAt === "string" ? value.lastAt : "",
      titles: list(value.titles),
      ids: list(value.ids),
      source: value.source === "free" || value.source === "buyer" || value.source === "import" ? value.source : "",
      unsub: value.unsub === true,
      unsubAt: typeof value.unsubAt === "string" ? value.unsubAt : "",
      ...(value.unsub === true && (value.gone === "bounced" || value.gone === "complained" || value.gone === "refused") ? { gone: value.gone } : {}),
      t: typeof value.t === "string" && UNSUB_TOKEN.test(value.t) ? value.t : "",
      // Contacts written before imports kept names and labels have neither.
      name: typeof value.name === "string" ? value.name.slice(0, MAX_CONTACT_NAME) : "",
      tags: Array.isArray(value.tags) ? readTags(value.tags.filter((t): t is string => typeof t === "string")) : [],
      importedAt: typeof value.importedAt === "string" ? value.importedAt : "",
      ...(typeof value.clicks === "string" && value.clicks ? { clicks: value.clicks } : {}),
      ...(value.r === "c" || value.r === "o" ? { r: value.r } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Whether an address has a row on the list that does not read as a contact (#4205). It may hold an unsubscribe, a
 * complaint, a link's token or what they bought, so it is unknown: never "not on the list", and never written over with
 * a yes the person did not give here themselves, just now. Until then, or until they leave, the row stays as it is, and
 * nobody is emailed from it.
 */
export function unreadContact(raw: unknown): boolean {
  return raw !== null && raw !== undefined && parseContact(raw) === null;
}

/**
 * The unsubscribe link's token still in the text of a row that does not read, or "": its own record holds the address
 * (tokenKey), and nothing else leads to it, so it is kept when the row is written over and goes when the person is
 * deleted.
 */
const tokenIn = (raw: unknown): string => (typeof raw === "string" ? /"t"\s*:\s*"([0-9a-f]{40})"/.exec(raw)?.[1] : undefined) ?? "";

/**
 * How lately a person's own yes was given to stand over a row that does not read: an older one may be from before they
 * left. Its time is the order's or the request's, so one whose payment or email took longer than this counts as older.
 */
const FRESH_YES_MS = 60_000;

/** What is known of the person behind a row that does not read when they leave: only that. It is written over the row, so they stay off. */
const nothingKnown = (t: string): Contact => ({ agreed: false, agreedAt: "", firstAt: "", lastAt: "", titles: [], ids: [], source: "", unsub: false, unsubAt: "", t, name: "", tags: [], importedAt: "" });

/** Whether the creator may email this person now. */
export function mailable(contact: Contact): boolean {
  return contact.agreed && !contact.unsub;
}

export type AddResult = {
  /** Now on the list as someone who may be written to, and was not before. */
  joined: boolean;
  /** Newly recorded as having got or bought this product. */
  gotProduct: boolean;
  full: boolean;
  /**
   * A fenced write (upsertContact's `fence`) refused, nothing written: the fence was gone at the write, an erasure
   * print to lift was written in or after the second the fence was issued, or a deletion this yes does not postdate
   * was found (#4268).
   */
  gone?: true;
  /** Their own yes put them back after a deletion: the mark of it was there, and this write took it away. */
  lifted?: true;
};

/**
 * Puts an address on the list, or updates it.
 *
 * `agreed` is what this person said this time. An explicit yes — the box
 * ticked by them — also undoes an earlier unsubscribe; an import never does.
 */
export async function upsertContact(
  listId: string,
  rawEmail: string,
  input: {
    agreed: boolean;
    explicit: boolean;
    source: ContactSource;
    productId?: string;
    title?: string;
    at?: string;
    /** They also ticked the box allowing their link use to be seen (lib/mail-clicks.ts). */
    clicks?: boolean;
    /** The store's id, given when the person typed the address themselves, so asking to be deleted from every store finds this one (lib/joined-stores.ts). */
    sid?: string;
    /**
     * The confirmation link a yes was given by, which the person's erasure deletes, and the lifetime it was set with
     * (EX seconds). Checked in one step with the write, together with the row and the deleted mark being as read
     * (CONTACT_FENCED_WRITE_IF): the link gone, or an erasure print written in or after the second the link was
     * issued, and nothing is written; the answer says `gone`, never retried. Not for an order's room.
     */
    fence?: { key: string; seconds: number };
  },
  /** The store whose data room the contact takes from; orderRoom(store) for one an order put on (lib/order-data.ts); null for the company's own lists. */
  room: ContactRoom,
  payRound?: () => Promise<boolean>,
): Promise<AddResult> {
  const none = { joined: false, gotProduct: false, full: false };
  if (!isRedisConfigured() || !listId) return none;
  const email = normaliseEmail(rawEmail);
  if (!email || email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email)) return none;
  const key = leadsKey(listId);
  // Written only while the row and the address's deleted mark are still as read (writeContactIf): an unsubscribe,
  // a complaint or a deletion that lands in between is never written over (consent audit of 9 November 2026).
  // What changed meanwhile is read again and decided again; a deletion that landed since the first read wins.
  let deletedAtFirst: boolean | null = null;
  // A sign-up a public request pays for (a store's own room, not an order's): its first round, and the read back of an
  // answer in another shape, fit what that request pays for; each round more, after a row changed meanwhile, is paid
  // first, one public request of the store's (`payRound`), or not made: refused, for the visitor to try again (Codex Z
  // on #3448, 6751568157). An order's goes round CONTACT_WRITE_TRIES times, inside the order's own compute.
  const publicRoom = room !== null && !isOrderRoom(room);
  // A fenced write (#4268) is never an order's; one refused by a deletion says so (`gone`), as one refused by its fence.
  const fence = input.fence && !(room && isOrderRoom(room)) ? input.fence : undefined;
  const refused: AddResult = fence ? { ...none, gone: true } : none;
  for (let round = 0; round < CONTACT_WRITE_TRIES; round += 1) {
    if (round > 0 && publicRoom && !(payRound && (await payRound().catch(() => false)))) break;
    const replies = repliesFor(await redisPipeline([
      ["HGET", key, email],
      ["HLEN", key],
      ["HGET", suppressedKey(listId), suppressionPrint(listId, email)],
    ]), 3);
    // HGET answers text or nothing, HLEN a count. Any other shape, or fewer replies than commands, is
    // unknown (CX-123 rule 24): never "not on the list" (which wrote someone who unsubscribed back as a new contact who
    // agreed, without why they were taken off or their link's token), never room on a full list, never "not deleted".
    const raw = replies?.[0];
    const size = countOf(replies?.[1]);
    // When they were deleted: the mark holds the second (lib/suppression.ts, suppressCommand), or nothing when they were not.
    const mark = replies?.[2];
    if (!replies || (raw !== null && typeof raw !== "string") || size === null || (mark !== null && typeof mark !== "string")) {
      throw new UnknownReplyError("a contact's row, the list's size or whether the address was deleted");
    }
    const before = parseContact(raw);
    if (!before && size >= MAX_LEADS) return { ...none, full: true };

    const now = new Date().toISOString();
    const wasMailable = before ? mailable(before) : false;
    // Somebody deleted from this store is kept, by a fingerprint, from being
    // written to again: only their own yes, given after the deletion, lifts it.
    // A purchase without the box, made after it, still records the purchase, as
    // anyone's does.
    const deleted = mark !== null;
    // Deleted between an earlier read and its write: what was read before the deletion is never written after it.
    if (deletedAtFirst === null) deletedAtFirst = deleted;
    else if (deleted && !deletedAtFirst) return refused;
    // What this call writes happened when `at` says (the order, the tick), or, with no `at`, now: after the mark,
    // which was already there when it was read. Something from before the deletion, or from its same second, is
    // never written after it: a thank-you page of an older order reloaded, a download link opened again. A mark in
    // another shape is not known to be older, so nothing is written either.
    // A fenced own yes (#4268) is placed by CONTACT_FENCED_WRITE_IF instead, against its link's issue time on Redis's
    // clock, the mark's own: the app's `at` may run behind it, which would refuse a fresh yes. Its shape is still read here.
    const ownYes = input.agreed && input.explicit;
    if (deleted && !afterDeletion(mark, fence && ownYes ? undefined : input.at)) return refused;
    // A row that does not read may be one who left (unreadContact). Only their own yes, given now, is written over it:
    // an older one (a thank-you page or a download link opened again) may be from before they left, and a row written
    // with no yes would read as somebody who never left, whom an import then brings back.
    if (unreadContact(raw)) {
      const age = input.at === undefined ? 0 : Date.now() - Date.parse(input.at);
      if (!ownYes || !(age <= FRESH_YES_MS)) return none;
    }
    const agreed = Boolean(before?.agreed) || (input.agreed && (!deleted || ownYes));
    // A yes only undoes an unsubscribe when it was given after it: a thank-you
    // page reloaded, or a download link opened again, repeats an old tick.
    // With no `at`, now; a time given as "" or that does not parse is not known to be after anything.
    const saidAt = Date.parse(input.at === undefined ? now : input.at);
    const leftAt = Date.parse(before?.unsubAt || "");
    const resubscribe =
      Boolean(before?.unsub) &&
      input.agreed &&
      input.explicit &&
      Number.isFinite(saidAt) &&
      (!Number.isFinite(leftAt) || saidAt > leftAt);
    const titles = before ? [...before.titles] : [];
    if (input.title && !titles.includes(input.title)) titles.push(input.title);
    const ids = before ? [...before.ids] : [];
    const gotProduct = Boolean(input.productId) && !ids.includes(input.productId!);
    if (input.productId && gotProduct) ids.push(input.productId);

    const next: Contact = {
      agreed,
      agreedAt: before?.agreed ? before.agreedAt : agreed ? input.at || now : "",
      firstAt: before?.firstAt || now,
      lastAt: now,
      titles: titles.slice(-MAX_TITLES),
      ids: ids.slice(-MAX_TITLES),
      source: before?.source || input.source,
      unsub: resubscribe ? false : Boolean(before?.unsub),
      unsubAt: resubscribe ? "" : before?.unsubAt ?? "",
      // Their own yes, given since, clears why they were taken off as well.
      ...(before?.gone && !resubscribe ? { gone: before.gone } : {}),
      t: before?.t ?? tokenIn(raw),
      name: before?.name ?? "",
      tags: before?.tags ?? [],
      importedAt: before?.importedAt ?? "",
    };
    // Allowed only by their own tick, given with a yes to the list; kept once
    // given, unless they left since — coming back, they are asked again.
    const allowed = input.clicks === true && input.agreed && input.explicit;
    const clicks = resubscribe ? (allowed ? input.at || now : "") : before?.clicks || (allowed ? input.at || now : "");
    if (clicks) next.clicks = clicks;
    if (deleted && !agreed) delete next.clicks;
    // Where its room is counted, set once when it is first written (Contact.r, #2576).
    const placedNext = placed(next, before, Boolean(room && isOrderRoom(room)));
    await needContacts(room, [{ before, next: placedNext }]);
    // The count of those who left holds only people who had agreed (unsubscribe, stopWriting, imports): a contact
    // brought in already unsubscribed was never in it, so their yes takes nothing from it.
    const counts = { agreed: agreed && !before?.agreed, left: resubscribe && before?.agreed ? -1 : 0 } as const;
    const joined = input.sid ? joinedCommands(input.sid, email) : [];
    // An order's write to a row counted in the contacts' slot is not charged to the order (writeContactIf, inContacts):
    // the slot is counted at what it changed once written.
    const inContacts = Boolean(room && isOrderRoom(room) && before?.r === "c");
    const counted = inContacts && room && isOrderRoom(room) && before ? { owner: room.order, grown: await countOrderWrite(room.order, before, placedNext) } : null;
    const written = await writeContactIf(listId, email, raw, mark, placedNext, deleted && ownYes, counts, joined, room, fence, inContacts);
    if (counted) await settleOrderWrite(counted.owner, counted.grown, written === true);
    if (written === true) return { joined: mailable(next) && !wasMailable, gotProduct, full: false, ...(deleted && ownYes ? { lifted: true as const } : {}) };
    // Changed meanwhile, or refused by its fence or by Redis: what it took of the room goes back. Changed is read again;
    // a fence gone (or a print it cannot lift) stays refused, never retried, and what Redis refused is told to the
    // caller, as any write that is not known to have landed.
    await settleContacts(room, [{ before, next: placedNext }], [false]);
    if (written === "gone") return { ...none, gone: true };
    if (written === "refused") throw new UnknownReplyError("a contact's write (Redis refused it, and the contact is as it was)");
  }
  throw new Error("a contact kept changing while it was written");
}

/**
 * How many times a contact is read again when it changed between the read and the write.
 */
const CONTACT_WRITE_TRIES = 3;

/**
 * The most redis.call one run of CONTACT_WRITE_IF makes: the row's read, the mark's read, the row, the lifted mark,
 * the companies' lifted mark (since #4026), the agreed count, the left count (INCR or DECR, one of them) and the
 * stores joined (SREM of none, SADD, EXPIREAT: writeRowJoined). Upstash bills a script as one command plus every call inside it
 * (lib/capped-count.ts), so a script is 1 + this. Held against the script's text in tests/contacts-write-cost.test.ts.
 */
export const CONTACT_WRITE_CALLS = 10;

/**
 * The most redis.call one run of CONTACT_FENCED_WRITE_IF makes: CONTACT_WRITE_CALLS, and the fence's PTTL and, to
 * place a print to lift in time, Redis's TIME (#4268). A waitlist confirmation's sign-up runs it, so a sign-up's
 * round is priced at this, the dearer of the two. Held against the script's text in tests/contacts-write-cost.test.ts.
 */
export const CONTACT_FENCED_WRITE_CALLS = CONTACT_WRITE_CALLS + 2;

/**
 * The most database commands each path of this file's checked writes makes, a script counted as 1 plus its calls
 * (review of #3448, 9 November 2026; held in tests/contacts-write-cost.test.ts and named in
 * tests/plan-cost-registry.ts). Each is CONTACT_WRITE_TRIES rounds lost to a change made in between, and, once, the
 * read back of an answer in another shape; a sign-up a public request pays for pays each round past its first
 * (upsertPublic). The room's own charge scripts (lib/store-data.ts) are left out: the data
 * room's line prices them. A sign-up (upsertContact) is a public request's work, not an order's, unless its room is
 * an order's (orderRoom): there the checks add two reads inside ORDER_WRITE_IF_SAME, inside the order's own compute.
 */
export const CONTACT_COMMANDS_MOST = {
  tries: CONTACT_WRITE_TRIES,
  /**
   * upsertContact: the row, the list's size and the deleted mark, with its time; the script and its calls, at the
   * dearer script (a fenced sign-up's, CONTACT_FENCED_WRITE_CALLS).
   */
  upsertRound: 3 + 1 + CONTACT_FENCED_WRITE_CALLS,
  upsert: CONTACT_WRITE_TRIES * (3 + 1 + CONTACT_FENCED_WRITE_CALLS) + 2,
  /**
   * upsertContact from a public request (a store's own room), what that request pays for: one round, and once the read
   * back; each round more is paid first by a public request of its own (payRound), at most upsertRound commands each.
   */
  upsertPublic: (3 + 1 + CONTACT_FENCED_WRITE_CALLS) + 2,
  /** unsubscribe: the link, the row, the script and the 3 calls it makes there (the row, the row written, the left count). */
  unsubscribeRound: 1 + 1 + 1 + 3,
  unsubscribe: CONTACT_WRITE_TRIES * (1 + 1 + 1 + 3),
  /** noteProduct and takeBackClicks: the row, and the checked write (CAS_HSET: the script and its HGET and HSET). */
  noteProductRound: 1 + 1 + 2,
  noteProduct: CONTACT_WRITE_TRIES * (1 + 1 + 2) + 1,
  takeBackRound: 1 + 1 + 2,
  takeBack: CONTACT_WRITE_TRIES * (1 + 1 + 2) + 1,
  /**
   * tokensFor for `n` addresses: both reads, and one script (TOKEN_CAS_HSET) whose calls for each are its row, its
   * print, the record and the row written (Codex V on #3925); nothing is taken back, since a record is made only with
   * its row. No more than before for any n: 3 + 4n against 2 + 5n.
   */
  tokens: (n: number): number => CONTACT_WRITE_TRIES * (2 + 1 + n * 4),
} as const;

/**
 * Whether something that happened at `at` (an ISO time) is after the deletion whose mark holds `mark`, the second
 * it was written: only from the next whole second on, since the deletion may have been made at any moment of its
 * own. With no `at` it happens now, after a mark already read. Anything not read exactly (a mark that is not a
 * count of seconds, a time given as "" or that does not parse) is not after.
 */
function afterDeletion(mark: string | null, at: string | undefined): boolean {
  if (mark === null || !/^(0|[1-9][0-9]{0,15})$/.test(mark)) return false;
  if (at === undefined) return true;
  const when = Date.parse(at);
  return Number.isFinite(when) && when >= (Number(mark) + 1) * 1000;
}

/**
 * The part of both scripts below that writes the row and, before it, the store among those the address joined
 * (KEYS[`index`]; ARGV[`member`] the store's id, and the next one the day that quarter's set ends), when they are given.
 * Before the row (#5911), because Redis undoes nothing when it refuses a later call: a row that no index names is one
 * that "delete me from every store" would not find. Each is a pcall, so a refusal is known: the script answers 3 there,
 * with no row written and the stores of that quarter as they were. A store named with no row would take one of the places that the deletion looks in
 * (lib/buyer-library.ts storesKnownFor), and a set with no end would outlive the quarters it looks for, so the store
 * is taken out again when its set cannot be given its day or the row is refused. That this can be done is asked first,
 * before anything is written, by taking out a store that no set has (""): what Redis may refuse of a command, a user
 * who may not run it or a key of another kind, does not change inside a script, and taking out needs no memory. A store that was
 * there before stays, and a quarter's set has one day only (lib/joined-stores.ts personWrite), so giving it again
 * changes nothing; a set that had no day is given it even when the row is then refused.
 */
const writeRowJoined = (index: number, member: number): string[] => [
  "local put = 0",
  `if #ARGV >= ${member + 1} then`,
  `  if type(redis.pcall("SREM", KEYS[${index}], "")) == "table" then return 3 end`,
  `  put = redis.pcall("SADD", KEYS[${index}], ARGV[${member}])`,
  '  if type(put) == "table" then return 3 end',
  `  if type(redis.pcall("EXPIREAT", KEYS[${index}], ARGV[${member + 1}])) == "table" then`,
  `    if put == 1 then redis.pcall("SREM", KEYS[${index}], ARGV[${member}]) end`,
  "    return 3",
  "  end",
  "end",
  'if type(redis.pcall("HSET", KEYS[1], ARGV[1], ARGV[3])) == "table" then',
  `  if put == 1 then redis.pcall("SREM", KEYS[${index}], ARGV[${member}]) end`,
  "  return 3",
  "end",
];

/**
 * A contact's row written only while it and the address's deleted mark hold what was read, with the counts that go
 * with it, in one step: KEYS[1] the list, KEYS[2] the store's deleted marks (lib/suppression.ts), KEYS[3] the
 * list's count of those who agreed, KEYS[4] of those who left, KEYS[5] the address's companies' deletion mark
 * (lib/crm-companies.ts companyGoneKey; NO_COMPANY_MARK when there is none to lift); ARGV[1] the address, ARGV[2]
 * the SHA-1 of its row as read ("" for none), ARGV[3] the row to write, ARGV[4] the address's mark ("" when the mark
 * is not looked at), ARGV[5] the SHA-1 of the mark's value as read ("" for none), ARGV[6] "1" to lift it with the
 * write (their own yes, given after the deletion), and the companies' mark with it, in the same step (#4026: a lift
 * sent in a write of its own could be lost, and the next yes no longer finds them deleted), ARGV[7] "1" to count one
 * more who agreed, ARGV[8] "1" or "-1" for one more or one fewer who left; with KEYS[6] (the person's set of stores
 * joined, lib/joined-stores.ts) ARGV[9] the store's id to add to it and ARGV[10] the day it ends. Answers 1
 * written, 0 changed (nothing written), 3 refused by Redis (the row, the marks and the counts are as they were:
 * writeRowJoined).
 */
export const CONTACT_WRITE_IF = [
  // Its first line names it, so the tests' Redis (lib/redis-memory.ts) runs the same check in one step.
  "-- marktmorgen:contact-write-if:v3",
  'local cur = redis.call("HGET", KEYS[1], ARGV[1])',
  'local seen = ""',
  "if cur then seen = redis.sha1hex(cur) end",
  "if seen ~= ARGV[2] then return 0 end",
  'if ARGV[4] ~= "" then',
  '  local held = redis.call("HGET", KEYS[2], ARGV[4])',
  '  local markSeen = ""',
  "  if held then markSeen = redis.sha1hex(held) end",
  "  if markSeen ~= ARGV[5] then return 0 end",
  "end",
  // The stores the address joined, only after the checks held: a deletion that won leaves no index.
  ...writeRowJoined(6, 9),
  'if ARGV[6] == "1" and ARGV[4] ~= "" then',
  '  redis.call("HDEL", KEYS[2], ARGV[4])',
  '  redis.call("DEL", KEYS[5])',
  "end",
  'if ARGV[7] == "1" then redis.call("INCR", KEYS[3]) end',
  'if ARGV[8] == "1" then redis.call("INCR", KEYS[4]) elseif ARGV[8] == "-1" then redis.call("DECR", KEYS[4]) end',
  "return 1",
].join("\n");

/**
 * CONTACT_WRITE_IF fenced by a link that the person's erasure deletes (#4268: a waitlist confirmation read before an
 * erasure that completed meanwhile put the address back and lifted the print), all in one step. KEYS[1]..KEYS[4] and
 * ARGV[1]..ARGV[8] as CONTACT_WRITE_IF; KEYS[5] the fence, ARGV[9] its whole lifetime in ms (it was set with that EX);
 * KEYS[6] the address's companies' deletion mark, deleted with the lifted print (CONTACT_WRITE_IF's KEYS[5], #4026);
 * with KEYS[7] (the person's set of stores joined) ARGV[10] the store's id and ARGV[11] the day it ends. Answers:
 *   - 2 refused by the fence, nothing written, never to be retried: the fence is gone (an erasure that finished
 *     deleted it), or a mark to lift was written in or after the second the fence was issued (PTTL against its
 *     lifetime, on Redis's clock, as the mark's second is: lib/suppression.ts ERASED_PRINT); a fence with no expiry,
 *     or a mark that is not a second, cannot be placed in time and is refused. erasePerson writes the mark first and
 *     deletes the noted links last, so only a link issued after the erasure, a fresh yes, lifts the mark;
 *   - 0 changed, nothing written: the row or the mark is not what was read (read again, as CONTACT_WRITE_IF's 0);
 *   - 1 written, with its counts and the stores joined;
 *   - 3 refused by Redis, the row, the marks and the counts as they were (writeRowJoined).
 * Billed as one EVAL and its calls, at most CONTACT_FENCED_WRITE_CALLS; lib/redis-memory.ts runs the same steps.
 */
export const CONTACT_FENCED_WRITE_IF = [
  "-- marktmorgen:contact-fenced-write-if:v5",
  'local left = redis.call("PTTL", KEYS[5])',
  "if left == -2 then return 2 end",
  'local cur = redis.call("HGET", KEYS[1], ARGV[1])',
  'local seen = ""',
  "if cur then seen = redis.sha1hex(cur) end",
  "if seen ~= ARGV[2] then return 0 end",
  "local held = false",
  'if ARGV[4] ~= "" then',
  '  held = redis.call("HGET", KEYS[2], ARGV[4])',
  '  local markSeen = ""',
  "  if held then markSeen = redis.sha1hex(held) end",
  "  if markSeen ~= ARGV[5] then return 0 end",
  "end",
  'local lift = ARGV[6] == "1" and held',
  "if lift then",
  "  local at = tonumber(held)",
  "  if left < 0 or not at then return 2 end",
  '  local t = redis.call("TIME")',
  "  local issued = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000) - (tonumber(ARGV[9]) - left)",
  "  if (at + 1) * 1000 > issued then return 2 end",
  "end",
  ...writeRowJoined(7, 10),
  "if lift then",
  '  redis.call("HDEL", KEYS[2], ARGV[4])',
  '  redis.call("DEL", KEYS[6])',
  "end",
  'if ARGV[7] == "1" then redis.call("INCR", KEYS[3]) end',
  'if ARGV[8] == "1" then redis.call("INCR", KEYS[4]) elseif ARGV[8] == "-1" then redis.call("DECR", KEYS[4]) end',
  "return 1",
].join("\n");

/**
 * Writes one contact's row, the lifting of its deleted mark when `lift`, and its counts, only while the row is
 * still `raw` and the mark still `mark` (consent audit of 9 November 2026: a read and then a plain HSET wrote an
 * unsubscribe, a complaint or a deletion made in between over). The stores the address joined (`joined`, how
 * "delete me from every store" finds this one) are written just before the row, after the checks, never before them: one left
 * over for a person whose deletion won would list this store for them for 13 quarters (review of #3448, MEDIUM 1).
 * An order's are written by lib/order-data.ts and charged there at what they add, all in one script
 * (ORDER_WRITE_IF_SAME); anybody else's in CONTACT_WRITE_IF, the counts with the row. True when
 * written, false when the row or the mark changed meanwhile (nothing written), "refused" when Redis refused the stores
 * joined or the row (the row is as it was, so what it took of the room can go back). A reply in another shape is read
 * back: the row holding exactly what was to be written (and the mark gone, when lifted) means the script wrote it, and
 * the stores joined before it (#5911; a row that held just that already, which says nothing of them, is #5966's);
 * anything else throws UnknownReplyError, never "not written" nor "written". The counts come last and are not read
 * back: when Redis refuses one, somebody's yes or unsubscribe is kept all the same.
 */
async function writeContactIf(
  listId: string,
  email: string,
  raw: string | null,
  /** The address's deleted mark as read, null for none. */
  mark: string | null,
  next: Contact,
  lift: boolean,
  counts: { agreed: boolean; left: -1 | 0 | 1 },
  joined: (string | number)[][],
  room: ContactRoom,
  /** upsertContact's `fence` (never an order's): the write runs CONTACT_FENCED_WRITE_IF, and "gone" is its refusal. */
  fence?: { key: string; seconds: number },
  /** An order's write to a row counted in the contacts' slot (Contact.r "c"): checked as anybody's, never charged to the order. */
  inContacts = false,
): Promise<boolean | "gone" | "refused"> {
  const key = leadsKey(listId);
  const marks = suppressedKey(listId);
  const print = suppressionPrint(listId, email);
  const value = JSON.stringify(next);
  const was = typeof raw === "string" ? sha1(raw) : "";
  const markWas = mark === null ? "" : sha1(mark);
  // Their own yes also lifts the companies' mark of the deletion (lib/crm-companies.ts), in the same step as the
  // suppression and the row: a company never takes them while the store still holds them as deleted, and the two never
  // part (#4026; a lift sent in a write of its own could be lost, and the next yes no longer finds them deleted).
  const statsId = room && isOrderRoom(room) ? room.order.statsId : room?.statsId;
  const company = lift && statsId ? companyGoneKey(statsId, email) : null;
  if (room && isOrderRoom(room) && dataKey(room.order) && !inContacts) {
    const commands: (string | number)[][] = [
      ...joined,
      ["HSET", key, email, value],
      ...(lift ? [liftCommand(listId, email)] : []),
      ...(company ? [["DEL", company]] : []),
      ...(counts.agreed ? [["INCR", agreedKey(listId)]] : []),
      ...(counts.left === 1 ? [["INCR", unsubKey(listId)]] : counts.left === -1 ? [["DECR", unsubKey(listId)]] : []),
    ];
    return (await orderWriteIfSame(room.order, [{ key, field: email, sha1: was }, { key: marks, field: print, sha1: markWas }], commands)) !== null;
  }
  // A room that is an order's but has no key of its own (dataKey) gets them here as well, in the same script.
  return writeRowIf(listId, email, was, value, { print, markWas, mark, lift }, counts, false, joined, company, fence);
}

/**
 * CONTACT_WRITE_IF for one row: true written, false changed meanwhile. `mark` null leaves the deleted mark unlooked
 * at (unsubscribe: the row's own check keeps a deleted person from being written back). A reply in another shape is
 * read back, as writeContactIf says; with `strict`, it is unknown at once (UnknownReplyError), never read back, and so
 * is a write that Redis refused.
 */
async function writeRowIf(
  listId: string,
  email: string,
  was: string,
  value: string,
  mark: { print: string; markWas: string; mark: string | null; lift: boolean } | null,
  counts: { agreed: boolean; left: -1 | 0 | 1 },
  strict = false,
  /** joinedCommands: the person's set of stores joined, added to in the script after its checks. */
  joined: (string | number)[][] = [],
  /** The companies' deletion mark lifted with the suppression (companyGoneKey), or null for none. */
  company: string | null = null,
  /** A fence (upsertContact's): CONTACT_FENCED_WRITE_IF in place of CONTACT_WRITE_IF, its 2 answered as "gone". */
  fence?: { key: string; seconds: number },
): Promise<boolean | "gone" | "refused"> {
  const key = leadsKey(listId);
  const marks = suppressedKey(listId);
  const args = [email, was, value, mark?.print ?? "", mark?.markWas ?? "", mark?.lift ? "1" : "0", counts.agreed ? "1" : "0", String(counts.left)];
  // joinedCommands is [SADD set sid, EXPIREAT set day]; anything else is not sent (no index is better than a wrong one).
  const [add, expire] = joined;
  const index = add?.[0] === "SADD" && expire?.[0] === "EXPIREAT" && joined.length === 2 && add[1] === expire[1];
  const keys = [key, marks, agreedKey(listId), unsubKey(listId)];
  // The companies' deletion mark, lifted in the same step as the suppression by either script (#4026).
  const companyMark = company ?? NO_COMPANY_MARK;
  const command: (string | number)[] = fence
    ? ["EVAL", CONTACT_FENCED_WRITE_IF, index ? 7 : 6, ...keys, fence.key, companyMark, ...(index ? [String(add[1])] : []), ...args, fence.seconds * 1000, ...(index ? [String(add[2]), String(expire[2])] : [])]
    : ["EVAL", CONTACT_WRITE_IF, index ? 6 : 5, ...keys, companyMark, ...(index ? [String(add[1])] : []), ...args, ...(index ? [String(add[2]), String(expire[2])] : [])];
  let result: unknown;
  try {
    result = repliesFor(await redisPipeline([command]), 1)?.[0];
    if (fence && result === 2) return "gone";
    if (!strict && result === 3) return "refused";
    if (result !== 0 && result !== 1) throw new UnknownReplyError("a contact's write");
  } catch (error) {
    if (strict) throw error instanceof UnknownReplyError ? error : new UnknownReplyError("a contact's write");
    const read = repliesFor(await redisPipeline([["HGET", key, email], ["HGET", marks, mark?.print || "-"]]), 2);
    const markFits = !mark ? true : mark.lift ? read?.[1] === null : read?.[1] === mark.mark;
    if (!read || read[0] !== value || !markFits) throw new UnknownReplyError("a contact's write");
    return true;
  }
  return result === 1;
}

/**
 * Notes that someone already on the list got a product, without adding
 * anyone who is not. Says whether they may be written to. A row that changed
 * under every try throws UnknownReplyError, the product not noted.
 */
export async function noteProduct(listId: string, rawEmail: string, productId: string, title: string, order: DataStore): Promise<boolean> {
  if (!isRedisConfigured() || !listId) return false;
  const email = normaliseEmail(rawEmail);
  const key = leadsKey(listId);
  // Written only over the row it was decided from (consent audit of 9 November 2026): an unsubscribe, a complaint
  // or a deletion that lands in between is never written over; a row that changed is read again and decided again.
  for (let round = 0; round < CONTACT_WRITE_TRIES; round += 1) {
    const [raw] = await redisPipeline([["HGET", key, email]]);
    const before = parseContact(raw);
    if (!before || typeof raw !== "string") return false;
    if (before.ids.includes(productId)) return mailable(before);
    const next: Contact = {
      ...before,
      lastAt: new Date().toISOString(),
      ids: [...before.ids, productId].slice(-MAX_TITLES),
      titles: (before.titles.includes(title) ? before.titles : [...before.titles, title]).slice(-MAX_TITLES),
    };
    const value = JSON.stringify(next);
    // A row counted in the contacts' slot (Contact.r "c", #2576) stays counted there: written over the row read
    // (casWrite) and its slot counted at what it changed. Any other is an order's: counted at what the record grew by
    // (lib/order-data.ts), in the same step as the check.
    if (before.r === "c") {
      const grown = await countOrderWrite(order, before, next);
      const [written] = await casWrite(key, [{ email, value, was: sha1(raw) }]);
      await settleOrderWrite(order, grown, Boolean(written));
      if (written) return mailable(before);
      continue;
    }
    const written = dataKey(order)
      ? (await orderWriteIfSame(order, [{ key, field: email, sha1: sha1(raw) }], [["HSET", key, email, value]])) !== null
      : (await casWrite(key, [{ email, value, was: sha1(raw) }]))[0];
    if (written) return mailable(before);
  }
  throw new UnknownReplyError("a contact kept changing while a purchase was noted");
}

/** Whether this address may be written to now. */
export async function isMailable(listId: string, rawEmail: string): Promise<boolean> {
  if (!isRedisConfigured() || !listId) return false;
  const [raw] = await redisPipeline([["HGET", leadsKey(listId), normaliseEmail(rawEmail)]]);
  const contact = parseContact(raw);
  return contact !== null && mailable(contact);
}

/** A failed read is unknown, never evidence that an address or erasure is absent. */
const CONTACT_IMPORT_UNKNOWN = "Contacts were not imported. Try again.";
function exactImportReply(reply: unknown, length: number): asserts reply is unknown[] {
  if (!Array.isArray(reply) || reply.length !== length) throw new Error(CONTACT_IMPORT_UNKNOWN);
  for (let i = 0; i < length; i += 1) {
    if (!Object.hasOwn(reply, i)) throw new Error(CONTACT_IMPORT_UNKNOWN);
  }
}
function importCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new Error(CONTACT_IMPORT_UNKNOWN);
  return value;
}
function importValues(value: unknown, length: number): (string | null)[] {
  exactImportReply(value, length);
  for (const slot of value) {
    if (slot !== null && typeof slot !== "string") throw new Error(CONTACT_IMPORT_UNKNOWN);
  }
  return value as (string | null)[];
}

/** Atomic import only: a completed erasure always wins over a stale import read. */
export const IMPORT_CONTACTS_WRITE = `-- marktmorgen:contact-import:v1
if #KEYS ~= 4 or #ARGV == 0 or #ARGV % 6 ~= 0 then return redis.error_reply("invalid contact import") end
for i = 1, 4 do
  local kind = redis.call("TYPE", KEYS[i]).ok
  local wanted = i <= 2 and "hash" or "string"
  if kind ~= "none" and kind ~= wanted then return redis.error_reply("invalid contact import type") end
end
for i = 3, 4 do
  local count = redis.call("GET", KEYS[i])
  if count and (not string.match(count, "^%d+$") or not tonumber(count) or tonumber(count) > 9007199254740991 - #ARGV / 6) then return redis.error_reply("invalid contact import count") end
end
for i = 1, #ARGV, 6 do
  if (ARGV[i + 4] ~= "0" and ARGV[i + 4] ~= "1") or (ARGV[i + 5] ~= "0" and ARGV[i + 5] ~= "1") then
    return redis.error_reply("invalid contact import flags")
  end
end
local out = {}
local added = 0
local left = 0
for i = 1, #ARGV, 6 do
  if redis.call("HEXISTS", KEYS[2], ARGV[i + 1]) == 1 then
    out[#out + 1] = -1
  else
    local cur = redis.call("HGET", KEYS[1], ARGV[i])
    local seen = ""
    if cur then seen = redis.sha1hex(cur) end
    if seen == ARGV[i + 2] then
      redis.call("HSET", KEYS[1], ARGV[i], ARGV[i + 3])
      added = added + tonumber(ARGV[i + 4])
      left = left + tonumber(ARGV[i + 5])
      out[#out + 1] = 1
    else
      out[#out + 1] = 0
    end
  end
end
if added > 0 then redis.call("INCRBY", KEYS[3], added) end
if left > 0 then redis.call("INCRBY", KEYS[4], left) end
return out`;

type ImportWrite = { email: string; value: string; was: string; added: boolean; left: boolean };
async function writeImportedContacts(listId: string, writes: ImportWrite[]): Promise<number[]> {
  try {
    const reply = await redisPipeline([["EVAL", IMPORT_CONTACTS_WRITE, 4, leadsKey(listId), suppressedKey(listId), agreedKey(listId), unsubKey(listId),
      ...writes.flatMap((w) => [w.email, suppressionPrint(listId, w.email), w.was, w.value, w.added ? 1 : 0, w.left ? 1 : 0])]]);
    exactImportReply(reply, 1);
    exactImportReply(reply[0], writes.length);
    if (!reply[0].every((v) => v === -1 || v === 0 || v === 1)) throw new Error(CONTACT_IMPORT_UNKNOWN);
    return reply[0] as number[];
  } catch {
    // Read-only recovery of a lost answer: an exact current value can prove
    // that it landed. Never write an unfenced HSET or retry the Lua here.
    const reply = await redisPipeline([
      ["HMGET", leadsKey(listId), ...writes.map((w) => w.email)],
      suppressedAmongCommand(listId, writes.map((w) => w.email)),
    ]);
    exactImportReply(reply, 2);
    const now = importValues(reply[0], writes.length);
    const erased = importValues(reply[1], writes.length);
    if (!writes.every((w, i) => erased[i] !== null || now[i] === w.value)) throw new Error(CONTACT_IMPORT_UNKNOWN);
    return writes.map((_, i) => erased[i] !== null ? -1 : 1);
  }
}

/**
 * Which of these addresses the list keeps as having left it: unsubscribed
 * themselves, or taken off for a spam report or a bounce for good (`gone`).
 * One HMGET, read exactly (CX-123 rule 24): no row is somebody the list does
 * not hold; a row is read only when it is a contact whose `unsub`, when
 * present, is true or false. Any other reply, or a row in another shape,
 * throws UnknownReplyError, never "has not left". No list: nobody.
 */
export async function leftListAmong(listId: string | null | undefined, rawEmails: string[]): Promise<Set<string>> {
  const left = new Set<string>();
  if (!listId || !rawEmails.length) return left;
  const emails = rawEmails.map(normaliseEmail);
  const rows = fieldsOf((await redisPipeline([["HMGET", leadsKey(listId), ...emails]]))[0], emails.length, "the list's rows of addresses to email");
  rows.forEach((raw, i) => {
    if (raw === null) return;
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new UnknownReplyError("a list row of an address to email");
    }
    if (!value || typeof value !== "object" || Array.isArray(value) || ("unsub" in value && typeof value.unsub !== "boolean")) {
      throw new UnknownReplyError("a list row of an address to email");
    }
    if (parseContact(raw)?.unsub) left.add(rawEmails[i]);
  });
  return left;
}

/**
 * Brings in addresses the creator says agreed to hear from them, a few
 * hundred per round trip. Nobody who left is put back, and nobody already on
 * the list is changed except to mark that they agreed.
 */
export async function importContacts(
  listId: string,
  emails: string[],
  data: DataStore,
): Promise<{ added: number; already: number; full: boolean; roomFull?: { left: number; message: string }; notImported?: { left: number; message: string }; notConfirmed?: { left: number; message: string } }> {
  if (!isRedisConfigured() || !listId || !emails.length) return { added: 0, already: emails.length, full: false };
  const key = leadsKey(listId);
  const sizeReply = await redisPipeline([["HLEN", key]]);
  exactImportReply(sizeReply, 1);
  let room = MAX_LEADS - importCount(sizeReply[0]);
  const now = new Date().toISOString();
  let added = 0;
  let full = false;
  for (let i = 0; i < emails.length; i += CONTACT_IMPORT_WORK.chunkRows) {
    const chunk = emails.slice(i, i + CONTACT_IMPORT_WORK.chunkRows);
    let found: (string | null)[], deleted: (string | null)[];
    try {
      const reply = await redisPipeline([["HMGET", key, ...chunk], suppressedAmongCommand(listId, chunk)]);
      exactImportReply(reply, 2);
      found = importValues(reply[0], chunk.length);
      deleted = importValues(reply[1], chunk.length);
    } catch (error) {
      if (added === 0) throw error;
      return { added, already: i - added, full, notImported: { left: emails.length - i, message: "The remaining contacts were not imported. Try again." } };
    }
    const writes: ImportWrite[] = [];
    const sizes: ContactPair[] = [];
    chunk.forEach((email, j) => {
      // Deleted from this store: an import never brings them back.
      if (deleted[j] !== null && deleted[j] !== undefined) return;
      // A row that does not read stays as it is, counted with those already on the list (unreadContact).
      if (unreadContact(found[j])) return;
      const before = parseContact(found[j]);
      if (!before) {
        if (room <= 0) {
          full = true;
          return;
        }
        room -= 1;
      }
      if (before && (before.agreed || before.unsub)) return;
      const next: Contact = {
        agreed: true,
        agreedAt: now,
        firstAt: before?.firstAt || now,
        lastAt: now,
        titles: before?.titles ?? [],
        ids: before?.ids ?? [],
        source: before?.source || "import",
        unsub: false,
        unsubAt: "",
        t: before?.t ?? "",
        name: before?.name ?? "",
        tags: before?.tags ?? [],
        importedAt: now,
      };
      const written = placed(next, before, false);
      writes.push({ email, value: JSON.stringify(written), was: typeof found[j] === "string" ? sha1(found[j] as string) : "", added: true, left: false });
      sizes.push({ before, next: written });
    });
    if (writes.length) {
      try {
        await needContacts(data, sizes);
      } catch (error) {
        // The store's data room is full: what was added stays and is said, the
        // rest is not written, and the caller still starts the ramp for those added.
        if (!(error instanceof DataRoomError)) {
          // The room could not be counted (unknown, never full): nothing of this batch was written and no room was
          // taken. With nothing confirmed yet the caller is told it failed; with progress confirmed, that progress is
          // answered and the ramp still starts for it, as with an unreadable batch above.
          if (added === 0) throw error;
          return { added, already: i - added, full, notImported: { left: emails.length - i, message: "The remaining contacts were not imported. Try again." } };
        }
        const left = emails.length - i;
        return { added, already: i - added, full, roomFull: { left, message: error.message } };
      }
      let result: number[];
      try {
        result = await writeImportedContacts(listId, writes);
      } catch {
        // The command may have landed. Keep its reserved room and never replay
        // or call these addresses absent; earlier confirmed progress is still true.
        const unattempted = emails.length - i - chunk.length;
        return {
          added, already: i - added + chunk.length - writes.length, full,
          notConfirmed: { left: writes.length, message: "The outcome for these contacts could not be confirmed. Try again." },
          ...(unattempted > 0 ? { notImported: { left: unattempted, message: "The remaining contacts were not imported. Try again." } } : {}),
        };
      }
      const written = result.map((v) => v === 1);
      await settleContacts(data, sizes, written);
      added += written.filter(Boolean).length;
    }
  }
  return { added, already: emails.length - added, full };
}

/**
 * One row of a file of contacts, already read (lib/imports.ts). `consent` is
 * what the file and the creator together say about email (lib/clickfunnels-csv.ts):
 * absent or "agreed" for someone the creator confirmed agreed, the rule every
 * import had; "none" for a contact with no recorded consent; "unsubscribed"
 * or "undeliverable" for one who left, or could not be written to, where the
 * file came from.
 */
export type ImportedContact = { email: string; name: string; tags: string[]; consent?: "agreed" | "none" | "unsubscribed" | "undeliverable" };

/**
 * What became of one row: put on the list as someone who agreed ("added"),
 * already on it ("already"), someone who unsubscribed and is left alone
 * ("left"), no room on the list ("full"), put on it as a contact who may not
 * be emailed ("contact"), or somebody the creator could email until now whose
 * opt-out elsewhere is kept here too ("stopped").
 */
/** "unread": the address has a row that does not read as a contact (unreadContact), left as it is. */
export type ContactOutcome = "added" | "already" | "left" | "full" | "contact" | "stopped" | "unread";

/**
 * What one row would become, decided from what the list holds for its
 * address now; the same decision for a dry run and for the import itself.
 * `next` is what the import writes, or null when it writes nothing.
 */
export function decideContact(
  before: Contact | null,
  row: ImportedContact,
  now: string,
  /** The address was deleted from this store (lib/suppression.ts): left alone, as one who left is. */
  deleted = false,
): { outcome: Exclude<ContactOutcome, "full" | "unread">; next: Contact | null; fresh: boolean } {
  if (before?.unsub || deleted) return { outcome: "left", next: null, fresh: false };
  const consent = row.consent ?? "agreed";
  const name = before?.name || row.name.slice(0, MAX_CONTACT_NAME);
  const tags = readTags([...(before?.tags ?? []), ...row.tags]);
  if (consent === "unsubscribed" || consent === "undeliverable") {
    // Their opt-out where they were is kept: taken off as if they had used
    // the link here, so no later import puts them back; only their own tick
    // on one of the creator's pages can (upsertContact).
    const base: Contact = before
      ? { ...before, name, tags }
      : { agreed: false, agreedAt: "", firstAt: now, lastAt: now, titles: [], ids: [], source: "import", unsub: false, unsubAt: "", t: "", name, tags, importedAt: now };
    const { clicks: _left, ...kept } = base;
    void _left;
    const next: Contact = { ...kept, unsub: true, unsubAt: now, ...(consent === "undeliverable" ? { gone: "bounced" as const } : {}) };
    return { outcome: before ? (before.agreed ? "stopped" : "already") : "contact", next, fresh: !before };
  }
  if (consent === "none") {
    if (before) {
      const changed = name !== before.name || tags.length !== before.tags.length;
      return { outcome: "already", next: changed ? { ...before, name, tags } : null, fresh: false };
    }
    return {
      outcome: "contact",
      next: { agreed: false, agreedAt: "", firstAt: now, lastAt: now, titles: [], ids: [], source: "import", unsub: false, unsubAt: "", t: "", name, tags, importedAt: now },
      fresh: true,
    };
  }
  if (before?.agreed) {
    // Already agreeing: only a missing name or new labels are written.
    const changed = name !== before.name || tags.length !== before.tags.length;
    return { outcome: "already", next: changed ? { ...before, name, tags } : null, fresh: false };
  }
  return {
    outcome: "added",
    next: {
      agreed: true,
      agreedAt: now,
      firstAt: before?.firstAt || now,
      lastAt: now,
      titles: before?.titles ?? [],
      ids: before?.ids ?? [],
      source: before?.source || "import",
      unsub: false,
      unsubAt: "",
      t: before?.t ?? "",
      name,
      tags,
      importedAt: now,
    },
    fresh: !before,
  };
}

/**
 * What a chunk of rows would become, read from the list but written nowhere:
 * the dry run of importContactRows, and how many new addresses the list still
 * has room for.
 */
export async function previewContactRows(
  listId: string | null,
  rows: ImportedContact[],
): Promise<{ outcomes: { outcome: Exclude<ContactOutcome, "full">; fresh: boolean }[]; room: number }> {
  const now = new Date().toISOString();
  const decide = (before: Contact | null, row: ImportedContact, deleted = false) => {
    const { outcome, fresh } = decideContact(before, row, now, deleted);
    return { outcome, fresh };
  };
  if (!rows.length) return { outcomes: [], room: MAX_LEADS };
  // A store whose list is made when its first import starts: everything is new.
  if (!isRedisConfigured() || !listId) return { outcomes: rows.map((row) => decide(null, row)), room: MAX_LEADS };
  const key = leadsKey(listId);
  const reply = await redisPipeline([
    ["HLEN", key],
    ["HMGET", key, ...rows.map((r) => r.email)],
    suppressedAmongCommand(listId, rows.map((r) => r.email)),
  ]);
  exactImportReply(reply, 3);
  const size = importCount(reply[0]);
  const existing = importValues(reply[1], rows.length);
  const deleted = importValues(reply[2], rows.length);
  return {
    outcomes: rows.map((row, i) => {
      const gone = deleted[i] !== null && deleted[i] !== undefined;
      return !gone && unreadContact(existing[i]) ? { outcome: "unread" as const, fresh: false } : decide(parseContact(existing[i]), row, gone);
    }),
    room: Math.max(0, MAX_LEADS - size),
  };
}

/**
 * Brings in one chunk of a file of contacts, in two round trips. The rules
 * are importContacts's, with the file's names and labels kept, and what each
 * row says about consent (decideContact):
 *
 *   - nobody who unsubscribed is put back, whatever the file says;
 *   - somebody already on the list who agreed keeps everything; the file
 *     only fills in a name they did not have and adds its labels;
 *   - somebody on the list who never agreed (they asked for something free
 *     and left the box empty) is marked as agreeing now, from the import,
 *     only when the creator confirmed it for this row;
 *   - somebody new is added as agreeing, marked as brought by an import on
 *     this date, or, without that confirmation, as a contact who may not be
 *     emailed;
 *   - somebody the file says left where they were is kept as having left here.
 *
 * Nobody is emailed because of any of it: no welcome, no sequence.
 *
 * Each address is written only if it is still as it was read (CAS_HSET): the
 * import reads a chunk, decides, then writes, and somebody who unsubscribes
 * in between must not be written back as agreeing. An address that changed
 * meanwhile is read again and left as it now is.
 */
/**
 * A file's rows whose write may have landed without the step finishing (the script's answer and its read-only
 * recovery lost, or a later step failing). `possiblyAdded` is how many of its rows may now be on the list as added:
 * the import keeps that count apart, never as added, and its ramp still covers them (lib/imports.ts contactsStep).
 */
export class ContactImportUnknownError extends Error {
  readonly possiblyAdded: number;
  constructor(possiblyAdded: number, cause: unknown) {
    super(cause instanceof Error ? cause.message : CONTACT_IMPORT_UNKNOWN, { cause });
    this.name = "ContactImportUnknownError";
    this.possiblyAdded = possiblyAdded;
  }
}

export async function importContactRows(listId: string, rows: ImportedContact[], data: DataStore): Promise<ContactOutcome[]> {
  if (!isRedisConfigured() || !listId || rows.length === 0) return rows.map(() => "full");
  const key = leadsKey(listId);
  const reply = await redisPipeline([
    ["HLEN", key],
    ["HMGET", key, ...rows.map((r) => r.email)],
    suppressedAmongCommand(listId, rows.map((r) => r.email)),
  ]);
  exactImportReply(reply, 3);
  const size = importCount(reply[0]);
  const existing = importValues(reply[1], rows.length);
  const deleted = importValues(reply[2], rows.length);
  let room = MAX_LEADS - size;
  const now = new Date().toISOString();
  // Each write, with the fingerprint of what its address held when read.
  const writes: (ImportWrite & { row: number })[] = [];
  const sizes: ContactPair[] = [];
  const outcomes = rows.map((row, i): ContactOutcome => {
    const before = parseContact(existing[i]);
    const gone = deleted[i] !== null && deleted[i] !== undefined;
    if (!gone && unreadContact(existing[i])) return "unread";
    const decided = decideContact(before, row, now, gone);
    if (decided.fresh) {
      if (room <= 0) return "full";
      room -= 1;
    }
    if (decided.next) {
      const raw = existing[i];
      const next = placed(decided.next, before, false);
      writes.push({ email: row.email, value: JSON.stringify(next), was: typeof raw === "string" ? sha1(raw) : "", row: i, added: decided.outcome === "added", left: decided.outcome === "stopped" });
      sizes.push({ before, next });
    }
    return decided.outcome;
  });
  if (!writes.length) return outcomes;
  // What the rows grow the list by takes room first: past it, none of them is written.
  await needContacts(data, sizes);
  let result: number[];
  try {
    result = await writeImportedContacts(listId, writes);
  } catch (error) {
    // The script may have landed: any row it would have added may be on the list now (rule 24).
    throw new ContactImportUnknownError(writes.filter((w) => w.added).length, error);
  }
  try {
    const written = result.map((v) => v === 1);
    await settleContacts(data, sizes, written);
    writes.forEach((w, i) => { if (result[i] === -1) outcomes[w.row] = "left"; });
    const lost = writes.filter((_, i) => result[i] === 0);
    if (lost.length) {
      // Changed in the moment between: whatever it is now stands.
      const reply = await redisPipeline([["HMGET", key, ...lost.map((w) => w.email)]]);
      exactImportReply(reply, 1);
      const now = importValues(reply[0], lost.length);
      lost.forEach((w, i) => {
        const contact = parseContact(now[i]);
        outcomes[w.row] = unreadContact(now[i]) ? "unread" : contact?.unsub ? "left" : "already";
      });
    }
  } catch (error) {
    // Written for sure, but the rest of the step failed: the rows added here are on the list.
    throw new ContactImportUnknownError(writes.filter((w, i) => w.added && result[i] === 1).length, error);
  }
  return outcomes;
}

const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");

/** Sets each field only if it still holds what was read (by its SHA-1, "" for none); one step on the Redis side. */
const CAS_HSET = [
  // Its first line names it, so the tests' Redis (lib/redis-memory.ts) runs the same check in one step.
  "-- marktmorgen:contact-cas-hset:v1",
  "local out = {}",
  "for i = 1, #ARGV, 3 do",
  '  local cur = redis.call("HGET", KEYS[1], ARGV[i])',
  '  local seen = ""',
  "  if cur then seen = redis.sha1hex(cur) end",
  "  if seen == ARGV[i + 1] then",
  '    redis.call("HSET", KEYS[1], ARGV[i], ARGV[i + 2])',
  "    out[#out + 1] = 1",
  "  else",
  "    out[#out + 1] = 0",
  "  end",
  "end",
  "return out",
].join("\n");

/**
 * Writes each field that still holds what was read; says which were written.
 * The check and the write are one step, the script's, and never anything else:
 * when it fails or its answer is unknown, nothing is written here. A read and
 * then a plain HSET would not be one step, so an unsubscribe made between them
 * would be written over and the person written to again (Codex G, #3116).
 * When every field already holds what was to be written, the script ran and
 * only its answer was lost: written, and answered so (an undo needs it). Any
 * other read-back is unknown and throws UnknownReplyError, never "not written".
 */
async function casWrite(key: string, writes: { email: string; value: string; was: string }[]): Promise<boolean[]> {
  try {
    const [result] = await redisPipeline([["EVAL", CAS_HSET, 1, key, ...writes.flatMap((w) => [w.email, w.was, w.value])]]);
    // Each one exactly 1 (written) or 0 (changed meanwhile); anything else is read back below, never "not written".
    const each = repliesFor(result, writes.length);
    if (each && each.every((v) => v === 0 || v === 1)) return each.map((v) => v === 1);
    throw new Error("unexpected answer");
  } catch {
    // Read back only in its exact shape (CX-123 rule 24): one text or nothing for each. Anything else is unknown and
    // throws, never "not written": a caller that undoes what it wrote alongside (tokensFor's token record) must not.
    const read = fieldsOf((await redisPipeline([["HMGET", key, ...writes.map((w) => w.email)]]))[0], writes.length, "a contact write's read-back");
    // Every field holding what was to be written: the script ran and its answer was lost; written, never reported as lost.
    if (writes.every((w, i) => read[i] === w.value)) return writes.map(() => true);
    // Anything else: whether the script ran is not known, and nothing is written without its check (an unsubscribe
    // made since this read would be written over). The caller answers "not known" and tries again later.
    throw new UnknownReplyError("a contact write");
  }
}

/**
 * For each address of tokensFor, in one step: when its erasure print is not in the store's prints (KEYS[2],
 * lib/suppression.ts) and its contact still holds what was read (by its SHA-1, as CAS_HSET), the unsubscribe link's
 * record (KEYS[2 + n]) and then the contact with its token; otherwise nothing, for that address. ARGV, five an address:
 * the address, its print, the SHA-1 read, the contact to write and the record's text. Answers 1 (written) or 0 each.
 */
const TOKEN_CAS_HSET = [
  // Its first line names it, so the tests' Redis (lib/redis-memory.ts) runs the same check in one step.
  "-- marktmorgen:contact-token-cas-hset:v1",
  "local out = {}",
  "for i = 1, #ARGV, 5 do",
  "  local n = (i - 1) / 5 + 3",
  '  local cur = redis.call("HGET", KEYS[1], ARGV[i])',
  '  local seen = ""',
  "  if cur then seen = redis.sha1hex(cur) end",
  '  if redis.call("HEXISTS", KEYS[2], ARGV[i + 1]) == 0 and seen == ARGV[i + 2] then',
  '    redis.call("SET", KEYS[n], ARGV[i + 4])',
  '    redis.call("HSET", KEYS[1], ARGV[i], ARGV[i + 3])',
  "    out[#out + 1] = 1",
  "  else",
  "    out[#out + 1] = 0",
  "  end",
  "end",
  "return out",
].join("\n");

/**
 * Writes each link that its address may still have (TOKEN_CAS_HSET); says which were written. Each answer exactly 1 or
 * 0; anything else, a failed call included, is read back once, as casWrite does: when every contact holds exactly the
 * row that was to be written (its new token is random, so only this step can have put it there, and the step writes
 * the record before the row), the step ran and only its answer was lost: written. Any other read-back is unknown and
 * throws UnknownReplyError, never "written" and never "not written" (rule 24): the send stops for a retry, which reads
 * again and finds any record and token that landed on a row nobody deleted.
 */
async function tokenCasWrite(listId: string, key: string, handle: string, writes: { email: string; value: string; was: string; token: string }[]): Promise<boolean[]> {
  let sent: unknown;
  try {
    sent = await redisPipeline([
      [
        "EVAL",
        TOKEN_CAS_HSET,
        2 + writes.length,
        key,
        suppressedKey(listId),
        ...writes.map((w) => tokenKey(w.token)),
        ...writes.flatMap((w) => [w.email, suppressionPrint(listId, w.email), w.was, w.value, `${listId}|${w.email}|${handle}`]),
      ],
    ]);
  } catch {
    // Whether the step ran is not known: read back below, never "not written".
    sent = undefined;
  }
  const each = repliesFor(repliesFor(sent, 1)?.[0], writes.length);
  if (each && each.every((v) => v === 0 || v === 1)) return each.map((v) => v === 1);
  // Read back only in its exact shape (CX-123 rule 24): one text or nothing for each; any other shape throws.
  const read = fieldsOf((await redisPipeline([["HMGET", key, ...writes.map((w) => w.email)]]))[0], writes.length, "an unsubscribe link's read-back");
  if (writes.every((w, i) => read[i] === w.value)) return writes.map(() => true);
  throw new UnknownReplyError("an unsubscribe link's write");
}

/** An HMGET's answer for `count` fields, each its text or nothing; any other shape throws UnknownReplyError. */
function fieldsOf(reply: unknown, count: number, what: string): (string | null)[] {
  const each = repliesFor(reply, count);
  if (!each || each.some((v) => v !== null && typeof v !== "string")) throw new UnknownReplyError(what);
  return each as (string | null)[];
}

/**
 * Changes the labels of these contacts as `change` decides for each, read
 * the moment before: a new list of labels, "same" when they already are as
 * they should be, or "skip" when the change cannot be made. Each is written
 * only if the contact still holds what was read (casWrite), so an
 * unsubscribe or a purchase noted in the same moment is never written over;
 * one that changed is read again and decided again, three times at most.
 * `gone` lists those no longer on the list when read. With `keepWritten`, a
 * round that fails stops there and what the earlier rounds wrote is still
 * answered: its contacts come back in `noRoom` when their new labels do not
 * fit in the data room, or in `failed` on any other error (a write that may
 * or may not have been made), with the `error` and `unsure` when the write
 * itself failed (it may have landed); without it the error is thrown.
 */
export async function changeLabels(
  listId: string,
  emails: string[],
  /** Called with each contact's labels as read and its address. */
  change: (tags: string[], email: string) => string[] | "same" | "skip",
  /** The store whose data room new labels take from (DataRoomError when they do not fit). */
  room: DataStore,
  options: { keepWritten?: boolean } = {},
): Promise<{ changed: string[]; same: string[]; gone: string[]; noRoom: string[]; failed: string[]; error?: unknown; unsure: boolean }> {
  const key = leadsKey(listId);
  const changed: string[] = [];
  const same: string[] = [];
  const gone: string[] = [];
  let noRoom: string[] = [];
  let failed: string[] = [];
  let failure: unknown;
  let unsure = false;
  let pending = [...new Set(emails)];
  for (let round = 0; round < 3 && pending.length; round += 1) {
    const writes: { email: string; value: string; was: string }[] = [];
    const sizes: ContactPair[] = [];
    try {
      const [rows] = await redisPipeline([["HMGET", key, ...pending]]);
      pending.forEach((email, i) => {
        const raw = Array.isArray(rows) ? rows[i] : null;
        const contact = parseContact(raw);
        if (!contact || typeof raw !== "string") {
          gone.push(email);
          return;
        }
        const next = change(contact.tags, email);
        if (next === "same") same.push(email);
        else if (next !== "skip") {
          writes.push({ email, value: JSON.stringify({ ...contact, tags: next }), was: sha1(raw) });
          sizes.push({ before: contact, next: { ...contact, tags: next } });
        }
      });
      if (!writes.length) break;
      await needContacts(room, sizes);
    } catch (error) {
      if (!options.keepWritten) throw error;
      // Nothing of this round was written: what it would have written is left, by why.
      const left = writes.length ? writes.map((w) => w.email) : pending;
      if (error instanceof DataRoomError) noRoom = left;
      else failed = left;
      failure = error;
      break;
    }
    let written: boolean[];
    try {
      written = await casWrite(key, writes);
    } catch (error) {
      // Its charge is given back only when a read after it shows that none of them landed; unknown stays counted.
      const landed = await redisPipeline([["HMGET", key, ...writes.map((w) => w.email)]])
        .then(([now]) => (Array.isArray(now) && now.length === writes.length ? writes.some((w, i) => now[i] === w.value) : true))
        .catch(() => true);
      if (!landed) await settleContacts(room, sizes, writes.map(() => false));
      if (!options.keepWritten) throw error;
      failed = writes.map((w) => w.email);
      failure = error;
      unsure = true;
      break;
    }
    await settleContacts(room, sizes, written);
    pending = writes.filter((_, i) => !written[i]).map((w) => w.email);
    writes.forEach((w, i) => {
      if (written[i]) changed.push(w.email);
    });
  }
  return { changed, same, gone, noRoom, failed, unsure, ...(failure === undefined ? {} : { error: failure }) };
}

/**
 * The token for each address's unsubscribe link, made once and kept. Read at
 * the moment of sending, so anyone who left since the send began is not in
 * the answer and is not written to.
 */
export async function tokensFor(
  listId: string,
  emails: string[],
  handle: string,
  /** Filled with those of them who allowed their link use to be seen (lib/mail-clicks.ts), when given. */
  counting?: Set<string>,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!emails.length) return out;
  const key = leadsKey(listId);
  let pending = [...emails];
  // A row changed between the read and the write (a purchase noted, a name
  // added) is read again and tried again; one that left meanwhile is dropped.
  for (let round = 0; round < 3 && pending.length; round += 1) {
    // Read only in its exact shape (CX-123 rule 24): an unknown answer is unknown, never "everyone left the list",
    // so a send counts nobody as gone on it (lib/mail.ts sendTo stops for a retry).
    const found = fieldsOf((await redisPipeline([["HMGET", key, ...pending]]))[0], pending.length, "the contacts for unsubscribe links");
    // An address the store deleted (lib/suppression.ts) is never written to, whatever row exists for it: the mark
    // is read for everyone who could be, exactly (rule 30 of the consent audit of 9 November 2026). A mark that
    // cannot be read is unknown, never "nobody deleted": thrown, so a send stops for a retry.
    const candidates = pending.filter((_, i) => {
      const contact = parseContact(found[i]);
      return contact !== null && mailable(contact) && typeof found[i] === "string";
    });
    const deleted = new Set<string>();
    if (candidates.length) {
      const reply = repliesFor(await redisPipeline([suppressedAmongCommand(listId, candidates)]), 1)?.[0];
      let marks: (string | number | null)[];
      try {
        marks = wholeErasedReply(reply, candidates.length);
      } catch {
        throw new UnknownReplyError("the store's deleted addresses, before links are handed out");
      }
      candidates.forEach((email, j) => {
        if (marks[j] !== null) deleted.add(email);
      });
    }
    const writes: { email: string; value: string; was: string; token: string }[] = [];
    pending.forEach((email, i) => {
      const raw = found[i];
      const contact = parseContact(raw);
      if (!contact || !mailable(contact) || typeof raw !== "string" || deleted.has(email)) return;
      if (contact.clicks) counting?.add(email);
      if (contact.t) {
        out.set(email, contact.t);
        return;
      }
      const token = randomBytes(20).toString("hex");
      writes.push({ email, value: JSON.stringify({ ...contact, t: token }), was: sha1(raw), token });
    });
    if (!writes.length) break;
    // The token's record and the token on the contact are written in one step (TOKEN_CAS_HSET), and only where the
    // address's erasure print is still not there and the contact still holds what was read: an erasure that wrote its
    // print since the read above gets no link, no token on its row and no record naming it, and an unsubscribe made
    // meanwhile is never written over; two sends at once keep one token between them (Codex V on #3925, MÉDIO 1).
    const done = await tokenCasWrite(listId, key, handle, writes);
    writes.forEach((w, i) => {
      if (done[i]) out.set(w.email, w.token);
    });
    pending = writes.filter((_, i) => !done[i]).map((w) => w.email);
  }
  return out;
}

/**
 * One GET or HGET read exactly (CX-123 rule 24): its text, or null only for an
 * exact nil. Any other answer is unknown and throws, so a link that exists is
 * never said to be one nobody made.
 */
async function textOrNil(command: (string | number)[], what: string): Promise<string | null> {
  const replies = repliesFor(await redisPipeline([command]), 1);
  const reply = replies?.[0];
  if (!replies || (reply !== null && typeof reply !== "string")) throw new UnknownReplyError(what);
  return reply;
}

/**
 * Who an unsubscribe link belongs to, without acting on it. Null only when
 * Redis said so exactly: no such link, or its row gone or holding another
 * token. A reply in another shape throws UnknownReplyError. A row that does
 * not read is the person the link names, with nothing else known of them: the
 * link still takes them off.
 */
export async function readUnsubToken(
  token: string,
): Promise<{ listId: string; email: string; handle: string; contact: Contact; raw: string } | null> {
  if (!UNSUB_TOKEN.test(token) || !isRedisConfigured()) return null;
  const raw = await textOrNil(["GET", tokenKey(token)], "an unsubscribe link");
  if (raw === null) return null;
  // listId|address|handle — an address may itself hold a "|".
  const first = raw.indexOf("|");
  const last = raw.lastIndexOf("|");
  if (first < 1 || last <= first) return null;
  const listId = raw.slice(0, first);
  const email = raw.slice(first + 1, last);
  const handle = raw.slice(last + 1);
  if (!email) return null;
  const row = await textOrNil(["HGET", leadsKey(listId), email], "the contact behind an unsubscribe link");
  const contact = unreadContact(row) ? nothingKnown(token) : parseContact(row);
  return contact && row !== null && contact.t === token ? { listId, email, handle, contact, raw: row } : null;
}

/**
 * Takes an address off the list for good. Safe to press twice. The row is
 * written only over the one read, with the count of those who left
 * (CONTACT_WRITE_IF), so a deletion, a complaint or a
 * purchase noted in the same moment is never written over, and a person
 * deleted meanwhile is never written back (consent audit of 9 November 2026):
 * their row gone, the deletion has already done what the press asked, and the
 * mark that keeps them off stays. Done only on the script answering exactly 1
 * (written) or 0 (changed meanwhile, read again); any other answer, a write
 * that throws, or a read of the link in another shape throws, and the door
 * says "try again", never "Unsubscribed." (app/api/mail/unsubscribe, CX-123
 * rule 24).
 */
export async function unsubscribe(token: string): Promise<{ listId: string; email: string } | null> {
  let first: { listId: string; email: string } | null = null;
  for (let round = 0; round < CONTACT_WRITE_TRIES; round += 1) {
    const found = await readUnsubToken(token);
    // Gone since the first read (deleted, or its link replaced): nothing is written back, and nobody is written to.
    if (!found) return first;
    const { listId, email, contact, raw } = found;
    first = { listId, email };
    if (contact.unsub) return first;
    // Leaving takes back the permission to see their link use as well.
    const { clicks: _left, ...kept } = contact;
    void _left;
    const next: Contact = { ...kept, unsub: true, unsubAt: new Date().toISOString() };
    // Counted with those who left in the same step as the row; exactly 1 or 0, anything else unknown (rule 24).
    const written = await writeRowIf(listId, email, sha1(raw), JSON.stringify(next), null, { agreed: false, left: contact.agreed ? 1 : 0 }, true);
    if (!written) continue;
    return first;
  }
  throw new Error("a contact kept changing while it was unsubscribed");
}

/**
 * Takes back the permission to see which links they use (lib/mail-clicks.ts, stopCounting): the row written
 * without it only while it is still as read (casWrite), so an unsubscribe, a complaint or a deletion made in
 * between is never written over, nor a deleted row written back (consent audit of 9 November 2026). A row that
 * changed is read again; one that is gone, or no longer has it, is left as it is. Throws when the row cannot be
 * read exactly, or kept changing.
 */
export async function takeBackClicks(listId: string, email: string): Promise<void> {
  const key = leadsKey(listId);
  for (let round = 0; round < CONTACT_WRITE_TRIES; round += 1) {
    const raw = await textOrNil(["HGET", key, email], "a contact's row before its permission is taken back");
    const contact = parseContact(raw);
    if (!contact || !contact.clicks || raw === null) return;
    const { clicks: _was, ...kept } = contact;
    void _was;
    const [written] = await casWrite(key, [{ email, value: JSON.stringify(kept satisfies Contact), was: sha1(raw) }]);
    if (written) return;
  }
  throw new Error("a contact kept changing while its permission was taken back");
}

/**
 * Takes an address off a list because the sender said so: it bounced for
 * good, its owner marked an email as spam, or the email service refused the
 * address itself. Counted with those who left, and kept as firmly — an
 * import never puts it back.
 *
 * True when this took somebody off who could be written to until now; false
 * when the list does not hold the address, or it had already left.
 */
export async function stopWriting(listId: string, rawEmail: string, why: "bounced" | "complained" | "refused"): Promise<boolean> {
  if (!isRedisConfigured() || !listId) return false;
  const email = normaliseEmail(rawEmail);
  if (!email || email.length > MAX_EMAIL_LENGTH) return false;
  const key = leadsKey(listId);
  // Written only if the address still holds what was read: a purchase noted,
  // or their own unsubscribe, in the same moment is not written over.
  for (let round = 0; round < 3; round += 1) {
    const replies = repliesFor(await redisPipeline([["HGET", key, email]]), 1);
    const raw = replies?.[0];
    // HGET answers text or nothing: any other shape is unknown (CX-123 rule 24), never "not on the list", so the
    // sender's notice is not dropped while the address keeps being written to; thrown, it is heard again.
    if (!replies || (raw !== null && typeof raw !== "string")) throw new UnknownReplyError("a contact's row before it is taken off");
    // A row that does not read is taken off as well: they are not written to from it, nor once it is replaced.
    const contact = unreadContact(raw) ? nothingKnown(tokenIn(raw)) : parseContact(raw);
    if (!contact || contact.unsub || typeof raw !== "string") return false;
    const { clicks: _left, ...kept } = contact;
    void _left;
    const next: Contact = { ...kept, unsub: true, unsubAt: new Date().toISOString(), gone: why };
    const [written] = await casWrite(key, [{ email, value: JSON.stringify(next), was: sha1(raw) }]);
    if (!written) continue;
    if (contact.agreed) await redisPipeline([["INCR", unsubKey(listId)]]);
    return contact.agreed;
  }
  return false;
}

export type ListCounts = { total: number; agreed: number; left: number; mailable: number; full: boolean };

export async function listCounts(listId: string | null): Promise<ListCounts> {
  if (!listId || !isRedisConfigured()) return { total: 0, agreed: 0, left: 0, mailable: 0, full: false };
  const [total, agreed, left] = await redisPipeline([
    ["HLEN", leadsKey(listId)],
    ["GET", agreedKey(listId)],
    ["GET", unsubKey(listId)],
  ]);
  const t = Number(total) || 0;
  const a = Math.min(t, Number(agreed) || 0);
  const l = Math.min(a, Math.max(0, Number(left) || 0));
  return { total: t, agreed: a, left: l, mailable: a - l, full: t >= MAX_LEADS };
}

/**
 * How a walk of the list reads Redis: redisPipeline itself, or a download's
 * metered read (lib/list-download.ts), which holds the units of a read before
 * it is made, at `most`, the most bytes its reply can carry, and counts every
 * byte it moved once it is made (second cost review of #3354).
 */
export type ListRead = (commands: (string | number)[][], most: number) => Promise<unknown[]>;
/** A read that is not metered: the walk's own callers that are priced elsewhere (a broadcast, a whole export). */
export const plainRead: ListRead = (commands) => redisPipeline(commands);
/**
 * The most bytes one contact of the list comes back as in a page of its walk:
 * its address and its record at every cap a contact has, with the reply's
 * framing. A review ceiling: 3,973 bytes for a record at every cap in
 * tests/list-download-units.test.ts. A page that comes back larger is counted
 * at what it moved all the same, once it is read.
 */
export const CONTACT_READ_BYTES = 4_500;
/** The most bytes a page of the walk (HSCAN COUNT 1000) is held at before it is read. */
export const LIST_PAGE_READ_BYTES = 1_000 * CONTACT_READ_BYTES;

/**
 * Walks the whole list, page by page, calling `each` for every address. A
 * large list never has to fit in one answer from Redis. Each page is read
 * through `read`, so a download holds its units before it is read.
 */
export async function forEachContact(
  listId: string,
  each: (email: string, contact: Contact) => void,
  read: ListRead = plainRead,
): Promise<void> {
  if (!isRedisConfigured()) return;
  const key = leadsKey(listId);
  // HSCAN may answer one field more than once while it walks (redis.io, SCAN guarantees): each address is passed on
  // once, so an email's audience never holds anybody twice (counted twice, a batch refused for good, or sent twice).
  const seen = new Set<string>();
  let cursor = "0";
  for (let page = 0; page < MAX_LEADS / 500 + 10; page += 1) {
    // HSCAN answers [cursor, [field, value, ...]]: any other shape is unknown (CX-123 rule 24), never the end of the
    // list, so an email is never sent to part of it as if to all, nor an export cut short as if whole.
    const reply = repliesFor(repliesFor(await read([["HSCAN", key, cursor, "COUNT", 1000]], LIST_PAGE_READ_BYTES), 1)?.[0], 2);
    const next = reply?.[0];
    const flat = stringList(reply?.[1]);
    const nextCursor = typeof next === "string" && /^\d+$/.test(next) ? next : countOf(next) !== null ? String(next) : null;
    if (!reply || nextCursor === null || !flat || flat.length % 2 !== 0) throw new UnknownReplyError("a page of a store's list");
    cursor = nextCursor;
    for (let i = 0; i + 1 < flat.length; i += 2) {
      if (seen.has(flat[i])) continue;
      seen.add(flat[i]);
      const contact = parseContact(flat[i + 1]);
      if (contact) each(flat[i], contact);
    }
    if (cursor === "0") return;
  }
  // More pages than a full list can take: never read as the whole list.
  throw new UnknownReplyError("a store's list that did not end");
}

/**
 * Everyone the creator may write to, narrowed when asked.
 *
 * `productId` keeps only the people who got that one thing. `notProductId`
 * drops everyone who already has another one — and that second filter is
 * the one that makes a list worth having. Until it existed a creator could
 * write to everybody, or to the buyers of one product, and not to the
 * obvious third group: the people who took the free guide and have not
 * bought the course. That is the letter that sells, and it could not be
 * addressed.
 *
 * Both read `ids`, which has been on every contact since the beginning —
 * what each person asked for or bought, by product id. No new tracking, no
 * new record, nothing stored about anybody that was not stored before.
 */
export async function audience(
  listId: string,
  productId?: string,
  notProductId?: string,
  who?: { kind: Who; paid: ReadonlySet<string> },
  /** What spending, channel and quiet days narrow it to (lib/segments.ts); undefined for no narrowing. */
  keep?: (email: string) => boolean,
  /** Only people who carry this label (99 [E2-TAG-BROADCAST]), compared as a sequence compares one: case and spaces at the ends aside. Read from the same record, so no extra read. */
  label?: string,
  /** How the list's pages are read: a download's metered read (lib/ad-audience.ts), or Redis itself. */
  read: ListRead = plainRead,
): Promise<string[]> {
  const out: string[] = [];
  const wanted = label?.trim().toLocaleLowerCase() ?? "";
  await forEachContact(listId, (email, contact) => {
    if (!mailable(contact)) return;
    if (productId && !contact.ids.includes(productId)) return;
    if (notProductId && contact.ids.includes(notProductId)) return;
    if (who && who.kind !== "all" && isBuyer(contact, who.paid) !== (who.kind === "buyers")) return;
    if (wanted && !contact.tags.some((t) => t.trim().toLocaleLowerCase() === wanted)) return;
    if (keep && !keep(email)) return;
    out.push(email);
  }, read);
  return out;
}

/**
 * The two halves of a list that are worth writing to differently.
 *
 *   buyers   have paid for something. The cheapest sale there is: somebody
 *            who has already decided the creator is worth money.
 *   leads    agreed to hear from the creator — took something free, joined a
 *            waitlist, came in on an import — and have not bought yet. The
 *            people a first offer is for.
 *
 * Read from what a contact has always carried, like the two narrowings
 * above: what they asked for or bought, and how they first agreed. A buyer is
 * somebody holding a product that is sold for money today, or who first
 * agreed at a checkout — the second half so that deleting a product, or
 * making it free, does not turn the people who paid for it back into leads.
 */
export type Who = "all" | "buyers" | "leads";
export const WHO: readonly Who[] = ["all", "buyers", "leads"];

export function isBuyer(contact: Pick<Contact, "ids" | "source">, paid: ReadonlySet<string>): boolean {
  return contact.source === "buyer" || contact.ids.some((id) => paid.has(id));
}

/** Addresses read out of whatever the creator pasted or uploaded. */
export function readAddresses(text: string): { emails: string[]; skipped: number } {
  const found = new Set<string>();
  let skipped = 0;
  for (const piece of text.split(/[\s,;"'<>()]+/)) {
    const candidate = piece.trim();
    if (!candidate.includes("@")) continue;
    const email = normaliseEmail(candidate);
    if (email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email)) found.add(email);
    else skipped += 1;
  }
  return { emails: [...found], skipped };
}

/** Takes one from a count, never below nothing: a count that drifted is never made negative. */
export const DECR_TO_ZERO = `-- marktmorgen:decr-to-zero:v1
local n = tonumber(redis.call("GET", KEYS[1]) or "0") or 0
if n > 0 then return redis.call("DECR", KEYS[1]) end
return 0`;

/**
 * Deletes one address from the list (lib/person-erasure.ts): its row, the
 * token in its unsubscribe link, and its place in the list's counts. What
 * stays is lib/suppression.ts's fingerprint, written before this by the
 * erasure, so the address is never written to again. Answers how many
 * records went. Safe to run twice.
 */
export async function forgetContactPerson(listId: string | null, rawEmail: string, room?: DataStore): Promise<number> {
  if (!listId || !isRedisConfigured()) return 0;
  const email = normaliseEmail(rawEmail);
  for (let tries = 0; tries < 3; tries += 1) {
    // The erasure's mark, written again as the row goes (the last of its steps, lib/person-erasure.ts): a yes given
    // while the erasure ran (a join confirmed with its link, lib/store-join.ts) lifted the one written first, and the
    // person must not end with neither a row nor a mark (pre-review of 9 November 2026).
    const [raw] = exactReplies(await redisPipeline([["HGET", leadsKey(listId), email], suppressCommand(listId, email)]), 2, "a contact's read");
    if (raw === null) return 0;
    if (typeof raw !== "string") throw new UnknownReply("a contact's read");
    const contact = parseContact(raw);
    // The row and its counts (CONTACT_FORGET, only while the row is still the one read) and its unsubscribe token,
    // whose record holds the plain address, go in ONE request: a failed request leaves the row for the next try to
    // find the token by, so the token is never left behind a deleted row (Claude 5 on #2576). The token goes even
    // when the row changed in between: the person is being deleted, and the next try takes the row.
    const commands: (string | number)[][] = [
      ["EVAL", CONTACT_FORGET, 3, leadsKey(listId), agreedKey(listId), unsubKey(listId), email, raw, contact?.agreed ? "1" : "0", contact?.agreed && contact.unsub ? "1" : "0"],
    ];
    const token = contact?.t || tokenIn(raw);
    if (token) commands.push(["DEL", tokenKey(token)]);
    const replies = exactReplies(await redisPipeline(commands), commands.length, "a contact's deletion");
    if (token) replyCount(replies[1], "a contact's token deletion");
    const done = replies[0];
    if (done === 0) continue;
    if (done !== 1) throw new UnknownReply("a contact's deletion");
    if (!contact) return token ? 2 : 1;
    // Its room goes back where it was taken (Contact.r); one written before that
    // was recorded is not known to be in either place, and stays counted.
    if (room && contact.r === "c") await giveData(room, [{ slot: CONTACTS_SLOT, bytes: contactBytes(contact) }]);
    if (room && contact.r === "o") await releaseOrderData(room, fieldReleaseBytes(email, countedJson(contact)));
    return token ? 2 : 1;
  }
  throw new UnknownReply("a contact that kept changing while it was deleted");
}

/**
 * Deletes a contact's row (KEYS[1] field ARGV[1]) only while it still holds the value read (ARGV[2]), and in the same
 * step its place in the agreed and unsubscribed counts (KEYS[2], KEYS[3], when ARGV[3] and ARGV[4] are "1"), never
 * below zero, so a row is never uncounted twice. 1 when deleted, 0 when the row changed. Modelled by
 * lib/redis-memory.ts.
 */
export const CONTACT_FORGET = `-- marktmorgen:contact-forget:v1
if redis.call("HGET", KEYS[1], ARGV[1]) ~= ARGV[2] then return 0 end
redis.call("HDEL", KEYS[1], ARGV[1])
local function down(key)
  local n = tonumber(redis.call("GET", key) or "0") or 0
  if n > 0 then redis.call("DECR", key) end
end
if ARGV[3] == "1" then down(KEYS[2]) end
if ARGV[4] == "1" then down(KEYS[3]) end
return 1`;
