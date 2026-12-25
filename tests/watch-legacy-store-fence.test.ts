/**
 * Claude 6's MEDIUM on #4888 @fbcd645745 (7035339160): the video meter's erasure fence keyed on the store's id key
 * (storeIdCommand(sid)), and a live store kept from before ids (sid "") has none, so its reads were refused as if the
 * store were erased: measure() gave 0 where main gave 600, the folder left the due list, and its hours cap never saw
 * the watching. A store with no id is fenced on its owner record (ownerKey(ref)), as lib/store-live-cache.ts does;
 * once that record is gone (erasure), nothing is written. Synthetic store and video service; MemoryRedis.
 */
import { folderOwnerKey, rememberFolderOwner } from "@/lib/delivery";
import { allowanceWindow, calendarWindow } from "@/lib/allowance-window";
import { ERASING_KEY, claimHandle, ensureStoreId, erasingField, moveAccount, ownerKey, setSubscription, storeFolder, storeForEmail, storeIdCommand, storeRef } from "@/lib/store";
import { STREAM_API_ORIGIN } from "@/lib/stream-rules";
import { measure } from "@/lib/watch";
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
  const answering = async (change: () => void) => {
    const service = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const response = await service(input, init);
      change();
      return response;
    }) as typeof fetch;
    const result = await measure(folder, now);
    globalThis.fetch = service;
    return result;
  };
  const secs = `nl:watch:sec:${folder}:${month}`;
  redis.run(["DEL", last, secs]);
  is("made again under the same address", [await answering(() => redis.run(["SET", owner, JSON.stringify({ ...JSON.parse(saved), statsId: "another" })])), redis.run(["EXISTS", secs])], [0, 0]);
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

  part("That address's store was erased instead: nothing is written again");
  redis.run(["DEL", calendar, `nl:watch:last:${left}`]);
  const mark = await erasingField(before);
  redis.run(["HSET", ERASING_KEY, mark, String(now)]);
  is("while its data is being deleted", [await measure(left, now), redis.run(["EXISTS", calendar])], [0, 0]);
  redis.run(["HDEL", ERASING_KEY, mark]);
  const service = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const response = await service(input, init);
    redis.run(["DEL", folderOwnerKey(left)]);
    return response;
  }) as typeof fetch;
  is("once the folder's note has gone, while the service was answering", [await measure(left, now), redis.run(["EXISTS", calendar])], [0, 0]);
  globalThis.fetch = service;
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
