/**
 * Issue #6069: "log out of all devices" (lib/auth.ts endAllSessions), "log out of the other devices" (endOtherSessions)
 * and what a second step that is gone had opened (dropSecondStep) end every session named in the account's set. Only
 * openSession writes to it, always the account's own session, so this needs a set that is already wrong; but one that
 * named another account's session logged that account out too. Each session's own record says whose it is now: another
 * account's leaves the set and stays open, and with a record that does not read, nothing is closed.
 *
 * Synthetic only: the in-memory Redis.
 */
import { createHash } from "node:crypto";
import { SessionsUnknownError, dropSecondStep, emailForSession, endAllSessions, endOtherSessions, openSession, sessionMark } from "@/lib/auth";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const MINE = "keeps-the-set@example.com", THEIRS = "someone-else@example.com";
const hashed = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);
const SET = `nl:auth:sessions:${hashed(`nimbus-auth-sessions:${MINE}`)}`;
const keyOf = (id: string) => `nl:auth:session:${hashed(`nimbus-auth-session:${id}`)}`;

const original = redis.pipeline.bind(redis);
/** What the look at whose each session is answers, while set, in place of the owners. */
let owners: unknown = undefined;
redis.pipeline = (async (commands: (string | number)[][]) => {
  const replies = await original(commands);
  return owners !== undefined && commands[0]?.[0] === "MGET" ? [owners] : replies;
}) as typeof redis.pipeline;

/** Two sessions of the account and one of another's, named in the account's set as well. */
async function world() {
  redis.clear();
  owners = undefined;
  const stray = await openSession(THEIRS, "app"), key = keyOf(stray);
  is("the key is the session's", redis.run(["GET", key]), THEIRS);
  redis.run(["SADD", SET, key]);
  const keep = await openSession(MINE, "app"), other = await openSession(MINE, "app");
  const seen = async () => [await emailForSession(keep), await emailForSession(other), await emailForSession(stray), await sessionMark(stray, THEIRS)];
  return { keep, other, seen, key };
}

const RUNS = [
  ["endAllSessions", () => endAllSessions(MINE), 2, null],
  ["endOtherSessions", (keep: string) => endOtherSessions(MINE, keep), 1, MINE],
  ["dropSecondStep", (keep: string) => dropSecondStep(MINE, () => true, keep), 1, MINE],
] as const;

async function main(): Promise<void> {
  for (const [name, run, count, kept] of RUNS) {
    part(`${name}: another account's session in the set`);
    const at = await world();
    is("the account's own are closed, and only they are counted", await run(at.keep), count);
    is("and the other account stays logged in, with its second step", await at.seen(), [kept, null, THEIRS, "app"]);
    if (name !== "dropSecondStep") is("and its session leaves the set", (redis.run(["SMEMBERS", SET]) as string[]).includes(at.key), false);

    for (const [label, reply] of [["one answer too few", [MINE, MINE]], ["not a list", MINE], ["an owner that is no text", [MINE, 7, THEIRS]]] as const) {
      const again = await world();
      owners = name === "endOtherSessions" && Array.isArray(reply) ? reply.slice(1) : reply;
      const said = await Promise.resolve(run(again.keep)).catch((error) => (error instanceof SessionsUnknownError ? null : error));
      owners = undefined;
      is(`whose each one is, answered with ${label}: not known, and nothing closed`, [said, await again.seen()], [null, [MINE, MINE, THEIRS, "app"]]);
    }

    const late = await world();
    redis.run(["DEL", keyOf(late.other)]);
    is("one whose record ran out is the account's own, as before", await run(late.keep), count);
    if (name !== "dropSecondStep") is("and it is cleared from the set", (redis.run(["SMEMBERS", SET]) as string[]).includes(keyOf(late.other)), false);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
