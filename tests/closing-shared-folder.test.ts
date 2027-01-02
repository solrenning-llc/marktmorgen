/**
 * What a closing store deletes is what was put in its folders while it was at its address. A person's first store
 * keeps its files in folders named from their address, and moving to another address leaves them there: before #6375 a second first store opened at the old address, whose plan ended, emptied those folders and its place
 * at the video service, and the store that had moved, alive and paid for, lost its files.
 *
 * Synthetic stores, in-memory Redis, file store and video service.
 */
import { eraseClosed, markDue } from "@/lib/closed-store-data";
import { IDS_KEY, recountStep } from "@/lib/data-recount";
import { claimHandle, addProduct, createStore, imageFolder, moveAccount, ownerKey, setCommunity, setProductFile, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { communityFolder } from "@/lib/community-image";
import { listFiles } from "@/lib/file-store";
import { removeStored } from "@/lib/plan-closing";
import { dropAllStreams } from "@/lib/stream";
import { streamPath } from "@/lib/stream-rules";
import { closeForErasure } from "./closed-for-erasure";
import { files, written } from "./store-delete-files-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OLD = "maker@example.test";
const NEW = "maker-new@example.test";
const THIRD = "other-maker@example.test";
const DAY = 86_400_000;
const pipe = redis.pipeline.bind(redis);
const one = async (...command: (string | number)[]) => (await pipe([command]))[0];
const video = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const COLLECTION = "11111111-1111-4111-8111-111111111111";
const LESSON = "a".repeat(12);

const real = Date.now;
let clock = 0;
globalThis.Date = class extends Date {
  constructor(...of: unknown[]) {
    super(...((of.length ? of : [real() + clock]) as [number]));
  }
  static now() {
    return real() + clock;
  }
} as DateConstructor;

const put = (path: string, at = Date.now()) => {
  files.set(path, 1);
  written.set(path, at);
};

/** The videos at the service. */
const videos = new Set<string>();
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  // The other file store, which keeps nothing here (its dates have a part of their own below).
  if (url.hostname.endsWith(".r2.cloudflarestorage.com")) return new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
  if (url.hostname !== "video.bunnycdn.com") return new Response("{}", { status: 404 });
  if (init?.method === "DELETE") {
    videos.delete(url.pathname.split("/").at(-1)!);
    return Response.json({});
  }
  return Response.json({ totalItems: videos.size, items: [...videos].map((guid) => ({ guid, collectionId: COLLECTION, totalWatchTime: 1 })) });
}) as typeof fetch;

/** A video put in the folder's place at the service, with what is kept here of it. */
async function film(folder: string, n: number, record: unknown = undefined): Promise<void> {
  videos.add(video(n));
  const kept = record === undefined ? { id: video(n), path: streamPath(folder, LESSON, video(n)), name: "film.mp4", type: "video/mp4", bytes: 1, state: "ready", at: Date.now() } : record;
  if (kept !== null) await one("SET", `nl:stream:v:${video(n)}`, typeof kept === "string" ? kept : JSON.stringify(kept));
}

/** A store that moved away and left its files, and the next first store at the address it left: opened there, or moved there. */
async function shared(moves = false) {
  redis.clear();
  files.clear();
  videos.clear();
  clock = 0;
  const [vault, images] = [await storeFolder(OLD), await imageFolder(OLD)];
  if (moves && !(await claimHandle(THIRD, "nextone", "Next", "")).ok) throw new Error("no other store");
  clock += DAY;
  if (!(await claimHandle(OLD, "firstone", "First", "")).ok) throw new Error("no first store");
  await one("SET", `nl:stream:col:${vault}`, COLLECTION);
  const added = await addProduct(OLD, "Guide", "", "19", null);
  if (!added.ok) throw new Error("no product");
  const guide = `stores/${vault}/${added.product.id}/0123456789abcdef/guide.pdf`;
  put(guide);
  if (!(await setProductFile(OLD, added.product.id, { pathname: guide, name: "guide.pdf", bytes: 1, contentType: "application/pdf", addedAt: "2026-10-01T00:00:00.000Z" })).ok) throw new Error("no file");
  const picture = `images/${images}/first.webp`;
  put(picture);
  await film(vault, 1);
  clock += DAY;
  if (!(await moveAccount(OLD, NEW)).ok) throw new Error("not moved");
  clock += DAY;
  const opened = Date.now();
  if (!(moves ? await moveAccount(THIRD, OLD) : await claimHandle(OLD, "nextone", "Next", "")).ok) throw new Error("no next store");
  clock += DAY;
  const own = [`stores/${vault}/loose/0123456789abcdef/own.pdf`, `images/${images}/own.webp`];
  for (const path of own) put(path);
  // One put there as it came, by a file store whose dates have no fraction of a second.
  const first = Math.floor(opened / 1000) * 1000;
  put(own[0], first);
  await film(vault, 2);
  return { vault, theirs: [guide, picture].sort(), own };
}

async function main(): Promise<void> {
  Object.assign(process.env, { BUNNY_STREAM_LIBRARY_ID: "4242", BUNNY_STREAM_API_KEY: "stand-in-key-that-is-long-enough", BUNNY_STREAM_TOKEN_KEY: "stand-in-token-key-long-enough", R2_ACCOUNT_ID: "a".repeat(32), R2_ACCESS_KEY_ID: "b".repeat(20), R2_SECRET_ACCESS_KEY: "c".repeat(40), R2_BUCKET: "vault-test" });
  const quiet = console.error;

  part("the store that closes takes its own files, and the one that moved keeps its own");
  const { theirs } = await shared();
  // A community's pictures are under the community's own id: they go whatever the time.
  const id = (await setCommunity(OLD, true))?.community?.id;
  if (!id) throw new Error("no community");
  put(`community/${communityFolder(id)}/post.webp`, 1);
  const closed = await removeStored(OLD, undefined, undefined, true);
  is("what was put there before it opened is left, files and videos", [[...files.keys()].sort(), [...videos]], [theirs, [video(1)]]);
  is("it is seen through, and says others' files are there", [closed.clean, closed.others], [true, true]);
  is("the video that is left still plays from its record", [await one("EXISTS", `nl:stream:v:${video(1)}`), await one("EXISTS", `nl:stream:v:${video(2)}`)], [1, 0]);
  is("run again, it is the same", [(await removeStored(OLD, undefined, undefined, true)).clean, files.size, videos.size], [true, 2, 1]);

  part("the other file store, by the date that its list gives");
  const place = "vault/x/";
  const at = Date.now();
  const usual = globalThis.fetch;
  let left = 0;
  const mine = (when: number) => when >= at || ((left += 1), false);
  globalThis.fetch = (async () => new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${[["a.pdf", at - 1], ["b.pdf", at]].map(([name, when]) => `<Contents><Key>${place}${name}</Key><Size>5</Size><LastModified>${new Date(when).toISOString()}</LastModified></Contents>`).join("")}</ListBucketResult>`)) as typeof fetch;
  is("what was there before is left out, and said", [await listFiles(place, 1, mine), left], [[`${place}b.pdf`], 1]);
  is("with no time asked, every file is listed", (await listFiles(place, 1)).length, 2);
  globalThis.fetch = usual;

  part("a store that moves to the address that another one left");
  const moved = await shared(true);
  is("control: it is older than the other's files", Date.parse((await storeForEmail(OLD))!.createdAt) < Math.min(...moved.theirs.map((path) => written.get(path)!)), true);
  const shut = await removeStored(OLD, undefined, undefined, true);
  is("the other's are left", [shut.clean, shut.others, [...files.keys()].sort(), [...videos]], [true, true, moved.theirs, [video(1)]]);

  part("a store that left its address and came back: what it put there both times goes");
  const back = await shared();
  // What was there before both; the next store leaves what it put there, and the first one comes back.
  const elder = `stores/${back.vault}/loose/0123456789abcdef/elder.pdf`;
  put(elder, 1);
  clock += DAY;
  const away = await moveAccount(OLD, THIRD);
  clock += DAY;
  is("control: each one moved", [away.ok, (await moveAccount(NEW, OLD)).ok, (await storeForEmail(OLD))?.handle], [true, true, "firstone"]);
  clock += DAY;
  put(`stores/${back.vault}/loose/0123456789abcdef/after.pdf`);
  await film(back.vault, 3);
  const again = await removeStored(OLD, undefined, undefined, true);
  is("its own are gone, and the others' are left", [again.clean, again.others, [...files.keys()].sort(), [...videos]], [true, true, [...back.own, elder].sort(), [video(2)]]);

  part("a record whose last stay does not read, and the most stays that it keeps");
  const hurt = await shared(true);
  const [whole] = (await pipe([["GET", await ownerKey(OLD)]])) as string[];
  await one("SET", await ownerKey(OLD), JSON.stringify({ ...JSON.parse(whole), stays: [{ at: "x" }] }));
  const all = files.size;
  is("nothing is told to be the store's, and nothing goes", [await removeStored(OLD, undefined, undefined, true), files.size, videos.has(video(1)), hurt.own.every((path) => files.has(path))], [{ files: 0, clean: true, others: true }, all, true, true]);
  const half = await shared();
  const [next] = (await pipe([["GET", await ownerKey(OLD)]])) as string[];
  const opened = Date.parse(JSON.parse(next).createdAt);
  await one("SET", await ownerKey(OLD), JSON.stringify({ ...JSON.parse(next), stays: [{ at: half.vault, from: null, to: opened }, { at: "another", from: opened, to: opened }] }));
  is("a stay that does not say from when counts for no file", [(await removeStored(OLD, undefined, undefined, true)).others, half.theirs.every((path) => files.has(path)), half.own.some((path) => files.has(path))], [true, true, false]);
  redis.clear();
  await claimHandle(OLD, "firstone", "First", "");
  for (let n = 0; n < 21; n += 1) if (!(await moveAccount(n % 2 ? NEW : OLD, n % 2 ? OLD : NEW)).ok) throw new Error("not moved");
  is("21 moves: the last 20 stays", (await storeForEmail(NEW))?.stays?.length, 20);

  part("the store that moved closes in its turn: the records of the one now at its old address stay");
  redis.clear();
  files.clear();
  videos.clear();
  await claimHandle(OLD, "firstone", "First", "");
  if (!(await moveAccount(OLD, NEW)).ok || !(await claimHandle(OLD, "nextone", "Next", "")).ok) throw new Error("no two stores");
  const [there, here] = [await storeFolder(OLD), await storeFolder(NEW)];
  const records = (of: string) => [`nl:stream:col:${of}`, `nl:store:folder-owner:${of}`, `nl:orders:n:${of}:2026-10`, `nl:traffic:n:${of}:2026-10`];
  for (const key of [...records(there), ...records(here)]) await one("SET", key, "1");
  const named: (string | number)[] = [];
  redis.pipeline = async (commands: (string | number)[][]) => {
    for (const c of commands) if (c[0] === "HSET" && c[1] === IDS_KEY) named.push(...c.slice(2));
    return pipe(commands);
  };
  for (let n = 0; n < 20 && !(await recountStep(Date.now() + 30_000)).done; n += 1);
  redis.pipeline = pipe;
  is("the recount of what each store keeps gives neither the old folder", [named.length > 0, named.includes(there)], [true, false]);
  await closeForErasure(NEW, { final: true });
  await markDue(NEW);
  for (let n = 0; n < 10 && !(await eraseClosed(Date.now() + 30_000, async () => {})).done; n += 1);
  const standing = async (of: string) => (await Promise.all(records(of).map((key) => one("EXISTS", key)))).join("");
  is("the closed store and its own records are gone", [await storeForEmail(NEW), await standing(here)], [null, "0000"]);
  is("the other's are all there", [(await storeForEmail(OLD))?.handle, await standing(there)], ["nextone", "1111"]);

  part("a store alone in its folders empties them, and says nothing of others");
  redis.clear();
  files.clear();
  videos.clear();
  const folder = await storeFolder(OLD);
  await claimHandle(OLD, "firstone", "First", "");
  await one("SET", `nl:stream:col:${folder}`, COLLECTION);
  put(`stores/${folder}/loose/0123456789abcdef/own.pdf`);
  await film(folder, 1);
  // Its record went in a run that stopped: no page can play it.
  await film(folder, 2, null);
  is("nothing is left", [await removeStored(OLD, undefined, undefined, true), files.size, videos.size], [{ files: 0, clean: true }, 0, 0]);

  part("a store that shares its folders with nobody, and one whose record does not say when it opened");
  const beside = await createStore(OLD, "besideone", "Beside", "");
  if (!beside.ok) throw new Error("no other store");
  put(`stores/${await storeFolder(storeRef(beside.store))}/old.pdf`, 1);
  is("an account's other store has folders of its own: all of it goes", [await removeStored(storeRef(beside.store)), files.size], [{ files: 0, clean: true }, 0]);
  const [kept] = (await pipe([["GET", await ownerKey(OLD)]])) as string[];
  await one("SET", await ownerKey(OLD), JSON.stringify({ ...JSON.parse(kept), createdAt: undefined }));
  put(`stores/${folder}/old.pdf`, 1);
  is("with no opening written down: as before, all of it goes", [await removeStored(OLD), files.size], [{ files: 0, clean: true }, 0]);

  part("what does not say when it was put there is never taken for the store's");
  console.error = () => {};
  const undated = await shared();
  written.set(undated.own[0], Number.NaN);
  is("a file with no date: not seen through", [(await removeStored(OLD, undefined, undefined, true)).clean, undated.theirs.every((path) => files.has(path))], [false, true]);
  for (const [what, record] of [["damaged", "{cut"], ["another video's", { id: video(4), path: streamPath(undated.vault, LESSON, video(4)), name: "a", type: "", bytes: 1, state: "ready", at: 1 }], ["with no time", { id: video(3), path: streamPath(undated.vault, LESSON, video(3)), name: "a", type: "", bytes: 1, state: "ready" }]] as const) {
    const world = await shared();
    await film(world.vault, 3, record);
    is(`a video whose record is ${what}: not seen through, and none is touched`, [(await removeStored(OLD, undefined, undefined, true)).clean, videos.size], [false, 3]);
  }
  const unread = await shared();
  redis.pipeline = async (commands: (string | number)[][]) => (await pipe(commands)).map((reply, i) => (commands[i][0] === "MGET" && String(commands[i][1]).startsWith("nl:stream:v:") ? [null] : reply));
  is("records that did not all answer: none is touched", [await dropAllStreams(unread.vault, undefined, () => true), videos.size], [null, 2]);
  redis.pipeline = pipe;
  is("one goes, and the other is left", [await dropAllStreams(unread.vault, undefined, (when) => when >= Date.now() - DAY / 2), [...videos]], [1, [video(1)]]);
  console.error = quiet;

  part("many videos are read in steps, and each is told by its own record");
  const many = await shared();
  for (let n = 3; n <= 450; n += 1) await film(many.vault, n);
  is("each one of the store's goes", [(await removeStored(OLD, undefined, undefined, true)).clean, [...videos]], [true, [video(1)]]);
  is("the moved store still stands", (await storeForEmail(NEW))?.handle, "firstone");
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
