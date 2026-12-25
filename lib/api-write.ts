/**
 * What a key that may write (lib/api-keys.ts) can change, and nothing more
 * (added 12 October 2026). The same rules as the studio's own doors, so a
 * creator's tool can never do through the API what the studio would refuse:
 *
 *   - Adding somebody to the list only with the caller's word, in the
 *     request itself, that they agreed to hear from the creator, as an
 *     import asks; never anybody who unsubscribed here, whatever the caller
 *     says. Somebody new starts the sequences a new subscriber starts.
 *   - Changing labels only of somebody already on the list; a label added
 *     starts the sequences that label starts, as in the studio.
 *   - Giving a product as an import gives one (lib/imported-purchases.ts):
 *     a file, a link, a course, a podcast or a bundle, never a membership, a
 *     call or one of several prices. It is shown to the buyer as given by
 *     the store, never as a sale, and only what the API gave is taken back
 *     through it.
 *   - The one email to say so, when asked, from the store's name, inside the
 *     same thirty-day allowance as an import's emails, and only while the
 *     store's plan is running.
 *
 * Each store may add GIVES_PER_DAY products and ADDS_PER_DAY new people a
 * day through the API: far more than a sync needs, and a wall for a loop.
 */
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { type Store, ensureListId, ensureStatsId, setPastBuyers, storeRef } from "@/lib/store";
import { readCards, readListing, readListings } from "@/lib/catalog";
import { LANGUAGES, parseLanguage } from "@/lib/store-language";
import { deliverableItems } from "@/lib/bundle-rules";
import { MAX_CONTACT_NAME, changeLabels, importContactRows, leadsKey, parseContact, readTags } from "@/lib/contacts";
import { enroll } from "@/lib/flows";
import { grantUnlessErased, importedFor, takeGiven } from "@/lib/imported-purchases";
import { suppressedAmong, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { NIMBUS_FROM, type SendOutcome, isSenderConfigured, sendEmailOutcome } from "@/lib/email";
import { mailDay, releaseDay, reserveDay } from "@/lib/mail";
import { pauseForSending } from "@/lib/mail-health";
import { isPaidUp } from "@/lib/billing";
import { releaseMoved, reserveMoved } from "@/lib/imports";
import { storeBase } from "@/lib/purchase-email";
import { accessWords } from "@/lib/buyer-words/access";
import { redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countWithin, repliesFor, stringList } from "@/lib/redis-reply";
import { claimMark, claimValue, releaseMark } from "@/lib/claim-mark";
import { withinLimit } from "@/lib/request-guard";
import { takeAllowance } from "@/lib/store-allowance";
import { reservePaidResourceWindow } from "@/lib/contract-resource-window";
import { API_WRITE_UNITS } from "@/lib/store-allowance-rules";
import { DataRoomError } from "@/lib/store-data";
import { emailDocument, emailParagraphs } from "@/lib/email-document";
import { createHash } from "node:crypto";

export const ADDS_PER_DAY = 2_000;
export const GIVES_PER_DAY = 1_000;

/**
 * What an API write still owes after the write itself went through (#3979, #4035, #4077), so that a retry of the same
 * request finishes it after a lost reply or a failed start, once.
 *
 *   nl:api:owe:<listId>:<hash>     A set for a contact on the list: "j" (the sequences a new subscriber starts) and
 *                                  "t:<label>" (the ones that label starts). Added to before the contact is written;
 *                                  each member goes once its start went through, so two requests for one person never
 *                                  clear what the other still owes. Starting twice starts nobody twice (lib/flows.ts).
 *   nl:api:told:<statsId>:<hash>   The access email of one gift, taken by the one request that sends it. That it is
 *                                  owed is kept in the gift's own record (`mail`), written in the same step. Let go
 *                                  again when nothing was handed to the email service, so a retry can send it.
 *
 * Both are named by a one-way hash of the address, never the address, and gone by themselves after OWE_SECONDS.
 */
export const OWE_SECONDS = 86_400;
const hashed = (scope: string, what: string) => createHash("sha256").update(`nimbus-api-owe:${scope}:${what}`).digest("hex").slice(0, 32);
const oweKey = (listId: string, email: string) => `nl:api:owe:${listId}:${hashed(listId, email)}`;
const toldKey = (statsId: string, email: string, gift: { productId: string; at: number }) => `nl:api:told:${statsId}:${hashed(statsId, `${email}\n${gift.productId}\n${gift.at}`)}`;
/**
 * The commands one API request sends for this at the most: a contact's set read (SMEMBERS), added to and given its end
 * (SADD, EXPIRE) and cleared (SREM), and the contact read again after its write (HGET). A gift sends as many when its
 * mark's answer is lost and nothing is sent: SET NX, GET, and the script that lets it go, three as billed. Priced,
 * with one more sequence check, on every API request of each plan (tests/plan-cost-registry.ts, line api-write-owed;
 * tests/api-write-follow-up-cost.test.ts).
 */
export const OWE_COMMANDS = 5;

const JOINED = "j";
/** A label however it is written (sameLabel), so one spelled another way is one member and not one more. */
const labelMoment = (tag: string) => `t:${tag.toLowerCase()}`;
const sameLabel = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const holds = (labels: string[], tag: string) => labels.some((l) => sameLabel(l, tag));

/** Notes what a contact is owed before the write that makes it; the write goes on only when this was kept whole. */
async function noteOwed(key: string, moments: string[]): Promise<boolean> {
  const replies = repliesFor(await redisPipeline([["SADD", key, ...moments], ["EXPIRE", key, OWE_SECONDS]]), 2);
  return replies !== null && countWithin(replies[0], ["SADD", key, ...moments]) !== null && replies[1] === 1;
}

/**
 * Starts what a contact is owed: "joined", and each label on the contact (`labels`). One that is not there was taken
 * off since, or is about to be written by another request: it is neither started nor cleared. What started leaves the
 * note; what failed stays, and the request says to try again.
 */
async function settleOwed(store: Store, email: string, key: string, moments: string[], labels: string[]): Promise<boolean> {
  const due = moments.filter((m) => m === JOINED || holds(labels, m.slice(2)));
  const started: string[] = [];
  for (const moment of due) {
    if (await enroll(store, email, moment === JOINED ? { joined: true } : { joined: false, tag: moment.slice(2) })) started.push(moment);
  }
  if (started.length > 0) await redisPipeline([["SREM", key, ...started]]);
  return started.length === due.length;
}

export type WriteError =
  | "email"
  | "consent"
  | "unsubscribed"
  | "deleted"
  | "list_full"
  | "not_on_list"
  | "labels"
  | "unknown_product"
  | "ambiguous_product"
  | "cannot_give"
  | "nothing_to_give"
  | "not_given_here"
  | "cannot_email"
  | "daily_limit"
  | "monthly_limit"
  | "no_place"
  | "store_full"
  | "unavailable";

// `message`, when given, is said instead of the code's fixed words: the store's own figure, in its own window.
type Done<T> = { ok: true; value: T } | { ok: false; error: WriteError; message?: string };

const fail = <T>(error: WriteError, message?: string): Done<T> => (message ? { ok: false, error, message } : { ok: false, error });

/** A refusal of the store's API figure, said as lib/api-guard.ts says it: used, no place this month, or not counted. */
export const refusedFigure = <T>(taken: { reason: "used" | "pool" | "unknown"; message: string }): Done<T> =>
  taken.reason === "used" ? fail("monthly_limit", taken.message) : taken.reason === "pool" ? fail("no_place", taken.message) : fail("unavailable");

function readEmail(raw: unknown): string {
  const email = normaliseEmail(typeof raw === "string" ? raw : "");
  return email && email.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(email) ? email : "";
}

function readLabels(raw: unknown): string[] | null {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.some((t) => typeof t !== "string")) return null;
  return readTags(raw as string[]);
}

/**
 * Whether a labels request adds any label (232 [CA1] unit 4c): one that only
 * removes labels creates no enrollment and stays open while a plan is unpaid
 * or disputed; an `add` that cannot be read counts as adding.
 */
export function addsLabels(body: Record<string, unknown>): boolean {
  const add = readLabels(body.add);
  return add === null || add.length > 0;
}

/** Adds somebody who agreed to hear from the creator to the list; "already" when they are on it agreeing. */
export async function addLead(store: Store, body: Record<string, unknown>): Promise<Done<{ email: string; status: "added" | "already" }>> {
  const email = readEmail(body.email);
  if (!email) return fail("email");
  if (body.agreed !== true) return fail("consent");
  const tags = readLabels(body.tags);
  if (!tags) return fail("labels");
  if (store.period?.funded === true && !(await reservePaidResourceWindow(store))) return fail("unavailable");
  const name = typeof body.name === "string" ? body.name.replace(/\s+/g, " ").trim().slice(0, MAX_CONTACT_NAME) : "";
  const listId = store.listId ?? (await ensureListId(storeRef(store)))?.listId;
  if (!listId) return fail("list_full");
  // The contact and what an earlier try still owes them, read together.
  const owe = oweKey(listId, email);
  const read = repliesFor(await redisPipeline([["HGET", leadsKey(listId), email], ["SMEMBERS", owe]]), 2);
  const earlier = read ? stringList(read[1]) : null;
  if (!read || !earlier) return fail("unavailable");
  const had = parseContact(read[0]);
  if (!had && !(await withinLimit("api-add", store.sid ?? store.handle, ADDS_PER_DAY, 86_400))) return fail("daily_limit");
  // A contact written is API_WRITE_UNITS of the window's API requests, the request itself one of them.
  if (!had) {
    // Used, or not counted just now (no place this month, or the database did not answer): said as each is.
    const taken = await takeAllowance(store, "api", API_WRITE_UNITS - 1);
    if (!taken.ok) return refusedFigure(taken);
  }
  // The labels the contact holds after this write, at the most a contact keeps: only those start anything.
  const labels = readTags([...(had?.tags ?? []), ...tags]);
  // Somebody there who had not agreed (a free download, a buyer) joins with this request, as somebody new does.
  const fresh = [...(had?.agreed || had?.unsub ? [] : [JOINED]), ...labels.filter((t) => !had || !holds(had.tags, t)).map(labelMoment)];
  if (fresh.length > 0 && !(await noteOwed(owe, fresh))) return fail("unavailable");
  const [outcome] = await importContactRows(listId, [{ email, name, tags }], store);
  if (outcome === "left" || outcome === "full") {
    // No longer agreeing, or not on the list: nothing can start.
    if (fresh.length > 0) await redisPipeline([["SREM", owe, ...fresh]]);
    return fail(outcome === "left" ? "unsubscribed" : "list_full");
  }
  // What the contact holds now. One changed at the same moment (a purchase, another request) keeps that change, and a
  // label asked for may not be written: said, and nothing owed is cleared, so the same request writes it.
  const now = repliesFor(await redisPipeline([["HGET", leadsKey(listId), email]]), 1);
  const kept = now ? parseContact(now[0]) : null;
  if (!kept?.agreed || kept.unsub || labels.some((t) => holds(tags, t) && !holds(kept.tags, t))) return fail("unavailable");
  const due = [...new Set([...earlier, ...fresh])];
  if (!(await settleOwed({ ...store, listId }, email, owe, due, kept.tags))) return fail("unavailable");
  return { ok: true, value: { email, status: outcome === "added" ? "added" : "already" } };
}

/** Adds and takes away labels of somebody on the list. */
export async function changeLeadLabels(store: Store, body: Record<string, unknown>): Promise<Done<{ email: string; labels: string[] }>> {
  const email = readEmail(body.email);
  if (!email) return fail("email");
  const add = readLabels(body.add);
  const remove = readLabels(body.remove);
  if (!add || !remove || (!add.length && !remove.length)) return fail("labels");
  // Removing existing labels creates no enrollment; keep this cleanup path available.
  if (add.length > 0 && store.period?.funded === true && !(await reservePaidResourceWindow(store))) return fail("unavailable");
  if (!store.listId) return fail("not_on_list");
  const owe = oweKey(store.listId, email);
  // A request that only takes labels away starts nothing and stays open while a plan is unpaid (addsLabels): it reads
  // no note and finishes nothing an earlier try owes.
  const adds = add.length > 0;
  const commands = [["HGET", leadsKey(store.listId), email], ...(adds ? [["SMEMBERS", owe]] : [])];
  const read = repliesFor(await redisPipeline(commands), commands.length);
  const earlier = !read ? null : adds ? stringList(read[1]) : [];
  if (!read || !earlier) return fail("unavailable");
  const before = parseContact(read[0]);
  if (!before) return fail("not_on_list");
  const same = sameLabel;
  const changed = (tags: string[]) => {
    const kept = tags.filter((t) => !remove.some((r) => same(r, t)));
    return readTags([...kept, ...add.filter((a) => !kept.some((k) => same(k, a)))]);
  };
  // Each label this request adds, noted before it is written: only those the contact keeps, at the most one keeps.
  const fresh = changed(before.tags).filter((t) => !holds(before.tags, t)).map(labelMoment);
  if (fresh.length > 0 && !(await noteOwed(owe, fresh))) return fail("unavailable");
  let after = before.tags;
  const written = await changeLabels(store.listId, [email], (tags) => {
    const next = changed(tags);
    after = next;
    return next.length === tags.length && next.every((t, i) => same(t, tags[i])) ? "same" : next;
  }, store);
  if (written.gone.length) return fail("not_on_list");
  // Changed by others at each try: nothing was written.
  if (!written.changed.length && !written.same.length) return fail("unavailable");
  const due = [...new Set([...earlier, ...fresh])];
  if (!(await settleOwed(store, email, owe, due, after))) return fail("unavailable");
  return { ok: true, value: { email, labels: after } };
}

/**
 * The product a request names, by its id or its exact name: the names are
 * one read for the whole store (readCards), and then only the product named,
 * and for a bundle the products in it, are read. An API call never costs a
 * read per product in the store.
 */
async function productFor(store: Store, raw: unknown) {
  const asked = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim().slice(0, 200) : "";
  if (!asked) return { error: "unknown_product" as const };
  const byId = await readListing(store, asked);
  let product = byId;
  if (!product) {
    const named = [...(await readCards(store)).values()].filter((c) => c.title.replace(/\s+/g, " ").trim().toLowerCase() === asked.toLowerCase());
    if (named.length > 1) return { error: "ambiguous_product" as const };
    product = named.length ? await readListing(store, named[0].id) : null;
  }
  if (!product) return { error: "unknown_product" as const };
  const listings = product.bundle?.length ? await readListings(store, product.bundle) : [];
  return { product, listings };
}

/** The access email as a whole HTML document beside its text, in the store's language, its subject as the title (AX274 Part A, item 5). */
export function givenEmailHtml(store: Pick<Store, "language">, subject: string, text: string): string {
  return emailDocument({ lang: LANGUAGES[parseLanguage(store.language)].locale, title: subject, body: emailParagraphs(text) });
}


function senderAddress(): string {
  const match = NIMBUS_FROM.match(/<([^>]+)>/);
  return (match ? match[1] : NIMBUS_FROM).trim();
}

/**
 * Gives a product to an address, with no payment, as an import gives one.
 * "already" when that address has it given already; the email, when asked
 * for, goes once: with a new one, or with a retry when it could not go then.
 */
export async function giveAccess(
  store: Store,
  keyId: string,
  body: Record<string, unknown>,
): Promise<Done<{ email: string; product: string; status: "given" | "already"; emailed: boolean }>> {
  const email = readEmail(body.email);
  if (!email) return fail("email");
  const found = await productFor(store, body.product);
  if ("error" in found) return fail(found.error ?? "unknown_product");
  const { product, listings } = found;
  // The same as an import of past buyers can give (lib/imports.ts).
  if (product.recurring || product.call) return fail("cannot_give");
  if (product.options.length > 0 && !product.course && !product.podcast) return fail("cannot_give");
  const items = product.bundle ? deliverableItems(product, listings).map((p) => p.id) : null;
  if (!(product.course || product.podcast || product.file || product.link || (items && items.length > 0))) return fail("nothing_to_give");
  const notify = body.notify === true;
  if (notify && (!isSenderConfigured() || !isPaidUp(store))) return fail("cannot_email");

  if (store.period?.funded === true && !store.statsId) return fail("unavailable");
  const statsId = store.statsId ?? (await ensureStatsId(storeRef(store)))?.statsId;
  if (!statsId || !store.sid) return fail("nothing_to_give");
  // Nobody deleted from the store is given anything again or emailed ("no import or API call puts them back"). Read
  // whole (CX-123 rule 24): an unknown reply refuses, never taking them as not deleted. A store with no list yet is
  // given one, as a deletion gives one, so the grant below is checked where it is written.
  const listId = store.listId ?? (await ensureListId(storeRef(store)))?.listId;
  if (!listId) return fail("unavailable");
  const notDeleted = async () => {
    const deleted = await suppressedAmong(listId, [email]).catch(() => null);
    return deleted ? deleted.size === 0 : null;
  };
  const before = await notDeleted();
  if (before === null) return fail("unavailable");
  if (!before) return fail("deleted");
  const shop = { ...store, statsId, pastBuyers: true };
  // The email a gift was asked to send goes once: by the request that gave it, or, when its answer was lost, by the
  // next one asking the same (#4035). Nothing is owed on a gift made without `notify`, or a day after it. The one that
  // takes it lets it go when nothing was handed to the email service, and keeps it when that is not known.
  const owedEmail = async (gift: { productId: string; at: number }): Promise<boolean> => {
    if (!notify || Math.floor(Date.now() / 1000) - gift.at >= OWE_SECONDS) return false;
    const key = toldKey(statsId, email, gift);
    const mine = claimValue();
    const claimed = await claimMark(key, OWE_SECONDS, mine);
    if (claimed === "unknown") {
      // Nothing is sent, so a mark this request may have written does not keep a retry from sending.
      await releaseMark(key, mine);
      throw new UnknownReplyError("whether a gift's email is taken");
    }
    if (claimed === "taken") return false;
    const outcome = await sendGiven(store, product, email, notDeleted);
    if (outcome === "refused") await releaseMark(key, mine);
    return outcome === "sent";
  };
  const givenBefore = async () => {
    const held = (await importedFor(shop, email)).find((p) => p.productId === product.id);
    if (!held) return null;
    // The store may not have been marked by the try that gave it, and a buyer sees gifts only in a store that is.
    if (!store.pastBuyers) await setPastBuyers(storeRef(store));
    return { ok: true as const, value: { email, product: product.id, status: "already" as const, emailed: held.mail === true && (await owedEmail(held)) } };
  };
  const already = await givenBefore();
  if (already) return already;
  if (store.period?.funded === true && !(await reservePaidResourceWindow(store))) return fail("unavailable");
  if (!(await withinLimit("api-give", store.sid, GIVES_PER_DAY, 86_400))) return fail("daily_limit");
  const taken = await takeAllowance(store, "api", API_WRITE_UNITS - 1);
  if (!taken.ok) return refusedFigure(taken);
  const at = Math.floor(Date.now() / 1000);
  // Checked again where it is written, in the same step (GRANT_UNLESS_ERASED): somebody deleted since gets nothing.
  const answers = await grantUnlessErased(statsId, `api:${keyId}`, [{ email, productId: product.id, items, mail: notify }], { key: suppressedKey(listId), print: (e) => suppressionPrint(listId, e) }, store, at).catch((error: unknown) => {
    if (error instanceof DataRoomError) throw error;
    return null;
  });
  if (!answers) return fail("unavailable");
  if (answers[0] === "erased") return fail("deleted");
  // Given by another request in the moment between: that gift's own record says whether its email is still owed.
  if (answers[0] !== "new") return (await givenBefore()) ?? fail("unavailable");
  if (!store.pastBuyers) await setPastBuyers(storeRef(store));
  return { ok: true, value: { email, product: product.id, status: "given", emailed: await owedEmail({ productId: product.id, at }) } };
}

/**
 * The access email of a product given, inside the store's emails, never to somebody deleted, a paused store or past the
 * day. "refused" when nothing was sent, also when one of those could not be read.
 */
async function sendGiven(store: Store, product: { id: string; title: string; course?: unknown }, email: string, notDeleted: () => Promise<boolean | null>): Promise<SendOutcome> {
  // And just before the email, as an import's emails are: deleted since, or unknown, nothing is sent.
  const day = mailDay();
  // A pause read in an unknown shape is not "no pause" (CX-123 rule 24, Claude 6's MEDIUM on #2687): no email.
  try {
    if (!store.sid || (await pauseForSending(store.sid)) !== null || (await notDeleted()) !== true || !(await reserveDay(1, day))) return "refused";
    if ((await reserveMoved(store, 1)) < 1) {
      await releaseDay(1, day);
      return "refused";
    }
  } catch (error) {
    // Nothing was handed to the email service yet. A place it may have taken stays taken: that count is never too low.
    console.error("readying an access email failed", error);
    return "refused";
  }
  const a = accessWords(store.language);
  const base = storeBase(store);
  const text = [
    a.given(store.name, product.title),
    "",
    ...(product.course ? [a.startCourse(`${base}/course/${product.id}`), ""] : []),
    a.openOrders(`${base}/orders`, email, store.name),
    "",
    a.why(store.name),
    a.sentBy(store.name),
  ].join("\n");
  const subject = a.subject(product.title, store.name).slice(0, 200);
  const outcome = await sendEmailOutcome({ meter: { by: "monthly" },
    from: `"${store.name.replace(/["\\<>\r\n]/g, "").trim().slice(0, 60) || "A store"} via Marktmorgen" <${senderAddress()}>`,
    to: email,
    subject,
    text,
    html: givenEmailHtml(store, subject, text),
    replyTo: store.email,
  });
  // Known not to have gone: its place in the day and in the store's month is given back.
  if (outcome === "refused") {
    await Promise.all([releaseDay(1, day), releaseMoved(store, 1)]).catch((error) => console.error("giving back an access email's place failed", error));
  }
  return outcome;
}

/** Takes back a product the API gave. Anything else (a sale, an import, a gift) is not the API's to take. */
export async function takeAccess(store: Store, body: Record<string, unknown>): Promise<Done<{ email: string; product: string }>> {
  const email = readEmail(body.email);
  if (!email) return fail("email");
  const found = await productFor(store, body.product);
  if ("error" in found) return fail(found.error ?? "unknown_product");
  if (!store.statsId) return fail("not_given_here");
  const taken = await takeGiven(store.statsId, email, found.product.id, "api:", store);
  return taken ? { ok: true, value: { email, product: found.product.id } } : fail("not_given_here");
}

/** What each refusal says, and its status, as the API answers it. */
export const WRITE_ERRORS: Record<WriteError, [number, string]> = {
  unavailable: [503, "The store could not make this change just now. Try again in a moment."],
  email: [400, "Send email: an address."],
  consent: [400, "Send agreed: true, your word that this person agreed to hear from you. Nobody is added without it."],
  unsubscribed: [409, "This person unsubscribed from your list, so they are not added back."],
  deleted: [409, "This person was deleted from your store, so nothing is given to them and they are not emailed."],
  list_full: [409, "Your list is full."],
  not_on_list: [404, "Nobody with this address is on your list."],
  labels: [400, "Send labels as a list of words: add, remove, or both."],
  unknown_product: [404, "No product in your store has this id or name."],
  ambiguous_product: [409, "Several products have this name: send the product's id instead."],
  cannot_give: [409, "Memberships, calls and products with several prices cannot be given this way."],
  nothing_to_give: [409, "This product has nothing to hand over yet: add its file, link or lessons first."],
  not_given_here: [404, "This address was not given this product through the API, so the API cannot take it back."],
  cannot_email: [409, "Emailing needs your store's plan to be active. Send notify: false, or start your plan."],
  daily_limit: [429, "That is as many as a store may add in a day through the API. Try again tomorrow."],
  // Said with the store's own words when the write has them (refusedFigure); these are only the fallback.
  monthly_limit: [429, `Your store's API requests are used (each contact added or product given counts as ${API_WRITE_UNITS}).`],
  no_place: [429, "Stores without a paid plan are full for this month, so this can't run right now."],
  store_full: [409, "Your store's data room is full, so nothing was added. Delete something you no longer need, such as old posts, drafts, pages or contacts."],
};

/** A write the store's data room did not fit (lib/store-data.ts) is said as one, not as a failure to try again. */
export async function roomFor<T>(work: () => Promise<Done<T>>): Promise<Done<T>> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DataRoomError) return fail("store_full");
    throw error;
  }
}
