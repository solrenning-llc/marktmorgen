/**
 * The one thing kept about a person a store deleted (added 17 October 2026):
 * a one-way fingerprint of their address, so that store never emails them
 * again (CAN-SPAM's opt-out, the GDPR's objection to direct marketing) and
 * no import, API call or list from another platform puts them back.
 *
 *   nl:erased:<listId>   hash  fingerprint -> when they were deleted (seconds), and, when the person asked for it
 *                              themselves, "own:" + fingerprint -> when (seconds; ownErasureCommand)
 *
 * Kept under the store's list id (lib/contacts.ts), which every path that
 * emails a store's people already reads; deleting somebody gives a store
 * without a list one, so the fingerprint always has a place.
 *
 * The fingerprint is a SHA-256 of the store and the address, cut to 32
 * characters. It cannot be read back into an address; it can only answer
 * "is this address the one that was deleted?" when the address is typed
 * again. It holds nothing else: not their name, not what they bought, not
 * who on the team deleted them. Beside it, a person who asked for their own
 * deletion has the same fingerprint noted as theirs ("own:"), because a
 * team's deletion keeps their purchases and theirs does not
 * (lib/person-erasure.ts): an order paid before it and still owed is then
 * not handed over to them (lib/paypal-delivery.ts).
 *
 * Only the person can lift it, by giving their own yes again: asking for
 * something free and confirming by the emailed link, or ticking the box to
 * hear from the creator when they buy (lib/contacts.ts upsertContact). A
 * creator's import never does.
 */
import { createHash } from "node:crypto";
import { normaliseEmail } from "@/lib/auth";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { UnknownReplyError, replyList, repliesFor } from "@/lib/redis-reply";

type Command = (string | number)[];

/** The store's hash of deleted people's prints, for a script that checks them where it writes (lib/store-readings.ts, lib/calendar-sync.ts). */
export const suppressedKey = (listId: string) => `nl:erased:${listId}`;

/** The fingerprint of one address for one store. */
export function suppressionPrint(listId: string, email: string): string {
  return createHash("sha256").update(`nimbus-erased:${listId}:${normaliseEmail(email)}`).digest("hex").slice(0, 32);
}

/**
 * Writes a print with the second on Redis's own clock (TIME), in one step: KEYS[1] the store's prints, ARGV[1] the
 * print. Answers HSET's reply. A script that checks a print against TIME (lib/lesson-notes.ts NOTE_SAVE) then compares
 * two times from one clock, never an erasing instance's wall clock with Redis's (Claude 6's N2b on #3031, comment
 * 6732128148). Billed 1 + 2; lib/redis-memory.ts runs it the same way.
 */
export const ERASED_PRINT = `-- marktmorgen:erased-print:v1
local now = redis.call('TIME')
return redis.call('HSET', KEYS[1], ARGV[1], now[1])`;

/**
 * Notes that this address was deleted from this store, when Redis's clock says (ERASED_PRINT). A test may give the
 * second itself, which is then written as given.
 */
export function suppressCommand(listId: string, email: string, nowSeconds?: number): Command {
  if (nowSeconds !== undefined) return ["HSET", suppressedKey(listId), suppressionPrint(listId, email), nowSeconds];
  return ["EVAL", ERASED_PRINT, 1, suppressedKey(listId), suppressionPrint(listId, email)];
}

/** A command that answers when this address was deleted from this store (seconds), or nil. */
export function suppressedAtCommand(listId: string, email: string): Command {
  return ["HGET", suppressedKey(listId), suppressionPrint(listId, email)];
}

/**
 * Whether this address was deleted from this store within the last ARGV[2] seconds, on Redis's own clock (TIME), in
 * one step: 1 when it was, 0 when it never was or longer ago, -1 when its mark is not whole seconds. The mark is
 * written on that same clock (ERASED_PRINT), so the two times are never one instance's wall clock against Redis's
 * (Claude 1 cloud's LEVE on #2576). Billed 1 + 2; lib/redis-memory.ts runs it the same way.
 */
export const ERASED_WITHIN = `-- marktmorgen:erased-within:v1
local at = redis.call('HGET', KEYS[1], ARGV[1])
if not at then return 0 end
if not string.match(at, '^%d+$') then return -1 end
local now = tonumber(redis.call('TIME')[1])
if tonumber(at) >= now - tonumber(ARGV[2]) then return 1 end
return 0`;

/** Whether this address was deleted from this store within the last `seconds`, on Redis's clock (ERASED_WITHIN). */
export function erasedWithinCommand(listId: string, email: string, seconds: number): Command {
  return ["EVAL", ERASED_WITHIN, 1, suppressedKey(listId), suppressionPrint(listId, email), seconds];
}


/** The field beside a deleted person's fingerprint that says they asked for the deletion themselves. */
export function ownErasureField(listId: string, email: string): string {
  return `own:${suppressionPrint(listId, email)}`;
}

/**
 * Notes that this address's deletion from this store was asked for by the person themselves (lib/person-erasure.ts,
 * written with the fingerprint, before anything is deleted). HSET: answers 1, or 0 for one noted before.
 */
export function ownErasureCommand(listId: string, email: string, nowSeconds = Math.floor(Date.now() / 1000)): Command {
  return ["HSET", suppressedKey(listId), ownErasureField(listId, email), nowSeconds];
}

/** Lifts it, and the note that it was their own: the person's own yes, given again. */
export function liftCommand(listId: string, email: string): Command {
  return ["HDEL", suppressedKey(listId), suppressionPrint(listId, email), ownErasureField(listId, email)];
}

/**
 * A command that answers 1 when this address was deleted from this store,
 * to put beside the reads a sending path already makes. A store with no
 * list has deleted nobody.
 */
export function suppressedCommand(listId: string | null | undefined, email: string): Command {
  return listId ? ["HEXISTS", suppressedKey(listId), suppressionPrint(listId, email)] : ["EXISTS", "nl:none"];
}

/**
 * Whether a reply to suppressedCommand says the address was deleted, read
 * only in its exact shape (sweep A6 F1, CX-123 rule 24): HEXISTS (and the
 * EXISTS of a store with no list) answers the integer 1 or 0. Anything else
 * (no reply, a pipeline cut short, text, another number) is unknown and
 * throws UnknownReplyError, never "not deleted": the caller then neither
 * writes the person back on a list nor emails them, as
 * lib/review-requests.ts reviewRecipientState already does.
 */
export function wasSuppressed(reply: unknown): boolean {
  if (reply === 1) return true;
  if (reply === 0) return false;
  throw new UnknownReplyError("the check of a deleted address");
}

/** Whether this address was deleted from this store. Throws UnknownReplyError when Redis's answer is not exactly one 0 or 1. */
export async function isSuppressed(listId: string | null | undefined, email: string): Promise<boolean> {
  if (!listId || !isRedisConfigured()) return false;
  const replies = repliesFor(await redisPipeline([suppressedCommand(listId, email)]), 1);
  if (!replies) throw new UnknownReplyError("the check of a deleted address");
  return wasSuppressed(replies[0]);
}

/** One command whose answer has, for each address in order, a value when it was deleted from this store and null when not. */
export function suppressedAmongCommand(listId: string, emails: string[]): Command {
  return ["HMGET", suppressedKey(listId), ...emails.map((e) => suppressionPrint(listId, e))];
}

/**
 * A reply to suppressedAmongCommand, read only when it is whole: a list of
 * exactly one entry for each address, each nothing (not deleted), text or a
 * number (deleted). Anything else throws UnknownReplyError, so a print where
 * nothing came back is never read as "not deleted" (Codex E on #2111): the
 * caller fails closed.
 */
export function wholeErasedReply(reply: unknown, addresses: number): (string | number | null)[] {
  // Read from the reply's own slots (lib/redis-reply.ts): a hole, an inherited
  // or a getter slot is not an answer, where Array#every would skip a hole.
  const slots = repliesFor(reply, addresses);
  if (!slots || !slots.every((v) => v === null || typeof v === "string" || typeof v === "number")) {
    throw new UnknownReplyError("the store's deleted people");
  }
  return slots as (string | number | null)[];
}

/**
 * A copy kept only when nobody it names was deleted from the store, in one
 * step with the write (review of #2111): KEYS[1] the copy, KEYS[2] the
 * store's prints; ARGV[1] the copy, ARGV[2] its seconds, ARGV[3..] the prints
 * of who it names (at least one). One HMGET; any found: the copy goes and
 * their places (1 for ARGV[3]) are answered; otherwise SET, and an empty
 * list. Billed 1 + 2. Used for the readings (lib/store-readings.ts,
 * READING_COPY) and the memberships' cache (lib/membership-numbers.ts);
 * lib/redis-memory.ts runs it the same way.
 */
export const KEEP_UNLESS_ERASED = `-- marktmorgen:reading-copy:v1
local found = redis.call("HMGET", KEYS[2], unpack(ARGV, 3))
local gone = {}
for i = 1, #found do
  if found[i] then gone[#gone + 1] = i end
end
if #gone > 0 then
  redis.call("DEL", KEYS[1])
  return gone
end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[2])
return gone`;

/**
 * Keeps `text` at `key` for `seconds` unless one of `emails` (at least one)
 * was deleted from the store, in one step (KEEP_UNLESS_ERASED): returns who
 * was found, and then nothing is kept. Throws when the step cannot run or its
 * reply is not a list of places among them: the caller keeps nothing.
 */
export async function keepUnlessErased(key: string, listId: string, text: string, seconds: number, emails: string[]): Promise<Set<string>> {
  const names = [...new Set(emails)];
  if (!names.length) throw new Error("nobody to look up");
  const replies = repliesFor(await redisPipeline([["EVAL", KEEP_UNLESS_ERASED, 2, key, suppressedKey(listId), text, seconds, ...names.map((e) => suppressionPrint(listId, e))]]), 1);
  // Each place read from the list's own slots: a hole is not a place (Array#every would skip it).
  const places = replies ? replyList(replies[0]) : null;
  if (!places || !places.every((i) => Number.isSafeInteger(i) && (i as number) >= 1 && (i as number) <= names.length)) {
    throw new UnknownReplyError("the check of a copy where it is kept");
  }
  return new Set((places as number[]).map((i) => names[i - 1]));
}

/** Which of these addresses were deleted from this store, in one command. Throws when the reply is not whole (wholeErasedReply). */
export async function suppressedAmong(listId: string | null | undefined, emails: string[]): Promise<Set<string>> {
  const out = new Set<string>();
  if (!listId || !emails.length || !isRedisConfigured()) return out;
  const replies = repliesFor(await redisPipeline([suppressedAmongCommand(listId, emails)]), 1);
  if (!replies) throw new UnknownReplyError("the store's deleted people");
  const list = wholeErasedReply(replies[0], emails.length);
  emails.forEach((email, i) => {
    if (list[i] !== null) out.add(email);
  });
  return out;
}

/**
 * How long a deletion of a person may still be running after its first step, its print: what a member of the community
 * wrote that close to one is not written (lib/community-chat.ts, lib/community-dm.ts). The same figure as a waitlist
 * sign-up's (lib/waitlist.ts ERASURE_SECONDS), longer than any function may run (800 s at most on Vercel).
 */
export const DELETION_RUN_SECONDS = 15 * 60;

/**
 * Whose deletion a message is written against: the store's list, its members' addresses and how long the request has run
 * (lib/erasure-fence.ts); less than none for somebody who bought since (boughtSince there), whose deletion counts only
 * from the purchase on.
 */
export type MembersFence = { listId: string; emails: string[]; ranSeconds: number };

/**
 * The one person a course keeps something of, as its scripts ask for them (lib/lesson-comments.ts, lib/quiz.ts,
 * lib/course-finish.ts): the prints' key, their print, and for how long a deletion of theirs still counts.
 */
export const fencedBy = (fence: MembersFence) => ({
  key: suppressedKey(fence.listId),
  print: suppressionPrint(fence.listId, fence.emails[0]),
  seconds: Math.max(0, DELETION_RUN_SECONDS + Math.ceil(fence.ranSeconds)),
});

/**
 * Whether the one person a fence names was deleted from the store while the request ran or just before it, so what it
 * writes could land behind the deletion. A deletion that is over is not one: the print stays for good, so that the
 * store never emails them again, and somebody who bought again since is a student or a member like any other. A print
 * that does not read is unknown and thrown.
 */
export async function justErased(fence: MembersFence): Promise<boolean> {
  const { seconds } = fencedBy(fence);
  const reply = repliesFor(await redisPipeline([erasedWithinCommand(fence.listId, fence.emails[0], seconds)]), 1)?.[0];
  if (reply === 1) return true;
  if (reply === 0) return false;
  throw new UnknownReplyError("whether an address was just deleted");
}

/**
 * Adds a member to a set a course keeps of a student (the lessons they marked done, lib/learn.ts; those they passed,
 * lib/quiz.ts), only while they were not deleted from the store in the last ARGV[3] seconds, in one step with the
 * write (#4435): a request let in before the deletion never puts back what it took. KEYS[1] the set, KEYS[2] the
 * store's prints; ARGV[1] the member, ARGV[2] the student's print. Answers SADD's 1 or 0, -1 for a deletion that
 * recent and -2 for a print that is not whole seconds: nothing written. Billed 1 + 2, and 1 more (TIME) for a student
 * who has a print; lib/redis-memory.ts runs it the same way.
 */
export const ADD_UNLESS_ERASED = `-- marktmorgen:add-unless-erased:v1
local at = redis.call("HGET", KEYS[2], ARGV[2])
if at then
  if not string.match(at, "^%d+$") then return -2 end
  if tonumber(at) >= tonumber(redis.call("TIME")[1]) - tonumber(ARGV[3]) then return -1 end
end
return redis.call("SADD", KEYS[1], ARGV[1])`;

/**
 * Adds it (ADD_UNLESS_ERASED), or with no fence a plain SADD: "added", "there" when it was already, "erased" when the
 * student was just deleted, and "unread" when whether they were does not read; nothing was written on either, so the
 * caller gives back the room it took (and throws the second). Any other reply is unknown and thrown
 * (CX-123 rule 24).
 */
export async function addUnlessErased(key: string, member: string, fence: MembersFence | null): Promise<"added" | "there" | "erased" | "unread"> {
  const gate = fence && fencedBy(fence);
  const command: Command = gate ? ["EVAL", ADD_UNLESS_ERASED, 2, key, gate.key, member, gate.print, gate.seconds] : ["SADD", key, member];
  const reply = repliesFor(await redisPipeline([command]), 1)?.[0];
  if (reply === 1) return "added";
  if (reply === 0) return "there";
  if (gate && reply === -1) return "erased";
  if (gate && reply === -2) return "unread";
  throw new UnknownReplyError("whether something of a student was kept");
}

/**
 * Keeps one record about a person for a while, only while they were not deleted from the store in the last ARGV[4]
 * seconds, in one step with the write (#4470, #4478): what a request let in before the deletion read is never written
 * back behind it. KEYS[1] the record, KEYS[2] the store's prints, and KEYS[3], when there is one, the set a deletion
 * finds the record by, written first; ARGV[1] the record, ARGV[2] its seconds, ARGV[3] the person's print and ARGV[5]
 * what the set keeps of it. Answers 1, -1 for a deletion that recent and -2 for a print that is not whole seconds:
 * nothing written. Billed 1 + 2, 2 more with a set, and 1 more (TIME) for a person who has a print;
 * lib/redis-memory.ts runs it the same way.
 */
export const KEEP_UNLESS_JUST_ERASED = `-- marktmorgen:keep-unless-just-erased:v1
local at = redis.call("HGET", KEYS[2], ARGV[3])
if at then
  if not string.match(at, "^%d+$") then return -2 end
  if tonumber(at) >= tonumber(redis.call("TIME")[1]) - tonumber(ARGV[4]) then return -1 end
end
if KEYS[3] then
  redis.call("SADD", KEYS[3], ARGV[5])
  redis.call("EXPIRE", KEYS[3], ARGV[2])
end
redis.call("SET", KEYS[1], ARGV[1], "EX", ARGV[2])
return 1`;

/**
 * Keeps `text` at `key` for `seconds` (KEEP_UNLESS_JUST_ERASED), found again by `index` when given: false when the one
 * person the fence names was just deleted, and then nothing is kept. Any other reply is unknown and thrown
 * (CX-123 rule 24).
 */
export async function keepUnlessJustErased(fence: MembersFence, key: string, text: string, seconds: number, index?: { key: string; member: string }): Promise<boolean> {
  const gate = fencedBy(fence);
  const keys = [key, gate.key, ...(index ? [index.key] : [])];
  const reply = repliesFor(await redisPipeline([["EVAL", KEEP_UNLESS_JUST_ERASED, keys.length, ...keys, text, seconds, gate.print, gate.seconds, ...(index ? [index.member] : [])]]), 1)?.[0];
  if (reply === 1) return true;
  if (reply === -1) return false;
  throw new UnknownReplyError("whether a person's record was kept");
}
