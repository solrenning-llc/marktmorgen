/**
 * What a member says or does in a community while their own deletion from it runs is not kept (#6058): a private
 * message, a line in the room, joining a challenge, checking in and a device for notifications. Each was written after
 * a separate question of whether they were a member, so one on its way when the deletion finished was there again, for
 * good. Each is written now only while their record is there, in the same step (lib/community-member-write.ts), and
 * the deletion takes them once the record is gone.
 *
 * The real functions and the real deletion on the stand-in Redis; the script itself runs on a real one in
 * scripts/test_community_member_write_redis.py. Every person here is synthetic, and nothing outside is reached.
 */
import { createECDH, randomBytes } from "node:crypto";
import { CREATOR, type CommunityConfig, memberKey, touchMember } from "@/lib/community";
import { welcome } from "@/lib/community-access";
import { type Challenge, checkIn, joinChallenge } from "@/lib/community-challenges";
import { parseChatSetting, say } from "@/lib/community-chat";
import { accept, decline, parseDmSetting, send, thread } from "@/lib/community-dm";
import { forgetCommunityPerson } from "@/lib/community-erasure";
import { MEMBER_WRITE, memberWrite } from "@/lib/community-member-write";
import { rememberDevice } from "@/lib/community-push";
import { dataUsed } from "@/lib/store-data";
import { ROOM } from "./data-room";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Batch = (string | number)[][];
const DAY = 86_400_000;
const ID = "e".repeat(32);
const ANA = "ana.words@example.com";
const BEN = "ben.words@example.com";
const ana = memberKey(ANA);
const ben = memberKey(BEN);
const start = Math.floor(Date.now() / DAY) * DAY - DAY;
const RUN: Challenge = { id: "0123456789ab", title: "Seven days", about: "", task: "Draw", start, end: start + 7 * DAY, at: Math.floor(start / 1000) };
const DM = parseDmSetting({ on: true, between: true, ask: true });
const CHAT = parseChatSetting({ on: true });
// A browser's subscription: its key a real point on P-256 (lib/web-push.ts reads it).
const key = createECDH("prime256v1");
key.generateKeys();
const device = { endpoint: "https://fcm.googleapis.com/fcm/send/device-1", keys: { p256dh: key.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };

const real = redis.pipeline.bind(redis);
const writes = (batch: Batch) => batch.some((c) => c[0] === "EVAL" && (String(c[1]).startsWith("-- marktmorgen:community-member-write:") || c.includes(`nl:cm:${ID}:wel`)));
let act: (() => Promise<unknown>) | null = null;
/** Lets this many of these writes go first. */
let first = 0;
redis.pipeline = (async (batch: Batch) => {
  if (!act || !writes(batch) || first-- > 0) return real(batch);
  const now = act;
  act = null;
  await now();
  return real(batch);
}) as typeof redis.pipeline;

async function world(): Promise<void> {
  if ((act as unknown) !== null) throw new Error("the moment never came, so nothing was tested");
  redis.clear();
  await touchMember(ID, ANA, null, ROOM);
  await touchMember(ID, BEN, null, ROOM);
  // The challenge is one the community keeps.
  redis.run(["ZADD", `nl:cm:${ID}:chs`, RUN.end, RUN.id]);
}
const erase = () => forgetCommunityPerson(ID, ana, ANA, [], ROOM);
const everything = () => redis.keys().map((key) => [key, ["GET", "HGETALL", "LRANGE", "ZRANGE", "SMEMBERS"].map((read) => {
  try {
    return JSON.stringify(redis.run(/RANGE/.test(read) ? [read, key, 0, -1] : [read, key]));
  } catch {
    return "";
  }
}).join(" ")]);
const naming = () => everything().filter(([key, text]) => `${key} ${text}`.includes(ana)).map(([key]) => key);
const used = async () => (await dataUsed(ROOM))?.used ?? 0;

const pair = [ana, ben].sort().join(".");
/** A request from Ben to Ana waiting, then what Ana does with it. */
const asked = async (does: () => Promise<unknown>) => {
  await send(ID, DM, ben, ana, "Hello Ana", ROOM);
  return does();
};
const GREETING = { welcome: "Welcome, all of you", dm: DM } as unknown as CommunityConfig;

async function main(): Promise<void> {
  const doing: [string, () => Promise<unknown>, unknown, unknown, number][] = [
    ["a private message of theirs", () => send(ID, DM, ana, ben, "Hello Ben", ROOM), { ok: true, asked: true }, { ok: false, reason: "gone" }, 0],
    ["a private message to them", () => send(ID, DM, ben, ana, "Hello Ana", ROOM), { ok: true, asked: true }, { ok: false, reason: "gone" }, 0],
    ["the creator's message to them", () => send(ID, DM, CREATOR, ana, "Welcome", ROOM), { ok: true, asked: false }, { ok: false, reason: "gone" }, 0],
    ["a line in the room", () => say(ID, CHAT, ana, false, "Hello all", "Ana").then((said) => (said.ok ? "said" : said.reason)), "said", "out", 0],
    ["joining a challenge", () => joinChallenge(ID, RUN, ana, ROOM), "joined", "notmember", 0],
    ["checking in", () => checkIn(ID, RUN, ana, ROOM), "checked", "notmember", 1],
    ["a device for notifications", () => rememberDevice(ID, ana, device, ROOM), "added", "norecord", 0],
    ["accepting a message", () => asked(() => accept(ID, ana, pair)), true, false, 1],
    ["declining one", () => asked(() => decline(ID, ana, pair, ROOM)), true, true, 1],
    ["opening one", () => asked(() => thread(ID, ana, pair).then((read) => read?.messages.length)), 1, 1, 1],
    ["being welcomed", () => welcome(ID, GREETING, ana, ROOM), true, false, 0],
  ];
  part("Each on its way when the member's deletion finishes");
  for (const [name, does, kept, refused, before] of doing) {
    await world();
    const empty = naming().length;
    is(`control: ${name} is kept while they are a member`, [await does(), naming().length > empty], [kept, true]);
    is(`control: and the deletion takes it`, [await erase().then(() => naming())], [[]]);
    await world();
    await erase();
    const after = await used();
    await world();
    act = erase;
    first = before;
    is(`${name}: answered as not kept`, await does(), refused);
    is(`${name}: nothing of theirs is left, and no room is taken`, [naming(), await used()], [[], after]);
  }

  part("Each done while the deletion runs, before their record goes");
  for (const [name, does] of doing) {
    await world();
    const pipeline = redis.pipeline;
    let once = true;
    redis.pipeline = (async (batch: Batch) => {
      // The deletion is about to take their record.
      if (once && batch.some((c) => c[0] === "EVAL" && c.includes(`nl:cm:${ID}:m`) && c.includes(ana) && !/order-write/.test(String(c[1])))) {
        once = false;
        await does();
      }
      return pipeline(batch);
    }) as typeof redis.pipeline;
    await erase();
    redis.pipeline = pipeline;
    is(`${name} is taken too`, [once, naming()], [false, []]);
  }

  part("A message past the most a conversation keeps, refused: the room is as it was");
  await world();
  const fill = async () => {
    await send(ID, DM, ben, ana, "x".repeat(900), ROOM);
    redis.run(["RPUSH", `nl:cm:${ID}:dm:${pair}`, ...Array.from({ length: 499 }, (_, i) => JSON.stringify({ a: ben, text: "y", at: i + 1 }))]);
  };
  await fill();
  const full = await used();
  act = async () => redis.run(["HDEL", `nl:cm:${ID}:m`, ana]);
  is("refused", await send(ID, DM, ben, ana, "z", ROOM), { ok: false, reason: "gone" });
  is("nothing written, and the room the same", [redis.run(["LLEN", `nl:cm:${ID}:dm:${pair}`]), await used()], [500, full]);
  await touchMember(ID, ANA, null, ROOM);
  const again = await used();
  is("control: written, the larger one goes and what it took more comes back", [(await send(ID, DM, ben, ana, "z", ROOM)).ok, redis.run(["LLEN", `nl:cm:${ID}:dm:${pair}`]), (await used()) < again], [true, 500, true]);
  await world();
  await fill();
  await erase();
  const gone = await used();
  await world();
  await fill();
  act = erase;
  is("refused as the whole deletion finishes: no room is left taken", [await send(ID, DM, ben, ana, "z", ROOM), await used()], [{ ok: false, reason: "gone" }, gone]);

  part("A message left by somebody no longer a member");
  await world();
  await asked(async () => redis.run(["HDEL", `nl:cm:${ID}:m`, ben]));
  is("is not accepted", await accept(ID, ana, pair), false);
  is("can be declined: it goes, and nobody is written down", [await decline(ID, ana, pair, ROOM), redis.keys().filter((name) => name.includes(":dm:"))], [true, []]);

  part("The write itself");
  is("control: the script names itself", MEMBER_WRITE.startsWith("-- marktmorgen:community-member-write:v1\n"), true);
  await world();
  is("the creator alone needs no record", await memberWrite(ID, [CREATOR], [["ZADD", "nl:cm:x:t", 1, "a"]]), [1]);
  is("each reply in order", await memberWrite(ID, [ana, ben, ana], [["RPUSH", "nl:cm:x:l", "a"], ["RPUSH", "nl:cm:x:l", "b"], ["LTRIM", "nl:cm:x:l", -1, -1]]), [1, 2, "OK"]);
  is("one of the two gone: null, nothing written", [await memberWrite(ID, [ana, "f".repeat(32)], [["RPUSH", "nl:cm:x:l", "c"]]), redis.run(["LRANGE", "nl:cm:x:l", 0, -1])], [null, ["b"]]);
  is("another command is not written with it", await memberWrite(ID, [ana], [["SET", "nl:cm:x:l", "a"]]).catch((error: Error) => error.message), "not a command a member's words are written with: SET");
  for (const odd of [null, [], [null], [[2]], [[1]], [[1, 1, 1]], [[0, 0]], [[-1]], ["OK"]]) {
    redis.pipeline = (async () => odd) as unknown as typeof redis.pipeline;
    is(`answered ${JSON.stringify(odd)}: unknown`, await memberWrite(ID, [ana], [["RPUSH", "nl:cm:x:l", "c"]]).catch((error: Error) => error.constructor.name), "UnknownReplyError");
  }
  if ((act as unknown) !== null) throw new Error("the moment never came, so nothing was tested");
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
