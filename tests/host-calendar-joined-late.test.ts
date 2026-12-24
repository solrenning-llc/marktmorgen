/**
 * A closing store's host who joins or opens another live store while the walk decides about their own calendar keeps
 * it (issue #5209). The walk read which stores they serve, then sent a separate DEL: a store joined in between lost
 * them their private calendar link. The real walk (eraseClosed), putMember and claimHandle run on the memory Redis; the
 * change lands right after each of the walk's reads in turn, and right before the delete.
 */
import { createHash } from "node:crypto";
import { BATCH_KEY, HOST_CALENDAR_LAST, WALK_GAP_MS, WALK_KEY, eraseClosed, markDue } from "@/lib/closed-store-data";
import { hostCalendarKeys } from "@/lib/host-calendar";
import { hostId } from "@/lib/host-claims";
import { claimHandle, ensureStoreId, ownerKey, storeForEmail, storeIdCommand, type Store } from "@/lib/store";
import { putMember } from "@/lib/team";
import { store as redis } from "./redis-stub";
import { closeForErasure } from "./closed-for-erasure";
import { done, is, part } from "./check";
import { DECIDE_CALENDARS_COMMANDS, HOST_CALENDAR_COMMANDS } from "./plan-cost-registry";

globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
type Command = (string | number)[];
const original = redis.pipeline;
const HOST = "host@example.com";
const OTHER = "other@example.com";
const calendar = hostCalendarKeys(hostId(HOST));
const accountSet = `nl:account:stores:${createHash("sha256").update(`nimbus-account-stores:${HOST}`).digest("hex").slice(0, 40)}`;
const kept = () => calendar.filter((key) => redis.run(["EXISTS", key]) === 1).length;
const deciding = (c: Command) => (c[0] === "EVAL" && c[1] === HOST_CALENDAR_LAST) || (c[0] === "DEL" && c.includes(calendar[0]));

/** A host whose only store closed, with a calendar of their own, and another owner's live store. */
async function world(before: (closing: Store) => Promise<void> = async () => {}): Promise<{ at: number; live: Store }> {
  redis.clear();
  redis.run(["HSET", WALK_KEY, "phase", "idle", "cursor", "0", "started", 1, "finished", 1]);
  await claimHandle(OTHER, "otherlive", "Other", "");
  const live = (await ensureStoreId(OTHER))!;
  await claimHandle(HOST, "hostclosing", "Host", "");
  await before((await ensureStoreId(HOST))!);
  await closeForErasure(HOST);
  for (const key of calendar) redis.run(["SET", key, "test"]);
  const at = Date.now();
  await markDue(HOST, at - 1000);
  return { at, live };
}
const walk = (at: number, k: number) => eraseClosed(Date.now() + 60_000, async () => {}, at + k * (WALK_GAP_MS + 60_000));

/**
 * One walk with `land` run after the `nth` request sent once the store's record is gone and before its calendar's
 * delete (0: right before the delete). Answers how many requests there were, and whether `land` ran.
 */
async function during(at: number, nth: number, land: () => Promise<unknown>): Promise<{ reads: number; landed: boolean }> {
  let reads = 0, landed = false, over = false;
  const record = await ownerKey(HOST);
  redis.pipeline = (async (commands: Command[]) => {
    const recordGone = !over && reading(commands) && (await original.call(redis, [["EXISTS", record]]))[0] === 0;
    if (commands.some(deciding)) {
      over = true;
      if (nth === 0 && !landed) {
        landed = true;
        await land();
      }
    }
    const replies = await original.call(redis, commands);
    if (recordGone) {
      reads += 1;
      if (reads === nth && !landed) {
        landed = true;
        await land();
      }
    }
    return replies;
  }) as typeof redis.pipeline;
  try {
    await walk(at, 0);
  } finally {
    redis.pipeline = original;
  }
  return { reads, landed };
}
/** The reads that say whether the host serves another store: their team index, their account's stores, a team, a store. */
const reading = (commands: Command[]) =>
  commands.length === 1 && ["GET", "SMEMBERS"].includes(String(commands[0][0])) && /^nl:(team|account:stores|store:(id|owner)):/.test(String(commands[0][1]));

async function main(): Promise<void> {
  console.error = () => {};
  part("Nothing changes: the calendar goes with the host's last store");
  {
    const { at } = await world();
    const { reads } = await during(at, -1, async () => {});
    is("the walk read which stores they serve, then the calendar went", [reads > 0, kept(), redis.run(["HLEN", BATCH_KEY])], [true, 0, 0]);
  }

  for (const [what, change] of [
    ["joins another store's team", async (live: Store) => { if (!(await putMember(live, HOST, "admin"))) throw new Error("setup: not joined"); }],
    ["opens a new first store", async () => { const made = await claimHandle(HOST, "hostagain", "Host again", ""); if (!made.ok) throw new Error("setup: not opened " + JSON.stringify(made)); }],
  ] as [string, (live: Store) => Promise<void>][]) {
    part(`The host ${what} while the walk decides`);
    // After each read in turn, until a walk has no such read any more; 0 is right before the delete.
    for (let nth = 0; nth < 20; nth += 1) {
      const { at, live } = await world();
      const { landed } = await during(at, nth, () => change(live));
      if (!landed) {
        is("every read was tried", nth > 1, true);
        break;
      }
      is(`${nth === 0 ? "right before the delete" : `after read ${nth}`}: the calendar is kept`, kept(), calendar.length);
      await walk(at, 1);
      await walk(at, 2);
      is("... and the store is finished, the calendar still kept", [kept(), redis.run(["HLEN", BATCH_KEY])], [calendar.length, 0]);
    }
  }

  part("Each part of a change shows on its own");
  // A teammate's index before their team's record, and an owner's set before the store's record: a host whose team or
  // store was read before its record named them, and whose sets did not change since.
  {
    const { at, live } = await world();
    const index = redis.keys().filter((key) => key.startsWith("nl:team:of:"));
    if (!(await putMember(live, HOST, "admin"))) throw new Error("setup: not joined");
    const teamKey = `nl:team:${live.sid}`;
    const joined = String(redis.run(["GET", teamKey]));
    if (index.length !== 0 || !joined.includes(HOST)) throw new Error("setup: the team's keys");
    redis.run(["SET", teamKey, JSON.stringify({ members: [], invites: [] })]);
    await during(at, 0, async () => { redis.run(["SET", teamKey, joined]); });
    is("a team's record that names them only now", kept(), calendar.length);
  }
  {
    const { at } = await world();
    // The account's own extra store, its id in the account's set and its record not written yet.
    await original.call(redis, [["SADD", accountSet, "e".repeat(32)]]);
    const extra = await ownerKey(`#${"e".repeat(32)}`);
    await during(at, 0, async () => { await original.call(redis, [["SET", extra, JSON.stringify({ email: HOST, sid: "e".repeat(32) })]]); });
    is("a second store's record written only now", kept(), calendar.length);
  }

  for (const [what, held] of [["a store's id that leads to its record only now", false], ["a store's record written only now", true]] as const) {
    const { at, live } = await world();
    if (!(await putMember(live, HOST, "admin"))) throw new Error("setup: not joined");
    const idKey = storeIdCommand(live.sid)[1], record = await ownerKey(OTHER);
    const [ref, raw] = [String(redis.run(["GET", idKey])), String(redis.run(["GET", record]))];
    redis.run(["DEL", held ? record : idKey]);
    await during(at, 0, async () => { redis.run(held ? ["SET", record, raw] : ["SET", idKey, ref]); });
    is(what, kept(), calendar.length);
  }

  part("An answer that is no count of the calendar's keys is not its delete");
  for (const answer of [-2, 5, "4", null]) {
    const { at } = await world();
    redis.pipeline = (async (commands: Command[]) => (commands.some(deciding) ? [answer] : original.call(redis, commands))) as typeof redis.pipeline;
    await walk(at, 0);
    redis.pipeline = original;
    is(`${JSON.stringify(answer)}: the store waits to be finished`, [kept(), redis.run(["HLEN", BATCH_KEY])], [calendar.length, 1]);
    await walk(at, 1);
    is("... and the next run finishes it", [kept(), redis.run(["HLEN", BATCH_KEY])], [0, 0]);
  }

  part("A teammate of the closing store is a host too");
  for (const [elsewhere, left] of [[false, 0], [true, 4]] as const) {
    const HELPER = "helper@example.com";
    const theirs = hostCalendarKeys(hostId(HELPER));
    const { at, live } = await world(async (closing) => { if (!(await putMember(closing, HELPER, "admin"))) throw new Error("setup: no helper"); });
    if (elsewhere && !(await putMember(live, HELPER, "admin"))) throw new Error("setup: not joined");
    for (const key of theirs) redis.run(["SET", key, "test"]);
    await walk(at, 0);
    is(elsewhere ? "on another live store: kept" : "on no other store: gone", theirs.filter((key) => redis.run(["EXISTS", key]) === 1).length, left);
  }

  // The preparation takes the teammates off their index, then the walk's entry and the store's record are written and
  // deleted: one that stops anywhere is run again, and must still find who the hosts were (their emails are nowhere else).
  part("A walk that stops anywhere once still finds every host the next time");
  for (const lost of [false, true]) {
    let stopped = 0;
    const left: number[] = [];
    for (let nth = 1; nth < 400; nth += 1) {
      const HELPER = "helper@example.com";
      const theirs = hostCalendarKeys(hostId(HELPER));
      const { at } = await world(async (closing) => { if (!(await putMember(closing, HELPER, "admin"))) throw new Error("setup: no helper"); });
      for (const key of theirs) redis.run(["SET", key, "test"]);
      let sent = 0, failed = false;
      redis.pipeline = (async (commands: Command[]) => {
        sent += 1;
        if (sent !== nth) return original.call(redis, commands);
        failed = true;
        if (lost) await original.call(redis, commands);
        throw new Error("synthetic: the database did not answer");
      }) as typeof redis.pipeline;
      await walk(at, 0).catch(() => null);
      redis.pipeline = original;
      if (!failed) break;
      stopped += 1;
      // A lock taken by the step that stopped has run out by the next walk.
      redis.advance(130_000);
      for (let again = 1; again <= 4; again += 1) await walk(at, again);
      if (theirs.some((key) => redis.run(["EXISTS", key]) === 1) || kept() !== 0 || redis.run(["HLEN", BATCH_KEY]) !== 0) left.push(nth);
    }
    is(`${lost ? "the request landed, its answer lost" : "the request never landed"}: no calendar left behind`, [stopped > 20, left], [true, []]);
  }

  part("Its cost");
  {
    const { at } = await world();
    let inner = 0, sent = 0;
    redis.pipeline = (async (commands: Command[]) => {
      const before = redis.scriptCalls;
      const replies = await original.call(redis, commands);
      if (commands.some(deciding)) {
        sent += commands.length;
        inner += redis.scriptCalls - before;
      }
      return replies;
    }) as typeof redis.pipeline;
    await walk(at, 0);
    redis.pipeline = original;
    is("one host's calendar is deleted within what is counted", [sent + inner, DECIDE_CALENDARS_COMMANDS > HOST_CALENDAR_COMMANDS], [HOST_CALENDAR_COMMANDS, true]);
  }
  is("the live store of another owner was never touched", (await storeForEmail(OTHER)) !== null, true);
}

main().then(done, (error) => { console.log(error); process.exit(1); });
