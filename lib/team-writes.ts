/**
 * What somebody on a store's team is writing right now, so taking them off, or changing their role, can wait for it
 * (#3985). A request reads the role first and writes later: one already past that read went on and wrote after the
 * owner was told the person was off.
 *
 * Both sides write first and look after, so one of them always sees the other:
 *   - a teammate's write notes itself here, then reads the team again (holdWrite). Off the team, or in a
 *     role that may not do it: it stops before writing anything;
 *   - the owner's change saves the team, then looks at the notes (writesEnded) and answers once there are none left.
 *
 * A note goes once the request has answered. One left by a request that was cut off runs out by itself, later than any
 * request may run. The owner's own requests note nothing.
 */
import { createHash, randomBytes } from "node:crypto";
import { after } from "next/server";
import { redisPipeline } from "@/lib/redis";
import { UnknownReplyError, countOf, repliesFor, stringList } from "@/lib/redis-reply";
import { normaliseEmail } from "@/lib/auth";
import { withinLimit } from "@/lib/request-guard";
import type { Store } from "@/lib/store";
import { parseTeam } from "@/lib/team";
import type { Role } from "@/lib/team-roles";

/** Longer than any studio request may run (300 seconds, the most a route sets). */
export const TEAM_WRITE_SECONDS = 330;
/** What one teammate's write runs: its note and the note's term, the team read again, and the note taken away. */
export const TEAM_WRITE_COMMANDS = 4;
/** Its trips to the database: the first three together, before anything is written, and the last once the request has answered. */
export const TEAM_WRITE_TRIPS = 2;
/** How long the owner's answer waits between looks, in milliseconds: 21 seconds at the most, in as many commands as a write runs. */
export const WRITES_ENDED_WAITS: readonly number[] = [1_000, 5_000, 15_000];
/** Answers of a store's owner that wait at all, a day: the function is held meanwhile. Past them, one look and no wait. */
export const TEAM_WAITS_PER_DAY = 10;

const writesKey = (sid: string) => `nl:team:writes:${sid}`;
/** A person's notes, under a code and never their address. */
const mark = (email: string) => createHash("sha256").update(`nimbus-team-writes:${normaliseEmail(email)}`).digest("hex").slice(0, 32);

/** Runs once the request has answered; at once when there is no request to wait for. */
function afterAnswer(work: () => Promise<unknown>): void {
  const run = () => work().then(() => {}, (error: unknown) => console.error("taking a teammate's write off the notes failed; it runs out by itself", error));
  try {
    after(run);
  } catch {
    void run();
  }
}

/**
 * Notes a teammate's write, and answers whether they are still on the team, in the role it was let in with: the role
 * they have now, null when they are off it. Throws when the team did not read: nothing may be written then.
 */
export async function holdWrite(store: Pick<Store, "sid">, email: string, role: Role): Promise<Role | null> {
  if (role === "owner") return role;
  const key = writesKey(store.sid);
  const note = `${mark(email)}:${randomBytes(8).toString("hex")}`;
  let answered: unknown;
  try {
    answered = await redisPipeline([["ZADD", key, Date.now() + TEAM_WRITE_SECONDS * 1000, note], ["EXPIRE", key, TEAM_WRITE_SECONDS], ["GET", `nl:team:${store.sid}`]]);
  } finally {
    // Whatever came back: the note may be there.
    afterAnswer(() => redisPipeline([["ZREM", key, note]]));
  }
  const replies = repliesFor(answered, 3);
  // Not noted for certain: a removal could miss this write, so it does not go on.
  if (!replies || countOf(replies[0]) !== 1 || countOf(replies[1]) !== 1) throw new UnknownReplyError("the note of a teammate's write");
  return parseTeam(replies[2]).members.find((member) => member.email === normaliseEmail(email))?.role ?? null;
}

/** Whether every write this person had begun has ended, waiting a little for the last ones. False when it is not known. */
export async function writesEnded(store: Pick<Store, "sid">, email: string, waits: readonly number[] = WRITES_ENDED_WAITS): Promise<boolean> {
  try {
    for (let look = 0; ; look += 1) {
      const notes = stringList(repliesFor(await redisPipeline([["ZRANGEBYSCORE", writesKey(store.sid), Date.now(), "+inf"]]), 1)?.[0]);
      if (!notes) return false;
      if (!notes.some((note) => note.startsWith(`${mark(email)}:`))) return true;
      if (look >= waits.length) return false;
      // Counted only when there is something to wait for. A count that does not read throws: no wait, and not "ended".
      if (look === 0 && !(await withinLimit("team-wait", store.sid, TEAM_WAITS_PER_DAY, 86_400))) return false;
      await new Promise((resolve) => setTimeout(resolve, waits[look]));
    }
  } catch (error) {
    console.error("whether a teammate's writes ended could not be read", error);
    return false;
  }
}
