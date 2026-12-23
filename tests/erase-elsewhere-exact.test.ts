/**
 * Rules 24 and 30, synthetic only (Claude 6's review of #3156): what the closing walk's preparation reads before it
 * deletes something that is not only the closing store's is read exactly, and an answer it cannot read keeps it.
 *
 * - MEDIUM: a host's own calendar (lib/host-calendar.ts) goes with the last store they serve. prepareStore asked
 *   whether the host serves another store through accountStores (lib/store.ts), which reads an account set that does
 *   not answer as a list as "no other store", and through memberStores (lib/team.ts), which leaves out a store whose
 *   team or record does not read and stops at fifty: an owner with a live extra store, or a teammate on another live
 *   store, lost their calendar when one of those reads failed. Now each is read exactly, and one that does not read
 *   is unknown: the host's own calendar is kept and the rest of the store is erased (Claude 4's review of #3660:
 *   until then such a read moved the store back a walk, and a host whose team index held more than fifty stores
 *   made every closing store they host unerasable, forever). Only a known "no other store" deletes the calendar.
 * - LOW: a page of a host's claims (HSCAN) that does not read was taken as their end, and fifty pages not at their
 *   end as all of them: the closing store's claims stayed while it was reported erased. Now each is unknown, and
 *   the scan goes on from where it stopped on the next walk, CLAIM_PAGES pages a walk, until it reaches its end
 *   (Claude 4 on #3660: until then a host with more than fifty pages of claims made the store unerasable, forever).
 * - LOW: a store in line whose record is there but does not read as a store, or is not a string at all, left the line
 *   as "gone", so a closed store with a damaged record was never erased. Now it waits a walk; only Redis's nil is gone.
 *
 * In-memory Redis; nothing real is sent.
 */
import { createHash } from "node:crypto";
import { BATCH_KEY, DUE_KEY, HOST_CALENDAR_LAST, WALK_GAP_MS, WALK_KEY, eraseClosed, markDue } from "@/lib/closed-store-data";
import { claimHandle, createStore, ensureStoreId, storeForEmail } from "@/lib/store";
import { putMember } from "@/lib/team";
import { hostCalendarKeys } from "@/lib/host-calendar";
import { claimsKey, hostId } from "@/lib/host-claims";
import { store as redis } from "./redis-stub";
import { closeForErasure } from "./closed-for-erasure";
import { done, is, part } from "./check";
import { DECIDE_CALENDARS_COMMANDS, PREPARE_COMMANDS, STALE_ID_COMMANDS, STALE_ID_WIRE_BYTES, decideCalendarRuns } from "./plan-cost-registry";
import { FAMILIES } from "./store-data-registry";
import { TIERS } from "@/lib/plan";
import { MAX_TEAM, MEMBER_STORES_READ, memberStoresExact, readTeam } from "@/lib/team";

globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;

type Command = (string | number)[];
const realPipeline = redis.pipeline.bind(redis);
const sha = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 40);
const ownerKey = (ref: string) => `nl:store:owner:${sha(`nimbus-store:${ref.toLowerCase()}`)}`;
const accountStoresKey = (email: string) => `nl:account:stores:${sha(`nimbus-account-stores:${email.toLowerCase()}`)}`;
const teamIndexKey = (email: string) => `nl:team:of:${sha(`nimbus-team-of:${email.toLowerCase()}`)}`;
const teamKey = (sid: string) => `nl:team:${sid}`;

/**
 * Replies replaced: every command `word` on a key `key` answers `reply` instead of what the database said, or what
 * `reply` answers for the command when it is a function.
 */
let replaced: { word: string; key: string; reply: unknown }[] = [];
/** One write refused before the database runs it (Codex U on #3660): the next command `word` on `key` throws. */
let rejectBefore: { word: string; key: string } | null = null;
/** One answer given instead of the database's, the command not run (Codex U, U-20261119-0633): the next lone `word` whose first argument is `key`. */
let answerBefore: { word: string; key: string; reply: unknown } | null = null;
redis.pipeline = (async (commands: Command[]) => {
  if (rejectBefore && commands.some((command) => command[0] === rejectBefore?.word && String(command[1]) === rejectBefore?.key)) {
    rejectBefore = null;
    throw new Error("synthetic write refused before it ran");
  }
  if (answerBefore && commands.length === 1 && commands[0][0] === answerBefore.word && String(commands[0][1]) === answerBefore.key) {
    const reply = answerBefore.reply;
    answerBefore = null;
    return [reply];
  }
  const real = await realPipeline(commands);
  if (!replaced.length) return real;
  return real.map((reply: unknown, i: number) => {
    const swap = replaced.find((r) => commands[i][0] === r.word && String(commands[i][1]) === r.key);
    if (!swap) return reply;
    return typeof swap.reply === "function" ? (swap.reply as (command: Command) => unknown)(commands[i]) : swap.reply;
  });
}) as typeof redis.pipeline;

const OWNER = "owner@example.com";
const calendarOf = (email: string) => hostCalendarKeys(hostId(email));
const calendarKept = (email: string) => calendarOf(email).map((key) => redis.run(["EXISTS", key]));

async function walkAt(at: number): Promise<number> {
  return (await eraseClosed(Date.now() + 60_000, async () => {}, at)).stores;
}
/** The store's place in line: null when out of it, or whether it was moved back a walk from `from`. */
const line = (ref: string, from: number) => {
  const score = redis.run(["ZSCORE", DUE_KEY, ref]);
  return score === null ? "out" : Number(score) >= from + WALK_GAP_MS ? "moved back" : "in line";
};
/** The walk's keys of where a closing store's claims scan stopped (lib/closed-store-data.ts), whatever their name. */
const claimProgress = () => (redis.run(["SCAN", "0", "MATCH", "nl:closed:claims:*", "COUNT", 100_000]) as [string, string[]])[1];
/** The walk `k` walks after one at `at`: each a gap and a minute later, so a store moved back a walk is due again. */
const walkTime = (at: number, k: number) => at + k * (WALK_GAP_MS + 60_000);

/** A fresh database, the walk idle, a store closed as the closing job leaves it and in line, its host's calendar written. */
async function closing(email: string, handle: string, before: () => Promise<void> = async () => {}): Promise<number> {
  await claimHandle(email, handle, handle, "");
  await ensureStoreId(email);
  await before();
  await closeForErasure(email);
  for (const key of calendarOf(email)) redis.run(["SET", key, "test"]);
  const at = Date.now();
  await markDue(email, at - 1000);
  return at;
}
function fresh(): void {
  redis.clear();
  replaced = [];
  answerBefore = null;
  redis.run(["HSET", WALK_KEY, "phase", "idle", "cursor", "0", "started", 1, "finished", 1]);
}

async function extraStore(): Promise<void> {
  const made = await createStore(OWNER, "livestore", "Live store", "");
  if (!made.ok) throw new Error(`setup: the extra store was not made (${made.reason})`);
}

async function main(): Promise<void> {
  part("MEDIUM: an owner with a live extra store keeps their calendar when their account's stores do not read, and the closing store is erased");
  {
    fresh();
    // The owner's first store closes; their extra store stays live.
    const at = await closing(OWNER, "closing", extraStore);
    if (redis.run(["SCARD", accountStoresKey(OWNER)]) !== 1) throw new Error("setup: the account set formula does not match lib/store.ts");
    replaced = [{ word: "SMEMBERS", key: accountStoresKey(OWNER), reply: "ERR synthetic unreadable reply" }];
    const stores = await walkAt(at);
    replaced = [];
    is("the closing store is prepared and out of line", [stores, line(OWNER, at)], [1, "out"]);
    is("the owner's calendar is kept (unknown is never \"no other store\")", calendarKept(OWNER), [1, 1, 1, 1]);
    is("the closing store's record is gone; the extra store is still there", [(await storeForEmail(OWNER)) === null, redis.run(["SCARD", accountStoresKey(OWNER)])], [true, 1]);
  }
  {
    fresh();
    const at = await closing(OWNER, "closing", extraStore);
    // The extra store's record answers in a shape that is not a store.
    const extra = `#${(redis.run(["SMEMBERS", accountStoresKey(OWNER)]) as string[])[0]}`;
    replaced = [{ word: "GET", key: ownerKey(extra), reply: 42 }];
    const stores = await walkAt(at);
    replaced = [];
    is("an extra store whose record does not read: prepared, out of line, calendar kept", [stores, line(OWNER, at), calendarKept(OWNER)], [1, "out", [1, 1, 1, 1]]);
  }
  {
    fresh();
    const at = await closing(OWNER, "closing");
    const stores = await walkAt(at);
    is("control: an owner with no other store loses their calendar with their last store", [stores, calendarKept(OWNER)], [1, [0, 0, 0, 0]]);
  }
  // Codex U (U-20261119-0641): the account set holds at most four extra stores.
  part("MEDIUM: an impossible fifth extra store never proves that an owner has no other store");
  {
    fresh();
    const at = await closing(OWNER, "too-many-owner-stores");
    // MAX_STORES_PER_ACCOUNT is five including the first store, so its account set can hold at most four extras.
    // Five syntactically valid, stale members are a damaged/unknown set, never proof that none is live.
    for (let i = 0; i < 5; i += 1) redis.run(["SADD", accountStoresKey(OWNER), createHash("md5").update(`owner-stale-${i}`).digest("hex")]);
    const stores = await walkAt(at);
    is("the store is erased, but the shared calendar stays undecided on the impossible set", [stores, calendarKept(OWNER), redis.run(["HLEN", BATCH_KEY])], [1, [1, 1, 1, 1], 1]);
  }
  {
    fresh();
    const at = await closing(OWNER, "limitcontrol");
    for (let i = 0; i < 4; i += 1) redis.run(["SADD", accountStoresKey(OWNER), createHash("md5").update(`owner-stale-control-${i}`).digest("hex")]);
    const stores = await walkAt(at);
    is("control: four extra members fit the account limit and, when all are confirmed stale, the last calendar goes", [stores, calendarKept(OWNER), redis.run(["HLEN", BATCH_KEY])], [1, [0, 0, 0, 0], 0]);
  }

  // X owns the closing store and hosts on Y's live store as a teammate.
  const X = "host-x@example.com";
  const Y = "owner-y@example.com";
  async function teammate(junk = 0): Promise<{ at: number; sid: string }> {
    fresh();
    await claimHandle(Y, "owneryb", "Owner Y", "");
    const b = (await ensureStoreId(Y))!;
    // Other stores' ids in X's index first, each with no team: none of them is a store X serves.
    for (let i = 0; i < junk; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`junk${i}`).digest("hex")]);
    if (!(await putMember(b, X, "admin"))) throw new Error("setup: X is not on Y's team");
    if (redis.run(["SISMEMBER", teamIndexKey(X), b.sid]) !== 1) throw new Error("setup: the team index formula does not match lib/team.ts");
    return { at: await closing(X, "hostxa"), sid: b.sid };
  }

  part("MEDIUM: a teammate on another live store keeps their calendar when that store's team does not read; the closing store is erased");
  {
    const { at, sid } = await teammate();
    replaced = [{ word: "GET", key: teamKey(sid), reply: 42 }];
    const stores = await walkAt(at);
    replaced = [];
    is("prepared, out of line, calendar kept", [stores, line(X, at), calendarKept(X)], [1, "out", [1, 1, 1, 1]]);
  }
  part("MEDIUM: ... or when that store's record does not read");
  {
    const { at } = await teammate();
    replaced = [{ word: "GET", key: ownerKey(Y), reply: 42 }];
    const stores = await walkAt(at);
    replaced = [];
    is("prepared, out of line, calendar kept", [stores, line(X, at), calendarKept(X)], [1, "out", [1, 1, 1, 1]]);
  }
  part("MEDIUM (Claude 4 on #3660): a host on more stores than are read never makes a closing store unerasable");
  {
    const { at } = await teammate(50);
    const stores = await walkAt(at);
    is("fifty-one stores in the index, the live one among them: the closing store is erased, at the first walk", [stores, line(X, at), (await storeForEmail(X)) === null], [1, "out", true]);
    is("... and the host's calendar is kept", calendarKept(X), [1, 1, 1, 1]);
  }
  {
    fresh();
    await claimHandle(Y, "owneryb", "Owner Y", "");
    for (let i = 0; i < 51; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`junk${i}`).digest("hex")]);
    const at = await closing(X, "hostxa");
    const stores = await walkAt(at);
    // More than are read is unknown, never "none", at the preparation; the ids read are read past, and the rest is
    // decided by a later read (below, Codex G on #3660).
    is("fifty-one ids, none a live store: erased at the first walk", [stores, line(X, at), (await storeForEmail(X)) === null], [1, "out", true]);
  }
  {
    const { at } = await teammate(49);
    const stores = await walkAt(at);
    is("control: fifty, the live one among them: prepared, calendar kept", [stores, calendarKept(X)], [1, [1, 1, 1, 1]]);
  }
  {
    fresh();
    await claimHandle(Y, "owneryb", "Owner Y", "");
    for (let i = 0; i < 3; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`junk${i}`).digest("hex")]);
    const at = await closing(X, "hostxa");
    const stores = await walkAt(at);
    is("control: on no other store's team (stale index): prepared, calendar gone", [stores, calendarKept(X)], [1, [0, 0, 0, 0]]);
  }

  part("MEDIUM (Claude 4 on #3660 at af59d74bde): one unreadable reply never keeps a host's calendar for good");
  /** The batch's entries left: a store whose host's calendar is still to decide stays in it, set aside. */
  const batchLeft = () => redis.run(["HLEN", BATCH_KEY]);
  {
    fresh();
    // The owner serves no other store; their team index answers once in a shape that is not a list.
    const at = await closing(OWNER, "transient");
    replaced = [{ word: "SMEMBERS", key: teamIndexKey(OWNER), reply: "ERR synthetic transient" }];
    const stores = await walkAt(walkTime(at, 0));
    replaced = [];
    is("first walk: prepared, out of line, record gone, calendar kept while unknown", [stores, line(OWNER, at), (await storeForEmail(OWNER)) === null, calendarKept(OWNER)], [1, "out", true, [1, 1, 1, 1]]);
    is("... and the store stays in the batch, set aside, so its host's calendar is decided again", batchLeft(), 1);
    for (let k = 1; k <= 3; k += 1) await walkAt(walkTime(at, k));
    is("a later run reads it: the host serves no other store, so their calendar goes, and the store leaves the batch", [calendarKept(OWNER), batchLeft()], [[0, 0, 0, 0], 0]);
  }
  {
    // Codex U (U-20261119-0633): the host's calendar DEL answers a count above the four keys it names, not run. That
    // proves nothing: the calendar stays, the store stays in the batch, and the next run deletes it exactly.
    fresh();
    const at = await closing(OWNER, "bad-calendar-count");
    replaced = [{ word: "SMEMBERS", key: teamIndexKey(OWNER), reply: "ERR synthetic transient" }];
    await walkAt(walkTime(at, 0));
    replaced = [];
    answerBefore = { word: "EVAL", key: HOST_CALENDAR_LAST, reply: calendarOf(OWNER).length + 1 };
    await walkAt(walkTime(at, 1));
    is("an impossible DEL count does not certify the host calendar erased or finish the store", [calendarKept(OWNER), batchLeft()], [[1, 1, 1, 1], 1]);
    await walkAt(walkTime(at, 2));
    is("control: an exact retry deletes the calendar and finishes the store", [calendarKept(OWNER), batchLeft()], [[0, 0, 0, 0], 0]);
  }
  {
    // Fifty-one stores in X's index, the live one among them, first: found among those read, so X is known to serve it.
    fresh();
    await claimHandle(Y, "owneryb", "Owner Y", "");
    const b = (await ensureStoreId(Y))!;
    if (!(await putMember(b, X, "admin"))) throw new Error("setup: X is not on Y's team");
    for (let i = 0; i < 50; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`junk${i}`).digest("hex")]);
    const at = await closing(X, "hostxa");
    await walkAt(walkTime(at, 0));
    is("more stores than are read, the live one found among them: the calendar kept and nothing left to decide", [calendarKept(X), batchLeft()], [[1, 1, 1, 1], 0]);
  }
  {
    // The same, the live one past those read and its team never reading: still not known, so kept and decided again,
    // but the store is told once.
    const { at, sid } = await teammate(50);
    replaced = [{ word: "GET", key: teamKey(sid), reply: 42 }];
    let told = 0;
    const count = async () => { told += 1; };
    for (let k = 0; k <= 2; k += 1) await eraseClosed(Date.now() + 60_000, count, walkTime(at, k));
    replaced = [];
    is("the live one past those read, its team unreadable: the calendar kept, still to decide, and the store's last mark written once", [calendarKept(X), batchLeft(), told], [[1, 1, 1, 1], 1, 1]);
  }

  part("MEDIUM (Codex G on #3660 at 777ac085cd): more stale ids than are read are read past, run after run, to a decision");
  /** X's index: `stale` ids of no store X serves, then, when `live`, Y's live store with X on its team, last. */
  async function crowded(stale: number, live: boolean): Promise<{ at: number; sid: string }> {
    fresh();
    await claimHandle(Y, "owneryb", "Owner Y", "");
    const b = (await ensureStoreId(Y))!;
    for (let i = 0; i < stale; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`stale${i}`).digest("hex")]);
    if (live && !(await putMember(b, X, "admin"))) throw new Error("setup: X is not on Y's team");
    return { at: await closing(X, "hostxa"), sid: b.sid };
  }
  /** Walks until the store leaves the batch, `most` runs at the most; answers how many it took. */
  async function until(at: number, most: number): Promise<number> {
    let runs = 0;
    while (runs < most) {
      await walkAt(walkTime(at, runs));
      runs += 1;
      if (batchLeft() === 0 && line(X, at) === "out") break;
    }
    return runs;
  }
  for (const stale of [51, 120]) {
    const { at } = await crowded(stale, false);
    const bound = decideCalendarRuns(stale);
    const runs = await until(at, bound + 5);
    is(`${stale} stale ids, no live store: the store erased, the host's calendar gone and the store out of the batch`, [(await storeForEmail(X)) === null, calendarKept(X), batchLeft()], [true, [0, 0, 0, 0], 0]);
    is(`... within the reads counted for it (decideCalendarRuns(${stale}) = ${bound})`, [runs <= bound, runs], [true, runs]);
  }
  for (const stale of [50, 120]) {
    const { at, sid } = await crowded(stale, true);
    const bound = decideCalendarRuns(stale + 1);
    let kept = true;
    let runs = 0;
    while (runs < bound + 5) {
      await walkAt(walkTime(at, runs));
      runs += 1;
      if (calendarKept(X).some((n) => n !== 1)) kept = false;
      if (batchLeft() === 0) break;
    }
    is(`${stale} stale ids, the live store past those read: the calendar kept on every run, and known at last (out of the batch)`, [kept, calendarKept(X), batchLeft(), runs <= bound], [true, [1, 1, 1, 1], 0, true]);
    is("... the live store never leaves X's index", redis.run(["SISMEMBER", teamIndexKey(X), sid]), 1);
  }
  {
    // The live store past those read, its team never reading: unknown is never "no other store", on any run.
    const { at, sid } = await crowded(120, true);
    replaced = [{ word: "GET", key: teamKey(sid), reply: 42 }];
    let kept = true;
    for (let k = 0; k < decideCalendarRuns(121) + 3; k += 1) {
      await walkAt(walkTime(at, k));
      if (calendarKept(X).some((n) => n !== 1)) kept = false;
    }
    replaced = [];
    is("the live store's team unreadable on every run: the calendar kept on every run, still to decide, its id kept", [kept, batchLeft(), redis.run(["SISMEMBER", teamIndexKey(X), sid])], [true, 1, 1]);
  }

  part("MEDIUM (Codex G on #3660): an id in a host's index that is not a store's id is never read as no other store");
  {
    const staleId = createHash("md5").update("stale-one").digest("hex");
    for (const [what, list] of [["only an id that is not a store's", ["not-a-confirmed-store-id"]], ["a stale id and one that is not a store's", [staleId, "not-a-confirmed-store-id"]]] as const) {
      fresh();
      const at = await closing(OWNER, "badindex");
      replaced = [{ word: "SMEMBERS", key: teamIndexKey(OWNER), reply: [...list] }];
      for (let k = 0; k <= 2; k += 1) await walkAt(walkTime(at, k));
      replaced = [];
      is(`${what}: the store erased, the owner's calendar kept, still to decide`, [(await storeForEmail(OWNER)) === null, calendarKept(OWNER), batchLeft()], [true, [1, 1, 1, 1], 1]);
    }
    for (const [what, list] of [["a healthy empty list", []], ["a list of stale ids (no team, nil)", [staleId]]] as const) {
      fresh();
      const at = await closing(OWNER, "goodindex");
      replaced = [{ word: "SMEMBERS", key: teamIndexKey(OWNER), reply: [...list] }];
      await walkAt(walkTime(at, 0));
      replaced = [];
      is(`control, ${what}: decided, the calendar gone`, [calendarKept(OWNER), batchLeft()], [[0, 0, 0, 0], 0]);
    }
  }

  part("MEDIUM (Codex N1 on #3660 at 772df66aeb): an id in an owner's account set that is not a store's id is never read as no other store");
  {
    const junk = "not-a-confirmed-store-id";
    for (const [what, withClosing] of [["only an id that is not a store's", false], ["the closing store's id and one that is not a store's", true]] as const) {
      fresh();
      let sid = "";
      const at = await closing(OWNER, "badaccount", async () => {
        sid = (await storeForEmail(OWNER))?.sid ?? "";
      });
      if (!sid) throw new Error("setup: the closing store has no id");
      const list = withClosing ? [sid, junk] : [junk];
      replaced = [{ word: "SMEMBERS", key: accountStoresKey(OWNER), reply: [...list] }];
      for (let k = 0; k <= 2; k += 1) await walkAt(walkTime(at, k));
      replaced = [];
      is(`${what}: the store erased, the owner's calendar kept, still to decide`, [(await storeForEmail(OWNER)) === null, calendarKept(OWNER), batchLeft()], [true, [1, 1, 1, 1], 1]);
    }
    {
      fresh();
      let sid = "";
      const at = await closing(OWNER, "goodaccount", async () => {
        sid = (await storeForEmail(OWNER))?.sid ?? "";
      });
      replaced = [{ word: "SMEMBERS", key: accountStoresKey(OWNER), reply: [sid] }];
      await walkAt(walkTime(at, 0));
      replaced = [];
      is("control, only the closing store's own id: decided, the calendar gone", [calendarKept(OWNER), batchLeft()], [[0, 0, 0, 0], 0]);
    }
  }

  part("LOW: a page of a host's claims that does not read is never their end");
  async function claimed(): Promise<{ at: number; key: string }> {
    fresh();
    await claimHandle(OWNER, "claims", "Claims", "");
    const store = (await ensureStoreId(OWNER))!;
    const key = claimsKey(hostId(OWNER));
    const start = Date.now() + 86_400_000;
    redis.run(["HSET", key, "claim1", `${start}|${start + 1_800_000}|0|${store.sid}`]);
    await closeForErasure(OWNER);
    const at = Date.now();
    await markDue(OWNER, at - 1000);
    return { at, key };
  }
  {
    const { at, key } = await claimed();
    replaced = [{ word: "HSCAN", key, reply: "ERR synthetic unreadable reply" }];
    const stores = await walkAt(at);
    replaced = [];
    is("an HSCAN that is not a page: not prepared, its claim kept, moved back", [stores, redis.run(["HEXISTS", key, "claim1"]), line(OWNER, at)], [0, 1, "moved back"]);
    const again = await walkAt(at + WALK_GAP_MS + 60_000);
    is("control: once it reads, prepared, its claim gone", [again, redis.run(["HEXISTS", key, "claim1"])], [1, 0]);
  }
  {
    const { at, key } = await claimed();
    replaced = [{ word: "HSCAN", key, reply: ["0", ["claim1"]] }];
    const stores = await walkAt(at);
    replaced = [];
    is("a page with a field and no value: not prepared, moved back", [stores, line(OWNER, at)], [0, "moved back"]);
  }
  {
    const { at, key } = await claimed();
    replaced = [{ word: "HSCAN", key, reply: ["1", []] }];
    const stores = await walkAt(at);
    replaced = [];
    is("fifty pages not at their end: not prepared, its claim kept, moved back", [stores, redis.run(["HEXISTS", key, "claim1"]), line(OWNER, at)], [0, 1, "moved back"]);
  }

  part("LOW (Claude 4 on #3660): more pages of claims than a walk reads go on from where they stopped, to their end");
  /** A host's claims as 121 pages: cursor n answers n + 1 and nothing, and the last page the claim, with cursor 0. */
  function pages(key: string, asked: string[], failAt = -1): void {
    const value = redis.run(["HGET", key, "claim1"]);
    let failed = false;
    replaced = [{
      word: "HSCAN",
      key,
      reply: (command: Command) => {
        const cursor = Number(command[2]);
        asked.push(String(command[2]));
        if (cursor === failAt && !failed) {
          failed = true;
          return "ERR synthetic unreadable reply";
        }
        return cursor >= 120 ? ["0", ["claim1", value]] : [String(cursor + 1), []];
      },
    }];
  }
  {
    const { at, key } = await claimed();
    const asked: string[] = [];
    pages(key, asked);
    const first = await walkAt(walkTime(at, 0));
    is("first walk: fifty pages read, not prepared, claim kept, moved back", [first, asked.length, asked[0], redis.run(["HEXISTS", key, "claim1"]), line(OWNER, walkTime(at, 0))], [0, 50, "0", 1, "moved back"]);
    asked.length = 0;
    const second = await walkAt(walkTime(at, 1));
    is("second walk: goes on at the page where the first stopped", [second, asked.length, asked[0]], [0, 50, "50"]);
    asked.length = 0;
    const third = await walkAt(walkTime(at, 2));
    replaced = [];
    is("third walk: reaches the end, deletes the claim and erases the store", [third, asked[0], asked.at(-1), redis.run(["HEXISTS", key, "claim1"]), line(OWNER, at), (await storeForEmail(OWNER)) === null], [1, "100", "120", 0, "out", true]);
    is("where the scan stopped is not kept once the store is prepared", claimProgress(), []);
  }
  {
    const { at, key } = await claimed();
    const asked: string[] = [];
    pages(key, asked, 70);
    await walkAt(walkTime(at, 0));
    asked.length = 0;
    const second = await walkAt(walkTime(at, 1));
    is("an unreadable page on the second walk: not prepared, moved back", [second, asked.at(-1), line(OWNER, walkTime(at, 1))], [0, "70", "moved back"]);
    asked.length = 0;
    const third = await walkAt(walkTime(at, 2));
    is("... and the third walk reads that page again, losing nothing", [third, asked[0], asked.length], [0, "70", 50]);
    const fourth = await walkAt(walkTime(at, 3));
    replaced = [];
    is("the fourth walk reaches the end and erases the store", [fourth, redis.run(["HEXISTS", key, "claim1"]), line(OWNER, at), claimProgress()], [1, 0, "out", []]);
  }

  part("LOW (Claude 5 on #3660 at 89d44aba5a): a host read to their end on an earlier walk is read again before the store is prepared");
  {
    // OWNER's store has a teammate host; OWNER's own claims take three walks (121 pages), the teammate's one page.
    fresh();
    const TEAM = "teammate-z@example.com";
    await claimHandle(OWNER, "claimsz", "Claims Z", "");
    const store = (await ensureStoreId(OWNER))!;
    if (!(await putMember(store, TEAM, "admin"))) throw new Error("setup: the teammate is not on the team");
    const ownerClaims = claimsKey(hostId(OWNER));
    const teamClaims = claimsKey(hostId(TEAM));
    const start = Date.now() + 86_400_000;
    redis.run(["HSET", ownerClaims, "claim1", `${start}|${start + 1_800_000}|0|${store.sid}`]);
    redis.run(["HSET", teamClaims, "claimA", `${start}|${start + 1_800_000}|0|${store.sid}`]);
    await closeForErasure(OWNER);
    const at = Date.now();
    await markDue(OWNER, at - 1000);
    const asked: string[] = [];
    pages(ownerClaims, asked);
    await walkAt(walkTime(at, 0));
    is("first walk: the teammate's claims read to their end, their claim gone", redis.run(["HEXISTS", teamClaims, "claimA"]), 0);
    // A paid booking on the teammate's calendar for this store, written between two walks.
    redis.run(["HSET", teamClaims, "claimB", `${start + 3_600_000}|${start + 5_400_000}|0|${store.sid}`]);
    await walkAt(walkTime(at, 1));
    const last = await walkAt(walkTime(at, 2));
    replaced = [];
    is("the walk that prepares the store reads that host again: the late claim is gone too", [last, redis.run(["HEXISTS", teamClaims, "claimB"]), claimProgress()], [1, 0, []]);
  }

  part("LEVE (Claude 4 on #3660 at 4ea74ecfc1): two hosts with more claims than a walk reads are re-read once each, never in turn for good");
  {
    fresh();
    const TEAM = "teammate-w@example.com";
    await claimHandle(OWNER, "claimsw", "Claims W", "");
    const store = (await ensureStoreId(OWNER))!;
    if (!(await putMember(store, TEAM, "admin"))) throw new Error("setup: the teammate is not on the team");
    const ownerClaims = claimsKey(hostId(OWNER));
    const teamClaims = claimsKey(hostId(TEAM));
    const start = Date.now() + 86_400_000;
    redis.run(["HSET", ownerClaims, "claim1", `${start}|${start + 1_800_000}|0|${store.sid}`]);
    redis.run(["HSET", teamClaims, "claim1", `${start}|${start + 1_800_000}|0|${store.sid}`]);
    await closeForErasure(OWNER);
    const at = Date.now();
    await markDue(OWNER, at - 1000);
    // Both hosts' claims as more pages than CLAIM_PAGES a walk, ending in different walks (121 and 171 pages): cursor n
    // answers n + 1, the last page the claim. Each reaching its end makes the other, already at its end, read again.
    const paged = (key: string, last: number) => (command: Command) => {
      const cursor = Number(command[2]);
      if (cursor < last) return [String(cursor + 1), []];
      // The last page holds the claim only while it is there, as HSCAN answers.
      const value = redis.run(["HGET", key, "claim1"]);
      return ["0", value === null ? [] : ["claim1", value]];
    };
    replaced = [{ word: "HSCAN", key: ownerClaims, reply: paged(ownerClaims, 120) }, { word: "HSCAN", key: teamClaims, reply: paged(teamClaims, 170) }];
    let prepared = 0;
    let walks = 0;
    while (prepared === 0 && walks < 20) {
      prepared = await walkAt(walkTime(at, walks));
      walks += 1;
    }
    replaced = [];
    is("the store is prepared in a bounded number of walks (each host read through at most twice)", [prepared, walks <= 12], [1, true]);
    is("and both hosts' claims for it are gone", [redis.run(["HEXISTS", ownerClaims, "claim1"]), redis.run(["HEXISTS", teamClaims, "claim1"])], [0, 0]);
  }

  part("LOW: a store in line whose record does not read waits a walk; only nil is gone");
  for (const [what, reply] of [["a string that is not a store", "not a store {"], ["a number", 42], ["a record of another key", null]] as const) {
    fresh();
    const at = await closing(OWNER, "damaged");
    if (reply === null) {
      // The record under the owner's key, but of another store (its own key is another).
      const raw = redis.run(["GET", ownerKey(OWNER)]) as string;
      redis.run(["SET", ownerKey(OWNER), JSON.stringify({ ...JSON.parse(raw), email: "other@example.com" })]);
    } else replaced = [{ word: "GET", key: ownerKey(OWNER), reply }];
    const stores = await walkAt(at);
    replaced = [];
    is(`${what}: not prepared, still in line, moved back a walk`, [stores, line(OWNER, at)], [0, "moved back"]);
  }
  {
    fresh();
    const at = await closing(OWNER, "gone");
    redis.run(["DEL", ownerKey(OWNER)]);
    const stores = await walkAt(at);
    is("control: no record (nil): out of line, nothing prepared", [stores, line(OWNER, at)], [0, "out"]);
  }

  part("LEVE (Claude 1 C3 on #3660 at 0c057f2cb8) and MEDIUM (Codex U on #3660): a join landing between the read past's team read and its removal is never lost, even when a repair write would be refused");
  {
    fresh();
    const S_OWNER = "owner-s@example.com";
    await claimHandle(S_OWNER, "owners", "Owner S", "");
    const s = (await ensureStoreId(S_OWNER))!;
    // S first, then more stale ids than are read: X is not on S's team when the read past reads it.
    redis.run(["SADD", teamIndexKey(X), s.sid]);
    for (let i = 0; i < MEMBER_STORES_READ + 1; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`join${i}`).digest("hex")]);
    let joined = false;
    replaced = [{
      word: "GET",
      key: teamKey(s.sid),
      reply: () => {
        // X joins S right after the read past read S's team (putMember's write; its SADD is a no-op, S is indexed).
        if (!joined) {
          joined = true;
          redis.run(["SET", teamKey(s.sid), JSON.stringify({ members: [{ email: X, role: "admin", joinedAt: new Date().toISOString() }], invites: [] })]);
          redis.run(["SADD", teamIndexKey(X), s.sid]);
          // MEDIUM (Codex U on #3660, U-20261117-0534): a repair write that is refused must not lose the live id.
          rejectBefore = { word: "SADD", key: teamIndexKey(X) };
          return null;
        }
        return redis.run(["GET", teamKey(s.sid)]);
      },
    }];
    const read = await memberStoresExact(X, "f".repeat(32)).then(() => "read", (error: unknown) => (error as Error).name);
    replaced = [];
    rejectBefore = null;
    is("the read past read S's team and stayed unknown", [joined, read], [true, "UnknownReplyError"]);
    is("X is on S's team", (await readTeam(s.sid)).members.some((m) => m.email === X), true);
    is("and S is still in X's index", redis.run(["SISMEMBER", teamIndexKey(X), s.sid]), 1);
  }

  part("MEDIUM (Codex L-20261119-0634, #5010 row 133): a team record changed between the read past's read and its removal keeps the id, whatever shape it has now");
  for (const [label, swapped] of [
    // parseTeam refuses lists that are objects; cjson made them tables the v1 script took for a team without X.
    ["members and invites now JSON objects", JSON.stringify({ members: { 0: { email: X, role: "admin", joinedAt: "" } }, invites: {} })],
    // A valid record that changed (another member added) is not the record read: no progress this time, never a guess.
    ["a valid record that changed, still without X", JSON.stringify({ members: [{ email: "other@example.com", role: "admin", joinedAt: "" }], invites: [] })],
  ] as [string, string][]) {
    fresh();
    const S_OWNER = "owner-shape@example.com";
    await claimHandle(S_OWNER, "ownershape", "Owner Shape", "");
    const s = (await ensureStoreId(S_OWNER))!;
    redis.run(["SET", teamKey(s.sid), JSON.stringify({ members: [], invites: [] })]);
    redis.run(["SADD", teamIndexKey(X), s.sid]);
    for (let i = 0; i < MEMBER_STORES_READ + 1; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`shape${i}`).digest("hex")]);
    let swappedIn = false;
    replaced = [{
      word: "GET",
      key: teamKey(s.sid),
      reply: () => {
        // The read past reads S's team without X; right after, the record changes before the removal's step.
        const read = redis.run(["GET", teamKey(s.sid)]);
        if (!swappedIn) {
          swappedIn = true;
          redis.run(["SET", teamKey(s.sid), swapped]);
        }
        return read;
      },
    }];
    const read = await memberStoresExact(X, "f".repeat(32)).then(() => "read", (error: unknown) => (error as Error).name);
    replaced = [];
    is(`${label}: the read past read S's team and stayed unknown`, [swappedIn, read], [true, "UnknownReplyError"]);
    is(`${label}: S is still in X's index`, redis.run(["SISMEMBER", teamIndexKey(X), s.sid]), 1);
  }
  {
    // Control: the record unchanged since the read is still taken out, as before (the read past makes progress).
    fresh();
    const S_OWNER = "owner-same@example.com";
    await claimHandle(S_OWNER, "ownersame", "Owner Same", "");
    const s = (await ensureStoreId(S_OWNER))!;
    redis.run(["SET", teamKey(s.sid), JSON.stringify({ members: [], invites: [] })]);
    redis.run(["SADD", teamIndexKey(X), s.sid]);
    for (let i = 0; i < MEMBER_STORES_READ + 1; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`same${i}`).digest("hex")]);
    const read = await memberStoresExact(X, "f".repeat(32)).then(() => "read", (error: unknown) => (error as Error).name);
    is("control: an unchanged team without X stays unknown this time", read, "UnknownReplyError");
    is("control: and S leaves X's index, so the next read gets further", redis.run(["SISMEMBER", teamIndexKey(X), s.sid]), 0);
  }

  part("LEVE (Claude 4 on #3660 at 89d44aba5a): an id read past as no store (nil), whose team still lists the person, leaves the index for good");
  {
    fresh();
    // A deleted store whose team drop failed (app/api/store/stores/route.ts drops it with .catch): its team still lists
    // X, its id stays in X's index, and no store is kept under it. Ahead of more ids than are read.
    const gone = "a".repeat(32);
    redis.run(["SET", teamKey(gone), JSON.stringify({ members: [{ email: X, role: "admin", joinedAt: new Date().toISOString() }], invites: [] })]);
    redis.run(["SADD", teamIndexKey(X), gone]);
    for (let i = 0; i < MEMBER_STORES_READ; i += 1) redis.run(["SADD", teamIndexKey(X), createHash("md5").update(`gone${i}`).digest("hex")]);
    const before = Number(redis.run(["SCARD", teamIndexKey(X)]));
    const read = await memberStoresExact(X, "f".repeat(32)).then(() => "read", (error: unknown) => (error as Error).name);
    const after = Number(redis.run(["SCARD", teamIndexKey(X)]));
    is("the read past stays unknown this time", read, "UnknownReplyError");
    is("and every id it read leaves the index, the dead store's included: the next read gets further", before - after >= MEMBER_STORES_READ - 1, true);
    is("the dead store's id is out of the index, not put back", redis.run(["SISMEMBER", teamIndexKey(X), gone]), 0);
  }

  part("LEVE (Claude 1 C3 on #3660 at 0c057f2cb8): an entry kept only for an undecided calendar keeps no more of the store than that");
  {
    fresh();
    const at = await closing(OWNER, "slimentry");
    replaced = [{ word: "SMEMBERS", key: teamIndexKey(OWNER), reply: ["not-a-confirmed-store-id"] }];
    for (let k = 0; k <= 2; k += 1) await walkAt(walkTime(at, k));
    replaced = [];
    const entry = JSON.parse(String(redis.run(["HGET", BATCH_KEY, OWNER]) ?? "{}")) as Record<string, unknown>;
    is("still to decide: the entry stays, with its calendars", [batchLeft(), entry.calendars], [1, [OWNER]]);
    is("it no longer keeps the owner's address, the store's name, handles, marks or stats id", [entry.email ?? "", entry.name ?? "", entry.handle ?? "", entry.handles ?? [], entry.marks ?? [], entry.statsId ?? null], ["", "", "", [], [], null]);
    // Healthy again: the calendar is decided and the entry leaves.
    await walkAt(walkTime(at, 3));
    is("once known, the calendar goes and the entry leaves the batch", [calendarKept(OWNER), batchLeft()], [[0, 0, 0, 0], 0]);
  }

  part("Its cost: each run that reads an undecided host again is counted (tests/plan-cost-registry.ts)");
  is("a run deciding the hosts again costs less than one preparation", DECIDE_CALENDARS_COMMANDS > 0 && DECIDE_CALENDARS_COMMANDS < PREPARE_COMMANDS, true);
  is("each read past drops at least all it read but the closing store, so an index is decided in a bounded number of reads", [decideCalendarRuns(MEMBER_STORES_READ), decideCalendarRuns(MEMBER_STORES_READ + 1), decideCalendarRuns(2 * MEMBER_STORES_READ - 1), decideCalendarRuns(2 * MEMBER_STORES_READ)], [1, 2, 2, 3]);
  {
    // #5010 row 133: the read past sends back each team record it read, so the wire bytes a stale id adds are its team
    // record at its largest, the registry's cap for nl:team:, never less.
    const parts = FAMILIES["nl:team:@lib/team.ts"].parts ?? [];
    const cap = Math.max(...TIERS.flatMap((tier) => parts.map((part) => ("capped" in part ? part.capped(tier) : 0))));
    is("a stale id's wire bytes are its team record at the registry's cap", [cap > 0, STALE_ID_WIRE_BYTES >= cap], [true, true]);
    // The read past sends every team record it read back in one EVAL (TEAM_INDEX_OFF_TEAM v2): at MEMBER_STORES_READ
    // records at the cap it stays under Upstash's 1 MB a request, the bound STRICT_FENCED_CAS_MAX_BYTES keeps too
    // (Claude 1's NIT on #5175), so a larger team or read is seen here before an EVAL past it fails out of sight.
    is("the read past's one EVAL, every record at its cap, stays under 1 MB a request", MEMBER_STORES_READ * STALE_ID_WIRE_BYTES < 1_000_000, true);
  }
  is("a stale id's share of a read past is counted, for each of a closing store's team places", STALE_ID_COMMANDS > 0 && STALE_ID_COMMANDS * (MEMBER_STORES_READ - 1) >= DECIDE_CALENDARS_COMMANDS / (1 + MAX_TEAM), true);

  done();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
