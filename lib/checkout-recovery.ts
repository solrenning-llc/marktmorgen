/**
 * An abandoned checkout: one reminder, only to a buyer who said yes to it.
 *
 * A buyer who opens a store's checkout and leaves without paying is usually
 * someone who meant to come back and did not. One email an hour later, with
 * the way back to the product, is the whole of this feature. What makes it
 * something we are willing to send is what stands in front of it:
 *
 *   - The creator switches it on, in the studio. It is off for every store
 *     until they do, and it needs the postal address US law asks every email
 *     about buying something to carry.
 *   - The buyer agrees, on Stripe's own checkout page. The checkout is opened
 *     with Stripe's promotional-consent collection (consent_collection
 *     .promotions = "auto") and with recovery switched on
 *     (after_expiration.recovery), which is the pair Stripe documents for
 *     abandoned-cart email. A reminder goes out only when Stripe reports the
 *     buyer's consent as "opt_in"; a buyer who was not asked, or said no, is
 *     never written to. Stripe decides where the question is shown, and it
 *     offers it only to businesses in the United States, so the studio
 *     switches this on only for a Stripe account whose country is the US.
 *   - One email per checkout, one per address and product in a week, none to
 *     someone who has since paid for that product, and none ever again to an
 *     address that pressed stop — or that left the creator's list.
 *
 * Every checkout here is a direct charge on the creator's own account, and so
 * is the consent: the buyer agrees to hear from the business named on that
 * checkout page, which is the creator. We send for them, from their name.
 *
 * The link in the email is to the product on the store, not the one-time
 * recovery address Stripe also makes. That address re-opens a copy of the
 * old checkout — its old price, and none of the unit a limited product held
 * for it — while the store page opens a new one at today's price, with
 * today's stock. The store page is the one that cannot sell something wrong.
 *
 *   nl:recover:sent:<session>                the reminder for that checkout went
 *   nl:recover:once:<statsId>:<hash>         that address heard about that product this week
 *   nl:recover:carts:<statsId>:<hash>        the carts that address heard about this week, so deleting them finds those marks too
 *   nl:recover:off:<statsId>:<hash>          that address pressed stop, kept for good
 *   nl:recover:link:<token>                  who a stop link belongs to
 *   nl:recover:tries:<session>               how many times a sender refused that checkout's reminder for certain, a day
 */
import { fromPrice, listedLengths } from "@/lib/call-lengths";
import { takeDataBytes } from "@/lib/store-data";
import { ensureListId, saleHandles, storeRecordAt, storeRef } from "@/lib/store";
import { activeIntro } from "@/lib/intro-price";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { normaliseEmail } from "@/lib/auth";
import { type SendOutcome, sendEmailOutcome } from "@/lib/email";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { onAccount, platformKey } from "@/lib/stripe-account";
import { RECOVERY_OPEN_SECONDS, recoveryOn } from "@/lib/recovery-setting";
import { isSettled } from "@/lib/instant-pay";
import { leadsKey, parseContact } from "@/lib/contacts";
import { canSellProduct, fromPriceCents } from "@/lib/store-checkout";
import { stockLeft } from "@/lib/stock";
import { type SessionRecord, fromCreator, storeBase } from "@/lib/purchase-email";
import { activePwyw } from "@/lib/pay-what-you-want";
import { SITE_URL } from "@/lib/site-url";
import type { Store } from "@/lib/store";
import { readListing, readListings } from "@/lib/catalog";
import { BUMP_KEYS, picks } from "@/lib/bundle-rules";
import { cartable, readCartIds } from "@/lib/cart-rules";
import { cartWords } from "@/lib/buyer-words/cart";
import { saleClock, saleOff, salePrice } from "@/lib/store-sale";
import { cartAskIds } from "@/lib/checkout-ask-cart";
import type { Listing } from "@/lib/store";
import { membershipLine, planLine, speech } from "@/lib/buyer-words";
import { activePlan } from "@/lib/product-extras";
import { isComingSoon } from "@/lib/preorders";
import { givingWords } from "@/lib/buyer-words/giving";
import { type CallListing, slotsForProduct } from "@/lib/calls";
import { isTimeZone, readableTime, zoneName } from "@/lib/call-setup";
import { chargeNow } from "@/lib/call-deposit";
import { bookingWords } from "@/lib/buyer-words/booking";
import { LANGUAGES, parseLanguage } from "@/lib/store-language";
import { noteForErasure, notesKey } from "@/lib/erasure-index";
import { deriveKey } from "@/lib/secret-box";
import { keepUnlessErased, suppressedCommand, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { assistRemindKey } from "@/lib/assistant-reminder-rules";

/** A checkout that closed longer ago than this is left alone. */
export const REMIND_WITHIN_SECONDS = 6 * 60 * 60;
/** One reminder per address and product in this long, however many checkouts. */
export const ONCE_PER_SECONDS = 7 * 24 * 60 * 60;
/** How long a stop link keeps working. */
const LINK_SECONDS = 400 * 24 * 60 * 60;
/**
 * How many passes may try one checkout's reminder that a sender refused for
 * certain (a 422 for one address, the ceiling spent): each takes an email
 * from the store's figure and writes a stop link, so a refusal that does not
 * pass is not tried on each of the six-hour window's seventy passes (Claude
 * 2's MEDIUM 3 on #3377). The count is kept a day, past every window.
 */
export const REFUSED_TRIES = 3;
const TRIES_SECONDS = 24 * 60 * 60;

export const STOP_TOKEN = /^[0-9a-f]{40}$/;
const SESSION_ID_PATTERN = /^cs_(test|live)_[A-Za-z0-9]{10,200}$/;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const who = (email: string) => sha(`nimbus-recover:${normaliseEmail(email)}`).slice(0, 32);
const sentKey = (session: string) => `nl:recover:sent:${session}`;
const onceKey = (statsId: string, email: string, product: string) =>
  `nl:recover:once:${statsId}:${sha(`nimbus-recover-once:${normaliseEmail(email)}|${product}`).slice(0, 32)}`;
/** The carts ("cart:<ids>") one address was reminded of this week: what forgetRecoveryPerson cannot work out from the store's products alone. */
const cartsKey = (statsId: string, email: string) =>
  `nl:recover:carts:${statsId}:${sha(`nimbus-recover-carts:${normaliseEmail(email)}`).slice(0, 32)}`;
/** How long the carts note lives: an hour past ONCE_PER_SECONDS, because its expiry is set just before the mark it names is taken. */
const CARTS_NOTE_SECONDS = ONCE_PER_SECONDS + 3600;

/**
 * A reminder's final admission, in one step (Codex N1 on #3929): the address's deletion print read again, then the
 * cart's note and both claims written only when neither claim is held, so an erasure that completed after the
 * reminder's first read (its print written, forgetRecoveryPerson finding no note yet) is followed by no write at all.
 * KEYS: the store's deletion prints ("nl:none" with no list), the checkout's sent mark, the address's once mark, the
 * address's carts note ("nl:none" for a reminder that is not a cart's). ARGV: the print ("" with no list), the cart's
 * note member ("" when not a cart), the note's seconds, the sent mark's seconds, the once mark's seconds, and this
 * pass's own value for the sent mark ("sending:" and a random part, so a reply lost can be read back). Answers 1
 * admitted (the note and both claims written), 0 a claim already held, 2 the address erased, -1 a note of another type;
 * nothing is written but on 1, and the note's type is read before any write.
 */
export const RECOVERY_ADMIT = `-- marktmorgen:recovery-admit:v1
if ARGV[1] ~= '' and redis.call('HEXISTS', KEYS[1], ARGV[1]) == 1 then return 2 end
if redis.call('EXISTS', KEYS[2]) == 1 or redis.call('EXISTS', KEYS[3]) == 1 then return 0 end
if ARGV[2] ~= '' then
  local t = redis.call('TYPE', KEYS[4]).ok
  if t ~= 'none' and t ~= 'set' then return -1 end
  redis.call('SADD', KEYS[4], ARGV[2])
  redis.call('EXPIRE', KEYS[4], ARGV[3])
end
redis.call('SET', KEYS[2], ARGV[6], 'EX', ARGV[4])
redis.call('SET', KEYS[3], '1', 'EX', ARGV[5])
return 1`;
/** That address's stop on checkout reminders, for the person's copy to read (lib/person-copy.ts). */
export const recoveryStopMarkKey = (statsId: string, email: string) => offKey(statsId, email);
const offKey = (statsId: string, email: string) => `nl:recover:off:${statsId}:${who(email)}`;
/** What a reminder's stop mark can keep for good, counted in the store's data room before it is sent. */
export const RECOVER_TRACE_BYTES = 192;
const linkKey = (token: string) => `nl:recover:link:${token}`;
const triesKey = (session: string) => `nl:recover:tries:${session}`;

export type CountryAnswer = { state: "ok"; country: string } | { state: "unknown" };

/** The country of the creator's Stripe account, as Stripe says. */
export async function accountCountry(store: Store): Promise<CountryAnswer> {
  if (!store.stripeAccountId || !platformKey()) return { state: "unknown" };
  try {
    const account = await onAccount("GET", store.stripeAccountId, "/account");
    return typeof account.country === "string" && account.country
      ? { state: "ok", country: account.country.toUpperCase() }
      : { state: "unknown" };
  } catch (error) {
    console.error("reading the account country failed", error);
    return { state: "unknown" };
  }
}

/** Where a cart's reminder leads: the store, with the cart put back as it was and open (components/store-cart.tsx). */
export function cartLink(store: Store, ids: string[]): string {
  return `${storeBase(store)}?restore=${ids.map(encodeURIComponent).join(",")}#cart`;
}

/** Where a reminder's link leads: the product's own page on the store. */
export function productLink(store: Store, productId: string): string {
  return `${storeBase(store)}/p/${encodeURIComponent(productId)}`;
}

/** The address was deleted from the store after the reminder's first check: no link is kept, and nothing is sent. */
class StopLinkErased extends Error {}

/**
 * Whether the store was deleted since the reminder read it: its id key goes in the same step as its record
 * (closeStoreRecord, lib/store.ts), before what the store kept is looked for. One that moved to another address still
 * has it. A key that is not there is not enough: the write that made it can fail once the record names the id
 * (ensureStoreId), so the store's own record is asked too, and only one that is gone, or is another store's, is a
 * deletion. Both read exactly: an answer that is not known throws, never "still there" and never "deleted". A store
 * from before ids has no such key and is not asked.
 */
async function storeDeleted(store: Store): Promise<boolean> {
  if (!store.sid) return false;
  const ref = repliesFor(await redisPipeline([["GET", `nl:store:id:${store.sid}`]]), 1)?.[0];
  if (ref !== null && (typeof ref !== "string" || !ref)) throw new UnknownReplyError("whether a reminder's store is still there");
  if (ref !== null) return false;
  const kept = await storeRecordAt(storeRef(store));
  return kept.state === "gone" || kept.sid !== store.sid;
}

async function stopLink(store: Store, email: string): Promise<{ token: string; page: string; oneClick: string }> {
  const token = randomBytes(20).toString("hex");
  const grant = { k: store.statsId, e: normaliseEmail(email), h: store.handle, n: store.name };
  const notes = noteForErasure(store.statsId, email, linkKey(token));
  // The erasure note goes first, each reply a count: a link that may have landed is always one an erasure finds. A note
  // whose link was never written only names a key that is not there.
  if (notes.length) {
    const noted = repliesFor(await redisPipeline(notes), notes.length);
    if (!noted || noted.some((reply) => countOf(reply) === null)) throw new UnknownReplyError("a reminder's stop link");
  }
  // Then the link, only while the address is not deleted from the store, in one step (#4768): the reminder read that
  // before it looked the purchase up, and a deletion that finished in between must not leave a link with the address in
  // it. Read in its exact shape (CX-123 rule 24): anything else is unknown, and the reminder is not sent with a stop
  // link that may lead nowhere (docs/reviews/pf1-sweep-r24.md, F1).
  let erased = false;
  try {
    // A store read before it had a list may have one now, made by the first deletion: read again, never taken as
    // "nobody was deleted". Once a store has a list it keeps it, so this is asked of a store without one only.
    const listId = store.listId ?? (await ensureListId(storeRef(store)))?.listId;
    if (!listId) throw new Error("no list to read the store's deleted people on");
    erased = (await keepUnlessErased(linkKey(token), listId, JSON.stringify(grant), LINK_SECONDS, [normaliseEmail(email)])).size > 0;
  } catch (error) {
    // The call can reject after the write landed (a connection reset before the reply): the link, with the
    // address in it, is taken back at once (best effort, its reply not read as anything), as after a reply that is not
    // known, and the error goes on unchanged (#5285 row #2929, LEVE 1; Claude 5's LOW on #2951).
    await redisPipeline([["DEL", linkKey(token)]]).catch(() => null);
    throw error;
  }
  if (erased) throw new StopLinkErased("the address was deleted before its stop link was written");
  return {
    token,
    page: `${SITE_URL}/unsubscribe?r=${token}`,
    oneClick: `${SITE_URL}/api/mail/unsubscribe?r=${token}`,
  };
}

type StopGrant = { k: string; e: string; n?: unknown; h?: unknown; w?: unknown };

/**
 * The stop link of an email to a member moved from another platform
 * (lib/imports.ts, lib/move-members.ts): the same door, page and one-click
 * address as a checkout reminder's, and the same mark, so pressing it stops
 * every reminder from that store to that address, the move's among them.
 *
 * One link a store and address (review of #3476, MEDIUM 1), the same in the
 * first email, its reminder and every pass that tries a send again: its
 * token is signed with a key of our own, so nobody can make the link of an
 * address, and writing it again only renews it. So a sender that answers
 * "try again later" for a day leaves one link, not one a pass, and a link
 * an email already carries is never taken back by a later pass. Its erasure
 * note is written first and confirmed before the link: a link is never kept
 * that erasure cannot find, and a note whose link was never written only
 * names a key that is not there. Throws when either is not confirmed
 * written, or when there is no key to sign with: nothing is sent then.
 */
export async function moveStopLink(store: Store, email: string): Promise<{ page: string; oneClick: string }> {
  const key = deriveKey("move-stop");
  if (!key || !store.statsId) throw new Error("no key to sign a moved member's stop link with");
  const token = createHmac("sha256", key).update(`${store.statsId}|${normaliseEmail(email)}`).digest("hex").slice(0, 40);
  const grant = { k: store.statsId, e: normaliseEmail(email), h: store.handle, n: store.name, w: "move" };
  const notes = noteForErasure(store.statsId, email, linkKey(token));
  const noted = repliesFor(await redisPipeline(notes), notes.length);
  if (!noted || noted.some((reply) => countOf(reply) === null)) throw new UnknownReplyError("a moved member's stop link");
  const written = repliesFor(await redisPipeline([["SET", linkKey(token), JSON.stringify(grant), "EX", LINK_SECONDS]]), 1);
  if (!written || written[0] !== "OK") throw new UnknownReplyError("a moved member's stop link");
  return {
    page: `${SITE_URL}/unsubscribe?r=${token}`,
    oneClick: `${SITE_URL}/api/mail/unsubscribe?r=${token}`,
  };
}

/**
 * Which of these addresses pressed stop on this store's reminders: one
 * EXISTS each, read exactly (markThere), so an unknown answer throws and is
 * never "did not press stop". A store with no stats id has no marks.
 */
export async function remindersStoppedAmong(store: Pick<Store, "statsId">, emails: string[]): Promise<Set<string>> {
  const stopped = new Set<string>();
  if (!store.statsId || !emails.length) return stopped;
  const statsId = store.statsId;
  const marks = repliesFor(await redisPipeline(emails.map((email) => ["EXISTS", offKey(statsId, email)])), emails.length);
  if (!marks) throw new UnknownReplyError("the reminders' stop marks");
  marks.forEach((mark, i) => {
    if (markThere(mark, "a reminder's stop mark")) stopped.add(emails[i]);
  });
  return stopped;
}

/**
 * A stop link's grant, read from its GET reply only in its exact shape
 * (CX-123 rule 24; docs/reviews/pf1-sweep-r24.md, F2 and F3): one reply,
 * text or nothing. Nothing, or text that is not a grant, is a link we do
 * not know (null); any other reply is unknown and throws, never "no such
 * link".
 */
function stopGrantOf(replies: unknown): StopGrant | null {
  const reply = repliesFor(replies, 1);
  if (!reply || (reply[0] !== null && typeof reply[0] !== "string")) throw new UnknownReplyError("a reminder's stop link");
  const raw = reply[0];
  if (!raw) return null;
  try {
    const grant = JSON.parse(raw) as unknown;
    if (!grant || typeof grant !== "object") return null;
    const { k, e, n, h, w } = grant as { k?: unknown; e?: unknown; n?: unknown; h?: unknown; w?: unknown };
    return typeof k === "string" && typeof e === "string" && k && e ? { k, e, n, h, w } : null;
  } catch {
    return null;
  }
}

/** Who a stop link belongs to, without acting on it. */
export async function readStopToken(
  token: string,
): Promise<{ email: string; storeName: string; stopped: boolean; handle: string; move?: true } | null> {
  if (!STOP_TOKEN.test(token) || !isRedisConfigured()) return null;
  const grant = stopGrantOf(await redisPipeline([["GET", linkKey(token)]]));
  if (!grant) return null;
  // The stop mark is there (1) or not (0); anything else is unknown, never "not stopped".
  const off = repliesFor(await redisPipeline([["EXISTS", offKey(grant.k, grant.e)]]), 1);
  const count = off ? countOf(off[0]) : null;
  if (count !== 0 && count !== 1) throw new UnknownReplyError("a reminder's stop mark");
  // The store's handle, so the page can speak the store's language.
  const handle = typeof grant.h === "string" ? grant.h : "";
  // A link from a moved member's email: the page names those emails (lib/buyer-words/move.ts).
  return { email: grant.e, storeName: typeof grant.n === "string" ? grant.n : "", stopped: count === 1, handle, ...(grant.w === "move" ? { move: true as const } : {}) };
}

/**
 * Stops every reminder from that store to that address, for good. Safe to
 * press twice. True only when Redis answered the stop mark's write "OK";
 * any other reply is unknown and throws, never "Unsubscribed." (F3).
 */
export async function stopReminders(token: string): Promise<boolean> {
  if (!STOP_TOKEN.test(token) || !isRedisConfigured()) return false;
  const grant = stopGrantOf(await redisPipeline([["GET", linkKey(token)]]));
  if (!grant) return false;
  await stopRemindersFor(grant.k, grant.e);
  return true;
}

/**
 * The same stop, for an address whose email from that store (its stats id) bounced for good or was marked as spam:
 * a moved member's first email or reminder (lib/imports.ts, tagged with lib/mail-health.ts moveTags), told by the
 * sender (heardFromSender; review of #3476, MEDIUM 2). Such an email carries no list to be taken off, so its no is
 * kept here, where the move's reminder reads it (remindersStoppedAmong), as a press of its stop link would. The mark's
 * room was taken with the member's invitation (RECOVER_TRACE_BYTES, lib/move-members.ts). Throws unless Redis
 * answered the write "OK" (CX-123 rule 24), so the sender's notice is not taken as heard.
 */
export async function stopRemindersFor(statsId: string, email: string): Promise<void> {
  const set = repliesFor(await redisPipeline([["SET", offKey(statsId, email), new Date().toISOString()]]), 1);
  if (!set || set[0] !== "OK") throw new UnknownReplyError("a reminder's stop mark");
}

/** Whether the address paid this store for any of these products after the checkout opened. */
async function paidSince(store: Store, email: string, productIds: string[], since: number): Promise<boolean> {
  const handles = saleHandles(store);
  const query = new URLSearchParams({
    "customer_details[email]": email,
    status: "complete",
    "created[gte]": String(since),
    limit: "100",
  });
  const listed = await onAccount("GET", store.stripeAccountId as string, `/checkout/sessions?${query}`);
  // Read only in its exact shape (CX-123 rule 24; docs/reviews/pf1-sweep-r24.md,
  // F4): a list of objects. No list, or a row of another shape, is unknown,
  // never "not paid", so no reminder goes to someone who may have paid.
  const data: unknown = listed.data;
  if (!Array.isArray(data) || data.some((row) => row === null || typeof row !== "object" || Array.isArray(row))) {
    throw new Error("Stripe answered an address's checkouts in an unknown shape");
  }
  const rows = data as SessionRecord[];
  // The product an order is for, and the ones added to it, as from a cart (lib/bundle-rules.ts, BUMP_KEYS).
  const bought = (row: SessionRecord) => [row.metadata?.product, ...BUMP_KEYS.map((key) => row.metadata?.[key])];
  const paid = rows.some(
    (row) => isSettled(row) && handles.has(row.metadata?.store ?? "") && bought(row).some((id) => id && productIds.includes(id)),
  );
  // A page cut short is not "not paid", as lib/discount.ts codesMayTakeOff reads Stripe's lists; and only a boolean
  // has_more: false says the list ended (#4425): absent or in another shape is not known to be whole, never "not paid".
  if (!paid && listed.has_more !== false) throw new Error("Stripe answered an address's checkouts cut short or not known to be whole");
  return paid;
}

export type RemindOutcome = "sent" | "skip" | "failed";

/**
 * Whether a mark is there, from its EXISTS reply read only in its exact
 * shape (CX-123 rule 24): the integer 1 or 0. Anything else (no reply, text,
 * another number) is unknown, never "not there", and throws
 * UnknownReplyError, so no reminder goes on it. Each caller already reports
 * a throw as not sent: the checkout sweep counts that one checkout as failed
 * and goes on to the next, and a later pass reads it again (nothing was
 * marked as sent); the asked-for and the
 * Store assistant reminders count it as skipped, as any failure there.
 */
function markThere(reply: unknown, what: string): boolean {
  const count = countOf(reply);
  if (count === 1) return true;
  if (count === 0) return false;
  throw new UnknownReplyError(what);
}

/** The products of a cart that can still go in one and be bought now, in its order: none sold out. */
async function cartItems(store: Store, raw: (string | undefined)[]): Promise<Listing[]> {
  const ids = readCartIds(raw.filter((id): id is string => typeof id === "string" && id !== ""));
  if (ids.length === 0) return [];
  const listed = await readListings(store, ids);
  const kept = ids.flatMap((id) => {
    const product = listed.find((p) => p.id === id);
    return product && cartable(product) && canSellProduct(store, product) ? [product] : [];
  });
  // A limited one with none left is not reminded of, as for one product below (513 [PF1], unit 3); nor one whose count cannot be
  // read, which is never taken for "some left" (CX-123, rule 24; review of 5 November 2026).
  const left = await Promise.all(kept.map((product) => (product.stock !== null ? stockLeft(store, product).catch(() => undefined) : Promise.resolve(null))));
  return kept.filter((_, i) => left[i] !== 0 && left[i] !== undefined);
}

/**
 * Whether a reminder about one product may be sent: unlimited, or limited
 * with some left. A limited one whose count cannot be read is never taken for
 * "some left", as in the cart's reminder above (CX-123, rule 24; 513 [PF1],
 * review of 5 November 2026): the buyer is never sent back to something that
 * may be sold out.
 */
async function someLeftOrUnlimited(store: Store, product: Listing): Promise<boolean> {
  const left = await stockLeft(store, product).then(
    (count) => count,
    () => undefined,
  );
  return left !== undefined && left !== 0;
}

/** A list row read as a contact only when it is a JSON object whose `unsub`, when present, is true or false; else null. */
function contactExact(raw: string): ReturnType<typeof parseContact> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  if ("unsub" in value && typeof (value as { unsub?: unknown }).unsub !== "boolean") return null;
  return parseContact(raw);
}

/**
 * Sends the reminder for one checkout that closed unpaid, when everything
 * above allows it. Called by the five-minute job with each closed checkout
 * of a store that has reminders on.
 */
export async function remindAbandoned(
  store: Store,
  session: SessionRecord,
  nowSeconds = Date.now() / 1000,
): Promise<RemindOutcome> {
  if (!recoveryOn(store) || !store.stripeAccountId || !store.statsId) return "skip";
  const id = typeof session.id === "string" ? session.id : "";
  if (!SESSION_ID_PATTERN.test(id) || session.status !== "expired") return "skip";
  // Consent, as Stripe recorded it. Nothing else counts as a yes.
  if (session.consent?.promotions !== "opt_in") return "skip";
  const meta = session.metadata ?? {};
  const handles = saleHandles(store);
  if (!handles.has(meta.store ?? "")) return "skip";
  const closed = typeof session.expires_at === "number" ? session.expires_at : 0;
  if (!closed || nowSeconds - closed > REMIND_WITHIN_SECONDS || closed > nowSeconds) return "skip";
  const typed = session.customer_details?.email;
  const email = typeof typed === "string" && typed ? typed : typeof session.customer_email === "string" ? session.customer_email : "";
  if (!email) return "skip";
  // The buyer checked the Store assistant's own box for this checkout
  // (lib/assistant-reminder.ts): its reminder is the one, an hour on.
  const assisted = repliesFor(await redisPipeline([["EXISTS", assistRemindKey(id)]]), 1);
  if (!assisted) throw new UnknownReplyError("the Store assistant's reminder mark");
  if (markThere(assisted[0], "the Store assistant's reminder mark")) return "skip";

  const created = typeof session.created === "number" ? session.created : closed - RECOVERY_OPEN_SECONDS;
  // A call (lib/calls.ts): its time was held only while the checkout was
  // open, so the reminder leads back to the times still open, never to a
  // time that may have gone. Not for a session from a package: nothing was
  // to be paid, and its own link books another.
  if (meta.kind === "call") {
    if (meta.package) return "skip";
    const start = Number(meta.start);
    const product = meta.product ? await readListing(store, meta.product) : null;
    if (!Number.isSafeInteger(start) || start <= 0) return "skip";
    if (!product || !product.call || product.hidden || !canSellProduct(store, product)) return "skip";
    // The length chosen, on a call with several (lib/call-lengths.ts), as the sale keeps it.
    const minutes = /^\d{1,3}$/.test(meta.minutes ?? "") ? Number(meta.minutes) : undefined;
    if (!(await hasOpenTime(store, product as CallListing, minutes))) return "skip";
    return deliver(store, { kind: "call", product, start, tz: meta.tz ?? "", minutes }, email, {
      claim: id,
      since: created,
      why: givingWords(store.language).recoverWhyCheckout(store.name),
    });
  }
  // A cart (lib/cart-checkout.ts): one reminder of what is in it that can still be bought.
  if (meta.cart === "yes") {
    const items = await cartItems(store, [meta.product, ...BUMP_KEYS.map((key) => meta[key])]);
    if (items.length === 0) return "skip";
    return deliver(store, { kind: "cart", items }, email, {
      claim: id,
      since: created,
      why: givingWords(store.language).recoverWhyCheckout(store.name),
    });
  }

  // Only something that can still be bought, and bought now.
  const product = meta.product ? await readListing(store, meta.product) : null;
  if (!product || product.call || !canSellProduct(store, product)) return "skip";
  if (!(await someLeftOrUnlimited(store, product))) return "skip";

  return deliver(store, { kind: "product", product, preorder: meta.preorder === "yes" }, email, {
    claim: id,
    since: created,
    why: givingWords(store.language).recoverWhyCheckout(store.name),
  });
}

/** Whether a call has a time or a session anybody could book now. Unreadable is no. */
async function hasOpenTime(store: Store, product: CallListing, minutes?: number): Promise<boolean> {
  // At the length the buyer chose, on a call with several (lib/call-lengths.ts): the link leads to its times.
  const chosen = minutes && listedLengths(product.call, product.priceCents).some((l) => l.minutes === minutes) ? minutes : null;
  const offer = await slotsForProduct(store, product, null, chosen);
  if (!offer) return false;
  return offer.sessions.length > 0 || offer.days.some((day) => day.starts.length > 0);
}

/** Where a call's reminder leads: its page of open times on the store. */
export function bookLink(store: Store, productId: string): string {
  return `${storeBase(store)}/book/${encodeURIComponent(productId)}`;
}

/**
 * Sends the reminder a buyer asked for themselves, on the way back from a
 * checkout they did not finish (lib/checkout-ask.ts). The same email, under
 * the same limits; what differs is who said yes, and where.
 */
export async function remindAsked(
  store: Store,
  ask: { productId: string; email: string; askedAt: number; key: string; from?: "checkout" | "page" },
): Promise<RemindOutcome> {
  if (!recoveryOn(store) || !store.stripeAccountId || !store.statsId) return "skip";
  // A cart, asked for on the way back from its checkout (lib/checkout-ask.ts, CART_ASK).
  const cart = cartAskIds(ask.productId);
  if (cart) {
    const items = await cartItems(store, cart);
    if (items.length === 0) return "skip";
    return deliver(store, { kind: "cart", items }, ask.email, { claim: `ask-${ask.key}`, since: ask.askedAt, why: givingWords(store.language).recoverWhyAsked(store.name) });
  }
  const product = await readListing(store, ask.productId);
  if (!product || product.call || product.hidden || !canSellProduct(store, product)) return "skip";
  if (!(await someLeftOrUnlimited(store, product))) return "skip";
  const g = givingWords(store.language);
  return deliver(store, { kind: "product", product }, ask.email, {
    claim: `ask-${ask.key}`,
    since: ask.askedAt,
    why: g.recoverWhyAsked(store.name),
    // Asked for on the product's page: no checkout was left, and the email says what was asked.
    ...(ask.from === "page"
      ? { subject: g.pageAskSubject(product.title), lead: g.pageAskLead(product.title, store.name), only: g.pageAskOnly(g.recoverWhyAsked(store.name)) }
      : {}),
  });
}

/**
 * Sends the Store assistant's reminder for one checkout that closed unpaid
 * (lib/assistant-reminder.ts), to the address the buyer typed beside the box
 * they checked at checkout. The same email under the same limits as the
 * other two; what differs is who said yes, where (`why`), and the AI line
 * (`note`). Needs the postal address and a checkout of this store that
 * Stripe says expired; the caller has checked the consent and the timing.
 */
export async function remindAssisted(
  store: Store,
  session: SessionRecord,
  input: { email: string; why: string; note?: (products: Listing[]) => Promise<string[]> },
  nowSeconds = Date.now() / 1000,
): Promise<RemindOutcome> {
  if (!store.stripeAccountId || !store.statsId || !store.recovery.address || !input.email) return "skip";
  const id = typeof session.id === "string" ? session.id : "";
  if (!SESSION_ID_PATTERN.test(id) || session.status !== "expired") return "skip";
  const meta = session.metadata ?? {};
  if (!saleHandles(store).has(meta.store ?? "")) return "skip";
  const closed = typeof session.expires_at === "number" ? session.expires_at : 0;
  if (!closed || closed > nowSeconds) return "skip";
  const created = typeof session.created === "number" ? session.created : closed - RECOVERY_OPEN_SECONDS;
  const how = { claim: id, since: created, why: input.why, note: input.note };
  if (meta.cart === "yes") {
    const items = await cartItems(store, [meta.product, ...BUMP_KEYS.map((key) => meta[key])]);
    if (items.length === 0) return "skip";
    return deliver(store, { kind: "cart", items }, input.email, how);
  }
  const product = meta.product ? await readListing(store, meta.product) : null;
  if (!product || product.call || meta.kind === "call" || !canSellProduct(store, product)) return "skip";
  if (!(await someLeftOrUnlimited(store, product))) return "skip";
  return deliver(store, { kind: "product", product, preorder: meta.preorder === "yes" }, input.email, how);
}

/**
 * The one email, and everything that stands in front of it whoever agreed:
 * never twice for one checkout, once per address and product in a week,
 * never to an address that pressed stop or left the creator's list, and
 * never to somebody who has paid for it since.
 */
async function deliver(
  store: Store,
  about: { kind: "product"; product: Listing; preorder?: boolean } | { kind: "cart"; items: Listing[] } | { kind: "call"; product: Listing; start: number; tz: string; minutes?: number },
  email: string,
  how: {
    claim: string;
    since: number;
    why: string;
    subject?: string;
    lead?: string;
    only?: string;
    /**
     * Lines written for this email once every gate above has let it through
     * and its room is taken, put under its first line: the Store assistant's
     * AI line with its label (lib/assistant-reminder.ts). None is fine.
     */
    note?: (products: Listing[]) => Promise<string[]>;
  },
): Promise<RemindOutcome> {
  const id = how.claim;
  const statsId = store.statsId as string;
  const ids = about.kind === "cart" ? about.items.map((p) => p.id) : [about.product.id];
  // What "once a week" counts: one product, or one cart of the same products in any order.
  const onceFor = about.kind === "cart" ? `cart:${[...ids].sort().join(",")}` : about.product.id;
  // Read only in their exact shape (CX-123 rule 24): one reply for each of
  // the five, each mark exactly 0 or 1, the contact text or nothing. An
  // unknown one throws before anything is claimed or sent.
  const marks = repliesFor(
    await redisPipeline([
      ["EXISTS", sentKey(id)],
      ["EXISTS", offKey(statsId, email)],
      ["EXISTS", onceKey(statsId, email, onceFor)],
      store.listId ? ["HGET", leadsKey(store.listId), normaliseEmail(email)] : ["EXISTS", "nl:none"],
      suppressedCommand(store.listId, email),
    ]),
    5,
  );
  if (!marks) throw new UnknownReplyError("the checkout reminder's marks");
  const [sent, off, once, contact, deleted] = marks;
  const wasSent = markThere(sent, "the checkout reminder's sent mark");
  const stopped = markThere(off, "the checkout reminder's stop mark");
  const heardThisWeek = markThere(once, "the checkout reminder's once-a-week mark");
  // With a list, the contact is its text or nothing; without one, the placeholder is a one-key EXISTS, so exactly 0
  // or 1 like the other marks (Codex Z on #2929): any other count is unknown.
  if (store.listId) {
    if (contact !== null && typeof contact !== "string") throw new UnknownReplyError("the list contact for the checkout reminder");
  } else {
    markThere(contact, "the checkout reminder's no-list placeholder");
  }
  // Somebody deleted from this store is never written to again
  // (lib/suppression.ts): HEXISTS answers exactly 1 or 0, and a lost reply
  // is unknown, never "not erased" (CX-116 on #2929).
  const erased = markThere(deleted, "the checkout reminder's erasure check");
  if (wasSent || stopped || heardThisWeek) return "skip";
  if (erased) return "skip";
  // Someone who left the creator's list has said no to their email, and a
  // reminder is their email.
  // A contact text that does not read as a contact is unknown (rule 24), never "has not left the list"
  // (tests/recovery-marks-exact.test.ts), as the review requests and product updates read it.
  if (store.listId && typeof contact === "string" && contactExact(contact) === null) throw new UnknownReplyError("the list contact for the checkout reminder");
  if (store.listId && parseContact(contact)?.unsub) return "skip";

  if (await paidSince(store, email, ids, how.since)) {
    await redisPipeline([["SET", sentKey(id), "paid", "EX", ONCE_PER_SECONDS]]);
    return "skip";
  }

  // The cart's note and both claims, in one step that reads the address's deletion print again (RECOVERY_ADMIT, Codex
  // N1 on #3929): an erasure that completed since the first read leaves nothing written and nothing sent. A cart's mark
  // is still noted under the address as it is taken, so deleting the person finds it (forgetRecoveryPerson); the note
  // outlives every mark it names (CARTS_NOTE_SECONDS). Whichever pass gets here first is the only one: a claim already
  // held is "skip". A reply in any other shape is unknown and nothing is sent; claims it may have taken can only hold
  // back this one optional reminder for its week, the safe side.
  const claim = `sending:${randomBytes(9).toString("hex")}`;
  const admitted = await redisPipeline([["EVAL", RECOVERY_ADMIT, 4,
    store.listId ? suppressedKey(store.listId) : "nl:none", sentKey(id), onceKey(statsId, email, onceFor), about.kind === "cart" ? cartsKey(statsId, email) : "nl:none",
    store.listId ? suppressionPrint(store.listId, email) : "", about.kind === "cart" ? onceFor : "", CARTS_NOTE_SECONDS, ONCE_PER_SECONDS * 2, ONCE_PER_SECONDS, claim]])
    .then((replies) => repliesFor(replies, 1)?.[0], () => undefined);
  if (admitted === 0 || admitted === 2) return "skip";
  if (admitted !== 1) {
    // Answered in another shape: read back. The sent mark holding this pass's own value means the script ran and both
    // claims are this pass's: nothing was sent, so both are given back and the next pass asks again (Claude 5's LOW on
    // #2929: no week held back on an email that never went). Anything else took nothing here, so nothing is given back.
    const held = await redisPipeline([["GET", sentKey(id)]]).then((replies) => repliesFor(replies, 1)?.[0], () => undefined);
    if (held === claim) await redisPipeline([["DEL", sentKey(id)], ["DEL", onceKey(statsId, email, onceFor)]]).catch(() => null);
    throw new UnknownReplyError("the checkout reminder's claim");
  }

  // The stop mark this email's link may leave is kept for as long as the
  // store is, so it takes its room before the email goes (lib/store-data.ts):
  // a store whose room is full sends no reminder until it has room again.
  if (!(await takeDataBytes(store, "off", RECOVER_TRACE_BYTES)).ok) {
    await redisPipeline([["DEL", sentKey(id)], ["DEL", onceKey(statsId, email, onceFor)]]);
    return "failed";
  }
  const name = store.name;
  const { w, money } = speech(store);
  const g = givingWords(store.language);
  // Before the stop link, not after it (#4768): the store assistant's sentence can take seconds, and somebody deleted
  // while it is written is then found by the link's own check, just before the email goes.
  const noted = how.note ? await how.note(about.kind === "cart" ? about.items : [about.product]).catch(() => [] as string[]) : [];
  // An unknown stop link write sends nothing (stopLink throws), and lets go
  // of both claims as a failed send does: a "sending" mark left behind would
  // skip this checkout, and the once-a-week mark the address, for a week.
  let stop: Awaited<ReturnType<typeof stopLink>> | undefined;
  try {
    stop = await stopLink(store, email);
    // Asked once the link is there, as late as can be: a deletion that began before leaves its records unread by this
    // pass, so what the pass wrote about the buyer is taken away here (of the notes only this link's: the others still lead to
    // the buyer's earlier links); one that begins after finds the link's note.
    if (await storeDeleted(store)) {
      await redisPipeline([["DEL", linkKey(stop.token)], ["DEL", sentKey(id)], ["DEL", onceKey(statsId, email, onceFor)], ["DEL", cartsKey(statsId, email)], ["ZREM", notesKey(statsId, email), linkKey(stop.token)]]);
      return "skip";
    }
  } catch (error) {
    // Its note goes after it, in the same call: a note stays only where the link may.
    if (stop) await redisPipeline([["DEL", linkKey(stop.token)], ["ZREM", notesKey(statsId, email), linkKey(stop.token)]]).catch(() => null);
    await redisPipeline([["DEL", sentKey(id)], ["DEL", onceKey(statsId, email, onceFor)]]);
    // Deleted since the first check: nothing is kept and nothing is sent, as when the admission finds it.
    if (error instanceof StopLinkErased) return "skip";
    throw error;
  }
  // What became of the email (rule 30, as 283 [HG2]); see after the send.
  let outcome: SendOutcome = "uncertain";
  let subject = "";
  let text = "";
  // An error while the email is written comes before the sender is asked:
  // nothing went, so it is a refusal (Claude 2's LOW on #3377, as the call
  // reminders' sendReminder), never marks kept on an email never sent.
  let written = false;
  try {
    const note = noted.length ? ["", ...noted] : [];
    const foot = [how.only ?? g.recoverOnly(how.why), "", g.recoverStop(name, stop.page), `${name} · ${store.recovery.address}`, g.sentWith];
    if (about.kind === "cart") {
      const c = cartWords(store.language);
      const titles = about.items.map((p) => p.title);
      const listed = titles.length > 1 ? `${titles.slice(0, -1).join(", ")} ${c.and} ${titles[titles.length - 1]}` : titles[0];
      const now = Math.floor(Date.now() / 1000);
      subject = c.mailSubject(name);
      text = [
        c.mailLead(listed, name),
        ...note,
        "",
        c.mailHere,
        cartLink(store, ids),
        "",
        c.mailPrices,
        ...about.items.map((p) => `- ${p.title}: ${money(salePrice(p.priceCents, saleOff(store.sale, p, now)))}`),
        "",
        ...foot,
      ].join("\n");
    } else if (about.kind === "call") {
      // The time the buyer picked, in the time zone they picked it in, so they know which checkout this was.
      const product = about.product;
      const tz = isTimeZone(about.tz) ? about.tz : (product.call?.tz ?? "UTC");
      const locale = LANGUAGES[parseLanguage(store.language)].locale;
      const when = `${readableTime(about.start, tz, locale)} (${zoneName(about.start, tz, locale)})`;
      subject = g.callSubject(product.title);
      // A deposit on an in-person booking (lib/call-deposit.ts): said as the booking page and Stripe's page say it, at today's price.
      const due = chargeNow({ priceCents: product.priceCents, currency: store.currency, deposit: product.call?.deposit ?? null, inPerson: Boolean(product.call?.place) });
      const deposit = due.rest > 0 ? [bookingWords(store.language).depositRest(money(due.rest), store.name)] : [];
      // A call with several lengths (lib/call-lengths.ts): the length chosen, at its price today, and the link to its times;
      // a length since taken off the list leads to the call's lengths, from the lowest price.
      const lengths = product.call ? listedLengths(product.call, product.priceCents) : [];
      const chosen = lengths.find((l) => l.minutes === about.minutes) ?? null;
      const title = chosen ? `${product.title}${bookingWords(store.language).chosenLength(chosen.minutes)}` : product.title;
      const price = chosen ? money(chosen.cents) : lengths.length ? w.fromPrice(money(fromPrice(lengths) as number)) : money(product.priceCents);
      const link = chosen ? `${bookLink(store, product.id)}?length=${chosen.minutes}` : bookLink(store, product.id);
      text = [g.callLead(title, when, name), "", g.callHere, link, "", g.recoverPrice(price), ...deposit, "", ...foot].join("\n");
    } else {
    const product = about.product;
    // The price as the store page says it: the floor of a price the buyer
    // chooses, and a membership's trial and set number of payments with it;
    // during a store-wide sale, its sale price, as the cart's reminder says it (DISC-S-2).
    const price = money(salePrice(fromPriceCents(product), saleOff(store.sale, product, saleClock())));
    const from = (said: string) => (product.options.length > 1 ? w.fromPrice(said) : said);
    const priceWords = activePwyw(product)
      ? g.youChoosePrice(money(product.priceCents))
      : product.recurring
        ? from(membershipLine(store, product.recurring, price, activeIntro(product, store.tiers)))
        : from(price);
    // The plan the product page offers today, with the checkout's own condition (lib/product-extras.ts activePlan: one-off
    // products only, covering every price): never for a pre-order, whose checkout takes no plan (lib/store-checkout.ts),
    // nor for a product coming soon, whose page has a waitlist or a pre-order where the plan would be (lib/preorders.ts).
    // Coming soon is one exact read, only for a product with a plan; unknown is "coming soon": no plan line on a guess.
    // A bundle the buyer picks from is bought on PickBundleForm, which offers no plan (Claude 3, Claude 7, Codex N4).
    const offered = about.preorder || picks(product) !== null ? null : activePlan(product);
    const plan = offered && !(await isComingSoon(store, product.id).catch(() => true)) ? offered : null;
    subject = how.subject ?? g.recoverSubject(product.title);
    text = [
      how.lead ?? g.recoverLead(product.title, name),
      ...note,
      "",
      g.recoverHere,
      productLink(store, product.id),
      "",
      g.recoverPrice(priceWords),
      // A payment plan the product already offers on that page (630 [HN6](15)): said as the page says it, at today's
      // amounts; never one it does not offer (a membership, a price the buyer chooses, a plan paused or short).
      ...(plan ? [g.recoverPlan(planLine(store, plan))] : []),
      "",
      ...foot,
    ].join("\n");
    }
    written = true;
  } catch (error) {
    console.error("a checkout reminder could not be written; nothing was sent", store.handle, error);
    outcome = "refused";
  }

  // Only a certain refusal lets the marks go, so the next pass of the
  // five-minute job asks again, up to REFUSED_TRIES. An answer not known (a
  // timeout, a server error, an error thrown on the way, as 283 [HG2] reads
  // it) may mean it went: both marks are kept, so no later pass of the
  // six-hour window writes to the buyer again, takes another email from the
  // store's figure (taken before each request, even one Amazon's once mark
  // then holds back) or writes another stop link.
  if (written) {
    try {
      outcome = await sendEmailOutcome({ meter: { by: "store", store: store, kind: "email" },
        // An email that asks for a sale is the creator's, like their list's:
        // from their own address where there is one (lib/mail-from.ts).
        from: fromCreator(store),
        to: email,
        subject: subject.slice(0, 200),
        text,
        replyTo: store.email,
        headers: { "List-Unsubscribe": `<${stop.oneClick}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        idempotencyKey: `nimbus-recover:${id}`,
      });
    } catch (error) {
      console.error("sending a checkout reminder threw on the way; it may have gone, so its marks are kept", store.handle, error);
    }
  }
  if (outcome === "sent") {
    await redisPipeline([["SET", sentKey(id), "sent", "EX", ONCE_PER_SECONDS * 2]]);
  } else if (outcome === "refused") {
    // The stop link of an email that never went is taken back at once, as an
    // unknown stop link write does (stopLink). The refusal is counted: below
    // REFUSED_TRIES both marks go and the next pass asks again; at it, or with
    // a count that does not read, the checkout's mark is kept, so no later
    // pass takes another email from the figure for it. The once-a-week mark
    // goes either way: the address heard nothing about the product.
    const counted = repliesFor(await redisPipeline([["DEL", linkKey(stop.token)], ["INCR", triesKey(id)], ["EXPIRE", triesKey(id), TRIES_SECONDS]]), 3);
    const tries = counted ? countOf(counted[1]) : null;
    if (tries !== null && tries > 0 && tries < REFUSED_TRIES) {
      await redisPipeline([["DEL", sentKey(id)], ["DEL", onceKey(statsId, email, onceFor)]]);
    } else {
      await redisPipeline([["DEL", onceKey(statsId, email, onceFor)]]);
      console.error("a checkout reminder was refused for certain too many times; it is left", store.handle, id, tries);
    }
  } else {
    console.error("a checkout reminder may have gone; its marks are kept and it is not sent again", store.handle, id);
  }
  return outcome === "sent" ? "sent" : "failed";
}

/** Whether a carts-note member is in the one shape deliver writes it: "cart:" and its ids, each a cart id, unique, sorted. */
function cartMember(member: string): boolean {
  if (!member.startsWith("cart:")) return false;
  const ids = member.slice("cart:".length).split(",");
  return readCartIds(ids).length === ids.length && ids.join(",") === [...ids].sort().join(",");
}

/**
 * Forgets that one person heard a reminder about each product this week
 * (lib/person-erasure.ts). Their press of "stop" is kept: it is their own
 * no, a one-way hash of the address, and the store's fingerprint of the
 * deleted address says the same (lib/suppression.ts).
 */
export async function forgetRecoveryPerson(statsId: string | null, productIds: string[], email: string): Promise<number> {
  // Not on an empty catalogue: the carts note below names cart marks no product id of today can (every product
  // removed after the reminder), so it is read whatever the store lists now (Codex G; review of #3929).
  if (!statsId || !isRedisConfigured()) return 0;
  // The carts they were reminded of this week, read exactly: a list that does not read is unknown, never "no carts".
  const noted = repliesFor(await redisPipeline([["SMEMBERS", cartsKey(statsId, email)]]), 1);
  const carts = noted ? stringList(noted[0]) : null;
  if (!carts) throw new UnknownReplyError("the carts an address was reminded of");
  // Each member only in the one shape a reminder writes it (deliver's onceFor: "cart:" and its sorted ids): any other
  // is a reply that does not read, so the note, the only way to the real mark, is kept and the erasure is not finished
  // (Codex X7 on #3929), never a wrong key deleted and the note with it.
  if (!carts.every(cartMember)) throw new UnknownReplyError("a cart an address was reminded of");
  const marks = [...productIds, ...carts].map((p) => onceKey(statsId, email, p));
  // No product and no noted cart: nothing to delete, and a DEL with no key is an error, not "nothing here".
  if (!marks.length) return 0;
  // The count only in its exact shape (CX-123 rule 24; docs/reviews/pf1-sweep-r24.md, F5):
  // anything else is unknown, and the erasure says this step could not finish, never "nothing here".
  // A count above the distinct keys sent does not match the DEL that ran (#4797): unknown too. DEL removes at most one
  // per distinct key, so a mark named twice still allows only one (as lib/discord-access.ts).
  const keys = [...marks, ...(carts.length ? [cartsKey(statsId, email)] : [])];
  const gone = repliesFor(await redisPipeline([["DEL", ...keys]]), 1);
  const count = gone ? countOf(gone[0]) : null;
  if (count === null || count > new Set(keys).size) throw new UnknownReplyError("the deletion of an address's reminder marks");
  // The note itself, when there was one, is not a mark.
  return Math.max(0, count - (carts.length ? 1 : 0));
}
