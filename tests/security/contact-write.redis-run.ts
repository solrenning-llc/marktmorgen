/**
 * The two scripts that write a contact (CONTACT_WRITE_IF and CONTACT_FENCED_WRITE_IF, lib/contacts.ts), run by a real
 * Redis beside the in-memory stand-in, which only imitates them (lib/redis-memory.ts; #5911, review of #5953, N6): the
 * tests that measure and refuse them use the stand-in, so a change made to the scripts alone would pass them.
 *
 * Proves, for each case and script: both give the answer written here, leave the same data, and make the same number
 * of calls inside the script (what Upstash bills). The cases are the row written with everything that goes with it,
 * the row or the mark changed, each write that Redis may refuse (a user who may not run it, or a key of another kind),
 * and each way a fence refuses. What each case leaves of the row and of the stores joined, with when their set ends, is
 * written here too, so a change made to both alike does not pass. A refusal is given to Redis by its own access list
 * (ACL), put back at the end.
 */
import { createHash } from "node:crypto";
import { CONTACT_FENCED_WRITE_CALLS, CONTACT_FENCED_WRITE_IF, CONTACT_WRITE_CALLS, CONTACT_WRITE_IF } from "@/lib/contacts";
import { redisPipeline } from "@/lib/redis";
import { MemoryRedis } from "@/lib/redis-memory";
import { check, finish } from "./check";

type Command = (string | number)[];
const one = async (command: Command) => (await redisPipeline([command]))[0];
const sha1 = (value: string) => createHash("sha1").update(value).digest("hex");

const [LIST, MARKS, AGREED, LEFT, FENCE, COMPANY, JOINED] = ["list", "marks", "agreed", "left", "fence", "company", "joined"].map((name) => `nl:test:contact:${name}`);
const ROW = "a@example.com", STORE = "0123456789abcdef0123456789abcdef", OTHER = "f".repeat(32), PRINT = "print", LIFETIME = 3_600;
const now = Date.now(), day = Math.floor(now / 1000) + 86_400;
/** A mark of a deletion an hour before the fence was given, and one of a deletion an hour after it. */
const before = String(Math.floor(now / 1000) - 3_600), after = String(Math.floor(now / 1000) + 3_600);
const fence: Command[] = [["SET", FENCE, "1", "EX", LIFETIME]];
/** The set of a quarter has one day only (lib/joined-stores.ts): the store in it before, or another one. */
const joined: Command[] = [["SADD", JOINED, STORE], ["EXPIREAT", JOINED, day]];
const other: Command[] = [["SADD", JOINED, OTHER], ["EXPIREAT", JOINED, day]];
/** A set with no end, which no script here makes: the day given with the next store ends it. */
const never: Command[] = [["SADD", JOINED, OTHER]];
const old: Command[] = [["HSET", LIST, ROW, "old"]];

type Case = {
  what: string;
  /** What is there before. */
  there?: Command[];
  /** The commands the user may not run. */
  denied?: string[];
  /** The row and the mark as read. */
  row?: string;
  mark?: string;
  lift?: boolean;
  /** The mark's own name, "" when none is looked at (an unsubscribe). */
  print?: string;
  /** What the counts of those who agreed and of those who left move by. */
  counts?: [agreed: "0" | "1", left: "-1" | "0" | "1"];
  /** The answer of each script (-1 an error of Redis's), or null where the case is of the other one only. */
  plain: number | null;
  fenced: number | null;
  /** What it leaves: the row, and the stores joined with when their set ends (-1 never); [null, null] for neither. */
  leaves: [string | null, [string[], number] | null];
};
/** The stores joined, ending on their day. */
const until = (...stores: string[]): [string[], number] => [stores.sort(), day * 1000];
const CASES: Case[] = [
  { what: "a new row, with its counts and the store joined", plain: 1, fenced: 1, leaves: ["row", until(STORE)] },
  { what: "a row as read, its mark lifted", there: [...old, ["HSET", MARKS, PRINT, before], ["SET", COMPANY, "1"]], row: "old", mark: before, lift: true, plain: 1, fenced: 1, leaves: ["row", until(STORE)] },
  { what: "someone who had left, back again: one fewer who left", there: [...old, ["SET", LEFT, "3"]], row: "old", counts: ["1", "-1"], plain: 1, fenced: 1, leaves: ["row", until(STORE)] },
  { what: "a row whose counts stay as they are", there: [...old, ["SET", LEFT, "3"]], row: "old", counts: ["0", "0"], plain: 1, fenced: 1, leaves: ["row", until(STORE)] },
  { what: "a mark that is not looked at stays", there: [["HSET", MARKS, PRINT, before], ["SET", COMPANY, "1"]], print: "", counts: ["0", "1"], plain: 1, fenced: 1, leaves: ["row", until(STORE)] },
  { what: "the store joined before", there: joined, plain: 1, fenced: 1, leaves: ["row", until(STORE)] },
  { what: "another store joined before", there: other, plain: 1, fenced: 1, leaves: ["row", until(STORE, OTHER)] },
  { what: "another store joined before, in a set that never ends", there: never, plain: 1, fenced: 1, leaves: ["row", until(STORE, OTHER)] },
  { what: "a row that changed", there: [["HSET", LIST, ROW, "new"]], row: "old", plain: 0, fenced: 0, leaves: ["new", null] },
  { what: "a mark that changed", there: [["HSET", MARKS, PRINT, after]], mark: before, plain: 0, fenced: 0, leaves: [null, null] },
  { what: "nothing may be added to the stores joined", there: old, row: "old", denied: ["sadd"], plain: 3, fenced: 3, leaves: ["old", null] },
  { what: "the stores joined are a key of another kind", there: [["SET", JOINED, "not a set"]], plain: 3, fenced: 3, leaves: [null, null] },
  { what: "the stores joined may not be given their day", there: old, row: "old", denied: ["expireat"], plain: 3, fenced: 3, leaves: ["old", null] },
  { what: "nor when the store was there", there: joined, denied: ["expireat"], plain: 3, fenced: 3, leaves: [null, until(STORE)] },
  { what: "nor when another one was, in a set that never ends", there: never, denied: ["expireat"], plain: 3, fenced: 3, leaves: [null, [[OTHER], -1]] },
  { what: "nor may one be taken out again", denied: ["expireat", "srem"], plain: 3, fenced: 3, leaves: [null, null] },
  { what: "a store may not be taken out again", there: old, row: "old", denied: ["srem"], plain: 3, fenced: 3, leaves: ["old", null] },
  { what: "nor the row written", denied: ["hset", "srem"], plain: 3, fenced: 3, leaves: [null, null] },
  { what: "the row may not be written", there: old, row: "old", denied: ["hset"], plain: 3, fenced: 3, leaves: ["old", null] },
  { what: "the row may not be written, the store joined before", there: joined, denied: ["hset"], plain: 3, fenced: 3, leaves: [null, until(STORE)] },
  { what: "the row may not be written, another store joined before", there: other, denied: ["hset"], plain: 3, fenced: 3, leaves: [null, until(OTHER)] },
  { what: "the list is a key of another kind, and there is no row to read", there: [["SADD", LIST, "x"]], plain: -1, fenced: -1, leaves: [null, null] },
  { what: "the fence is gone", there: [["DEL", FENCE]], plain: null, fenced: 2, leaves: [null, null] },
  // The mark is before any time at all, so only the check that the fence ends refuses it.
  { what: "the fence never ends, and there is a mark to lift", there: [["PERSIST", FENCE], ["HSET", MARKS, PRINT, "-10000"]], mark: "-10000", lift: true, plain: null, fenced: 2, leaves: [null, null] },
  { what: "the fence never ends, and there is none", there: [["PERSIST", FENCE]], plain: null, fenced: 1, leaves: ["row", until(STORE)] },
  { what: "the mark was written after the fence was given", there: [["HSET", MARKS, PRINT, after]], mark: after, lift: true, plain: null, fenced: 2, leaves: [null, null] },
  { what: "the mark to lift is no time", there: [["HSET", MARKS, PRINT, "x"]], mark: "x", lift: true, plain: null, fenced: 2, leaves: [null, null] },
];

/** Everything the scripts may touch, as commands that read it. */
const LOOKS: Command[] = [["TYPE", LIST], ["HGET", MARKS, PRINT], ["GET", AGREED], ["GET", LEFT], ["GET", COMPANY], ["EXISTS", FENCE], ["TYPE", JOINED]];

/**
 * The calls Redis has run so far, inside scripts or not, those it refused included. Not a PING, which no script here
 * sends: the check that CI's Redis is up sends one every five seconds, from outside this journey.
 */
async function calls(): Promise<number> {
  const stats = String(await one(["INFO", "commandstats"]));
  return [...stats.matchAll(/^cmdstat_([^:]+):calls=(\d+),.*?rejected_calls=(\d+)/gm)]
    .filter(([, name]) => !["info", "eval", "ping"].includes(name))
    .reduce((sum, [, , ran, refused]) => sum + Number(ran) + Number(refused), 0);
}

async function main(): Promise<void> {
  const most = { plain: 0, fenced: 0 };
  for (const [name, script, own] of [["CONTACT_WRITE_IF", CONTACT_WRITE_IF, "plain"], ["CONTACT_FENCED_WRITE_IF", CONTACT_FENCED_WRITE_IF, "fenced"]] as const) {
    for (const { what, there = [], denied = [], row = "", mark = "", lift = false, print = PRINT, counts = ["1", "1"], plain, fenced, leaves } of CASES) {
      const want = own === "plain" ? plain : fenced;
      if (want === null) continue;
      const args = [ROW, row && sha1(row), "row", print, mark && sha1(mark), lift ? "1" : "0", ...counts];
      const run: Command = own === "plain"
        ? ["EVAL", script, 6, LIST, MARKS, AGREED, LEFT, COMPANY, JOINED, ...args, STORE, day]
        : ["EVAL", script, 7, LIST, MARKS, AGREED, LEFT, FENCE, COMPANY, JOINED, ...args, LIFETIME * 1000, STORE, day];
      const start: Command[] = [...fence, ...there];

      await one(["FLUSHDB"]);
      await redisPipeline(start);
      if (denied.length) await one(["ACL", "SETUSER", "default", ...denied.map((command) => `-${command}`)]);
      let real: unknown;
      const ran = await calls();
      try {
        real = await one(run);
      } catch (error) {
        real = error instanceof Error && /WRONGTYPE|NOPERM|No permissions/i.test(error.message) ? -1 : error;
      }
      const inside = (await calls()) - ran;
      if (denied.length) await one(["ACL", "SETUSER", "default", "+@all"]);

      const memory = new MemoryRedis();
      for (const command of start) memory.run(command);
      const direct = memory.run.bind(memory);
      memory.run = ((command: Command) => {
        if (denied.includes(String(command[0]).toLowerCase())) throw new Error("NOPERM");
        return direct(command);
      }) as typeof memory.run;
      const counted = memory.scriptCalls;
      let said: unknown;
      try {
        said = direct(run);
      } catch (error) {
        said = error instanceof Error && /WRONGTYPE|NOPERM/.test(error.message) ? -1 : error;
      }
      const imitated = memory.scriptCalls - counted;
      memory.run = direct;

      check(`${name}: ${what}: the answer, on Redis and on the stand-in`, [real, said], [want, want]);
      const looks: Command[] = [...LOOKS];
      const seen = await redisPipeline(looks);
      if (seen[0] === "hash") looks.push(["HGETALL", LIST]);
      if (seen[6] === "set") looks.push(["SMEMBERS", JOINED], ["PEXPIRETIME", JOINED]);
      const left = await redisPipeline(looks);
      // A set has no order (SMEMBERS): the members are compared sorted.
      const sorted = (answers: unknown[]) => answers.map((answer, i) => (looks[i][0] === "SMEMBERS" ? [...(answer as string[])].sort() : answer));
      check(`${name}: ${what}: both leave the same`, sorted(looks.map((command) => direct(command))), sorted(left));
      const kept = seen[0] === "hash" ? await one(["HGET", LIST, ROW]) : null;
      const named = seen[6] === "set" ? [((await one(["SMEMBERS", JOINED])) as string[]).sort(), await one(["PEXPIRETIME", JOINED])] : null;
      check(`${name}: ${what}: the row and the stores joined it leaves`, [kept, named], leaves);
      if (want !== 1) check(`${name}: ${what}: and nothing else changed`, left.slice(1, 6), (await unchanged(start, looks)).slice(1, 6));
      check(`${name}: ${what}: as many calls in the script`, imitated, inside);
      most[own] = Math.max(most[own], inside);
    }
  }
  check("the most calls of each script are the ones it is priced at", most, { plain: CONTACT_WRITE_CALLS, fenced: CONTACT_FENCED_WRITE_CALLS });
}

/** What the looks read when nothing but the start was run. */
async function unchanged(start: Command[], looks: Command[]): Promise<unknown[]> {
  await one(["FLUSHDB"]);
  await redisPipeline(start);
  return redisPipeline(looks);
}

main()
  .finally(() => one(["ACL", "SETUSER", "default", "+@all"]))
  .then(finish, (error) => {
    console.error(error);
    process.exit(1);
  });
