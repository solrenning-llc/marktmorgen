/**
 * Where the answers to the creator research form are kept, and how long:
 * the privacy policy promises up to 24 months, so the daily job lets older
 * answers go (app/api/cron/plans). Newest first, as the form adds them.
 *
 * "Deleted whenever you ask" (app/creators/page.tsx) and the policy's copy of
 * your data are kept by forgetResearchPerson and researchCopyPerson, which
 * find a person's answers by the address they typed (r24 unit 1).
 */
import { createHash, randomUUID } from "node:crypto";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { researchAccountMark } from "@/lib/creator-research-room";

export const RESPONSES_KEY = "nl:creators:responses";
/**
 * The mark that a person asked for their answers to be deleted, set before the walk that deletes them and lifted
 * only once that walk ends confirmed: while it stands, the form keeps no new answer from the address
 * (lib/creator-research-room.ts KEEP_RESEARCH_ANSWER reads it in the same step as the write), so an answer sent while
 * the deletion runs, or after its last walk found none, can never outlive it (Codex L-20261120-0837). Under a hash of
 * the address, never the address itself; kept FORGET_MARK_SECONDS, so a walk that did not finish leaves the form
 * closed to the address until that long after the address's last deletion began. Only when Redis took the mark and
 * neither the end nor the second asking for it does it stay past that, which the log says, until the next one. A set, with one entry for each
 * deletion under way: Redis removes it with its last entry, so the form opens only once none is left.
 */
export const FORGET_MARK_SECONDS = 60 * 60;
export const forgetMarkKey = (email: string): string => `nl:creators:forget:${createHash("sha256").update(`nimbus-creators-forget:${addressOf(email)}`).digest("hex").slice(0, 32)}`;

/** How long an answer is kept: 24 months. */
const KEEP_MS = 730 * 24 * 60 * 60 * 1000;

/** A missing or extra result cannot establish absence or a completed removal. */
function singleResult(reply: unknown): unknown {
  if (!Array.isArray(reply) || reply.length !== 1) throw new Error("Research pruning reply is unconfirmed");
  const slot = Object.getOwnPropertyDescriptor(reply, "0");
  if (!slot || !Object.prototype.hasOwnProperty.call(slot, "value")) throw new Error("Research pruning reply is unconfirmed");
  return slot.value;
}

/** Drops the answers older than 24 months, from the oldest end. Returns how many. */
export async function pruneResearch(now = Date.now()): Promise<number> {
  if (!isRedisConfigured()) return 0;
  let dropped = 0;
  for (let step = 0; step < 500; step += 1) {
    const oldest = singleResult(await redisPipeline([["LINDEX", RESPONSES_KEY, -1]]));
    if (oldest === null) break;
    if (typeof oldest !== "string") throw new Error("Research pruning read is unconfirmed");
    let created = Number.NaN;
    try {
      created = Date.parse(String((JSON.parse(oldest) as { createdAt?: unknown }).createdAt));
    } catch {
      created = Number.NaN;
    }
    // Something unreadable at the old end is let go of too: it cannot be dated.
    if (Number.isFinite(created) && now - created < KEEP_MS) break;
    const removed = singleResult(await redisPipeline([["LREM", RESPONSES_KEY, -1, oldest]]));
    if (removed !== 0 && removed !== 1) throw new Error("Research pruning removal is unconfirmed");
    dropped += removed;
  }
  return dropped;
}

/** Answers read per command when a person's answers are looked for: one LRANGE each. */
export const RESEARCH_PAGE = 100;
/**
 * Pages one walk may read: 50,000 answers, far above what the form's per-network limit lets in within the 24 months an
 * answer is kept. A walk that has not reached the end by then is unknown, never "nothing of theirs".
 */
export const RESEARCH_PAGES = 500;
/** Walks one deletion may make: each removes what it found, the last must find nothing left. */
const FORGET_WALKS = 3;

/** The form's own test of an address (app/api/creators/route.ts). */
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** What a person sent to the research form, every field as it was kept, for their copy of their data. */
export type ResearchAnswerCopy = Record<string, unknown>;

/**
 * A deletion that did not end confirmed: `removed` answers were deleted, and the rest is not known to be gone.
 * Never a finished deletion; the caller keeps the request open and asks again.
 */
export class ResearchForgetIncomplete extends Error {
  readonly removed: number;
  constructor(removed: number, why: string, cause?: unknown) {
    super(`Deleting a person's research answers did not finish: ${why} (${removed} deleted)`, cause === undefined ? undefined : { cause });
    this.name = "ResearchForgetIncomplete";
    this.removed = removed;
  }
}

/** The address as the form compares it: trimmed and lower case. Anything that is not an address is refused. */
function addressOf(email: string): string {
  const address = typeof email === "string" ? email.trim().toLowerCase() : "";
  if (!address || !EMAIL_PATTERN.test(address)) throw new TypeError("A research answer is looked for by an email address");
  return address;
}

/**
 * The address an answer was sent from, lower case. An answer that does not read as the form writes it (JSON, an
 * object whose email is an address) cannot be told apart from theirs, so it is unknown, never someone else's.
 */
function senderOf(entry: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(entry);
  } catch {
    throw new UnknownReplyError("a creator research answer");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UnknownReplyError("a creator research answer");
  const email = Object.getOwnPropertyDescriptor(parsed, "email")?.value;
  if (typeof email !== "string") throw new UnknownReplyError("a creator research answer");
  const sender = email.trim().toLowerCase();
  // The form keeps only addresses that pass this same pattern (app/api/creators/route.ts), so a kept sender that
  // fails it was not written by the form: whose it is cannot be told, so it is unknown, never someone else's.
  if (!EMAIL_PATTERN.test(sender)) throw new UnknownReplyError("a creator research answer");
  return sender;
}

/**
 * The person an answer is looked for as: the typed address, and the account marks a reserved place carries
 * (reservedFor, lib/creator-research-room.ts researchAccountMark, under this deployment's key and the earlier one), so
 * an account that typed another address is still found (Claude 2's MEDIUM on #3584).
 */
type Person = { address: string; marks: string[] };
async function personOf(email: string): Promise<Person> {
  const address = addressOf(email);
  const marks = [await researchAccountMark(address), await researchAccountMark(address, true)].filter(Boolean);
  return { address, marks };
}
/** Whether a kept answer is the person's: sent from their address, or kept in a place reserved for their account. */
function isTheirs(entry: string, person: Person): boolean {
  if (senderOf(entry) === person.address) return true;
  const mark = Object.getOwnPropertyDescriptor(JSON.parse(entry) as object, "reservedFor")?.value;
  return typeof mark === "string" && person.marks.includes(mark);
}

/** Walks one look may begin: a walk that finds the list moved under it starts again, at most this many times. */
const WALK_TRIES = 3;

/** Said when the list moved under a walk: what it read can no longer be told complete. */
class ListMoved extends Error {}

/**
 * One walk of the whole list from its newest end, each page starting at the last answer of the page before (the
 * anchor). The form's LPUSH only moves the anchor later, so what lies between is read twice and kept once; a
 * removal before it (the pruning works at the other end; another person's deletion) moves it earlier, onto the page
 * already read, and the answer after it would be passed over: so an anchor not found where it can be means the walk
 * cannot tell it read everything, and says so. A walk from the oldest end would be moved by the daily pruning.
 */
async function walkOnce(person: Person): Promise<string[]> {
  const found: string[] = [];
  const seen = new Set<string>();
  let start = 0;
  let anchor: string | null = null;
  for (let page = 0; page < RESEARCH_PAGES; page += 1) {
    const reply = repliesFor(await redisPipeline([["LRANGE", RESPONSES_KEY, start, start + RESEARCH_PAGE - 1]]), 1);
    const items = reply ? stringList(reply[0]) : null;
    if (!items || items.length > RESEARCH_PAGE) throw new UnknownReplyError("a page of the creator research answers");
    let from = 0;
    if (anchor !== null) {
      const at = items.indexOf(anchor);
      if (at < 0) throw new ListMoved();
      from = at + 1;
    }
    for (let i = from; i < items.length; i += 1) {
      const entry = items[i];
      if (!isTheirs(entry, person) || seen.has(entry)) continue;
      seen.add(entry);
      found.push(entry);
    }
    // Only a page that reached the oldest end comes back short.
    if (items.length < RESEARCH_PAGE) return found;
    anchor = items[items.length - 1];
    start += items.length - 1;
  }
  throw new UnknownReplyError("the creator research answers (longer than one walk reads)");
}

/**
 * Every answer kept under the address or the account's mark, exactly as stored, newest first, from one whole walk of the list. A page not
 * read in its exact shape, an answer that cannot be read, a list longer than the walk's ceiling, or a list that moved
 * under every try throws UnknownReplyError; an empty list (no key) is confirmed absence.
 */
async function answersOf(person: Person): Promise<string[]> {
  if (!isRedisConfigured()) throw new UnknownReplyError("the creator research answers (no database)");
  for (let walk = 0; walk < WALK_TRIES; walk += 1) {
    try {
      return await walkOnce(person);
    } catch (error) {
      if (!(error instanceof ListMoved)) throw error;
    }
  }
  throw new UnknownReplyError("the creator research answers (the list moved under every walk)");
}

/**
 * The person's copy of what they sent to the research form: each answer as it was kept, newest first. Unknown
 * throws (UnknownReplyError), never an empty copy; an address with nothing kept gets [].
 */
export async function researchCopyPerson(email: string): Promise<ResearchAnswerCopy[]> {
  const person = await personOf(email);
  return (await answersOf(person)).map((entry) => JSON.parse(entry) as ResearchAnswerCopy);
}

/**
 * Deletes every research answer sent from the address or kept in a place reserved for its account (its name, email, country, link and answers), and returns
 * how many went. Done only when a whole walk of the list finds none of theirs left. A page or answer that cannot be
 * read throws UnknownReplyError before anything is removed; a removal whose receipt is not an exact count, or
 * answers still found after the last walk, throw ResearchForgetIncomplete with what was removed, never a finished
 * deletion. A receipt of 0 is an answer another job (the 24-month pruning) took first.
 */
export async function forgetResearchPerson(email: string): Promise<number> {
  const person = await personOf(email);
  // The mark first, read exactly (rule 24): without it confirmed, nothing is deleted, since an answer sent meanwhile
  // could outlive the deletion.
  // This deletion's own entry: a second one of the same address at the same moment adds its own, and each takes off
  // only its own, so neither opens the form while the other still walks, whichever ends first.
  const own = randomUUID();
  const unlifted = (error: unknown) => console.error("lifting the research deletion's mark failed", error);
  const lift = () => redisPipeline([["SREM", forgetMarkKey(person.address), own]]).then((replies) => {
    const gone = repliesFor(replies, 1)?.[0];
    if (gone !== 0 && gone !== 1) unlifted(new UnknownReplyError("the research deletion's mark lifted"));
  }, unlifted);
  const mark = await redisPipeline([["SADD", forgetMarkKey(person.address), own], ["EXPIRE", forgetMarkKey(person.address), FORGET_MARK_SECONDS]]).then((replies) => repliesFor(replies, 2)).catch((error: unknown) => error as Error);
  if (!Array.isArray(mark) || mark[0] !== 1 || mark[1] !== 1) {
    // Its entry may be there, and the mark with no end set: the entry is taken off and the end asked for again. Only when
    // neither is done, which the log says, does the form stay closed to the address, until its next deletion sets the end.
    const endless = (error: unknown) => console.error("the research deletion's mark may be left with no end: the form may stay closed to the address until its next deletion", error);
    await redisPipeline([["SREM", forgetMarkKey(person.address), own], ["EXPIRE", forgetMarkKey(person.address), FORGET_MARK_SECONDS]]).then((replies) => {
      if (repliesFor(replies, 2)?.some((reply) => reply !== 0 && reply !== 1) !== false) endless(new UnknownReplyError("the research deletion's mark taken off"));
    }, endless);
    throw mark instanceof Error ? mark : new UnknownReplyError("the research deletion's mark");
  }
  let removed = 0;
  for (let walk = 0; walk < FORGET_WALKS; walk += 1) {
    let found: string[];
    try {
      found = await answersOf(person);
    } catch (error) {
      if (removed === 0) throw error;
      throw new ResearchForgetIncomplete(removed, "the list could not be read again", error);
    }
    if (found.length === 0) {
      // Done: this deletion's entry goes, and the address may answer again once no other deletion's is left. A lift not
      // confirmed only keeps the form closed to the address until the mark ends, an hour after the last one began.
      await lift();
      return removed;
    }
    for (const entry of found) {
      let count: number | null = null;
      let cause: unknown;
      try {
        const reply = repliesFor(await redisPipeline([["LREM", RESPONSES_KEY, 0, entry]]), 1);
        count = reply ? countOf(reply[0]) : null;
      } catch (error) {
        cause = error;
      }
      if (count === null) throw new ResearchForgetIncomplete(removed, "a removal was not confirmed", cause);
      removed += count;
    }
  }
  throw new ResearchForgetIncomplete(removed, "answers were still found after the last walk");
}
