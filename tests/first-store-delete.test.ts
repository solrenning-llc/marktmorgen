/**
 * An account's first store can be deleted by its owner (#4586). Until 24 December 2026 it could not: the studio said it
 * was "the home of your account", and a store closes on its own only after a plan ends, so a creator who never took a
 * plan had no way to take their store and what it kept about people down.
 *
 * It goes as any other store does, while there is nothing in it to lose, and last: an account with other stores deletes
 * those first. It is kept under its owner's address, which the next store they open is kept under too, so what is still
 * being erased of the one before is told from it by its id. Synthetic data, in-memory Redis and file store.
 */
import { NextRequest } from "next/server";
import { POST as storesRoute } from "@/app/api/store/stores/route";
import { SESSION_COOKIE, openSession, sessionEmail } from "@/lib/auth";
import { BATCH_KEY, WALK_KEY, eraseClosed } from "@/lib/closed-store-data";
import { finishClosed } from "@/lib/plan-closing";
import { FORGET_TRIES, retryStoreForgets } from "@/lib/store-forget-retry";
import { hostCalendarKeys } from "@/lib/host-calendar";
import { hostId } from "@/lib/host-claims";
import { type Store, addProduct, claimHandle, createStore, ensureListId, ensureStatsId, imageFolder, setPhotoId, storeFolder, storeForEmail, storeForId, storeRef } from "@/lib/store";
import { readPhoto, writePhoto } from "@/lib/store-photo";
import { files, state } from "./store-delete-files-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "maker@example.test";
const SITE = "https://marktmorgen.com";
const pipe = redis.pipeline.bind(redis);
const one = async (...command: (string | number)[]) => (await pipe([command]))[0];
const HOUR = 3_600_000;

/** A reply replaced for one kind of command, to stand for one that was lost or garbled. */
let garble: ((command: (string | number)[]) => boolean) | undefined;
redis.pipeline = async (commands: (string | number)[][]) => {
  const replies = await pipe(commands);
  return garble ? replies.map((reply, i) => (garble?.(commands[i]) ? "OK" : reply)) : replies;
};

/** The question whether a store stands under the account's own key (lib/deleted-store-files.ts firstStoreStands). */
const standing = (command: (string | number)[]) => command[0] === "EXISTS" && command.length === 2 && /^nl:store:owner:/.test(String(command[1]));

/** The first store of an account, with a photo, a list with one person on it and its numbers' id. */
async function opened(handle: string): Promise<Store> {
  const claimed = await claimHandle(OWNER, handle, "Maker", "");
  if (!claimed.ok) throw new Error(`no store: ${claimed.reason}`);
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setPhotoId(OWNER, await writePhoto(new Uint8Array([137, 80, 78, 71, 1, 2, 3]), "image/png"));
  const store = (await storeForEmail(OWNER))!;
  await one("HSET", `nl:store:leads:${store.listId}`, "fan@example.test", JSON.stringify({ e: "fan@example.test" }));
  return store;
}

async function press(store: Store, confirm = store.handle): Promise<{ to: string; cookie: string }> {
  const form = new FormData();
  form.set("action", "delete");
  form.set("confirm", confirm);
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const response = await storesRoute(new NextRequest(`${SITE}/api/store/stores`, { method: "POST", headers: { origin: SITE, host: "marktmorgen.com", cookie, "x-nimbus-store": store.sid }, body: form }));
  return { to: new URL(response.headers.get("Location") ?? "/", SITE).searchParams.get("stores") ?? "", cookie };
}

/** Whether anything the store kept by its ids is still there: its photo, and the person on its list. */
const kept = async (store: Store) => [Boolean(await readPhoto(store.photoId!)), await one("EXISTS", `nl:store:leads:${store.listId}`)];
const walk = async (now = Date.now()) => eraseClosed(Date.now() + 20_000, finishClosed, now);
/** The walk's gap taken as passed, so the next one may begin. */
const gapPassed = () => one("HSET", WALK_KEY, "started", 0);

async function main(): Promise<void> {
  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  const quiet = console.error;

  part("an account's only store, empty, is deleted by its owner, and what it kept is erased");
  redis.clear();
  const home = await opened("makerhome");
  const calendar = hostCalendarKeys(hostId(OWNER));
  await one("SET", calendar[0], "{}");
  const picture = `images/${await imageFolder(OWNER)}/link.webp`;
  const upload = `stores/${await storeFolder(OWNER)}/never-attached.zip`;
  files.set(picture, 1);
  files.set(upload, 1);
  is("an address typed wrong deletes nothing", [(await press(home, "makerhom")).to, (await storeForEmail(OWNER))?.sid], ["confirm", home.sid]);
  const pressed = await press(home);
  is("the studio says the account has no store left", pressed.to, "deleted-last");
  is("the store is gone, by its owner's address and by its id", [await storeForEmail(OWNER), await storeForId(home.sid)], [null, null]);
  is("its owner is still logged in", await sessionEmail(pressed.cookie.slice(SESSION_COOKIE.length + 1)), OWNER);
  is("its address is held back, for a while", [String(await one("GET", "nl:store:handle:makerhome")).startsWith("released:"), Number(await one("PTTL", "nl:store:handle:makerhome")) > 0], [true, true]);
  is("its files went with it", [files.has(picture), files.has(upload)], [false, false]);
  const first = await walk();
  is("the next walk takes it and is done", [first.started, first.done, first.finished], [true, true, 1]);
  is("its photo and the person on its list are erased", await kept(home), [false, 0]);
  is("so is its owner's own calendar, which no store of theirs uses any more", await one("EXISTS", ...calendar), 0);
  is("it left the walk's line", await one("HLEN", BATCH_KEY), 0);

  part("an account with other stores deletes them first, and a store with something in it stays");
  redis.clear();
  const kept1 = await opened("makerhome");
  const spare = await createStore(OWNER, "makerspare", "Spare", "");
  if (!spare.ok) throw new Error("no other store");
  is("with another store, the first one stays", [(await press(kept1)).to, (await storeForEmail(OWNER))?.sid], ["others", kept1.sid]);
  is("the other one goes", (await press((await storeForId(spare.store.sid))!)).to, "deleted");
  await addProduct(OWNER, "A guide", "", "9", null);
  is("the first one, now the only one, stays while it has a product", [(await press(kept1)).to, (await storeForEmail(OWNER))?.sid], ["products", kept1.sid]);
  redis.clear();
  const unread = await opened("makerhome");
  console.error = () => {};
  garble = (command) => command[0] === "SMEMBERS" && String(command[1]).startsWith("nl:account:stores:");
  const unsure = await press(unread);
  garble = undefined;
  is("when its owner's other stores cannot be read, nothing is deleted", [unsure.to === "deleted-last", (await storeForEmail(OWNER))?.sid], [false, unread.sid]);
  garble = (command) => command[0] === "HGET" && command[1] === BATCH_KEY;
  const unreadLine = await press(unread);
  garble = undefined;
  console.error = quiet;
  is("nor when the walk's line cannot be read", [unreadLine.to, (await storeForEmail(OWNER))?.sid], ["error", unread.sid]);

  part("a store opened again under the same account before the walk keeps everything of its own");
  redis.clear();
  const before = await opened("makerhome");
  await press(before);
  const after = await opened("makeragain");
  await one("SET", calendar[0], "{}");
  const folder = `nl:store:folder-owner:${await storeFolder(OWNER)}`;
  await one("SET", folder, OWNER);
  is("deleted again too soon, it stays: the walk still needs the first one's entry", [(await press(after)).to, (await storeForEmail(OWNER))?.sid], ["waiting", after.sid]);
  // Past the hour a delete may take to settle: an entry whose own record still stood would be dropped by now.
  const second = await walk(Date.now() + 2 * HOUR);
  is("the walk takes the one deleted", [second.started, second.done, second.finished], [true, true, 1]);
  is("what the one deleted kept is erased", await kept(before), [false, 0]);
  is("the one there now keeps its photo, its list, its folder and its owner's calendar", [await kept(after), await one("EXISTS", folder), await one("EXISTS", calendar[0])], [[true, 1], 1, 1]);
  is("and it is found as before, by its address and by its id", [(await storeForEmail(OWNER))?.handle, (await storeForId(after.sid))?.sid, await one("GET", "nl:store:handle:makeragain")], ["makeragain", after.sid, OWNER]);
  await gapPassed();
  is("once that walk is done, it can be deleted as well", (await press(after)).to, "deleted-last");
  await gapPassed();
  await walk();
  is("and what it kept is erased by the next one", await kept(after), [false, 0]);

  part("files the delete could not reach are deleted later, and never those of a store opened since");
  for (const again of [false, true]) {
    redis.clear();
    files.clear();
    const late = await opened("makerhome");
    files.set(picture, 1);
    files.set(upload, 1);
    state.listFailing = true;
    console.error = () => {};
    is("the store is deleted, its files still there", [(await press(late)).to, files.size], ["deleted-last", 2]);
    is("a round that fails again keeps it in line", (await retryStoreForgets(Date.now() + 10_000)).done, 0);
    state.listFailing = false;
    garble = standing;
    const round = await retryStoreForgets(Date.now() + 10_000);
    garble = undefined;
    is("nor is any deleted while it cannot be told whether a store stands there", [round.done, files.size], [0, 2]);
    console.error = quiet;
    const row = String((await one("HVALS", "nl:forget:q") as string[])[0]);
    is("it waits in the daily line, which never names its owner", [row.includes(await imageFolder(OWNER)), row.includes("@")], [true, false]);
    if (again) {
      await opened("makeragain");
      files.set(`images/${await imageFolder(OWNER)}/new.webp`, 1);
    }
    is("the daily line sees it through", (await retryStoreForgets(Date.now() + 10_000)).done, 1);
    is(again ? "with a store opened since, its folders are left alone" : "with none opened since, the files are gone", files.size, again ? 3 : 0);
  }

  part("a delete that could not tell whether a store was opened since, or that was cut off part way, loses no file");
  redis.clear();
  files.clear();
  const doubted = await opened("makerhome");
  files.set(picture, 1);
  console.error = () => {};
  garble = standing;
  is("nothing is deleted on a guess", [(await press(doubted)).to, files.size], ["deleted-last", 1]);
  garble = undefined;
  is("the daily line deletes it", [(await retryStoreForgets(Date.now() + 10_000)).done, files.size], [1, 0]);
  for (const keysToo of [false, true]) {
    redis.clear();
    files.clear();
    const cut = await opened("makerhome");
    files.set(picture, 1);
    files.set(upload, 1);
    state.cutOff = true;
    await Promise.race([press(cut), new Promise((settle) => setTimeout(settle, 300))]);
    state.cutOff = false;
    is("cut off: the record is gone, a file is left, and nothing is in line yet", [await storeForEmail(OWNER), files.size, await one("HLEN", "nl:forget:q")], [null, 1, 0]);
    garble = keysToo ? (command) => command[0] === "HGETALL" && command[1] === `nl:api:keys:${cut.sid}` : undefined;
    await walk();
    garble = undefined;
    is(keysToo ? "a walk that could not forget its keys puts it in line" : "the walk puts its files in line", await one("HLEN", "nl:forget:q"), 1);
    is("and the line deletes what was left", [(await retryStoreForgets(Date.now() + 10_000)).done, files.size], [1, 0]);
  }
  console.error = quiet;

  part("an entry of the daily line whose place does not read is given up and counted, never said done");
  redis.clear();
  const odd = await opened("makerhome");
  await one("HSET", "nl:forget:q", `${odd.statsId}|${odd.sid}`, JSON.stringify({ tries: 1, first: 1, last: 1, place: { files: "../x", images: "", record: "nl:x" } }));
  console.error = () => {};
  const round = await retryStoreForgets(Date.now() + 10_000);
  console.error = quiet;
  is("given up at once", [round.done, round.gaveUp, JSON.parse(String((await one("HVALS", "nl:forget:kept") as string[])[0])).tries], [0, 1, FORGET_TRIES]);
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
