/**
 * Playback held for a lesson's player token, against a real Redis (tests/watch-hold-journey.ts): the three scripts of
 * lib/watch.ts as they are, where the stand-in of npm test answers in their place.
 */
import { redisPipeline } from "@/lib/redis";
import { measure, measureDue } from "@/lib/watch";
import { rememberFolderOwner } from "@/lib/delivery";
import { claimHandle, ensureStatsId, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { paidPeriod } from "../billing-period-fixture";
import { videoReadingBytes, videoReadingCommands } from "../plan-cost-registry";
import { COLLECTION, type Command, DUE, FOLDER, HOUR, LIMIT, START, VIDEO, fresh, hold, runWatchHold, service, serviceAnswer, setKeys } from "../watch-hold-journey";
import { check, finish } from "./check";

setKeys();
const redis = String(process.env.UPSTASH_REDIS_REST_URL);
const real = globalThis.fetch;
/** The bytes that went to the database and came back. */
let moved = 0;
let waiting: { picks: (command: Command) => boolean; work: () => Promise<void> } | null = null;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (String(input instanceof Request ? input.url : input).startsWith(redis)) {
    if (waiting?.picks((JSON.parse(String(init?.body)) as Command[])[0])) {
      const { work } = waiting;
      waiting = null;
      await work();
    }
    const reply = await real(input as string, init);
    const text = await reply.text();
    moved += Buffer.byteLength(String(init?.body)) + Buffer.byteLength(text);
    return new Response(text, { status: reply.status, headers: reply.headers });
  }
  const answer = serviceAnswer(input);
  if (!answer) throw new Error("no network in this check");
  return answer;
}) as typeof fetch;

async function main(): Promise<void> {
  await runWatchHold({
    is: check,
    part: (name) => console.log(name),
    run: redisPipeline,
    before: (picks, work) => void (waiting = { picks, work }),
  });

  // Every command the database ran, a script's own among them, as a database service bills them.
  const calls = async () => [...String((await redisPipeline([["INFO", "commandstats"]]))[0]).matchAll(/cmdstat_(?!info)[^:]+:calls=([0-9]+)/g)].reduce((sum, [, n]) => sum + Number(n), 0);
  const counted = async (work: () => Promise<unknown>) => {
    const was = await calls();
    await work();
    return (await calls()) - was;
  };
  await fresh({ run: redisPipeline }, LIMIT);
  await hold(300, VIDEO);
  service.videos[VIDEO] = 100;
  // A reading's own 8, and the 10 of WATCH_READ past them; 2 when there is nothing new, and its EVAL and
  // ZREMRANGEBYSCORE. A store that leaves: 5, those 2, WATCH_LEAVE's 3.
  const whole = await counted(() => measure(FOLDER, START + 1000));
  const nothing = await counted(() => measure(FOLDER, START + 2000));
  check("a reading that adds and counts a preview, and one with nothing new", [whole, nothing], [8 + 10, 2 + 2]);
  await redisPipeline([["DEL", `nl:watch:opened:${FOLDER}`, `nl:watch:hold:${FOLDER}`], ["ZADD", DUE, 0, FOLDER]]);
  check("a store that leaves the line", await counted(() => measureDue(Date.now() + 60_000, START + HOUR * 1000)), 5 + 2 + 3);

  // What tests/plan-cost-registry.ts prices a reading at (videoReadingCommands, videoReadingBytes; GPT-6.1 Terra on
  // #6095), for a store that pays: with one video, and with more of everything than one call takes.
  await claimHandle("video-readings@example.test", "video-readings", "Video readings", "");
  await ensureStatsId("video-readings@example.test");
  await setSubscription("video-readings@example.test", { customerId: "cus_VideoRead00001", subscriptionId: "sub_VideoRead00001", active: true, period: paidPeriod() });
  const store = (await storeForEmail("video-readings@example.test"))!;
  const folder = await storeFolder(storeRef(store));
  await rememberFolderOwner(folder, storeRef(store));
  await redisPipeline([["SET", `nl:stream:col:${folder}`, COLLECTION]]);
  const ids = (from: number, count: number) => Array.from({ length: count }, (_, i) => `${String(from + i).padStart(8, "0")}-3f40-4a5b-8c6d-7e8f9a0b1c2d`);
  const record = Buffer.byteLength(JSON.stringify(store));
  for (const [there, gone, previews] of [[1, 1, 1], [2001, 1001, 1001]]) {
    const now = Date.now();
    service.videos = Object.fromEntries(ids(0, there).map((id) => [id, 100_000]));
    await redisPipeline([
      ["DEL", `nl:watch:last:${folder}`, `nl:watch:hold:${folder}`, `nl:watch:opened:${folder}`],
      ["HSET", `nl:watch:last:${folder}`, ...ids(0, there).flatMap((id) => [id, "10000"]), ...ids(50_000, gone).flatMap((id) => [id, "100000"])],
      ["ZADD", `nl:watch:hold:${folder}`, ...Array.from({ length: previews }, (_, i) => [now - 1, `p:${ids(i, 1)[0]}:${String(i).padStart(12, "0")}:60:0`]).flat()],
      ["ZADD", DUE, 0, folder],
    ]);
    let read: unknown;
    let bytes = 0;
    // The reading's own bytes: what counted() asks of the database, before and after it, is not of the reading.
    const commands = await counted(async () => {
      const at = moved;
      read = await measureDue(Date.now() + 60_000, now);
      bytes = moved - at;
    });
    const most = [videoReadingCommands(there, gone, previews), videoReadingBytes(there + gone, there, gone) + record];
    console.log(`${there} videos, ${gone} gone, ${previews} previews: ${commands} commands of ${most[0]}, ${bytes} bytes of ${most[1]} (the store's record is ${record})`);
    check(`${there} videos read, all of them new: added`, read, { read: 1, seconds: there * 90_000 });
    check("within the commands and the bytes it is priced at", [commands <= most[0], bytes <= most[1]], [true, true]);
  }
  finish();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
