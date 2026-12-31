/**
 * The one thing kept about a person a store deleted (added 17 October 2026):
 * a one-way fingerprint of their address, so that store never emails them
 * again (CAN-SPAM's opt-out, the GDPR's objection to direct marketing) and
 * no import, API call or list from another platform puts them back.
 *
 *   nl:erased:<listId>   hash  fingerprint -> when they were deleted (seconds), and, when the person asked for it
 *                              themselves, "own:" + fingerprint -> when (seconds; ownErasureCommand); while a
 *                              deletion has something left to finish, "owed:" (the person's own) or "owed:team:" (the
 *                              team's) + fingerprint -> when (owedErasureCommand)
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
import { createHash, randomBytes } from "node:crypto";
import { normaliseEmail } from "@/lib/auth";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { dataBytes } from "@/lib/store-data-rules";
import { HDEL_IF_EQUAL, UnknownReplyError, replyList, repliesFor } from "@/lib/redis-reply";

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

/** Who began a deletion: the person, or the store's team, whose deletion leaves what the person bought elsewhere. */
type OwedBy = "person" | "team";
/** The field beside a deleted person's fingerprint that says that their deletion is not finished, one for each. */
const owedErasureField = (listId: string, email: string, by: OwedBy) => `owed:${by === "team" ? "team:" : ""}${suppressionPrint(listId, email)}`;

/**
 * Notes that this address's deletion from this store is not finished (#4601), before anything is deleted: what a new
 * deletion link is sent by (lib/erasure-request.ts) once the row on the list and the store in the library are gone. No
 * expiry, as what is left has none; let go only by a deletion that finished (owedErasureDoneCommand), and not by the
 * person's own yes, given again meanwhile. `mark` is that deletion's own (owedErasureMark), written over an earlier one's.
 * HSET: answers 1, or 0 for one noted before.
 */
export function owedErasureCommand(listId: string, email: string, by: OwedBy, mark: string): Command {
  return ["HSET", suppressedKey(listId), owedErasureField(listId, email, by), mark];
}

/** What a note takes of the store's data room, and the slot that it is counted in there (lib/store-data.ts). */
export const owedErasureBytes = (listId: string, email: string, by: OwedBy, mark: string): number => dataBytes([owedErasureField(listId, email, by), mark]);
export const OWED_SLOT = "er:owed";

/** What one deletion writes in its note: when it began (seconds), and 16 characters of its own, so no two are the same. */
export const owedErasureMark = (nowSeconds = Math.floor(Date.now() / 1000)): string => `${nowSeconds}:${randomBytes(8).toString("hex")}`;

/**
 * Lets a note go, once everything else is deleted, only while it holds the mark given (HDEL_IF_EQUAL): a deletion begun
 * since wrote its own over it, and may not finish (Gemini 4 Neon on #6072). Answers 1, or 0 when another's is there.
 */
export function owedErasureDoneCommand(listId: string, email: string, by: OwedBy, mark: string): Command {
  return ["EVAL", HDEL_IF_EQUAL, 1, suppressedKey(listId), owedErasureField(listId, email, by), mark];
}

/** All that is kept beside a deleted person's fingerprint: [it, that they asked for it themselves, their own deletion not finished, the team's]. */
export function erasedMarksCommand(listId: string, email: string): Command {
  return ["HMGET", suppressedKey(listId), suppressionPrint(listId, email), ownErasureField(listId, email), owedErasureField(listId, email, "person"), owedErasureField(listId, email, "team")];
}

/** Both notes: [the person's own, the team's], each null when there is none. */
export function owedErasureHeldCommand(listId: string, email: string): Command {
  return ["HMGET", suppressedKey(listId), owedErasureField(listId, email, "person"), owedErasureField(listId, email, "team")];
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
