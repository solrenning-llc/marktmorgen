/**
 * The two scripts that write a contact (CONTACT_WRITE_IF and CONTACT_FENCED_WRITE_IF, lib/contacts.ts), run by a real
 * Redis beside the in-memory stand-in, which only imitates them (lib/redis-memory.ts; #5911, review of #5953, N6): the
 * tests that measure and refuse them use the stand-in, so a change made to the scripts alone would pass them.
 *
 * Proves, for each case and script: both give the answer written here, leave the same data, and make the same number
 * of calls inside the script (what Upstash bills). The cases are the row written with everything that goes with it,
 * the row or the mark changed, each write that Redis may refuse (a user who may not write the list, nor take a store
 * out of those joined, or a key of another kind), and each way a fence refuses. A refusal is given to Redis by its own
 * access list (ACL), put back at the end.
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
const ROW = "a@example.com", STORE = "0123456789abcdef0123456789abcdef", PRINT = "print", LIFETIME = 3_600;
const now = Date.now(), day = Math.floor(now / 1000) + 86_400;
/** A mark of a deletion an hour before the fence was given, and one of a deletion an hour after it. */
const before = String(Math.floor(now / 1000) - 3_600), after = String(Math.floor(now / 1000) + 3_600);
const fence: Command[] = [["SET", FENCE, "1", "EX", LIFETIME]];
/** The store joined before, in a set that ends the day this run gives it, an earlier one, a later one or none, and another store in the earlier one. */
const joined: Command[] = [["SADD", JOINED, STORE], ["EXPIREAT", JOINED, day]];
const sooner: Command[] = [["SADD", JOINED, STORE], ["EXPIREAT", JOINED, day - 3_600]];
const later: Command[] = [["SADD", JOINED, STORE], ["EXPIREAT", JOINED, day + 3_600]];
const never: Command[] = [["SADD", JOINED, STORE]];
const other: Command[] = [["SADD", JOINED, "f".repeat(32)], ["EXPIREAT", JOINED, day - 3_600]];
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
  /** The answer of each script (-1 an error of Redis's), or null where the case is of the other one only. */
  plain: number | null;
  fenced: number | null;
  /** The row there, and the store among those joined, are read as well. */
  found?: boolean;
};
const CASES: Case[] = [
  { what: "a new row, with its counts and the store joined", plain: 1, fenced: 1 },
  { what: "a row as read, its mark lifted", there: [["HSET", LIST, ROW, "old"], ["HSET", MARKS, PRINT, before], ["SET", COMPANY, "1"]], row: "old", mark: before, lift: true, plain: 1, fenced: 1 },
  { what: "a store joined before", there: joined, plain: 1, fenced: 1 },
  { what: "a store joined before, in a set that ends sooner", there: sooner, plain: 1, fenced: 1 },
  { what: "a row that changed", there: [["HSET", LIST, ROW, "new"]], row: "old", plain: 0, fenced: 0 },
  { what: "a mark that changed", there: [["HSET", MARKS, PRINT, after]], mark: before, plain: 0, fenced: 0 },
  { what: "the row refused, the store not joined before", denied: ["hset"], plain: 3, fenced: 3 },
  { what: "the row refused, the store joined before", there: joined, denied: ["hset"], plain: 3, fenced: 3 },
  { what: "the row refused, the store joined before, in a set that ends sooner", there: sooner, denied: ["hset"], plain: 3, fenced: 3 },
  { what: "the row refused, another store joined before", there: other, denied: ["hset"], plain: 3, fenced: 3 },
  { what: "the row refused, the store joined before in a set that never ends", there: never, denied: ["hset"], plain: 3, fenced: 3 },
  { what: "the row refused, and nothing may be taken out of the stores joined", denied: ["hset", "srem"], plain: 3, fenced: 3 },
  { what: "nothing may be taken out of the stores joined", denied: ["srem"], plain: 3, fenced: 3 },
  // Of the plain one only: the fenced script asks first when its fence ends, by the same command.
  { what: "when the stores joined end may not be asked", denied: ["pexpiretime"], plain: 3, fenced: null },
  { what: "nothing may be added to the stores joined", denied: ["sadd"], plain: 3, fenced: 3 },
  { what: "the stores joined may not be given an end", denied: ["expireat"], plain: 3, fenced: 3 },
  { what: "nor when the row was there", there: [...old, ...other], row: "old", denied: ["expireat"], plain: 3, fenced: 3 },
  { what: "nor when the store was", there: [...old, ...sooner], row: "old", denied: ["expireat"], plain: 3, fenced: 3 },
  { what: "nor may a row be taken out", denied: ["expireat", "hdel"], plain: 3, fenced: 3 },
  { what: "nor may a row be taken out, and the store was joined in a set that ends sooner", there: sooner, denied: ["expireat", "hdel"], plain: 3, fenced: 3 },
  { what: "nor when it never ends: it holds the store, and the row is written", there: never, denied: ["expireat"], plain: 1, fenced: 1, found: true },
  { what: "a store joined before, in a set that ends later", there: later, plain: 1, fenced: 1, found: true },
  { what: "another store joined before, in a set that never ends", there: [["SADD", JOINED, "f".repeat(32)]], plain: 1, fenced: 1 },
  { what: "the stores joined are a key of another kind", there: [["SET", JOINED, "not a set"]], plain: 3, fenced: 3 },
  { what: "the list is a key of another kind, and there is no row to read", there: [["SADD", LIST, "x"]], plain: -1, fenced: -1 },
  { what: "the fence is gone", there: [["DEL", FENCE]], plain: null, fenced: 2 },
  // The mark is before any time at all, so only the check that the fence ends refuses it.
  { what: "the fence never ends, and there is a mark to lift", there: [["PERSIST", FENCE], ["HSET", MARKS, PRINT, "-10000"]], mark: "-10000", lift: true, plain: null, fenced: 2 },
  { what: "the fence never ends, and there is none", there: [["PERSIST", FENCE]], plain: null, fenced: 1 },
  { what: "the mark was written after the fence was given", there: [["HSET", MARKS, PRINT, after]], mark: after, lift: true, plain: null, fenced: 2 },
  { what: "the mark to lift is no time", there: [["HSET", MARKS, PRINT, "x"]], mark: "x", lift: true, plain: null, fenced: 2 },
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
    for (const { what, there = [], denied = [], row = "", mark = "", lift = false, plain, fenced, found } of CASES) {
      const want = own === "plain" ? plain : fenced;
      if (want === null) continue;
      const args = [ROW, row && sha1(row), "row", PRINT, mark && sha1(mark), lift ? "1" : "0", "1", "1"];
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
      check(`${name}: ${what}: both leave the same`, looks.map((command) => direct(command)), left);
      if (found) check(`${name}: ${what}: and the row there is one of a store joined`, left.slice(looks.length - 3, looks.length - 1), [[ROW, "row"], [STORE]]);
      else if (want !== 1) check(`${name}: ${what}: and nothing changed`, left, await unchanged(start, looks));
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
