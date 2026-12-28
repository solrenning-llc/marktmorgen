/**
 * Rule 24 (noted by Claude 5 ibqho in the review of #5146): moving an account (lib/auth.ts moveDevices) read the old
 * address's set of remembered browsers loosely (the first element of any answer, its non-text members dropped) and
 * then deleted it. A partial or unknown read deleted browsers the account knew, which were then told about as new.
 * Now the set is read exactly (one reply, every member a browser as noteSignIn writes it); otherwise nothing is moved,
 * and the old set is deleted (Claude 7 xAF's LEVE on #5233, the coordinator's (A)): an address the account left stops
 * vouching for any browser, at the cost of a "new sign-in" email to the account for each browser it knew. A set read whole is copied and the old one deleted in one trip, as before (the move's priced envelope).
 *
 * Synthetic only: the in-memory Redis.
 */
import { createHash } from "node:crypto";
import { moveDevices } from "@/lib/auth";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const key = (email: string) => `nl:auth:devices:${createHash("sha256").update(`nimbus-auth-devices:${email}`).digest("hex").slice(0, 40)}`;
const FROM = "devices-from@example.com";
const TO = "devices-to@example.com";
const KNOWN = ["a".repeat(40), "b".repeat(40)];

const original = redis.pipeline.bind(redis);
/** How many trips that delete the old set never reach Redis. */
let refuse = 0;
let reshape: ((commands: (string | number)[][], answer: unknown[]) => unknown[]) | null = null;
redis.pipeline = (async (commands: (string | number)[][]) => {
  if (refuse > 0 && commands[0]?.[0] === "DEL") {
    refuse -= 1;
    throw new Error("Redis did not answer");
  }
  const answer = await original(commands);
  return reshape ? reshape(commands, answer) : answer;
}) as typeof redis.pipeline;

const members = (email: string) => ((redis.run(["SMEMBERS", key(email)]) as string[]) ?? []).slice().sort();

async function attempt(change: typeof reshape): Promise<string> {
  redis.clear();
  redis.run(["SADD", key(FROM), ...KNOWN]);
  reshape = change;
  const result = await moveDevices(FROM, TO).then(() => "moved", () => "kept");
  reshape = null;
  return result;
}

async function main(): Promise<void> {
  part("Control: read exactly, copied, then the old set deleted");
  is("moved", await attempt(null), "moved");
  is("the new address knows both browsers", members(TO), KNOWN);
  is("the old set is gone", members(FROM), []);

  // Claude 7 xAF's LEVE on #5233 (the coordinator's choice (A), 7062): nothing is moved, and the old address's set is
  // deleted all the same, so an account made later at that address does not inherit browsers as known.
  part("A read that is not exact: nothing moved, and the old set deleted");
  const onSmembers = (make: (answer: unknown[]) => unknown[]) => (commands: (string | number)[][], answer: unknown[]) => (commands[0]?.[0] === "SMEMBERS" ? make(answer) : answer);
  for (const [label, change] of [
    ["an extra reply", onSmembers((answer) => [...answer, "extra"])],
    ["no reply", onSmembers(() => [])],
    ["a read that fails", onSmembers(() => { throw new Error("Redis did not answer"); })],
    ["a member that is not a browser", onSmembers((answer) => [[...(answer[0] as string[]), "not-a-browser"]])],
    ["a member that is not text", onSmembers((answer) => [[...(answer[0] as string[]), 7]])],
  ] as [string, typeof reshape][]) {
    is(`${label}: not moved (refused)`, await attempt(change), "kept");
    is(`${label}: the new address knows no browser, and its set is not empty, so the next one is told of`, members(TO), ["0".repeat(40)]);
    is(`${label}: the old set is gone, so an account made there later starts with no known browser`, members(FROM), []);
  }

  part("Read before review: the trip that deletes the old set does not reach Redis");
  const failed = onSmembers(() => { throw new Error("Redis did not answer"); });
  refuse = 1;
  is("once: it is asked again, and done", [await attempt(failed), members(FROM), members(TO), refuse], ["kept", [], ["0".repeat(40)], 0]);
  refuse = 3;
  is("twice: it is not asked a third time", [await attempt(failed), members(FROM), refuse], ["kept", KNOWN, 1]);
  refuse = 0;

  part("Read before review: the trip that moves them is not confirmed");
  const onMove = (times: number, make: (answer: unknown[]) => unknown[]) => { let left = times; return (commands: (string | number)[][], answer: unknown[]) => (commands[0]?.[0] === "SADD" && commands[0][2] === KNOWN[0] && left-- > 0 ? make(answer) : answer); };
  const unmoved = () => { redis.run(["SADD", key(FROM), ...KNOWN]); redis.run(["DEL", key(TO)]); };
  for (const [label, make] of [
    ["no answer to it", () => { throw new Error("Redis did not answer"); }],
    ["it never reached Redis", () => { unmoved(); return []; }],
    ["their days were not kept", (answer: unknown[]) => { redis.run(["PERSIST", key(TO)]); return [answer[0], 0, answer[2]]; }],
  ] as [string, (answer: unknown[]) => unknown[]][]) {
    is(`${label}: it is asked again, and done`, [await attempt(onMove(1, make)), members(FROM), members(TO), Number(redis.run(["TTL", key(TO)])) > 0], ["moved", [], KNOWN, true]);
    is(`${label}, twice: said to have failed`, await attempt(onMove(2, make)), "kept");
  }

  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
