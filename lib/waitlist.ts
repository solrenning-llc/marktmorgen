/**
 * Waitlists, kept (the rules are in lib/waitlist-rules.ts).
 *
 *   nl:wl:<store>:soon          set    products coming soon
 *   nl:wl:<store>:<product>     hash   address → WaitEntry
 *   nl:wl:<store>:<product>:job string the launch email, while it goes out and for 90 days after
 *   nl:wl:<store>:<product>:send list   who the launch email goes to, fixed when it starts
 *   nl:wl:t:<sha(token)>        string what a confirm or leave link is for
 *   nl:wl:jobs                  set    launches still sending: "<store>|<product>"
 *   nl:wl:<store>:soon:dropping set    products being removed whose waitlist is not yet confirmed gone
 *
 * <store> is the store's statsId, which stays through a change of handle.
 */
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { withinStore } from "@/lib/metered-limits";
import { createHash } from "node:crypto";
import { WAIT_TOKEN, newWaitlistToken as newToken, waitlistTokenKey as tokenKey, parseStoreWaitlistGrant, type StoreWaitlistGrant as TokenGrant } from "@/lib/waitlist-tokens";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { type DataStore, countData, dataKey, giveData, noteData, takeData } from "@/lib/store-data";
import { HASH_TAKE_ALL, HASH_TAKE_FIELD, takenPairs } from "@/lib/redis-take";
import { UnknownReply, exactReplies, plainList } from "@/lib/redis-exact";
import { dataBytes } from "@/lib/store-data-rules";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { NIMBUS_FROM, sendBatch, sendEmail } from "@/lib/email";
import { notYetTaken } from "@/lib/ses";
import { withinLimit } from "@/lib/request-guard";
import { fromLine, mailDay, releaseDay, render, reserveDay } from "@/lib/mail";
import { upsertContact } from "@/lib/contacts";
import { SITE_URL } from "@/lib/site-url";
import { ensureListId, handleLeadsToStore, storeHandleKey, storeRef, type Listing, type Store } from "@/lib/store";
import { takePublicRequest } from "@/lib/traffic";
import { allowanceUsedExact, giveAllowance, takeAllowance } from "@/lib/store-allowance";
import { reservePaidResourceWindow } from "@/lib/contract-resource-window";
import { stopTags } from "@/lib/mail-health-rules";
import { allowanceFor } from "@/lib/store-allowance-rules";
import { listingSizes, productIds } from "@/lib/catalog";
import { MAX_PRODUCTS } from "@/lib/catalog-rules";
import { speech } from "@/lib/buyer-words";
import { givingWords } from "@/lib/buyer-words/giving";
import {
  CONFIRM_SECONDS,
  LAUNCH_BATCH,
  LAUNCH_HOLD_SECONDS,
  type LaunchJob,
  MAX_LAUNCH_ADDRESS,
  MAX_LAUNCH_NOTE,
  MAX_WAITLIST,
  WAIT_SECONDS,
  type WaitEntry,
  launchBody,
  parseEntry,
  parseJob,
} from "@/lib/waitlist-rules";
import { cleanText, cleanLine } from "@/lib/community-text";
import { freeUnconfirmed } from "@/lib/unconfirmed-places";
import { productSegment } from "@/lib/product-slug";
import { noteForErasure } from "@/lib/erasure-index";
import { blankInLists } from "@/lib/erasure-lists";
import { personReturned } from "@/lib/crm";
import { erasedWithinCommand } from "@/lib/suppression";

const soonKey = (sid: string) => `nl:wl:${sid}:soon`;
const listKey = (sid: string, pid: string) => `nl:wl:${sid}:${pid}`;
const jobKey = (sid: string, pid: string) => `nl:wl:${sid}:${pid}:job`;
const sendKey = (sid: string, pid: string) => `nl:wl:${sid}:${pid}:send`;
const JOBS = "nl:wl:jobs";
// Noted before a product is removed and taken off only once its waitlist is confirmed gone (dropWaitlist), so a person's
// deletion still reaches a waitlist whose drop failed (#4462, Codex X8 and Claude 7). ":" is never in a product id, so
// no product's keys can be this one.
const droppingKey = (sid: string) => `nl:wl:${sid}:soon:dropping`;
/**
 * How long a launch's record and its send list are kept from their last
 * write: the same for both, renewed together (launch, every batch, every held
 * run), so the list never lapses while its record lives, and as long as the
 * hold (LAUNCH_HOLD_SECONDS), so a held launch's record lives until its stop.
 */
const JOB_SECONDS = LAUNCH_HOLD_SECONDS;
/**
 * The hold's last week: a renewal read in another shape here stops the launch
 * at once (holdLaunch), while its record still certainly lives, rather than
 * leave it to lapse with nobody told.
 */
const HOLD_LAST_STRETCH = 7 * 86_400;
/** The first part of an hour, or of a UTC day, in which launches waiting for room are looked at: two runs of the job. */
const WAITING_LOOK_SECONDS = 600;
/** Launches' records read in one MGET (batchesTried). */
const JOBS_AT_ONCE = 200;
/**
 * How long a batch may be tried again under its key: less than the day Resend keeps one, and than the two days of the
 * marks of whom Amazon took (lib/ses.ts, DID_SECONDS). Past it, sending could write to the same person twice.
 */
const SURE_SECONDS = 20 * 3_600;
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const now = () => Math.floor(Date.now() / 1000);

export { WAIT_TOKEN };

function sender(store: Store): string {
  const match = NIMBUS_FROM.match(/<([^>]+)>/);
  const address = (match ? match[1] : NIMBUS_FROM).trim();
  const name = store.name.replace(/["\\<>\r\n]/g, "").trim().slice(0, 60) || "A store";
  return `"${name} via Marktmorgen" <${address}>`;
}

// ------------------------------------------------------------------ coming soon

/**
 * The products of a store that are coming soon, for its pages. A reply that is
 * not exactly a list of text (none, another shape, a hole, a lost pipeline) is
 * unknown, never an empty set: it throws, so no caller can take a product whose
 * state could not be read for one already on sale (rule 24).
 */
export async function soonProducts(store: Store): Promise<Set<string>> {
  if (!store.statsId || !isRedisConfigured()) return new Set();
  const members = stringList(repliesFor(await redisPipeline([["SMEMBERS", soonKey(store.statsId)]]), 1)?.[0]);
  if (!members) throw new UnknownReplyError("the products coming soon");
  return new Set(members);
}

/** Whether one product is coming soon: 0 or 1 only, as lib/preorders.ts reads it; anything else throws as unknown (rule 24). */
export async function isSoon(store: Store, productId: string): Promise<boolean> {
  if (!store.statsId || !isRedisConfigured()) return false;
  const raw = repliesFor(await redisPipeline([["SISMEMBER", soonKey(store.statsId), productId]]), 1)?.[0];
  if (raw === 1 || raw === "1") return true;
  if (raw === 0 || raw === "0") return false;
  throw new UnknownReplyError("whether a product is coming soon");
}

/** Products coming soon a customer-voice reading counts the waitlists of: more than this is unknown, never all of them. */
export const WAITLIST_VOICE_PRODUCTS = 50;

/**
 * How many people joined the waitlist of each product coming soon, read
 * exactly (HLEN: confirmed or not, never who), most first, for the summary of
 * what customers are saying (95 [D2-DEMAND-RADAR]; lib/customer-voice.ts).
 * A reply that is not a whole count, or more products coming soon than
 * WAITLIST_VOICE_PRODUCTS, throws UnknownReplyError: never "nobody waiting".
 */
export async function waitlistSizes(store: Store): Promise<{ productId: string; people: number }[]> {
  const soon = [...(await soonProducts(store))].sort();
  if (soon.length > WAITLIST_VOICE_PRODUCTS) throw new UnknownReplyError("the products coming soon, more than are read");
  if (!soon.length || !store.statsId) return [];
  const replies = repliesFor(await redisPipeline(soon.map((p) => ["HLEN", listKey(store.statsId!, p)])), soon.length);
  if (!replies) throw new UnknownReplyError("the waitlists' sizes");
  const sizes = soon.map((productId, i) => ({ productId, people: countOf(replies[i]) }));
  if (sizes.some((s) => s.people === null)) throw new UnknownReplyError("a waitlist's size");
  return (sizes as { productId: string; people: number }[]).sort((a, b) => b.people - a.people || a.productId.localeCompare(b.productId));
}

/** Whether this product's launch is still going on (its email, or its waitlist's deletion). Throws on an answer that does not read. */
export async function launchUnfinished(store: Store, productId: string): Promise<boolean> {
  if (!store.statsId) return false;
  const [raw] = exactReplies(await redisPipeline([["GET", jobKey(store.statsId, productId)]]), 1, "a product's launch");
  if (raw === null) return false;
  const job = typeof raw === "string" ? parseJob(raw) : null;
  if (!job) throw new UnknownReplyError("a product's launch");
  return !job.finished;
}

export async function setSoon(store: Store, productId: string, on: boolean): Promise<void> {
  if (!store.statsId) return;
  await redisPipeline([[on ? "SADD" : "SREM", soonKey(store.statsId), productId]]);
}

// ------------------------------------------------------------------ joining

export type JoinResult = "sent" | "email" | "limited" | "full" | "closed" | "error";

/**
 * Takes an address for a product's waitlist and emails it a button to
 * confirm. Nothing counts until that button is pressed.
 */
export async function joinWaitlist(input: {
  store: Store;
  product: Listing;
  email: string;
  consent: boolean;
  /** The second box, allowing their link use in sequences to be seen; only with the first. */
  clicks?: boolean;
  ip: string;
  origin: string;
}): Promise<JoinResult> {
  const { store, product, consent, ip, origin } = input;
  // Switched off after notices about its content (lib/takedown.ts): no address is taken, as on its list.
  if (store.suspended) return "closed";
  const raw = input.email.trim();
  if (!raw || raw.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(raw)) return "email";
  if (!store.statsId || !isRedisConfigured()) return "error";
  if (!(await isSoon(store, product.id))) return "closed";
  const email = normaliseEmail(raw);
  const sid = store.statsId;
  if (!(await withinStore("waitlist-ip", `${sid}:${ip}`, 10, 3_600, store))) return "limited";
  if (!(await withinLimit("waitlist-address", sha(email), 5, 3_600))) return "limited";

  const startedAt = Math.floor(Date.now() / 1000);
  const confirm = newToken();
  const grant = (k: TokenGrant["k"], t: string): (string | number)[] => ["SET", tokenKey(t), JSON.stringify({ s: sid, h: store.handle, p: product.id, e: email, k } satisfies TokenGrant), "EX", k === "confirm" ? CONFIRM_SECONDS : WAIT_SECONDS];
  // The links go before the place, noted for a deletion of the person: one
  // that runs in between deletes them too, and never leaves a link with the
  // address on it or a link to leave nobody counted.
  // Every reply read exactly (Codex G, MEDIUM): a link is never emailed unless both grants and their deletion notes are
  // there. False is not known to be unwritten: the caller deletes the tokens it made and gives back what it took.
  const links = async (leave: string): Promise<boolean> => {
    const commands = [grant("confirm", confirm), grant("leave", leave), ...noteForErasure(sid, email, tokenKey(confirm)), ...noteForErasure(sid, email, tokenKey(leave))];
    const replies = repliesFor(await redisPipeline(commands).catch((error: unknown) => {
      console.error("writing waitlist links answered no receipt", error);
      return null;
    }), commands.length);
    if (!replies) return false;
    return commands.every((command, i) => {
      if (command[0] === "SET") return replies[i] === "OK";
      const count = countOf(replies[i]);
      if (count === null) return false;
      if (command[0] === "ZADD") return count <= 1;
      if (command[0] === "EXPIRE") return count === 1;
      return command[0] === "ZREMRANGEBYSCORE";
    });
  };

  // A place written by another request between the read and the write (a
  // double click) is read again and asked again; one deleted in between is
  // not made again.
  let leave = "";
  let mustExist = false;
  let lastLink = "";
  // A list with no line or no room left lets go, once a request, of a few places whose link to confirm ended
  // (lib/unconfirmed-places.ts), for one more of the store's requests.
  let looked = false;
  const letGo = async (): Promise<boolean> => {
    if (looked) return false;
    looked = true;
    if (!(await takePublicRequest(store))) return false;
    return (await freeUnconfirmed(store, listKey(sid, product.id), waitSlot(product.id), (who, kept) => {
      const place = parseEntry(kept);
      return place && { at: place.at, ok: place.ok, bytes: placeBytes(sid, product.id, who, kept), links: [tokenKey(place.t)] };
    })) > 0;
  };
  for (let tries = 0; tries < 3 && !leave; tries += 1) {
    // Read exactly (Claude 4 cloud R on #3707): a size that is not a whole count would be NaN, and NaN is never at
    // the ceiling, so the public list would grow past it; a place of another shape is not "absent". Either is unknown.
    const read = repliesFor(
      await redisPipeline([
        ["HGET", listKey(sid, product.id), email],
        ["HLEN", listKey(sid, product.id)],
      ]),
      2,
    );
    const existing = read?.[0];
    const size = countOf(read?.[1]);
    if (!read || size === null || (existing !== null && typeof existing !== "string")) return "error";
    if (typeof existing !== "string") {
      if (mustExist) {
        // Deleted in between: the links this request wrote go with it.
        await redisPipeline([["DEL", tokenKey(confirm), ...(lastLink ? [tokenKey(lastLink)] : [])]]);
        return "error";
      }
      if (size >= MAX_WAITLIST && !(await letGo())) return "full";
      const t = newToken();
      const value = JSON.stringify({ at: now(), ok: 0, c: consent, ...(consent && input.clicks ? { k: true } : {}), t, w: 1 } satisfies WaitEntry);
      // A new address takes room in the store's data room, with its link to leave
      // (kept as long as the list); with no room the list is full for it.
      const taken = placeBytes(sid, product.id, email, value);
      const takes = () => takeData(store, [{ slot: waitSlot(product.id), bytes: taken }]);
      const first = await takes();
      if (!first.ok && !(first.reason === "full" && (await letGo()) && (await takes()).ok)) return "full";
      if (!(await links(t))) {
        // Not proved: this request's two tokens go (best effort), and so does the room it took for the place.
        await redisPipeline([["DEL", tokenKey(confirm), tokenKey(t)]]).catch((error: unknown) => console.error("an unproved waitlist join's link tokens could not be deleted; they expire on their own", error));
        await giveData(store, [{ slot: waitSlot(product.id), bytes: taken }]);
        return "error";
      }
      // Written only while the product is still coming soon, in one step with that check (WAIT_JOIN; #4462, Claude 7
      // MÉDIO 1): a removal that lands after isSoon above takes the mark off before it deletes the list (dropWaitlist),
      // so this join then writes nothing, and never puts an address back on a list no deletion could reach.
      const [added] = await redisPipeline([["EVAL", WAIT_JOIN, 2, soonKey(sid), listKey(sid, product.id), product.id, email, "", value]]);
      if (added === -1) {
        // Not written (an exact -1): its room and both links go, and the list is closed to it.
        await giveData(store, [{ slot: waitSlot(product.id), bytes: taken }]);
        await redisPipeline([["DEL", tokenKey(confirm), tokenKey(t)]]);
        return "closed";
      }
      if (added === 1) {
        leave = t;
        break;
      }
      if (added !== 0) {
        // Not known whether it was written: its room stays taken, since the place may be there (Claude 5 on #2576),
        // and it reads again. Written, the place is found as it is and kept; not written, its links go and it fails.
        lastLink = t;
        mustExist = true;
        continue;
      }
      // Another request wrote it first (an exact 0): this one's room and its unused link to leave go, and it asks again.
      await giveData(store, [{ slot: waitSlot(product.id), bytes: taken }]);
      await redisPipeline([["DEL", tokenKey(t)]]);
      mustExist = true;
      continue;
    }
    // Asked again: written only over the place as it was read, counted at what
    // it changed.
    const before = parseEntry(existing);
    if (!before) {
      // A place kept as text that does not read is unknown (#4792), never "not on the list": written over as a new one,
      // it would lose a confirmed place and its leave token, take data room again and send a new confirmation. It is
      // left as it is and nothing is sent; a link to confirm this request already wrote goes.
      if (mustExist) await redisPipeline([["DEL", tokenKey(confirm)]]);
      return "error";
    }
    const t = before.t;
    const asked = Boolean(before.c) || consent;
    // How its link was counted stays with the place (WaitEntry.w): an older place is never counted again as a new one.
    // One not confirmed is as old as its latest link to confirm (lib/unconfirmed-places.ts).
    const value = JSON.stringify({ at: before.ok ? before.at : now(), ok: before.ok, c: asked, ...(asked && (before.k || (consent && input.clicks)) ? { k: true } : {}), t, ...(before.w ? { w: 1 } : {}) } satisfies WaitEntry);
    // Its growth counted before it is written (countEntryGrowth): a count not confirmed writes nothing, and a link to
    // confirm this request already wrote goes, as for a place that does not read.
    const grown = await countEntryGrowth(store, sid, product.id, email, existing, value);
    if (grown === null) {
      if (mustExist) await redisPipeline([["DEL", tokenKey(confirm)]]);
      return "error";
    }
    if (!(await links(t))) {
      // Not proved: the new link to confirm goes; the place's own link to leave stays, and nothing was written over it,
      // so what was counted for its growth goes back.
      await redisPipeline([["DEL", tokenKey(confirm)]]).catch((error: unknown) => console.error("an unproved waitlist join's link token to confirm could not be deleted; it expires on its own", error));
      await settleEntryWrite(store, product.id, grown, 0);
      return "error";
    }
    lastLink = t;
    // Asked again over a place as it was read, and only while the product is still coming soon (WAIT_JOIN, as above).
    const [swapped] = await redisPipeline([["EVAL", WAIT_JOIN, 2, soonKey(sid), listKey(sid, product.id), product.id, email, existing, value]]);
    if (swapped === -1) {
      // Not written (an exact -1): what was counted for it comes back, and its link to confirm goes. The place as it
      // was, with its own link to leave, goes with the list when the removal deletes it.
      await settleEntryWrite(store, product.id, grown, 0);
      await redisPipeline([["DEL", tokenKey(confirm)]]);
      return "closed";
    }
    await settleEntryWrite(store, product.id, grown, swapped);
    if (swapped === 1) {
      leave = t;
      break;
    }
    // Not known whether it was written: what was counted for it stays, never given back, and it reads again.
    mustExist = true;
  }
  if (!leave) {
    // Changed under it every time: its link to confirm leads nowhere and goes.
    await redisPipeline([["DEL", tokenKey(confirm)]]);
    return "error";
  }

  // A deletion of the person that began while this request ran takes its
  // places before the links it noted: a place written between the two would
  // be left with the address on it. The deletion's first step is the
  // address's fingerprint, with its time (lib/suppression.ts), so a place
  // written now, under a fingerprint that recent, is taken back with its
  // links and room, and nothing is sent. ERASURE_SECONDS is how long a
  // deletion may still be running; an address deleted that recently is
  // asked to try again later. The fingerprint is kept under the store's list
  // id, and a store read before it had one may have one now, given by its
  // first deletion: it is read again, never taken as "nobody was deleted",
  // and one that does not read is taken as a recent deletion.
  const listId = store.listId ?? (await ensureListId(storeRef(store)).catch(() => null))?.listId;
  // Judged on Redis's clock alone (Claude 1 cloud's LEVE on #2576): the mark is written in seconds of Redis's TIME,
  // and read against TIME in the same step, over ERASURE_SECONDS and how long this request has run (a duration, so
  // no instance's clock is ever compared with Redis's). Only an exact 0 is "not deleted that recently"; a mark that
  // is not whole seconds (-1) or a missing or other reply is unknown and taken as a recent deletion (rule 24).
  const ran = Math.max(0, Math.ceil(Date.now() / 1000) - startedAt);
  const recent = listId ? repliesFor(await redisPipeline([erasedWithinCommand(listId, email, ERASURE_SECONDS + ran)]), 1)?.[0] : undefined;
  if (recent !== 0) {
    const [taken] = await redisPipeline([["EVAL", HASH_TAKE_FIELD, 1, listKey(sid, product.id), email], ["DEL", tokenKey(confirm), tokenKey(leave)]]);
    if (typeof taken === "string") await giveData(store, [{ slot: waitSlot(product.id), bytes: placeBytes(sid, product.id, email, taken) }]);
    return "error";
  }

  const link = `${origin}/@${store.handle}/waitlist?token=${confirm}`;
  const g = givingWords(store.language);
  const sent = await sendEmail({ meter: { by: "store", store: store, kind: "transactional", asked: true },
    from: sender(store),
    to: email,
    subject: g.waitSubject(product.title).slice(0, 200),
    text: [
      g.waitAsked(store.name, product.title),
      "",
      g.waitOpen,
      link,
      "",
      g.waitWorks,
      consent ? g.waitConsented(store.name) : g.waitNotConsented(store.name),
      "",
      g.waitIgnore,
      g.waitLeave(`${origin}/@${store.handle}/waitlist?leave=${leave}`),
      "",
      g.sentBy(store.name),
    ].join("\n"),
  });
  return sent ? "sent" : "error";
}

/**
 * A join's write, fenced by the coming-soon mark (#4462): KEYS[1] the store's coming-soon set, KEYS[2] the product's
 * waitlist; ARGV[1] the product, ARGV[2] the address, ARGV[3] the place as it was read ("" for none: written only if
 * still absent, as HSETNX), ARGV[4] the place to write. Answers -1 when the product is no longer coming soon (nothing
 * written), else 1 written or 0 not (the place changed since it was read). Billed as one EVAL and the calls inside it,
 * at most WAIT_JOIN_CALLS (SISMEMBER, HGET and HSET), in place of the HSETNX or the HASH_SWAP_IF it replaced.
 */
export const WAIT_JOIN = [
  "-- marktmorgen:waitlist-join:v2",
  'if redis.call("SISMEMBER", KEYS[1], ARGV[1]) == 0 then return -1 end',
  'if ARGV[3] == "" then return redis.call("HSETNX", KEYS[2], ARGV[2], ARGV[4]) end',
  'if redis.call("HGET", KEYS[2], ARGV[2]) ~= ARGV[3] then return 0 end',
  'redis.call("HSET", KEYS[2], ARGV[2], ARGV[4])',
  "return 1",
].join("\n");

/** The most redis.call one run of WAIT_JOIN makes: SISMEMBER, then HGET and HSET (a new place: HSETNX alone). */
export const WAIT_JOIN_CALLS = 3;

/** What a link is for, without using it: for the page that shows its button. */
export async function readWaitToken(token: string): Promise<TokenGrant | null> {
  if (!WAIT_TOKEN.test(token) || !isRedisConfigured()) return null;
  const [raw] = await redisPipeline([["GET", tokenKey(token)]]);
  return parseStoreWaitlistGrant(raw);
}

/**
 * Writes a confirmed waitlist entry back only while its confirmation link still exists and the entry still holds what
 * it was read with, in one step (#4268, #2576): KEYS[1] the link, KEYS[2] the waitlist; ARGV[1] the address, ARGV[2]
 * the entry, ARGV[3] the entry as it was read. Answers 1 written, 0 not. Billed as one EVAL and the calls inside it,
 * at most WAIT_CONFIRM_CALLS; lib/redis-memory.ts runs the same check in one step.
 */
const WAIT_CONFIRM = [
  "-- marktmorgen:waitlist-confirm:v2",
  'if redis.call("EXISTS", KEYS[1]) == 0 or redis.call("HGET", KEYS[2], ARGV[1]) ~= ARGV[3] then return 0 end',
  'redis.call("HSET", KEYS[2], ARGV[1], ARGV[2])',
  "return 1",
].join("\n");

/** The most redis.call one run of WAIT_CONFIRM makes: EXISTS, HGET and HSET (tests/waitlist-confirm-cost.test.ts). */
export const WAIT_CONFIRM_CALLS = 3;

/**
 * Public requests of the store's a press takes before it writes anything (#4404): the page the button is on pays one,
 * and a press that writes the entry back (WAIT_CONFIRM) or signs the address up to the list does more than that one
 * pays for (the link and the store read again, the script and its calls, the sign-up's first round), so it takes one
 * more first, or writes nothing. Held in tests/waitlist-confirm-cost.test.ts and named in tests/plan-cost-registry.ts.
 */
export const WAIT_CONFIRM_UNITS = 1;

/**
 * Presses the button in the email: the address now counts, and joins the creator's list if it asked to. `first` is
 * true when this press found the spot unconfirmed, false on any press after; read and then written in two trips, so
 * two presses at once can both see true: a filter only, never a count (lib/path-lead.ts decides once).
 */
export async function confirmSpot(token: string, store: Store | null): Promise<{ ok: true; productId: string; first: boolean } | { ok: false; reason?: "busy" }> {
  // Switched off after notices about its content: the spot does not count and joins no list (lib/store-join.ts listOpen).
  if (store?.suspended) return { ok: false };
  const grant = await readWaitToken(token);
  if (!grant || grant.k !== "confirm" || !store || store.statsId !== grant.s) return { ok: false };
  const readPlace = async () => {
    const [raw] = await redisPipeline([["HGET", listKey(grant.s, grant.p), grant.e]]);
    return { raw, read: parseEntry(raw) };
  };
  const first = await readPlace();
  if (!first.read) return { ok: false };
  // Paid before it spends: a press that writes takes WAIT_CONFIRM_UNITS of the store's public requests, or is refused.
  // A press whose first read is already confirmed writes nothing back, and one that is not pays here for both writes.
  const joins = Boolean(first.read.c && store.listId);
  // Refused for want of a request: the link still works, so the page says to press it again later, never "expired".
  if ((!first.read.ok || joins) && !(await takePublicRequest(store, "public", Date.now(), WAIT_CONFIRM_UNITS))) return { ok: false, reason: "busy" };
  // Both writes are fenced by this link (#4268): the person's erasure deletes it (its erasure note, joinWaitlist), so
  // a press read before an erasure that completes meanwhile neither writes the entry back nor puts the address on
  // the list again and lifts the erasure print. The entry is written only over the place as it was read (#2576), so a
  // place deleted or changed in between is not made again and two presses at once count its growth once.
  let entry: WaitEntry | null = null;
  for (let tries = 0; tries < 3 && !entry; tries += 1) {
    const { raw, read } = tries === 0 ? first : await readPlace();
    if (!read) return { ok: false };
    if (read.ok) {
      entry = read;
      break;
    }
    const next = JSON.stringify({ ...read, ok: now() });
    // Its growth counted before it is written (countEntryGrowth): a count not confirmed writes nothing, and the press
    // is said not done, so it is pressed again.
    const grown = await countEntryGrowth(store, grant.s, grant.p, grant.e, raw as string, next);
    if (grown === null) return { ok: false };
    const [written] = await redisPipeline([["EVAL", WAIT_CONFIRM, 2, tokenKey(token), listKey(grant.s, grant.p), grant.e, next, raw as string]]);
    // Written: a shrink goes back; an exact 0: what was counted goes back; anything else may have landed: it stays.
    await settleEntryWrite(store, grant.p, grown, written);
    if (written === 1) {
      entry = read;
      break;
    }
  }
  if (!entry) return { ok: false };
  // A confirmed place: they came back on their own, so the CRM may keep fields about them again (lib/crm.ts, personReturned; C3-125).
  // When they asked for the place (seconds), not when the link was used: an old link used again is not a return (Codex D, #2287).
  await personReturned(store.statsId, grant.e, entry.at * 1000);
  if (entry.c && store.listId) {
    const added = await upsertContact(store.listId, grant.e, { agreed: true, explicit: true, clicks: entry.k === true, source: "free", at: new Date().toISOString(), sid: store.sid, fence: { key: tokenKey(token), seconds: CONFIRM_SECONDS } }, store, () => takePublicRequest(store, "public")).catch((error) => {
      console.error("could not add a waitlist address to a list", error);
      // An answer that is not known is not finished (CX-123 rule 24); a full list or room still confirms the spot.
      return error instanceof UnknownReplyError ? ({ gone: true } as const) : null;
    });
    if (added?.gone) return { ok: false };
  }
  return { ok: true, productId: grant.p, first: !entry.ok };
}

/** How long a deletion of a person may still be running after its first step: a sign-up that close to one is taken back (joinWaitlist). */
export const ERASURE_SECONDS = 15 * 60;

/** Where one product's waitlist is counted in the store's data room (lib/store-data.ts). */
const waitSlot = (productId: string) => `wl:${productId}`;

/** The longest handle a store may have (HANDLE_PATTERN, lib/store-handle-pattern.ts). */
export const LONGEST_HANDLE = 24;

/**
 * What a place's link to leave is counted at, the same when it is taken and
 * whenever it is given back: as if the store had the longest handle, so a
 * store renamed afterward never has more given back than was taken.
 */
const leaveBytes = (sid: string, productId: string, email: string, token: string) =>
  dataBytes([tokenKey(token), JSON.stringify({ s: sid, h: "x".repeat(LONGEST_HANDLE), p: productId, e: email, k: "leave" } satisfies TokenGrant)], 1);

/**
 * What one place, as it is kept, gives back when it goes: itself and its link to leave. A place written before #2576
 * (no WaitEntry.w) stays counted and gives back nothing, as a community member without its room's origin does
 * (lib/community.ts): main counted it only at its join, with its link at the store's real handle, and its confirmation
 * and asking again rewrote it without counting what it grew by, so what it holds now was never what the slot holds for
 * it (Codex N1, and Claude 6's MEDIUM on #2576). The room only errs fuller.
 */
function placeBytes(sid: string, productId: string, email: string, raw: string): number {
  const entry = parseEntry(raw);
  // A place that does not read held no link counted, and was counted as it is (#4792), as before.
  if (!entry) return dataBytes([email, raw], 1);
  return entry.w ? dataBytes([email, raw], 1) + leaveBytes(sid, productId, email, entry.t) : 0;
}

/**
 * Every place of one product's waitlist, read and deleted in one step, for a
 * launch: the places' room goes back to `room`, but each link to leave is
 * still kept (the launch email carries it), so what it takes moves to a
 * record that comes off by itself once the link has expired.
 */
async function takeList(room: DataStore, sid: string, productId: string, at = Date.now()): Promise<boolean> {
  let places: [string, string][];
  try {
    const [taken] = await redisPipeline([["EVAL", HASH_TAKE_ALL, 1, listKey(sid, productId)]]);
    places = takenPairs(taken, "a launched waitlist's deletion");
  } catch (error) {
    // Unknown whether the list went: nothing is given back, the room erring fuller, and the launch stays on the
    // queue (JOBS), unfinished, so the next run deletes it again (Claude 1 on #2576): a list already gone answers
    // an empty take, which confirms it.
    console.error("launching a waitlist: its deletion was not confirmed, so it is tried again next run", error);
    return false;
  }
  const freed = places.reduce((sum, [email, raw]) => sum + placeBytes(sid, productId, email, raw), 0);
  const kept = places.reduce((sum, [email, raw]) => {
    const entry = parseEntry(raw);
    // An older place's link stays counted in the slot (placeBytes), so it is not counted again here.
    return sum + (entry?.w ? leaveBytes(sid, productId, email, entry.t) : 0);
  }, 0);
  if (freed > 0) await giveData(room, [{ slot: waitSlot(productId), bytes: freed }], at);
  if (kept > 0) await noteData(room, [{ until: at + WAIT_SECONDS * 1000, bytes: kept }], at);
  return true;
}

/**
 * What rewriting a place (confirmed, or asked again with the boxes checked) grows it by, counted BEFORE it is written,
 * never refused (Claude 6's MEDIUM on #2576, as lib/contacts.ts countOrderWrite): counted after, with noteData, a lost
 * count left the growth stored and never counted, and every later give-back returned it. null when the count is not
 * confirmed: nothing is written, the slot erring fuller if it landed after all. A store with no room key has nothing to
 * count.
 */
async function countEntryGrowth(store: DataStore, sid: string, productId: string, email: string, before: string, after: string): Promise<number | null> {
  const grown = placeBytes(sid, productId, email, after) - placeBytes(sid, productId, email, before);
  if (grown > 0 && dataKey(store) && !(await countData(store, [{ slot: waitSlot(productId), bytes: grown }])).ok) return null;
  return grown;
}

/**
 * After that write, by its exact answer: written (1), what a place shrank by goes back; not written (0), what was
 * counted for it goes back; any other answer may have landed, so what was counted stays and a shrink is never given
 * back.
 */
async function settleEntryWrite(store: DataStore, productId: string, grown: number, written: unknown): Promise<void> {
  const back = written === 1 ? -grown : written === 0 ? grown : 0;
  if (back > 0 && dataKey(store)) await giveData(store, [{ slot: waitSlot(productId), bytes: back }]);
}

/**
 * Takes an address off a waitlist. Its place is read and deleted in one step
 * and gives back to `room` (the store, when it is found) what it took, once.
 */
export async function leaveWaitlist(token: string, room?: DataStore | null): Promise<boolean> {
  const grant = await readWaitToken(token);
  if (!grant || grant.k !== "leave") return false;
  const [taken] = await redisPipeline([
    ["EVAL", HASH_TAKE_FIELD, 1, listKey(grant.s, grant.p), grant.e],
    ["DEL", tokenKey(token)],
  ]);
  if (room && typeof taken === "string") await giveData(room, [{ slot: waitSlot(grant.p), bytes: placeBytes(grant.s, grant.p, grant.e, taken) }]);
  return true;
}

// ------------------------------------------------------------------ the studio

/** `switchedOff`: the store is switched off after notices, so a launch still owed is paused (runLaunches). */
export type WaitlistView = { soon: boolean; confirmed: number; waiting: number; launch: LaunchJob | null; switchedOff: boolean };

export async function waitlistViews(store: Store, productIds: string[]): Promise<Record<string, WaitlistView>> {
  const out: Record<string, WaitlistView> = {};
  if (!store.statsId || !isRedisConfigured() || !productIds.length) return out;
  const sid = store.statsId;
  const soon = await soonProducts(store);
  // Counted inside the database (WAITLIST_COUNT, #5010 row 149): the view shows two numbers, and the whole list at
  // MAX_WAITLIST places is megabytes that one studio request does not pay for.
  const rows = await redisPipeline(productIds.flatMap((p) => [["EVAL", WAITLIST_COUNT, 1, listKey(sid, p)], ["GET", jobKey(sid, p)]]));
  productIds.forEach((p, i) => {
    const counts = countsOf(rows[i * 2]);
    const launch = parseJob(rows[i * 2 + 1]);
    if (!soon.has(p) && !launch && counts.confirmed + counts.waiting === 0) return;
    out[p] = { soon: soon.has(p), ...counts, launch, switchedOff: Boolean(store.suspended) };
  });
  return out;
}

/**
 * A waitlist's places counted where they are kept (#5010 row 149): KEYS[1] the product's waitlist. Answers
 * {confirmed, waiting}, each place read as parseEntry reads it (lib/waitlist-rules.ts): a value that is not an
 * object with a text `t` is not a place and is counted in neither; `ok` is read as Number(ok) || 0, so above zero is
 * confirmed, zero (or not a number) is waiting and below zero is neither, as the view counted them (checked on a real
 * Redis against parseEntry; the one difference is an `ok` kept as a list, which no writer makes: waiting here, while
 * Number([5]) is 5). Billed as one EVAL and the WAITLIST_COUNT_CALLS call inside it, in place of the HGETALL whose
 * whole reply the view used to read.
 */
export const WAITLIST_COUNT = `-- marktmorgen:waitlist-count:v1
local all = redis.call("HGETALL", KEYS[1])
local confirmed, waiting = 0, 0
for i = 2, #all, 2 do
  local decoded, place = pcall(cjson.decode, all[i])
  if decoded and type(place) == "table" and type(place.t) == "string" then
    local ok = place.ok
    if ok == true then ok = 1 elseif type(ok) == "string" then ok = tonumber(ok) elseif type(ok) ~= "number" then ok = 0 end
    if ok == nil or ok ~= ok then ok = 0 end
    if ok > 0 then confirmed = confirmed + 1 elseif ok == 0 then waiting = waiting + 1 end
  end
end
return {confirmed, waiting}`;

/** The most redis.call one run of WAITLIST_COUNT makes: its HGETALL. */
export const WAITLIST_COUNT_CALLS = 1;

/** WAITLIST_COUNT's reply, read exactly: two whole counts; any other shape is unknown, never an empty list (rule 24). */
function countsOf(raw: unknown): { confirmed: number; waiting: number } {
  const whole = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
  if (!Array.isArray(raw) || raw.length !== 2 || !whole(raw[0]) || !whole(raw[1])) throw new UnknownReply("a waitlist's counts");
  return { confirmed: raw[0] as number, waiting: raw[1] as number };
}

function entriesOf(raw: unknown): [string, WaitEntry][] {
  const pairs: [string, unknown][] = [];
  if (Array.isArray(raw)) {
    for (let i = 0; i + 1 < raw.length; i += 2) pairs.push([String(raw[i]), raw[i + 1]]);
  } else if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) pairs.push([k, v]);
  }
  return pairs.map(([k, v]) => [k, parseEntry(v)] as [string, WaitEntry | null]).filter((p): p is [string, WaitEntry] => p[1] !== null);
}

export type LaunchResult = { ok: true; total: number } | { ok: false; reason: "address" | "busy" | "switched_off" };

/**
 * The most bytes one place moves when a launch reads the list (#5010 row 149): the longest address a place may be
 * kept under (MAX_EMAIL_LENGTH), its value (two times in seconds, the consent marks and its 48-character link, about
 * 90 bytes), every quote escaped as the reply carries it, and the separators, with room. Held in
 * tests/waitlist-route-reads.test.ts against a list of MAX_WAITLIST of the longest places.
 */
export const LAUNCH_PLACE_MOST_BYTES = 512;

/**
 * With nobody confirmed, the longest list a launch deletes at once. Deleting it reads it a second time (HASH_TAKE_ALL),
 * and up to here both reads fit what one studio request includes; a longer one is left to the next run (runLaunches),
 * a few minutes later, which the studio says.
 */
export const LAUNCH_TAKE_NOW = 40;

/** The bytes a launch's read moved: 0 while nothing was asked, null while it is not known (asked, and the answer lost). */
export type ReadMoved = { bytes: number | null };

/**
 * The most bytes a launch's one read moves, for the studio requests taken before it reads (lib/sent-bytes.ts): the
 * job (its note and address at their longest, with room) and every place the list holds now at
 * LAUNCH_PLACE_MOST_BYTES. Counted with one HLEN; a count Redis answered in another shape is unknown, never none.
 * A list that grew between this count and the read is paid for as well, from what the read moved (`moved`).
 */
export async function launchReadMostBytes(store: Store, productId: string): Promise<number> {
  // UnknownReplyError, which the route answers as 503 "unavailable", never a 500 (Claude 5 ibqho's note on #5281).
  if (!store.statsId) throw new UnknownReplyError("a launch's waitlist size");
  const places = countOf(repliesFor(await redisPipeline([["HLEN", listKey(store.statsId, productId)]]), 1)?.[0]);
  if (places === null) throw new UnknownReplyError("a launch's waitlist size");
  return 2 * (MAX_LAUNCH_NOTE + MAX_LAUNCH_ADDRESS) + 1_024 + places * LAUNCH_PLACE_MOST_BYTES;
}

/**
 * Puts the product on sale and starts the one email to everyone who
 * confirmed. The five-minute job sends it (runLaunches). Refused, with
 * nothing written, while the store is switched off after notices.
 */
export async function launch(store: Store, product: Listing, input: { note: unknown; address: unknown }, moved?: ReadMoved): Promise<LaunchResult> {
  if (store.suspended) return { ok: false, reason: "switched_off" };
  const address = cleanLine(input.address, MAX_LAUNCH_ADDRESS);
  const note = cleanText(input.note, MAX_LAUNCH_NOTE);
  if (!store.statsId) return { ok: false, reason: "busy" };
  const sid = store.statsId;
  // What this read moves, for the studio requests it is paid with (launchReadMostBytes; #5010 row 149): not known from
  // the moment it is asked until it is answered, then counted on the answer as it came, before its shape is looked at.
  if (moved) moved.bytes = null;
  const answer = await redisPipeline([
    ["GET", jobKey(sid, product.id)],
    ["HGETALL", listKey(sid, product.id)],
  ]);
  if (moved) moved.bytes = Buffer.byteLength(JSON.stringify(answer) ?? "", "utf8");
  const [rawJob, rawList] = exactReplies(answer, 2, "a launch's job and waitlist");
  // Unknown is never "no launch running" or "nobody waiting" (Claude 4's sweep, C4-2910, sweepA7 P4): read as
  // nobody, the list would be deleted with its room and nobody emailed; read as no launch, a second one could
  // start over one still sending. Either throws before anything is written.
  if (rawJob !== null && (typeof rawJob !== "string" || !parseJob(rawJob))) throw new UnknownReply("a launch's job");
  const pairs = plainList(rawList);
  if (!pairs || pairs.length % 2 !== 0 || pairs.some((value) => typeof value !== "string")) throw new UnknownReply("a launch's waitlist");
  // Every place must read as one: a value that is not a place ("{cut", "{}") is not "not waiting", or the launch would
  // delete a list it could not read whole (Codex G on #2576).
  for (let i = 1; i < pairs.length; i += 2) if (!parseEntry(pairs[i])) throw new UnknownReply("a launch's waitlist");
  const running = parseJob(rawJob);
  if (running && !running.finished) return { ok: false, reason: "busy" };
  const confirmed = entriesOf(pairs).filter(([, e]) => e.ok > 0).map(([email]) => email).sort();
  const total = confirmed.length;
  // A postal address is the law's for an email that offers something for sale (CAN-SPAM).
  if (total > 0 && !address) return { ok: false, reason: "address" };
  // The launch goes on the queue (JOBS) unfinished even with nobody to email, so a deletion of the list that is
  // not confirmed here is done by the next run (Claude 1 on #2576); it is finished here once it is.
  const job: LaunchJob = { handle: store.handle, note, address, total, cursor: 0, sent: 0, started: now(), finished: 0, stopped: 0, size: 0, taken: 0, why: "" };
  await redisPipeline([
    ["SREM", soonKey(sid), product.id],
    ["SET", jobKey(sid, product.id), JSON.stringify(job), "EX", JOB_SECONDS],
    ["DEL", sendKey(sid, product.id)],
    ...(total ? [["RPUSH", sendKey(sid, product.id), ...confirmed], ["EXPIRE", sendKey(sid, product.id), JOB_SECONDS]] : []),
    ["SADD", JOBS, `${sid}|${product.id}`],
  ]);
  // Nobody to email: a short waitlist goes now, and its room comes back.
  if (!total && pairs.length / 2 <= LAUNCH_TAKE_NOW && (await takeList(store, sid, product.id))) {
    await redisPipeline([
      ["SET", jobKey(sid, product.id), JSON.stringify({ ...job, finished: now() }), "EX", 90 * 86_400],
      ["SREM", JOBS, `${sid}|${product.id}`],
    ]);
  }
  return { ok: true, total };
}

/**
 * The store and product a launch sends for, "gone" only on an exact answer
 * that one of them no longer exists, and "unknown" when a read did not come
 * back in its shape (rule 24). `load` and `readProduct` answer null for both,
 * so a null is checked again exactly: the handle's own key (Redis's nil, or a
 * name let go, is a free handle) and the product among the store's own ids,
 * then its listing record's size (STRLEN 0: no record).
 */
async function launchTarget(
  handle: string,
  sid: string,
  pid: string,
  load: (handle: string) => Promise<Store | null>,
  readProduct: (store: Store, id: string) => Promise<Listing | null>,
): Promise<{ store: Store; product: Listing } | "gone" | "unknown"> {
  let store: Store | null;
  try {
    store = await load(handle);
  } catch {
    return "unknown";
  }
  if (!store) {
    const reply = repliesFor(await redisPipeline([["GET", storeHandleKey(handle)]]), 1);
    if (!reply) return "unknown";
    const raw = reply[0];
    return raw === null || (typeof raw === "string" && !handleLeadsToStore(raw)) ? "gone" : "unknown";
  }
  // The handle now leads to another store: this launch's store is not there.
  if (store.statsId !== sid) return "gone";
  let product: Listing | null;
  try {
    product = await readProduct(store, pid);
  } catch {
    return "unknown";
  }
  if (product) return { store, product };
  if (!productIds(store).includes(pid)) return "gone";
  const sizes = await listingSizes(store, [pid]).catch(() => null);
  return sizes?.[0] === 0 ? "gone" : "unknown";
}

/** How many emails the store's own figure still takes in its window; null when it could not be read. */
async function launchRoom(store: Store): Promise<number | null> {
  const used = await allowanceUsedExact(store, "email").catch(() => null);
  return used === null ? null : Math.max(0, allowanceFor(store, "email") - used);
}

/**
 * Takes one batch's emails from the store's own figure, and writes down that they were, with who the batch is: once,
 * for every try of it, so a retry asks for no room and takes nothing more. False when nothing may be sent now, and null
 * when it is not known whether that was written down: the record is then left as it is for the next run to read.
 */
async function takeBatch(store: Store, sid: string, pid: string, job: LaunchJob, size: number, emails: number): Promise<boolean | null> {
  const at = Date.now();
  const { period, tier, statsId } = store;
  // As the emails' own meter asks (lib/email.ts, meterCohortReady): a funded month's resources are reserved first.
  if (period?.funded === true && (!tier || !(await reservePaidResourceWindow({ ...store, tier, statsId: statsId ?? null })))) return false;
  if (emails > 0 && !(await takeAllowance(store, "email", emails, at)).ok) return false;
  // The second it was taken in, so that what goes back (a batch refused as it is) goes back to the same window.
  const next = JSON.stringify({ ...job, size, taken: Math.floor(at / 1000), why: "" });
  const [set] = repliesFor(await redisPipeline([["SET", jobKey(sid, pid), next, "EX", JOB_SECONDS]]).catch(() => null), 1) ?? [];
  if (set !== "OK") {
    // Not known to be written: the next run goes by what is there. Given back only when the record is known to say
    // nothing of it, so no batch is ever sent that the figure does not hold.
    const [kept] = repliesFor(await redisPipeline([["GET", jobKey(sid, pid)]]).catch(() => null), 1) ?? [];
    if (typeof kept !== "string") return null;
    if (kept !== next) {
      if (emails > 0) await giveAllowance(store, "email", emails, at);
      return false;
    }
  }
  Object.assign(job, JSON.parse(next) as LaunchJob);
  return true;
}

/**
 * The launches that a run may not pass by, read all at once (one MGET for each JOBS_AT_ONCE): every one whose record
 * does not say that it waits for room. It has a batch tried and not yet confirmed (takeBatch leaves no "room" on it),
 * or only its waitlist left to delete, or is found without room now and says so from then on. One whose record does
 * not read is looked at too.
 */
async function notPassedBy(members: string[]): Promise<Set<string>> {
  const tried = new Set<string>();
  for (let from = 0; from < members.length; from += JOBS_AT_ONCE) {
    const lot = members.slice(from, from + JOBS_AT_ONCE);
    const keys = lot.map((member) => jobKey(member.split("|")[0], member.split("|")[1]));
    const records = repliesFor(repliesFor(await redisPipeline([["MGET", ...keys]]).catch(() => null), 1)?.[0], lot.length);
    lot.forEach((member, i) => {
      const record = records?.[i];
      const job = typeof record === "string" ? parseJob(record) : null;
      if (job?.why !== "room") tried.add(member);
    });
  }
  return tried;
}

/**
 * Sends what launches still owe, a hundred at a time, until `deadline`.
 * Each batch carries a key made of where it starts, so a batch tried again
 * is never sent twice. Returns how many emails went.
 *
 * The emails are the store's own ("email", lib/store-allowance-rules.ts), and
 * a plan's figure may be smaller than one batch: a batch is made no larger
 * than the room left and takes its emails from the figure once (takeBatch),
 * and a launch with no room waits for the next window with everyone not yet
 * emailed still on it (#3934). It used to pass them
 * over, and then the waitlist was deleted. Launches wait for as long as a
 * month, so they are not read through every five minutes: one waiting is
 * looked at in the first minutes of each hour, and once a store is found
 * with no room its other launches are passed by until the day's first run,
 * except one with a batch tried before, whose emails are taken already and
 * which has SURE_SECONDS to go again, and one that does not say yet that it
 * waits, or has only its waitlist left to delete (notPassedBy).
 */
export async function runLaunches(load: (handle: string) => Promise<Store | null>, readProduct: (store: Store, id: string) => Promise<Listing | null>, deadline: number): Promise<number> {
  if (!isRedisConfigured()) return 0;
  const [members] = await redisPipeline([["SMEMBERS", JOBS]]);
  let sent = 0;
  const startsHour = now() % 3_600 < WAITING_LOOK_SECONDS;
  const startsDay = now() % 86_400 < WAITING_LOOK_SECONDS;
  /** The stores found in this run with no room for their emails. */
  const full = new Set<string>();
  const queue = Array.isArray(members) ? (members as string[]) : [];
  let tried: Set<string> | null = null;
  for (const member of queue) {
    if (Date.now() > deadline) break;
    const [sid, pid] = member.split("|");
    if (full.has(sid) && !startsDay && !(tried ??= await notPassedBy(queue)).has(member)) continue;
    // Only an exact answer that the launch is gone takes it off the queue
    // (rule 24). A read that came back in another shape holds it where it is:
    // nothing reserved, nothing sent, the cursor left, tried again next run.
    // A hold is bounded: the job key lapses 120 days after its last write, and
    // then its exact nil finishes the launch here.
    const jobReply = repliesFor(await redisPipeline([["GET", jobKey(sid, pid)]]), 1);
    const job = jobReply && typeof jobReply[0] === "string" ? parseJob(jobReply[0]) : null;
    if (!job) {
      if (jobReply && jobReply[0] === null) await redisPipeline([["SREM", JOBS, member]]);
      else console.error("sending a waitlist launch: its job was read in an unknown shape, so it waits", new UnknownReplyError("a waitlist launch's job"));
      continue;
    }
    if (job.finished) {
      await redisPipeline([["SREM", JOBS, member]]);
      continue;
    }
    if (job.why === "room" && !startsHour) {
      full.add(sid);
      continue;
    }
    const target = await launchTarget(job.handle, sid, pid, load, readProduct);
    if (target === "gone") {
      await redisPipeline([["SREM", JOBS, member]]);
      continue;
    }
    if (target === "unknown") {
      console.error("sending a waitlist launch: its store or product was read in an unknown shape, so it waits", new UnknownReplyError("a waitlist launch's store or product"));
      continue;
    }
    const { store, product } = target;
    // Switched off after notices about its content (lib/takedown.ts): the
    // launch waits where it is, nothing reserved or sent, and goes on once
    // the store is back on. Each held run keeps its record and send list
    // alive; held LAUNCH_HOLD_SECONDS from its start, it stops (holdLaunch).
    // One already handled in full only has its finish written below.
    if (store.suspended && job.cursor < job.total) {
      await holdLaunch(store, sid, pid, member, job);
      continue;
    }
    const said = speech(store);
    const g = givingWords(store.language);
    const words = launchBody(
      {
        storeName: store.name,
        title: product.title,
        price: product.priceCents > 0 ? said.money(product.priceCents) : "",
        link: `${SITE_URL}/@${store.handle}/p/${productSegment(product)}`,
        note: job.note,
      },
      store.language,
    );
    const sender = { ...store, mail: { fromName: store.mail?.fromName || store.name, address: job.address } };
    let batches = 0;
    while (job.cursor < job.total && Date.now() <= deadline) {
      // Read again before every batch after the first, so a switch-off during
      // the run stops the rest (one store read a batch). Anything but this
      // store, read and on, waits for the next run, which reads it in full.
      if (batches++ > 0) {
        const still = await load(job.handle).catch(() => null);
        if (!still || still.statsId !== sid || still.suspended) break;
      }
      // A batch tried before goes again as it was, its emails already taken from the figure: part of it may have gone.
      const retried = job.size > 0;
      if (retried && now() - job.taken >= SURE_SECONDS) {
        // Who of it got the email can no longer be told. The launch stops with all of it still on the waitlist, so
        // the creator is the one to say whether to write to them again; nobody is passed over, or written to twice.
        await stopLaunch(store, sid, pid, member, { ...job, why: "unsure" });
        break;
      }
      const free = retried ? job.size : await launchRoom(store);
      if (free === null || free < 1) {
        // No room, or not known (null): only the first is said as such, and waits for the next hour.
        if (free === 0) full.add(sid);
        await waitForRoom(store, sid, pid, member, { ...job, why: free === null ? job.why : "room" });
        break;
      }
      const room = Math.min(LAUNCH_BATCH, free);
      const [slice] = await redisPipeline([["LRANGE", sendKey(sid, pid), job.cursor, job.cursor + room - 1]]);
      const emails = Array.isArray(slice) ? (slice as string[]) : [];
      if (!emails.length) break;
      const [rows] = await redisPipeline([["HMGET", listKey(sid, pid), ...emails]]);
      // Whoever removed their address since the launch started (an exact
      // null) is skipped. A reply of another shape, or a place that does not
      // read as one, is unknown, never "left" (rule 24): the batch waits for
      // the next run, as on a retry, rather than passing them over for good.
      const places = repliesFor(rows, emails.length);
      const chunk: (readonly [string, WaitEntry])[] = [];
      let unknown = places === null;
      if (places) {
        for (const [i, email] of emails.entries()) {
          const place = places[i];
          if (place === null) continue;
          const entry = typeof place === "string" ? parseEntry(place) : null;
          if (!entry) {
            unknown = true;
            break;
          }
          chunk.push([email, entry]);
        }
      }
      if (unknown) {
        console.error("sending a waitlist launch: its places were read in an unknown shape, so the batch waits", new UnknownReplyError("a launch batch's waitlist places"));
        break;
      }
      const day = mailDay();
      if (!(await reserveDay(chunk.length, day))) break;
      // Taken and written before anything goes, so the next try is of these same people even if this run ends here.
      // Not taken (another email took the room first, or it could not be counted): the next run reads the room again.
      const took = retried || (await takeBatch(store, sid, pid, job, emails.length, chunk.length));
      if (!took) {
        await releaseDay(chunk.length, day);
        // Not known whether the batch was written down: writing over it here could lose what it took.
        if (took === false) await waitForRoom(store, sid, pid, member, job);
        break;
      }
      const messages = chunk.map(([email, entry]) => {
        const page = `${SITE_URL}/@${store.handle}/waitlist?leave=${entry.t}`;
        const door = {
          page,
          oneClick: `${SITE_URL}/api/store/waitlist/leave?t=${entry.t}`,
          why: g.launchWhy(product.title),
          label: g.launchLabel,
          after: g.launchAfter,
          line: g.launchLine(page),
          sent: g.sentWith,
          lang: said.lang.locale,
        };
        const r = render(sender, words.subject, words.body, null, door);
        return { from: fromLine(sender), to: email, subject: r.subject, text: r.text, html: r.html, replyTo: store.email, headers: r.headers, tags: stopTags(store) };
      });
      const key = `waitlist:${sid}:${pid}:${job.started}:${job.cursor}`;
      const outcome = await sendBatch(messages, key, { by: "monthly" });
      if (outcome === "retry") {
        await releaseDay(chunk.length, day);
        break;
      }
      if (outcome === "refused") {
        await releaseDay(chunk.length, day);
        // The email service will not take the batch as it is, now or later. The launch stops, and whoever was not
        // emailed stays on the waitlist, so the creator can change the note or the address and start it again.
        // One tried before may have gone in part, and so may this one: Amazon may have taken some of it before the rest
        // was refused by Resend. Only when Amazon's own marks say that it took nobody is it said as not sent, and are
        // its emails the store's again.
        const none = !retried && (await notYetTaken(key, messages))?.length === messages.length;
        const stopped = await stopLaunch(store, sid, pid, member, { ...job, why: none ? "refused" : "unsure" });
        if (none && stopped && chunk.length > 0) await giveAllowance(store, "email", chunk.length, job.taken * 1000);
        break;
      }
      job.sent += chunk.length;
      sent += chunk.length;
      job.cursor += emails.length;
      job.size = 0;
      job.taken = 0;
      job.why = "";
      // The send list is renewed with the record, so it never lapses while the record lives.
      await redisPipeline([
        ["SET", jobKey(sid, pid), JSON.stringify(job), "EX", JOB_SECONDS],
        ["EXPIRE", sendKey(sid, pid), JOB_SECONDS],
      ]);
    }
    if (job.cursor >= job.total) {
      // The waitlist has done its one job: its addresses go. Whoever asked to
      // hear more is on the creator's list already (confirmSpot). The launch
      // is finished and leaves the queue only once that deletion is confirmed:
      // one that failed or answered in another shape is tried again next run,
      // with nothing sent again (the cursor is at the end) (Claude 1 on #2576).
      if (!(await takeList(store, sid, pid))) continue;
      job.finished = now();
      await redisPipeline([
        ["SET", jobKey(sid, pid), JSON.stringify(job), "EX", 90 * 86_400],
        ["DEL", sendKey(sid, pid)],
        ["SREM", JOBS, member],
      ]);
    }
  }
  return sent;
}

/** A count Redis answered, held to what it can be: an integer from 0 to `most` (rule 24). */
const within = (reply: unknown, most: number): boolean => {
  const n = countOf(reply);
  return n !== null && n <= most;
};

/**
 * The most product ids a deletion walks besides the catalog's: every product still marked coming soon and every one
 * still being dropped (waitlistMarks). The catalog holds at most MAX_PRODUCTS, so a store keeps at most that many marks
 * of its own; the rest are marks of products removed before their removal unmarked them, and failed drops not yet
 * asked again. A set larger than this is unknown, never walked unpaid (#4462, Claude 7 MÉDIO 4).
 */
export const MAX_WAITLIST_MARKS = MAX_PRODUCTS + 500;

/**
 * The products whose waitlists a person may be on besides the catalog's: every one still marked coming soon (a product
 * removed before its waitlist was dropped with it was never unmarked) and every one still being dropped (holdWaitlistDrop).
 * Counted first and capped (MAX_WAITLIST_MARKS), then read; `read` is how many members were read, for the erasure's size
 * (ERASE_PER.waitlists, lib/erasure-rules.ts). Every reply is read exactly: anything else throws, so the deletion and the
 * copy say they could not finish (rule 24).
 */
export async function waitlistMarks(sid: string | null): Promise<{ ids: string[]; read: number }> {
  if (!sid || !isRedisConfigured()) return { ids: [], read: 0 };
  const what = "the products a person's waitlists may be on";
  const counts = repliesFor(await redisPipeline([["SCARD", soonKey(sid)], ["SCARD", droppingKey(sid)]]), 2);
  const soon = countOf(counts?.[0]);
  const dropping = countOf(counts?.[1]);
  if (soon === null || dropping === null || soon + dropping > MAX_WAITLIST_MARKS) throw new UnknownReplyError(what);
  if (soon + dropping === 0) return { ids: [], read: 0 };
  const members = repliesFor(await redisPipeline([["SMEMBERS", soonKey(sid)], ["SMEMBERS", droppingKey(sid)]]), 2);
  const marked = stringList(members?.[0]);
  const held = stringList(members?.[1]);
  // The counts were just read and paid for: a list of another length is not the whole set, so it is unknown (Codex X4).
  if (!marked || !held || marked.length !== soon || held.length !== dropping || marked.length + held.length > MAX_WAITLIST_MARKS) {
    throw new UnknownReplyError(what);
  }
  return { ids: [...new Set([...marked, ...held])], read: marked.length + held.length };
}

/**
 * The studio requests a product's removal takes for its waitlist before anything goes (app/api/store/product/route.ts):
 * holdWaitlistDrop, dropWaitlist with its room given back, or finishWaitlistDrop, at their most WAITLIST_DROP_COMMANDS
 * commands and WAITLIST_DROP_BYTES bytes, inside these units' (lib/erasure-rules.ts UNIT_COMMANDS, UNIT_BYTES); held in
 * tests/waitlist-removed-drop-pending.test.ts and named in tests/plan-cost-registry.ts.
 */
export const WAITLIST_DROP_UNITS = 1;
/** SADD (the hold) or SISMEMBER (asked again); SREM, DEL and SREM; the room given back (lib/store-data.ts run, at most 6); SREM. */
export const WAITLIST_DROP_COMMANDS = 12;
/** Its keys, the product's id, the replies and the room's script, at the most. */
export const WAITLIST_DROP_BYTES = 20_000;

/**
 * Before a product is removed: noted as dropping, so its waitlist, whatever its coming-soon mark, is still reached by a
 * person's deletion (waitlistMarks) until dropWaitlist confirms it gone (#4462, Codex X8). Read exactly; anything else
 * throws, and the route removes nothing.
 */
export async function holdWaitlistDrop(sid: string | null | undefined, pid: string): Promise<void> {
  if (!sid || !pid || !isRedisConfigured()) return;
  const held = repliesFor(await redisPipeline([["SADD", droppingKey(sid), pid]]), 1);
  if (!held || !within(held[0], 1)) throw new UnknownReplyError("a product noted as dropping its waitlist");
}

/**
 * A removed product's waitlist goes with it (nuvem I privacy audit, 13 November 2026): its addresses, the launch
 * email's list and job, its coming-soon mark and the data room it took. Kept, they held addresses in plain text with no
 * expiry, for a product nobody could buy or be told about.
 *
 * The mark goes first, in the same ordered pipeline as the DEL, so a join already past its check writes nothing after
 * it (WAIT_JOIN). Each reply is held to what it can be (0 or 1 for an SREM, 0 to 3 for the DEL of three keys); anything
 * else throws (rule 24, #4462). The note holdWaitlistDrop made goes only once all of that is confirmed: until then it is
 * what leads a deletion to the addresses.
 */
export async function dropWaitlist(sid: string | null | undefined, pid: string, room?: DataStore): Promise<void> {
  if (!sid || !pid || !isRedisConfigured()) return;
  const what = "the removal of a product's waitlist";
  const gone = repliesFor(await redisPipeline([
    ["SREM", soonKey(sid), pid],
    ["DEL", listKey(sid, pid), sendKey(sid, pid), jobKey(sid, pid)],
    ["SREM", JOBS, `${sid}|${pid}`],
  ]), 3);
  if (!gone || !within(gone[0], 1) || !within(gone[1], 3) || !within(gone[2], 1)) throw new UnknownReplyError(what);
  // The room its addresses and their links took (joinWaitlist), given back as dropThanksNote gives back its own.
  if (room) await giveData(room, [{ slot: `wl:${pid}`, bytes: 0, set: true }]);
  const released = repliesFor(await redisPipeline([["SREM", droppingKey(sid), pid]]), 1);
  if (!released || !within(released[0], 1)) throw new UnknownReplyError(what);
}

/**
 * Asked again for a product already removed (app/api/store/product/route.ts): a waitlist still noted as dropping is
 * dropped now. "none" when it is not noted (an exact 0), "dropped" once its drop is confirmed; anything else throws.
 */
export async function finishWaitlistDrop(sid: string | null | undefined, pid: string, room?: DataStore): Promise<"none" | "dropped"> {
  if (!sid || !pid || !isRedisConfigured()) return "none";
  const raw = repliesFor(await redisPipeline([["SISMEMBER", droppingKey(sid), pid]]), 1)?.[0];
  if (raw === 0 || raw === "0") return "none";
  if (raw !== 1 && raw !== "1") throw new UnknownReplyError("whether a product's waitlist is still being dropped");
  await dropWaitlist(sid, pid, room);
  return "dropped";
}

/**
 * A launch owed while its store is switched off, or while its emails have no room (`why`). Before LAUNCH_HOLD_SECONDS
 * from its start, one EXPIRE pair renews its send list and its record, so it
 * still goes out once the store is back on; a reply not in its shape is logged
 * and the launch held as it is, tried again next run (rule 24), except in the
 * hold's last week (HOLD_LAST_STRETCH), where it stops at once: every write of
 * the record is at or after its start and keeps it JOB_SECONDS, so it still
 * lives then, and the stop is seen instead of a silent lapse. Past it, or
 * once its send list is confirmed gone (EXPIRE 0), the launch stops: its record
 * says so (`stopped`), kept as a finished launch is, the addresses already
 * handled leave the waitlist, and whoever was not emailed stays on it, so the
 * creator can start the launch again. The handled addresses are read exactly
 * (LRANGE of the cursor's length); another shape holds it for the next run.
 */
async function holdLaunch(room: DataStore, sid: string, pid: string, member: string, job: LaunchJob, why: LaunchJob["why"] = ""): Promise<void> {
  if (now() - job.started < LAUNCH_HOLD_SECONDS) {
    const renewed = repliesFor(
      await redisPipeline([
        ["EXPIRE", sendKey(sid, pid), JOB_SECONDS],
        ["EXPIRE", jobKey(sid, pid), JOB_SECONDS],
      ]),
      2,
    );
    if (!renewed || !renewed.every((r) => r === 0 || r === 1)) {
      if (now() - job.started < LAUNCH_HOLD_SECONDS - HOLD_LAST_STRETCH) {
        console.error("holding a waitlist launch: its keys were renewed in an unknown shape, so it waits", new UnknownReplyError("a held launch's renewal"));
        return;
      }
      console.error("holding a waitlist launch: its keys were renewed in an unknown shape in the hold's last week, so it stops now", new UnknownReplyError("a held launch's renewal"));
    } else if (renewed[1] === 0 || renewed[0] === 1) {
      // The record lapsed between the reads: the next run's exact nil ends it.
      // The send list still there, or none owed: held as it is.
      return;
    }
  }
  await stopLaunch(room, sid, pid, member, { ...job, why: job.size > 0 ? "unsure" : why });
}

/**
 * A launch the store's own figure of emails has no room for now (or whose room could not be read): it is held as one
 * of a switched-off store is, for as long, and its record says so ("room") once that is known. Nobody is passed over.
 * Stopped at the end of that time without it known, it says only that it could not go out in time ("late").
 */
async function waitForRoom(room: DataStore, sid: string, pid: string, member: string, job: LaunchJob): Promise<void> {
  await redisPipeline([["SET", jobKey(sid, pid), JSON.stringify(job), "EX", JOB_SECONDS]]);
  await holdLaunch(room, sid, pid, member, job, job.why || "late");
}

/** Ends a launch that will not go on, as holdLaunch says; `job.why` is kept in its record. False when it goes on after all: it waits for the next run. */
async function stopLaunch(room: DataStore, sid: string, pid: string, member: string, job: LaunchJob): Promise<boolean> {
  const handled = job.cursor > 0 ? stringList(repliesFor(await redisPipeline([["LRANGE", sendKey(sid, pid), 0, job.cursor - 1]]), 1)?.[0]) : [];
  // An exact list of the cursor's length, or an exact empty one when the list is gone; anything else waits.
  if (!handled || (handled.length !== job.cursor && handled.length !== 0)) {
    console.error("stopping a waitlist launch: who it emailed was read in an unknown shape, so it waits", new UnknownReplyError("a stopped launch's handled addresses"));
    return false;
  }
  const at = now();
  // Each handled address's place is read and taken in one step (merge of main into #2576): what it took comes back to
  // the store's room once, and its link to leave, which the launch email carried, stays counted until it lapses, as
  // takeList does. A reply that does not read gives nothing back, the room erring fuller.
  const replies = await redisPipeline([
    ["SET", jobKey(sid, pid), JSON.stringify({ ...job, finished: at, stopped: at }), "EX", 90 * 86_400],
    ...handled.map((email) => ["EVAL", HASH_TAKE_FIELD, 1, listKey(sid, pid), email]),
    ["DEL", sendKey(sid, pid)],
    ["SREM", JOBS, member],
  ]);
  const taken = Array.isArray(replies) && replies.length === handled.length + 3 ? replies.slice(1, 1 + handled.length) : [];
  const places = handled.flatMap((email, i) => (typeof taken[i] === "string" ? [[email, taken[i] as string] as const] : []));
  const freed = places.reduce((sum, [email, raw]) => sum + placeBytes(sid, pid, email, raw), 0);
  const kept = places.reduce((sum, [email, raw]) => {
    const entry = parseEntry(raw);
    // An older place's link stays counted in the slot (placeBytes), so it is not counted again here.
    return sum + (entry?.w ? leaveBytes(sid, pid, email, entry.t) : 0);
  }, 0);
  if (freed > 0) await giveData(room, [{ slot: waitSlot(pid), bytes: freed }], at * 1000);
  if (kept > 0) await noteData(room, [{ until: at * 1000 + WAIT_SECONDS * 1000, bytes: kept }], at * 1000);
  return true;
}

/**
 * Takes one address off every waitlist of the store, out of any launch email
 * still going out, and deletes its confirm and leave links (lib/person-erasure.ts).
 * Each place is read and deleted in one step, and what joining took for it
 * (the place as it now is, and its link to leave) goes back to `room`, when
 * it is given, once.
 */
export async function forgetWaitlistPerson(sid: string | null, ids: string[], email: string, room?: DataStore): Promise<number> {
  if (!sid || !isRedisConfigured()) return 0;
  const address = normaliseEmail(email);
  // The catalog's and the marked ones (lib/person-erasure.ts erasureScope: productIds and waitlistIds), each once.
  const productIds = [...new Set(ids)];
  const what = "the deletion of a person's waitlist places";
  // One reply per product, each the place or a confirmed none (null); a pipeline that answered another number of
  // replies, or a reply of another shape, is unknown (rule 24, #4383): UnknownReplyError, so the erasure is never
  // reported complete while a place holding the address may still be there to be copied into a launch.
  const answered = productIds.length ? await redisPipeline(productIds.map((p) => ["EVAL", HASH_TAKE_FIELD, 1, listKey(sid, p), address])) : [];
  let replies: unknown[];
  try {
    replies = productIds.length ? exactReplies(answered, productIds.length, what) : [];
  } catch {
    throw new UnknownReplyError(what);
  }
  const freed = productIds.flatMap((p, i) => {
    const raw = replies[i];
    return typeof raw === "string" ? [{ slot: waitSlot(p), bytes: placeBytes(sid, p, address, raw) }] : [];
  });
  // What was confirmed taken comes back; a place whose reply is unknown keeps its room.
  if (room && freed.length) await giveData(room, freed);
  const blanked = await blankInLists(productIds.map((p) => sendKey(sid, p)), address);
  if (replies.some((raw) => raw !== null && typeof raw !== "string")) throw new UnknownReplyError(what);
  return freed.length + blanked;
}

/**
 * A person's places on the store's waitlists, for the copy of their data
 * (619 [SZ3], lib/person-copy.ts): when they joined, when they confirmed,
 * and whether they also asked to hear from the creator. The secret in their
 * waitlist link is left out. Only reads.
 */
export async function waitlistPlacesOf(sid: string | null, ids: string[], email: string): Promise<{ product: string; joined: number; confirmed: number; news: boolean }[]> {
  if (!sid || !isRedisConfigured()) return [];
  const address = normaliseEmail(email);
  // The same products a deletion reaches (the scope's productIds and waitlistIds), so the copy shows every place the
  // deletion would take away.
  const productIds = [...new Set(ids)];
  if (!productIds.length) return [];
  // One reply per product, each the place or an exact null (none). Anything
  // else is unknown, never "on no waitlist" (rule 24): the copy says it could
  // not be made (lib/person-copy.ts).
  const what = "a person's waitlist places";
  const replies = repliesFor(await redisPipeline(productIds.map((p) => ["HGET", listKey(sid, p), address])), productIds.length);
  if (!replies) throw new UnknownReplyError(what);
  return productIds.flatMap((product, i) => {
    if (replies[i] === null) return [];
    const entry = typeof replies[i] === "string" ? parseEntry(replies[i]) : null;
    if (!entry) throw new UnknownReplyError(what);
    return [{ product, joined: entry.at, confirmed: entry.ok, news: entry.c }];
  });
}
