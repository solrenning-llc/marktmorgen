/**
 * What a member does while their own deletion from a community runs is not kept (#6056). Their like, the mark of when they
 * last looked at their notices and a course reached at a level were each written after a separate question of whether
 * they were still a member, so one on its way when the deletion finished was there again, for good. Each is written now
 * only while their record is there, in the same step, and their trace is deleted once the record is gone.
 *
 * The real functions and the real deletion on the stand-in Redis; the like's script itself runs on a real one in
 * scripts/test_community_like_press_redis.py. Every person here is synthetic, and nothing outside is reached.
 */
import { CREATOR, memberKey, pressLike, touchMember } from "@/lib/community";
import { forgetCommunityPerson } from "@/lib/community-erasure";
import { markSeen } from "@/lib/community-notify";
import { earnedCourses } from "@/lib/community-points";
import { courseStandingFor } from "@/lib/learn";
import { type Store, claimHandle } from "@/lib/store";
import { dataUsed } from "@/lib/store-data";
import { ROOM } from "./data-room";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Batch = (string | number)[][];
const ID = "d".repeat(32);
const POST = "p1";
const ANA = "ana.press@example.com";
const ana = memberKey(ANA);
const ben = memberKey("ben.press@example.com");
const MEMBERS = `nl:cm:${ID}:m`;
const COURSE = "course0001";
const own = () => redis.keys().filter((key) => key.includes(ana));
const real = redis.pipeline.bind(redis);
let at: { step: (batch: Batch) => boolean; act: () => Promise<unknown> } | null = null;
redis.pipeline = (async (batch: Batch) => {
  if (!at || !at.step(batch)) return real(batch);
  const now = at;
  at = null;
  await now.act();
  return real(batch);
}) as typeof redis.pipeline;

const names = (text: string) => (batch: Batch) => batch.some((c) => !["GET", "HGET", "HGETALL", "SISMEMBER"].includes(String(c[0])) && c.some((part) => String(part) === text));
const likes = `nl:cm:${ID}:l:${POST}`;
const seen = `nl:cm:${ID}:nt:s:${ana}`;
const unlocked = `nl:cm:${ID}:unl:${ana}`;
const erase = () => forgetCommunityPerson(ID, ana, ANA, [], ROOM);
const like = (who = ana, recorded = true) => pressLike(ID, POST, null, who, ben, ROOM, ROOM, recorded);
const liked = (who = ana) => redis.run(["SISMEMBER", likes, who]);
const used = async () => (await dataUsed(ROOM))?.used ?? 0;

async function world(): Promise<void> {
  if (at) throw new Error("the moment never came, so nothing was tested");
  redis.clear();
  await touchMember(ID, ANA, null, ROOM);
  await touchMember(ID, "ben.press@example.com", null, ROOM);
  redis.run(["SET", `nl:cm:${ID}:rw`, JSON.stringify([{ level: 2, product: COURSE }])]);
  redis.run(["ZADD", `nl:cm:${ID}:pts`, "1000", ana]);
}
const earned = (strict = false) => earnedCourses(ID, ana, Date.now(), true, ROOM, strict).then((all) => [...all.keys()], (error: Error) => error.constructor.name);

async function main(): Promise<void> {
  part("Each on its way when the member's deletion finishes");
  const doing: [string, string, () => Promise<unknown>, unknown][] = [
    ["their like", likes, like, null],
    ["the mark of when they last looked", seen, () => markSeen(ID, ana, ROOM), undefined],
    ["a course reached at a level", unlocked, earned, []],
  ];
  for (const [name, key, act, answer] of doing) {
    await world();
    await act();
    is(`control: ${name} is kept while they are a member`, redis.keys().includes(key), true);
    await world();
    await erase();
    const after = await used();
    await world();
    at = { step: names(key), act: erase };
    is(`${name}: answered as not kept`, await act(), answer);
    is(`${name}: nothing of theirs is left, and no room is taken`, [own(), liked(), await used()], [[], 0, after]);
  }

  part("Each done while the deletion runs, before their record goes");
  await world();
  await like();
  at = { step: (batch) => batch.some((c) => c[0] === "EVAL" && c.includes(MEMBERS) && !/order-write|like-press/.test(String(c[1]))), act: async () => { await like(); await like(); await markSeen(ID, ana, ROOM); await earned(); } };
  await erase();
  is("none of their keys is left", own(), []);

  part("The other cases stay as they were");
  await world();
  await markSeen(ID, CREATOR, ROOM);
  is("the creator, who has no record, keeps their mark and their like", [redis.keys().includes(`nl:cm:${ID}:nt:s:${CREATOR}`), await like(CREATOR, false), liked(CREATOR)], [true, true, 1]);
  is("a member's second press takes the like back", [await like(), await like(), liked()], [true, false, 0]);
  await like();
  at = { step: names(likes), act: async () => redis.run(["HDEL", MEMBERS, ana]) };
  is("a like taken back by a member whose record is gone is taken back", [await like(), liked()], [false, 0]);
  await world();
  await markSeen(ID, memberKey("nobody@example.com"), ROOM);
  is("somebody with no record is given no mark", redis.keys().some((key) => key.includes(":nt:s:")), false);

  part("A member's record that changes in between");
  let renamed = 0;
  const touch = async () => redis.run(["HSET", MEMBERS, ana, JSON.stringify({ ...JSON.parse(String(redis.run(["HGET", MEMBERS, ana]))), n: `Ana ${(renamed += 1)}` })]);
  await world();
  at = { step: names(unlocked), act: touch };
  is("the course is not handed over in that read", await earned(), []);
  is("and is at the next one", await earned(), [COURSE]);
  await world();
  at = { step: names(unlocked), act: touch };
  is("a caller that waits on an unknown answer waits", await earned(true), "UnknownReplyError");
  // Whether a certificate is withdrawn after a refund is decided on this (lib/certificate-refunds.ts).
  const claimed = await claimHandle("own-press-owner@example.com", "ownpress", "Own Press", "");
  if (!claimed.ok) throw new Error("no store");
  const shop = { ...claimed.store, community: { id: ID, on: true } } as unknown as Store;
  const standing = () => courseStandingFor(shop, ANA, COURSE).catch((error: Error) => error.constructor.name);
  await world();
  // Read twice there: with their other courses, which only logs, and by itself.
  const always = { step: names(unlocked), act: async () => { await touch(); at = always; } };
  at = always;
  is("whether they hold the course is unknown then, never that they do not", await standing(), "UnknownReplyError");
  at = null;
  is("and they do at the next read", await standing(), "open");
  if (at) throw new Error("the moment never came, so nothing was tested");
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
