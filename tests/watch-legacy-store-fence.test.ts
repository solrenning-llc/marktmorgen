/**
 * Claude 6's MEDIUM on #4888 @fbcd645745 (7035339160): the video meter's erasure fence keyed on the store's id key
 * (storeIdCommand(sid)), and a live store kept from before ids (sid "") has none, so its reads were refused as if the
 * store were erased: measure() gave 0 where main gave 600, the folder left the due list, and its hours cap never saw
 * the watching. A store with no id is fenced on its owner record (ownerKey(ref)), as lib/store-live-cache.ts does;
 * once that record is gone (erasure), nothing is written. Synthetic store and video service; MemoryRedis.
 */
import { folderOwnerKey, rememberFolderOwner } from "@/lib/delivery";
import { allowanceWindow, calendarWindow } from "@/lib/allowance-window";
import { BATCH_KEY, queueDeleted } from "@/lib/closed-store-data";
import { ERASING_KEY, claimHandle, createStore, deleteStore, ensureStoreId, erasingField, moveAccount, ownerKey, setSubscription, storeFolder, storeForEmail, storeForId, storeIdCommand, storeRef } from "@/lib/store";
import { STREAM_API_ORIGIN } from "@/lib/stream-rules";
import { WATCH_WRITE_FENCE_EXTRA_COMMANDS, measure } from "@/lib/watch";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const LIBRARY = "4250";
const COLLECTION = "00000000-0000-4000-8000-00000000c050";
const VIDEO = "00000000-0000-4000-8000-000000000050";

async function main(): Promise<void> {
  redis.clear();
  process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
  process.env.BUNNY_STREAM_LIBRARY_ID = LIBRARY;
  process.env.BUNNY_STREAM_API_KEY = "synthetic-watch-legacy-key";
  process.env.BUNNY_STREAM_TOKEN_KEY = "synthetic-watch-legacy-token";

  const email = "watch-legacy@example.com";
  const claimed = await claimHandle(email, "watch-legacy", "Watch legacy", "");
  if (!claimed.ok) throw new Error("synthetic store was not made");
  const ref = storeRef(claimed.store);
  // A paying store, so it has a billing window the video meter counts in.
  const now = Date.now();
  await setSubscription(email, { customerId: "cus_WatchLegacy01", subscriptionId: "sub_WatchLegacy01", active: true, cycle: "month", period: paidPeriod(now) });
  // A store kept from before ids: its record has no sid, and there is no id key.
  const owner = await ownerKey(ref);
  const record = JSON.parse(String(redis.run(["GET", owner]))) as Record<string, unknown>;
  const oldId = storeIdCommand(String(record.sid ?? ""))[1];
  delete record.sid;
  redis.run(["SET", owner, JSON.stringify(record)]);
  redis.run(["DEL", oldId]);
  const legacy = await storeForEmail(email);
  if (!legacy || legacy.sid !== "") throw new Error("setup: the store did not read back without an id");

  const folder = await storeFolder(ref);
  await rememberFolderOwner(folder, ref);
  await redis.pipeline([["SET", `nl:stream:col:${folder}`, COLLECTION]]);
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.origin !== STREAM_API_ORIGIN || url.pathname !== `/library/${LIBRARY}/videos` || (init?.method ?? "GET") !== "GET") {
      return new Response("{}", { status: 404 });
    }
    return Response.json({ totalItems: 1, currentPage: 1, itemsPerPage: 1000, items: [{ guid: VIDEO, collectionId: COLLECTION, totalWatchTime: 600 }] });
  }) as typeof fetch;

  const month = allowanceWindow(legacy, now)?.id;
  if (!month) throw new Error("setup: the paying store has no billing window");

  part("A live store from before ids has its watching measured, as on main");
  is("the read counts the 600 seconds watched", await measure(folder, now), 600);
  is("the month's seconds are written", Number(redis.run(["GET", `nl:watch:sec:${folder}:${month}`])), 600);

  part("What a read writes, in one step: the totals as they were given, and videos that are gone forgotten");
  const last = `nl:watch:last:${folder}`;
  is("the video's total is kept", redis.run(["HGETALL", last]), [VIDEO, "600"]);
  const GONE = 2_500;
  for (let i = 0; i < GONE; i += 500) {
    redis.run(["HSET", last, ...Array.from({ length: 500 }, (_, n) => [`00000000-0000-4000-9000-${String(i + n).padStart(12, "0")}`, "60"]).flat()]);
  }
  let longest = 0;
  const inner = redis.run.bind(redis);
  redis.run = ((command: (string | number)[]) => {
    if (command[0] === "HDEL") longest = Math.max(longest, command.length - 2);
    return inner(command);
  }) as typeof redis.run;
  const calls = redis.scriptCalls;
  is("nothing new was watched", await measure(folder, now), 0);
  redis.run = inner;
  is("every video that is gone is forgotten, the one there is kept", redis.run(["HGETALL", last]), [VIDEO, "600"]);
  is("never more than a thousand in one call (Redis's Lua hands one about 8,000)", longest, 1_000);
  is("the two looks at the store and three calls are what a script is billed for", redis.scriptCalls - calls, 5);

  part("A folder that says whose it is, while that store does not read: unknown, never a store of nobody's");
  const saved = String(redis.run(["GET", owner]));
  redis.run(["SET", owner, "{"]);
  is("nothing is counted, and it is read again soon", await measure(folder, now), null);
  redis.run(["SET", owner, saved]);

  part("Its record is another store's by the time the service answers: nothing is written for it");
  /** What happens while the video service answers. */
  const answering = async (change: () => void | Promise<void>, of = folder) => {
    const service = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await service(input, init);
      await change();
      return response;
    }) as typeof fetch;
    const result = await measure(of, now);
    globalThis.fetch = service;
    return result;
  };
  const secs = `nl:watch:sec:${folder}:${month}`;
  redis.run(["DEL", last, secs]);
  is("made again under the same address", [await answering(() => { redis.run(["SET", owner, JSON.stringify({ ...JSON.parse(saved), statsId: "another" })]); }), redis.run(["EXISTS", secs])], [0, 0]);
  redis.run(["SET", owner, saved]);
  is("(control) still its own: counted", [await answering(() => {}), redis.run(["GET", secs])], [600, "600"]);

  part("Once its erasure has begun, nothing is written for it");
  redis.run(["DEL", `nl:watch:sec:${folder}:${month}`]);
  redis.run(["DEL", `nl:watch:last:${folder}`]);
  redis.run(["HSET", ERASING_KEY, await erasingField(ref), String(now)]);
  is("an erasing legacy store records no watching", await measure(folder, now + 1), 0);
  is("and no seconds are written", redis.run(["GET", `nl:watch:sec:${folder}:${month}`]), null);

  part("Its owner moved to another sign-in address, and the videos stayed where they were: still counted, as on main");
  const before = "watch-moved@example.com";
  const after = "watch-moved-to@example.com";
  const moving = await claimHandle(before, "watch-moved", "Watch moved", "");
  if (!moving.ok) throw new Error("synthetic store was not made");
  await ensureStoreId(before);
  const left = await storeFolder(before);
  await rememberFolderOwner(left, before);
  await redis.pipeline([["SET", `nl:stream:col:${left}`, COLLECTION]]);
  await moveAccount(before, after);
  is("(control) the store is under the new address, and none under the old one", [(await storeForEmail(after))?.handle, await storeForEmail(before)], ["watch-moved", null]);
  const calendar = `nl:watch:sec:${left}:${calendarWindow(now).id}`;
  is("counted, by the calendar month", [await measure(left, now), redis.run(["GET", calendar])], [600, "600"]);
  is("and once", [await measure(left, now), redis.run(["GET", calendar])], [0, "600"]);

  part("It moves while the video service is answering: read again soon, and then counted");
  const third = "watch-moved-again@example.com";
  const here = await storeFolder(after);
  await rememberFolderOwner(here, after);
  await redis.pipeline([["SET", `nl:stream:col:${here}`, COLLECTION], ["ZADD", "nl:watch:due", now, here]]);
  const hereSecs = `nl:watch:sec:${here}:${calendarWindow(now).id}`;
  is("nothing written, and it is not taken for a deleted store's", [await answering(async () => void (await moveAccount(after, third)), here), redis.run(["EXISTS", hereSecs])], [null, 0]);
  is("(control) the store moved", (await storeForEmail(third))?.handle, "watch-moved");
  is("the next reading counts it", [await measure(here, now), redis.run(["GET", hereSecs])], [600, "600"]);

  part("Another store of the account is deleted: nothing is written until all its data is gone");
  const made = await createStore(third, "watch-spare", "Watch spare", "");
  if (!made.ok) throw new Error("synthetic second store was not made");
  const spare = storeRef(made.store);
  const kept = await storeFolder(spare);
  await rememberFolderOwner(kept, spare);
  await redis.pipeline([["SET", `nl:stream:col:${kept}`, COLLECTION]]);
  const written = () => redis.run(["EXISTS", `nl:watch:sec:${kept}:${calendarWindow(now).id}`]);
  is("deleted while the service was answering: nothing", [await answering(async () => void (await deleteStore(spare, queueDeleted)), kept), written()], [null, 0]);
  is("the store is gone, its walk is waiting, and its folder still says whose it was", [await storeForId(made.store.sid), redis.run(["HEXISTS", BATCH_KEY, spare]), redis.run(["GET", folderOwnerKey(kept)])], [null, 1, spare]);
  is("a later reading writes nothing either, and answers that the store is gone", [await measure(kept, now), written()], [0, 0]);
  is("nor when the walk takes the folder's note while the service answers", [await answering(() => void redis.run(["DEL", folderOwnerKey(kept)]), kept), written()], [null, 0]);
  is("nor once the note has gone, while the walk is not over", [await measure(kept, now), written()], [null, 0]);
  const queue = redis.pipeline.bind(redis);
  redis.pipeline = async (list: (string | number)[][]) => (list[0]?.[0] === "HGETALL" && list[0][1] === BATCH_KEY ? ["?"] : queue(list));
  is("nor when the stores being deleted do not read", [await measure(kept, now), written()], [null, 0]);
  redis.pipeline = queue;
  redis.run(["DEL", BATCH_KEY]);
  is("(control) a folder nobody was ever noted for is counted, as on main", [await measure(kept, now), written()], [600, 1]);

  part("What a reading sends more than with plain writes, for a folder whose owner moved (the dearest)");
  /** Commands as billed: a script is itself and each call it makes. */
  const billed = async (last: string[]) => {
    redis.run(["DEL", `nl:watch:last:${left}`]);
    if (last.length) redis.run(["HSET", `nl:watch:last:${left}`, ...last]);
    let sent = 0;
    const plain = redis.pipeline.bind(redis);
    redis.pipeline = async (list: (string | number)[][]) => {
      const inside = redis.scriptCalls;
      const reply = await plain(list);
      sent += list.length + redis.scriptCalls - inside;
      return reply;
    };
    await measure(left, now);
    redis.pipeline = plain;
    return sent;
  };
  // Main's own: it asked whose the folder was only when something was watched. 9, 2 and 3 commands.
  const extra = [(await billed([VIDEO, "0"])) - 9, (await billed([VIDEO, "600"])) - 2, (await billed([VIDEO, "600", "gone", "5"])) - 3];
  is("something watched, nothing new, and only a video gone", extra, [4, 3, WATCH_WRITE_FENCE_EXTRA_COMMANDS]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
