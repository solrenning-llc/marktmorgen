/**
 * A notice or a point on its way while its person is deleted from a community is not kept (Codex V, #4788, #4789). A
 * notice was written on the answer to who was still in, read before it: with the deletion finished in between, their
 * list was there again, with who did what and their words. And their notices and points were deleted before their
 * record, so one given between the two stayed for good. Now a notice is written only while the record is there, in
 * one step (as a like's point already is), and both are deleted once the record is gone.
 *
 * The real functions and the real deletion on the stand-in Redis; the script itself runs on a real one in
 * scripts/test_community_notice_file_redis.py. Every person here is synthetic, and nothing outside is reached.
 */
import { createECDH, randomBytes } from "node:crypto";
import { CREATOR, memberKey, pressLike, touchMember } from "@/lib/community";
import { rememberDevice } from "@/lib/community-push";
import { forgetCommunityPerson } from "@/lib/community-erasure";
import { FILE_NOTICES, MAX_NOTICES, NOTICE_BYTES, markSeen, noticesFor, tell } from "@/lib/community-notify";
import { pointsOf } from "@/lib/community-points";
import { dataUsed } from "@/lib/store-data";
import { ROOM } from "./data-room";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

declare const require: (id: string) => { lookup: (host: string) => Promise<unknown> };
/** Every push service looked up, one a phone told: nothing leaves this test. */
let phones = 0;
require("node:dns/promises").lookup = async () => {
  phones += 1;
  throw new Error("stand-in: nothing leaves this test");
};
const device = () => {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { endpoint: `https://fcm.googleapis.com/fcm/send/gone-${randomBytes(6).toString("hex")}`, keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
};

type Batch = (string | number)[][];
const ID = "c".repeat(32);
const POST = "p1";
const ANA = "ana.gone@example.com";
const BEN = "ben.stays@example.com";
const ana = memberKey(ANA);
const ben = memberKey(BEN);
const MEMBERS = `nl:cm:${ID}:m`;
const list = (who: string) => `nl:cm:${ID}:nt:${who}`;
const real = redis.pipeline.bind(redis);
let at: { step: (batch: Batch) => boolean; act: () => Promise<unknown>; reply?: unknown } | null = null;
redis.pipeline = (async (batch: Batch) => {
  if (!at || !at.step(batch)) return real(batch);
  const now = at;
  at = null;
  await now.act();
  return "reply" in now ? [now.reply] : real(batch);
}) as typeof redis.pipeline;

const files = (batch: Batch) => batch.some((c) => c[0] === "ZADD" && String(c[1]).startsWith(`nl:cm:${ID}:nt:`)) || batch.some((c) => c[0] === "EVAL" && String(c[1]).includes("community-notice-file:"));
/** The step that deletes a member's own record. */
const record = (batch: Batch) => batch.some((c) => !["HGET", "HMGET"].includes(String(c[0])) && c.includes(MEMBERS) && c.includes(ana) && !/community-(still-in|notice-file|like-press):/.test(String(c[1])));
const STORE = { ...ROOM, suspended: "" };
const notify = (to: string[]) => tell(ID, to, { kind: "reply", post: POST, comment: "", by: "b".repeat(32), words: "What Ben wrote" }, STORE, { handle: "harbor", who: "Ben" });
const like = () => pressLike(ID, POST, null, ben, ana, ROOM, ROOM);
const erase = () => forgetCommunityPerson(ID, ana, ANA, [], ROOM);
const rows = async (who: string) => (await noticesFor(ID, who)).notices.length;
const points = async () => (await pointsOf(ID, [ana])).get(ana);
const used = async () => (await dataUsed(ROOM))?.used;
const keysOf = (who: string) => redis.keys().filter((key) => key === list(who));

async function world(): Promise<void> {
  if (at) throw new Error("the moment never came, so nothing was tested");
  redis.clear();
  await touchMember(ID, ANA, null, ROOM);
  await touchMember(ID, BEN, null, ROOM);
  for (const who of [ana, ben]) if ((await rememberDevice(ID, who, device(), ROOM)) !== "added") throw new Error("no device");
  phones = 0;
}

async function main(): Promise<void> {
  let logged = 0;
  console.error = () => {
    logged += 1;
  };
  part("A notice already past its question of who is in, when its person's deletion finishes");
  await world();
  let before: number | undefined;
  at = { step: files, act: async () => { await erase(); before = await used(); } };
  await notify([ana, ben, CREATOR]);
  is("nothing is kept for them", [await rows(ana), keysOf(ana).length], [0, 0]);
  is("control: somebody still in and the creator get theirs", [await rows(ben), await rows(CREATOR)], [1, 1]);
  is("the room taken for it is given back", (await used())! - before!, -NOTICE_BYTES);

  part("The page of notices, read as theirs before the deletion, marks them as looked at after it");
  await world();
  const looked = `nl:cm:${ID}:nt:s:${ana}`;
  await markSeen(ID, ana, ROOM);
  is("control: a member's look is kept", redis.run(["EXISTS", looked]), 1);
  is("control: and the creator's", (await markSeen(ID, CREATOR, ROOM), redis.run(["EXISTS", `nl:cm:${ID}:nt:s:${CREATOR}`])), 1);
  const pipelineOf = redis.pipeline;
  const asks = (c: (string | number)[]) => c[0] === "EVAL" && String(c[1]).includes("community-still-in");
  redis.pipeline = (async (commands: (string | number)[][]) => (commands.some(asks) ? ["odd"] : pipelineOf.call(redis, commands))) as typeof redis.pipeline;
  const quiet = console.error;
  let unread = 0;
  console.error = () => { unread += 1; };
  await markSeen(ID, ana, ROOM);
  console.error = quiet;
  redis.pipeline = pipelineOf;
  is("who is in does not read: the mark stays, and the log says so", [redis.run(["EXISTS", looked]), unread], [1, 2]);
  let turns = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some(asks)) turns += 1;
    const replies = await pipelineOf.call(redis, commands);
    // Their deletion, whole, between the first question and the write.
    if (turns === 1 && commands.some(asks)) { turns += 1; await erase(); }
    return replies;
  }) as typeof redis.pipeline;
  await markSeen(ID, ana, ROOM);
  redis.pipeline = pipelineOf;
  is("deleted in between: the one written after it is taken off again", redis.run(["EXISTS", looked]), 0);
  const after = await used();
  await markSeen(ID, ana, ROOM);
  is("somebody not in: nothing is written, and no room taken", [redis.run(["EXISTS", looked]), (await used()) === after], [0, true]);

  part("One taken out by the creator in between is told nothing either");
  await world();
  at = { step: files, act: async () => redis.run(["HSET", MEMBERS, ana, JSON.stringify({ ...JSON.parse(String(redis.run(["HGET", MEMBERS, ana]))), removed: true })]) };
  await notify([ana]);
  is("no notice, and their phone is not told", [await rows(ana), phones], [0, 0]);
  const whole = String(redis.run(["HGET", MEMBERS, ben]));
  for (const odd of [{ k: ana }, { e: null }, { muted: null }, { removed: 0 }, null, "{"]) {
    await world();
    at = { step: files, act: async () => redis.run(["HSET", MEMBERS, ben, typeof odd === "string" ? odd : JSON.stringify(odd && { ...JSON.parse(whole), ...odd })]) };
    await notify([ben]);
    is(`nor one whose record is ${JSON.stringify(odd)} by then`, [await rows(ben), phones], [0, 0]);
  }
  await world();
  redis.run(["HDEL", MEMBERS, ana]);
  const calls = redis.scriptCalls;
  const filed = redis.run(["EVAL", FILE_NOTICES, 4, MEMBERS, list(ana), list(ben), list(CREATOR), 1, "row", MAX_NOTICES, CREATOR, ana, ben, CREATOR]);
  is("the script reads the members once, and makes two calls for each notice kept", [filed, redis.scriptCalls - calls], [[0, 1, 1], 1 + 2 * 2]);
  await world();
  let asked = 0;
  const counted = redis.pipeline;
  redis.pipeline = (async (batch: Batch) => { asked += batch.filter((c) => String(c[1]).includes("community-still-in:")).length; return counted(batch); }) as typeof redis.pipeline;
  await notify([ben]);
  redis.pipeline = counted;
  is("control: somebody still in has their phone told, and is asked about once", [phones, asked], [1, 1]);

  // The notice is not filed, so the script says nothing of who is in: asked again before a phone is told.
  const out = () => redis.run(["HSET", MEMBERS, ana, JSON.stringify({ ...JSON.parse(String(redis.run(["HGET", MEMBERS, ana]))), removed: true })]);
  await world();
  at = { step: files, act: async () => out(), reply: null };
  await notify([ana]);
  is("nor when the write's answer is lost", phones, 0);
  await world();
  at = { step: files, act: async () => undefined, reply: null };
  await notify([ben]);
  is("control: with that answer lost, somebody still in has their phone told", phones, 1);
  await world();
  at = { step: (batch) => batch[0]?.[0] === "ZCARD", act: async () => out(), reply: "garbled" };
  await notify([ana]);
  is("nor when the list's size does not read", phones, 0);

  part("A notice and a like given while the deletion runs, before their record goes");
  await world();
  await notify([ana]);
  await like();
  is("control: one notice and one point before", [await rows(ana), await points()], [1, 1]);
  at = { step: record, act: async () => { await notify([ana]); await like(); await like(); } };
  await erase();
  is("neither is left once the deletion is done", [await rows(ana), keysOf(ana).length, await points()], [0, 0, 0]);
  await notify([ana]);
  await like();
  is("nor given afterward", [await rows(ana), await points()], [0, 0]);

  part("A deletion whose last steps fail is not said to be done, and its retry finishes it");
  await world();
  await notify([ana]);
  await like();
  at = { step: (batch) => batch.some((c) => c[0] === "DEL" && c.includes(list(ana))), act: async () => undefined, reply: null };
  is("not said to be done", await erase().then(() => "done", () => "threw"), "threw");
  is("control: the notice is still there", await rows(ana), 1);
  is("the retry finishes it", await erase().then(async () => [await rows(ana), await points()]), [0, 0]);

  part("The write's answer in a shape it cannot give");
  for (const reply of [null, 1, [], [1, 1], ["1"], [2], [null]]) {
    await world();
    let taken: number | undefined;
    logged = 0;
    at = { step: files, act: async () => { taken = await used(); }, reply };
    await notify([ana]);
    is(`${JSON.stringify(reply)}: the room stays taken, and the log says so`, [(await used()) === taken, logged > 0], [true, true]);
  }

  part("A list keeps its newest");
  const full = () => redis.run(["ZADD", list(ana), ...Array.from({ length: MAX_NOTICES }, (_, i) => [String(i + 1), `old${i}`]).flat()]);
  await world();
  full();
  at = { step: files, act: async () => { redis.run(["HDEL", MEMBERS, ana]); before = await used(); } };
  await notify([ana, ben]);
  is("one gone whose list was full gives back no room: none was taken for it", (await used()) === before, true);
  await world();
  full();
  before = await used();
  await notify([ana]);
  is("as many as before, the oldest gone, no room taken", [redis.run(["ZCARD", list(ana)]), redis.run(["ZSCORE", list(ana), "old0"]), (await used()) === before], [MAX_NOTICES, null, true]);
  is("control: the script names itself", FILE_NOTICES.startsWith("-- marktmorgen:community-notice-file:v1\n"), true);
  if (at) throw new Error("the moment never came, so nothing was tested");
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
