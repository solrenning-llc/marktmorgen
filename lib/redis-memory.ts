import { createHash } from "node:crypto";
import { ASK_ERASE_BATCH } from "@/lib/erasure-rules";
import { PATH_BOARD_ROOM_BYTES, readPathBoard, pathBoardMember } from "@/lib/path-board-rules";
import { TAKE_SCRIPTS } from "@/lib/redis-memory-take";
const sha1ForContactImport = (value: string) => createHash("sha1").update(value).digest("hex");

/** lib/store-data.ts NOTES_TOTAL_FIELD: the room's one slot for every student's lesson notes (lib/lesson-notes.ts). */
const NOTES_TOTAL_FIELD = "ln#";
/**
 * A Redis that lives in memory, for testing the parts of this codebase whose
 * behaviour only shows up across several commands.
 *
 * Pure functions can be checked by calling them. What cannot be checked that
 * way is a flow: a first message becoming a request, the request being
 * accepted, a decline taking the messages with it and shutting the sender out.
 * Those live in the order of the writes, not in any one function, and the only
 * honest way to check them without two people and two inboxes is to run them
 * against something that behaves like the store they were written for.
 *
 * It implements only the commands this codebase actually uses, and it answers
 * in the shapes Upstash's REST API answers in — a flat array for ZREVRANGE
 * WITHSCORES, null for a missing ZSCORE, the integer 1 or 0 for SISMEMBER.
 * Anything not implemented throws by name rather than quietly returning null,
 * so a test can never pass because a command silently did nothing.
 *
 * This is not a Redis. It is a test double, kept beside the code it doubles so
 * that a command added to one is noticed as missing in the other.
 */

type Entry = string | string[] | Map<string, string> | Set<string> | HyperLogLog | { score: number; member: string }[];

/**
 * The keys, whose removal also takes their expiry away, as on Redis: a key deleted (DEL, GETDEL, an emptied hash, a
 * script's own delete) and made again later has no expiry until one is set. Before, the expiry outlived the key, so a
 * counter made again by INCR or DECRBY after a DEL inherited the old one here and had none on Redis: a test could not
 * see a key left with no expiry (Claude 7, Redis race hunt; lib/store-allowance.ts giveAllowance).
 */
class Keyspace extends Map<string, Entry> {
  constructor(private readonly ends: Map<string, number>) {
    super();
  }
  override delete(key: string): boolean {
    this.ends.delete(key);
    return super.delete(key);
  }
  override clear(): void {
    this.ends.clear();
    super.clear();
  }
}

/**
 * A sorted set's order, as Redis keeps it: by score, then members of the same score by their bytes (memcmp of UTF-8),
 * not by the locale's collation (which puts "C3|Z" after "c2|a"; Redis puts it first).
 */
const encoder = new TextEncoder();
/** A score times its weight, as ZUNIONSTORE / ZINTERSTORE weigh it: inf x 0 is 0 in Redis, never NaN. */
const weighed = (score: number, weight: number): number => {
  const product = score * weight;
  return Number.isNaN(product) ? 0 : product;
};
/**
 * Redis's zunionInterAggregate: SUM adds and turns NaN into 0; MIN / MAX keep the target unless the value is lesser /
 * greater (so a NaN value never wins).
 */
const aggregate = (how: string, target: number, value: number): number => {
  if (how === "MIN") return value < target ? value : target;
  if (how === "MAX") return value > target ? value : target;
  const sum = target + value;
  return Number.isNaN(sum) ? 0 : sum;
};
function zsetOrder(a: { score: number; member: string }, b: { score: number; member: string }): number {
  if (a.score !== b.score) return a.score - b.score;
  const left = encoder.encode(a.member);
  const right = encoder.encode(b.member);
  for (let i = 0; i < Math.min(left.length, right.length); i += 1) if (left[i] !== right[i]) return left[i] - right[i];
  return left.length - right.length;
}

/**
 * An EVAL's keys and arguments, after its key count, refused with Redis's own errors when the count is not one (a
 * negative or non-integer count, or more keys than arguments): such a call never reaches the script.
 */
function evalShape(args: string[]): { keys: string[]; argv: string[] } {
  const raw = args[0] ?? "";
  // As Redis reads a whole number: the plain way only, so "02", "-0" and "+2" are refused (Claude 2 on #3322), and
  // within 64 bits.
  if (!/^(0|-?[1-9][0-9]*)$/.test(raw) || BigInt(raw) > BigInt("9223372036854775807") || BigInt(raw) < BigInt("-9223372036854775808")) {
    throw new Error("ERR value is not an integer or out of range");
  }
  const count = Number(raw);
  if (count < 0) throw new Error("ERR Number of keys can't be negative");
  if (count > args.length - 1) throw new Error("ERR Number of keys can't be greater than number of args");
  return { keys: args.slice(1, 1 + count), argv: args.slice(1 + count) };
}

const REDIS_MAX = BigInt("9223372036854775807");
const REDIS_MIN = -REDIS_MAX - BigInt(1);

/** A whole number as Redis reads one for INCR and INCRBY: plain digits, no sign but "-", no "-0", no leading zero, in signed 64 bits; anything else is null. */
function redisInteger(text: string | undefined): bigint | null {
  if (text === undefined || !/^(0|-?[1-9][0-9]*)$/.test(text)) return null;
  const value = BigInt(text);
  return value > REDIS_MAX || value < REDIS_MIN ? null : value;
}

/**
 * The time of EXPIRE, PEXPIRE or EXPIREAT, read as Redis reads it: a plain whole number in signed 64 bits (issue #5930;
 * before, Number() took "060", "", " 60", "60.0", "+60" and "1e3", and "" deleted the key). expireAt reads it after the
 * options, as Redis does. A time it refuses leaves a key that is there as it was; a key already past its end has been
 * dropped before, as every command here does when it reads a key.
 */
function expireTime(text: string | undefined): number {
  const value = redisInteger(text);
  if (value === null) throw new Error("ERR value is not an integer or out of range");
  return Number(value);
}

/**
 * A number a script reads with tonumber() before passing it to a command, as lib/ sends it: plain decimal digits
 * (COUNT_ORDER's seconds and its 0 or 1, KEEP_AFFILIATE_SETTLED's instant and keep). Redis's Lua reads many more forms
 * (white space, signs, "1e3", hexadecimal, inf, nan) and writes the number back in a way that differs between Redis
 * versions; the stand-in does not imitate them. Any other text is refused loudly here, before the script writes
 * anything, so a test that sends one fails instead of passing on a reading Redis would not make. The number goes on as
 * Lua hands it on: "060" as "60" (review of #5933, A2).
 */
function scriptDigits(raw: string, script: string): number {
  if (!/^\d{1,15}$/.test(raw)) throw new Error(`MemoryRedis reads ${script}'s numbers only as plain decimal digits, as lib/ sends them, not ${JSON.stringify(raw)}`);
  return Number(raw);
}

/**
 * A HyperLogLog, kept as the set of what was added, so its count is exact. It is its own kind, not a Set: Redis keeps it
 * as a string, so TYPE says "string", every set and sorted-set command refuses it, PFADD and PFCOUNT refuse any other
 * kind, and the string reads see an opaque value that starts with "HYLL", as Redis's own bytes do (review of #5916, A1).
 */
class HyperLogLog {
  constructor(readonly seen: Set<string> = new Set<string>()) {}
  /**
   * What GET, STRLEN and the other string reads see: "HYLL" and a digest, never the members, which Redis's bytes do not
   * hold either. The members are written one by one in JSON before the digest, so no two different HyperLogLogs read
   * the same: an empty one and one holding only "" differ, as on Redis (review of #5916, N5).
   */
  text(): string {
    return "HYLL" + createHash("sha1").update(JSON.stringify([...this.seen].sort())).digest("hex");
  }
}

/** A value as the string commands read it: a HyperLogLog is a string in Redis. */
const asText = (held: Entry | undefined): Entry | undefined => (held instanceof HyperLogLog ? held.text() : held);

export class MemoryRedis {
  /** When a key stops existing, in ms since the epoch. */
  private until = new Map<string, number>();
  private data: Map<string, Entry> = new Keyspace(this.until);
  /**
   * The clock, so a test can move time rather than wait for it. A cooldown
   * measured in minutes is not a thing to sit through.
   */
  now = () => Date.now();

  /** Moves the clock forward, for a test that has to outlast an expiry. */
  advance(ms: number): void {
    const to = this.now() + ms;
    this.now = () => to;
  }

  /** Everything, thrown away. */
  clear(): void {
    this.data.clear();
    this.until.clear();
    this.now = () => Date.now();
  }

  /**
   * The one instant a command (or a script, which Redis runs as one) sees: the clock is read once per command, so a key
   * that is live when the command starts does not run out between two reads of it (review of #5907, N7).
   */
  private instant: number | null = null;

  /** The command's instant, read once when it started; every expiry and every script reads it, not the clock (review of #5916, A2). */
  private clock(): number {
    return this.instant ?? this.now();
  }

  /** Drops a key whose time is up, before anything reads it. */
  private live(key: string): void {
    const ends = this.until.get(key);
    if (ends !== undefined && this.clock() > ends) {
      this.data.delete(key);
      this.until.delete(key);
    }
  }

  /** For a test to look at what a flow left behind. */
  keys(): string[] {
    return [...this.data.keys()].sort();
  }

  // A key of another kind is refused, as Redis refuses it, and left as it is: before, the collection commands put a new
  // one in its place, which a pipeline that goes on after an error made visible (review of #5907, A1).
  private list(key: string): string[] {
    // A key whose time is up is gone before its kind is read, as Redis drops it, also when it is not the command's
    // first key (a PFCOUNT's second set, a script's list) (review of #5907, N3).
    this.live(key);
    const held = this.data.get(key);
    if (Array.isArray(held) && (held.length === 0 || typeof held[0] === "string")) return held as string[];
    if (held !== undefined) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
    const made: string[] = [];
    this.data.set(key, made);
    this.made.add(key);
    return made;
  }

  private hash(key: string): Map<string, string> {
    this.live(key);
    const held = this.data.get(key);
    if (held instanceof Map) return held;
    if (held !== undefined) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
    const made = new Map<string, string>();
    this.data.set(key, made);
    this.made.add(key);
    return made;
  }

  private set(key: string): Set<string> {
    this.live(key);
    const held = this.data.get(key);
    if (held instanceof Set) return held;
    if (held !== undefined) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
    const made = new Set<string>();
    this.data.set(key, made);
    this.made.add(key);
    return made;
  }

  /** A sorted set read without making it: a missing key stays missing (EXISTS 0), as a read leaves it in Redis. */
  private zsetSeen(key: string): { score: number; member: string }[] {
    this.live(key);
    const held = this.data.get(key);
    if (held === undefined) return [];
    // A plain set is a source ZUNIONSTORE and ZINTERSTORE take, each member with score 1, as Redis does (review of
    // #5907, N4); a key of any other kind is refused, a HyperLogLog included (review of #5907, N8), which is not a Set.
    if (held instanceof Set) return [...held].map((member) => ({ score: 1, member }));
    if (Array.isArray(held) && (held.length === 0 || typeof held[0] === "object")) return held as { score: number; member: string }[];
    throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
  }

  /**
   * A HyperLogLog for PFADD and PFCOUNT. Missing: made for PFADD (`make`), an empty one read without making a key for
   * PFCOUNT. A string that is not one is refused with Redis's own words, any other kind with WRONGTYPE (review of #5916, A1).
   */
  private hll(key: string, make: boolean): HyperLogLog {
    this.live(key);
    const held = this.data.get(key);
    if (held instanceof HyperLogLog) return held;
    if (typeof held === "string") throw new Error("WRONGTYPE Key is not a valid HyperLogLog string value.");
    if (held !== undefined) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
    const made = new HyperLogLog();
    if (make) this.data.set(key, made);
    return made;
  }

  private zset(key: string): { score: number; member: string }[] {
    this.live(key);
    const held = this.data.get(key);
    if (Array.isArray(held) && (held.length === 0 || typeof held[0] === "object")) {
      return held as { score: number; member: string }[];
    }
    if (held !== undefined) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
    const made: { score: number; member: string }[] = [];
    this.data.set(key, made);
    this.made.add(key);
    return made;
  }

  /** An empty hash, set, sorted set or list: Redis keeps none, so it is not there. */
  private static empty(held: unknown): boolean {
    return (held instanceof Map || held instanceof Set) ? held.size === 0 : Array.isArray(held) && held.length === 0;
  }

  /**
   * EXPIRE, PEXPIRE and EXPIREAT as Redis 7 answers them (redis.io/docs/latest/commands/expire): NX sets an expiry only
   * on a key that has none, XX only on one that has one, GT only when the new one is later (no expiry counts as never,
   * so never later) and LT only when it is earlier (so always, on a key with none); 0 and nothing changed otherwise. A
   * time already past deletes the key and answers 1. Before, every option was ignored and the expiry always moved, so a
   * fixed window kept with EXPIRE NX (lib/podcast-access.ts, lib/store-readings.ts, lib/calendar-sync.ts,
   * lib/plan-withdrawal.ts) slid forward on every use here, never on Redis (Claude 7, Redis race hunt).
   */
  private expireAt(key: string, time: string | undefined, ends: (value: number) => number, options: string[]): number {
    const flags = options.map((o) => o.toUpperCase());
    if (flags.some((f) => !["NX", "XX", "GT", "LT"].includes(f))) throw new Error("ERR Unsupported option " + options.join(" "));
    // An option given twice is taken, as Redis takes it: only NX with another refuses (review of #5933, N2 of Gemini).
    if (flags.includes("NX") && flags.some((f) => f !== "NX")) throw new Error("ERR NX and XX, GT or LT options at the same time are not compatible");
    if (flags.includes("GT") && flags.includes("LT")) throw new Error("ERR GT and LT options at the same time are not compatible");
    // The options first, then the time, as Redis reads them (review of #5933, A1).
    const at = ends(expireTime(time));
    if (!this.data.has(key)) return 0;
    const current = this.until.get(key);
    if (flags.includes("NX") && current !== undefined) return 0;
    if (flags.includes("XX") && current === undefined) return 0;
    if (flags.includes("GT") && (current === undefined || at <= current)) return 0;
    if (flags.includes("LT") && current !== undefined && at >= current) return 0;
    if (at <= this.clock()) {
      this.data.delete(key);
      this.until.delete(key);
      return 1;
    }
    this.until.set(key, at);
    return 1;
  }

  /** The sources of a Z*STORE with their weights, the smallest set first, as Redis takes them: where an infinity times 0 is not a number, the order tells. */
  private bySize(sources: string[], weights: number[]): [source: string, weight: number][] {
    for (const one of sources) this.live(one);
    const sized = sources.map((one, i) => ({ one, weight: weights[i], size: this.zsetSeen(one).length }));
    return sized.sort((a, b) => a.size - b.size).map(({ one, weight }) => [one, weight]);
  }

  /** ZUNIONSTORE / ZINTERSTORE's WEIGHTS: one number a source, 1 each when not given; anything else is Redis's error. */
  private weights(flags: string[], args: string[], howMany: number): number[] {
    const at = flags.indexOf("WEIGHTS");
    if (at < 0) return Array.from({ length: howMany }, () => 1);
    const given = args.slice(at + 1, at + 1 + howMany).map(Number);
    if (given.length !== howMany || !given.every(Number.isFinite)) throw new Error("ERR weight value is not a float");
    return given;
  }

  /** Keys whose empty collection a command made by reading or writing them, pruned after it (run). */
  private made = new Set<string>();

  /**
   * Redis keeps no empty list, hash, set or sorted set: reading one that is not there makes no key, and one whose
   * last member goes is deleted. After each command, its key and every key it made a collection for are dropped
   * when that collection is empty, so EXISTS, DEL, TYPE and SCAN answer as Redis does.
   */
  private pruneEmpty(key: string): void {
    for (const one of [key, ...this.made]) {
      const held = this.data.get(one);
      if ((Array.isArray(held) && held.length === 0) || ((held instanceof Map || held instanceof Set) && held.size === 0)) this.data.delete(one);
    }
    this.made.clear();
  }

  /** Runs one command, the way redisPipeline runs each of its own. */
  run(command: (string | number)[]): unknown {
    const outermost = this.instant === null;
    if (outermost) this.instant = this.now();
    try {
      return this.runCommand(command);
    } finally {
      this.pruneEmpty(String(command[1] ?? ""));
      if (outermost) this.instant = null;
    }
  }

  private runCommand(command: (string | number)[]): unknown {
    const [rawName, ...rest] = command;
    const name = String(rawName).toUpperCase();
    const key = String(rest[0] ?? "");
    const args = rest.slice(1).map(String);
    // Redis checks command arity before looking up or changing any key.
    const minimum = name === "HSET" || name === "ZADD" ? 4
      : name === "DEL" || name === "MGET" ? 2
      : ["HDEL", "SADD", "SREM", "ZREM", "LPUSH", "RPUSH", "HMGET", "ZMSCORE"].includes(name) ? 3 : 0;
    // INCR and DECR take exactly a key, INCRBY and DECRBY a key and an amount (review of #5900, held to Redis 7).
    // HINCRBY takes exactly a key, a field and an amount (issue #5903, held to Redis 7), and HSETNX a key, a field and a
    // value (issue #5918, item 6: without one, it kept the field undefined).
    const exact = name === "INCR" || name === "DECR" ? 2 : name === "INCRBY" || name === "DECRBY" ? 3 : name === "HINCRBY" || name === "HSETNX" ? 4 : 0;
    if (command.length < minimum || (name === "HSET" && command.length % 2 !== 0) || (exact > 0 && command.length !== exact)) {
      throw new Error(`ERR wrong number of arguments for '${name.toLowerCase()}' command`);
    }
    if (name === "ZADD") {
      let firstPair = 0;
      while (["NX", "XX", "GT", "LT", "CH", "INCR"].includes(args[firstPair]?.toUpperCase())) firstPair += 1;
      if ((args.length - firstPair) === 0 || (args.length - firstPair) % 2 !== 0) throw new Error("ERR syntax error");
    }
    // A sorted set's two bounds (review of #5995, N4 of GPT-6.1 Terra): one left out was read as an empty one, 0, so
    // ZREMRANGEBYSCORE k -inf removed members where Redis refuses it.
    const twoBounds = name === "ZCOUNT" || name === "ZREMRANGEBYSCORE";
    if (twoBounds ? command.length !== 4 : (name === "ZRANGEBYSCORE" || name === "ZREVRANGEBYSCORE") && command.length < 4) {
      throw new Error(`ERR wrong number of arguments for '${name.toLowerCase()}' command`);
    }
    this.live(key);

    switch (name) {
      case "GETRANGE": {
        if (args.length !== 2 || !args.every(value => /^-?\d+$/.test(value) && Number.isSafeInteger(Number(value)))) throw new Error("invalid GETRANGE range");
        const held = asText(this.data.get(key));
        if (held === undefined) return "";
        if (typeof held !== "string") throw new Error("WRONGTYPE");
        const bytes = new TextEncoder().encode(held);
        const edge = (raw: string) => Number(raw) < 0 ? bytes.length + Number(raw) : Number(raw);
        const from = Math.max(0, edge(args[0])), to = Math.min(bytes.length - 1, edge(args[1]));
        return to < from ? "" : new TextDecoder().decode(bytes.slice(from, to + 1));
      }
      case "EVAL": {
        if (key.startsWith("-- marktmorgen:contact-import:v1\n")) {
          if (args[0] !== "4" || args.length <= 5 || (args.length - 5) % 6 !== 0) throw new Error("invalid contact import");
          const [, contacts, erased, agreed, unsub, ...rows] = args;
          for (const [i, path] of [contacts, erased, agreed, unsub].entries()) {
            const type = this.run(["TYPE", path]);
            if (type !== "none" && type !== (i < 2 ? "hash" : "string")) throw new Error("invalid contact import type");
          }
          for (const path of [agreed, unsub]) {
            const n = this.run(["GET", path]);
            if (n !== null && (typeof n !== "string" || !/^\d+$/.test(n) || !Number.isSafeInteger(Number(n)) || Number(n) > Number.MAX_SAFE_INTEGER - rows.length / 6)) throw new Error("invalid contact import count");
          }
          for (let i = 0; i < rows.length; i += 6) {
            if (!["0", "1"].includes(rows[i + 4]) || !["0", "1"].includes(rows[i + 5])) throw new Error("invalid contact import flags");
          }
          const out: number[] = [];
          let joined = 0, left = 0;
          for (let i = 0; i < rows.length; i += 6) {
            const [email, print, was, value, add, stop] = rows.slice(i, i + 6);
            if (this.run(["HEXISTS", erased, print]) === 1) { out.push(-1); continue; }
            const current = this.run(["HGET", contacts, email]);
            // The stand-in's SHA-1 is provided by Node, exactly as redis.sha1hex.
            const seen = typeof current === "string" ? sha1ForContactImport(current) : "";
            if (seen !== was) { out.push(0); continue; }
            this.run(["HSET", contacts, email, value]);
            joined += Number(add); left += Number(stop); out.push(1);
          }
          if (joined) this.run(["INCRBY", agreed, joined]);
          if (left) this.run(["INCRBY", unsub, left]);
          return out;
        }
        // lib/email-polls.ts POLL_VOTE: a vote and the poll's end in one step, the vote undone when its end did not set.
        if (key.startsWith("-- marktmorgen:email-poll-vote:v1\n") && args[0] === "1" && args.length === 5) {
          const [, hash, field, option, until] = args;
          if (option === "") {
            const n = this.run(["HDEL", hash, field]);
            return [n, this.run(["EXPIREAT", hash, until])];
          }
          const existed = this.run(["EXISTS", hash]);
          const before = this.run(["HGET", hash, field]);
          const n = this.run(["HSET", hash, field, option]);
          // The script calls EXPIREAT under pcall: an error is an end not set, undone the same way.
          let e: unknown;
          try {
            e = this.run(["EXPIREAT", hash, until]);
          } catch {
            e = 0;
          }
          if (e !== 1) {
            if (existed === 0) this.run(["DEL", hash]);
            else if (typeof before === "string") this.run(["HSET", hash, field, before]);
            else this.run(["HDEL", hash, field]);
          }
          return [n, e];
        }
        // lib/assistant-reminder.ts FORGET_PERSON: a person's reminder sessions read, checked and deleted in one step.
        if (key.startsWith("-- marktmorgen:assist-reminder-forget:v1\n") && args[0] === "1" && args.length === 3) {
          const [, who, prefix] = args;
          // As Redis does: a list that is not there reads as none and deletes nothing (SMEMBERS here would leave an empty set).
          const members = this.run(["EXISTS", who]) === 1 ? (this.run(["SMEMBERS", who]) as string[]) : [];
          if (members.some((session) => !/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(session))) return [-1, members.length];
          let gone = 0;
          for (const session of members) gone += Number(this.run(["DEL", prefix + session]));
          if (members.length) gone += Number(this.run(["DEL", who]));
          return [gone, members.length];
        }
        // lib/calendar-sync.ts KEEP_NEW_FEED_READING: a new feed's first reading, only while the settings still list it.
        if (key.startsWith("-- marktmorgen:calendar-new-feed-reading:v1\n") && args[0] === "3" && args.length === 8) {
          const [, cfg, busy, good, mark, value, cache, stale] = args;
          const held = this.run(["GET", cfg]);
          if (typeof held !== "string" || !held.includes(mark)) return 0;
          this.run(["SET", busy, value, "EX", cache]);
          this.run(["SET", good, value, "EX", stale]);
          return 1;
        }
        // lib/calendar-sync.ts: one config fence for the whole refresh, and only each claim's own release.
        if (key.startsWith("-- marktmorgen:calendar-readings-current:v1\n")) {
          const count = Number(args[0]);
          if (!Number.isSafeInteger(count) || count < 5 || (count - 1) % 4) throw new Error("MemoryRedis: unsupported calendar reading commit");
          const keys = args.slice(1, count + 1), argv = args.slice(count + 1);
          if (keys.length !== count || argv.length !== count + 2) throw new Error("MemoryRedis: unsupported calendar reading commit");
          const same = this.run(["GET", keys[0]]) === argv[0];
          let kept = same;
          for (let i = 0; i < (count - 1) / 4; i++) {
            const k = 1 + 4 * i, a = 3 + 4 * i;
            const mine = this.run(["GET", keys[k]]) === argv[a];
            if (!mine) kept = false;
            if (same && mine && argv[a + 1] === "good") {
              this.run(["SET", keys[k + 1], argv[a + 2], "EX", argv[1]]);
              this.run(["SET", keys[k + 2], argv[a + 2], "EX", argv[2]]);
              this.run(["DEL", keys[k + 3]]);
            } else if (same && mine && argv[a + 1] === "error") {
              this.run(["SET", keys[k + 3], argv[a + 2], "EX", argv[2]]);
              this.run(["SET", keys[k + 1], argv[a + 3], "EX", argv[1]]);
            }
            if (mine) this.run(["DEL", keys[k]]);
          }
          return kept ? 1 : 0;
        }
        // lib/chat-summary.ts KEEP_ADDRESS_IF_LIVE: a chat address written only while its store is live and not being
        // erased: a store with an id while its id key holds this very ref (argv[3]); a store from before ids (argv[2] its
        // statsId) only while its owner's record still carries that statsId.
        if (key.startsWith("-- marktmorgen:chat-address-live:v3\n")) {
          const n = Number(args[0]), keys = args.slice(1, 1 + n), argv = args.slice(1 + n);
          if (this.run(["HEXISTS", keys[1], argv[0]]) !== 0) return 0;
          if (!argv[2]) {
            if (this.run(["GET", keys[0]]) !== argv[3]) return 0;
          } else {
            const raw = this.run(["GET", keys[0]]);
            if (raw === null) return 0;
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -1;
            }
            if (!record || typeof record !== "object") return -1;
            if ((record as { statsId?: unknown }).statsId !== argv[2]) return 0;
          }
          return this.run(["SET", keys[2], argv[1]]);
        }
        // lib/community-chat.ts CHAT_SAY_IF_MEMBER: a member's room message, written only while their record is there.
        if (key.startsWith("-- marktmorgen:chat-say-if-member:v1\n") && args[0] === "2" && args.length === 7) {
          const [, members, room, who, number, message, past] = args;
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", members, who]) === 0) return -1;
          this.scriptCalls += 1;
          const added = this.run(["ZADD", room, number, message]);
          this.scriptCalls += 1;
          return [added, this.run(["ZREMRANGEBYRANK", room, 0, past])];
        }
        // lib/stats-notes.ts ADD_NOTE_IF_LIVE: a chart note and its list's expiry, only while the store is live and not
        // being erased (Codex L-20261119-1516, #5010 row 128); each inner call counted as Upstash bills it.
        if (key.startsWith("-- marktmorgen:stats-note-add-live:v1\n") && args[0] === "3" && args.length === 10) {
          const [, live, erasing, notes, field, statsId, ref, id, value, seconds] = args;
          const call = (command: (string | number)[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          if (call(["HGET", erasing, field]) !== null) return 0;
          if (statsId === "") {
            if (call(["GET", live]) !== ref) return 0;
          } else {
            const raw = call(["GET", live]);
            if (raw === null) return 0;
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -1;
            }
            if (!record || typeof record !== "object") return -1;
            if ((record as { statsId?: unknown }).statsId !== statsId) return 0;
          }
          call(["HSET", notes, id, value]);
          call(["EXPIRE", notes, seconds]);
          return 1;
        }
        // lib/live-fence.ts KEEP_IF_STORE_LIVE: a value kept with no expiry only while its store is live and not being
        // erased, by the rule above; each inner call counted as Upstash bills it.
        if (key.startsWith("-- marktmorgen:store-keep-live:v1\n") && args[0] === "3" && args.length === 8) {
          const [, live, erasing, target, field, value, statsId, ref] = args;
          const call = (command: (string | number)[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          if (call(["HGET", erasing, field]) !== null) return 0;
          if (statsId === "") {
            if (call(["GET", live]) !== ref) return 0;
          } else {
            const raw = call(["GET", live]);
            if (raw === null) return 0;
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -1;
            }
            if (!record || typeof record !== "object") return -1;
            if ((record as { statsId?: unknown }).statsId !== statsId) return 0;
          }
          call(["SET", target, value]);
          return 1;
        }
        // lib/discord-store.ts SAVE_SERVER_IF_LIVE: the connected server written only while its store is live and not
        // being erased, by the rule above; each inner call counted as Upstash bills it.
        if (key.startsWith("-- marktmorgen:discord-server-live:v1\n") && args[0] === "3" && args.length === 8) {
          const [, live, erasing, target, field, value, statsId, ref] = args;
          const call = (command: (string | number)[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          if (call(["HGET", erasing, field]) !== null) return 0;
          if (statsId === "") {
            if (call(["GET", live]) !== ref) return 0;
          } else {
            const raw = call(["GET", live]);
            if (raw === null) return 0;
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -1;
            }
            if (!record || typeof record !== "object") return -1;
            if ((record as { statsId?: unknown }).statsId !== statsId) return 0;
          }
          call(["SET", target, value]);
          return 1;
        }
        // lib/closed-store-data.ts CLOSING_UNHELD: what the walk deletes of what an id a live store may hold names,
        // only while no live store holds it, read in the same step.
        if (key.startsWith("-- marktmorgen:closing-unheld:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          const [kind, rawChecks, account, rawKnown] = argv;
          const checks = Number(rawChecks), known = Number(rawKnown);
          const members = argv.slice(4, 4 + known);
          const op = argv[4 + known];
          const changed = argv.slice(5 + known);
          const shape = (op === "DEL" && keys.length > checks) || (["SREM", "ZREM", "HDEL"].includes(op) && keys.length === checks + 1 && changed.length > 0);
          if (!shape) return -1;
          if (kind === "key") {
            if (this.run(["EXISTS", keys[0]]) === 1) return 0;
          } else if (kind === "address") {
            const holder = this.run(["GET", keys[0]]);
            if (typeof holder === "string" && holder !== "" && !holder.startsWith("released:")) return 0;
          } else if (kind === "account") {
            if (Number(this.run(["SCARD", keys[1]])) !== known) return -2;
            if (members.some((member) => Number(this.run(["SISMEMBER", keys[1], member])) !== 1)) return -2;
            let held = false;
            for (let i = 0; i < checks; i += 1) {
              if (i === 1) continue;
              const raw = this.run(["GET", keys[i]]);
              if (raw === null || raw === undefined) continue;
              let record: unknown;
              try {
                record = JSON.parse(String(raw));
              } catch {
                return -1;
              }
              if (!record || typeof record !== "object") return -1;
              if ((record as { stripeAccountId?: unknown }).stripeAccountId === account) held = true;
            }
            if (held) return 0;
          } else return -1;
          this.run(op === "DEL" ? ["DEL", ...keys.slice(checks)] : [op, keys[checks], ...changed]);
          return 1;
        }
        // lib/closed-store-data.ts CLOSING_FENCED: a closing store's deletes made only while the walk still holds the
        // store's lock, every change read before any is made.
        if (key.startsWith("-- marktmorgen:closing-fenced:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          const plan: { op: string; key: string; words: string[] }[] = [];
          for (let i = 1; i < argv.length; ) {
            const [op, rawAt, rawN] = argv.slice(i, i + 3);
            const at = Number(rawAt), n = Number(rawN);
            if (!Number.isInteger(at) || !Number.isInteger(n) || at < 2 || at > keys.length || n < 0 || i + 3 + n > argv.length) return -1;
            if (op === "DEL" ? n !== 0 : ["SREM", "ZREM", "HDEL"].includes(op) ? n < 1 : op === "SETEX" ? n !== 2 || !Number.isFinite(Number(argv[i + 4])) : op === "HSET" ? n !== 2 : true) return -1;
            plan.push({ op, key: keys[at - 1], words: argv.slice(i + 3, i + 3 + n) });
            i += 3 + n;
          }
          if (!plan.length) return -1;
          if (this.run(["GET", keys[0]]) !== argv[0]) return 0;
          for (const { op, key: target, words } of plan) {
            if (op === "DEL") this.run(["DEL", target]);
            else if (op === "SETEX") this.run(["SET", target, words[0], "EX", words[1]]);
            else if (op === "HSET") this.run(["HSET", target, words[0], words[1]]);
            else this.run([op, target, ...words]);
          }
          return 1;
        }
        // lib/path-atomic.ts FORGET_PATH_HELD: FORGET_PATH made only while a lock is still its holder's.
        if (key.startsWith("-- marktmorgen:path-forget-held:v1\n")) {
          if (args[0] !== "5" || args.length !== 9) return [-1, 0];
          const [, room, target, boardKey, mapKey, lock, month, sid, token] = args;
          if (this.run(["GET", lock]) !== token) return [-9, 0];
          return this.run(["EVAL", "-- marktmorgen:path-forget:v1\n", "4", room, target, boardKey, mapKey, month, sid]);
        }

        // lib/community-events.ts KEEP_RSVP_IF_NOT_ERASED: an RSVP is admitted only while its person is not erased.
        if (key.startsWith("-- marktmorgen:event-rsvp-add:v1\n") && args[0] === "2" && args.length === 6) {
          const [, list, erased, member, print, mark] = args;
          const call = (command: (string | number)[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          if (call(["HEXISTS", erased, print]) === 1) return [-1, 0];
          const added = call(["HSETNX", list, member, mark]);
          return [added, call(["HLEN", list])];
        }

        // lib/flow-runs.ts HOLD_LAYOUT_IF_LEASED: the same lease and run versions must still be live.
        if (key.startsWith("-- marktmorgen:flow-hold-layout-if-leased:v1\n") && args[0] === "5" && args.length === 17) {
          const [, lease, run, log, held, index, member, score, stamp, open, email, step, note, now, entry, heldMember, person] = args;
          const currentScore = this.run(["ZSCORE", lease, member]);
          if (currentScore === null || !sameNumber(currentScore, score) || String(this.run(["HGET", run, "updatedAt"]) ?? "") !== stamp) return 0;
          this.run(["HSET", run, "open", open, "email", email, "status", "held", "step", step, "note", note, "updatedAt", now]);
          this.run(["RPUSH", log, entry]);
          this.run(["ZADD", held, now, heldMember]);
          this.run(["ZADD", index, now, person]);
          this.run(["ZREM", lease, member]);
          return 1;
        }
        // lib/learning-paths.ts PATHS_SLOT_IF_HELD: the paths' slot set only while the save's lock is still its own.
        if (key.startsWith("-- marktmorgen:paths-slot-if-held:v1\n") && args[0] === "2" && args.length === 7) {
          const [, room, lock, limit, month, size, token] = args;
          if (this.run(["GET", lock]) !== token) return [2, 0];
          return this.storeData([room, limit, "2", month, "s", "paths", size]);
        }
        // lib/buyer-profile.ts ADD_RUN_NOTE: a run's note, only while the run holds its take at its exact score.
        if (key.startsWith("-- marktmorgen:person-run-note:v1\n") && args[0] === "3" && args.length === 10) {
          const [, notes, who, lease, id, json, seconds, member, score, person] = args;
          const held = this.run(["ZSCORE", lease, member]);
          if (held === null || !sameNumber(held, score)) return 3;
          this.run(["HSET", notes, id, json]);
          this.run(["EXPIRE", notes, seconds]);
          this.run(["SADD", who, person]);
          this.run(["EXPIRE", who, seconds]);
          return 1;
        }
        // lib/community-events.ts RELEASE_RSVP: a place deleted only while it holds this request's own mark.
        if (key.startsWith("-- marktmorgen:event-rsvp-release:v1\n") && args[0] === "1" && args.length === 4) {
          const [, list, member, mark] = args;
          return this.run(["HGET", list, member]) === mark ? this.run(["HDEL", list, member]) : 0;
        }
        // lib/flow-runs.ts CLAIM_IF_RUN, WAIT_IF_RUN, RETRY_IF_RUN and NOTE_IF_RUN: a run's writes only while the run is there.
        const genOk = (runK: string, want: string) => want === "*" || ((this.run(["HGET", runK, "gen"]) as string | null) ?? "") === want;
        // lib/flow-runs.ts LEASE_AND_GEN: a step's lease entry and its run's generation, in one command.
        if (key.startsWith("-- marktmorgen:flow-lease-gen:v1\n") && args[0] === "2" && args.length === 4) {
          const [, leaseK, runK, member] = args;
          const score = this.run(["ZSCORE", leaseK, member]);
          const gen = this.run(["EXISTS", runK]) === 1 ? this.run(["HGET", runK, "gen"]) : null;
          return [score ?? null, gen ?? null];
        }
        // CLAIM_IF_RUN: the lease held at the take's score, the run holding its address and its generation, then the
        // attempt; on 1 its event, the run and history kept again and its place in the list of runs renewed.
        if (key.startsWith("-- marktmorgen:flow-claim:v3\n") && args[0] === "4" && args.length === 13) {
          const [, runK, logK, listK, leaseK, member, score, open, attempted, gen, keep, person, now] = args;
          if (member !== "") {
            const held = this.run(["ZSCORE", leaseK, member]);
            if (held === null || held === undefined || !sameNumber(held, score)) return -1;
          }
          if (this.run(["HEXISTS", runK, "email"]) !== 1 || !genOk(runK, gen)) return -1;
          if (this.run(["HSETNX", runK, "open", open]) !== 1) return 0;
          this.run(["RPUSH", logK, attempted]);
          this.run(["EXPIRE", runK, keep]);
          this.run(["EXPIRE", logK, keep]);
          this.run(["ZADD", listK, now, person]);
          this.run(["ZREMRANGEBYSCORE", listK, 0, Number(now) - Number(keep)]);
          this.run(["EXPIRE", listK, keep]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:flow-wait:v3\n") && args[0] === "1" && args.length === 7) {
          const [, runK, step, now, gen, counted, other] = args;
          if (this.run(["EXISTS", runK]) !== 1 || !genOk(runK, gen)) return [-1];
          const n = this.run(["HINCRBY", runK, counted, 1]);
          const kept = (this.run(["HGET", runK, other]) as string | null) ?? "";
          const at = this.run(["HGET", runK, "waitAt"]);
          const found = typeof at === "string" ? /^(-?\d+):(\d+)$/.exec(at) : null;
          if (found && found[1] === step && Number(found[2]) > 0) return [n, kept, Number(found[2])];
          this.run(["HSET", runK, "waitAt", `${step}:${now}`]);
          return [n, kept, Number(now)];
        }
        // lib/flow-runs.ts PARK_IF_RUN: one SES park counted only while the run is there and is this run.
        if (key.startsWith("-- marktmorgen:flow-ses-park:v1\n") && args[0] === "1" && args.length === 5) {
          const [, runK, step, now, gen] = args;
          if (this.run(["EXISTS", runK]) !== 1 || !genOk(runK, gen)) return [-1];
          const parks = this.run(["HINCRBY", runK, "sesParks", 1]);
          this.run(["HDEL", runK, "waitAt"]);
          const at = this.run(["HGET", runK, "sesAt"]);
          const found = typeof at === "string" ? /^(-?\d+):(\d+)$/.exec(at) : null;
          if (found && found[1] === step && Number(found[2]) > 0 && Number(found[2]) <= Number(now)) return [parks, Number(found[2])];
          this.run(["HSET", runK, "sesAt", `${step}:${now}`]);
          return [parks, Number(now)];
        }
        // lib/flow-runs.ts RELEASE_IF_OPEN: the creator's choice on a held run, only over its exact open.
        if (key.startsWith("-- marktmorgen:flow-release-hold:v2\n") && ((args[0] === "4" && args.length === 14) || (args[0] === "5" && args.length === 17))) {
          const keyCount = Number(args[0]);
          const [, runK, logK, heldK, indexK] = args;
          const [open, resolved, kept, status, step, now, member, person, keep, due, nextMember] = args.slice(keyCount + 1);
          if (this.run(["HGET", runK, "open"]) !== open) return 0;
          this.run(["HDEL", runK, "open"]);
          this.run(["RPUSH", logK, resolved]);
          this.run(["LTRIM", logK, String(-Number(kept)), "-1"]);
          this.run(["HSET", runK, "status", status, "step", step, "note", "", "updatedAt", now]);
          this.run(["ZREM", heldK, member]);
          this.run(["ZADD", indexK, now, person]);
          this.run(["EXPIRE", runK, keep]);
          this.run(["EXPIRE", logK, keep]);
          if (keyCount === 5) this.run(["ZADD", args[5], due, nextMember]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:flow-retry:v1\n") && args[0] === "1" && args.length === 3) {
          const [, runK, by] = args;
          if (this.run(["EXISTS", runK]) !== 1) return -1;
          return this.run(["HINCRBY", runK, "retries", by]);
        }
        if (key.startsWith("-- marktmorgen:flow-note:v2\n") && args[0] === "3" && args.length === 12) {
          const [, runK, logK, indexK, noted, email, status, step, at, person, keep, gen] = args;
          if (this.run(["EXISTS", runK]) !== 1 || !genOk(runK, gen)) return 0;
          this.run(["RPUSH", logK, noted]);
          this.run(["HSET", runK, "email", email, "status", status, "step", step, "note", "", "updatedAt", at]);
          this.run(["ZADD", indexK, at, person]);
          if (keep !== "") {
            this.run(["EXPIRE", runK, keep]);
            this.run(["EXPIRE", logK, keep]);
          }
          return 1;
        }
        // lib/flow-runs.ts SETTLE_IF_OPEN: a workflow step's outcome written only while its run still holds an open attempt.
        if (key.startsWith("-- marktmorgen:flow-settle:v2\n") && args[0] === "4" && args.length === 17) {
          const [, runK, logK, heldK, indexK, mode, pushed, email, status, step, note, at, member, person, keep, gen, wantOpen] = args;
          // EXISTS first: this model's HEXISTS makes an empty hash of a missing key, which Redis never does.
          if (this.run(["EXISTS", runK]) !== 1 || this.run(["HEXISTS", runK, "open"]) !== 1) return 0;
          if (!genOk(runK, gen) || (wantOpen !== "*" && this.run(["HGET", runK, "open"]) !== wantOpen)) return 0;
          if (mode === "uncertain") {
            this.run(["RPUSH", logK, pushed]);
            this.run(["HSET", runK, "email", email, "status", status, "step", step, "note", note, "updatedAt", at]);
            this.run(["ZADD", heldK, at, member]);
            this.run(["ZADD", indexK, at, person]);
            if (keep !== "") {
              this.run(["EXPIRE", runK, keep]);
              this.run(["EXPIRE", logK, keep]);
            }
            return 1;
          }
          this.run(["HDEL", runK, "open"]);
          if (mode === "deferred") this.run(["LREM", logK, "-1", pushed]);
          else this.run(["RPUSH", logK, pushed]);
          this.run(["HSET", runK, "email", email, "status", status, "step", step, "note", note, "updatedAt", at]);
          this.run(["ZADD", indexK, at, person]);
          if (keep !== "") {
            this.run(["EXPIRE", runK, keep]);
            this.run(["EXPIRE", logK, keep]);
          }
          return 1;
        }
        // lib/traffic-reset.ts RESET_SCRIPT: under the caller's own lock token only, the record first, then the people
        // lowered by the delta, with the live room's parts as they are now; nothing written on a lost lock or a count or
        // a room read otherwise.
        if (key.startsWith("-- marktmorgen:traffic-reset:v2\n") && args[0] === "4" && args.length === 11) {
          const [, visits, log, lock, room, before, delta, entry, token, keep, keepSeconds] = args;
          if (this.run(["GET", lock]) !== token) return [-2];
          const held = this.run(["GET", visits]);
          const current = held === null ? "0" : held;
          if (typeof current !== "string" || !/^\d+$/.test(current)) return [-3];
          const roomHeld = this.run(["GET", room]);
          const parts = roomHeld === null ? "0" : roomHeld;
          if (typeof parts !== "string" || !/^\d+$/.test(parts)) return [-3];
          if (Number(current) < Number(before)) return [-1, Number(current)];
          // Redis stops the script on a record key of another type, before anything is written.
          this.live(log);
          const record = this.data.get(log);
          if (record !== undefined && !Array.isArray(record)) throw new Error("WRONGTYPE");
          this.run(["LPUSH", log, entry]);
          this.run(["LTRIM", log, 0, Number(keep) - 1]);
          this.run(["EXPIRE", log, keepSeconds]);
          return [1, this.run(["DECRBY", visits, delta]), Number(parts)];
        }
        // lib/traffic-reset.ts RELEASE_SCRIPT: the lock let go only by the token that took it.
        if (key.startsWith("-- marktmorgen:traffic-reset-release:v1\n") && args[0] === "1" && args.length === 3) {
          const [, lock, token] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          return this.run(["DEL", lock]);
        }
        // lib/mail-health.ts: count once, but keep pause evaluation recoverable.
        if (key.startsWith("-- marktmorgen:mail-health-outcome:v1\n") && args[0] === "2" && args.length === 6) {
          const [, seen, daily, field, dailySeconds, seenSeconds] = args;
          const state = this.run(["GET", seen]);
          if (state === "done" || state === "1") return 0;
          if (state === "pending") return 2;
          if (state !== null) return -1;
          this.run(["HINCRBY", daily, field, 1]);
          this.run(["EXPIRE", daily, dailySeconds]);
          this.run(["SET", seen, "pending", "EX", seenSeconds]);
          return 1;
        }
        // lib/phone-alerts.ts PHONE_STATE_IF_LISTED: devices' last sends, each kept only while it is still on its store's list.
        if (key.startsWith("-- marktmorgen:phone-state-if-listed:v1\n") && args[0] === "2" && args.length >= 5 && (args.length - 3) % 2 === 0) {
          const [, list, states, ...pairs] = args;
          this.scriptCalls += 1;
          const raw = this.run(["GET", list]);
          if (raw === null || raw === undefined) return 0;
          let config: unknown;
          try {
            config = JSON.parse(String(raw));
          } catch {
            return -2;
          }
          const devices = config && typeof config === "object" && !Array.isArray(config) ? (config as { devices?: unknown }).devices : undefined;
          if (!Array.isArray(devices)) return -2;
          const listed = new Set(devices.flatMap((device) => (!!device && typeof device === "object" && typeof (device as { id?: unknown }).id === "string" ? [(device as { id: string }).id] : [])));
          let written = 0;
          for (let i = 0; i + 1 < pairs.length; i += 2) {
            if (!listed.has(pairs[i])) continue;
            this.scriptCalls += 1;
            this.run(["HSET", states, pairs[i], pairs[i + 1]]);
            written += 1;
          }
          return written;
        }
        // lib/plans.ts MOVE_IF_LIVE: a plan put back in the line of plans tried only while its store is live.
        if (key.startsWith("-- marktmorgen:plan-move-if-live:v1\n") && args[0] === "3" && args.length === 8) {
          const [, retry, idKey, erasing, at, member, ref, field] = args;
          if (this.run(["GET", idKey]) !== ref) return -1;
          if (this.run(["HGET", erasing, field]) !== null) return -1;
          return this.run(["ZADD", retry, at, member]);
        }
        // lib/plan-refund-flow.ts TAKE_REVIEW: the review pass taken only while it was issued for this token.
        if (key.startsWith("-- marktmorgen:plan-refund-take-review:v1\n") && args[0] === "1" && args.length === 3) {
          const [, pass, token] = args;
          const held = this.run(["GET", pass]);
          if (typeof held !== "string" || !held.startsWith(`${token}:`)) return null;
          this.run(["DEL", pass]);
          return held;
        }
        // lib/podcast-public-show.ts FEED_STORE_LIVE: the handle still leads to the ref the store's id names, and no erasure has begun.
        if (key.startsWith("-- marktmorgen:podcast-feed-store-live:v1\n") && args[0] === "3" && args.length === 5) {
          const [, handle, id, erasing, field] = args;
          this.scriptCalls += 1;
          const ref = this.run(["GET", id]);
          if (ref === null) return 0;
          this.scriptCalls += 1;
          if (this.run(["GET", handle]) !== ref) return 0;
          this.scriptCalls += 1;
          if (Number(this.run(["HEXISTS", erasing, field])) === 1) return 0;
          return 1;
        }
        // lib/flows.ts WRITE_FLOWS_IF: the workflows written only over the text they were read from, sent as its SHA-1.
        // lib/checkout-sweep.ts KEEP_AFFILIATE_SETTLED: the sessions marked, the day trimmed and the expiry set, in one step.
        if (key.startsWith("-- marktmorgen:sweep-affiliate-settled:v1\n") && args[0] === "1" && args.length >= 4) {
          // Its instant and keep are read as plain decimal digits only, and refused loudly otherwise (scriptDigits).
          const [, mark, rawAt, rawKeep, ...ids] = args;
          const at = scriptDigits(rawAt, "KEEP_AFFILIATE_SETTLED"), keep = scriptDigits(rawKeep, "KEEP_AFFILIATE_SETTLED");
          for (const id of ids) this.run(["ZADD", mark, String(at), id]);
          this.run(["ZREMRANGEBYSCORE", mark, "-inf", String(at - keep - 1)]);
          this.run(["EXPIRE", mark, String(keep)]);
          return ids.length;
        }
        if (key.startsWith("-- marktmorgen:flows-write-if:v2\n") && args[0] === "1" && args.length === 5) {
          const [, list, had, expected, json] = args;
          const now = this.run(["GET", list]);
          if (had === "0" ? now !== null && now !== undefined : typeof now !== "string" || createHash("sha1").update(now, "utf8").digest("hex") !== expected) return 0;
          this.run(["SET", list, json]);
          return 1;
        }
        // lib/flow-versions.ts FLOW_HISTORY_SIZE: the workflows' length and the kept versions' total and longest, nothing read out.
        if (key.startsWith("-- marktmorgen:flow-history-size:v1\n") && args[0] === "2" && args.length === 4) {
          const [, flows, list, most] = args;
          // Read as Redis does, without making an empty list where there is none (this stand-in's LRANGE would).
          const held = this.data.get(list);
          if (held !== undefined && !Array.isArray(held)) throw new Error("WRONGTYPE");
          const items = ((held ?? []) as string[]).slice(0, Number(most));
          const lengths = items.map((item) => Buffer.byteLength(item, "utf8"));
          return [this.run(["STRLEN", flows]), lengths.reduce((sum, n) => sum + n, 0), lengths.reduce((most, n) => Math.max(most, n), 0)];
        }
        // lib/flow-versions.ts KEEP_FLOW_VERSION: a version pushed only onto the list it was counted from.
        // lib/flow-versions.ts DROP_FLOW_VERSIONS: the list deleted, with how many versions it held and their length.
        if (key.startsWith("-- marktmorgen:flow-version-drop:v2\n") && args[0] === "2" && args.length === 4) {
          const [, list, index, flowId] = args;
          const items = (this.run(["LRANGE", list, "0", "-1"]) ?? []) as string[];
          const length = items.reduce((sum, item) => sum + Buffer.byteLength(item, "utf8"), 0);
          return [this.run(["DEL", list]), items.length, length, this.run(["SREM", index, flowId])];
        }
        if (key.startsWith("-- marktmorgen:flow-version-keep:v3\n") && args[0] === "3" && args.length === 10) {
          const [, list, flows, index, length, head, entry, most, id, flowId] = args;
          const saved = this.run(["GET", flows]);
          let listed: unknown = null;
          try {
            listed = typeof saved === "string" ? JSON.parse(saved) : null;
          } catch {
            listed = null;
          }
          // Only a workflow's own top-level id, as cjson.decode and ipairs read the saved array.
          if (!Array.isArray(listed) || !listed.some((flow) => typeof flow === "object" && flow !== null && (flow as { id?: unknown }).id === id)) return 2;
          const n = Math.min(Number(this.run(["LLEN", list]) ?? 0), Number(most));
          if (n !== Number(length)) return 0;
          if (n > 0 && this.run(["LINDEX", list, "0"]) !== head) return 0;
          this.run(["LPUSH", list, entry]);
          this.run(["LTRIM", list, "0", String(Number(most) - 1)]);
          this.run(["SADD", index, flowId]);
          return 1;
        }
        // lib/webhook-outbox.ts OUTBOX_ADMIT: an event kept in the outbox only while its line has room, record and place together.
        if (key.startsWith("-- marktmorgen:hookout-admit:v1\n") && args[0] === "2" && args.length === 8) {
          const [, record, line, id, value, seconds, due, ceiling] = args;
          if (this.run(["ZSCORE", line, id]) !== null) return 0;
          if (Number(this.run(["ZCARD", line])) >= Number(ceiling)) return -1;
          this.run(["SET", record, value, "NX", "EX", seconds]);
          this.run(["ZADD", line, due, id]);
          return 1;
        }
        // lib/host-claims.ts CONFIRM_HOST_CLAIM: the paid claim, and its list made to last, each call counted before it runs.
        if (key.startsWith("-- marktmorgen:host-confirm:v1\n") && args[0] === "1" && args.length === 5) {
          const [, list, claim, value, keep] = args;
          this.scriptCalls += 1;
          this.run(["HSET", list, claim, value]);
          this.scriptCalls += 1;
          if (Number(this.run(["PTTL", list])) < Number(keep)) {
            this.scriptCalls += 1;
            this.run(["PEXPIRE", list, keep]);
          }
          return 1;
        }
        // lib/host-calendar.ts: compare the exact config and keep the reading in the same operation.
        if (key.startsWith("-- marktmorgen:host-reading-current:v1\n") && args[0] === "3" && args.length === 8) {
          const [, config, target, failure, expected, value, seconds, kind] = args;
          if (this.run(["GET", config]) !== expected) return 0;
          this.run(["SET", target, value, "EX", seconds]);
          if (kind === "good") this.run(["DEL", failure]);
          return 1;
        }
        // lib/store-join.ts SAVE_GRANT_IF_LIVE: a join grant and its erasure note, only while the store is live.
        if (key.startsWith("-- marktmorgen:join-grant-if-live:v1\n") && args[0] === "4" && args.length === 13) {
          const [, live, erasing, grantKey, notes, field, grant, seconds, at, cutoff, keep, statsId, ref] = args;
          if (this.run(["HGET", erasing, field]) !== null) return 0;
          if (statsId === "") {
            if (this.run(["GET", live]) !== ref) return 0;
          } else {
            const raw = this.run(["GET", live]);
            if (typeof raw !== "string") return 0;
            let record: unknown;
            try { record = JSON.parse(raw); } catch { return -1; }
            if (!record || typeof record !== "object" || Array.isArray(record)) return -1;
            if ((record as { statsId?: unknown }).statsId !== statsId) return 0;
          }
          // The notes' type is read before any write (Codex L on #4995): on Redis a ZADD on another type fails the
          // script after its SET has run, and nothing is undone.
          const notesType = this.run(["TYPE", notes]);
          if (notesType !== "none" && notesType !== "zset") return -1;
          // On Redis a SET that does not answer OK fails the whole script with an error; here that is -1, unknown.
          if (this.run(["SET", grantKey, grant, "EX", seconds]) !== "OK") return -1;
          this.run(["ZADD", notes, at, grantKey]);
          this.run(["ZREMRANGEBYSCORE", notes, "-inf", cutoff]);
          this.run(["EXPIRE", notes, keep]);
          return 1;
        }
        // lib/licence-keys.ts POOL_PUSH: the first keys pushed onto the pool while it is under its bound, and how many.
        if (key.startsWith("-- marktmorgen:license-pool-push:v1\n") && args[0] === "1" && args.length >= 3) {
          const [, pool, bound, ...keys] = args;
          const length = Number(this.run(["LLEN", pool]));
          const n = Math.max(0, Math.min(keys.length, Number(bound) - length));
          for (const k of keys.slice(0, n)) this.run(["RPUSH", pool, k]);
          return n;
        }
        // lib/winback-send.ts WINBACK_CLAIM: a come-back offer's once-mark, only while the address has no deletion print.
        if (key.startsWith("-- marktmorgen:winback-claim:v2\n") && args[0] === "2" && args.length === 6) {
          const [, prints, once, print, onceValue, onceSeconds] = args;
          if (this.run(["HEXISTS", prints, print]) === 1) return 2;
          if (this.run(["SET", once, onceValue, "NX", "EX", onceSeconds]) !== "OK") return 0;
          return 1;
        }
        // lib/winback-send.ts WINBACK_MARK: a membership's come-back mark, only while the address has no deletion print,
        // noted for erasure in the same step; the notes' type is read before any write, and the mark is written last.
        if (key.startsWith("-- marktmorgen:winback-mark:v1\n") && args[0] === "3" && args.length === 10) {
          const [, prints, mark, notes, print, value, seconds, score, oldest, notesSeconds] = args;
          if (this.run(["HEXISTS", prints, print]) === 1) return 2;
          const type = this.run(["TYPE", notes]);
          if (type !== "none" && type !== "zset") return -1;
          this.run(["ZADD", notes, score, mark]);
          this.run(["ZREMRANGEBYSCORE", notes, "-inf", oldest]);
          this.run(["EXPIRE", notes, notesSeconds]);
          return this.run(["SET", mark, value, "NX", "EX", seconds]) === "OK" ? 1 : 0;
        }
        // lib/request-guard.ts ESSENTIAL_BELOW: one more on an essential counter only while fewer than ARGV[1] were taken.
        // lib/checkout-ask.ts ASK_AGAIN: a retried ask put back only while the entry it was taken with waits in its index.
        if (key.startsWith("-- marktmorgen:ask-again:v2\n") && args[0] === "2" && args.length === 6) {
          const [, queue, index, was, at, member] = args;
          if (this.run(["ZSCORE", index, was]) === null) return -1;
          const added = this.run(["ZADD", queue, at, member]);
          this.run(["ZREM", index, was]);
          this.run(["ZADD", index, at, member]);
          this.run(["PERSIST", index]);
          return added;
        }
        // lib/checkout-ask.ts ASK_FORGET: validate, then remove the current own index and its global members atomically.
        if (key.startsWith("-- marktmorgen:ask-forget:v1\n") && args[0] === "2" && args.length === 6) {
          const [, queue, index, statsId, email, rawMost] = args;
          const most = Number(rawMost);
          if (!Number.isSafeInteger(most) || most < 0) return [-1, -1];
          const members = this.run(["ZRANGEBYSCORE", index, "-inf", "+inf"]) as string[];
          if (members.length > most) return [-1, -1];
          for (const member of members) {
            let ask: unknown;
            try { ask = JSON.parse(member); } catch { return [-1, -1]; }
            if (!Array.isArray(ask) || ask[0] !== statsId || typeof ask[1] !== "string" || !ask[1]
              || typeof ask[2] !== "string" || !ask[2] || ask[3] !== email || typeof ask[4] !== "number" || !Number.isFinite(ask[4])) return [-1, -1];
          }
          if (!members.length) return [0, 0];
          let taken = 0;
          for (let i = 0; i < members.length; i += ASK_ERASE_BATCH) taken += Number(this.run(["ZREM", queue, ...members.slice(i, i + ASK_ERASE_BATCH)]));
          this.run(["DEL", index]);
          return [taken, members.length];
        }
        // lib/checkout-ask.ts ASK_KEEP: an ask kept, with its index, only while its person is not erased from the store.
        if (key.startsWith("-- marktmorgen:ask-keep:v2\n") && args[0] === "3" && args.length === 7) {
          const [, queue, index, erased, at, member, print] = args;
          if (this.run(["HEXISTS", erased, print]) === 1) return -1;
          this.run(["ZADD", queue, at, member]);
          this.run(["ZADD", index, at, member]);
          this.run(["PERSIST", index]);
          return 1;
        }
        // lib/outreach.ts PITCH_IF_READ: a pitch written only over the exact record read.
        if (key.startsWith("-- marktmorgen:outreach-pitch-if-read:v1\n") && args[0] === "1" && args.length === 5) {
          const [, pitches, id, before, after] = args;
          if (this.run(["HGET", pitches, id]) !== before) return 0;
          this.run(["HSET", pitches, id, after]);
          return 1;
        }
        // lib/outreach.ts SAVE_SENDER_IF_LIVE: the two guards and SET are one operation, billed inside the EVAL.
        if (key.startsWith("-- marktmorgen:outreach-sender-save:v1\n") && args[0] === "3" && args.length === 6) {
          const [, identity, erasing, sender, field, record] = args;
          this.scriptCalls += 1;
          if (this.run(["EXISTS", identity]) !== 1) return "gone";
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erasing, field]) === 1) return "gone";
          this.scriptCalls += 1;
          return this.run(["SET", sender, record]);
        }
        if (key.startsWith("-- marktmorgen:essential-below:v1\n") && args[0] === "1" && args.length === 4) {
          const [, counter, below, window] = args;
          this.run(["SET", counter, "0", "EX", window, "NX"]);
          const held = this.run(["GET", counter]);
          const n = held === null || held === undefined ? Number.NaN : Number(held);
          if (!Number.isFinite(n)) return -2;
          if (n >= Number(below)) return -1;
          return this.run(["INCR", counter]);
        }
        // lib/flows.ts FLOW_QUEUED: each claim still pending becomes the 400-day mark and its run is queued, in one step.
        if (key.startsWith("-- marktmorgen:flow-queued:v1\n") && Number(args[0]) >= 3) {
          const keys = args.slice(1, 1 + Number(args[0])), argv = args.slice(1 + Number(args[0]));
          let queued = 0;
          // Each call counted before it runs, as Upstash bills a call that fails: the HINCRBY refuses a count that is
          // not a whole number in 64 bits (review of #5919, A1).
          for (let i = 2; i < keys.length; i++) {
            this.scriptCalls += 1;
            if (this.run(["GET", keys[i]]) !== argv[2]) continue;
            this.scriptCalls += 1;
            this.run(["SET", keys[i], "1", "EX", argv[1]]);
            this.scriptCalls += 1;
            this.run(["ZADD", keys[0], argv[0], argv[i + 1]]);
            queued += 1;
          }
          if (queued > 0) {
            this.scriptCalls += 1;
            this.run(["HINCRBY", keys[1], "started", String(queued)]);
          }
          return queued;
        }
        // A creator's reply and the removal of its buyer's waiting place are one atomic step.
        if (key.startsWith("-- marktmorgen:submission-reply-write:v1\n") && args[0] === "3" && args.length === 9) {
          const [, lock, record, live, token, expected, id, json, seconds] = args;
          if (this.run(["GET", lock]) !== token) return 2;
          const current = this.run(["GET", record]);
          if (current === null) return 0;
          if (current !== expected) return 2;
          this.run(["ZREM", live, id]);
          this.run(["SET", record, json, "XX", "EX", seconds]);
          return 1;
        }
        // lib/submission-store.ts SUBMISSION_SLOT_TAKE: a slot's turn taken off only while still at the score read.
        if (key.startsWith("-- marktmorgen:submission-slot-take:v1\n") && args[0] === "1" && args.length === 4) {
          const [, list, member, score] = args;
          const held = this.run(["ZSCORE", list, member]);
          if (held === null || held === undefined || !sameNumber(held, score)) return 0;
          this.run(["ZREM", list, member]);
          return 1;
        }
        // lib/submission-store.ts SUBMISSION_SLOT_STORE_NEXT: the store's turn taken off when its list is empty, else
        // set to the soonest turn on it.
        if (key.startsWith("-- marktmorgen:submission-slot-store-next:v1\n") && args[0] === "2" && args.length === 4) {
          const [, list, stores, store] = args;
          const first = this.zset(list)[0];
          if (first === undefined) this.run(["ZREM", stores, store]);
          else this.run(["ZADD", stores, String(first.score), store]);
          return 1;
        }
        // lib/flow-runs.ts LEFT_IF_RUN: a run that still holds its address ends as left; one erased meanwhile is not written back,
        // and one of another generation (started again meanwhile) is left as it is.
        if (key.startsWith("-- marktmorgen:flow-left-if-run:v2\n") && args[0] === "3" && args.length === 10) {
          const [, run, log, index, email, now, entry, keep, person, gen] = args;
          if (this.run(["HEXISTS", run, "email"]) !== 1) {
            this.run(["DEL", run, log]);
            return 0;
          }
          if (!genOk(run, gen)) return 0;
          this.run(["HDEL", run, "open"]);
          this.run(["RPUSH", log, entry]);
          this.run(["HSET", run, "email", email, "status", "left", "step", "-1", "note", "", "updatedAt", now]);
          this.run(["ZADD", index, now, person]);
          this.run(["EXPIRE", run, keep]);
          this.run(["EXPIRE", log, keep]);
          return 1;
        }
        // lib/checkout-recovery.ts RECOVERY_ADMIT: a reminder's note and claims, only while the address is not erased.
        if (key.startsWith("-- marktmorgen:recovery-admit:v1\n") && args[0] === "4" && args.length === 11) {
          const [, prints, sent, once, carts, print, member, noteSeconds, sentSeconds, onceSeconds, claim] = args;
          if (print !== "" && this.run(["HEXISTS", prints, print]) === 1) return 2;
          if (this.run(["EXISTS", sent]) === 1 || this.run(["EXISTS", once]) === 1) return 0;
          if (member !== "") {
            const type = this.run(["TYPE", carts]);
            if (type !== "none" && type !== "set") return -1;
            this.run(["SADD", carts, member]);
            this.run(["EXPIRE", carts, noteSeconds]);
          }
          this.run(["SET", sent, claim, "EX", sentSeconds]);
          this.run(["SET", once, "1", "EX", onceSeconds]);
          return 1;
        }
        // lib/form-store.ts FIND_FORM_RESPONSE: the first kept response written with this id, as its text, or nil.
        // lib/store-allowance.ts GIVE_ALLOWANCE_BACK: a missing counter left missing, one never below zero, its expiry kept.
        if (key.startsWith("-- marktmorgen:allowance-give-back:v1\n") && args[0] === "1" && args.length === 3) {
          const [, counter, n] = args;
          if (Number(this.run(["EXISTS", counter])) === 0) return -1;
          const after = Number(this.run(["DECRBY", counter, n]));
          if (after >= 0) return after;
          this.run(["INCRBY", counter, String(-after)]);
          return 0;
        }
        // lib/removed-courses.ts NOTE_REMOVED_COURSE: the list keeps the course and its product, the course's own key its
        // lessons and modules, written together; a course on the list has both replaced (0); a new one is added
        // only while the list has room (1), never by dropping another; full, nothing written (-1).
        if (key.startsWith("-- marktmorgen:removed-course-note:v2\n") && args[0] === "2" && args.length === 7) {
          const [, list, recordKey, course, entry, record, most] = args;
          if (this.run(["HEXISTS", list, course]) === 1) {
            this.run(["HSET", list, course, entry]);
            this.run(["SET", recordKey, record]);
            return 0;
          }
          if (Number(this.run(["HLEN", list])) >= Number(most)) return -1;
          this.run(["HSET", list, course, entry]);
          this.run(["SET", recordKey, record]);
          return 1;
        }
        // lib/removed-courses.ts PRUNE_REMOVED_COURSES: each named entry, still the entry read, leaves the list only when
        // the data room holds none of its people's slots and none of its students, certificates or handed-in work is there, and
        // takes its course's own key (lessons and modules) with it.
        if (key.startsWith("-- marktmorgen:removed-course-prune:v3\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          let left = 0;
          for (let i = 0; i < argv.length; i += 2) {
            const id = argv[i];
            const k = 2 + 4 * (i / 2);
            let held = this.run(["HGET", keys[0], id]) !== argv[i + 1];
            for (const prefix of ["cd", "ct", "cc", "ca", "lc"]) if (!held && this.run(["HEXISTS", keys[1], `${prefix}:${id}`]) === 1) held = true;
            if (!held && (this.run(["EXISTS", keys[k]]) === 1 || this.run(["EXISTS", keys[k + 1]]) === 1 || this.run(["EXISTS", keys[k + 2]]) === 1)) held = true;
            if (!held) {
              this.run(["HDEL", keys[0], id]);
              this.run(["DEL", keys[k + 3]]);
              left += 1;
            }
          }
          return left;
        }
        if (key.startsWith("-- marktmorgen:form-find:v1\n") && args[0] === "1" && args.length === 4) {
          const [, listKey, id, kept] = args;
          this.live(listKey);
          if (!this.data.has(listKey)) return null;
          for (const raw of this.list(listKey).slice(0, Number(kept))) {
            if (!raw.includes(`"id":"${id}"`)) continue;
            try {
              const value = JSON.parse(raw) as unknown;
              if (!value || typeof value !== "object" || Array.isArray(value) || (value as { id?: unknown }).id === id) return raw;
            } catch {
              return raw;
            }
          }
          return null;
        }
        // lib/community-mentions.ts FORGET_HANDLE: a handle deleted only while it still points at the member.
        if (key.startsWith("-- marktmorgen:community-handle-forget:v1\n") && args[0] === "1" && args.length === 4) {
          const [, handles, handle, who] = args;
          if (this.run(["HGET", handles, handle]) !== who) return 0;
          return this.run(["HDEL", handles, handle]);
        }
        // lib/community.ts GIVE_BACK_HANDLE: a handle deleted only while it points at the member and their record does not carry it.
        if (key.startsWith("-- marktmorgen:community-handle-give-back:v1\n") && args[0] === "2" && args.length === 5) {
          const [, members, handles, handle, who] = args;
          if (this.run(["HGET", handles, handle]) !== who) return 0;
          const raw = this.run(["HGET", members, who]);
          if (typeof raw === "string") {
            let record: unknown;
            try {
              record = JSON.parse(raw);
            } catch {
              return -1;
            }
            if (!record || typeof record !== "object") return -1;
            if ((record as { h?: unknown }).h === handle) return 0;
          }
          return this.run(["HDEL", handles, handle]);
        }
        // lib/learn.ts TAKE_OFF_IF: a refunded course taken off a ledger only while its entry is still the value read.
        if (key.startsWith("-- marktmorgen:learn-take-off-if:v1\n") && args[0] === "1" && args.length === 4) {
          const [, ledger, field, held] = args;
          return this.run(["HGET", ledger, field]) === held ? this.run(["HDEL", ledger, field]) : 0;
        }
        // lib/group-buy.ts REFUNDS_END: a pass over a store's refunds ended, its anchor and the account it is of in one step.
        if (key.startsWith("-- marktmorgen:group-refunds-end:v1\n") && args[0] === "4" && args.length === 7) {
          const [, anchor, owner, left, pass, at, account] = args;
          this.run(["SET", anchor, at]);
          this.run(["SET", owner, account]);
          this.run(["ZREM", left, account]);
          this.run(["DEL", pass]);
          return 1;
        }
        // lib/community-push.ts STILL_IN: one mark per member key, "y" in, "r" taken out, "n" no record, "?" any other shape.
        if (key.startsWith("-- marktmorgen:community-still-in:v1\n") && args[0] === "1" && args.length >= 3) {
          const [, members, ...keys] = args;
          const rows = this.run(["HMGET", members, ...keys]) as (string | null)[];
          return keys.map((who, i) => {
            const raw = rows[i];
            if (raw === null) return "n";
            let record: unknown;
            try {
              record = JSON.parse(raw);
            } catch {
              return "?";
            }
            if (!record || typeof record !== "object") return "?";
            const fields = record as { k?: unknown; e?: unknown; removed?: unknown; muted?: unknown };
            if (fields.k !== who || typeof fields.e !== "string" || typeof fields.removed !== "boolean" || typeof fields.muted !== "boolean") return "?";
            return fields.removed ? "r" : "y";
          }).join("");
        }
        // lib/community-push.ts DEVICES_TO_SEND: each device's endpoint, p256dh, auth and key id, four strings a device,
        // only those within their byte bounds and pattern, at most ARGV[1] of them; a row of any other shape is left out.
        if (key.startsWith("-- marktmorgen:community-devices:v1\n") && args[0] === "1" && args.length === 7) {
          const [, devices, most, endpoint, p256dh, auth, kid] = args;
          // Redis answers WRONGTYPE for a key that is not a hash; HVALS here would read it as empty. Real Redis keeps
          // rows of this size in a hashtable, so which five of more than five come back is not in any order.
          this.live(devices);
          const held = this.data.get(devices);
          if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
          const plain = (v: unknown, pattern: RegExp, longest: string) => typeof v === "string" && new TextEncoder().encode(v).length <= Number(longest) && pattern.test(v);
          const keyChars = /^[A-Za-z0-9_-]+={0,2}$/;
          const out: string[] = [];
          let found = 0;
          for (const raw of this.run(["HVALS", devices]) as string[]) {
            if (found === Number(most)) break;
            let row: unknown;
            try {
              row = JSON.parse(raw);
            } catch {
              continue;
            }
            if (!row || typeof row !== "object") continue;
            const d = row as { endpoint?: unknown; p256dh?: unknown; auth?: unknown; kid?: unknown };
            if (!plain(d.endpoint, /^https:\/\/[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/, endpoint) || !plain(d.p256dh, keyChars, p256dh)
              || !plain(d.auth, keyChars, auth) || !plain(d.kid, /^[A-Za-z0-9]+$/, kid)) continue;
            found += 1;
            out.push(d.endpoint as string, d.p256dh as string, d.auth as string, d.kid as string);
          }
          return out;
        }
        // lib/group-buy.ts PLACE_RELEASE: a place's opening hold deleted only while its token is still the open's own.
        if (key.startsWith("-- marktmorgen:group-place-release:v1\n") && args[0] === "1" && args.length === 3) {
          const [, hold, token] = args;
          return this.run(["GET", hold]) === token ? this.run(["DEL", hold]) : 0;
        }
        // lib/group-buy.ts PLACE_DROP: a place's mark taken off only while it is still exactly the text its open wrote.
        if (key.startsWith("-- marktmorgen:group-place-drop:v1\n") && args[0] === "1" && args.length === 4) {
          const [, members, field, text] = args;
          return this.run(["HGET", members, field]) === text ? this.run(["HDEL", members, field]) : 0;
        }
        // lib/group-buy.ts PLACE_CLAIM: a place's mark claimed for an open only while it is still the text read.
        if (key.startsWith("-- marktmorgen:group-place-claim:v1\n") && args[0] === "1" && args.length === 5) {
          const [, members, field, read, claimed] = args;
          if (this.run(["HGET", members, field]) !== read) return 0;
          this.run(["HSET", members, field, claimed]);
          return 1;
        }
        // lib/upsell.ts ORPHAN_RELEASE: an offer's orphan claim deleted only while it is still exactly the record read.
        if (key.startsWith("-- marktmorgen:upsell-orphan-release:v1\n") && args[0] === "1" && args.length === 3) {
          const [, record, read] = args;
          return this.run(["GET", record]) === read ? this.run(["DEL", record]) : 0;
        }
        // lib/group-buy.ts PLACE_DONE: a place marked done once, and said so only to the open that did it.
        if (key.startsWith("-- marktmorgen:group-place-done:v1\n") && args[0] === "1" && args.length === 4) {
          const [, members, field, json] = args;
          const now = this.run(["HGET", members, field]);
          if (now === null || now === undefined) {
            this.run(["HSET", members, field, json]);
            return 2;
          }
          let mark: unknown;
          try {
            mark = JSON.parse(String(now));
          } catch {
            return -1;
          }
          if (!mark || typeof mark !== "object") return -1;
          if ((mark as { d?: unknown }).d === 1) return 0;
          this.run(["HSET", members, field, json]);
          return 1;
        }
        // lib/ad-events.ts KEEP_LAST_IF_LIVE: the ad platforms' last answers kept only while the same store is live (its id
        // key, or its record holding the same statsId for a store from before ids) and not being erased.
        if (key.startsWith("-- marktmorgen:ads-last-live:v2\n") && args[0] === "3" && args.length === 10) {
          const [, live, erasing, last, field, json, seconds, mode, statsId, maxBytes] = args;
          if (mode === "id") {
            this.scriptCalls += 1;
            if (Number(this.run(["EXISTS", live])) !== 1) return 0;
          } else if (mode === "legacy") {
            if (!statsId) return -1;
            this.scriptCalls += 1;
            const raw = this.run(["GET", live]);
            if (raw === null) return 0;
            if (typeof raw !== "string" || new TextEncoder().encode(raw).length > Number(maxBytes)) return -1;
            let record: unknown;
            try {
              record = JSON.parse(raw);
            } catch {
              return -1;
            }
            const held = record && typeof record === "object" && !Array.isArray(record) ? (record as { statsId?: unknown }).statsId : undefined;
            if (typeof held !== "string" || !held) return -1;
            if (held !== statsId) return 0;
          } else return -1;
          this.scriptCalls += 1;
          if (Number(this.run(["HEXISTS", erasing, field])) === 1) return 0;
          this.scriptCalls += 1;
          this.run(["SET", last, json, "EX", seconds]);
          return 1;
        }
        // lib/search-console.ts KEEP_SEARCHES_IF_LIVE: a delayed Google answer is cached only while the store's own key
        // (its id key, or its record for a store kept from before ids) exists and the closing walk has not marked its erasure.
        if (key.startsWith("-- marktmorgen:gsc-keep-if-live:v2\n") && args[0] === "3" && args.length === 7) {
          const [, live, erasing, cache, field, value, seconds] = args;
          this.scriptCalls += 1;
          if (this.run(["EXISTS", live]) !== 1) return 0;
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erasing, field]) !== 0) return 0;
          this.scriptCalls += 1;
          this.run(["SET", cache, value, "EX", seconds]);
          return 1;
        }
        // lib/agent-book.ts AGENT_BOOK_WRITE: the agent book written only while the writer still holds the store's lock.
        if (key.startsWith("-- marktmorgen:agent-book-write:v1\n") && args[0] === "2" && args.length === 5) {
          const [, lock, book, token, json] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          this.run(["SET", book, json]);
          return 1;
        }
        // lib/contacts.ts CONTACT_FENCED_WRITE_IF: CONTACT_WRITE_IF (the row and the mark as read) only while its fence exists,
        // a mark lifted only when older than the fence (its second, on this clock); 2 refused by the fence, 0 changed, 1 written.
        // KEYS[6] the companies' deletion mark, deleted with the lifted print (#4026); KEYS[7] the stores joined.
        if (key.startsWith("-- marktmorgen:contact-fenced-write-if:v4\n") && ((args[0] === "6" && args.length === 16) || (args[0] === "7" && args.length === 19))) {
          const withIndex = args[0] === "7";
          const [list, marks, agreedCount, leftCount, fence, companyMark] = args.slice(1, 7);
          const [field, was, value, print, markWas, liftAsked, agreed, leftBy, lifetime, member, day] = args.slice(withIndex ? 8 : 7);
          const sha1 = (text: unknown) => (typeof text === "string" ? createHash("sha1").update(text).digest("hex") : "");
          const left = this.run(["PTTL", fence]) as number;
          this.scriptCalls += 1;
          if (left === -2) return 2;
          this.scriptCalls += 1;
          if (sha1(this.run(["HGET", list, field])) !== was) return 0;
          let held: unknown = null;
          if (print !== "") {
            // Counted before it runs, as Upstash bills a call that fails (review of #5916, A3).
            this.scriptCalls += 1;
            held = this.run(["HGET", marks, print]);
            if (sha1(held) !== markWas) return 0;
          }
          const lift = liftAsked === "1" && typeof held === "string";
          if (lift) {
            if (left < 0 || !/^-?\d+(\.\d+)?$/.test(held as string)) return 2;
            this.scriptCalls += 1;
            if ((Number(held) + 1) * 1000 > this.clock() - (Number(lifetime) - left)) return 2;
          }
          this.run(["HSET", list, field, value]);
          this.scriptCalls += 1;
          if (lift) { this.run(["HDEL", marks, print]); this.run(["DEL", companyMark]); this.scriptCalls += 2; }
          // Counted before it runs, as Upstash bills a call that fails (review of #5900, A2).
          if (agreed === "1") { this.scriptCalls += 1; this.run(["INCR", agreedCount]); }
          if (leftBy === "1") { this.scriptCalls += 1; this.run(["INCR", leftCount]); }
          else if (leftBy === "-1") { this.scriptCalls += 1; this.run(["DECR", leftCount]); }
          if (withIndex) { this.scriptCalls += 1; this.run(["SADD", args[7], member]); this.scriptCalls += 1; this.run(["EXPIREAT", args[7], day]); }
          return 1;
        }
        // lib/waitlist.ts WAIT_CONFIRM: a waitlist entry written back only while its confirmation link exists and the entry still holds what was read.
        if (key.startsWith("-- marktmorgen:waitlist-confirm:v2\n") && args[0] === "2" && args.length === 6) {
          const [, link, list, email, entry, read] = args;
          this.scriptCalls += 1;
          if (this.run(["EXISTS", link]) === 0) return 0;
          this.scriptCalls += 1;
          if (this.run(["HGET", list, email]) !== read) return 0;
          this.run(["HSET", list, email, entry]);
          this.scriptCalls += 1;
          return 1;
        }
        // lib/waitlist.ts WAIT_JOIN: a join's place written only while its product is still coming soon (#4462).
        // -1 when no longer coming soon; "" as the place read writes only if still absent (HSETNX), else only over it.
        if (key.startsWith("-- marktmorgen:waitlist-join:v2\n") && args[0] === "2" && args.length === 7) {
          const [, soon, list, product, email, read, entry] = args;
          this.scriptCalls += 1;
          if (this.run(["SISMEMBER", soon, product]) === 0) return -1;
          this.scriptCalls += 1;
          if (read === "") return this.run(["HSETNX", list, email, entry]);
          if (this.run(["HGET", list, email]) !== read) return 0;
          this.run(["HSET", list, email, entry]);
          this.scriptCalls += 1;
          return 1;
        }
        // lib/contacts.ts CAS_HSET: each contact set only while it still holds what was read (its SHA-1, "" for none), in one step.
        if (key.startsWith("-- marktmorgen:contact-cas-hset:v1\n") && args[0] === "1" && args.length >= 5 && (args.length - 2) % 3 === 0) {
          const target = args[1];
          const out: number[] = [];
          for (let i = 2; i < args.length; i += 3) {
            const current = this.run(["HGET", target, args[i]]);
            const seen = typeof current === "string" ? createHash("sha1").update(current).digest("hex") : "";
            if (seen === args[i + 1]) this.run(["HSET", target, args[i], args[i + 2]]);
            out.push(seen === args[i + 1] ? 1 : 0);
          }
          return out;
        }
        // lib/contacts.ts TOKEN_CAS_HSET: for each address, the unsubscribe link's record and the contact with its token,
        // only while the address's erasure print is not there and the contact holds what was read (Codex V on #3925).
        if (key.startsWith("-- marktmorgen:contact-token-cas-hset:v1\n")) {
          const keys = Number(args[0]);
          const count = keys - 2;
          if (!Number.isSafeInteger(keys) || count < 1 || args.length !== 1 + keys + 5 * count) throw new Error("ERR wrong number of arguments for the token write");
          const [list, marks] = [args[1], args[2]];
          const records = args.slice(3, 3 + count);
          const argv = args.slice(1 + keys);
          const out: number[] = [];
          for (let j = 0; j < count; j += 1) {
            const [field, print, was, value, record] = argv.slice(5 * j, 5 * j + 5);
            const current = this.run(["HGET", list, field]);
            const seen = typeof current === "string" ? createHash("sha1").update(current).digest("hex") : "";
            if (this.run(["HEXISTS", marks, print]) === 0 && seen === was) {
              this.run(["SET", records[j], record]);
              this.run(["HSET", list, field, value]);
              out.push(1);
            } else out.push(0);
          }
          return out;
        }
        // lib/contacts.ts CONTACT_WRITE_IF: a contact's row written only while it and the address's deleted mark hold what was read, with its counts.
        // KEYS[5] the companies' deletion mark, deleted with the lifted suppression (#4026). With the person's set of
        // stores joined (KEYS[6], ARGV[9] the store, ARGV[10] its day), added to after the checks.
        if (key.startsWith("-- marktmorgen:contact-write-if:v2\n") && ((args[0] === "5" && args.length === 14) || (args[0] === "6" && args.length === 17))) {
          const withIndex = args[0] === "6";
          const [list, marks, agreedCount, leftCount, companyMark] = args.slice(1, 6);
          const [field, was, value, print, markWas, lift, agreed, left, member, day] = args.slice(withIndex ? 7 : 6);
          const sha1 = (text: unknown) => (typeof text === "string" ? createHash("sha1").update(text).digest("hex") : "");
          if (sha1(this.run(["HGET", list, field])) !== was) return 0;
          if (print !== "" && sha1(this.run(["HGET", marks, print])) !== markWas) return 0;
          this.run(["HSET", list, field, value]);
          if (lift === "1" && print !== "") {
            this.run(["HDEL", marks, print]);
            this.run(["DEL", companyMark]);
          }
          if (agreed === "1") this.run(["INCR", agreedCount]);
          if (left === "1") this.run(["INCR", leftCount]);
          else if (left === "-1") this.run(["DECR", leftCount]);
          if (withIndex) {
            this.run(["SADD", args[6], member]);
            this.run(["EXPIREAT", args[6], day]);
          }
          return 1;
        }
        // lib/community.ts LIKE_PRESS: the like, its trace entry and the author's point in one step, only while the
        // like's lock is the press's and the like is as it was read.
        if (key.startsWith("-- marktmorgen:community-like-press:v1\n") && Number(args[0]) >= 7 && args.length >= 1 + Number(args[0]) + 6) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          const [author, token, who, ref, expect, point] = argv.splice(argv.length - 6, 6);
          const [lock, likes, trace, members] = keys.slice(-4);
          const call = (command: string[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          if (call(["GET", lock]) !== token) return [0];
          const held = call(["SISMEMBER", likes, who]);
          if (String(held) !== expect) return [2];
          if (held === 0) {
            let charged = 0;
            if (point === "1") {
              const raw = call(["HGET", members, author]);
              let still = false;
              if (typeof raw === "string") {
                try {
                  const record = JSON.parse(raw) as { k?: unknown; e?: unknown; removed?: unknown; muted?: unknown } | null;
                  still = !!record && typeof record === "object" && record.k === author && typeof record.e === "string" && record.removed === false && typeof record.muted === "boolean";
                } catch {
                  still = false;
                }
              }
              if (still) {
                const out = this.orderWrite([String(count), ...keys, ...argv]) as unknown[];
                if (out[0] === -1) return [-1];
                charged = Number(out[0]);
              }
            }
            call(["SADD", likes, who]);
            return [1, 1, call(["SADD", trace, ref]), charged];
          }
          if (point === "1") {
            const score = (board: string): number | false => {
              const raw = call(["ZSCORE", board, author]);
              if (raw === null) return 0;
              const value = Number(raw);
              return Number.isSafeInteger(value) ? value : false;
            };
            const total = score(keys[1]);
            const today = score(keys[2]);
            if (total === false || today === false) return [-1];
            for (const [board, value] of [[keys[1], total], [keys[2], today]] as [string, number][]) {
              if (value < 0) call(["ZADD", board, "0", author]);
              else if (value > 0) call(["ZINCRBY", board, "-1", author]);
            }
          }
          call(["SREM", likes, who]);
          return [1, 0, call(["SREM", trace, ref]), 0];
        }
        // lib/order-data.ts ORDER_WRITE_IF_SAME: each check, then ORDER_WRITE as it is on the rest.
        if (key.startsWith("-- marktmorgen:order-write-if-same:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          const checks = Number(argv[0]);
          if (!Number.isInteger(checks) || checks < 1 || checks > 4 || argv.length < 1 + 3 * checks) return [-1];
          for (let c = 0; c < checks; c += 1) {
            const target = keys[Number(argv[1 + 3 * c]) - 1];
            if (target === undefined) return [-1];
            this.scriptCalls += 1;
            const current = this.run(["HGET", target, argv[2 + 3 * c]]);
            const seen = typeof current === "string" ? createHash("sha1").update(current).digest("hex") : "";
            if (seen !== argv[3 + 3 * c]) return [-2];
          }
          return this.orderWrite([String(count), ...keys, ...argv.slice(1 + 3 * checks)]);
        }
        // lib/certificate.ts CERT_SLOT_SWAP: a student's slot moved to a new certificate only while it still names the one read.
        if (key.startsWith("-- marktmorgen:cert-slot-swap:v1\n") && args[0] === "1" && args.length === 5) {
          const [, slots, who, expected, id] = args;
          if (this.run(["HGET", slots, who]) !== expected) return 0;
          this.run(["HSET", slots, who, id]);
          return 1;
        }
        // lib/community-polls.ts POLL_VOTE_SWAP: a member's vote swapped, and the tally and trace moved with it, only while it holds what was read.
        if (key.startsWith("-- marktmorgen:community-poll-vote:v1\n") && args[0] === "3" && args.length >= 9 && (args.length - 9) % 2 === 0) {
          const [, votes, tally, trace, who, expected, next, entry, traceMove, ...deltas] = args;
          const now = this.run(["HGET", votes, who]);
          if ((typeof now === "string" ? now : "") !== expected) return 0;
          for (let i = 0; i < deltas.length; i += 2) this.run(["HINCRBY", tally, deltas[i], deltas[i + 1]]);
          this.run(next === "" ? ["HDEL", votes, who] : ["HSET", votes, who, next]);
          if (traceMove === "1") this.run(["SADD", trace, entry]);
          else if (traceMove === "-1" && this.run(["SREM", trace, entry]) === 1) return 2;
          return 1;
        }
        // lib/certificate.ts CERT_SLOT_FREE: a student's slot freed only while it still names the certificate withdrawn.
        if (key.startsWith("-- marktmorgen:cert-slot-free:v1\n") && args[0] === "1" && args.length === 4) {
          const [, slots, who, expected] = args;
          if (this.run(["HGET", slots, who]) !== expected) return 0;
          return this.run(["HDEL", slots, who]);
        }
        // lib/assignment.ts HAND_IN_WRITE_IF: a student's work written only over the one it was read as, and never once their erasure began (#4271).
        if (key.startsWith("-- marktmorgen:hand-in-write-if:v2\n") && args[0] === "5" && args.length === 14) {
          const [, sub, files, waiting, all, erased, expected, json, path, bytes, review, at, member, print] = args;
          if (this.run(["HEXISTS", erased, print]) === 1) return -1;
          const now = this.run(["GET", sub]);
          if ((typeof now === "string" ? now : "") !== expected) return 0;
          this.run(["SET", sub, json]);
          if (path !== "") this.run(["HSET", files, path, bytes]);
          this.run(review === "1" ? ["ZADD", waiting, at, member] : ["ZREM", waiting, member]);
          this.run(["ZADD", all, at, member]);
          return 1;
        }
        // lib/assignment.ts REVIEW_WRITE_IF: a creator's review written only over the work it read.
        if (key.startsWith("-- marktmorgen:review-write-if:v1\n") && args[0] === "2" && args.length === 6) {
          const [, sub, waiting, expected, json, member] = args;
          if (this.run(["GET", sub]) !== expected) return 0;
          this.run(["SET", sub, json]);
          this.run(["ZREM", waiting, member]);
          return 1;
        }
        // lib/email-sync.ts WRITE_IF_READ: how a try went written (and queued) only over the job record as it was read.
        if (key.startsWith("-- marktmorgen:esync-write-if-read:v1\n") && args[0] === "2" && args.length === 8) {
          const [, job, queue, expected, json, seconds, due, member] = args;
          const held = this.run(["GET", job]);
          if (held === null || held === undefined) return 0;
          if (held !== expected) return -1;
          this.run(["SET", job, json, "EX", seconds]);
          if (due !== "") this.run(["ZADD", queue, due, member]);
          return 1;
        }
        // lib/email-sync.ts FLY_IF_READ: a try marked in flight only while the job record holds what was read.
        if (key.startsWith("-- marktmorgen:esync-fly-if-read:v2\n") && args[0] === "2" && args.length === 6) {
          const [, job, fly, expected, ms, id] = args;
          if (this.run(["GET", job]) !== expected) return 0;
          this.run(["SADD", fly, id]);
          this.run(["PEXPIRE", fly, ms]);
          return 1;
        }
        // lib/product-about.ts WRITE_ABOUT_IF: the description written only over the one it was read as.
        if (key.startsWith("-- marktmorgen:about-write-if:v1\n") && args[0] === "1" && args.length === 4) {
          const [, about, expected, text] = args;
          const now = this.run(["GET", about]);
          const held = typeof now === "string" ? now : "";
          if (held !== expected) return [0, Buffer.byteLength(held, "utf8")];
          this.run(text === "" ? ["DEL", about] : ["SET", about, text]);
          return [1];
        }
        // lib/product-about-live.ts ABOUT_WRITE_IF_STORE_LIVE: the same write (or compared write), only while the store is
        // not erasing and its id key still holds its ref: {1} written, {0, length now} changed, {-1} gone, moved or
        // erasing (#4969).
        if (key.startsWith("-- marktmorgen:about-write-live:v2\n") && args[0] === "3" && args.length === 9) {
          const [, storeId, erasing, about, field, compare, expected, text, ref] = args;
          if (this.run(["HGET", erasing, field]) !== null) return [-1];
          if (this.run(["GET", storeId]) !== ref) return [-1];
          if (compare === "1") {
            const now = this.run(["GET", about]);
            const held = typeof now === "string" ? now : "";
            if (held !== expected) return [0, Buffer.byteLength(held, "utf8")];
          }
          this.run(text === "" ? ["DEL", about] : ["SET", about, text]);
          return [1];
        }
        // lib/learn.ts DROP_COURSE_IF_STARTED: a course and its "no end" mark deleted only while the course holds the start given.
        if (key.startsWith("-- marktmorgen:course-drop-if-started:v1\n") && args[0] === "1" && args.length === 5) {
          const [, hash, field, value, mark] = args;
          if (this.run(["HGET", hash, field]) !== value) return 0;
          return this.run(["HDEL", hash, field, mark]);
        }
        // lib/traffic.ts FLY_SHARE_HOLD: a hold added to a connection's share of copies only under a token not yet there.
        if (key.startsWith("-- marktmorgen:fly-share-hold:v1\n") && args[0] === "1" && args.length === 6) {
          const [, hash, field, token, units, keep] = args;
          this.scriptCalls += 1;
          if (this.run(["HSETNX", hash, token, units]) === 0) return -1;
          // Each counted before it runs: a refused HINCRBY ends the script, so its EXPIRE is never billed (review of
          // #5919, A1).
          this.scriptCalls += 1;
          const count = this.run(["HINCRBY", hash, field, units]);
          this.scriptCalls += 1;
          this.run(["EXPIRE", hash, keep]);
          return count;
        }
        // lib/traffic.ts FLY_SHARE_SETTLE: a hold settled by its token, 1 in place, 0 absent (then fenced with "~"), -1 else.
        if (key.startsWith("-- marktmorgen:fly-share-settle:v1\n") && args[0] === "1" && args.length === 5) {
          const [, hash, token, units, keep] = args;
          this.scriptCalls += 1;
          const held = this.run(["HGET", hash, token]);
          if (held === units) return 1;
          if (held !== null && held !== undefined) return -1;
          this.scriptCalls += 2;
          this.run(["HSET", hash, token, "~"]);
          this.run(["EXPIRE", hash, keep]);
          return 0;
        }
        // lib/redis-reply.ts HDEL_IF_EQUAL: one hash field deleted only while it holds the value given.
        if (key.startsWith("-- marktmorgen:hdel-if-equal:v1\n") && args[0] === "1" && args.length === 4) {
          const [, hash, field, value] = args;
          if (this.run(["HGET", hash, field]) !== value) return 0;
          return this.run(["HDEL", hash, field]);
        }
        // lib/paypal-delivery.ts TAKE_BACK_OWN: a deleted person's library, bond and purchase taken back together, only while
        // the purchase is still the record read (-1, nothing touched); the store out of their library only while it is their
        // only purchase here, the bond only while it names this order's affiliate, the purchase last.
        if (key.startsWith("-- marktmorgen:paypal-take-back:v1\n") && Number(args[0]) >= 2 && args.length === 1 + Number(args[0]) + 5) {
          const n = Number(args[0]);
          const [purchases, bond, ...library] = args.slice(1, 1 + n);
          const [field, raw, bondField, affiliate, sid] = args.slice(1 + n);
          this.scriptCalls += 1;
          if (this.run(["HGET", purchases, field]) !== raw) return -1;
          if (sid !== "") {
            this.scriptCalls += 1;
            if (Number(this.run(["HLEN", purchases])) === 1) {
              for (const set of library) {
                this.scriptCalls += 1;
                this.run(["SREM", set, sid]);
              }
            }
          }
          if (bondField !== "") {
            this.scriptCalls += 1;
            if (this.run(["HGET", bond, bondField]) === affiliate) {
              this.scriptCalls += 1;
              this.run(["HDEL", bond, bondField]);
            }
          }
          this.scriptCalls += 1;
          return this.run(["HDEL", purchases, field]);
        }
        // lib/paypal-payouts.ts AUTOPAY_IF: the auto-payout switch written only onto the exact app record read.
        if (key.startsWith("-- marktmorgen:paypal-autopay-if:v1\n") && args[0] === "1" && args.length === 4) {
          const [, record, was, next] = args;
          if (this.run(["GET", record]) !== was) return 0;
          this.run(["SET", record, next]);
          return 1;
        }
        // lib/paypal-sales.ts PAYPAL_REVOKE: a refunded payment's purchase taken back only while nothing else stands for it.
        if (key.startsWith("-- marktmorgen:paypal-revoke:v1\n") && args[0] === "2" && args.length >= 5) {
          const [, imported, own, field, job, ...known] = args;
          const members = this.run(["SMEMBERS", own]);
          if ((Array.isArray(members) ? members : []).some((member) => !known.includes(String(member)))) return 0;
          const raw = this.run(["HGET", imported, field]);
          if (raw === null || raw === undefined) return 2;
          let record: unknown;
          try {
            record = JSON.parse(String(raw));
          } catch {
            return 0;
          }
          if (!record || typeof record !== "object" || (record as { job?: unknown }).job !== job) return 0;
          this.run(["HDEL", imported, field]);
          return 1;
        }
        // lib/paypal-sales.ts PAYPAL_SETTLE: a completed payment written down, once, with every list it belongs in, in one step.
        if (key.startsWith("-- marktmorgen:paypal-settle:v1\n") && args[0] === "6" && args.length === 14) {
          const [, paid, handOver, watch, own, pending, sales, record, life, order, at, look, floor, salesLife] = args;
          if (this.run(["SET", paid, record, "NX", "EX", life]) === null) return 0;
          this.run(["ZADD", handOver, at, order]);
          this.run(["ZADD", watch, look, order]);
          this.run(["SADD", own, order]);
          this.run(["EXPIRE", own, life]);
          this.run(["ZREM", pending, order]);
          this.run(["ZADD", sales, at, order]);
          this.run(["ZREMRANGEBYSCORE", sales, "-inf", floor]);
          this.run(["EXPIRE", sales, salesLife]);
          return 1;
        }
        // lib/assistant-memory-store.ts MEMORY_WRITE: the notes written or deleted only while the change's lock is its own.
        if (key.startsWith("-- marktmorgen:amem-write:v1\n") && args[0] === "2" && args.length === 5) {
          const [, lock, notes, token, json] = args;
          // Every redis.call the script makes is an inner call Upstash bills (Claude 5 ibqho's note on #5112).
          this.scriptCalls += 1;
          if (this.run(["GET", lock]) !== token) return 0;
          this.scriptCalls += 1;
          this.run(json === "" ? ["DEL", notes] : ["SET", notes, json]);
          return 1;
        }
        // lib/assistant-memory-store.ts MEMORY_WRITE_LIVE: MEMORY_WRITE, only while the notes' store is still live.
        if (key.startsWith("-- marktmorgen:amem-write-live:v1\n") && args[0] === "4" && args.length === 10) {
          const [, lock, notes, live, erasing, token, json, field, statsId, ref] = args;
          // Every redis.call the script makes is an inner call Upstash bills.
          const call = (command: (string | number)[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          if (call(["GET", lock]) !== token) return 0;
          if (call(["HGET", erasing, field]) !== null) return -4;
          if (statsId === "") {
            const held = call(["GET", live]);
            if (held === null) return -4;
            if (held !== ref) return -5;
          } else {
            const raw = call(["GET", live]);
            if (raw === null) return -4;
            if (typeof raw !== "string") throw new Error("WRONGTYPE amem-write-live: the store's record");
            let record: unknown;
            try { record = JSON.parse(raw); } catch { return -3; }
            // cjson decodes a JSON array to a table too: only a value that is no table is unreadable (Claude 6 on #5112).
            if (!record || typeof record !== "object") return -3;
            if ((record as { statsId?: unknown }).statsId !== statsId) return -4;
          }
          call(json === "" ? ["DEL", notes] : ["SET", notes, json]);
          return 1;
        }
        // lib/assistant-memory-store.ts MEMORY_FORGET: the lock made the forgetting's own and the notes deleted in one step.
        if (key.startsWith("-- marktmorgen:amem-forget:v3\n") && args[0] === "2" && args.length === 5) {
          this.run(["SET", args[1], args[3], "EX", args[4]]);
          const length = this.run(["STRLEN", args[2]]);
          return [this.run(["DEL", args[2]]), length];
        }
        // lib/mail-clicks.ts NOTE_CLICK_IF_ALLOWED: consent and its link marker
        // are checked in the same Redis step that keeps the click.
        if (key.startsWith("-- marktmorgen:mail-click-if-allowed:v1\n") && args[0] === "3" && args.length === 9) {
          const [, marker, contacts, used, token, email, raw, campaign, seconds] = args;
          if (this.run(["GET", marker]) !== token || this.run(["HGET", contacts, email]) !== raw) return 0;
          this.run(["SADD", used, campaign]);
          this.run(["EXPIRE", used, seconds]);
          return 1;
        }
        // lib/mail-clicks.ts MAIL_CLICK_KEY_LIVE: a reader's link key, written only while they still allow it.
        if (key.startsWith("-- marktmorgen:mail-click-key-live:v1\n") && args[0] === "3" && args.length === 8) {
          const [, prints, contacts, marker, print, email, token, seconds] = args;
          if (this.run(["HGET", prints, print]) !== null) return 0;
          const raw = this.run(["HGET", contacts, email]);
          if (typeof raw !== "string") return 0;
          let row: unknown;
          try { row = JSON.parse(raw); } catch { return 0; }
          if (!row || typeof row !== "object" || Array.isArray(row)) return 0;
          const r = row as Record<string, unknown>;
          if (r.t !== token || r.agreed !== true || r.unsub === true || typeof r.clicks !== "string" || r.clicks === "") return 0;
          this.run(["SET", marker, token, "EX", seconds]);
          return 1;
        }
        // DR1: one provider receipt and its campaign counter, atomically.
        if (key.startsWith("-- marktmorgen:mail-report:v1\n") && args[0] === "1" && args.length === 7) {
          const [, daily, receipt, aggregate, count, expiry, limit] = args;
          const type = this.run(["TYPE", daily]);
          if (type !== "none" && type !== "hash") return -1;
          const old = this.run(["HGET", daily, receipt]);
          const total = this.run(["HGET", daily, aggregate]);
          if (total !== null && (!/^(0|[1-9][0-9]*)$/.test(String(total)) || Number(total) > 1_000_000_000)) return -1;
          if (old !== null) return old === count && total !== null && Number(total) >= Number(count) ? 2 : -1;
          if (Number(this.run(["HLEN", daily])) + (total === null ? 2 : 1) > Number(limit)) return -1;
          this.run(["HSET", daily, receipt, count]);
          this.run(["HINCRBY", daily, aggregate, count]);
          this.run(["EXPIREAT", daily, expiry]);
          return 1;
        }
        // CX-67: existing exposure reservation used by held-store company work.
        if (key.includes("local receiptField='case:'..ARGV[3]..':'..ARGV[4]") && args[0] === "1" && args.length === 9) {
          const [, ledger, review, binding, scope, id, rawCharge, rawLimit, rawFunded] = args;
          const amount = (raw: unknown): number | null => typeof raw === "string" && /^(0|[1-9][0-9]*)$/.test(raw) && Number.isSafeInteger(Number(raw)) && Number(raw) <= 1e12 ? Number(raw) : null;
          if (this.run(["TYPE", ledger]) !== "hash" || this.run(["TTL", ledger]) !== -1) return 0;
          if (this.run(["HGET", ledger, "review"]) !== review || this.run(["HGET", ledger, "policy"]) !== binding) return 0;
          const reserved = amount(this.run(["HGET", ledger, "reserved"]));
          const charge = amount(rawCharge), limit = amount(rawLimit), funded = amount(rawFunded);
          const slots = amount(this.run(["HGET", ledger, "slots:" + scope]));
          const field = "case:" + scope + ":" + id, raw = this.run(["HGET", ledger, field]);
          if (reserved === null || charge === null || limit === null || funded === null || funded <= 0 || slots === null || slots > funded || reserved > limit) return 0;
          if (raw !== null) return amount(raw) === charge && reserved >= charge && slots < funded ? 1 : 0;
          if (slots <= 0 || charge > limit - reserved) return 0;
          this.run(["HINCRBY", ledger, "slots:" + scope, -1]);
          this.run(["HSET", ledger, field, rawCharge]);
          this.run(["HINCRBY", ledger, "reserved", rawCharge]); return 1;
        }
        // CX-67: atomic held membership and aggregate observations.
        // lib/broadcasts.ts BROADCAST_HEADS: each email's record without its body ("size": its length in bytes; "read": up to its bound), -1 missing, -2 no body.
        if (key.startsWith("-- marktmorgen:broadcast-heads:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const mode = args[1 + count];
          const bounds = args.slice(2 + count);
          return keys.map((one, i) => {
            const raw = this.run(["GET", one]);
            if (raw === null || raw === undefined) return -1;
            if (typeof raw !== "string") throw new Error("WRONGTYPE");
            const at = raw.indexOf('"body":"');
            if (at < 0) return -2;
            const start = at + 8;
            let from = start;
            let head: string | null = null;
            for (;;) {
              const quote = raw.indexOf('"', from);
              if (quote < 0) break;
              let slashes = 0;
              while (raw[quote - 1 - slashes] === "\\") slashes += 1;
              if (slashes % 2 === 0) {
                if (quote > start) head = raw.slice(0, start) + raw.slice(quote);
                break;
              }
              from = quote + 1;
            }
            if (head === null) return -2;
            const bytes = new TextEncoder().encode(head);
            return mode === "size" ? bytes.length : new TextDecoder().decode(bytes.slice(0, Number(bounds[i])));
          });
        }
        // lib/webhooks.ts READ_DELIVERIES: each delivery read only while it is no larger than its bound, {0} at the first larger one.
        if (key.startsWith("-- marktmorgen:webhook-deliveries-read:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const bounds = args.slice(1 + count);
          const out: (string | null)[] = [];
          for (let i = 0; i < keys.length; i += 1) {
            const n = Number(this.run(["STRLEN", keys[i]]) ?? 0);
            if (n > Number(bounds[i])) return [0];
            const value = n > 0 ? this.run(["GET", keys[i]]) : null;
            out.push(typeof value === "string" ? value : null);
          }
          return [1, out];
        }
        if (key.startsWith("-- marktmorgen:held-state:v1\n") && args[0] === "2" && args.length === 6) {
          const [, index, month, held, ref, due] = args;
          if (Array.isArray(this.data.get(index)) && (this.data.get(index) as unknown[]).length === 0) this.data.delete(index);
          if (!["none", "zset"].includes(this.run(["TYPE", index]) as string) || !["none", "hash"].includes(this.run(["TYPE", month]) as string)) return -1;
          if (held === "1") this.run(["ZADD", index, due, ref]); else this.run(["ZREM", index, ref]);
          this.run(["HDEL", month, "complete"]); return 1;
        }
        if (key.startsWith("-- marktmorgen:held-month:v1\n") && args[0] === "2" && args.length === 6) {
          const [, index, month, day, complete, seconds] = args;
          if (Array.isArray(this.data.get(index)) && (this.data.get(index) as unknown[]).length === 0) this.data.delete(index);
          if (!["none", "zset"].includes(this.run(["TYPE", index]) as string) || !["none", "hash"].includes(this.run(["TYPE", month]) as string)) return -1;
          const raw = this.run(["HGET", month, "peak"]);
          if (raw !== null && !/^(0|[1-9][0-9]*)$/.test(String(raw))) return -1;
          const peak = Number(raw ?? 0);
          if (!Number.isSafeInteger(peak)) return -1;
          const count = this.run(["ZCARD", index]) as number;
          this.run(["HSET", month, "count", count, "peak", Math.max(count, peak), "day", day, "complete", complete]);
          this.run(["EXPIRE", month, seconds]); return 1;
        }
        // lib/held-stores.ts HELD_ONCE (DONO-3): a store counted once in a month, its mark and its count together.
        if (key.startsWith("-- marktmorgen:held-once:v1\n") && args[0] === "1" && args.length === 5) {
          const [, month, mark, field, seconds] = args;
          const type = this.run(["TYPE", month]);
          if (type !== "none" && type !== "hash") return -1;
          const raw = this.run(["HGET", month, field]);
          if (raw !== null && !/^(0|[1-9][0-9]*)$/.test(String(raw))) return -1;
          if (this.run(["HSETNX", month, mark, "1"]) === 1) this.run(["HINCRBY", month, field, 1]);
          this.run(["EXPIRE", month, seconds]); return 1;
        }
        // CX-67: one funded held-store reconfirmation per UTC day, site ceiling.
        if (key.startsWith("-- marktmorgen:held-recheck:v1\n") && args[0] === "1" && args.length === 5) {
          const [, ledger, ref, rawLimit, seconds] = args;
          const type = this.run(["TYPE", ledger]);
          if (type !== "none" && type !== "hash") return -1;
          const raw = this.run(["HGET", ledger, "count"]);
          if (type === "hash" && raw === null || raw !== null && !/^(0|[1-9][0-9]*)$/.test(String(raw))) return -1;
          const count = raw === null ? 0 : Number(raw), limit = Number(rawLimit);
          if (!Number.isSafeInteger(count) || count < 0 || count > limit) return -1;
          const seen = this.run(["HGET", ledger, ref]);
          if (seen !== null) return seen === "1" ? 0 : -1;
          if (count >= limit) return 0;
          this.run(["HINCRBY", ledger, "count", 1]);
          this.run(["HSET", ledger, ref, "1"]);
          this.run(["EXPIRE", ledger, seconds]); return 1;
        }

        // lib/creator-research-room.ts KEEP_RESEARCH_ANSWER: the answer kept only while the list is under its ceiling, in one step.
        if (key.startsWith("-- marktmorgen:research-answer-keep:v3\n") && args[0] === "1" && args.length === 10) {
          const [, list, max, row, today, share, perDay, reserve, account, plain] = args;
          const length = this.run(["LLEN", list]) as number;
          if (length >= Number(max)) return 0;
          let reserved = 0;
          for (const kept of this.run(["LRANGE", list, 0, -1]) as string[]) {
            if (!kept.includes('"reservedFor":"')) continue;
            reserved += 1;
            if (account !== "" && kept.includes(`"reservedFor":"${account}"`)) return "already";
          }
          if (account !== "" && reserved < Number(reserve)) return this.run(["LPUSH", list, row]);
          const room = Number(max) - Number(reserve);
          const anonymous = length - reserved;
          if (anonymous >= room) return 0;
          const cap = Math.max(1, Math.min(Number(perDay), Math.floor((room - anonymous) / Number(share))));
          return Number(today) > cap ? `busy:${cap}` : this.run(["LPUSH", list, plain]);
        }
        // lib/redis-lock.ts releaseLock and holdLock: the lock deleted, or made to last, only while it holds the token.
        if (key.startsWith("-- marktmorgen:release:v1\n") && args[0] === "1" && args.length === 3) {
          const [, lock, token] = args;
          return this.run(["GET", lock]) === token ? this.run(["DEL", lock]) : 0;
        }
        if (key.startsWith("-- marktmorgen:extend:v1\n") && args[0] === "1" && args.length === 4) {
          const [, lock, token, seconds] = args;
          return this.run(["GET", lock]) === token ? this.run(["EXPIRE", lock, seconds]) : 0;
        }
        // lib/auto-captions.ts COUNT_KEPT_ONCE: a case kept for a person counted only when its own mark is new.
        if (key.startsWith("-- marktmorgen:auto-captions-count-kept:v1\n") && args[0] === "2" && args.length === 5) {
          const [, counts, mark, kind, seconds] = args;
          if (this.run(["SET", mark, "1", "NX", "EX", seconds]) === null) return 0;
          this.run(["HINCRBY", counts, kind, 1]);
          this.run(["EXPIRE", counts, seconds]);
          return 1;
        }
        // lib/auto-captions.ts MARK_KEPT: a request marked kept only while its record is still the one read, keeping its time to live.
        if (key.startsWith("-- marktmorgen:auto-captions-kept:v1\n") && args[0] === "1" && args.length === 4) {
          const [, record, expected, next] = args;
          if (this.run(["GET", record]) !== expected) return 0;
          // Match SET KEEPTTL: no expiry extension or removal.
          this.data.set(record, next);
          return 1;
        }
        // lib/mail-drafts.ts DRAFT_DEL_HELD: a draft deleted only while its lease holds the writer's value.
        if (key.startsWith("-- marktmorgen:draft-del-held:v1\n") && args[0] === "2" && args.length === 5) {
          const [, drafts, lease, value, field] = args;
          if (this.run(["GET", lease]) !== value) return -1;
          return this.run(["HDEL", drafts, field]);
        }
        // lib/mail-drafts.ts DRAFT_SET_LIVE: a draft written only while its store is live (the rule of store-cache-live:v3)
        // and, for an edit, its lease still holds the writer's value (#5010 row 111). "gone" gone or erasing, -3 an owner's
        // record that does not parse, -1 the lease not ours; otherwise HSET's reply.
        if (key.startsWith("-- marktmorgen:draft-set-live:v1\n") && args[0] === "4" && args.length === 11) {
          const [, drafts, lease, live, erasing, value, field, json, erasingField, statsId, ref] = args;
          if (this.run(["HGET", erasing, erasingField]) !== null) return "gone";
          if (statsId === "") {
            if (this.run(["GET", live]) !== ref) return "gone";
          } else {
            const raw = this.run(["GET", live]);
            if (raw === null) return "gone";
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -3;
            }
            if (!record || typeof record !== "object") return -3;
            if ((record as { statsId?: unknown }).statsId !== statsId) return "gone";
          }
          if (value !== "" && this.run(["GET", lease]) !== value) return -1;
          return this.run(["HSET", drafts, field, json]);
        }
        // lib/calls.ts: a call lock's value swapped (take-over, renewal), and a hold written, only while the lock holds the value given.
        if (key.startsWith("-- marktmorgen:call-lock-swap:v1\n") && args[0] === "1" && args.length === 5) {
          const [, lock, from, to, seconds] = args;
          if (this.run(["GET", lock]) !== from) return 0;
          this.run(["SET", lock, to, "EX", seconds]);
          return 1;
        }
        // lib/auto-captions.ts: a captions record replaced, with its expiry, only while it is still the value read.
        if (key.startsWith("-- marktmorgen:captions-swap:v1\n") && args[0] === "1" && args.length === 5) {
          const [, record, from, to, seconds] = args;
          if (this.run(["GET", record]) !== from) return 0;
          this.run(["SET", record, to, "EX", seconds]);
          return 1;
        }
        // lib/auto-captions.ts: close the settled record and its listings only while it is still current.
        if (key.startsWith("-- marktmorgen:captions-close-owed:v1\n") &&
            ((args[0] === "2" && args.length === 5) || (args[0] === "3" && args.length === 6))) {
          const [count, record, queue] = args;
          const [from, id] = args.slice(Number(count) + 1);
          if (this.run(["GET", record]) !== from) return 0;
          if (count === "3") this.run(["SREM", args[3], id]);
          this.run(["ZREM", queue, id]);
          this.run(["DEL", record]);
          return 1;
        }
        // lib/share-settle.ts KEEP_MARKER_IF_LIVE: no owner ref is restored after store erasure.
        if (key.startsWith("-- marktmorgen:share-marker-live:v1\n") && args[0] === "3" && args.length === 7) {
          const [, identity, erasing, target, field, ref, value] = args;
          this.scriptCalls += 1;
          if (this.run(["EXISTS", identity]) === 0) return -1;
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erasing, field]) === 1) return -1;
          this.scriptCalls += 1;
          return this.run(["HSET", target, ref, value]);
        }
        // lib/sns-receipt.ts: an Amazon notice's receipt taken over, or marked done, only while it holds the value given.
        if (key.startsWith("-- marktmorgen:sns-receipt-swap:v1\n") && args[0] === "1" && args.length === 5) {
          const [, receipt, from, to, seconds] = args;
          if (this.run(["GET", receipt]) !== from) return 0;
          this.run(["SET", receipt, to, "EX", seconds]);
          return 1;
        }
        // lib/team.ts KEEP_LOG_IF_LIVE: the reference and erasing fence are checked at the personal write.
        if (key.startsWith("-- marktmorgen:team-log-live:v1\n") && args[0] === "3" && args.length === 8) {
          const [, identity, erasing, log, ref, field, entry, limit] = args;
          this.scriptCalls += 1;
          if (this.run(["GET", identity]) !== ref) return 0;
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erasing, field]) === 1) return 0;
          this.scriptCalls += 1;
          const n = this.run(["LPUSH", log, entry]);
          this.scriptCalls += 1;
          this.run(["LTRIM", log, "0", String(Number(limit) - 1)]);
          return n;
        }
        if (key.startsWith("-- marktmorgen:call-hold-if-locked:v1\n") && args[0] === "2" && args.length === 6) {
          const [, lock, diary, token, field, value] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          this.run(["HSET", diary, field, value]);
          return 1;
        }
        // The same fenced write, also fenced on the store (lib/storage-reservations.ts WRITE_LIVE): -1 when it is erased,
        // its id key holds another ref, or (a store from before ids, statsId given) its owner's record is another
        // store's; -2 for a record that does not parse.
        if (key.startsWith("-- marktmorgen:fenced-set-live:v3\n") && args[0] === "4" && args.length === 10) {
          const [, lock, target, live, erasing, token, value, field, statsId, ref] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          if (this.run(["HGET", erasing, field]) !== null) return -1;
          if (statsId === "") {
            if (this.run(["GET", live]) !== ref) return -1;
          } else {
            const raw = this.run(["GET", live]);
            if (raw === null) return -1;
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -2;
            }
            if (!record || typeof record !== "object") return -2;
            if ((record as { statsId?: unknown }).statsId !== statsId) return -1;
          }
          this.run(["SET", target, value]);
          return 1;
        }
        // The fenced writes of lib/redis-lock.ts that never fall back: modeled step for step.
        if (key.startsWith("-- marktmorgen:fenced-set:v1\n") && args[0] === "2" && args.length === 5) {
          const [, lock, target, token, value] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          this.run(["SET", target, value]);
          return 1;
        }
        // A submission door's first write (lib/submission-store.ts, SUBMISSION_DOOR_OPEN_WRITE): only while the lesson's live
        // entry and the buyer's bare entry are still there, then SET NX, and the entry takes the file's path.
        if (key.startsWith("-- marktmorgen:submission-door-open-write:v1\n") && args[0] === "3" && args.length === 10) {
          const [, door, who, live, id, entry, pathEntry, json, seconds, until] = args;
          if (this.run(["ZSCORE", live, id]) === null || this.run(["ZSCORE", who, entry]) === null) return 0;
          if (this.run(["SET", door, json, "EX", seconds, "NX"]) !== "OK") return 0;
          this.run(["ZADD", who, until, pathEntry]);
          this.run(["ZREM", who, entry]);
          return 1;
        }
        // A submission door put back after a refused vault step (lib/submission-store.ts, SUBMISSION_DOOR_PUT_BACK): only
        // while the buyer's index entry and the lesson's live entry are still there, then SET NX.
        if (key.startsWith("-- marktmorgen:submission-door-put-back:v1\n") && args[0] === "3" && args.length === 8) {
          const [, door, who, live, entry, id, json, seconds] = args;
          if (this.run(["ZSCORE", who, entry]) === null || this.run(["ZSCORE", live, id]) === null) return 0;
          if (Number(this.run(["EXISTS", door])) === 1) return 2;
          if (this.run(["SET", door, json, "EX", seconds]) !== "OK") throw new Error("a submission door was not put back");
          return 1;
        }
        // A submission's close (lib/submission-store.ts, SUBMISSION_CLOSE_WRITE): written only while the buyer's place and
        // entry are still there, and only when no record is.
        if (key.startsWith("-- marktmorgen:submission-close-write:v1\n") && ((args[0] === "4" && args.length === 13) || (args[0] === "5" && args.length === 15))) {
          const five = args[0] === "5";
          const [live, who, due, record, list] = args.slice(1, five ? 6 : 5);
          const [id, entry, keepUntil, until, liveSeconds, dueMember, json, seconds, listMember] = args.slice(five ? 6 : 5);
          if (this.run(["ZSCORE", live, id]) === null || this.run(["ZSCORE", who, entry]) === null) return 0;
          if (Number(this.run(["EXISTS", record])) === 1) return -1;
          this.run(["ZADD", live, "XX", keepUntil, id]);
          this.run(["EXPIRE", live, liveSeconds]);
          this.run(["ZADD", who, "XX", until, entry]);
          this.run(["EXPIRE", who, liveSeconds]);
          this.run(["ZADD", due, keepUntil, dueMember]);
          this.run(["SET", record, json, "EX", seconds]);
          if (five) {
            this.run(["ZADD", list, until, listMember]);
            this.run(["EXPIRE", list, liveSeconds]);
          }
          return 1;
        }
        // An agreement's record, written with its expiry only while the agreement's lock is the writer's (lib/agreement-store.ts, AGREEMENT_SAVE).
        if (key.startsWith("-- marktmorgen:agreement-save:v1\n") && args[0] === "2" && args.length === 6) {
          const [, lock, target, token, value, seconds] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          this.run(["SET", target, value, "EX", seconds]);
          return 1;
        }
        // The customer voice's summary, written only while its reading's lock is its own (lib/customer-voice.ts, VOICE_KEEP).
        if (key.startsWith("-- marktmorgen:voice-keep:v1\n") && args[0] === "2" && args.length === 6) {
          const [, lock, target, token, value, seconds] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          this.run(["SET", target, value, "EX", seconds]);
          this.run(["DEL", lock]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:fenced-set-new:v1\n") && args[0] === "2" && args.length === 5) {
          const [, lock, target, token, value] = args;
          if (this.run(["GET", lock]) !== token || Number(this.run(["EXISTS", target])) !== 0) return 0;
          this.run(["SET", target, value]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:fenced-del:v1\n") && Number(args[0]) >= 2 && args.length === Number(args[0]) + 2) {
          const count = Number(args[0]);
          const lock = args[1];
          const targets = args.slice(2, count + 1);
          if (this.run(["GET", lock]) !== args[count + 1]) return 0;
          for (const target of targets) this.run(["DEL", target]);
          return 1;
        }
        // lib/paypal-payouts.ts UNWATCH_IF_NONE_OPEN: a store out of the settling's set only while it has no open batch.
        if (key.startsWith("-- marktmorgen:paypal-unwatch-if-none:v1\n") && args[0] === "2" && args.length === 4) {
          this.scriptCalls += 1;
          if (Number(this.run(["HLEN", args[1]])) > 0) return 0;
          this.scriptCalls += 1;
          return this.run(["SREM", args[2], args[3]]);
        }
        // lib/paypal-sales.ts PAYPAL_WATCH_IF_LIVE: an order put back on a store's refund watch only while the store is live.
        if (key.startsWith("-- marktmorgen:paypal-watch-if-live:v1\n") && args[0] === "3" && args.length === 7) {
          const [, storeId, erasing, watch, field, score, order] = args;
          if (this.run(["EXISTS", storeId]) === 0 || this.run(["HEXISTS", erasing, field]) === 1) return -1;
          return this.run(["ZADD", watch, score, order]);
        }
        // lib/payment-request-store.ts: the observed request and every index deleted together, only by its holder.
        if (key.startsWith("-- marktmorgen:payreq-delete:v1\n") && args[0] === "6" && args.length === 11) {
          const [, lock, target, store, open, due, person, token, observed, id, member] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          if (this.run(["GET", target]) !== observed) return 2;
          for (const [at, index] of [store, open, due, person].entries()) {
            this.live(index);
            const value = this.data.get(index);
            // Redis removes an empty zset; the stand-in retains its empty array.
            const kind = Array.isArray(value) && value.length === 0 ? "none" : this.run(["TYPE", index]);
            if (kind !== "none" && kind !== (at === 3 ? "set" : "zset")) return 3;
          }
          this.run(["ZREM", store, id]); this.run(["ZREM", open, id]); this.run(["ZREM", due, member]);
          this.run(["SREM", person, id]); this.run(["DEL", target]);
          return 1;
        }
        // lib/payment-request-store.ts SAVE: a request's record written only while its write lock is the writer's,
        // "new" only when absent, "edit" only over the record still there, with its open entry and reminder in step.
        if (key.startsWith("-- marktmorgen:payreq-save:v1\n") && args[0] === "4" && args.length === 13) {
          const [, lock, target, open, due, token, mode, value, seconds, id, openScore, member, dueScore] = args;
          if (this.run(["GET", lock]) !== token) return 0;
          const there = Number(this.run(["EXISTS", target]));
          if ((mode === "new" && there !== 0) || (mode !== "new" && there !== 1)) return 2;
          this.run(["SET", target, value, "EX", seconds]);
          if (mode === "edit") {
            this.run(openScore === "" ? ["ZREM", open, id] : ["ZADD", open, openScore, id]);
            this.run(dueScore === "" ? ["ZREM", due, member] : ["ZADD", due, dueScore, member]);
          }
          return 1;
        }
        if (key.startsWith("-- marktmorgen:pause-due-observation:v1\n") && args[0] === "1" && args.length === 3) {
          const [,target,deadline]=args;
          if(!/^(0|[1-9][0-9]*)$/.test(deadline)||Number(deadline)>1_000_000_000_000)return [-1];
          this.live(target);
          const value=this.data.get(target);
          if(value===undefined)return [];
          if(!Array.isArray(value))return [-1];
          const refs=this.run(["ZRANGEBYSCORE",target,"-inf",deadline,"LIMIT",0,200]) as string[];
          return refs.some(ref=>ref.length===0||new TextEncoder().encode(ref).length>1280)?[-1]:refs;
        }
        if (key.startsWith("-- marktmorgen:pause-observation:v1\n") && args[0] === "1" && args.length === 2) {
          const target = args[1];
          this.live(target);
          const current = this.data.get(target);
          if (current === undefined) return [0];
          if (typeof current !== "string") return [-1];
          const bytes = new TextEncoder().encode(current);
          const bounded = bytes.slice(0, 4097);
          if (bounded.length === 0 || bounded.length > 4096) return [-1];
          return [1, new TextDecoder().decode(bounded)];
        }
        if (key.startsWith("-- marktmorgen:pause-worker-notice:v1\n") && args[0] === "2" && args.length === 7) {
          const [, target, due, ref, expected, next, rawNow] = args;
          const now = Number(rawNow);
          if (target === due || !Number.isSafeInteger(now) || now <= 0) return 0;
          this.live(target); this.live(due);
          const current = this.data.get(target), index = this.data.get(due);
          if (current !== undefined && typeof current !== "string") throw new Error("WRONGTYPE");
          if (current !== expected) return 0;
          let p: Record<string, unknown>, q: Record<string, unknown>;
          try { p = JSON.parse(current as string); q = JSON.parse(next); } catch { return 0; }
          const fields = ["subscription", "customer", "paymentMethod", "tier", "from", "until", "told"];
          if (!p || !q || typeof p !== "object" || typeof q !== "object" ||
              Object.keys(p).some(k => !fields.includes(k)) || Object.keys(q).length !== 7 ||
              Object.keys(q).some(k => !fields.includes(k)) || (p.told !== undefined && p.told !== 0) ||
              q.told !== now || typeof p.until !== "number" || p.until <= now ||
              fields.some(k => k !== "told" && p[k] !== q[k])) return 0;
          if (index !== undefined && (!Array.isArray(index) || (index.length > 0 && typeof index[0] !== "object"))) throw new Error("WRONGTYPE");
          if (this.run(["ZSCORE", due, ref]) !== luaText(p.until)) return 0;
          // Match SET KEEPTTL: no expiry extension or removal.
          this.data.set(target, next);
          return 1;
        }

        if (key.startsWith("-- marktmorgen:pause-worker-forget:v1\n") && args[0] === "2" && args.length === 6) {
          const [, target, due, ref, mode, expected] = args;
          if (target === due) return 0;
          this.live(target); this.live(due);
          const current = this.data.get(target), index = this.data.get(due);
          if (current !== undefined && typeof current !== "string") throw new Error("WRONGTYPE");
          const removeDue = () => {
            if (index !== undefined && (!Array.isArray(index) || (index.length > 0 && typeof index[0] !== "object"))) throw new Error("WRONGTYPE");
            this.run(["ZREM", due, ref]);
          };
          if (mode === "missing") {
            if (current !== undefined) return 0;
            removeDue(); return 1;
          }
          if (mode !== "known" || current !== expected || typeof current !== "string" ||
              current.length === 0 || new TextEncoder().encode(current).length > 4096) return 0;
          let p: { funding?: unknown; until?: unknown };
          try { p = JSON.parse(current as string); } catch { return 0; }
          if (!p || typeof p !== "object" || Object.hasOwn(p, "funding") || typeof p.until !== "number") return 0;
          if (index !== undefined && (!Array.isArray(index) || (index.length > 0 && typeof index[0] !== "object"))) throw new Error("WRONGTYPE");
          if (this.run(["ZSCORE", due, ref]) !== luaText(p.until)) return 0;
          this.run(["DEL", target]); removeDue(); return 1;
        }

        // lib/review-ai-summary.ts KEEP_REVIEW_SUMMARY: the summary and its week kept only while the reviews' mark is the one read.
        if (key.startsWith("-- marktmorgen:review-summary-keep:v1\n") && args[0] === "4" && args.length === 10) {
          const [, mark, summary, last, lock, expected, value, seconds, at, mine] = args;
          this.live(mark); this.live(lock);
          const held = this.data.get(mark), locked = this.data.get(lock);
          if ((held !== undefined && typeof held !== "string") || (locked !== undefined && typeof locked !== "string")) throw new Error("WRONGTYPE");
          if ((held ?? "-") !== expected) return 0;
          if (locked !== mine) return 0;
          this.run(["SET", summary, value, "EX", seconds]);
          this.run(["SET", last, at, "EX", seconds]);
          return 1;
        }

        if (key.startsWith("-- marktmorgen:ab-sale:v1\n") && args[0] === "2" && args.length === 6) {
          const [, target, marker, version, rawCents, rawSquare] = args;
          this.live(target); this.live(marker);
          const held = this.data.get(target), mark = this.data.get(marker);
          if (held !== undefined && !(held instanceof Map)) return -1;
          if (mark !== undefined && typeof mark !== "string") return -1;
          if (mark !== undefined) return 0;
          if (version !== "a" && version !== "b") return -1;
          const integer = (raw: string): number | null => /^\d+$/.test(raw) && Number.isSafeInteger(Number(raw)) ? Number(raw) : null;
          const cents = integer(rawCents), square = integer(rawSquare);
          const invalid = () => {
            this.hash(target).set("invalid", "1");
            this.until.set(target, this.clock() + 34560000 * 1000);
            return -1;
          };
          if (!cents || !square) return invalid();
          const fields = [`s${version}`, `r${version}`, `q${version}`];
          const additions = [1, cents, square];
          const values: number[] = [];
          for (let i = 0; i < fields.length; i++) {
            const raw = held instanceof Map ? held.get(fields[i]) : undefined;
            const value = raw === undefined ? 0 : integer(raw);
            if (value === null || value > Number.MAX_SAFE_INTEGER - additions[i]) return invalid();
            values.push(value + additions[i]);
          }
          fields.forEach((field, i) => this.hash(target).set(field, String(values[i])));
          this.until.set(target, this.clock() + 34560000 * 1000);
          this.data.set(marker, "1");
          this.until.set(marker, this.clock() + 3456000 * 1000);
          return 1;
        }
        // lib/page-funnel-store.ts SAVE_STORE_PAGE_FUNNEL: the store-live guard (v3: a store with an id's id key must hold its ref, -5 when it holds another, the store moved; -4 when gone or being erased), then funnel-save:v1's body.
        if (key.startsWith("-- marktmorgen:funnel-save-live:v3\n") && args[0] === "3" && args.length === 11) {
          const [, target, live, erasing, id, body, max, mode, field, statsId, ref] = args;
          if (this.run(["HGET", erasing, field]) !== null) return -4;
          if (statsId === "") {
            const held = this.run(["GET", live]);
            if (held === null) return -4;
            if (held !== ref) return -5;
          } else {
            const raw = this.run(["GET", live]);
            if (raw === null) return -4;
            if (typeof raw !== "string") throw new Error("WRONGTYPE funnel-save-live: the store's record");
            let record: unknown;
            try { record = JSON.parse(raw); } catch { return -3; }
            if (!record || typeof record !== "object" || Array.isArray(record)) return -3;
            if ((record as { statsId?: unknown }).statsId !== statsId) return -4;
          }
          return this.run(["EVAL", `-- marktmorgen:funnel-save:v1\n`, "1", target, id, body, max, mode]);
        }
        if (key.startsWith("-- marktmorgen:funnel-save:v1\n") && args[0] === "1" && args.length === 6) {
          const target = args[1];
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && !(held instanceof Map)) return -3;
          const exists = held instanceof Map && held.has(args[2]);
          if (args[5] === "new") {
            if (exists) return -2;
            if (held instanceof Map && held.size >= Number(args[4])) return 0;
          } else if (args[5] !== "edit" || !exists) return -2;
          try {
            const incoming = JSON.parse(args[3]);
            if (!incoming || typeof incoming !== "object" || incoming.id !== args[2] || typeof incoming.slug !== "string") return -3;
            if (held instanceof Map) for (const [id, raw] of held) {
              const row = JSON.parse(raw);
              if (!row || typeof row !== "object" || row.id !== id || typeof row.slug !== "string") return -3;
              if (id !== args[2] && row.slug.toLowerCase() === incoming.slug.toLowerCase()) return -1;
            }
          } catch { return -3; }
          this.hash(target).set(args[2], args[3]);
          return 1;
        }
        // lib/saved-block-store.ts SAVE_SECTION, and SAVE_STORE_SECTION: the same write behind the store's fence (the rule
        // of store-cache-live:v3; #5010 row 126). -4 gone, erasing or moved, -5 an owner's record that does not parse.
        if ((key.startsWith("-- marktmorgen:saved-section:v1\n") && args[0] === "1" && args.length === 6) ||
          (key.startsWith("-- marktmorgen:saved-store-section:v1\n") && args[0] === "3" && args.length === 11)) {
          const fenced = args[0] === "3";
          if (fenced) {
            const [, , live, erasing, , , , , erasingField, statsId, ref] = args;
            if (this.run(["HGET", erasing, erasingField]) !== null) return -4;
            if (statsId === "") {
              if (this.run(["GET", live]) !== ref) return -4;
            } else {
              const raw = this.run(["GET", live]);
              if (raw === null) return -4;
              let record: unknown;
              try {
                record = JSON.parse(String(raw));
              } catch {
                return -5;
              }
              if (!record || typeof record !== "object") return -5;
              if ((record as { statsId?: unknown }).statsId !== statsId) return -4;
            }
          }
          const target = args[1];
          const [id, json, limit, mode] = args.slice(fenced ? 4 : 2);
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && !(held instanceof Map)) return -3;
          const exists = held instanceof Map && held.has(id);
          if (mode === "new") {
            if (exists) return -2;
            if (held instanceof Map && held.size >= Number(limit)) return 0;
          } else if (mode !== "edit" || !exists) return -2;
          this.hash(target).set(id, json);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:esync-enqueue:v1\n")) {
          const keyCount = Number(args[0]);
          const [job, log, queue, marks] = args.slice(1, 1 + keyCount);
          const [print, consent, record, ttl, id, logSize, now, member] = args.slice(1 + keyCount);
          if (marks) {
            const deleted = this.run(["HGET", marks, print]);
            if (deleted !== null) {
              if (typeof deleted !== "string" || !/^\d{1,12}$/.test(deleted)) return "unknown";
              if (consent === "" || Number(consent) <= Number(deleted)) return "erased";
            }
          }
          this.run(["SET", job, record, "EX", ttl]);
          this.run(["LPUSH", log, id]);
          const overflow = this.run(["LRANGE", log, logSize, -1]);
          this.run(["ZADD", queue, now, member]);
          return overflow;
        }
        // lib/funnel-share-store.ts CREATE_STORE_SHARE: CREATE_SHARE only while the store's erasing mark is absent and its id
        // key still names the admitted owner ref (-4 otherwise, nothing written).
        if (key.startsWith("-- marktmorgen:funnel-share-live:v2\n") && args[0] === "4" && args.length === 14) {
          const [, list, lookup, idKey, erasing, id, meta, rec, sum, bundle, limit, ttl, field, ref] = args;
          this.live(idKey);
          if (this.run(["HGET", erasing, field]) !== null) return -4;
          if (this.run(["GET", idKey]) !== ref) return -4;
          this.live(list);
          this.live(lookup);
          const held = this.data.get(list);
          if (held !== undefined && !(held instanceof Map)) return -3;
          if (this.data.has(lookup) || (held instanceof Map && held.has(id))) return -2;
          if (held instanceof Map && held.size >= Number(limit)) return 0;
          this.hash(list).set(id, meta);
          const record = this.hash(lookup);
          record.set("rec", rec);
          record.set("sum", sum);
          record.set("bundle", bundle);
          this.until.set(lookup, this.clock() + Number(ttl) * 1000);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:funnel-share:v1\n") && args[0] === "2" && args.length === 10) {
          const [, list, lookup, id, meta, rec, sum, bundle, limit, ttl] = args;
          this.live(list);
          this.live(lookup);
          const held = this.data.get(list);
          if (held !== undefined && !(held instanceof Map)) return -3;
          if (this.data.has(lookup) || (held instanceof Map && held.has(id))) return -2;
          if (held instanceof Map && held.size >= Number(limit)) return 0;
          this.hash(list).set(id, meta);
          const record = this.hash(lookup);
          record.set("rec", rec);
          record.set("sum", sum);
          record.set("bundle", bundle);
          this.until.set(lookup, this.clock() + Number(ttl) * 1000);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:order-admission:v3\n") && args[0] === "4" && args.length === 12) {
          const [, countKey, openKey, roomKey, heldKey, rawLimit, rawN, rawHour, rawOldest, keep, rawRoom, rawBytes] = args;
          for (const k of [countKey, openKey, roomKey, heldKey]) this.live(k);
          const limit = Number(rawLimit), n = Number(rawN), hour = Number(rawHour), oldest = Number(rawOldest), room = Number(rawRoom), bytes = Number(rawBytes);
          if (![limit, n, hour, oldest, room, bytes].every(Number.isFinite) || n < 1 || bytes < 0) return -1;
          const ledger = this.data.get(roomKey);
          const used = ledger instanceof Map ? Number(ledger.get("#") ?? "0") : 0;
          if (!Number.isFinite(used)) return -1;
          const raw = this.data.get(countKey);
          const counted = raw === undefined ? 0 : Number(raw);
          if (!Number.isFinite(counted)) return -1;
          const sumOf = (target: string) => {
            const hours = this.hash(target);
            let sum = 0;
            for (const [at, value] of [...hours]) {
              const when = Number(at), v = Number(value) || 0;
              if (!Number.isFinite(when) || when < oldest || v <= 0) hours.delete(at);
              else sum += v;
            }
            return hours === undefined ? 0 : sum;
          };
          const open = sumOf(openKey);
          const holding = sumOf(heldKey);
          if (counted + open + n > limit) return 0;
          if (used + holding + bytes > room) return 2;
          const hours = this.hash(openKey), held = this.hash(heldKey);
          hours.set(String(hour), String((Number(hours.get(String(hour))) || 0) + n));
          held.set(String(hour), String((Number(held.get(String(hour))) || 0) + bytes));
          this.until.set(openKey, this.clock() + Number(keep) * 1000);
          this.until.set(heldKey, this.clock() + Number(keep) * 1000);
          return 1;
        }
        // lib/order-admission.ts MOVE_HELD_ORDERS: the orders held for an unknown window moved into its count in
        // one step, nothing written unless both keys read as whole counts.
        if (key.startsWith("-- marktmorgen:orders-held-move:v1\n") && args[0] === "2" && args.length === 4) {
          const [, pending, count, rawKeep] = args;
          const whole = (raw: string) => raw.length <= 15 && (raw === "0" || /^-?[1-9]\d*$/.test(raw)) ? Number(raw) : null;
          const raw = this.run(["GET", pending]);
          if (raw === null) return 0;
          const n = whole(String(raw));
          if (n === null || n < 0) return -1;
          const have = this.run(["GET", count]);
          if (have !== null && whole(String(have)) === null) return -1;
          const keep = Number(rawKeep);
          if (rawKeep.trim() === "" || !Number.isFinite(keep) || keep < 1) return -1;
          this.run(["DEL", pending]);
          if (n === 0) return 0;
          this.run(["INCRBY", count, n]);
          this.run(["EXPIRE", count, keep]);
          return n;
        }
        // lib/orders.ts COUNT_ORDER: an order's mark and its count written in one step, nothing written unless the
        // count reads as a whole number (a hash or other type there is an error before any write, as GET's in Redis).
        if (key.startsWith("-- marktmorgen:orders-count:v1\n") && args[0] === "2" && args.length === 6) {
          const [, mark, count, rawMark, rawKeep, rawN] = args;
          // Its three numbers are read as plain decimal digits only, and refused loudly otherwise (scriptDigits).
          const [seconds, keep, n] = [rawMark, rawKeep, rawN].map((raw) => scriptDigits(raw, "COUNT_ORDER"));
          if (seconds < 1 || keep < 1 || (n !== 0 && n !== 1)) return -1;
          if (n === 1) {
            const have = this.run(["GET", count]);
            if (have !== null && (String(have).length > 15 || (have !== "0" && !/^[1-9]\d*$/.test(String(have))))) return -1;
          }
          if (this.run(["SET", mark, "1", "NX", "EX", String(seconds)]) === null) return 0;
          if (n === 0) return 0;
          const made = this.run(["INCR", count]);
          this.run(["EXPIRE", count, String(keep)]);
          return made;
        }
        if (key.startsWith("-- marktmorgen:order-admission-settle:v2\n") && args[0] === "2" && args.length === 6) {
          const [, openKey, heldKey, field, rawN, rawBytes] = args;
          this.live(openKey);
          this.live(heldKey);
          const n = Number(rawN), bytes = Number(rawBytes);
          const open = this.data.get(openKey);
          if (!(open instanceof Map) || !Number.isFinite(n) || n < 1 || !Number.isFinite(bytes) || bytes < 0) return 0;
          const count = Number(open.get(field)) || 0;
          if (count <= 0) return 0;
          if (count <= n) open.delete(field);
          else open.set(field, String(count - n));
          const held = this.data.get(heldKey);
          if (held instanceof Map) {
            const kept = Number(held.get(field)) || 0;
            if (kept <= bytes) held.delete(field);
            else held.set(field, String(kept - bytes));
          }
          return 1;
        }
        // lib/calendar-sync.ts, KEEP_COPY: the feed's copy written only while the store's calendar settings exist, and
        // only when nobody it names was deleted from the store (their prints in KEYS[3]); one was: the copy goes, 2.
        if (key.startsWith("-- marktmorgen:calendar-copy:v2\n") && args[0] === "3" && args.length >= 6) {
          const [, settings, copy, erased, value, seconds, ...prints] = args;
          this.live(settings);
          this.scriptCalls += 1;
          if (!this.data.has(settings)) return 0;
          if (prints.length) {
            this.scriptCalls += 1;
            const found = this.run(["HMGET", erased, ...prints]) as unknown[];
            if (found.some((one) => one !== null)) {
              this.scriptCalls += 1;
              this.run(["DEL", copy]);
              return 2;
            }
          }
          this.scriptCalls += 1;
          this.run(["SET", copy, value, "EX", seconds]);
          return 1;
        }
        // lib/suppression.ts ERASED_WITHIN: a deleted person's print read against Redis's clock (this stand-in's).
        if (key.startsWith("-- marktmorgen:erased-within:v1\n") && args[0] === "1" && args.length === 4) {
          // Each call billed right before it runs: the TIME only when the print is a second (issue #5918, item 10).
          this.scriptCalls += 1;
          const at = this.run(["HGET", args[1], args[2]]);
          if (at === null || at === undefined) return 0;
          if (!/^\d+$/.test(String(at))) return -1;
          this.scriptCalls += 1;
          return Number(at) >= Math.floor(this.clock() / 1000) - Number(args[3]) ? 1 : 0;
        }
        // lib/path-lead.ts PATH_LEAD_COUNT: nothing for an address deleted from the store (-2); otherwise the erasure
        // note, then the mark, and the count only with the mark; -1 when the record or the notes are of another type.
        if (key.startsWith("-- marktmorgen:path-lead-count:v2\n") && args[0] === "4" && args.length === 11) {
          const [, notes, mark, life, erased, score, cutoff, noteSeconds, seconds, field, print] = args;
          // Each call billed right before it runs, as Upstash bills a call that fails and Redis runs none after the script
          // stops (issue #5918, item 8: two and three were billed at once, so a record of another kind billed a TYPE that
          // never ran).
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erased, print]) === 1) return -2;
          this.scriptCalls += 1;
          const held = this.run(["TYPE", life]);
          if (held !== "none" && held !== "hash") return -1;
          this.scriptCalls += 1;
          const kind = this.run(["TYPE", notes]);
          if (kind !== "none" && kind !== "zset") return -1;
          this.scriptCalls += 1;
          this.run(["ZADD", notes, score, mark]);
          this.scriptCalls += 1;
          this.run(["ZREMRANGEBYSCORE", notes, "-inf", cutoff]);
          this.scriptCalls += 1;
          this.run(["EXPIRE", notes, noteSeconds]);
          this.scriptCalls += 1;
          if (this.run(["SET", mark, "1", "NX", "EX", seconds]) === null) return 0;
          this.scriptCalls += 1;
          return this.run(["HINCRBY", life, field, "1"]);
        }
        // lib/tier-benefits.ts BENEFIT_MARK: one person's benefit marks written only while they are not on the store's
        // list of the deleted; -1 when they are, otherwise each HSETNX's reply and the SADD's.
        if (key.startsWith("-- marktmorgen:benefit-mark:v1\n") && args[0] === "3" && args.length >= 8 && (args.length - 6) % 2 === 0) {
          const [, marks, who, erased, print, person, ...pairs] = args;
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erased, print]) === 1) return -1;
          const out: unknown[] = [];
          for (let i = 0; i < pairs.length; i += 2) out.push(this.run(["HSETNX", marks, pairs[i], pairs[i + 1]]));
          out.push(this.run(["SADD", who, person]));
          return out;
        }
        // lib/calendar-sync.ts CALENDAR_CONFIG_SWAP: a store's calendar settings written only over the exact text they
        // were read as ("1"), or only while still absent ("0"); 0 when changed since (issue #3984).
        if (key.startsWith("-- marktmorgen:calendar-config-swap:v1\n") && args[0] === "1" && args.length === 5) {
          const [, settings, present, expected, value] = args;
          this.scriptCalls += 1;
          const now = this.run(["GET", settings]);
          if (present === "1" ? now !== expected : now !== null) return 0;
          this.scriptCalls += 1;
          this.run(["SET", settings, value]);
          return 1;
        }
        // lib/discord-store.ts DROP_SERVER_IF_EMPTY: the server, its products' roles and its people's list deleted only
        // while nobody is on the list; -1, nothing deleted, when anybody is.
        if (key.startsWith("-- marktmorgen:discord-drop-server-if-empty:v1\n") && args[0] === "3" && args.length === 4) {
          const [, server, products, members] = args;
          this.scriptCalls += 1;
          if (this.run(["HLEN", members]) !== 0) return -1;
          this.scriptCalls += 1;
          return this.run(["DEL", server, products, members]);
        }
        // lib/discord-store.ts FORGET_PEOPLE: a server's people read, each deleted only while their row is the one read,
        // each address link only while it points at them; the people and links deleted and the people left.
        if (key.startsWith("-- marktmorgen:discord-forget-people:v1\n") && Number(args[0]) >= 2 && args.length === 1 + Number(args[0]) + 1 + 2 * (Number(args[0]) - 2)) {
          const n = Number(args[0]);
          const [members, due, ...links] = args.slice(1, 1 + n);
          const [sid, ...pairs] = args.slice(1 + n);
          this.scriptCalls += 1;
          let gone = 0;
          let unlinked = 0;
          links.forEach((link, i) => {
            const [id, row] = [pairs[2 * i], pairs[2 * i + 1]];
            if (this.run(["GET", link]) === id) unlinked += this.run(["DEL", link]) as number;
            if (this.run(["HGET", members, id]) === row) {
              gone += this.run(["HDEL", members, id]) as number;
              this.run(["ZREM", due, `${sid}|${id}`]);
            }
          });
          return [gone, unlinked, this.run(["HLEN", members])];
        }
        // lib/suppression.ts ERASED_PRINT: a deleted person's print, at the second on Redis's clock (this stand-in's).
        if (key.startsWith("-- marktmorgen:erased-print:v1\n") && args[0] === "1" && args.length === 3) {
          this.scriptCalls += 2;
          return this.run(["HSET", args[1], args[2], String(Math.floor(this.clock() / 1000))]);
        }
        // lib/store-readings.ts, READING_COPY: a reading kept only when nobody it names was deleted from the store;
        // the places of those who were answered, and the copy gone.
        if (key.startsWith("-- marktmorgen:reading-copy:v1\n") && args[0] === "2" && args.length >= 6) {
          const [, copy, erased, value, seconds, ...prints] = args;
          this.scriptCalls += 1;
          const found = this.run(["HMGET", erased, ...prints]) as unknown[];
          const gone = found.flatMap((one, i) => (one !== null ? [i + 1] : []));
          this.scriptCalls += 1;
          if (gone.length) this.run(["DEL", copy]);
          else this.run(["SET", copy, value, "EX", seconds]);
          return gone;
        }
        // lib/store-live-copy.ts, KEEP_UNLESS_ERASED_LIVE: READING_COPY behind the store's fence in the same step:
        // the store's key gone, no longer holding its ref, or its erasing mark set, the copy goes and [0] is answered.
        if (key.startsWith("-- marktmorgen:reading-copy-live:v3\n") && args[0] === "4" && args.length >= 11) {
          const [, live, erasing, copy, erased, field, value, seconds, statsId, ref, ...prints] = args;
          // Each call billed right before it runs: no GET when the erasing mark is there (issue #5918, item 10).
          this.scriptCalls += 1;
          let alive = this.run(["HGET", erasing, field]) === null;
          if (alive) this.scriptCalls += 1;
          if (alive && statsId === "") alive = this.run(["GET", live]) === ref;
          else if (alive) {
            const raw = this.run(["GET", live]);
            if (raw !== null) {
              let record: unknown;
              try {
                record = JSON.parse(String(raw));
              } catch {
                return -1;
              }
              if (!record || typeof record !== "object" || Array.isArray(record)) return -1;
              alive = (record as { statsId?: unknown }).statsId === statsId;
            } else alive = false;
          }
          if (!alive) {
            this.scriptCalls += 1;
            this.run(["DEL", copy]);
            return [0];
          }
          this.scriptCalls += 1;
          const found = this.run(["HMGET", erased, ...prints]) as unknown[];
          const gone = found.flatMap((one, i) => (one !== null ? [i + 1] : []));
          this.scriptCalls += 1;
          if (gone.length) this.run(["DEL", copy]);
          else this.run(["SET", copy, value, "EX", seconds]);
          return gone;
        }
        // lib/paypal-delivery.ts, KEEP_RECEIPT: a receipt kept and noted for the person's deletion, unless their print
        // says they were deleted at or after the payment (0, nothing written); else [1 when this SET kept it or 0, the
        // receipt kept], the second dropped when nothing is kept, as Redis ends a Lua table at its first nil.
        if (key.startsWith("-- marktmorgen:paypal-receipt-keep:v1\n") && args[0] === "3" && args.length === 11) {
          const [, receipt, erased, notes, value, seconds, print, paidAt, score, oldest, notesSeconds] = args;
          this.scriptCalls += 1;
          const at = this.run(["HGET", erased, print]);
          if (at !== null && !(String(at).trim() !== "" && Number.isFinite(Number(at)) && Number(at) < Number(paidAt))) return 0;
          // Each call billed right before it runs: notes of another kind stop the script at the ZADD (issue #5918, item 10).
          this.scriptCalls += 1;
          this.run(["ZADD", notes, score, receipt]);
          this.scriptCalls += 1;
          this.run(["ZREMRANGEBYSCORE", notes, "-inf", oldest]);
          this.scriptCalls += 1;
          this.run(["EXPIRE", notes, notesSeconds]);
          this.scriptCalls += 1;
          const written = this.run(["SET", receipt, value, "NX", "EX", seconds]);
          this.scriptCalls += 1;
          const kept = this.run(["GET", receipt]);
          return kept === null ? [written === "OK" ? 1 : 0] : [written === "OK" ? 1 : 0, kept];
        }
        // The link's two identity reads and write mirror paypal-link-live:v2, including the legacy byte cap.
        if (key.startsWith("-- marktmorgen:paypal-link-live:v2\n") && args[0] === "3" && args.length === 9) {
          const [, live, erasing, link, field, value, statsId, ref, byteCap] = args;
          // Each call billed right before it runs: no second read when the erasing mark is there (issue #5918, item 10).
          this.scriptCalls += 1;
          if (this.run(["HGET", erasing, field]) !== null) return 0;
          this.scriptCalls += 1;
          if (statsId === "") {
            if (this.run(["GET", live]) !== ref) return 0;
          } else {
            const raw = this.run(["GETRANGE", live, 0, byteCap]);
            if (typeof raw !== "string" || raw === "" || new TextEncoder().encode(raw).byteLength > Number(byteCap)) return 0;
            let record: unknown;
            try { record = JSON.parse(raw); } catch { return 0; }
            if (!record || typeof record !== "object" || Array.isArray(record) || (record as { statsId?: unknown }).statsId !== statsId) return 0;
          }
          this.scriptCalls += 1;
          this.run(["SET", link, value]);
          return 1;
        }
        // lib/paypal-payouts.ts MARK_MANUAL_IF_LIVE: a batch marked for the creator's own check and counted for the
        // month, in one step, only while the store is live (-1, nothing written); {0, 0} when it already carries the mark
        // or is there no more, otherwise {HSET's answer, 1} with the month's "manual" count gone up (Claude 5 idCF's MEDIUM on #5074).
        if (key.startsWith("-- marktmorgen:paypal-manual-mark:v1\n") && args[0] === "4" && args.length === 11) {
          const [, live, erasing, open, month, field, batch, value, statsId, ref, seconds] = args;
          this.scriptCalls += 1;
          if (this.run(["HGET", erasing, field]) !== null) return -1;
          this.scriptCalls += 1;
          if (statsId === "") {
            if (this.run(["GET", live]) !== ref) return -1;
          } else {
            const raw = this.run(["GET", live]);
            if (raw === null) return -1;
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -1;
            }
            if (!record || typeof record !== "object" || Array.isArray(record) || (record as { statsId?: unknown }).statsId !== statsId) return -1;
          }
          this.scriptCalls += 1;
          const kept = this.run(["HGET", open, batch]);
          if (kept === null) return [0, 0];
          {
            let marked = false;
            try {
              const parsed = JSON.parse(String(kept)) as unknown;
              marked = Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed) && (parsed as { m?: unknown }).m === 1;
            } catch {
              marked = false;
            }
            if (marked) return [0, 0];
          }
          this.scriptCalls += 1;
          const held = this.run(["HSET", open, batch, value]);
          this.scriptCalls += 1;
          this.run(["HINCRBY", month, "manual", "1"]);
          this.scriptCalls += 1;
          this.run(["EXPIRE", month, seconds]);
          return [held, 1];
        }
        // lib/paypal-payouts.ts KEEP_OPEN_IF_LIVE: an open PayPal batch written (and its store watched) only while the
        // store is live; -1, nothing written, when it is gone, being erased or (from before ids) its owner's record is
        // another store's.
        if (key.startsWith("-- marktmorgen:paypal-open-live:v3\n") && args[0] === "4" && args.length === 11) {
          const [, live, erasing, open, stores, field, batch, value, sid, statsId, ref] = args;
          // Each call billed right before it runs: no second read when the erasing mark is there, and no SADD when the HSET
          // is refused (issue #5918, item 10).
          this.scriptCalls += 1;
          if (this.run(["HGET", erasing, field]) !== null) return -1;
          this.scriptCalls += 1;
          if (statsId === "") {
            if (this.run(["GET", live]) !== ref) return -1;
          } else {
            const raw = this.run(["GET", live]);
            if (raw === null) return -1;
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -1;
            }
            if (!record || typeof record !== "object" || Array.isArray(record) || (record as { statsId?: unknown }).statsId !== statsId) return -1;
          }
          this.scriptCalls += 1;
          const held = this.run(["HSET", open, batch, value]);
          if (sid === "") return [held, 0];
          this.scriptCalls += 1;
          return [held, this.run(["SADD", stores, sid])];
        }
        // lib/imported-purchases.ts GRANT_UNLESS_ERASED: each grant written only when its print is not among the
        // store's deleted people (-1, nothing written); its address noted once among the buyers brought, its product HSETNX.
        if (key.startsWith("-- marktmorgen:grant-unless-erased:v1\n") && Number(args[0]) >= 3 && args.length === 1 + Number(args[0]) + 1 + 4 * (Number(args[0]) - 2)) {
          const n = Number(args[0]) - 2;
          const [erased, who] = [args[1], args[2]];
          const keys = args.slice(3, 3 + n);
          const brought = args[3 + n];
          const rest = args.slice(4 + n);
          // As Redis: the script stops at its HMGET, nothing written, when the prints are not a hash; that HMGET is billed
          // before it runs and refused by itself, as on Redis (issue #5918, item 13: the stand-in's own TYPE refused first).
          this.scriptCalls += 1;
          const found = this.run(["HMGET", erased, ...keys.map((_, i) => rest[4 * i])]) as unknown[];
          const noted = new Set<string>();
          return keys.map((target, i) => {
            if (found[i] !== null) return -1;
            const address = rest[4 * i + 1];
            if (brought !== "" && !noted.has(address)) {
              this.scriptCalls += 1;
              this.run(["HSETNX", who, address, brought]);
              noted.add(address);
            }
            this.scriptCalls += 1;
            return this.run(["HSETNX", target, rest[4 * i + 2], rest[4 * i + 3]]);
          });
        }
        // lib/move-members.ts INVITE_UNLESS_ERASED: each invitation HSETNX only when its print is not among the store's
        // deleted people (-1, nothing written) and its membership is not marked removed (-2, nothing written); a new one's
        // link SET with it, and the reminders in one ZADD.
        if (key.startsWith("-- marktmorgen:invite-unless-erased:v2\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          const n = argv.length / 7;
          if (!Number.isInteger(n) || n < 1 || keys.length !== 3 + 2 * n) throw new Error("ERR invite-unless-erased: wrong number of keys or arguments");
          const [erased, invites, due] = keys;
          // Each call billed right before it runs: erased prints of another kind are refused by the HMGET itself, which is
          // billed, as on Redis (issue #5918, item 10: the refusal came before the HMGET was billed).
          this.scriptCalls += 1;
          const found = this.run(["HMGET", erased, ...Array.from({ length: n }, (_, i) => argv[7 * i])]) as unknown[];
          this.scriptCalls += 1;
          const gone = this.run(["MGET", ...Array.from({ length: n }, (_, i) => keys[4 + 2 * i])]) as unknown[];
          const queued: (string | number)[] = [];
          const out = Array.from({ length: n }, (_, i) => {
            if (found[i] !== null) return -1;
            if (gone[i] !== null) return -2;
            this.scriptCalls += 1;
            const made = this.run(["HSETNX", invites, argv[7 * i + 1], argv[7 * i + 2]]);
            if (made === 1) {
              this.scriptCalls += 1;
              this.run(["SET", keys[3 + 2 * i], argv[7 * i + 3], "EX", argv[7 * i + 4]]);
              if (argv[7 * i + 5] !== "") queued.push(argv[7 * i + 5], argv[7 * i + 6]);
            }
            return made;
          });
          if (queued.length) {
            this.scriptCalls += 1;
            this.run(["ZADD", due, ...queued]);
          }
          return out;
        }
        if (key.startsWith("-- marktmorgen:form-save:v1\n") && args[0] === "1" && args.length === 5) {
          const target = args[1];
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE");
          if (held instanceof Map && !held.has(args[2]) && held.size >= Number(args[4])) return 0;
          this.hash(target).set(args[2], args[3]);
          return 1;
        }
        // lib/inbox.ts INBOX_GIVE_BACK: a conversation's record written only over exactly the text read, its expiry kept.
        if (key.startsWith("-- marktmorgen:inbox-give-back:v1\n") && args[0] === "1" && args.length === 4) {
          const [, record, expected, next] = args;
          if (this.run(["GET", record]) !== expected) return 0;
          // Match SET KEEPTTL: no expiry extension or removal.
          this.data.set(record, next);
          return 1;
        }
        // lib/closed-store-data.ts REWRITE_ENTRY: a closing store's walk entry rewritten only while it holds exactly the bytes read.
        if (key.startsWith("-- marktmorgen:closing-rewrite-entry:v1\n") && args[0] === "1" && args.length === 5) {
          const [, batch, field, expected, next] = args;
          if (this.run(["HGET", batch, field]) !== expected) return 0;
          this.run(["HSET", batch, field, next]);
          return 1;
        }
        // lib/closed-store-data.ts WITHDRAW_ENTRY: a closing store's walk entry taken out only while it holds exactly the bytes written.
        if (key.startsWith("-- marktmorgen:closing-withdraw-entry:v1\n") && args[0] === "1" && args.length === 4) {
          const [, batch, field, expected] = args;
          if (this.run(["HGET", batch, field]) !== expected) return 0;
          return this.run(["HDEL", batch, field]);
        }
        // lib/stock-alerts.ts ADD_PLACE: a new place only while absent and under the ceiling; else only over the entry read.
        if (key.startsWith("-- marktmorgen:stock-alert-add:v1\n") && args[0] === "1" && args.length === 7) {
          const [, list, field, expected, next, max, seconds] = args;
          const current = this.run(["HGET", list, field]);
          if (expected === "") {
            if (current !== null) return 0;
            if ((this.run(["HLEN", list]) as number) >= Number(max)) return -1;
          } else if (current !== expected) return 0;
          this.run(["HSET", list, field, next]);
          this.run(["EXPIRE", list, seconds]);
          return 1;
        }
        // lib/stock-alerts.ts CONFIRM_PLACE: a back-in-stock place confirmed only over exactly the entry read.
        if (key.startsWith("-- marktmorgen:stock-alert-confirm:v1\n") && args[0] === "1" && args.length === 6) {
          const [, list, field, expected, next, seconds] = args;
          if (this.run(["HGET", list, field]) !== expected) return 0;
          this.run(["HSET", list, field, next]);
          this.run(["EXPIRE", list, seconds]);
          return 1;
        }
        // lib/closed-store-data.ts BATCH_SWAP: one batch entry rewritten, or dropped when the new text is empty, only
        // over exactly the text read.
        if (key.startsWith("-- marktmorgen:closed-batch-swap:v1\n") && args[0] === "1" && args.length === 5) {
          const [, batch, field, expected, next] = args;
          if (this.run(["HGET", batch, field]) !== expected) return 0;
          if (next === "") this.run(["HDEL", batch, field]);
          else this.run(["HSET", batch, field, next]);
          return 1;
        }
        // lib/store.ts DELETED_HOLD: an address held back with its quarantine only while it still leads to the deleted store.
        if (key.startsWith("-- marktmorgen:deleted-handle-hold:v1\n") && args[0] === "1" && args.length === 5) {
          const [, address, ref, released, seconds] = args;
          if (this.run(["GET", address]) !== ref) return 0;
          this.run(["SET", address, released, "EX", seconds]);
          return 1;
        }
        // lib/affiliates.ts AFFILIATE_REFUND_MARK: each record's refund mark written only over exactly the text read (its SHA-1).
        if (key.startsWith("-- marktmorgen:affiliate-refund-mark:v1\n") && args[0] === "1" && args.length >= 5 && (args.length - 2) % 3 === 0) {
          const target = args[1];
          let n = 0;
          for (let i = 2; i < args.length; i += 3) {
            const current = this.run(["HGET", target, args[i]]);
            if (typeof current === "string" && createHash("sha1").update(current).digest("hex") === args[i + 1]) {
              this.run(["HSET", target, args[i], args[i + 2]]);
              n += 1;
            }
          }
          return n;
        }
        // New inbox conversations and the contact form's pre-mail check share the live-store fence.
        if ((key.startsWith("-- marktmorgen:inbox-open-write:v2\n") || key.startsWith("-- marktmorgen:inbox-store-live:v1\n"))) {
          const n = Number(args[0]);
          const opening = key.startsWith("-- marktmorgen:inbox-open-write:v2\n");
          if ((opening ? n !== 6 && n !== 7 : n !== 2) || args.length !== 1 + n + (opening ? 12 : 3)) throw new Error("bad inbox live fence arguments");
          const keys = args.slice(1, 1 + n);
          const [field, ref, legacy] = args.slice(-3);
          const call = (command: (string | number)[]) => { this.scriptCalls += 1; return this.run(command); };
          const identity = legacy === "" ? call(["GET", keys[n - 2]]) : call(["GETRANGE", keys[n - 2], 0, 1_000_000]);
          if (legacy === "") { if (identity !== ref) return -1; }
          else {
            if (typeof identity !== "string" || !identity || Buffer.byteLength(identity) > 1_000_000) return -1;
            try { if ((JSON.parse(identity) as { statsId?: unknown })?.statsId !== legacy) return -1; } catch { return -1; }
          }
          if (call(["HEXISTS", keys[n - 1], field]) !== 0) return -1;
          if (!opening) return 1;
          const [record, index, list, episode] = keys;
          // The token key, only when there is one (7 keys): never the fence's identity key (Claude 6's LEVE on #5000).
          const token = n === 7 ? keys[4] : null;
          const [expected, next, keep, score, id, message, max, tokenValue, endEpisode] = args.slice(1 + n, -3);
          const current = call(["GET", record]);
          if (expected === "" ? current !== null : current !== expected) return 0;
          call(["SET", record, next, "EX", keep]);
          call(["ZADD", index, score, id]);
          if (message !== "") { call(["RPUSH", list, message]); call(["LTRIM", list, -Number(max), -1]); }
          call(["EXPIRE", list, keep]);
          if (token) call(["SET", token, tokenValue, "EX", keep]);
          if (endEpisode === "1") call(["DEL", episode]);
          return 1;
        }
        // lib/summary-live.ts: period, part/time, AI-read and retry admissions share the store erasure fence.
        if (key.startsWith("-- marktmorgen:summary-live:v1\n")) {
          if (args[0] !== "4" || args.length !== 14) return [-2, 0];
          const [live, erasing, mark, related] = args.slice(1, 5);
          const [field, ref, legacy, keep, value, mode, now, window, ceiling] = args.slice(5);
          const call = (command: (string | number)[]) => { this.scriptCalls += 1; return this.run(command); };
          const identity = legacy === "" ? call(["GET", live]) : call(["GETRANGE", live, 0, 1_000_000]);
          if (legacy === "") { if (identity !== ref) return [-1, 0]; }
          else {
            if (typeof identity !== "string" || !identity) return [-1, 0];
            if (Buffer.byteLength(identity) > 1_000_000) return [-2, 0];
            try { const row: unknown = JSON.parse(identity); if (!row || typeof row !== "object") return [-2, 0]; if ((row as { statsId?: unknown }).statsId !== legacy) return [-1, 0]; } catch { return [-2, 0]; }
          }
          if (call(["HEXISTS", erasing, field]) !== 0) return [-1, 0];
          if (mode === "peek") return [call(["GET", mark]) === null ? 1 : 0, 0];
          if (mode === "retry") {
            const count = Number(call(["INCR", mark])); call(["EXPIRE", mark, keep]);
            if (count < 1) return [-2, count];
            if (count < Number(ceiling)) { call(["DEL", related]); return [1, count]; }
            return [0, count];
          }
          if (mode !== "claim" && mode !== "part") return [-2, 0];
          if (call(["SET", mark, value, "NX", "EX", keep]) !== "OK") return [0, 0];
          if (mode === "part" && Number(window) > 0) {
            call(["SET", related, now, "NX", "EX", keep]); return [1, call(["GETRANGE", related, 0, 16])];
          }
          return [1, now];
        }
        // lib/inbox.ts INBOX_WRITE: a conversation's record, index entry, message, expiries, chat token and unread
        // episode written in one step, only over exactly the record read ("" for a new one, which must not exist).
        if (key.startsWith("-- marktmorgen:inbox-write:v1\n") && (args[0] === "4" || args[0] === "5") && args.length === 1 + Number(args[0]) + 9) {
          const n = Number(args[0]);
          const [record, index, list, episode, token] = args.slice(1, 1 + n);
          const [expected, next, keep, score, id, message, max, tokenValue, endEpisode] = args.slice(1 + n);
          const call = (command: (string | number)[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          const current = call(["GET", record]);
          if (expected === "" ? current !== null : current !== expected) return 0;
          call(["SET", record, next, "EX", keep]);
          call(["ZADD", index, score, id]);
          if (message !== "") {
            call(["RPUSH", list, message]);
            call(["LTRIM", list, -Number(max), -1]);
          }
          call(["EXPIRE", list, keep]);
          if (n === 5) call(["SET", token, tokenValue, "EX", keep]);
          if (endEpisode === "1") call(["DEL", episode]);
          return 1;
        }
        // lib/affiliates.ts AFFILIATE_SWAP: one affiliate's record written only over exactly the text read.
        if (key.startsWith("-- marktmorgen:affiliate-swap:v1\n") && args[0] === "1" && args.length === 5) {
          const [, people, field, expected, next] = args;
          if (this.run(["HGET", people, field]) !== expected) return 0;
          this.run(["HSET", people, field, next]);
          return 1;
        }
        // lib/affiliates.ts AFFILIATE_CLAIM: an address and its new affiliate's record written together; the id
        // already held when the address points at a record that is there.
        if (key.startsWith("-- marktmorgen:affiliate-claim:v1\n") && args[0] === "2" && args.length === 6) {
          const [, emails, people, email, id, record] = args;
          const held = this.run(["HGET", emails, email]);
          if (typeof held === "string" && this.run(["HEXISTS", people, held]) === 1) return held;
          this.run(["HSET", emails, email, id]);
          this.run(["HSET", people, id, record]);
          return "ok";
        }
        // lib/affiliates.ts AFFILIATE_CODE_ORPHAN_RELEASE: a code given back only while it still names that id and that id
        // has no record.
        if (key.startsWith("-- marktmorgen:affiliate-code-orphan-release:v1\n") && args[0] === "2" && args.length === 5) {
          const [, codes, people, code, id] = args;
          return this.run(["HGET", codes, code]) === id && this.run(["HEXISTS", people, id]) === 0 ? this.run(["HDEL", codes, code]) : 0;
        }
        // lib/affiliates.ts AFFILIATE_CODE_RELEASE: a code given back only while it still names that id.
        if (key.startsWith("-- marktmorgen:affiliate-code-release:v1\n") && args[0] === "1" && args.length === 4) {
          const [, codes, code, id] = args;
          return this.run(["HGET", codes, code]) === id ? this.run(["HDEL", codes, code]) : 0;
        }
        // lib/affiliate-codes.ts GIVE_CODE: whether the code is held, its room and the write in one step. A code held
        // is moved and takes no room ({2, 0}); a code not held takes its room (TAKE_DATA, slot "aff:codes") and is
        // written only when that answers {1, total}.
        if (key.startsWith("-- marktmorgen:affiliate-code-give:v1\n") && args[0] === "2" && args.length === 8) {
          const [, room, codes, limit, month, bytes, promo, affiliate] = args;
          if (this.run(["HEXISTS", codes, promo]) === 1) {
            this.run(["HSET", codes, promo, affiliate]);
            return [2, 0];
          }
          const taken = this.storeData([room, limit, "0", month, "a", "aff:codes", bytes]);
          if (Array.isArray(taken) && taken[0] === 1) this.run(["HSET", codes, promo, affiliate]);
          return taken;
        }
        // lib/page-read.ts ADMIT_READING: the window's count within the token's ceiling and its nonce's mark, together.
        if (key.startsWith("-- marktmorgen:read-admit:v3\n") && args[0] === "2" && args.length === 6) {
          const [, mark, count, cap, markSeconds, countSeconds] = args;
          if (this.run(["EXISTS", mark]) === 1) return [-1, Number(this.run(["GET", count]) ?? 0)];
          const n = Number(this.run(["INCR", count]));
          if (n === 1) this.run(["EXPIRE", count, countSeconds]);
          if (n > Number(cap)) {
            this.run(["DECR", count]);
            this.run(["SET", mark, "1", "EX", markSeconds]);
            return [0, n - 1];
          }
          this.run(["SET", mark, "1", "EX", markSeconds]);
          return [1, n];
        }
        // Models only the explicitly supported application scripts. Not a Lua interpreter.
        if (key.startsWith("-- marktmorgen:crm-deal-move:v4\n") && ((args[0] === "1" && args.length === 5) || (args[0] === "2" && args.length === 8))) {
          if (args[0] === "2") {
            const held = this.run(["ZSCORE", args[2], args[6]]);
            if (held === null || !sameNumber(held, args[7])) {
              const kept = this.run(["HGET", args[1], args[3]]);
              return typeof kept === "string" ? [3, new TextEncoder().encode(kept).length] : [3];
            }
            return this.run(["EVAL", key, "1", args[1], args[3], args[4], args[5]]);
          }
          const target = args[1];
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE");
          const current = held instanceof Map ? held.get(args[2]) : undefined;
          if (current === undefined) return 0;
          if (current !== args[3]) return [-1, new TextEncoder().encode(current).length];
          this.hash(target).set(args[2], args[4]);
          return 1;
        }
        // lib/review-proof.ts REVIEW_LINK_IF_NOTED: a review link written only while its erasure note is still there.
        if (key.startsWith("-- marktmorgen:review-link-if-noted:v1\n") && args[0] === "2" && args.length === 6) {
          const [, notes, link, member, value, seconds] = args;
          if (this.run(["ZSCORE", notes, member]) === null) return 0;
          this.run(["SET", link, value, "EX", seconds]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:flow-queue-if-leased:v2\n") && args[0] === "2" && args.length === 7) {
          const [, lease, queue, member, score, next, take] = args;
          const held = this.run(["ZSCORE", lease, member]);
          if (held === null || !sameNumber(held, take)) return 0;
          this.run(["ZADD", queue, score, next]);
          return 1;
        }
        // lib/flows.ts DROP_OWN_LEASES: each member taken away only while it is held at the take's own score.
        if (key.startsWith("-- marktmorgen:flow-lease-drop-own:v1\n") && args[0] === "1") {
          const [, lease, take, ...members] = args;
          return members.map((member) => {
            const held = this.run(["ZSCORE", lease, member]);
            if (held === null || !sameNumber(held, take)) return 0;
            this.run(["ZREM", lease, member]);
            return 1;
          });
        }
        // lib/flows.ts FLOW_MOVE: each member off KEYS[1] and onto KEYS[2] at ARGV[1], only by whoever took it off; 1 or 0 each.
        if (key.startsWith("-- marktmorgen:flow-move:v1\n") && args[0] === "2" && args.length >= 4) {
          const [, from, to, score, ...members] = args;
          return members.map((member) => {
            if (this.run(["ZREM", from, member]) !== 1) return 0;
            this.run(["ZADD", to, score, member]);
            return 1;
          });
        }
        // lib/flows.ts FLOW_MOVE_OWN: each member back from the lease to the queue only while held at the take's own score.
        if (key.startsWith("-- marktmorgen:flow-move-own:v1\n") && args[0] === "2" && args.length >= 5) {
          const [, from, to, take, score, ...members] = args;
          return members.map((member) => {
            const held = this.run(["ZSCORE", from, member]);
            if (held === null || !sameNumber(held, take)) return 0;
            this.run(["ZREM", from, member]);
            this.run(["ZADD", to, score, member]);
            return 1;
          });
        }
        // lib/sent-links.ts APPEND_SENT_LINK: an email's link changes written only over exactly the record read, with their expiry.
        if (key.startsWith("-- marktmorgen:sent-link-append:v1\n") && args[0] === "1" && args.length === 5) {
          const [, target, expected, value, seconds] = args;
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && typeof held !== "string") throw new Error("WRONGTYPE");
          this.scriptCalls += 1;
          if ((held ?? "") !== expected) return 0;
          this.scriptCalls += 1;
          this.run(["SET", target, value, "EX", seconds]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:crm-pipelines-save:v2\n") && args[0] === "1" && args.length === 4) {
          const target = args[1];
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && typeof held !== "string") throw new Error("WRONGTYPE");
          if ((held ?? "") !== args[2]) return held === undefined ? [-1] : [-1, new TextEncoder().encode(held).length];
          this.data.set(target, args[3]);
          // The script's SET has no KEEPTTL: as in real Redis, the key keeps no expiry.
          this.until.delete(target);
          return 1;
        }
        // lib/webhooks.ts SAVE_WEBHOOK_CONFIG: the store still live (its id key, or its record holding the same statsId for a
        // store from before ids) and not erasing, then the settings' compare-and-set and the watch index in the same step.
        if (key.startsWith("-- marktmorgen:webhook-config-save:v1\n") && args[0] === "7" && args.length === 16) {
          const [, target, live, erasing, stores, anchor, back, wait, was, next, field, statsId, mode, action, reset, maxBytes] = args;
          if (mode === "id") {
            this.scriptCalls += 1;
            if (Number(this.run(["EXISTS", live])) !== 1) return -2;
          } else if (mode === "legacy") {
            if (!statsId) return -3;
            this.scriptCalls += 1;
            const raw = this.run(["GET", live]);
            if (raw === null) return -2;
            if (typeof raw !== "string" || new TextEncoder().encode(raw).length > Number(maxBytes)) return -3;
            let record: unknown;
            try {
              record = JSON.parse(raw);
            } catch {
              return -3;
            }
            const held = record && typeof record === "object" && !Array.isArray(record) ? (record as { statsId?: unknown }).statsId : undefined;
            if (typeof held !== "string" || !held) return -3;
            if (held !== statsId) return -2;
          } else return -3;
          this.scriptCalls += 1;
          if (Number(this.run(["HEXISTS", erasing, field])) === 1) return -2;
          this.live(target);
          const current = this.data.get(target);
          if (current !== undefined && typeof current !== "string") throw new Error("WRONGTYPE");
          this.scriptCalls += 1;
          if ((current ?? "") !== was) return [-1];
          if (action === "add" || action === "remove") {
            this.scriptCalls += 1;
            const kind = this.run(["TYPE", stores]);
            if (kind !== "none" && kind !== "set") return -3;
          }
          this.scriptCalls += 1;
          this.data.set(target, next);
          // The script's SET has no KEEPTTL: as in real Redis, the key keeps no expiry.
          this.until.delete(target);
          if (action === "add" || action === "remove") {
            this.scriptCalls += 1;
            this.run([action === "add" ? "SADD" : "SREM", stores, statsId]);
          }
          if (reset === "1") {
            this.scriptCalls += 1;
            this.run(["DEL", anchor, back, wait]);
          }
          return 1;
        }
        // lib/webhooks.ts RESEND_MARK: the same compare and replies, but the write keeps the key's expiry (SET KEEPTTL),
        // and a key left with none is given ARGV[3] seconds, in the same step.
        if (key.startsWith("-- marktmorgen:webhook-resend-mark:v1\n") && args[0] === "1" && args.length === 5) {
          const target = args[1];
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && typeof held !== "string") throw new Error("WRONGTYPE");
          if ((held ?? "") !== args[2]) return held === undefined ? [-1] : [-1, new TextEncoder().encode(held).length];
          this.data.set(target, args[3]);
          if (!this.until.has(target)) this.until.set(target, this.clock() + Number(args[4]) * 1000);
          return 1;
        }
        // lib/webhooks.ts SKIP_COUNT: the day's count of messages not kept, taken once a message: a message already
        // counted (its mark) answers its place and counts nothing.
        if (key.startsWith("-- marktmorgen:webhook-skip-count:v1\n") && args[0] === "2" && args.length === 4) {
          const [, day, mark, at] = args;
          const had = this.run(["GET", mark]);
          if (typeof had === "string") return Number(had);
          const n = this.run(["INCR", day]);
          this.run(["EXPIREAT", day, at]);
          this.run(["SET", mark, String(n)]);
          this.run(["EXPIREAT", mark, at]);
          return n;
        }
        if (key.startsWith("-- marktmorgen:crm-deal-save:v5\n") && ((args[0] === "1" && args.length === 6) || (args[0] === "2" && args.length === 9))) {
          if (args[0] === "2") {
            const held = this.run(["ZSCORE", args[2], args[7]]);
            if (held === null || !sameNumber(held, args[8])) {
              const kept = this.run(["HGET", args[1], args[3]]);
              return typeof kept === "string" ? [3, new TextEncoder().encode(kept).length] : [3];
            }
            return this.run(["EVAL", key, "1", args[1], args[3], args[4], args[5], args[6]]);
          }
          const target = args[1];
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE");
          const there = held instanceof Map && held.has(args[2]);
          if (!there && args[5] === "edit") return 2;
          if (!there && held instanceof Map && held.size >= Number(args[4])) return 0;
          const was = there ? (held as Map<string, string>).get(args[2]) : undefined;
          this.hash(target).set(args[2], args[3]);
          return typeof was === "string" ? [1, new TextEncoder().encode(was).length] : [1];
        }
        const companyKeys = Number(args[0]);
        if (key.startsWith("-- marktmorgen:crm-companies-write:v2\n") && Number.isSafeInteger(companyKeys) && companyKeys >= 2 && args.length >= companyKeys + 2 && (args.length - companyKeys - 2) % 2 === 0) {
          // lib/crm-companies.ts WRITE_COMPANIES: written only while the lock still holds this change's token, and none
          // of the people it links is marked as deleted from the store (2). It differs from Redis only on keys of the
          // wrong type: a lock key that is not a string reads here as not ours (0), where Redis's GET would fail the
          // script; a hash key that is not a hash fails in both.
          const [lock, target] = [args[1], args[2]];
          const marks = args.slice(3, companyKeys + 1);
          const token = args[companyKeys + 1];
          this.live(lock);
          this.live(target);
          if (this.data.get(lock) !== token) return 0;
          if (marks.some((mark) => (this.live(mark), this.data.has(mark)))) return 2;
          const held = this.data.get(target);
          if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE");
          const hash = this.hash(target);
          for (let i = companyKeys + 2; i < args.length; i += 2) {
            if (args[i + 1] === "") hash.delete(args[i]);
            else hash.set(args[i], args[i + 1]);
          }
          if (hash.size === 0) {
            this.data.delete(target);
            this.until.delete(target);
          }
          return 1;
        }
        if (key.startsWith("-- marktmorgen:crm-tasks-write:v2\n") && args[0] === "2" && args.length === 10) {
          // lib/crm.ts WRITE_PERSON_TASKS: a person's tasks and the store's count, in one step.
          const [, target, lock, person, read, value, added, start, field, token] = args;
          if (this.run(["GET", lock]) !== token) return -2;
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE");
          if ((held instanceof Map ? held.get(person) ?? "" : "") !== read) return -1;
          const hash = this.hash(target);
          if (value === "") hash.delete(person);
          else hash.set(person, value);
          const kept = hash.get(field);
          const n = kept !== undefined && /^\d+$/.test(kept) ? Number(kept) : null;
          if (n !== null) hash.set(field, String(Math.max(0, n + Number(added))));
          else if (start !== "") hash.set(field, start);
          else if (kept !== undefined) hash.delete(field);
          if (hash.size === 0) this.data.delete(target);
          return n === null && kept !== undefined ? 2 : 1;
        }
        if (key.startsWith("-- marktmorgen:crm-tasks-count-save:v2\n") && args[0] === "2" && args.length === 6) {
          // lib/crm.ts SAVE_TASK_COUNT: the count saved once made, never over a whole number.
          const [, target, lock, field, value, token] = args;
          if (this.run(["GET", lock]) !== token) return -1;
          this.live(target);
          const held = this.data.get(target);
          if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE");
          const kept = held instanceof Map ? held.get(field) : undefined;
          if (kept !== undefined && /^\d+$/.test(kept)) return 0;
          this.hash(target).set(field, value);
          return kept === undefined ? 1 : 2;
        }
        if (key.startsWith("-- marktmorgen:crm-tasks-forget:v1\n") && args[0] === "1" && args.length === 6) {
          // lib/crm.ts FORGET_PERSON_TASKS: a person's tasks deleted, the count moved with them or dropped.
          const [, target, person, read, gone, field] = args;
          this.live(target);
          const held = this.data.get(target);
          if (held === undefined) return ["", 0];
          if (!(held instanceof Map)) throw new Error("WRONGTYPE");
          const value = held.get(person);
          if (value === undefined) return ["", 0];
          held.delete(person);
          const kept = held.get(field);
          const n = kept !== undefined && /^\d+$/.test(kept) ? Number(kept) : null;
          let dropped = 0;
          if (n !== null && value === read) held.set(field, String(Math.max(0, n - Number(gone))));
          else if (kept !== undefined) {
            held.delete(field);
            dropped = 1;
          }
          if (held.size === 0) this.data.delete(target);
          return [value, dropped];
        }
        if (key.startsWith("-- marktmorgen:crm-value-take:v1\n") && args[0] === "1" && args.length === 3) {
          const target = args[1];
          this.live(target);
          const held = this.data.get(target);
          if (held === undefined) return null;
          if (!(held instanceof Map)) throw new Error("WRONGTYPE");
          const value = held.get(args[2]);
          if (value === undefined) return null;
          held.delete(args[2]);
          return value;
        }
        // lib/crm.ts MARK_RETURNED: a deletion mark taken away only by an act after the deletion it records.
        if (key.startsWith("-- marktmorgen:crm-erased-returned:v1\n") && args[0] === "1" && args.length === 3) {
          const [, target, at] = args;
          const raw = this.run(["GET", target]);
          const mark = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : null;
          if (mark === null || !(mark < Number(at))) return 0;
          this.run(["DEL", target]);
          return 1;
        }
        // lib/crm.ts SET_CRM_VALUE: a person's value written unless they are marked deleted or the save carries another generation, answering what it replaced.
        if (key.startsWith("-- marktmorgen:crm-value-set:v6\n") && ((args[0] === "3" && args.length === 7) || (args[0] === "4" && args.length === 10))) {
          const leased = args[0] === "4";
          const [, target, erased, generation] = args;
          const [person, value, carried, member, score] = args.slice(leased ? 5 : 4);
          if (Number(this.run(["EXISTS", erased])) === 1) return 2;
          if (leased && !sameNumber(this.run(["ZSCORE", args[4], member]) ?? "-1", score)) return 2;
          if (Number(this.run(["GET", generation]) ?? "0") !== Number(carried)) return 2;
          const before = this.run(["HGET", target, person]);
          this.run(value === "" ? ["HDEL", target, person] : ["HSET", target, person, value]);
          return typeof before === "string" ? [1, before] : [1];
        }
        // lib/auth.ts MARK_BROKEN_MOVE: a place taken and both records written, only below the cap.
        if (key.startsWith("-- marktmorgen:move-broken-mark:v1\n") && args[0] === "3") {
          const [, open, from, to, op, value, cap, at] = args;
          if (Number(this.run(["ZCARD", open])) >= Number(cap)) return 0;
          this.run(["SET", from, value]);
          this.run(["SET", to, value]);
          this.run(["ZADD", open, at, op]);
          return 1;
        }
        // lib/auth.ts CLEAR_BROKEN_MOVE: only the records of the move ARGV[1] names deleted, its place given back.
        if (key.startsWith("-- marktmorgen:move-broken-clear:v2\n") && args[0] === "3") {
          const [, open, from, to, named] = args;
          let gone = 0;
          for (const target of [from, to]) {
            const held = this.run(["GET", target]);
            if (typeof held !== "string") continue;
            let record: unknown = null;
            try { record = JSON.parse(held); } catch { record = null; }
            if (!record || typeof record !== "object" || Array.isArray(record)) continue;
            const op = (record as { op?: unknown }).op;
            if (!((typeof op === "string" && op === named) || (op === undefined && named === ""))) continue;
            if (typeof op === "string") this.run(["ZREM", open, op]);
            gone += Number(this.run(["DEL", target]));
          }
          return gone;
        }
        // lib/auth.ts NOTE_MOVE_COPY: a move's record written over only where it still carries that move's token.
        if (key.startsWith("-- marktmorgen:move-copy-note:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const [op, value] = args.slice(1 + count);
          let written = 0;
          for (const target of keys) {
            const held = this.run(["GET", target]);
            if (typeof held !== "string") continue;
            let record: unknown = null;
            try { record = JSON.parse(held); } catch { record = null; }
            if (record && typeof record === "object" && (record as { op?: unknown }).op === op) {
              this.run(["SET", target, value]);
              written += 1;
            }
          }
          return written;
        }
        // lib/store.ts SETTLE_MOVE_COPY: only the unchanged copy of the same id, at the selected home.
        if (key.startsWith("-- marktmorgen:move-copy-settle:v1\n") && args[0] === "5" && args.length === 10) {
          const [, lockA, lockB, handle, id, target, tokenA, tokenB, home, value] = args;
          if (this.run(["GET", lockA]) !== tokenA || this.run(["GET", lockB]) !== tokenB) return 0;
          if (this.run(["GET", handle]) !== home || this.run(["GET", id]) !== home || this.run(["GET", target]) !== value) return 0;
          return this.run(["DEL", target]);
        }
        if (key.startsWith("-- marktmorgen:host-claim:v3\n")) return this.hostClaim(args);
        // lib/api-keys.ts RECORD_SWAP: each record written only over exactly the text read; nothing for one gone.
        if (key.startsWith("-- marktmorgen:api-key-record-swap:v1\n") && args[0] === "1" && (args.length - 2) % 3 === 0) {
          const [, list, ...triples] = args;
          const changed: string[] = [];
          for (let i = 0; i + 2 < triples.length; i += 3) {
            if (this.run(["HGET", list, triples[i]]) !== triples[i + 1]) continue;
            this.run(["HSET", list, triples[i], triples[i + 2]]);
            changed.push(triples[i]);
          }
          return changed;
        }
        // lib/api-keys.ts HOLD_SWAP: each field still in the list, whose hold is one of the allowed, takes the new one.
        if (key.startsWith("-- marktmorgen:api-hold-swap:v1\n") && args[0] === "2" && args.length >= 5) {
          const [, holds, list, next, rawCount, ...rest] = args;
          const count = Number(rawCount);
          const fields = rest.slice(0, count);
          const allowed = rest.slice(count);
          const changed: string[] = [];
          for (const field of fields) {
            if (Number(this.run(["HEXISTS", list, field])) !== 1) continue;
            const now = this.run(["HGET", holds, field]);
            if (!allowed.includes(typeof now === "string" ? now : "")) continue;
            this.run(next === "" ? ["HDEL", holds, field] : ["HSET", holds, field, next]);
            changed.push(field);
          }
          return changed;
        }
        // lib/contacts.ts CONTACT_FORGET: the row and its counts in one step, only over the row read.
        if (key.startsWith("-- marktmorgen:contact-forget:v1\n") && args[0] === "3" && args.length === 8) {
          const [, leads, agreed, unsub, email, raw, wasAgreed, wasUnsub] = args;
          if (this.run(["HGET", leads, email]) !== raw) return 0;
          this.run(["HDEL", leads, email]);
          const down = (counter: string) => {
            const n = Number(this.run(["GET", counter]) ?? "0") || 0;
            if (n > 0) this.run(["DECR", counter]);
          };
          if (wasAgreed === "1") down(agreed);
          if (wasUnsub === "1") down(unsub);
          return 1;
        }
        // lib/quiz.ts QUIZ_TRY: one try checked against the state the caller read, counted, charged to the store and written at once.
        if (key.startsWith("-- marktmorgen:quiz-try:v1\n") && (args[0] === "3" || args[0] === "4") && args.length === 1 + Number(args[0]) + 8) {
          const n = Number(args[0]);
          const [tries, last, passes, usage] = args.slice(1, 1 + n);
          const [seenTries, seenLast, rawMost, json, lessonId, passed, rawAllowance, keepSeconds] = args.slice(1 + n);
          const triesNow = this.run(["GET", tries]);
          const lastNow = this.run(["GET", last]);
          if ((triesNow ?? "") !== seenTries || (lastNow ?? "") !== seenLast) return ["stale", 0];
          const used = seenTries === "" ? 0 : Number(seenTries);
          const most = Number(rawMost);
          if (most > 0 && used >= most) return ["no_tries", used];
          if (n === 4) {
            const spent = this.run(["GET", usage]);
            const count = spent === null || spent === undefined ? 0 : Number(spent);
            if (!Number.isSafeInteger(count) || count < 0) return ["unavailable", 0];
            if (count >= Number(rawAllowance)) return ["usage_limit", used];
            this.run(["INCR", usage]);
            this.run(["EXPIRE", usage, keepSeconds]);
          }
          const now = this.run(["INCR", tries]);
          this.run(["SET", last, json]);
          if (passed === "1") this.run(["SADD", passes, lessonId]);
          return ["ok", now];
        }
        // lib/mail.ts GIVE_BACK_FLOOR: a count given back by at most itself, never below zero; one that is not a whole number is an error, nothing changed.
        if (key.startsWith("-- marktmorgen:give-back-floor:v1\n") && args[0] === "1" && args.length === 3) {
          const held = this.run(["GET", args[1]]);
          if (held === null) return 0;
          if (typeof held !== "string" || !/^-?\d+$/.test(held)) throw new Error("ERR give-back-floor: not a count");
          const back = Math.min(Number(args[2]), Number(held));
          if (back <= 0) return 0;
          this.run(["DECRBY", args[1], back]);
          return back;
        }
        // lib/imports.ts JOB_WRITE_IF: an import written only over the text it was read as, with what ARGV[4] names in the
        // same step: "rows", an upload's batch onto its rows; "active", the import onto the active set; "", nothing more.
        if (
          key.startsWith("-- marktmorgen:import-job-write-if:v2\n") &&
          ((args[0] === "1" && args.length === 6 && args[5] === "") || (args[0] === "2" && args.length === 9 && args[6] === "rows") || (args[0] === "2" && args.length === 8 && args[6] === "active"))
        ) {
          const two = args[0] === "2";
          const [expected, text, seconds, what, value, rowSeconds] = args.slice(two ? 3 : 2);
          if (this.run(["GET", args[1]]) !== expected) return 0;
          if (what === "rows") {
            this.run(["RPUSH", args[2], value]);
            this.run(["EXPIRE", args[2], rowSeconds]);
          } else if (what === "active") this.run(["SADD", args[2], value]);
          this.run(["SET", args[1], text, "EX", seconds]);
          return 1;
        }
        // lib/purchase-moves.ts MOVE_DAY_COUNT: INCR then EXPIRE in one step; the new count.
        if (key.startsWith("-- marktmorgen:purchase-move-day:v1\n") && args[0] === "1" && args.length === 3) {
          const made = this.run(["INCR", args[1]]);
          this.run(["EXPIRE", args[1], args[2]]);
          return made;
        }
        if (key.startsWith("-- marktmorgen:decr-to-zero:v1\n") && args[0] === "1" && args.length === 2) {
          this.live(args[1]);
          const n = Number(this.data.get(args[1]) ?? "0") || 0;
          if (n <= 0) return 0;
          this.data.set(args[1], String(n - 1));
          return n - 1;
        }
        if (key.startsWith("-- marktmorgen:lesson-comments-add:v2\n") && args[0] === "4" && args.length === 13) {
          const [, comments, lesson, all, replies, parentId, lessonId, id, raw, score, rawMost, rawRecent, rawLessonMost] = args;
          let count = 0;
          if (parentId !== "") {
            const parentRaw = this.run(["HGET", comments, parentId]);
            if (typeof parentRaw !== "string") return [1, 0, 0, 0, 0];
            try {
              const parent = JSON.parse(parentRaw) as { id?: unknown; l?: unknown; r?: unknown };
              if (parent.id !== parentId || parent.l !== lessonId || (parent.r !== undefined && parent.r !== null)) return [3, 0, 0, 0, 0];
            } catch { return [3, 0, 0, 0, 0]; }
            count = Number(this.run(["HGET", replies, parentId]) ?? 0);
            const most = Number(rawMost);
            if (!Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(most) || most < 1) return [3, 0, 0, 0, 0];
            if (count >= most) return [2, 0, 0, 0, 0];
          } else {
            const lessonCount = Number(this.run(["ZCARD", lesson])), most = Number(rawLessonMost);
            if (!Number.isSafeInteger(lessonCount) || lessonCount < 0 || !Number.isSafeInteger(most) || most < 1) return [3, 0, 0, 0, 0];
            if (lessonCount >= most) return [4, 0, 0, 0, 0];
          }
          const kept = this.run(["HSET", comments, id, raw]);
          const underLesson = this.run(["ZADD", lesson, score, id]);
          const newest = this.run(["ZADD", all, score, id]);
          const trimmed = this.run(["ZREMRANGEBYRANK", all, 0, -Number(rawRecent) - 1]);
          const answers = parentId === "" ? 0 : this.run(["HINCRBY", replies, parentId, 1]);
          return [kept, underLesson, newest, trimmed, answers];
        }
        if (key.startsWith("-- marktmorgen:lesson-comment-thread-delete:v1\n") && args[0] === "4" && args.length === 10) {
          const [, comments, lesson, all, replies, target, lessonId, rawMost, rawEntry, rawStep] = args;
          const raw = this.run(["HGET", comments, target]);
          if (typeof raw !== "string") return [0, 0];
          const validId = (value: unknown): value is string => typeof value === "string" && /^[a-z0-9]{12}$/.test(value);
          const parsed = (value: string, expected: string): { r: string | null; hidden: boolean } | null => {
            try {
              const row = JSON.parse(value) as { id?: unknown; l?: unknown; b?: unknown; t?: unknown; r?: unknown; h?: unknown };
              if (row.id !== expected || row.l !== lessonId || typeof row.b !== "string" || typeof row.t !== "string") return null;
              if (row.r !== undefined && row.r !== null && !validId(row.r)) return null;
              return { r: typeof row.r === "string" ? row.r : null, hidden: row.h === true };
            } catch { return null; }
          };
          const root = parsed(raw, target);
          if (!root) return [-1, 0];
          const gone: [string, string, boolean][] = [[target, raw, root.hidden]], known = new Set([target]);
          const most = Number(rawMost), entry = Number(rawEntry), step = Number(rawStep);
          if (![most, entry, step].every(Number.isSafeInteger) || most < 1 || entry < 0 || step < 1) return [-1, 0];
          if (root.r === null) {
            const ids = this.zset(lesson).slice().sort((a, b) => zsetOrder(a, b)).slice(0, most + 1).map(row => row.member);
            if (ids.length > most) return [-1, 0];
            for (const id of ids) {
              const value = this.run(["HGET", comments, id]);
              if (typeof value !== "string") return [-1, 0];
              const row = parsed(value, id);
              if (!row) return [-1, 0];
              if (row.r === target && !known.has(id)) { known.add(id); gone.push([id, value, row.hidden]); }
            }
          } else {
            const count = Number(this.run(["HGET", replies, root.r]));
            if (!Number.isSafeInteger(count) || count < 1) return [-1, 0];
          }
          const hiddenMark = new TextEncoder().encode(',"h":true').length;
          const freed = gone.reduce((sum, [, value, hidden]) => sum + Math.ceil((new TextEncoder().encode(value).length - (hidden ? hiddenMark : 0) + entry * 4) / step) * step, 0);
          for (const [id] of gone) {
            this.run(["HDEL", comments, id]);
            this.run(["ZREM", lesson, id]);
            this.run(["ZREM", all, id]);
            this.run(["HDEL", replies, id]);
          }
          if (root.r !== null) this.run(["HINCRBY", replies, root.r, -1]);
          return [gone.length, freed];
        }
        if (key.startsWith("-- marktmorgen:lesson-comments-forget:v2\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          const [comments, all, replies, names, ...lessonKeys] = keys;
          const who = argv[0];
          const lessons = new Map(lessonKeys.map((k, i) => [argv[1 + i], k]));
          for (const k of keys) this.live(k);
          const held = this.data.get(comments);
          const rows = new Map<string, { b?: string; r?: string | null; l?: string }>();
          if (held instanceof Map) for (const [id, raw] of held) {
            try { rows.set(id, JSON.parse(raw)); } catch { /* not a comment */ }
          }
          const tops = new Set([...rows].filter(([, c]) => c.b === who && !c.r).map(([id]) => id));
          const raws = new Map(held instanceof Map ? [...held] : []);
          const gone: string[] = [];
          for (const [id, c] of rows) {
            const parent = c.r ?? null;
            if (c.b !== who && !(parent && tops.has(parent))) continue;
            if (held instanceof Map) held.delete(id);
            this.zset(all).splice(0, this.zset(all).length, ...this.zset(all).filter((e) => e.member !== id));
            this.hash(replies).delete(id);
            const lessonKey = c.l ? lessons.get(c.l) : undefined;
            if (lessonKey) this.zset(lessonKey).splice(0, this.zset(lessonKey).length, ...this.zset(lessonKey).filter((e) => e.member !== id));
            if (parent && !tops.has(parent) && rows.has(parent)) {
              const counts = this.hash(replies);
              counts.set(parent, String((Number(counts.get(parent)) || 0) - 1));
            }
            gone.push(raws.get(id) ?? "");
          }
          const name = this.hash(names).get(who) ?? "";
          this.hash(names).delete(who);
          return [name, gone];
        }
        if (key.startsWith("-- marktmorgen:lesson-comments-hide:v1\n") && args[0] === "1" && args.length === 4) {
          if (this.run(["HEXISTS", args[1], args[2]]) !== 1) return 0;
          this.run(["HSET", args[1], args[2], args[3]]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:lesson-comments-take:v2\n")) {
          const count = Number(args[0]);
          const [comments, all, replies, ...lessonKeys] = args.slice(1, 1 + count);
          const drop = args[1 + count] === "drop";
          const asked = drop ? lessonKeys.flatMap((k) => (this.run(["ZREVRANGE", k, 0, -1]) as string[]).reverse()) : args.slice(2 + count);
          const askedSet = new Set(asked);
          const taken = new Set<string>();
          const tops = new Set<string>();
          const gone: string[] = [];
          const decode = (raw: string): { r?: unknown } | null => {
            try { const c = JSON.parse(raw); return c && typeof c === "object" ? c : null; } catch { return null; }
          };
          for (const id of asked) {
            if (taken.has(id)) continue;
            const raw = this.run(["HGET", comments, id]);
            this.run(["ZREM", all, id]);
            this.run(["HDEL", replies, id]);
            for (const k of lessonKeys) this.run(["ZREM", k, id]);
            if (typeof raw !== "string") continue;
            taken.add(id);
            this.run(["HDEL", comments, id]);
            gone.push(raw);
            const c = decode(raw);
            if (!c) continue;
            const parent = typeof c.r === "string" ? c.r : null;
            if (parent === null) tops.add(id);
            else if (!askedSet.has(parent) && !taken.has(parent) && this.run(["HEXISTS", comments, parent]) === 1) this.run(["HINCRBY", replies, parent, -1]);
          }
          if (tops.size) for (const k of lessonKeys) {
            for (const id of this.zset(k).map((e) => e.member)) {
              const raw = this.run(["HGET", comments, id]);
              if (typeof raw !== "string") continue;
              const c = decode(raw);
              if (!c || typeof c.r !== "string" || !tops.has(c.r)) continue;
              this.run(["HDEL", comments, id]);
              this.run(["HDEL", replies, id]);
              this.run(["ZREM", all, id]);
              this.run(["ZREM", k, id]);
              gone.push(raw);
            }
          }
          if (drop) for (const k of lessonKeys) this.run(["DEL", k]);
          return gone;
        }
        if (key.startsWith("-- marktmorgen:kept-any:v1\n")) {
          // lib/two-step.ts KEEP_ANY: KEYS[1] the list, ARGV[1] a tag, ARGV[2] the most tags, ARGV[3] seconds.
          const [list, tag, most, seconds] = [args[1], args[2], Number(args[3]), Number(args[4])];
          this.live(list);
          const held = this.data.get(list);
          if (held !== undefined && typeof held !== "string") throw new Error("WRONGTYPE");
          let value = held ?? "";
          if (value !== "*" && !value.split(" ").includes(tag)) {
            const n = value.split(" ").filter(Boolean).length;
            value = n >= most ? "*" : value === "" ? tag : `${value} ${tag}`;
          }
          this.data.set(list, value);
          this.until.set(list, this.clock() + seconds * 1000);
          return value === "*" ? 0 : 1;
        }
        if (key.startsWith("-- marktmorgen:list-blank:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const [value, mark] = [args[1 + count], args[2 + count]];
          let n = 0;
          for (const listKey of keys) {
            this.live(listKey);
            if (!this.data.has(listKey)) continue;
            const list = this.list(listKey);
            list.forEach((item, i) => {
              if (item === value) {
                list[i] = mark;
                n += 1;
              }
            });
          }
          return n;
        }
        // lib/low-stock-alert.ts LOW_STOCK_GIVE_BACK: a crossing that reached nobody put back in one step, the day's mark
        // and the count seen both or neither, and the store's place when asked (Codex X6 on #3725).
        if (key.startsWith("-- marktmorgen:low-stock-give-back:v1\n") && args[0] === "3" && args.length === 9) {
          const [, mark, record, dayCount, value, field, wroteSha, before, place] = args;
          this.scriptCalls += 1;
          if (this.run(["GET", mark]) !== value) return 0;
          const current = this.run(["HGET", record, field]);
          if (typeof current !== "string" || createHash("sha1").update(current).digest("hex") !== wroteSha) return 0;
          this.run(["HSET", record, field, before]);
          this.run(["DEL", mark]);
          if (place === "1") this.run(["DECR", dayCount]);
          return 1;
        }
        // lib/low-stock-alert.ts LOW_STOCK_RESCHEDULE: a product's next check, set only while its score is still the one
        // the job read (Codex X6's LOW on #3814).
        if (key.startsWith("-- marktmorgen:low-stock-reschedule:v1\n") && args[0] === "1" && args.length === 5) {
          const [, set, entry, readAt, next] = args;
          this.scriptCalls += 1;
          const score = this.run(["ZSCORE", set, entry]);
          if (score === null || !sameNumber(score, readAt)) return 0;
          this.run(["ZADD", set, "XX", next, entry]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:form-keep:v1\n") && args[0] === "1" && args.length === 4) {
          const listKey = args[1];
          this.live(listKey);
          const list = this.list(listKey);
          list.unshift(args[2]);
          const out: string[] = [];
          while (list.length > Number(args[3])) out.push(list.pop()!);
          return out;
        }
        if (key.startsWith("-- marktmorgen:form-forget:v2\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const address = args[1 + count];
          const out: (string | number)[] = [];
          keys.forEach((listKey, k) => {
            this.live(listKey);
            if (!this.data.has(listKey)) return;
            const counts = new Map<string, number>();
            const kept = this.list(listKey).filter((raw) => {
              try {
                const value = JSON.parse(raw) as { answers?: Record<string, unknown> };
                const hit = value && typeof value.answers === "object" && value.answers !== null && Object.values(value.answers).some((a) => typeof a === "string" && a.trim().toLowerCase() === address);
                if (hit) counts.set(raw, (counts.get(raw) ?? 0) + 1);
                return !hit;
              } catch {
                return true;
              }
            });
            this.data.set(listKey, kept);
            for (const [raw, n] of counts) out.push(k + 1, raw, n);
          });
          return out;
        }
        // lib/receipt-number.ts RECEIPT_NUMBER: a sale's number read, or its room taken and the next number given, in one step.
        if (key.startsWith("-- marktmorgen:receipt-number:v1\n") && args[0] === "3" && args.length === 9) {
          const [, room, numbers, counter, limit, month, reference, entry, keys] = args;
          const held = this.run(["HGET", numbers, reference]);
          if (typeof held === "string") {
            const n = Number(held);
            return Number.isSafeInteger(n) && n >= 1 ? [2, n] : [-1, 0];
          }
          if (!Number.isFinite(Number(entry)) || !Number.isFinite(Number(keys))) return [-1, 0];
          // The count read before any room is taken (GET refuses another type, as Redis does); one INCR cannot add to, or
          // that would pass RECEIPT_NUMBER_MAX (999,999,999,999), takes nothing.
          const count = this.run(["GET", counter]);
          if (count !== null && count !== "0" && !(typeof count === "string" && /^[1-9]\d{0,11}$/.test(count) && Number(count) < 999_999_999_999)) return [-1, 0];
          const size = Number(entry) + (count === null ? Number(keys) : 0);
          const taken = this.storeData([room, limit, "0", month, "a", "rcpt", String(size)]);
          if (!Array.isArray(taken) || taken[0] !== 1) return taken;
          const n = Number(this.run(["INCR", counter]));
          this.run(["HSET", numbers, reference, String(n)]);
          return [3, n];
        }
        // lib/lesson-notes.ts NOTE_SAVE, NOTE_FORGET and NOTE_CLEAR: a student's notes, their tally and the notes' slot in
        // one step. Redis's TIME is this stand-in's clock.
        if (key.startsWith("-- marktmorgen:lesson-note-save:v1\n")) {
          if (args[0] !== "3" || args.length !== 17) return [-1, 0];
          const [, room, notes, prints, limit, month, field, seen, json, rawOld, rawNew, rawMost, rawMine, rawShare, rawTally, print, rawSince] = args;
          const [oldB, newB, most, mine, share, tally, since] = [rawOld, rawNew, rawMost, rawMine, rawShare, rawTally, rawSince].map(Number);
          if (![oldB, newB, most, mine, share, tally, since].every(Number.isFinite) || since < 0 || field === "#" || field === "") return [-1, 0];
          if (print !== "") {
            const erased = this.run(["HGET", prints, print]);
            const start = Math.floor(this.clock() / 1000) - since;
            if (typeof erased === "string" && !(Number(erased) < start - 1)) return [2, 0];
          }
          const held = this.run(["HGET", notes, field]);
          if ((typeof held === "string" ? held : "") !== seen) return [2, 0];
          if (typeof held !== "string" && json === "") return [1, 0];
          const sum = this.run(["HGET", notes, "#"]);
          let had = 0;
          if (typeof sum === "string") {
            had = Number(sum);
            if (!Number.isInteger(had) || had < 0) return [-1, 0];
          } else if (typeof held === "string") return [-1, 0];
          if (typeof held !== "string") {
            const count = Number(this.run(["HLEN", notes])) - (typeof sum === "string" ? 1 : 0);
            if (count >= most) return [3, 0];
          }
          const now = had - oldB + newB;
          if (now < 0) return [-1, 0];
          let delta = newB - oldB;
          if (had === 0 && now > 0) delta += tally;
          else if (had > 0 && now === 0) delta -= tally;
          // The notes' count in the room, read exactly: absent is none yet, anything but a whole number is unknown.
          const all = this.noteCount(this.run(["HGET", room, NOTES_TOTAL_FIELD]));
          if (delta > 0) {
            if (now > mine) return [4, 0];
            if (all === null) return [-1, 0];
            if (all + delta > share) return [5, 0];
          }
          // An unknown count is never given to the room's steps (which read it as 0 and delete it): a shorter or
          // emptied note gives nothing back and the count stays, refusing growth (N1 on #3031).
          const taken = all === null ? [1, Number(this.run(["HGET", room, "#"]) ?? "0") || 0] : this.storeData([room, limit, "0", month, "a", NOTES_TOTAL_FIELD, String(delta)]);
          if (!Array.isArray(taken) || taken[0] !== 1) return taken;
          if (json === "") this.run(["HDEL", notes, field]);
          else this.run(["HSET", notes, field, json]);
          if (now > 0) this.run(["HSET", notes, "#", String(now)]);
          else this.run(["HDEL", notes, "#"]);
          return taken;
        }
        if (key.startsWith("-- marktmorgen:lesson-note-forget:v2\n")) {
          if (args[0] !== "2" || args.length !== 6) return [-1, 0];
          const [, room, notes, limit, month, rawTally] = args;
          const tally = Number(rawTally);
          if (!Number.isFinite(tally)) return [-1, 0];
          const sum = this.run(["HGET", notes, "#"]);
          const n = Number(this.run(["HLEN", notes])) - (typeof sum === "string" ? 1 : 0);
          this.run(["DEL", notes]);
          if (typeof sum !== "string") return [n, 1];
          const had = Number(sum);
          if (!Number.isInteger(had) || had < 0) return [n, -1];
          if (had === 0) return [n, 1];
          if (this.noteCount(this.run(["HGET", room, NOTES_TOTAL_FIELD])) === null) return [n, -1];
          const taken = this.storeData([room, limit, "1", month, "a", NOTES_TOTAL_FIELD, String(-(had + tally))]);
          return [n, Array.isArray(taken) ? taken[0] : -1];
        }
        if (key.startsWith("-- marktmorgen:lesson-note-clear:v1\n")) {
          if (args[0] !== "2" || args.length !== 9) return [-1, 0];
          const [, room, notes, limit, month, prefix, rawTally, rawEntry, rawStep] = args;
          const [tally, entry, step] = [rawTally, rawEntry, rawStep].map(Number);
          if (![tally, entry, step].every(Number.isFinite) || step <= 0 || prefix === "") return [-1, 0];
          const gone: string[] = [];
          let freed = 0;
          for (const [field, value] of this.hash(notes)) {
            if (field === "#" || !field.startsWith(prefix)) continue;
            gone.push(field);
            freed += Math.ceil((entry + Buffer.byteLength(field) + Buffer.byteLength(value)) / step) * step;
          }
          if (gone.length === 0) return [0, 1];
          this.run(["HDEL", notes, ...gone]);
          const sum = this.run(["HGET", notes, "#"]);
          const had = typeof sum === "string" ? Number(sum) : NaN;
          if (!Number.isInteger(had) || had < 0 || freed > had) return [gone.length, -1];
          const left = had - freed;
          let back = freed;
          if (left === 0) {
            back += tally;
            this.run(["HDEL", notes, "#"]);
          } else this.run(["HSET", notes, "#", String(left)]);
          if (this.noteCount(this.run(["HGET", room, NOTES_TOTAL_FIELD])) === null) return [gone.length, -1];
          const taken = this.storeData([room, limit, "1", month, "a", NOTES_TOTAL_FIELD, String(-back)]);
          return [gone.length, Array.isArray(taken) ? taken[0] : -1];
        }
        // lib/creator-card.ts v2: identity/erasure and the room/card mutation in the same step.
        if ((key.startsWith("-- marktmorgen:card-save:v2\n") || key.startsWith("-- marktmorgen:card-drop:v2\n")) && args[0] === "4" && args.length === 12) {
          const [, room, target, liveKey, erasing, limit, month, third, fourth, field, ref, legacyStatsId] = args;
          if (this.run(["HGET", erasing, field]) !== null) return [-4, 0];
          const raw = this.run(["GET", liveKey]);
          if (raw === null) return [-4, 0];
          if (legacyStatsId === "") {
            if (raw !== ref) return [-4, 0];
          } else {
            let record: unknown;
            try { record = JSON.parse(String(raw)); } catch { return [-5, 0]; }
            if (!record || typeof record !== "object") return [-5, 0];
            if ((record as { statsId?: unknown }).statsId !== legacyStatsId) return [-4, 0];
          }
          if (key.startsWith("-- marktmorgen:card-save:v2\n")) {
            const taken = this.storeData([room, limit, "0", month, "s", "card", third]);
            if (Array.isArray(taken) && taken[0] === 1) {
              this.data.set(target, fourth);
              this.until.delete(target);
            }
            return taken;
          }
          const held = this.run(["GET", target]);
          if ((typeof held === "string" ? held : "") !== third) return [2, 0];
          if (typeof held === "string") this.run(["DEL", target]);
          return this.storeData([room, limit, "1", month, "s", "card", "0"]);
        }
        // v1 compatibility lets the same route regression be checked against pre-fix production without a dispatch failure.
        // lib/creator-card.ts SAVE_CARD and DROP_CARD: the card and its data-room slot in one step.
        if (key.startsWith("-- marktmorgen:card-save:v1\n") && args[0] === "2" && args.length === 7) {
          const [, room, target, limit, month, size, json] = args;
          const taken = this.storeData([room, limit, "0", month, "s", "card", size]);
          if (Array.isArray(taken) && taken[0] === 1) {
            this.data.set(target, json);
            this.until.delete(target);
          }
          return taken;
        }
        if (key.startsWith("-- marktmorgen:card-drop:v1\n") && args[0] === "2" && args.length === 6) {
          const [, room, target, limit, month, seen] = args;
          const held = this.run(["GET", target]);
          if ((typeof held === "string" ? held : "") !== seen) return [2, 0];
          if (typeof held === "string") this.run(["DEL", target]);
          return this.storeData([room, limit, "1", month, "s", "card", "0"]);
        }
        if (key.startsWith("-- marktmorgen:path-write:v1\n")) {
          const count=Number(args[0]);
          if(!((count===2 && args.length===9)||(count===4 && args.length===12)))return [-1,0];
          const [room,target,boardKey,mapKey]=args.slice(1,1+count);
          const [limit,month,size,expected,create,json,sid]=args.slice(1+count);
          const map=this.data.get(mapKey);
          const shared=this.data.get(boardKey);
          if(count===4 && (!/^[0-9a-f]{32}$/.test(sid) || (map!==undefined && !(map instanceof Map)) || (shared!==undefined && (!Array.isArray(shared) || (shared.length>0 && typeof shared[0]!=="object")))))return [-1,0];
          const oldMember=count===4 && map instanceof Map?map.get(sid):undefined;
          this.live(target);
          const old=this.data.get(target);
          let before:Record<string,unknown>|null=null;
          if(create==="1") { if(old!==undefined)return [-2,0]; if(expected!=="")return [-1,0]; }
          else if(create==="0") {
            if(old===undefined)return [-2,0];
            try { before=JSON.parse(String(old)); if(!before||before.v!==1)return [-1,0]; if((typeof before.r==="string"?before.r:"")!==expected)return [-2,0]; } catch { return [-1,0]; }
          } else return [-1,0];
          let next:Record<string,unknown>;
          try { next=JSON.parse(json); if(!next||next.v!==1||typeof next.r!=="string"||!/^[0-9a-f]{32}$/.test(next.r)||next.r===expected)return [-1,0]; } catch { return [-1,0]; }
          const board=readPathBoard(next.g);
          if(next.g!==undefined && next.g!==null && !board)return [-1,0];
          if(board && count!==4)return [-1,0];
          if(board && before && readPathBoard(before.g) && !oldMember)return [-2,0];
          const extra=count===4?["s","path-board",board?String(PATH_BOARD_ROOM_BYTES):"0"]:[];
          const taken=this.storeData([room,limit,"0",month,"s","path",size,...extra]);
          if(Array.isArray(taken)&&taken[0]===1) {
            this.data.set(target,json);this.until.delete(target);
            if(count===4) {
              if(oldMember)this.run(["ZREM",boardKey,oldMember]);
              if(board) { const member=pathBoardMember(board);this.run(["ZADD",boardKey,board.score,member]);this.run(["HSET",mapKey,sid,member]); }
              else if(map instanceof Map) { map.delete(sid); if(!map.size)this.data.delete(mapKey); }
              const held=this.data.get(boardKey); if(Array.isArray(held)&&!held.length)this.data.delete(boardKey);
            }
          }
          return taken;
        }
        if (key.startsWith("-- marktmorgen:path-forget:v1\n")) {
          const count=Number(args[0]);
          if(!((count===2 && args.length===4)||(count===4 && args.length===7)))return [-1,0];
          const [room,target,boardKey,mapKey]=args.slice(1,1+count);
          const [month,sid]=args.slice(1+count);
          const map=this.data.get(mapKey);
          const shared=this.data.get(boardKey);
          if(count===4 && (!/^[0-9a-f]{32}$/.test(sid) || (map!==undefined && !(map instanceof Map)) || (shared!==undefined && (!Array.isArray(shared) || (shared.length>0 && typeof shared[0]!=="object")))))return [-1,0];
          const oldMember=count===4 && map instanceof Map?map.get(sid):undefined;
          const taken=this.storeData([room,"0","1",month,"s","path","0",...(count===4?["s","path-board","0"]:[])]);
          if(Array.isArray(taken)&&taken[0]===1) {
            this.data.delete(target);this.until.delete(target);
            if(count===4) {
              if(oldMember)this.run(["ZREM",boardKey,oldMember]);
              if(map instanceof Map) { map.delete(sid);if(!map.size)this.data.delete(mapKey); }
              const held=this.data.get(boardKey);if(Array.isArray(held)&&!held.length)this.data.delete(boardKey);
            }
          }
          return taken;
        }
        // lib/campaign-landing-store.ts WRITE_LANDINGS and DROP_LANDINGS: a product's landings and their slot in one step.
        if (key.startsWith("-- marktmorgen:landings-write:v3\n") && args[0] === "5" && args.length === 13) {
          const [, room, target, gone, live, erasing, limit, month, slot, size, expected, json, field] = args;
          this.scriptCalls += 1;
          if (this.run(["EXISTS", live]) !== 1) return [4, 0];
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erasing, field]) !== 0) return [4, 0];
          if (this.run(["EXISTS", gone]) === 1) return [4, 0];
          const held = this.run(["GET", target]);
          if ((typeof held === "string" ? held : "") !== expected) return [3, 0];
          const taken = this.storeData([room, limit, json === "" ? "1" : "0", month, "s", slot, json === "" ? "0" : size]);
          if (Array.isArray(taken) && taken[0] === 1) {
            if (json === "") this.run(["DEL", target]);
            else {
              this.data.set(target, json);
              this.until.delete(target);
            }
          }
          return taken;
        }
        if (key.startsWith("-- marktmorgen:landings-drop:v2\n") && args[0] === "3" && args.length === 8) {
          const [, room, target, gone, limit, month, slot, seconds] = args;
          const taken = this.storeData([room, limit, "1", month, "s", slot, "0"]);
          if (!Array.isArray(taken) || taken[0] !== 1) return taken;
          this.run(["DEL", target]);
          this.run(["SET", gone, "1", "EX", seconds]);
          return taken;
        }
        // lib/erasure-index.ts FORGET_NOTED and FORGET_NOTED_PART, step for step, read as Redis reads: a missing or
        // empty container is not a key, and a note of another type is refused before anything is deleted (the plain
        // SMEMBERS and ZRANGEBYSCORE here would make an empty one instead).
        if (key.startsWith("-- marktmorgen:forget-noted:v2\n") || key.startsWith("-- marktmorgen:forget-noted-part:v2\n")) {
          const count = Number(args[0]);
          const named = args.slice(1, count + 1);
          const argv = args.slice(count + 1);
          const [index, notes] = named;
          const filled = (one: string) => {
            this.live(one);
            const value = this.data.get(one);
            return value instanceof Set || value instanceof Map ? value.size > 0 : Array.isArray(value) ? value.length > 0 : value !== undefined;
          };
          const members = (one: string, kind: "set" | "zset"): string[] => {
            if (!filled(one)) return [];
            const value = this.data.get(one);
            if (kind === "set" && value instanceof Set) return [...value];
            if (kind === "zset" && Array.isArray(value) && typeof value[0] === "object") return this.run(["ZRANGEBYSCORE", one, "-inf", "+inf"]) as string[];
            throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
          };
          const remove = (keys: string[]) => {
            let gone = 0;
            for (const one of new Set(keys)) {
              if (filled(one)) gone += 1;
              this.run(["DEL", one]);
            }
            return gone;
          };
          if (!Number.isSafeInteger(count) || count < 2 || named.length !== count) throw new Error("MemoryRedis: unsupported EVAL");
          if (key.startsWith("-- marktmorgen:forget-noted-part:v2\n")) {
            if (count < 3 || argv.length) throw new Error("MemoryRedis: unsupported EVAL");
            const records = named.slice(2);
            const typeOf = (one: string) => (filled(one) ? this.run(["TYPE", one]) : "none");
            const [setType, zsetType] = [typeOf(index), typeOf(notes)];
            if ((setType !== "none" && setType !== "set") || (zsetType !== "none" && zsetType !== "zset")) return -1;
            // As a real redis-server runs it: the DEL, then SREM and ZREM; a set or sorted set left empty is no longer a key.
            const gone = remove(records);
            for (const [one, kind, verb] of [[index, "set", "SREM"], [notes, "zset", "ZREM"]] as const) {
              if (!members(one, kind).length) continue;
              this.run([verb, one, ...records]);
              if (!filled(one)) this.run(["DEL", one]);
            }
            return gone;
          }
          const raw = members(index, "set");
          const scored = members(notes, "zset");
          const read = Number(argv[0]);
          if (!Number.isSafeInteger(read) || raw.length !== read || scored.length !== argv.length - 1 - read) return "changed";
          if (!argv.slice(1, read + 1).every((one) => raw.includes(one)) || !argv.slice(read + 1).every((one) => scored.includes(one))) return "changed";
          return [remove(named), (read ? 1 : 0) + (argv.length - 1 - read ? 1 : 0)];
        }
        // lib/stock.ts STOCK_ADMIT and STOCK_BIND (513 [PF1], Codex G2's review of #1730, 5 November 2026), step for step.
        if (key.startsWith("-- marktmorgen:stock-admit:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count), argv = args.slice(1 + count);
          const n = Number(argv[0]);
          if (!Number.isInteger(n) || n < 1 || n > 8 || count !== 2 * n || argv.length !== n + 2) return -1;
          const pending = argv[n + 1];
          for (const k of keys) this.live(k);
          let ours = true;
          for (let i = 0; i < n; i += 1) {
            const lock = this.data.get(keys[i]), hold = this.data.get(keys[n + i]);
            // GET and HEXISTS on a key of another type fail the script, as Redis does.
            if (lock !== undefined && typeof lock !== "string") throw new Error("WRONGTYPE");
            if (hold !== undefined && !(hold instanceof Map)) throw new Error("WRONGTYPE");
            if (lock !== argv[1 + i]) ours = false;
            if (!(hold instanceof Map) || !hold.has(pending)) ours = false;
          }
          if (ours) {
            for (let i = 0; i < n; i += 1) this.run(["DEL", keys[i]]);
            return 1;
          }
          for (let i = 0; i < n; i += 1) if (this.data.get(keys[n + i]) instanceof Map) this.run(["HDEL", keys[n + i], pending]);
          return 0;
        }
        // lib/stock.ts STOCK_SELL (Claude 3's performance audit, 13 November 2026): each sale counted once, from its own
        // field; 1 to MAX_CHECKS (5) checkouts in one script since Claude 5's MÉDIO on #4472.
        if (key.startsWith("-- marktmorgen:stock-sell:v2\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count), argv = args.slice(1 + count);
          if (count !== 1 || argv.length < 1 || argv.length > 5) return -1;
          // Its calls are billed beside the EVAL, as Upstash bills them (Claude 7's MÉDIO on #4472; tests/stock-sell-cost.test.ts),
          // each right before it runs: a record of another kind is refused by the HDEL itself, which is billed, as on
          // Redis (issue #5918, item 9: the refusal came before the HDEL was billed).
          this.scriptCalls += 1;
          const sold = this.run(["HDEL", keys[0], ...argv]) as number;
          if (sold === 0) return 0;
          this.scriptCalls += 1;
          this.run(["HINCRBY", keys[0], "#sold", sold]);
          return sold;
        }
        // v2 (Codex L-20261120-0655): fenced on the store being live as lib/live-fence.ts's SET_IF_STORE_LIVE is, the
        // checkout's hold written and the provisional one let go in the same step. Its calls are billed beside the EVAL.
        if (key.startsWith("-- marktmorgen:stock-bind:v2\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count), argv = args.slice(1 + count);
          const n = Number(argv[0]);
          if (!Number.isInteger(n) || n < 1 || n > 8 || count !== n + 2 || argv.length !== 7) return -1;
          const [, pending, checkout, hold, field, statsId, ref] = argv;
          const live = keys[n], erasing = keys[n + 1];
          this.scriptCalls += 1;
          if (this.run(["HGET", erasing, field]) !== null) return -2;
          this.scriptCalls += 1;
          const held = this.run(["GET", live]);
          if (statsId === "") {
            if (held !== ref) return -2;
          } else {
            if (held === null) return -2;
            if (typeof held !== "string") throw new Error("WRONGTYPE stock-bind: the store's record");
            let record: unknown;
            try { record = JSON.parse(held); } catch { return -1; }
            // As the Lua: cjson decodes an array to a table too, whose statsId is nil, so it answers -2, not -1 (#5093 review).
            if (!record || typeof record !== "object") return -1;
            if ((record as { statsId?: unknown }).statsId !== statsId) return -2;
          }
          let all = 1;
          // Each call billed right before it runs: a record of another kind stops the script at its HSET (issue #5918, item 10).
          for (const k of keys.slice(0, n)) {
            this.scriptCalls += 1;
            this.run(["HSET", k, checkout, hold]);
            this.scriptCalls += 1;
            if (this.run(["HDEL", k, pending]) !== 1) all = 0;
          }
          return all;
        }
        // lib/discount-schedule.ts: keep the decision and queue the warning before removing the due entry.
        if (key.startsWith("-- marktmorgen:dsched-fail-and-tell:v2\n") && args[0] === "3" && args.length === 10) {
          const [, hash, tell, due, field, read, next, score, member, attempt] = args;
          this.scriptCalls += 1;
          if (this.run(["HGET", hash, field]) !== read) return 0;
          if (attempt !== "") {
            this.scriptCalls += 1;
            this.run(["HSET", hash, field, attempt]);
            this.scriptCalls += 1;
            this.run(["ZADD", tell, "NX", score, member]);
          }
          this.scriptCalls += 1;
          this.run(["HSET", hash, field, next]);
          this.scriptCalls += 1;
          this.run(["ZREM", due, member]);
          return 1;
        }
        // lib/calls.ts CONFIRM_STEP: a booking's confirmation mark moved on only from a stage named, read and written in one step.
        // lib/discount-schedule.ts TELL_STEP: a failed code's record written over only while it is the one read, and its
        // member taken off or put back on the line in the same step.
        if (key.startsWith("-- marktmorgen:dsched-tell-step:v1\n") && args[0] === "2" && (args.length === 8 || args.length === 9)) {
          const [, hash, line, field, read, next, op, member, score] = args;
          if (this.run(["HGET", hash, field]) !== read) return 0;
          this.run(["HSET", hash, field, next]);
          if (op === "ZREM") this.run(["ZREM", line, member]);
          else this.run(["ZADD", line, score, member]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:call-confirm-step:v1\n") && args[0] === "1") {
          const held = this.run(["GET", args[1]]);
          if (typeof held !== "string") return [0];
          for (let i = 3; i + 1 < args.length; i += 2) {
            if (held === args[i]) {
              this.run(["SET", args[1], args[i + 1], "XX", "EX", args[2]]);
              return [1, held];
            }
          }
          return [0, held];
        }
        // lib/closing-holds.ts CALL_BUDGET_ONCE: a closing's call budget, set once per ending, step for step (Codex S on #3309).
        if (key.startsWith("-- marktmorgen:closing-call-budget:v1\n") && args[0] === "1" && args.length === 4) {
          const [, work, calls, ending] = args;
          this.live(work);
          const held = this.data.get(work);
          if (held instanceof Map && held.size === 0) this.data.delete(work);
          const type = this.run(["TYPE", work]);
          if (type !== "hash" && type !== "none") return -1;
          if (this.run(["HGET", work, "of"]) === ending) return 0;
          this.run(["DEL", work]);
          this.run(["HSET", work, "calls", calls, "of", ending]);
          return 1;
        }
        // lib/plan-closing.ts CLOSING_START: a closing's told marks, email credit and call budget, started once per ending, the endings compared as numbers, step for step (Codex G on #3299, G112).
        if (key.startsWith("-- marktmorgen:closing-start:v2\n") && args[0] === "3" && args.length === 7) {
          const [, told, credit, work, emails, calls, ending] = args;
          for (const one of [told, credit, work]) {
            this.live(one);
            const held = this.data.get(one);
            if (held instanceof Map && held.size === 0) this.data.delete(one);
          }
          const [t, c, w] = [told, credit, work].map((one) => this.run(["TYPE", one]));
          if ((t !== "hash" && t !== "none") || (c !== "string" && c !== "none") || (w !== "hash" && w !== "none")) return -1;
          // The script's ms(): a whole number of ms in decimal digits, no sign or leading zero, at most 15, else nil.
          const ms = (text: unknown): number | null => (typeof text === "string" && (text === "0" || (text.length <= 15 && /^[1-9][0-9]*$/.test(text))) ? Number(text) : null);
          const end = ms(ending);
          if (end === null) return -1;
          const of = this.run(["HGET", work, "of"]);
          if (of !== null) {
            const was = ms(of);
            if (was === null) return -1;
            if (was === end) return 0;
            if (was > end) return 2;
          }
          this.run(["DEL", told]);
          this.run(["SET", credit, emails]);
          this.run(["DEL", work]);
          this.run(["HSET", work, "calls", calls, "of", ending]);
          return 1;
        }
        // lib/plan-closing.ts CLOSING_STATE_SAVE: a store's closing state written only over the state the run read, step for step.
        if (key.startsWith("-- marktmorgen:closing-state-save:v1\n") && args[0] === "1" && args.length === 5) {
          const [, state, mode, expected, next] = args;
          this.live(state);
          const type = this.run(["TYPE", state]);
          if (type !== "string" && type !== "none") return -1;
          const was = this.run(["GET", state]);
          if (mode === "none") {
            if (was !== null) return 0;
          } else if (mode === "is") {
            if (was !== expected) return 0;
          } else {
            return -1;
          }
          this.run(["SET", state, next]);
          return 1;
        }
        // lib/storage-reservations.ts GIVE_BACK: the reservations of these ids off the store's list, unless its lock is held, or
        // a row of it does not read whole. Each call is counted before it runs, as Upstash bills one that fails.
        if (key.startsWith("-- marktmorgen:storage-give-back:v2\n") && args[0] === "2" && args.length >= 3) {
          const [, record, lock, ...theirs] = args;
          this.scriptCalls += 1;
          if (this.run(["EXISTS", lock]) === 1) return -1;
          this.scriptCalls += 1;
          const raw = this.run(["GET", record]);
          if (raw === null) return 0;
          let rows: unknown;
          try {
            rows = JSON.parse(String(raw));
          } catch {
            return -2;
          }
          if (!Array.isArray(rows) || rows.length > 64) return -2;
          const ids = new Set<unknown>(), files = new Set<unknown>();
          const whose = new RegExp(`^vault/${record.slice(-32)}/[A-Za-z0-9_-]{1,40}/[0-9a-f]{16}-[A-Za-z0-9._-]{1,120}$`);
          const count = (n: unknown, least: number) => typeof n === "number" && n >= least && n < 1e14 && n % 1 === 0;
          for (const row of rows) {
            if (!row || typeof row !== "object") return -2;
            const { id, bytes, at, pathname, uploadId } = row as Record<string, unknown>;
            if (typeof id !== "string" || !/^[0-9a-f]{32}$/.test(id) || ids.has(id) || !count(bytes, 1) || !count(at, 0)) return -2;
            ids.add(id);
            // A row with no file yet has neither.
            if (pathname === undefined && uploadId === undefined) continue;
            if (typeof pathname !== "string" || !whose.test(pathname) || files.has(pathname) || typeof uploadId !== "string" || uploadId === "") return -2;
            files.add(pathname);
          }
          const kept = rows.filter((row) => !theirs.includes((row as { id: string }).id));
          if (kept.length < rows.length) {
            this.scriptCalls += 1;
            this.run(["SET", record, JSON.stringify(kept)]);
          }
          return rows.length - kept.length;
        }
        if (key.startsWith("-- marktmorgen:store-data:v1\n") && args[0] === "1") return this.storeData(args.slice(1));
        if (key.startsWith("-- marktmorgen:store-for-hit:v1\n") && args[0] === "1" && args.length === 5) return this.storeForHit(args.slice(1));
        if (key.startsWith("-- marktmorgen:order-write:v1\n")) return this.orderWrite(args);
        // lib/order-data.ts ORDER_WRITE_IF_HELD: ORDER_WRITE, only while the last key still holds the last argument.
        if (key.startsWith("-- marktmorgen:order-write-if-held:v1\n")) {
          const count = Number(args[0]);
          if (!Number.isSafeInteger(count) || count < 2) return [-1];
          this.scriptCalls += 1;
          if (this.run(["GET", args[count]]) !== args[args.length - 1]) return [-3];
          return this.orderWrite([String(count - 1), ...args.slice(1, count), ...args.slice(1 + count, -1)]);
        }
        if (key.startsWith("-- marktmorgen:order-write-if-new:v1\n")) return this.orderWriteIfNew(args);
        // lib/order-data.ts ORDER_WRITE_IF_STORE_LIVE: the ordinary measured write, only while the store id still
        // exists and the closing walk has not installed its erasure field. The final two keys and final argument are
        // the fence and are removed before the ordinary write is modelled.
        if (key.startsWith("-- marktmorgen:order-write-if-store-live:v1\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          if (!Number.isSafeInteger(count) || count < 3 || argv.length < 2 || argv.at(-1) === "") return [-1];
          const [storeId, erasing] = keys.slice(-2);
          const field = argv.at(-1) as string;
          this.scriptCalls += 1;
          if (this.run(["EXISTS", storeId]) !== 1) return [-3];
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erasing, field]) === 1) return [-3];
          return this.orderWrite([String(count - 2), ...keys.slice(0, -2), ...argv.slice(0, -1)]);
        }
        // lib/licence-keys.ts SALE_SWAP: a sale's place among the keys given changed only while it holds the expected mark.
        if (key.startsWith("-- marktmorgen:license-sale-swap:v1\n") && args[0] === "1" && args.length === 5) {
          const [, sales, reference, expected, next] = args;
          if (this.run(["HGET", sales, reference]) !== expected) return 0;
          this.run(next === "" ? ["HDEL", sales, reference] : ["HSET", sales, reference, next]);
          return 1;
        }
        // lib/order-data.ts ORDER_WRITE_ONCE: ORDER_WRITE behind a once-only mark (KEYS[2]), read first; a mark there
        // writes nothing, and a command refused inside takes the mark back out.
        if (key.startsWith("-- marktmorgen:order-write-once:v1\n") && Number(args[0]) >= 2) {
          this.scriptCalls += 1;
          const held = this.run(["GET", args[2]]);
          if (typeof held === "string") return [-2, held];
          const out = this.orderWrite(args);
          if (Array.isArray(out) && out.slice(1).some((r) => typeof r === "string" && r.startsWith("\u0000order-write-error:"))) {
            this.scriptCalls += 1;
            this.run(["DEL", args[2]]);
          }
          return out;
        }
        if (key.startsWith("-- marktmorgen:recount-page:v1\n") && args[0] === "2") {
          const [state, sums, from, next, ...pairs] = args.slice(1);
          if (pairs.length % 2 !== 0) return -1;
          const st = this.hash(state);
          if (st.get("phase") !== "scan" || st.get("cursor") !== from) return 0;
          for (let i = 0; i < pairs.length; i += 2) if (!/^\d+$/.test(pairs[i + 1])) return -1;
          const sum = this.hash(sums);
          for (let i = 0; i < pairs.length; i += 2) sum.set(pairs[i], String((Number(sum.get(pairs[i])) || 0) + Number(pairs[i + 1])));
          st.set("cursor", next);
          if (next === "0") {
            st.set("phase", "apply");
            st.set("cursor", "0");
          }
          return 1;
        }
        // lib/community-files.ts NOTE_PICTURE: a name with no note and no mark is noted for the member and listed, together.
        if (key.startsWith("-- marktmorgen:community-picture-note:v1\n") && args[0] === "2" && args.length === 7) {
          const [, note, doors, author, seconds, at, path] = args;
          if (this.run(["SET", note, author, "NX", "EX", seconds]) !== "OK") return 0;
          this.run(["ZADD", doors, at, path]);
          return 1;
        }
        // lib/community-files.ts TAKE_PICTURE: the member's note becomes the picture's mark, kept with no end, and the
        // path leaves the doors' list, together.
        if (key.startsWith("-- marktmorgen:community-picture-take:v2\n") && args[0] === "2" && args.length === 6) {
          const [, note, doors, author, mark, path] = args;
          if (this.run(["GET", note]) !== author) return 0;
          this.run(["SET", note, mark]);
          this.run(["ZREM", doors, path]);
          return 1;
        }
        // lib/community-files.ts UNTAKE_PICTURE: only the member's own mark becomes their note again, listed, together.
        if (key.startsWith("-- marktmorgen:community-picture-untake:v1\n") && args[0] === "2" && args.length === 8) {
          const [, note, doors, mark, author, seconds, at, path] = args;
          if (this.run(["GET", note]) !== mark) return 0;
          this.run(["SET", note, author, "EX", seconds]);
          this.run(["ZADD", doors, at, path]);
          return 1;
        }
        // lib/meta-ads.ts CHOOSE_IF_CONNECTED: the account chosen and the generation moved on, together, by one MSET, only
        // while the connection is exactly the one read; a generation INCR would refuse (a key of another kind included,
        // read under pcall) is -1 with nothing changed (tests/meta-redis-scripts.test.ts holds it to Redis, with an MSET
        // an ACL refuses and a full memory, which the stand-in does not have). Every call inside it is counted as Upstash
        // bills a script (scriptCalls).
        if (key.startsWith("-- marktmorgen:meta-choose:v1\n")) {
          const { keys, argv } = evalShape(args);
          if (keys.length < 2 || argv.length !== 2) return -1;
          const call = (command: (string | number)[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          if (call(["GET", keys[0]]) !== argv[0]) return 0;
          // Counted exactly, as the script does on its digits (GPT-6.1 Terra on #5877); the stand-in's own INCR also
          // counts exactly now, in signed 64 bits (issue #5895), but this script does its own sum, as the real one does.
          let gen: unknown;
          try {
            gen = call(["GET", keys[1]]);
          } catch (error) {
            if (!(error instanceof Error && error.message.startsWith("WRONGTYPE"))) throw error;
            return -1;
          }
          const held = gen === null ? BigInt(0) : typeof gen === "string" && /^(0|-?[1-9][0-9]*)$/.test(gen) ? BigInt(gen) : null;
          const top = BigInt("9223372036854775807");
          if (held === null || held < -top - BigInt(1) || held >= top) return -1;
          // One MSET, billed once; the stand-in has none, so it writes the two keys as MSET would (no time to live left).
          this.scriptCalls += 1;
          this.run(["SET", keys[0], argv[1]]);
          this.run(["SET", keys[1], String(held + BigInt(1))]);
          for (const drop of keys.slice(2)) call(["DEL", drop]);
          return 1;
        }
        // lib/meta-ads.ts WRITE_IF_CONNECTED: a write (and its deletes) only while the connection is exactly the one read;
        // -1, as the script answers, for a call of any other shape (tests/meta-redis-scripts.test.ts holds it to Redis).
        if (key.startsWith("-- marktmorgen:meta-if-connected:v1\n")) {
          const { keys, argv } = evalShape(args);
          if (keys.length < 2 || argv.length !== 3 || !(argv[2] === "0" || /^[1-9][0-9]{0,8}$/.test(argv[2]))) return -1;
          const [seen, value, seconds] = argv;
          if (this.run(["GET", keys[0]]) !== seen) return 0;
          this.run(seconds === "0" ? ["SET", keys[1], value] : ["SET", keys[1], value, "EX", seconds]);
          for (const drop of keys.slice(2)) this.run(["DEL", drop]);
          return 1;
        }
        // lib/meta-ads.ts FINISH_UNLESS_GONE: a new connection kept only while its store is live and not erasing (2
        // otherwise, -2 for a record from before ids that does not read, as SET_IF_STORE_LIVE reads them) and no deletion
        // of its Meta user is at or after the cutoff; -1 for a call of any other shape, as the script answers. Every call
        // inside it is counted as Upstash bills a script (scriptCalls).
        if (key.startsWith("-- marktmorgen:meta-finish:v2\n")) {
          const { keys, argv } = evalShape(args);
          if (keys.length !== 7 || argv.length !== 6 || !/^[1-9][0-9]{0,15}$/.test(argv[1]) || argv[2] === "" || argv[3] === "" || argv[5] === "") return -1;
          const [conn, read, stores, user, goneMark, live, erasing] = keys;
          const [connection, cutoff, statsId, field, fenceStatsId, ref] = argv;
          const call = (command: (string | number)[]) => {
            this.scriptCalls += 1;
            return this.run(command);
          };
          if (call(["HGET", erasing, field]) !== null) return 2;
          if (fenceStatsId === "") {
            if (call(["GET", live]) !== ref) return 2;
          } else {
            const raw = call(["GET", live]);
            if (raw === null) return 2;
            let record: unknown;
            try {
              record = JSON.parse(String(raw));
            } catch {
              return -2;
            }
            if (!record || typeof record !== "object" || Array.isArray(record)) return -2;
            if ((record as { statsId?: unknown }).statsId !== fenceStatsId) return 2;
          }
          const gone = call(["GET", goneMark]);
          if (typeof gone === "string" && (!/^[0-9]{1,16}$/.test(gone) || Number(gone) >= Number(cutoff))) return 0;
          // Both sets checked before anything is written, as the script does, so a key of another kind refuses the
          // whole script before any write; SADD alone would refuse only when it is reached.
          for (const set of [stores, user]) {
            const kind = call(["TYPE", set]);
            if (kind !== "set" && kind !== "none") throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
          }
          call(["SET", conn, connection]);
          call(["DEL", read]);
          call(["SADD", stores, statsId]);
          call(["SADD", user, statsId]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:capped-count:v3\n")) return this.cappedCount(args);
        if (key.startsWith("-- marktmorgen:assistant-pool:v1\n")) return this.assistantPool(args);
        if (key.startsWith("-- marktmorgen:studio-demo-door:v2\n")) return this.studioDemo("door", args);
        if (key.startsWith("-- marktmorgen:studio-demo-refuse:v1\n")) return this.studioDemo("refuse", args);
        if (key.startsWith("-- marktmorgen:studio-demo-session-refuse:v1\n")) return this.studioDemo("sessionRefuse", args);
        if (key.startsWith("-- marktmorgen:studio-demo-seed:v1\n")) return this.studioDemo("seed", args);
        if (key.startsWith("-- marktmorgen:studio-demo-take:v1\n")) return this.studioDemo("take", args);
        // lib/team.ts TEAM_INDEX_OFF_TEAM: an id leaves a person's team index only when its team, read in the same step,
        // is still byte for byte the record the read past accepted without them, or still gone (sent as ""):
        // never a second reading of the JSON (Codex L-20261119-0634 on #5010 row 133; before it, Codex U on #3660).
        if (key.startsWith("-- marktmorgen:team-index-off-team:v2\n")) {
          const count = Number(args[0]);
          const keys = args.slice(1, 1 + count);
          const argv = args.slice(1 + count);
          if (!Number.isInteger(count) || count < 2 || argv.length !== 2 * (count - 1)) throw new Error("ERR team-index-off-team: wrong number of keys or arguments");
          const [index, ...teams] = keys;
          let removed = 0;
          teams.forEach((team, i) => {
            this.scriptCalls += 1;
            const raw = this.run(["GET", team]);
            const seen = argv[2 * i + 1];
            const same = seen === "" ? raw === null : raw === seen;
            if (same) {
              this.scriptCalls += 1;
              removed += Number(this.run(["SREM", index, argv[2 * i]]));
            }
          });
          return removed;
        }
        // lib/team-booking.ts WRITE_TEAM_IF_LIVE: every inner call is billed, including short refusals.
        if (key.startsWith("-- marktmorgen:team-setup-live:v1\n") && args[0] === "3" && args.length === 9) {
          const [, identity, erasing, teams, field, product, value, ref, legacyCallsId] = args;
          this.scriptCalls += 1;
          const raw = this.run(["GET", identity]);
          if (typeof raw !== "string") return 0;
          if (legacyCallsId !== "") {
            let record: unknown;
            try { record = JSON.parse(raw); } catch { return 0; }
            if (!record || typeof record !== "object" || (record as { callsId?: unknown }).callsId !== legacyCallsId) return 0;
          } else if (raw.toLowerCase() !== ref) return 0;
          this.scriptCalls += 1;
          if (this.run(["HEXISTS", erasing, field]) === 1) return 0;
          this.scriptCalls += 1;
          this.run(["HSET", teams, product, value]);
          return 1;
        }
        if (key.startsWith("-- marktmorgen:meet-gone:v1\n")) return this.meetGone(args);
        if (key.startsWith("-- marktmorgen:meet-keep:v1\n")) return this.meetKeep(args);
        // The take scripts and their kin, mirrored from the tests' stand-in (lib/redis-memory-take.ts), by the name on the
        // script's first line, so `next dev` and the demo store run them too (#4969's Mobile render). Last, before the
        // refusal: a script the chain above already runs is never taken here.
        const takeName = /^-- marktmorgen:([a-z-]+:v\d+)\n/.exec(key)?.[1] ?? "";
        if (Object.hasOwn(TAKE_SCRIPTS, takeName)) {
          const count = Number(args[0]);
          const rest = args.slice(1);
          return TAKE_SCRIPTS[takeName]((command) => this.run(command), rest.slice(0, count), rest.slice(count));
        }
        if (!key.startsWith("-- marktmorgen:form-opportunity:v1\n") || args[0] !== "1" || args.length !== 5) throw new Error("MemoryRedis: unsupported EVAL");
        const target = args[1];
        this.live(target);
        const held = this.data.get(target);
        if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE");
        const existing = held instanceof Map ? held.get(args[2]) : undefined;
        if (existing !== undefined) return [0, existing];
        if (held instanceof Map && held.size >= Number(args[4])) return [-1, ""];
        this.hash(target).set(args[2], args[3]);
        return [1, args[3]];
      }
      case "SET": {
        const flags = args.slice(1).map((a) => a.toUpperCase());
        // NX is the whole point of a cooldown: it either takes the key or
        // tells the caller somebody already holds it.
        if (flags.includes("NX") && this.data.has(key)) return null;
        if (flags.includes("XX") && !this.data.has(key)) return null;
        this.data.set(key, args[0]);
        // The index is into `flags`, which starts one past the value, so the
        // seconds have to be read from `flags` too. Reading them from `args`
        // gives NaN, the key never expires, and every test about a cooldown
        // passes for the wrong reason.
        const at = flags.indexOf("EX");
        const seconds = at >= 0 ? Number(flags[at + 1]) : NaN;
        // EXAT: the unix second the key ends at (lib/paypal-sales.ts, an order kept until thirty days from opening).
        const exat = flags.indexOf("EXAT");
        const endsAt = exat >= 0 ? Number(flags[exat + 1]) : NaN;
        if (Number.isFinite(seconds)) this.until.set(key, this.clock() + seconds * 1000);
        else if (Number.isFinite(endsAt)) this.until.set(key, endsAt * 1000);
        else this.until.delete(key);
        return "OK";
      }
      // Redis 7's options: NX only when the key has no expiry, XX only when it has one, GT/LT only a later/earlier
      // one (a key with none counts as never expiring); expireAt applies them (before, they were ignored, which turned a
      // fixed window (EXPIRE … NX, lib/window-count.ts) into a sliding one in tests: C7 TTL hunt).
      case "EXPIRE":
        return this.expireAt(key, args[0], (seconds) => this.clock() + seconds * 1000, args.slice(1));
      case "TTL": {
        if (!this.data.has(key)) return -2;
        const ends = this.until.get(key);
        if (ends === undefined) return -1;
        return Math.max(0, Math.ceil((ends - this.clock()) / 1000));
      }
      case "PEXPIRE":
        return this.expireAt(key, args[0], (ms) => this.clock() + ms, args.slice(1));
      case "EXPIREAT":
        return this.expireAt(key, args[0], (seconds) => seconds * 1000, args.slice(1));
      case "PEXPIRETIME": {
        // When the key ends, in ms since the epoch: -1 for none, -2 for a key that is not there (lib/backup-export.ts).
        if (!this.data.has(key)) return -2;
        return this.until.get(key) ?? -1;
      }
      case "PTTL": {
        if (!this.data.has(key)) return -2;
        const ends = this.until.get(key);
        if (ends === undefined) return -1;
        return Math.max(0, ends - this.clock());
      }
      case "INCRBY":
      case "DECRBY":
      case "INCR":
      case "DECR": {
        // Returns the new total, which is how lib/delivery.ts knows the
        // exact delivery that took a store past its allowance. Counted as Redis
        // counts (issue #5895, held to a real Redis in
        // tests/redis-memory-incr.test.ts): exactly, in signed 64 bits; a value
        // or an amount that is not a plain whole number in that range is refused,
        // and so is a total that would leave it, with the key as it was. The
        // reply is the total as a JavaScript number, as a client reads it.
        // In Redis's order: the amount first (DECRBY of the smallest amount overflows before anything else is read),
        // then the key's kind, then the value it holds (review of #5900, A3).
        const by = name === "INCR" ? BigInt(1) : name === "DECR" ? BigInt(-1) : redisInteger(args[0]);
        if (by === null) throw new Error("ERR value is not an integer or out of range");
        if (name === "DECRBY" && by === REDIS_MIN) throw new Error("ERR decrement would overflow");
        // A HyperLogLog is a string whose bytes are no number: "not an integer", as Redis answers.
        const held = asText(this.data.get(key));
        if (held !== undefined && typeof held !== "string") throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
        const from = held === undefined ? BigInt(0) : redisInteger(held);
        if (from === null) throw new Error("ERR value is not an integer or out of range");
        const next = from + (name === "DECRBY" ? -by : by);
        if (next > REDIS_MAX || next < REDIS_MIN) throw new Error("ERR increment or decrement would overflow");
        this.data.set(key, next.toString());
        return Number(next);
      }
      case "GET": {
        const held = asText(this.data.get(key));
        if (held === undefined) return null;
        if (typeof held !== "string") throw new Error("WRONGTYPE");
        return held;
      }
      case "PERSIST":
        // Keeps a key for good: 1 when it had an expiry to take off.
        return this.data.has(key) && this.until.delete(key) ? 1 : 0;
      case "MGET": {
        // Several keys read at once, each as GET would answer it.
        return rest.map(String).map((name) => {
          this.live(name);
          const held = asText(this.data.get(name));
          return typeof held === "string" ? held : null;
        });
      }
      case "GETDEL": {
        // Read once and gone: what a consent's state is taken with. A key of another kind is refused and kept, as Redis does
        // (issue #5918, item 1; before, it answered null).
        const held = asText(this.data.get(key));
        if (held === undefined) return null;
        if (typeof held !== "string") throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
        this.data.delete(key);
        this.until.delete(key);
        return held;
      }
      case "DEL": {
        // DEL takes several keys. An empty list, set, sorted set or hash does not exist in Redis (it goes with its last
        // member), so one this stand-in left behind on a read is removed here without being counted, as Redis answers.
        let gone = 0;
        // Its expiry goes with it, as in Redis: a key made again under the same name starts with none (C7 TTL hunt).
        for (const one of [key, ...args]) {
          const there = this.data.has(one) && !MemoryRedis.empty(this.data.get(one));
          if (this.data.delete(one) && there) gone += 1;
          this.until.delete(one);
        }
        return gone;
      }
      case "EXISTS":
        return this.data.has(key) && !MemoryRedis.empty(this.data.get(key)) ? 1 : 0;
      case "DUMP": {
        // A stand-in for Redis's own serialized value (lib/backup-export.ts): the value and its type, never the key
        // name or its time to live, as DUMP's is; RESTORE below is the only reader of it. Null for a missing key.
        const held = this.data.get(key);
        if (held === undefined) return null;
        // A HyperLogLog keeps its kind, so a restored copy is refused where the original is (review of #5916, A1).
        const t = typeof held === "string" ? "string" : held instanceof HyperLogLog ? "hll" : held instanceof Map ? "hash" : held instanceof Set ? "set" : held.length && typeof held[0] === "object" ? "zset" : "list";
        const v = held instanceof HyperLogLog ? [...held.seen] : held instanceof Map || held instanceof Set ? [...held] : held;
        return `\u0000MMDUMP1${JSON.stringify({ t, v })}`;
      }
      case "RESTORE": {
        // RESTORE key ttl payload [REPLACE] [ABSTTL]: refused for a key that is there without REPLACE (BUSYKEY).
        const [ttlRaw, payload, ...flags] = args;
        const options = flags.map((f) => f.toUpperCase());
        if (this.data.has(key) && !options.includes("REPLACE")) throw new Error("BUSYKEY Target key name already exists.");
        const ttl = Number(ttlRaw);
        if (!Number.isSafeInteger(ttl) || ttl < 0 || typeof payload !== "string" || !payload.startsWith("\u0000MMDUMP1")) throw new Error("ERR DUMP payload version or checksum are wrong");
        const { t, v } = JSON.parse(payload.slice("\u0000MMDUMP1".length)) as { t: string; v: unknown };
        const entry: Entry =
          t === "string" ? (v as string)
          : t === "hash" ? new Map(v as [string, string][])
          : t === "set" ? new Set(v as string[])
          : t === "hll" ? new HyperLogLog(new Set(v as string[]))
          : (v as Entry);
        this.data.set(key, entry);
        this.until.delete(key);
        if (ttl > 0) {
          const end = options.includes("ABSTTL") ? ttl : this.clock() + ttl;
          // An end already reached keeps nothing, as Redis does (restoreCommand, checkAlreadyExpired: `when <= now`).
          if (end <= this.clock()) this.data.delete(key);
          else this.until.set(key, end);
        }
        return "OK";
      }
      case "TYPE": {
        // As Redis names them, for a test that walks every key (tests/erasure-world.ts).
        const held = this.data.get(key);
        if (held === undefined || MemoryRedis.empty(held)) return "none";
        if (typeof held === "string" || held instanceof HyperLogLog) return "string";
        if (held instanceof Map) return "hash";
        if (held instanceof Set) return "set";
        if (Array.isArray(held) && held.length && typeof held[0] === "object") return "zset";
        return Array.isArray(held) ? "list" : "none";
      }

      case "RPUSH": {
        const list = this.list(key);
        list.push(...args);
        return list.length;
      }
      case "LPUSH": {
        // Each value goes to the front in turn, as Redis does it: the last
        // one named ends up first.
        const list = this.list(key);
        for (const value of args) list.unshift(value);
        return list.length;
      }
      case "LPOP": {
        // LPOP key, no count (lib/licence-keys.ts, a key from the pool): the first item, or null; an emptied list is gone.
        if (args.length) throw new Error("ERR LPOP with a count is not implemented in MemoryRedis");
        if (!this.data.has(key)) return null;
        const list = this.list(key);
        const first = list.shift() ?? null;
        if (!list.length) this.data.delete(key);
        return first;
      }
      case "LTRIM": {
        const list = this.list(key);
        const [from, to] = [Number(args[0]), Number(args[1])];
        const start = from < 0 ? Math.max(0, list.length + from) : from;
        const end = to < 0 ? list.length + to : to;
        this.data.set(key, list.slice(start, end + 1));
        return "OK";
      }
      case "LRANGE": {
        const list = this.list(key);
        const [from, to] = [Number(args[0]), Number(args[1])];
        const start = from < 0 ? Math.max(0, list.length + from) : from;
        const end = to < 0 ? list.length + to : to;
        return list.slice(start, end + 1);
      }
      case "LREM": {
        // LREM key count value: count 0 takes every one, as the erasures use it.
        if (!this.data.has(key)) return 0;
        const list = this.list(key);
        const [count, value] = [Number(args[0]), args[1]];
        let gone = 0;
        const kept = list.filter((item) => {
          if (item === value && (count === 0 || gone < Math.abs(count))) {
            gone += 1;
            return false;
          }
          return true;
        });
        this.data.set(key, kept);
        return gone;
      }
      case "STRLEN": {
        // A key of another kind is refused, as Redis does (issue #5918, item 1; before, it answered 0).
        const held = asText(this.data.get(key));
        if (held === undefined) return 0;
        if (typeof held !== "string") throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
        return Buffer.byteLength(held, "utf8");
      }
      case "ZSCAN": {
        // ZSCAN key cursor [COUNT n]: everything at once, member and score, the cursor back at "0", as HSCAN does.
        const flat: string[] = [];
        const all = this.zset(key);
        // A set past a listpack's size writes its scores another way here, and only here: "%.17Lg" (GPT-6.1 Terra on #6077).
        const large = all.length > 128 || all.some((e) => Buffer.byteLength(e.member, "utf8") > 64);
        for (const e of all) flat.push(e.member, large ? printfText(e.score, 17) : scoreText(e.score));
        return ["0", flat];
      }
      case "LLEN":
        return this.data.has(key) ? this.list(key).length : 0;
      case "LPOP": {
        // LPOP key, one at a time as lib/licence-keys.ts takes a key from its pool: nil on an empty list, which goes.
        if (!this.data.has(key)) return null;
        const list = this.list(key);
        const first = list.shift() ?? null;
        if (!list.length) this.data.delete(key);
        return first;
      }
      case "LINDEX": {
        if (!this.data.has(key)) return null;
        const list = this.list(key);
        const at = Number(args[0]);
        return list[at < 0 ? list.length + at : at] ?? null;
      }

      case "HSET": {
        // How many fields are new, as Redis answers: 0 when every field was already there (issue #5918, item 12; before,
        // always 1).
        const hash = this.hash(key);
        let added = 0;
        for (let i = 0; i + 1 < args.length; i += 2) {
          if (!hash.has(args[i])) added += 1;
          hash.set(args[i], args[i + 1]);
        }
        return added;
      }
      case "HSETNX": {
        const hash = this.hash(key);
        if (hash.has(args[0])) return 0;
        hash.set(args[0], args[1]);
        return 1;
      }
      case "HGET":
        return this.hash(key).get(args[0]) ?? null;
      case "HEXISTS":
        return this.hash(key).has(args[0]) ? 1 : 0;
      case "HSTRLEN": {
        const value = this.hash(key).get(args[0]);
        return typeof value === "string" ? new TextEncoder().encode(value).length : 0;
      }
      case "HMGET":
        return args.map((field) => this.hash(key).get(field) ?? null);
      case "HDEL": {
        const hash = this.hash(key);
        let gone = 0;
        for (const field of args) if (hash.delete(field)) gone += 1;
        return gone;
      }
      case "HGETALL": {
        const flat: string[] = [];
        for (const [field, value] of this.hash(key)) flat.push(field, value);
        return flat;
      }
      case "HKEYS":
        return [...this.hash(key).keys()];
      case "HVALS":
        return [...this.hash(key).values()];
      case "HLEN":
        return this.hash(key).size;
      case "SCAN": {
        // SCAN cursor [MATCH pattern] [COUNT n]: here the "key" is the cursor.
        // Every match at once, with the cursor back at "0", as HSCAN does.
        const flags = args.map((a) => a.toUpperCase());
        const at = flags.indexOf("MATCH");
        const pattern = at >= 0 ? args[at + 1] : "*";
        const matcher = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
        for (const k of [...this.data.keys()]) this.live(k);
        const found = [...this.data.keys()].filter((k) => matcher.test(k) && !MemoryRedis.empty(this.data.get(k)));
        return ["0", found];
      }
      case "HSCAN": {
        // HSCAN key cursor [COUNT n]. COUNT is only a hint in Redis, so
        // answering everything at once with the cursor back at "0" is a reply
        // a real server may give; a caller that pages correctly handles both.
        const flat: string[] = [];
        for (const [field, value] of this.hash(key)) flat.push(field, value);
        return ["0", flat];
      }
      case "HINCRBY": {
        // Counted as Redis counts it (issue #5903, held to a real Redis in tests/redis-memory-hincrby.test.ts): exactly,
        // in signed 64 bits. In Redis's order: the amount first, then the key's kind, then the field's value; an amount
        // or a value that is not a plain whole number in that range is refused, and so is a total that would leave it,
        // with the hash as it was. The reply is the total as a JavaScript number, as a client reads it.
        const by = redisInteger(args[1]);
        if (by === null) throw new Error("ERR value is not an integer or out of range");
        const hash = this.hash(key);
        const held = hash.get(args[0]);
        const from = held === undefined ? BigInt(0) : redisInteger(held);
        if (from === null) throw new Error("ERR hash value is not an integer");
        const next = from + by;
        if (next > REDIS_MAX || next < REDIS_MIN) throw new Error("ERR increment or decrement would overflow");
        hash.set(args[0], next.toString());
        return Number(next);
      }

      case "SADD": {
        const set = this.set(key);
        let added = 0;
        for (const one of args) if (!set.has(one)) { set.add(one); added += 1; }
        return added;
      }
      // A count of distinct things, kept by the real one as an estimate in a
      // few kilobytes. Here it is the set of what was added, so it is exact:
      // what matters to the code that uses it is that something new answers 1.
      case "PFADD": {
        // A new key answers 1 even with nothing added, and is kept empty, as Redis keeps it.
        const made = !this.data.has(key);
        const seen = this.hll(key, true).seen;
        let changed = made ? 1 : 0;
        for (const one of args) if (!seen.has(one)) { seen.add(one); changed = 1; }
        return changed;
      }
      case "PFCOUNT": {
        const seen = new Set<string>(this.hll(key, false).seen);
        for (const other of args) for (const one of this.hll(other, false).seen) seen.add(one);
        return seen.size;
      }
      case "SREM": {
        const set = this.set(key);
        let gone = 0;
        for (const one of args) if (set.delete(one)) gone += 1;
        // As redis-server: a set left empty is no longer a key (#4263's "log out of all devices" removes its members).
        if (!set.size) this.data.delete(key);
        return gone;
      }
      case "SISMEMBER":
        return this.set(key).has(args[0]) ? 1 : 0;
      case "SMISMEMBER": {
        const members = this.set(key);
        return args.map((member) => (members.has(member) ? 1 : 0));
      }
      case "SMEMBERS":
        return [...this.set(key)];
      case "SRANDMEMBER": {
        // With a positive count, as Redis answers it: that many distinct members at most (the order is Redis's own).
        const count = Number(args[0]);
        if (!Number.isSafeInteger(count) || count < 0) throw new Error("ERR value is not an integer or out of range");
        return [...this.set(key)].slice(0, count);
      }
      case "SUNION": {
        // Read without making any key, as Redis does; a key of another kind is refused.
        const out = new Set<string>();
        for (const one of [key, ...args]) {
          this.live(one);
          const held = this.data.get(one);
          if (held === undefined) continue;
          if (!(held instanceof Set)) throw new Error("WRONGTYPE");
          for (const member of held) out.add(member);
        }
        return [...out];
      }
      case "SCARD":
        return this.set(key).size;
      case "SSCAN":
        // Every member at once, with the cursor back at "0", as SCAN does here.
        return ["0", [...this.set(key)]];
      case "SPOP": {
        const set = this.set(key);
        const first = [...set][0];
        if (first === undefined) return null;
        set.delete(first);
        return first;
      }

      case "ZADD": {
        // Flags before the first score, in any order, as Redis reads them. "NX": a member already there keeps the
        // score it has. "XX": only a member already there is moved. "GT" / "LT": a member already there is moved only to
        // a greater / lesser score (a new member is still added). "CH": count the members changed too. "INCR": add the
        // one score given to the member's, and answer the new score, or nil when NX, XX, GT or LT kept it from being
        // done (issue #5985: "INCR" was read as a score and its number as a member).
        let flags = 0;
        while (flags < args.length && ["NX", "XX", "GT", "LT", "CH", "INCR"].includes(String(args[flags]).toUpperCase())) flags += 1;
        const set = new Set(args.slice(0, flags).map((flag) => String(flag).toUpperCase()));
        const onlyNew = set.has("NX");
        const onlyOld = set.has("XX");
        // Redis refuses its options in this order, all before it looks at the key (issue #5918, item 23: the key's kind
        // was read first, so a string key answered WRONGTYPE): NX with XX, then GT or LT with NX and GT with LT, then INCR
        // with more than one pair, then an INCR amount that is not a float.
        if (onlyNew && onlyOld) throw new Error("ERR XX and NX options at the same time are not compatible");
        if ((onlyNew && (set.has("GT") || set.has("LT"))) || (set.has("GT") && set.has("LT"))) throw new Error("ERR GT, LT, and/or NX options at the same time are not compatible");
        if (set.has("INCR") && args.length - flags > 2) throw new Error("ERR INCR option supports a single increment-element pair");
        // Every score is read before the key's kind is looked at and before any member is written, as Redis reads them
        // (review of #5995: "ZADD k 1 a notfloat b" wrote a and b, the second at NaN).
        const pairs = args.slice(flags);
        const scores = pairs.filter((_, i) => i % 2 === 0 && i + 1 < pairs.length).map(redisFloat);
        const by = set.has("INCR") ? scores[0] : 0;
        const z = this.zset(key);
        if (set.has("INCR")) {
          const member = args[flags + 1];
          const at = z.findIndex((e) => e.member === member);
          if (at >= 0 ? onlyNew : onlyOld) return null;
          // A new member takes the amount as given, as Redis does (so -0 answers "-0").
          const score = at >= 0 ? z[at].score + by : by;
          // +inf and -inf added: Redis refuses, after NX and XX and before GT, LT and the write (review of #5995).
          if (Number.isNaN(score)) throw new Error("ERR resulting score is not a number (NaN)");
          if (at >= 0 && (set.has("GT") || set.has("LT")) && !(set.has("GT") ? score > z[at].score : score < z[at].score)) return null;
          if (at >= 0) z[at].score = kept(score);
          else z.push({ score: kept(score), member });
          z.sort((a, b) => zsetOrder(a, b));
          this.data.set(key, z);
          return scoreText(score);
        }
        const moves = (from: number, to: number) => (set.has("GT") ? to > from : set.has("LT") ? to < from : to !== from);
        // Redis's answer: the members added, or with CH the members added or whose score changed.
        let added = 0;
        let changed = 0;
        for (let i = 0; i + 1 < pairs.length; i += 2) {
          const score = kept(scores[i / 2]);
          const member = pairs[i + 1];
          const at = z.findIndex((e) => e.member === member);
          if (at >= 0) {
            if (!onlyNew && moves(z[at].score, score)) {
              z[at].score = score;
              changed += 1;
            }
          } else if (!onlyOld) {
            z.push({ score, member });
            added += 1;
          }
        }
        z.sort((a, b) => zsetOrder(a, b));
        return set.has("CH") ? added + changed : added;
      }
      case "ZREM": {
        const z = this.zset(key);
        let gone = 0;
        for (const member of args) {
          const at = z.findIndex((e) => e.member === member);
          if (at >= 0) { z.splice(at, 1); gone += 1; }
        }
        // Redis deletes a sorted set left empty: EXISTS then answers 0.
        if (z.length === 0) this.data.delete(key);
        return gone;
      }
      case "ZREMRANGEBYSCORE": {
        // Inclusive on both ends unless the bound starts with "(", as in Redis. A bound that is
        // not a float is refused before anything is touched, as Redis refuses it ("ERR min or
        // max is not a float"), so a script sending "undefined" fails here as it would there.
        const low = scoreBound(args[0]);
        const high = scoreBound(args[1]);
        const z = this.zset(key);
        let gone = 0;
        for (let i = z.length - 1; i >= 0; i -= 1) {
          const s = z[i].score;
          const above = low.open ? s > low.value : s >= low.value;
          const below = high.open ? s < high.value : s <= high.value;
          if (above && below) { z.splice(i, 1); gone += 1; }
        }
        return gone;
      }
      case "ZCARD":
        return this.zset(key).length;
      case "ZSCORE": {
        const found = this.zset(key).find((e) => e.member === args[0]);
        return found ? scoreText(found.score) : null;
      }
      case "ZMSCORE": {
        // Redis 6.2: one answer per member asked, its score as text or null, in the order asked.
        const z = this.zset(key);
        return args.map((member) => {
          const found = z.find((e) => e.member === member);
          return found ? scoreText(found.score) : null;
        });
      }
      case "ZREMRANGEBYRANK": {
        const z = this.zset(key);
        const [from, to] = [Number(args[0]), Number(args[1])];
        const start = from < 0 ? Math.max(0, z.length + from) : from;
        const end = to < 0 ? z.length + to : to;
        if (end < start) return 0;
        const gone = z.splice(start, end - start + 1);
        return gone.length;
      }
      case "ZCOUNT": {
        // Both bounds read as Redis reads them, before the key's kind (scoreBound).
        const from = scoreBound(args[0]);
        const to = scoreBound(args[1]);
        return this.zset(key).filter(
          (e) => (from.open ? e.score > from.value : e.score >= from.value) && (to.open ? e.score < to.value : e.score <= to.value),
        ).length;
      }
      case "ZRANGEBYSCORE": {
        // "(5" means "after 5", which is how the room asks for what is new. Both bounds read as Redis reads them, before
        // the key's kind (scoreBound).
        const from = scoreBound(args[0]);
        const to = scoreBound(args[1]);
        const z = this.zset(key);
        const page = z.filter(
          (e) =>
            (from.open ? e.score > from.value : e.score >= from.value) &&
            (to.open ? e.score < to.value : e.score <= to.value),
        );
        const flags = args.map((a) => a.toUpperCase());
        const at = flags.indexOf("LIMIT");
        const limited = at >= 0 ? page.slice(Number(args[at + 1]), Number(args[at + 1]) + Number(args[at + 2])) : page;
        if (flags.includes("WITHSCORES")) return limited.flatMap((e) => [e.member, scoreText(e.score)]);
        return limited.map((e) => e.member);
      }
      case "ZREVRANGEBYSCORE": {
        // Note the order: max first, then min, the reverse of ZRANGEBYSCORE.
        // Getting that round the wrong way gives an empty answer rather than
        // an error, so a search would quietly find nothing and every check
        // about it would pass for the wrong reason.
        const to = scoreBound(args[0]);
        const from = scoreBound(args[1]);
        const page = [...this.zset(key)]
          .reverse()
          .filter(
            (e) =>
              (from.open ? e.score > from.value : e.score >= from.value) &&
              (to.open ? e.score < to.value : e.score <= to.value),
          );
        const flags = args.map((a) => a.toUpperCase());
        const at = flags.indexOf("LIMIT");
        const limited = at >= 0 ? page.slice(Number(args[at + 1]), Number(args[at + 1]) + Number(args[at + 2])) : page;
        if (flags.includes("WITHSCORES")) return limited.flatMap((e) => [e.member, scoreText(e.score)]);
        return limited.map((e) => e.member);
      }
      case "ZINTERSTORE": {
        // ZINTERSTORE dest numkeys key... [WEIGHTS w...] [AGGREGATE SUM|MIN|MAX]. The destination is
        // `key`; the sources follow the count; each source's scores are multiplied by its weight first.
        const howMany = Number(args[0]);
        const sources = args.slice(1, 1 + howMany);
        const flags = args.map((a) => a.toUpperCase());
        const how = flags.indexOf("AGGREGATE") >= 0 ? flags[flags.indexOf("AGGREGATE") + 1] : "SUM";
        const weights = this.weights(flags, args, howMany);
        const [[firstKey, firstWeight] = ["", 1], ...rest] = this.bySize(sources, weights);
        const held = new Map<string, number>();
        for (const entry of this.zsetSeen(firstKey)) held.set(entry.member, weighed(entry.score, firstWeight));
        for (const [other, weight] of rest) {
          // A later set's score is weighed as it is (Redis turns NaN into 0 only in the sum, or keeps the target).
          const theirs = new Map(this.zsetSeen(other).map((e) => [e.member, e.score * weight]));
          for (const [member, score] of [...held]) {
            const found = theirs.get(member);
            if (found === undefined) {
              held.delete(member);
              continue;
            }
            held.set(member, aggregate(how, score, found));
          }
        }
        // A result with no member deletes the destination, as Redis does.
        const made = [...held].map(([member, score]) => ({ score: kept(score), member }));
        made.sort((a, b) => zsetOrder(a, b));
        if (made.length) this.data.set(key, made);
        else this.data.delete(key);
        this.until.delete(key);
        // Redis answers with how many are in the set it just made, which is
        // what the search reads its total from.
        return made.length;
      }
      case "ZINCRBY": {
        // The amount is read first, as Redis reads it, and one it does not read as a float is refused before the key's
        // kind is looked at (issue #5918, item 24: the kind came first, and the amount was never checked).
        const by = redisFloat(args[0]);
        const z = this.zset(key);
        const member = args[1];
        const at = z.findIndex((e) => e.member === member);
        const score = at >= 0 ? z[at].score + by : by;
        // +inf and -inf added: refused, and the score it had stays (review of #5995).
        if (Number.isNaN(score)) throw new Error("ERR resulting score is not a number (NaN)");
        if (at >= 0) z[at].score = kept(score);
        else z.push({ score: kept(score), member });
        z.sort((a, b) => zsetOrder(a, b));
        this.data.set(key, z);
        return scoreText(score);
      }
      case "ZUNIONSTORE": {
        // ZUNIONSTORE dest numkeys key... [WEIGHTS w...] [AGGREGATE SUM|MIN|MAX] — scores summed by default, as
        // Redis does, each source's scores multiplied by its weight first.
        const howMany = Number(args[0]);
        const sources = args.slice(1, 1 + howMany);
        const flags = args.map((a) => a.toUpperCase());
        const how = flags.indexOf("AGGREGATE") >= 0 ? flags[flags.indexOf("AGGREGATE") + 1] : "SUM";
        const weights = this.weights(flags, args, howMany);
        const held = new Map<string, number>();
        for (const [one, weight] of this.bySize(sources, weights)) {
          for (const entry of this.zsetSeen(one)) {
            const score = weighed(entry.score, weight);
            const before = held.get(entry.member);
            held.set(entry.member, before === undefined ? score : aggregate(how, before, score));
          }
        }
        // A result with no member deletes the destination, as Redis does.
        const made = [...held].map(([member, score]) => ({ score: kept(score), member }));
        made.sort((a, b) => zsetOrder(a, b));
        if (made.length) this.data.set(key, made);
        else this.data.delete(key);
        this.until.delete(key);
        return made.length;
      }
      case "ZREVRANK": {
        const z = [...this.zset(key)].reverse();
        const at = z.findIndex((e) => e.member === args[0]);
        return at >= 0 ? at : null;
      }
      case "ZRANGE": {
        // By rank only (no BYSCORE / BYLEX / REV): from the lowest score, members of a score by their bytes.
        const z = this.zset(key);
        const [from, to] = [Number(args[0]), Number(args[1])];
        const start = from < 0 ? Math.max(0, z.length + from) : from;
        const end = to < 0 ? z.length + to : to;
        const page = z.slice(start, end + 1);
        if (args.slice(2).map((a) => a.toUpperCase()).includes("WITHSCORES")) return page.flatMap((e) => [e.member, scoreText(e.score)]);
        return page.map((e) => e.member);
      }
      case "ZREVRANGE": {
        const z = [...this.zset(key)].reverse();
        const [from, to] = [Number(args[0]), Number(args[1])];
        const start = from < 0 ? Math.max(0, z.length + from) : from;
        const end = to < 0 ? z.length + to : to;
        const page = z.slice(start, end + 1);
        if (args.map((a) => a.toUpperCase()).includes("WITHSCORES")) {
          return page.flatMap((e) => [e.member, scoreText(e.score)]);
        }
        return page.map((e) => e.member);
      }

      default:
        throw new Error(`MemoryRedis does not implement ${name}`);
    }
  }

  /**
   * The host claim script (lib/host-claims.ts, CLAIM_HOST_TIMES), modelled
   * step for step: the same refusals, in the same order, writing nothing
   * unless every host's time is free. scripts/test_host_claims_redis.py runs
   * the script itself against a real Redis.
   */
  /** lib/store-data.ts, TAKE_DATA: the same steps, in the same order. */
  /** Whether a key holds anything: a read here makes an empty one, which Redis never keeps. */
  private present(key: string): boolean {
    this.live(key);
    const held = this.data.get(key);
    if (held === undefined) return false;
    if (typeof held === "string" || held instanceof HyperLogLog) return true;
    return held instanceof Map || held instanceof Set ? held.size > 0 : held.length > 0;
  }

  /** What Redis's TYPE would say of a key, an empty one being none. */
  private typeOf(key: string): string {
    if (!this.present(key)) return "none";
    return String(this.run(["TYPE", key]));
  }

  /**
   * lib/order-data.ts, ORDER_WRITE_IF_NEW: the same checks before anything is written (hash writes only, each well
   * formed, the first an HSETNX, on keys that are hashes or not there, the room included), {-2} with nothing written
   * when that HSETNX's field is already there, and otherwise ORDER_WRITE as it runs.
   */
  private orderWriteIfNew(args: string[]): unknown {
    const count = Number(args[0]);
    const keys = args.slice(1, 1 + count);
    const argv = args.slice(1 + count);
    const n = Number(argv[0]);
    const hashOrNone = (key: string) => {
      this.scriptCalls += 1;
      return ["hash", "none"].includes(this.typeOf(key));
    };
    if (!Number.isInteger(n) || n < 1 || n > 48 || argv[1] !== "HSETNX" || argv[3] !== "2" || !hashOrNone(keys[0])) return [-1];
    let i = 1;
    for (let c = 0; c < n; c += 1) {
      const name = argv[i];
      const k = Number(argv[i + 1]);
      const argc = Number(argv[i + 2]);
      if (!Number.isInteger(k) || k < 2 || !keys[k - 1] || !Number.isInteger(argc) || i + 2 + argc > argv.length - 1) return [-1];
      if (!((name === "HSETNX" && argc === 2) || (name === "HSET" && argc >= 2 && argc % 2 === 0) || (name === "HDEL" && argc >= 1))) return [-1];
      if (!hashOrNone(keys[k - 1])) return [-1];
      i += 3 + argc;
    }
    if (i !== argv.length) return [-1];
    const first = keys[Number(argv[2]) - 1];
    this.scriptCalls += 1;
    if (this.typeOf(first) === "hash" && this.hash(first).has(argv[4])) return [-2];
    return this.orderWrite(args);
  }

  /**
   * lib/order-data.ts, ORDER_WRITE: each command run as Redis runs it, and
   * charged what it added, the way the script measures it (UTF-8 bytes).
   * Each call the script makes is counted in scriptCalls as it makes it, one
   * the command refuses too, but not one with too few words, which Redis never
   * runs (issue #5918, item 22).
   */
  private orderWrite(args: string[]): unknown {
    const count = Number(args[0]);
    const keys = args.slice(1, 1 + count);
    const argv = args.slice(1 + count);
    const allowed = new Set(["SET", "HSET", "HSETNX", "HINCRBY", "SADD", "ZADD", "ZINCRBY", "RPUSH", "LPUSH", "INCR", "INCRBY", "DECR", "DECRBY", "EXPIRE", "PEXPIRE", "EXPIREAT", "PEXPIREAT", "DEL", "HDEL", "SREM", "ZREM"]);
    const n = Number(argv[0]);
    if (!Number.isInteger(n) || n < 1 || n > 48) return [-1];
    const plan: { name: string; key: string; args: string[] }[] = [];
    let i = 1;
    for (let c = 0; c < n; c += 1) {
      const name = argv[i];
      const k = Number(argv[i + 1]);
      const argc = Number(argv[i + 2]);
      if (!allowed.has(name) || !Number.isInteger(k) || k < 2 || !keys[k - 1] || !Number.isInteger(argc) || argc < 0 || i + 2 + argc > argv.length - 1) return [-1];
      plan.push({ name, key: keys[k - 1], args: argv.slice(i + 3, i + 3 + argc) });
      i += 3 + argc;
    }
    if (i !== argv.length) return [-1];
    const bytes = (text: string) => Buffer.byteLength(text, "utf8");
    const kind = (key: string) => {
      this.scriptCalls += 1;
      return this.typeOf(key);
    };
    const existed = new Map<string, boolean>();
    let grown = 0;
    const replies: unknown[] = [];
    for (const { name, key, args: rest } of plan) {
      if (!existed.has(key)) {
        this.scriptCalls += 1; // EXISTS
        existed.set(key, this.present(key));
      }
      const t = kind(key);
      const strlen = () => {
        if (kind(key) !== "string") return 0;
        this.scriptCalls += 1; // STRLEN
        return bytes(String(asText(this.data.get(key))));
      };
      // HEXISTS, and HSTRLEN of a field that is there. Before the command, a key that is not there is not asked.
      const field = (f: string) => {
        this.scriptCalls += 1;
        const held = this.typeOf(key) === "hash" ? (this.data.get(key) as Map<string, string>).get(f) : undefined;
        if (held === undefined) return null;
        this.scriptCalls += 1;
        return bytes(held);
      };
      const member = (m: string) => {
        this.scriptCalls += 1; // SISMEMBER or ZSCORE, not asked of a key that is not there before the command
        const held = this.typeOf(key);
        if (held === "set") return (this.data.get(key) as Set<string>).has(m);
        if (held === "zset") return (this.data.get(key) as { member: string }[]).some((e) => e.member === m);
        return false;
      };
      let before: number | Map<string, number | null> | Map<string, boolean> = 0;
      if (name === "SET" || name === "INCR" || name === "INCRBY" || name === "DECR" || name === "DECRBY") before = strlen();
      else if ((name === "HSET" || name === "HSETNX") && (t === "hash" || t === "none")) {
        const fields = new Map<string, number | null>();
        for (let j = 0; j + 1 < rest.length; j += 2) if (!fields.has(rest[j])) fields.set(rest[j], t === "hash" ? field(rest[j]) : null);
        before = fields;
      } else if (name === "HINCRBY" && (t === "hash" || t === "none")) before = new Map(rest[0] === undefined ? [] : [[rest[0], t === "hash" ? field(rest[0]) : null]]);
      else if (name === "SADD" && (t === "set" || t === "none")) before = new Map([...new Set(rest)].map((m) => [m, t === "set" && member(m)]));
      else if ((name === "ZADD" || name === "ZINCRBY") && (t === "zset" || t === "none")) {
        const members: string[] = [];
        if (name === "ZINCRBY") members.push(...rest.slice(1, 2));
        else {
          let j = 0;
          while (rest[j] !== undefined && /^[A-Z]+$/.test(rest[j].toUpperCase())) j += 1;
          for (; rest[j + 1] !== undefined; j += 2) members.push(rest[j + 1]);
        }
        before = new Map([...new Set(members)].map((m) => [m, t === "zset" && member(m)]));
      }
      // Called from a script, Redis checks the command table's arity first and words that refusal its own way; what the
      // command refuses past it (HSET's orphan value, for one) keeps the command's own words (review of #5943, A2).
      const arity = ORDER_WRITE_ARITY[name];
      if (arity > 0 ? 2 + rest.length !== arity : 2 + rest.length < -arity) {
        replies.push("\u0000order-write-error:ERR Wrong number of args calling Redis command from script");
        continue;
      }
      this.scriptCalls += 1;
      let reply: unknown;
      try {
        // The command itself refuses a key of another kind, after its arity and its values, as Redis does (issue #5918,
        // item 6: a WRONGTYPE of the mirror's own came first, with a bare message).
        reply = this.run([name, key, ...rest]);
        if (name === "HSET") reply = (before as Map<string, number | null>).size === 0 ? 0 : [...(before as Map<string, number | null>).values()].filter((v) => v === null).length;
      } catch (error) {
        replies.push(`\u0000order-write-error:${error instanceof Error ? error.message : String(error)}`);
        continue;
      }
      replies.push(reply === undefined ? null : reply);
      if (name === "SET" || name === "INCR" || name === "INCRBY" || name === "DECR" || name === "DECRBY") grown += Math.max(0, strlen() - (before as number));
      else if (name === "HSET" || name === "HSETNX" || name === "HINCRBY") {
        for (const [f, old] of before as Map<string, number | null>) {
          const now = field(f);
          if (now === null) continue;
          grown += old === null ? bytes(f) + now + 64 : Math.max(0, now - old);
        }
      } else if (name === "SADD" || name === "ZADD" || name === "ZINCRBY") {
        for (const [m, was] of before as Map<string, boolean>) if (!was && member(m)) grown += name === "SADD" ? bytes(m) + 64 : bytes(m) + 8 + 128;
      } else if (name === "RPUSH" || name === "LPUSH") for (const v of rest) grown += bytes(v) + 64;
    }
    for (const [key, was] of existed) {
      if (was) continue;
      this.scriptCalls += 1; // EXISTS
      if (this.present(key)) grown += bytes(key) + 96;
    }
    const charged = Math.ceil((grown * 5) / 4 / 16) * 16;
    if (charged > 0) {
      this.scriptCalls += 1; // HGET of "o": a room of another kind ends the script here
      const room = this.hash(keys[0]);
      const old = Number(room.get("o") ?? "0") || 0;
      this.scriptCalls += 1; // HGET of "#"
      const total = Number(room.get("#") ?? "0") || 0;
      this.scriptCalls += 1; // HSET of both
      room.set("o", String(Math.max(old, 0) + charged));
      room.set("#", String(Math.max(total, 0) + charged + (old <= 0 ? 64 : 0)));
    }
    return [charged, ...replies];
  }

  /** lib/lesson-notes.ts NOTE_ROOM noteCount: the notes' count in a room read exactly; absent is 0, anything but a whole number is unknown (null). */
  private noteCount(value: unknown): number | null {
    if (value === null || value === undefined) return 0;
    if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value)) return null;
    return Number(value);
  }

  /**
   * lib/store.ts STORE_FOR_HIT: the record's fields a count needs, decoded where the record is and answered alone, with
   * whether the link and the product asked about are the store's. The same rules as the script, line for line.
   */
  private storeForHit(args: string[]): unknown {
    const [recordKey, link, product, capText] = args;
    const stored = this.run(["GET", recordKey]);
    if (typeof stored !== "string") return null;
    // A lone surrogate's escape is read as U+FFFD first, as the script does; one left would be refused, as Redis's
    // cjson refuses it (JSON.parse alone would take it, and a test would pass where Redis does not).
    const raw = stored.replace(/\\(u[dD][89a-fA-F][0-9a-fA-F]{2}|[^])/g, (whole, escape: string) => (escape.length === 5 ? "\\ufffd" : whole));
    if (/(^|[^\\])(\\\\)*\\u[dD][89a-fA-F][0-9a-fA-F]{2}/.test(raw)) return "";
    let r: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (!parsed || typeof parsed !== "object") return "";
      // A list decodes to a Lua table too, with none of the record's fields: answered as an empty record, as there.
      r = Array.isArray(parsed) ? {} : (parsed as Record<string, unknown>);
    } catch {
      return "";
    }
    const cap = Number(capText);
    const str = (v: unknown) => (typeof v === "string" && Buffer.byteLength(v) <= cap ? v : undefined);
    const num = (v: unknown) => (typeof v === "number" ? v : undefined);
    const safe = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(v);
    const table = (v: unknown) => (v && typeof v === "object" ? (v as Record<string, unknown>) : null);
    const out: Record<string, unknown> = {};
    for (const k of ["handle", "name", "email", "sid", "statsId", "tier", "cycle", "subscriptionId", "planEndedAt"]) out[k] = str(r[k]);
    out.extra = r.extra === true;
    out.subscriptionActive = r.subscriptionActive === true;
    out.trialEnds = num(r.trialEnds);
    const p = table(r.period);
    if (p) {
      const period: Record<string, unknown> = { start: num(p.start), end: num(p.end) };
      if (p.renews !== undefined) period.renews = typeof p.renews === "boolean" ? p.renews : 0;
      if (p.funded !== undefined) period.funded = p.funded === true;
      out.period = period;
    }
    if (r.allowanceAnchor !== undefined && r.allowanceAnchor !== null) {
      const a = table(r.allowanceAnchor);
      out.allowanceAnchor = a ? { subscriptionId: str(a.subscriptionId), start: num(a.start), end: num(a.end) } : { subscriptionId: "", start: 0, end: 0 };
    }
    out.affiliatesEnabled = table(r.affiliates)?.enabled === true;
    out.linkKnown = false;
    if (link !== "" && Array.isArray(r.links)) {
      let kept = 0;
      for (const entry of r.links) {
        const l = table(entry);
        if (!l || typeof l.id !== "string" || l.id === "" || typeof l.title !== "string" || l.title === "" || typeof l.url !== "string" || !(l.header === true || l.url !== "")) continue;
        if (l.id === link) { out.linkKnown = true; break; }
        kept += 1;
        if (kept >= 100) break;
      }
    }
    out.productKnown = false;
    if (product !== "") {
      const c = table(r.catalog);
      const seen = new Set<string>();
      let count = 0;
      if (c && typeof c.id === "string" && /^[0-9a-f]{32}$/.test(c.id)) {
        for (const item of Array.isArray(c.items) ? c.items : []) {
          if (!Array.isArray(item) || !safe(item[0]) || seen.has(item[0])) continue;
          seen.add(item[0]);
          if (item[0] === product) { out.productKnown = true; break; }
          if (item.slice(2).some((option) => safe(option) && option === product)) break;
          count += 1;
          if (count >= 2_000) break;
        }
      } else if (Array.isArray(r.products)) {
        for (const entry of r.products) {
          const one = table(entry);
          if (!one || !safe(one.id) || seen.has(one.id) || typeof one.title !== "string" || one.title === "" || typeof one.priceCents !== "number" || !Number.isInteger(one.priceCents) || one.priceCents < 0) continue;
          seen.add(one.id);
          if (one.id === product) { out.productKnown = true; break; }
          const options = Array.isArray(one.options) ? one.options : [];
          if (options.some((option) => safe(table(option)?.id) && table(option)?.id === product)) break;
          count += 1;
          if (count >= 2_000) break;
        }
      }
    }
    return JSON.stringify(out);
  }

  private storeData(args: string[]): unknown {
    const [target, rawLimit, always, month, ...rest] = args;
    this.live(target);
    const limit = Number(rawLimit);
    if (!Number.isFinite(limit) || limit < 0 || !/^\d{4}-\d{2}$/.test(month ?? "") || rest.length % 3 !== 0) return [-1, 0];
    const held = this.data.get(target);
    if (held !== undefined && !(held instanceof Map)) throw new Error("WRONGTYPE");
    // A give-back ("2") on a room that is not there writes nothing (TAKE_DATA, Codex L 20/11).
    if (always === "2" && !(held instanceof Map && held.has("#"))) return [1, 0];
    const room = this.hash(target);
    let total = Number(room.get("#") ?? "0");
    if (!Number.isFinite(total)) return [-1, 0];
    for (let i = 0; i < rest.length; i += 3) {
      const [mode, slot, raw] = rest.slice(i, i + 3);
      if (!Number.isFinite(Number(raw)) || slot === "#" || slot === "~" || slot === "" || (mode !== "s" && mode !== "a")) return [-1, total];
      if (slot.startsWith("~") && (mode !== "a" || !/^\d{4}-\d{2}$/.test(slot.slice(1)) || slot.slice(1) < month)) return [-1, total];
    }
    const months = new Set<string>();
    let relist = false;
    // Every month that is over, up to DATA_MONTHS_CLEARED_MOST (lib/store-data.ts) a call, read together and
    // removed together; a month listed twice comes off once.
    const over: string[] = [];
    for (const m of (room.get("~") ?? "").split(",").filter(Boolean)) {
      if (m < month && (over.includes(m) || over.length < 512)) {
        if (!over.includes(m)) over.push(m);
        relist = true;
      } else months.add(m);
    }
    for (const m of over) {
      const held = Number(room.get(`~${m}`) ?? "0") || 0;
      if (held > 0) total -= held + 64;
    }
    for (const m of over) room.delete(`~${m}`);
    if (total < 0) total = 0;
    const keep = () => {
      if (relist) {
        const list = [...months].sort();
        if (list.length) room.set("~", list.join(","));
        else room.delete("~");
      }
      room.set("#", String(total));
    };
    const now = new Map<string, number>();
    let delta = 0;
    for (let i = 0; i < rest.length; i += 3) {
      const [mode, slot, raw] = rest.slice(i, i + 3);
      const n = Number(raw);
      if (slot.startsWith("~")) {
        const m = slot.slice(1);
        if (!months.has(m)) {
          months.add(m);
          relist = true;
        }
      }
      const old = now.has(slot) ? now.get(slot)! : Number(room.get(slot) ?? "0") || 0;
      let next = mode === "s" ? n : old + n;
      if (next < 0) next = 0;
      next = Math.floor(next);
      now.set(slot, next);
      delta += next - old;
      if (old === 0 && next > 0) delta += 64;
      else if (old > 0 && next === 0) delta -= 64;
    }
    if (delta > 0 && always !== "1" && always !== "2" && total + delta > limit) {
      keep();
      return [0, total];
    }
    for (const [slot, next] of now) {
      if (next > 0) room.set(slot, String(next));
      else room.delete(slot);
    }
    total = Math.max(0, total + delta);
    keep();
    return [1, total];
  }

  /**
   * lib/studio-demo.ts: the demo's door (the day and the address) counted, a refusal counted for the
   * address and the day or in a live session's record, a session's record and drafts made, and one action
   * counted, step by step as each script runs them, with the commands run
   * inside counted in scriptCalls.
   */
  private studioDemo(kind: "door" | "refuse" | "sessionRefuse" | "seed" | "take", args: string[]): unknown {
    const n = Number(args[0]);
    const keys = args.slice(1, 1 + n);
    const argv = args.slice(1 + n);
    if (!Number.isInteger(n) || n < 1 || keys.length !== n) throw new Error("ERR studio-demo: arguments");
    for (const k of keys) this.live(k);
    const field = (hash: Map<string, string> | undefined, name: string) => hash?.get(name);
    const digits = (value: string | undefined) => (value === undefined ? null : /^(0|[1-9]\d{0,14})$/.test(value) ? Number(value) : -1);
    const held = this.data.get(keys[0]);
    // Every script but the seed starts with an HMGET of KEYS[1], which Redis runs, bills and refuses on a key of another
    // kind (issue #5918, item 10: the refusal came before that HMGET was billed).
    if (held !== undefined && !(held instanceof Map) && kind !== "seed") {
      this.scriptCalls += 1;
      throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
    }
    const hash = held instanceof Map ? held : undefined;
    // The scripts' writes, run as the Lua runs them, each billed right before it runs, so what Redis's HINCRBY refuses is
    // refused here too (issue #5918, item 11; a count of "01" no longer gets this far, #5931). Each write gets the
    // argument as the Lua passes it, unparsed: an amount the scripts read with tonumber ("010", "+5", "5.0") is refused by
    // the HINCRBY, and one past 2^53 (9223372036854775807) is taken whole, not rounded.
    const call = (command: (string | number)[]) => {
      this.scriptCalls += 1;
      return this.run(command);
    };
    if (kind === "sessionRefuse") {
      // KEYS[1] the session's record; ARGV the session's refusals cap. Never makes a key.
      this.scriptCalls += 1;
      if (!hash || hash.get("expiresAt") === undefined) return 0;
      const r = digits(field(hash, "refused")) ?? 0;
      if (r < 0) return -1;
      if (r >= Number(argv[0])) return -4;
      call(["HINCRBY", keys[0], "refused", "1"]);
      return 1;
    }
    if (kind === "refuse") {
      // KEYS[1] the day's addresses; ARGV the address's refusals field, the day's cap, the address's cap, the end (s).
      this.scriptCalls += 1;
      const [mine, dayCap, addressCap] = [argv[0], Number(argv[1]), Number(argv[2])];
      const [r, q] = ["refused", mine].map((name) => digits(field(hash, name)) ?? 0);
      if (r < 0 || q < 0) return -1;
      if (r >= dayCap) return -2;
      if (q >= addressCap) return -4;
      call(["HINCRBY", keys[0], "refused", "1"]);
      call(["HINCRBY", keys[0], mine, "1"]);
      call(["EXPIREAT", keys[0], argv[3]]);
      return 1;
    }
    if (kind === "door") {
      this.scriptCalls += 1;
      const [s, c, u] = ["sessions", "commands", "sent"].map((name) => digits(field(hash, name)) ?? 0);
      if (s < 0 || c < 0 || u < 0) return [-1, 0, 0];
      const [sessionsCap, commandsCap, worst, refusalsCap] = [argv[0], argv[1], argv[2], argv[5]].map(Number);
      const [addressField, addressCap, refusalsField, addressRefusalsCap] = [argv[6], Number(argv[7]), argv[9], Number(argv[10])];
      const addresses = this.data.get(keys[1]);
      // The second HMGET, of KEYS[2], is billed before it runs, so addresses of another kind bill it as Redis does.
      this.scriptCalls += 1;
      if (addresses !== undefined && !(addresses instanceof Map)) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
      const byAddress = addresses instanceof Map ? addresses : undefined;
      const [r, a, q] = ["refused", addressField, refusalsField].map((name) => digits(field(byAddress, name)) ?? 0);
      if (r < 0 || a < 0 || q < 0) return [-1, 0, 0];
      if (r >= refusalsCap) return [-2, s, c];
      if (q >= addressRefusalsCap) return [-4, s, c];
      const refuse = (code: number) => {
        call(["HINCRBY", keys[1], "refused", "1"]);
        call(["HINCRBY", keys[1], refusalsField, "1"]);
        call(["EXPIREAT", keys[1], argv[8]]);
        return [code, s, c];
      };
      if (a >= addressCap) return refuse(-3);
      if (s >= sessionsCap || c + worst > commandsCap) return refuse(0);
      call(["HINCRBY", keys[0], "sessions", "1"]);
      call(["HINCRBY", keys[0], "commands", argv[2]]);
      call(["HINCRBY", keys[0], "sent", argv[3]]);
      call(["EXPIRE", keys[0], argv[4]]);
      call(["HINCRBY", keys[1], addressField, "1"]);
      call(["EXPIREAT", keys[1], argv[8]]);
      return [1, s + 1, c + worst];
    }
    if (kind === "seed") {
      this.scriptCalls += 1;
      if (held !== undefined) return 0;
      const [end, day, startedAt, expiresAt, bytes, ...values] = argv;
      if (values.length !== n - 1) throw new Error("ERR studio-demo: arguments");
      // Each command is counted before it runs: Redis runs, and Upstash bills, the one that is refused too.
      this.scriptCalls += 1;
      this.data.set(keys[0], new Map([["day", day], ["startedAt", startedAt], ["expiresAt", expiresAt], ["actions", "0"], ["bytes", bytes]]));
      this.scriptCalls += 1;
      this.run(["EXPIREAT", keys[0], end]);
      keys.slice(1).forEach((k, i) => {
        this.scriptCalls += 1;
        this.run(["SET", k, values[i], "EXAT", end]);
      });
      return 1;
    }
    this.scriptCalls += 1;
    const read = ["actions", "bytes", "expiresAt"].map((name) => field(hash, name));
    if (read.every((v) => v === undefined)) return [0];
    const [a, b, e] = read.map(digits);
    if (a === null || b === null || e === null || a < 0 || b < 0 || e < 0) return [-1];
    const [now, by, actionsCap, bytesCap] = argv.map(Number);
    if (now >= e) return [-2];
    if (a >= actionsCap) return [-3];
    if (b + by > bytesCap) return [-4];
    call(["HINCRBY", keys[0], "actions", "1"]);
    call(["HINCRBY", keys[0], "bytes", argv[1]]);
    return [1, a + 1, b + by];
  }

  /** lib/store-assistant.ts, ASSISTANT_POOL: the Store assistant's month, reserved, settled and given back. */
  private assistantPool(args: string[]): unknown {
    if (args[0] !== "1") throw new Error("ERR assistant-pool: arguments");
    const key = args[1];
    const [op, rawHold, third, fourth] = args.slice(2);
    this.live(key);
    const held0 = this.data.get(key);
    if (held0 !== undefined && !(held0 instanceof Map)) return -1;
    const amount = (value: string | undefined) => (value !== undefined && /^(0|[1-9]\d*)$/.test(value) && Number(value) <= 1e12 ? Number(value) : null);
    const hold = amount(rawHold);
    if (hold === null || hold <= 0) return -1;
    const existing = held0 instanceof Map ? held0 : null;
    const held = amount(existing?.get("held") ?? "0"), spent = amount(existing?.get("spent") ?? "0");
    if (held === null || spent === null) return -1;
    if (op === "reserve") {
      let cap = amount(third);
      const ttl = amount(fourth);
      if (cap === null || ttl === null || ttl <= 0) return -1;
      const kept = existing?.get("cap");
      if (kept !== undefined) {
        const was = amount(kept);
        if (was === null) return -1;
        cap = Math.min(cap, was);
      }
      if (held + spent + hold > cap) return 0;
      const hash = this.hash(key);
      hash.set("held", String(held + hold));
      hash.set("cap", String(cap));
      if (!this.until.has(key)) this.until.set(key, this.clock() + ttl * 1000);
      return 1;
    }
    if (op === "settle" || op === "release") {
      if (held < hold) return -1;
      let settled = 0;
      if (op === "settle") {
        const value = amount(third);
        if (value === null || value > hold) return -1;
        settled = value;
      }
      const hash = this.hash(key);
      hash.set("held", String(held - hold));
      if (op === "settle") {
        hash.set("spent", String(spent + settled));
        hash.set("n", String((Number(hash.get("n")) || 0) + 1));
      }
      return 1;
    }
    return -1;
  }

  /**
   * Commands the scripts run here step by step sent inside them, which Upstash
   * bills one by one beside the EVAL (https://upstash.com/docs/redis/overall/billing,
   * read 31 October 2026): counted for lib/capped-count.ts, so a test can hold
   * what a request is billed, not only what it sends (tests/traffic.test.ts).
   */
  scriptCalls = 0;

  /**
   * lib/meet-connect.ts MARK_GONE, step for step: the mark of an account's deletion that never goes down, 1 when it
   * now holds the time given, 2 when the mark there is at or after it (or does not read as a time) and is kept with its
   * expiry renewed, -1 for a call of any other shape (tests/meet-redis-scripts.test.ts holds it to Redis).
   */
  private meetGone(args: string[]): unknown {
    const { keys, argv } = evalShape(args);
    const time = /^[1-9][0-9]*$/;
    if (keys.length !== 1 || argv.length !== 2 || argv[0].length > 16 || !time.test(argv[0]) || argv[1].length > 16 || !time.test(argv[1])) return -1;
    const [mark] = keys;
    const [at, seconds] = argv;
    const gone = this.run(["GET", mark]);
    if (typeof gone === "string" && (gone.length > 16 || !/^[0-9]+$/.test(gone) || Number(gone) >= Number(at))) {
      this.run(["SET", mark, gone, "EX", seconds]);
      return 2;
    }
    this.run(["SET", mark, at, "EX", seconds]);
    return 1;
  }

  /**
   * lib/meet-connect.ts KEEP_UNLESS_GONE, step for step: a store's new meeting connection kept, and indexed first,
   * only while the renewal lock is the writer's and no deletion of its account is at or after the cutoff; -1, as the
   * script answers, for a call of any other shape. A key count Redis itself refuses throws Redis's own error
   * (tests/meet-redis-scripts.test.ts holds it to Redis).
   */
  private meetKeep(args: string[]): unknown {
    // The key count as Redis reads it (evalShape): a count past 64 bits is out of range, never more keys than
    // arguments (Codex X6 on #3333, LOW).
    const { keys, argv } = evalShape(args);
    if (keys.length !== 4 || argv.length !== 4 || argv[0] === "" || argv[1] === "" || !/^[1-9][0-9]{0,15}$/.test(argv[2]) || argv[3] === "") return -1;
    const [lock, conn, index, goneMark] = keys;
    const [token, connection, cutoff, statsId] = argv;
    if (this.run(["GET", lock]) !== token) return 0;
    const gone = this.run(["GET", goneMark]);
    if (typeof gone === "string" && (!/^[0-9]{1,16}$/.test(gone) || Number(gone) >= Number(cutoff))) return 2;
    this.live(index);
    const held = this.data.get(index);
    if (held !== undefined && !(held instanceof Set)) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
    this.run(["SADD", index, statsId]);
    this.run(["SET", conn, connection]);
    return 1;
  }

  /** lib/capped-count.ts: counts that never grow a hash past its most fields, the way version 3 runs them. */
  private cappedCount(args: string[]): unknown {
    const n = Number(args[0]);
    const keys = args.slice(1, 1 + n);
    const argv = args.slice(1 + n);
    if (!Number.isInteger(n) || n < 1 || argv.length < n || (argv.length - n) % 3 !== 0 || new Set(keys).size !== keys.length) throw new Error("ERR capped-count: arguments");
    // "most", or "most:ttl" for a hash given an expiry when the count creates it.
    const ttls = argv.slice(0, n).map((most) => {
      const pair = /^(\d+):(\d+)$/.exec(most);
      return pair ? Number(pair[2]) : undefined;
    });
    const caps = argv.slice(0, n).map((most) => Number(/^(\d+):(\d+)$/.test(most) ? most.split(":")[0] : most));
    if (caps.some((cap) => !Number.isInteger(cap) || cap < 1) || ttls.some((t) => t !== undefined && t < 1)) throw new Error("ERR capped-count: most");
    const rest = argv.slice(n);
    const left = new Map<number, number>();
    for (let i = 0; i < rest.length; i += 3) {
      const k = Number(rest[i]);
      const by = Number(rest[i + 2]);
      if (!Number.isInteger(k) || k < 1 || k > n || !Number.isInteger(by) || rest[i + 1] === "" || rest[i + 1] === "~") throw new Error("ERR capped-count: count");
      left.set(k, (left.get(k) ?? 0) + 1);
    }
    // Each hash's length once (HLEN), and which names are there (one HMGET) only for a hash a new name may not fit in.
    const len = new Map<number, number>();
    const there = new Map<number, Set<string>>();
    const fresh = new Set<number>();
    for (let k = 1; k <= n; k += 1) {
      if (!left.has(k)) continue;
      this.live(keys[k - 1]);
      const hash = this.hash(keys[k - 1]);
      this.scriptCalls += 1;
      len.set(k, hash.size);
      if (hash.size === 0) fresh.add(k);
      if (hash.size + left.get(k)! > caps[k - 1]) {
        this.scriptCalls += 1;
        const names = [...rest.filter((_, i) => i % 3 === 1 && Number(rest[i - 1]) === k), "~"];
        there.set(k, new Set(names.filter((name) => hash.has(name))));
      }
    }
    const out: number[] = [];
    for (let i = 0; i < rest.length; i += 3) {
      const k = Number(rest[i]);
      const hash = this.hash(keys[k - 1]);
      const field = rest[i + 1];
      const by = Number(rest[i + 2]);
      const held = there.get(k);
      this.scriptCalls += 1;
      if (!held || held.has(field) || len.get(k)! < caps[k - 1]) {
        if (held && !held.has(field)) {
          held.add(field);
          len.set(k, len.get(k)! + 1);
        }
        const next = (Number(hash.get(field)) || 0) + by;
        hash.set(field, String(next));
        out.push(next);
      } else {
        if (!held.has("~")) {
          held.add("~");
          len.set(k, len.get(k)! + 1);
        }
        hash.set("~", String((Number(hash.get("~")) || 0) + by));
        out.push(0);
      }
    }
    for (let k = 1; k <= n; k += 1) {
      const ttl = ttls[k - 1];
      if (ttl !== undefined && fresh.has(k)) {
        this.scriptCalls += 1;
        this.run(["EXPIRE", keys[k - 1], ttl]);
      }
    }
    return out;
  }

  private hostClaim(args: string[]): unknown {
    const count = Number(args[0]);
    const keys = args.slice(1, 1 + count);
    const argv = args.slice(1 + count);
    const [now, s, e] = argv.slice(0, 3).map(Number);
    const claim = argv[3];
    const hold = Number(argv[4]);
    const [ref, own] = [argv[5], (argv[6] ?? "").split(",").filter(Boolean)];
    if (!Number.isFinite(now) || !Number.isFinite(s) || !Number.isFinite(e) || e <= s || !Number.isFinite(hold) || claim === "" || argv.length !== 7 + 4 * keys.length || keys.length === 0) return [-3, 0];
    for (let i = 0; i < keys.length; i += 1) {
      this.live(keys[i]);
      const held = this.data.get(keys[i]);
      if (held !== undefined && !(held instanceof Map)) return [-3, i + 1];
    }
    const drops: string[][] = [];
    const paid: boolean[] = [];
    for (let i = 0; i < keys.length; i += 1) {
      const [gap, d0, d1, cap] = argv.slice(7 + i * 4, 11 + i * 4).map(Number);
      if (![gap, d0, d1, cap].every(Number.isFinite) || gap < 0) return [-3, i + 1];
      const held = this.data.get(keys[i]);
      const stale: string[] = [];
      let today = 0;
      for (const [field, raw] of held instanceof Map ? held : new Map<string, string>()) {
        const m = /^(\d+)\|(\d+)\|(\d+)\|/.exec(raw);
        if (!m) return [-3, i + 1];
        const [a, b, u] = [Number(m[1]), Number(m[2]), Number(m[3])];
        if ((u > 0 && u < now) || b < now - 172_800_000) stale.push(field);
        else if (field === claim) {
          if (u === 0) paid[i] = true;
        } else if (!own.includes(field)) {
          if (s < b + gap && e + gap > a) return [-1, i + 1];
          if (a >= d0 && a < d1) today += 1;
        }
      }
      if (today >= cap) return [-2, i + 1];
      drops.push(stale);
    }
    const keep = e - now + 172_800_000;
    keys.forEach((k, i) => {
      const hash = this.hash(k);
      for (const field of drops[i]) hash.delete(field);
      hash.set(claim, `${s}|${e}|${paid[i] ? 0 : hold}|${ref}`);
      const ends = this.until.get(k);
      const left = ends === undefined ? -1 : ends - this.clock();
      if (left < keep) this.until.set(k, this.clock() + keep);
    });
    return [1, 0];
  }

  /**
   * The shape lib/redis.ts exports: one reply per command, in order. As Redis runs a pipeline, a command that fails
   * does not stop the ones after it; lib/redis.ts then throws the first error, so this does too, after running them
   * all (review of #5900, A1).
   */
  pipeline = async (commands: (string | number)[][]): Promise<unknown[]> => {
    let failed: { error: unknown } | null = null;
    const replies = commands.map((one) => {
      try {
        return this.run(one);
      } catch (error) {
        failed ??= { error };
        return undefined;
      }
    });
    if (failed) throw (failed as { error: unknown }).error;
    return replies;
  };
}

/**
 * The arity of each command ORDER_WRITE (lib/order-data.ts) may run, as Redis 7's command table writes it (COMMAND INFO,
 * the name counted): exactly that many words when positive, at least that many when negative. A script's call that
 * does not fit is refused before the command runs, in the script's own words (tests/redis-memory-order-write-refusals.test.ts
 * holds each against a real Redis 7).
 */
const ORDER_WRITE_ARITY: Record<string, number> = {
  DECR: 2, DECRBY: 3, DEL: -2, EXPIRE: -3, EXPIREAT: -3, HDEL: -3, HINCRBY: 4, HSET: -4, HSETNX: 4, INCR: 2, INCRBY: 3,
  LPUSH: -3, PEXPIRE: -3, PEXPIREAT: -3, RPUSH: -3, SADD: -3, SET: -3, SREM: -3, ZADD: -4, ZINCRBY: 4, ZREM: -3,
};

/**
 * What C's strtod reads from the whole of `text`, with no space skipped: its value, and whether strtod would say ERANGE
 * (a finite number past what a double holds, which comes out infinite, or one with a digit other than 0 that comes out as
 * zero); or null when strtod would stop before the end. It reads a decimal number, a C99 hexadecimal one (an optional
 * sign, "0x", hex digits with an optional fraction, an optional binary exponent "p") and "inf", "infinity" or "nan" with a
 * sign or not, in any case; not the "0b10" or "0o10" that Number() takes. Each is rounded once to the nearest double, ties
 * to even, subnormals included: a decimal by Number(), which V8 rounds so; a hexadecimal in BigInt (hexadecimalValue).
 */
function strtod(text: string): { value: number; range: boolean } | null {
  if (/^[+-]?inf(inity)?$/i.test(text)) return { value: text.startsWith("-") ? -Infinity : Infinity, range: false };
  if (/^[+-]?nan$/i.test(text)) return { value: NaN, range: false };
  const hex = /^([+-]?)0x([0-9a-f]*)(?:\.([0-9a-f]*))?(?:p([+-]?\d+))?$/i.exec(text);
  if (hex) {
    const [, sign, whole, fraction = "", power = "0"] = hex;
    if (whole === "" && fraction === "") return null;
    const digits = BigInt(`0x${whole}${fraction}`);
    // The exponent's digits past the ones that could still matter are never read as a number, which takes long for a very
    // long one (review of #5995, N5 of GPT-6.1 Terra): 17 digits are far more than any mantissa could bring back in range.
    const [, minus, size] = /^([+-]?)0*(\d*)$/.exec(power)!;
    const exponent = size.length > 17 ? 10 ** 17 : Number(size);
    const magnitude = hexadecimalValue(digits, BigInt(minus === "-" ? -exponent : exponent) - BigInt(4 * fraction.length));
    const value = sign === "-" ? -magnitude : magnitude;
    return { value, range: !Number.isFinite(value) || (value === 0 && digits !== BigInt(0)) };
  }
  const decimal = /^[+-]?(\d+(?:\.\d*)?|\.\d+)(e[+-]?\d+)?$/i.exec(text);
  if (!decimal) return null;
  const value = Number(text);
  return { value, range: !Number.isFinite(value) || (value === 0 && /[1-9]/.test(decimal[1])) };
}

/**
 * digits x 2^exponent rounded once to the nearest double, ties to even, as strtod rounds a hexadecimal number (review of
 * #5995, A2: 2 ** exponent was worked out first, so it came out 0 below 2^-1074 ("0x2p-1075" is 5e-324), Infinity times
 * a zero gave NaN ("0x0p1024" is 0), and more than 256 hex digits were Infinity before the exponent was applied). The bits
 * kept are 53 from the top one, or fewer for a subnormal, none below 2^-1074; a value under half of 2^-1074 is 0 without
 * shifting by its exponent. What is kept fits in 53 bits and its power of two is at least -1074, so one multiplication
 * by an exact power of two gives the double, or Infinity past the largest.
 */
function hexadecimalValue(digits: bigint, exponent: bigint): number {
  const zero = BigInt(0);
  const one = BigInt(1);
  if (digits === zero) return 0;
  const bits = BigInt(digits.toString(2).length);
  const top = exponent + bits - one;
  const kept = top >= BigInt(-1022) ? BigInt(53) : BigInt(1075) + top;
  if (kept < zero) return 0;
  let shift = bits - kept;
  let rounded = digits;
  if (shift > zero) {
    rounded = digits >> shift;
    const rest = digits - (rounded << shift);
    const half = one << (shift - one);
    if (rest > half || (rest === half && (rounded & one) === one)) rounded += one;
  } else shift = zero;
  return Number(rounded) * 2 ** Number(exponent + shift);
}

/**
 * A float read as Redis reads a score from a command (string2d: strtod on the whole word; review of #5995). Refused, as
 * "ERR value is not a valid float": an empty word, a space before it, anything strtod does not read to the end, NaN,
 * and a number strtod says is out of range (past what a double holds, or not zero and read as zero: 1e-400 and 1e-324,
 * where 5e-324 and 0e-400 are taken). Held to Redis 7.4 in tests/redis-memory-zorder.test.ts.
 */
function redisFloat(raw: unknown): number {
  const read = strtod(String(raw ?? ""));
  if (read === null || Number.isNaN(read.value) || read.range) throw new Error("ERR value is not a valid float");
  return read.value;
}

/**
 * What a script's tonumber() reads from text (Lua 5.1's luaO_str2d): strtod up to the first NUL, with spaces before the
 * number and after it taken, "inf" and "-inf" as ZSCORE answers them included. NaN, equal to nothing, where tonumber()
 * gives nil: an empty word, and what strtod does not read, such as the "0b11" and "0o7" that Number() takes (review of
 * #6020).
 */
function luaNumber(raw: unknown): number {
  const [text] = String(raw ?? "").split("\0", 1);
  return strtod(text.replace(/^[ \t\n\v\f\r]+/, "").replace(/(?<![ \t\n\v\f\r])[ \t\n\v\f\r]+$/, ""))?.value ?? NaN;
}

/** Whether a script that compares two numbers with tonumber() takes these as the same one (luaNumber). */
const sameNumber = (held: unknown, asked: unknown): boolean => luaNumber(held) === luaNumber(asked);

/**
 * A number as a script's tostring() writes it (Lua 5.1, "%.14g"), which is neither JavaScript's text nor a score's: "inf",
 * "1e+20", "1e-05", "-0", and 14 digits at the most.
 */
const luaText = (value: number): string => printfText(value, 14);

/** A number as C's printf writes it for "%.<most>g": at the most so many digits, a tie going to the even one. */
function printfText(value: number, most: number): string {
  if (!Number.isFinite(value)) return Number.isNaN(value) ? "nan" : value > 0 ? "inf" : "-inf";
  const sign = value < 0 || Object.is(value, -0) ? "-" : "";
  if (value === 0) return `${sign}0`;
  const [mantissa, power] = Math.abs(value).toExponential(100).split("e");
  const all = mantissa.replace(".", "");
  let digits = BigInt(all.slice(0, most)), exponent = Number(power);
  const rest = all.slice(most);
  if (rest[0] > "5" || (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || digits % BigInt(2) === BigInt(1)))) digits += BigInt(1);
  const written = String(digits);
  if (written.length > most) exponent += 1;
  const text = written.replace(/0+$/, "");
  if (exponent < -4 || exponent >= most) {
    return `${sign}${text[0]}${text.length > 1 ? `.${text.slice(1)}` : ""}e${exponent < 0 ? "-" : "+"}${String(Math.abs(exponent)).padStart(2, "0")}`;
  }
  if (exponent < 0) return `${sign}0.${"0".repeat(-exponent - 1)}${text}`;
  const whole = text.slice(0, exponent + 1).padEnd(exponent + 1, "0"), part = text.slice(exponent + 1);
  return `${sign}${whole}${part ? `.${part}` : ""}`;
}

/**
 * A score as a sorted set keeps it: -0 is kept as 0, as Redis 7.4 reads it back (ZADD k -0 m, then ZSCORE: "0") while the
 * set is a small one (a listpack: at most 128 members, none over 64 bytes). A larger set of Redis's keeps "-0".
 */
const kept = (score: number): number => (score === 0 ? 0 : score);

/**
 * A score written as Redis 7.4 writes one in a reply (addReplyDouble, d2string): "inf" and "-inf" for the infinities,
 * "0" for zero and "-0" for minus zero, a whole number up to 2^62 as an integer (double2ll), and otherwise the shortest
 * digits that read back as the same double, laid out as a plain integer, a plain decimal or "d.ddde+N" by fpconv_dtoa's
 * own rule. The digits are JavaScript's, which are the nearest: fpconv's Grisu2 gives the same ones but for a rare last
 * digit, one off or one more for the same double (issue #6007). String() wrote "Infinity", and "0.00001234" where Redis
 * writes "1.234e-5" (review of #5995).
 */
function scoreText(score: number): string {
  if (score === Infinity) return "inf";
  if (score === -Infinity) return "-inf";
  // A new member's INCR answers its amount as given, so -0 there is "-0"; a score kept here is never -0 (see `kept`).
  if (score === 0) return Object.is(score, -0) ? "-0" : "0";
  // A whole number up to 2^62 is written as an integer (d2string's double2ll): 1700000000, never "1.7e+9".
  if (Number.isInteger(score) && Math.abs(score) <= 2 ** 62) return BigInt(score).toString();
  const negative = score < 0;
  const [first, power] = Math.abs(score).toExponential().split("e");
  const digits = first.replace(".", "");
  const point = Number(power);
  const K = point - digits.length + 1;
  const exp = Math.abs(point);
  let text: string;
  if (K >= 0 && exp < digits.length + 7) text = digits + "0".repeat(K);
  else if (K < 0 && (K > -7 || exp < 4)) {
    const offset = digits.length + K;
    text = offset <= 0 ? `0.${"0".repeat(-offset)}${digits}` : `${digits.slice(0, offset)}.${digits.slice(offset)}`;
  } else {
    const kept = digits.slice(0, Math.min(digits.length, 18 - (negative ? 1 : 0)));
    text = `${kept[0]}${kept.length > 1 ? `.${kept.slice(1)}` : ""}e${point < 0 ? "-" : "+"}${exp}`;
  }
  return (negative ? "-" : "") + text;
}

/**
 * A score range's bound, as Redis reads one for ZCOUNT, ZRANGEBYSCORE, ZREVRANGEBYSCORE and ZREMRANGEBYSCORE
 * (zslParseRange): an optional "(" for an open end, then strtod on the rest, which skips spaces before the number and
 * takes an empty rest as 0; only NaN and a rest strtod does not read to the end are refused, as "ERR min or max is not
 * a float". That end is the first NUL, if there is one: what follows it is never read (review of #6020). Unlike a score, a bound out of range is taken as strtod gives it (1e400 is +inf, 1e-400 is 0). So "inf" and
 * "-inf", which ZSCORE answers, are bounds too (review of #5995, N2 of GPT-6.1 Terra: ZCOUNT, ZRANGEBYSCORE and
 * ZREVRANGEBYSCORE took only "-inf", "+inf" and what Number() read, so a bound read with ZSCORE matched nothing).
 */
function scoreBound(raw: unknown): { value: number; open: boolean } {
  const [text] = String(raw ?? "").split("\0", 1);
  const open = text.startsWith("(");
  const body = open ? text.slice(1) : text;
  if (body === "") return { value: 0, open };
  const rest = body.replace(/^[ \t\n\v\f\r]+/, "");
  const read = rest === "" ? null : strtod(rest);
  if (read === null || Number.isNaN(read.value)) throw new Error("ERR min or max is not a float");
  return { value: read.value, open };
}
