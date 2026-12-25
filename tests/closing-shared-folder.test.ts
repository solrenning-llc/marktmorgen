/**
 * What a closing store deletes is what was put in its folders since it came to its address. A person's first store
 * keeps its files in folders named from their address, and moving to another address left them there: until 24
 * December 2026 a second first store opened at the old address, whose plan ended, emptied those folders and its place
 * at the video service, and the store that had moved, alive and paid for, lost its files.
 *
 * Synthetic stores, in-memory Redis, file store and video service.
 */
import { createHash } from "node:crypto";
import { claimHandle, addProduct, imageFolder, moveAccount, setCommunity, setProductFile, storeFolder, storeForEmail } from "@/lib/store";
import { communityFolder } from "@/lib/community-image";
import { copyFolder } from "@/lib/pdf-stamp";
import { listFiles } from "@/lib/file-store";
import { removeStored } from "@/lib/plan-closing";
import { dropAllStreams } from "@/lib/stream";
import { streamPath } from "@/lib/stream-rules";
import { files, written } from "./store-delete-files-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OLD = "maker@example.test";
const NEW = "maker-new@example.test";
const DAY = 86_400_000;
const pipe = redis.pipeline.bind(redis);
const one = async (...command: (string | number)[]) => (await pipe([command]))[0];
const video = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const COLLECTION = "11111111-1111-4111-8111-111111111111";
const LESSON = "a".repeat(12);

const real = Date.now;
let clock = 0;
Date.now = () => real() + clock;

const put = (path: string, at = Date.now()) => {
  files.set(path, 1);
  written.set(path, at);
};

/** The videos at the service. */
const videos = new Set<string>();
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  // The other file store, which keeps nothing here (its dates: tests/first-store-delete.test.ts).
  if (url.hostname.endsWith("r2.cloudflarestorage.com")) return new Response("<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>");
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

/** A store that moved away and left its files, and the next first store at the address it left. */
async function shared() {
  redis.clear();
  files.clear();
  videos.clear();
  clock = 0;
  const [vault, images] = [await storeFolder(OLD), await imageFolder(OLD)];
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
  // As a move left it until its folders went with it (tests/moved-store-folders.test.ts): neither store says so, and
  // the next one at the address is given the same folders.
  const key = `nl:store:owner:${createHash("sha256").update(`nimbus-store:${NEW}`).digest("hex").slice(0, 40)}`;
  const { place, ...before } = JSON.parse(String(await one("GET", key))) as Record<string, unknown>;
  if (!place) throw new Error("the move kept no folders");
  await one("SET", key, JSON.stringify(before));
  if ((await one("DEL", `nl:store:folder-owner:${vault}`)) !== 1) throw new Error("the move kept no owner of its folders");
  clock += DAY;
  if (!(await claimHandle(OLD, "nextone", "Next", "")).ok) throw new Error("no next store");
  clock += DAY;
  const own = [`stores/${vault}/loose/0123456789abcdef/own.pdf`, `images/${images}/own.webp`];
  for (const path of own) put(path);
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

  part("the copies stamped for the buyers of the store that moved stay with their originals, whenever they were made");
  const world = await shared();
  const since = Date.parse((await storeForEmail(OLD))!.createdAt);
  // Made while the next store stands there: a buyer's copy and the preview of the file that moved, and a copy of its own.
  const copy = (original: string, name: string) => `${copyFolder({ pathname: original })}${name}`;
  const kept = [copy(world.theirs[1], "0123456789abcdef01234567/guide.pdf"), copy(world.theirs[1], "preview-3-0123456789ab.pdf")];
  for (const path of [...kept, copy(world.own[0], "0123456789abcdef01234567/own.pdf")]) put(path);
  const shut = await removeStored(OLD, undefined, undefined, true);
  is("the closing store's file and its copy go, the other's stay with their copies", [shut.clean, shut.others, [...files.keys()].sort()], [true, true, [...world.theirs, ...kept].sort()]);
  // The other file store, listed the same way: the copy comes before its original, or after.
  const place = `vault/${world.vault}/`;
  const sold = [`${place}moved/guide.pdf`, `${place}own/guide.pdf`];
  const listed = [[copy(sold[0], "a/guide.pdf"), since], [sold[0], since - 1], [sold[1], since], [copy(sold[1], "a/guide.pdf"), since]] as const;
  const usual = globalThis.fetch;
  for (const order of [listed, [...listed].reverse()]) {
    globalThis.fetch = (async () => new Response(`<ListBucketResult><IsTruncated>false</IsTruncated>${order.map(([key, at]) => `<Contents><Key>${key}</Key><Size>5</Size><LastModified>${new Date(at).toISOString()}</LastModified></Contents>`).join("")}</ListBucketResult>`)) as typeof fetch;
    is("in the other file store too", (await listFiles(place, 1, { from: since, to: since + DAY })).sort(), [sold[1], copy(sold[1], "a/guide.pdf")].sort());
    is("with no time asked, every file is listed", (await listFiles(place, 1)).length, 4);
  }
  globalThis.fetch = usual;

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

  part("what does not say when it was put there is never taken for the store's");
  console.error = () => {};
  const undated = await shared();
  written.set(undated.own[0], Number.NaN);
  is("a file with no date: not seen through", [(await removeStored(OLD, undefined, undefined, true)).clean, undated.theirs.every((path) => files.has(path))], [false, true]);
  for (const [what, record] of [["damaged", "{cut"], ["with no time", { id: video(3), path: streamPath(undated.vault, LESSON, video(3)), name: "a", type: "", bytes: 1, state: "ready" }]] as const) {
    const world = await shared();
    await film(world.vault, 3, record);
    is(`a video whose record is ${what}: not seen through, and none is touched`, [(await removeStored(OLD, undefined, undefined, true)).clean, videos.size], [false, 3]);
  }
  const unread = await shared();
  redis.pipeline = async (commands: (string | number)[][]) => (await pipe(commands)).map((reply, i) => (commands[i][0] === "MGET" && String(commands[i][1]).startsWith("nl:stream:v:") ? [null] : reply));
  is("records that did not all answer: none is touched", [await dropAllStreams(unread.vault, undefined, { from: 0, to: Date.now() }), videos.size], [null, 2]);
  redis.pipeline = pipe;
  let left = 0;
  is("one goes, and the other is said to be left", [await dropAllStreams(unread.vault, undefined, { from: Date.now() - DAY / 2, to: Date.now(), other: () => (left += 1) }), left], [1, 1]);
  console.error = quiet;

  part("many videos are read in steps, and the time holds at both ends");
  const many = await shared();
  for (let n = 3; n <= 450; n += 1) await film(many.vault, n);
  is("each one of the store's goes", [(await removeStored(OLD, undefined, undefined, true)).clean, [...videos]], [true, [video(1)]]);
  files.clear();
  for (const at of [9, 10, 20, 21]) put(`stores/x/${at}`, at);
  let others = 0;
  is("from and to are inside", [await listFiles("stores/x/", undefined, { from: 10, to: 20, other: () => (others += 1) }), others], [["stores/x/10", "stores/x/20"], 2]);
  is("the moved store still stands", (await storeForEmail(NEW))?.handle, "firstone");
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
