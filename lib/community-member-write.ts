/**
 * What a member says or does in a community, written only while every member it is about still has their record, in one
 * Redis step (#6058). Who is a member is asked when a request comes in, and the write comes later: one on its way when
 * the person's deletion finished was there again, for good, after the deletion was said to be done. The deletion takes
 * these once the record is gone (lib/community-erasure.ts), so whatever is written is written before it reads them.
 *
 * The creator has no record and needs none.
 */
import { CREATOR } from "@/lib/community";
import { membersKey } from "@/lib/community-push";
import { redisPipeline } from "@/lib/redis";
import { UnknownReplyError, repliesFor } from "@/lib/redis-reply";

/** The commands this writes with. */
const COMMANDS = new Set(["RPUSH", "LTRIM", "ZADD", "ZREMRANGEBYRANK", "HSET", "HSETNX", "EXPIREAT", "ZREM", "DEL"]);

/**
 * KEYS[1] the community's members, then every key the commands write. ARGV[1] how many members, then their keys; then
 * each command as its name, its key's place in KEYS, how many words follow the key, and those words. Everything is
 * checked before anything is written. Answers {0} when a member's record is gone and {-1} for a call it does not take,
 * nothing written; else {1, each reply}.
 */
export const MEMBER_WRITE = `-- marktmorgen:community-member-write:v1
local allowed = {RPUSH = 1, LTRIM = 1, ZADD = 1, ZREMRANGEBYRANK = 1, HSET = 1, HSETNX = 1, EXPIREAT = 1, ZREM = 1, DEL = 1}
local count = tonumber(ARGV[1])
if not count or count < 0 or count > 2 or #ARGV < count + 4 then return {-1} end
local calls, at = {}, count + 2
while at <= #ARGV do
  local key, words = KEYS[tonumber(ARGV[at + 1]) or 0], tonumber(ARGV[at + 2])
  if not allowed[ARGV[at]] or not key or key == KEYS[1] or not words or words < (ARGV[at] == 'DEL' and 0 or 1) or at + 2 + words > #ARGV then return {-1} end
  local call = {ARGV[at], key}
  for i = 1, words do call[i + 2] = ARGV[at + 2 + i] end
  calls[#calls + 1] = call
  at = at + 3 + words
end
for i = 1, count do
  if redis.call('HEXISTS', KEYS[1], ARGV[1 + i]) == 0 then return {0} end
end
local out = {1}
for i, call in ipairs(calls) do out[i + 1] = redis.call(unpack(call)) end
return out`;

/**
 * Writes `commands` while every one of `who` still has a member record; null when one does not, nothing written.
 * Answers their replies. Any other answer is unknown and thrown.
 */
export async function memberWrite(id: string, who: readonly string[], commands: readonly (string | number)[][]): Promise<unknown[] | null> {
  const members = [...new Set(who)].filter((one) => one !== CREATOR);
  const keys = [membersKey(id)];
  const words: (string | number)[] = [members.length, ...members];
  for (const [name, key, ...rest] of commands) {
    if (!COMMANDS.has(String(name))) throw new Error(`not a command a member's words are written with: ${name}`);
    if (!keys.includes(String(key))) keys.push(String(key));
    words.push(name, keys.indexOf(String(key)) + 1, rest.length, ...rest);
  }
  const reply = repliesFor(await redisPipeline([["EVAL", MEMBER_WRITE, keys.length, ...keys, ...words]]), 1)?.[0];
  if (Array.isArray(reply) && reply.length === 1 && reply[0] === 0) return null;
  if (!Array.isArray(reply) || reply[0] !== 1 || reply.length !== commands.length + 1) throw new UnknownReplyError("what a member wrote");
  return reply.slice(1);
}
