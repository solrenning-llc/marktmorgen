/**
 * What a closing store deletes from the folders named from its address is what was put there since it came to that
 * address (#6025). A store that moves to another address leaves its files in the old one's folders: until 31 December
 * 2026 a second store opened at the old address emptied those folders, and its place at the video service, when it
 * closed, and the store that had moved, alive and paid for, lost its files.
 *
 * Synthetic stores, in-memory Redis, file stores and video service.
 */
import { addProduct, claimHandle, createStore, heldSince, imageFolder, moveAccount, ownerKey, setCommunity, setProductFile, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { communityFolder } from "@/lib/community-image";
import { copyFolder } from "@/lib/pdf-stamp";
import { listFiles } from "@/lib/file-store";
import { removeStored } from "@/lib/plan-closing";
import { dropAllStreams } from "@/lib/stream";
import { streamPath } from "@/lib/stream-rules";
import { files, state, written } from "./store-delete-files-world";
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

const Real = Date;
let clock = 0;
/** The site's clock, moved on by the test. The file stores' own dates are the ones the test gives. */
globalThis.Date = class extends Real {
  constructor(...given: [] | [string | number | Date]) {
    super(...((given.length ? given : [Real.now() + clock]) as [number]));
  }
  static now(): number {
    return Real.now() + clock;
  }
} as DateConstructor;

const put = (path: string, at = Date.now()) => {
  files.set(path, 1);
  written.set(path, at);
};
const close = (key = OLD) => removeStored(key, undefined, undefined, true);

/** The videos at the service, and whether it deletes when asked. */
const videos = new Set<string>();
let deletes = true;
/** The other file store's pages, each a list of [path, when written]. */
let vault: [string, string][][] = [[]];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname.endsWith("r2.cloudflarestorage.com")) {
    const at = Number(url.searchParams.get("continuation-token") ?? 0);
    const more = at + 1 < vault.length;
    const rows = vault[at].map(([key, when]) => `<Contents><Key>${key}</Key><LastModified>${when}</LastModified><Size>5</Size></Contents>`).join("");
    return new Response(`<ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${at + 1}</NextContinuationToken>` : ""}${rows}</ListBucketResult>`);
  }
  if (url.hostname !== "video.bunnycdn.com") return new Response("{}", { status: 404 });
  if (init?.method === "DELETE") {
    if (!deletes) return new Response("{}", { status: 500 });
    videos.delete(url.pathname.split("/").at(-1)!);
    return Response.json({});
  }
  return Response.json({ totalItems: videos.size, items: [...videos].map((guid) => ({ guid, collectionId: COLLECTION, totalWatchTime: 1 })) });
}) as typeof fetch;

/** A video put in the folder's place at the service, with what is kept here of it (null: nothing). */
async function film(folder: string, n: number, record: unknown = undefined): Promise<void> {
  videos.add(video(n));
  const kept = record === undefined ? { id: video(n), path: streamPath(folder, LESSON, video(n)), name: "film.mp4", type: "video/mp4", bytes: 1, state: "ready", at: Date.now() } : record;
  if (kept !== null) await one("SET", `nl:stream:v:${video(n)}`, typeof kept === "string" ? kept : JSON.stringify(kept));
}

function clear(): void {
  redis.clear();
  files.clear();
  written.clear();
  videos.clear();
  vault = [[]];
  clock = 0;
}

/**
 * A store that moved away and left its files, and the next one at the address it left: opened there, or opened
 * elsewhere before all of it and moved there (`arrives`).
 */
async function shared(arrives = false) {
  clear();
  const [folder, images] = [await storeFolder(OLD), await imageFolder(OLD)];
  if (arrives && !(await claimHandle("other@example.test", "nextone", "Next", "")).ok) throw new Error("no other store");
  clock += DAY;
  if (!(await claimHandle(OLD, "firstone", "First", "")).ok) throw new Error("no first store");
  await one("SET", `nl:stream:col:${folder}`, COLLECTION);
  const added = await addProduct(OLD, "Guide", "", "19", null);
  if (!added.ok) throw new Error("no product");
  const guide = `stores/${folder}/${added.product.id}/0123456789abcdef/guide.pdf`;
  put(guide);
  if (!(await setProductFile(OLD, added.product.id, { pathname: guide, name: "guide.pdf", bytes: 1, contentType: "application/pdf", addedAt: "2026-10-01T00:00:00.000Z" })).ok) throw new Error("no file");
  const picture = `images/${images}/first.webp`;
  put(picture);
  await film(folder, 1);
  clock += DAY;
  if (!(await moveAccount(OLD, NEW)).ok) throw new Error("not moved");
  clock += DAY;
  if (!(arrives ? await moveAccount("other@example.test", OLD) : await claimHandle(OLD, "nextone", "Next", "")).ok) throw new Error("no next store");
  clock += DAY;
  const own = [`stores/${folder}/loose/0123456789abcdef/own.pdf`, `images/${images}/own.webp`];
  for (const path of own) put(path);
  await film(folder, 2);
  return { folder, theirs: [guide, picture].sort(), own };
}

async function main(): Promise<void> {
  Object.assign(process.env, { BUNNY_STREAM_LIBRARY_ID: "4242", BUNNY_STREAM_API_KEY: "stand-in-key-that-is-long-enough", BUNNY_STREAM_TOKEN_KEY: "stand-in-token-key-long-enough", R2_ACCOUNT_ID: "a".repeat(32), R2_ACCESS_KEY_ID: "b".repeat(20), R2_SECRET_ACCESS_KEY: "c".repeat(40), R2_BUCKET: "vault-test" });
  const quiet = console.error;

  for (const arrives of [false, true]) {
    part(`the next store at the address ${arrives ? "moved there" : "was opened there"}: it takes its own files, and the one that moved keeps its own`);
    const { theirs } = await shared(arrives);
    // A community's pictures are under the community's own id: they go whatever the time.
    const id = (await setCommunity(OLD, true))?.community?.id;
    if (!id) throw new Error("no community");
    put(`community/${communityFolder(id)}/post.webp`, 1);
    const closed = await close();
    is("what was put there before it came is left, files and videos", [[...files.keys()].sort(), [...videos]], [theirs, [video(1)]]);
    is("it is seen through, and says something older was left", [closed.clean, closed.others], [true, true]);
    is("the video that is left still plays from its record", [await one("EXISTS", `nl:stream:v:${video(1)}`), await one("EXISTS", `nl:stream:v:${video(2)}`)], [1, 0]);
    for (const path of theirs) files.delete(path);
    is("with only the other's video left, that is said too", (await close()).others, true);
    for (const path of theirs) put(path, 1);
    is("run again, it is the same", [(await close()).clean, files.size, videos.size], [true, 2, 1]);
    is("the store that moved still stands", (await storeForEmail(NEW))?.handle, "firstone");
  }

  part("the copies stamped for the buyers of the store that moved stay with their originals, whenever they were made");
  const world = await shared();
  const since = heldSince((await storeForEmail(OLD))!);
  const copy = (original: string, name: string) => `${copyFolder({ pathname: original })}${name}`;
  // Made while the next store stands there: a buyer's copy and the preview of the file that was left, and a copy of its own.
  const kept = [copy(world.theirs[1], "0123456789abcdef01234567/guide.pdf"), copy(world.theirs[1], "preview-3-0123456789ab.pdf")];
  for (const path of [...kept, copy(world.own[0], "0123456789abcdef01234567/own.pdf")]) put(path);
  const shut = await close();
  is("the closing store's file and its copy go, the other's stay with their copies", [shut.clean, shut.others, [...files.keys()].sort()], [true, true, [...world.theirs, ...kept].sort()]);

  part("the other file store, one file to a page: the copy comes before its original, or after");
  const place = `vault/${world.folder}/`;
  const sold = [`${place}moved/guide.pdf`, `${place}own/guide.pdf`];
  const iso = (at: number) => new Date(at).toISOString();
  const pages: [string, string][][] = [[[copy(sold[0], "a/guide.pdf"), iso(since)]], [[sold[0], iso(since - 1)]], [[sold[1], iso(since)]], [[copy(sold[1], "a/guide.pdf"), iso(since)]]];
  for (const order of [pages, [...pages].reverse()]) {
    vault = order;
    let older = 0;
    is("only what was written from that instant on, and its copies", [(await listFiles(place, 4, { from: since, other: () => (older += 1) })).sort(), older], [[sold[1], copy(sold[1], "a/guide.pdf")].sort(), 1]);
    is("with no time asked, every file is listed", (await listFiles(place, 4)).length, 4);
  }

  part("a store alone in its folders empties them, and one of an account's other stores empties its own whatever the dates");
  clear();
  const folder = await storeFolder(OLD);
  await claimHandle(OLD, "firstone", "First", "");
  await one("SET", `nl:stream:col:${folder}`, COLLECTION);
  put(`stores/${folder}/loose/0123456789abcdef/own.pdf`);
  await film(folder, 1);
  // Its record went in a run that stopped: no page can play it.
  await film(folder, 2, null);
  is("nothing is left, and nothing is said to be", [await close(), files.size, videos.size], [{ files: 0, clean: true }, 0, 0]);
  const second = await createStore(OLD, "secondone", "Second", "");
  if (!second.ok) throw new Error("no second store");
  const ref = storeRef(second.store);
  await one("SET", `nl:stream:col:${await storeFolder(ref)}`, COLLECTION);
  put(`stores/${await storeFolder(ref)}/loose/0123456789abcdef/own.pdf`, Number.NaN);
  await film(await storeFolder(ref), 3, "{cut");
  is("the other store's folder is its own alone", [await close(ref), files.size, videos.size], [{ files: 0, clean: true }, 0, 0]);

  part("what does not say when it was put there is never taken for the store's");
  console.error = () => {};
  for (const at of [Number.NaN, 0]) {
    const undated = await shared();
    written.set(undated.own[0], at);
    is(`a file dated ${at}: not seen through, and the other's stay`, [(await close()).clean, undated.theirs.every((path) => files.has(path))], [false, true]);
  }
  await shared();
  for (const when of ["", "not a date"]) {
    vault = [[[`vault/${await storeFolder(OLD)}/a.zip`, when]]];
    is(`a file of the other store dated "${when}": not seen through`, (await close()).clean, false);
  }
  for (const [what, record] of [["damaged", "{cut"], ["with no time", { id: video(3), path: streamPath(folder, LESSON, video(3)), name: "a", type: "", bytes: 1, state: "ready" }]] as const) {
    const at = await shared();
    await film(at.folder, 3, record);
    is(`a video whose record is ${what}: not seen through, and none is touched`, [(await close()).clean, videos.size], [false, 3]);
  }
  const unread = await shared();
  redis.pipeline = async (commands: (string | number)[][]) => (await pipe(commands)).map((reply, i) => (commands[i][0] === "MGET" && String(commands[i][1]).startsWith("nl:stream:v:") ? [null] : reply));
  is("records that did not all answer: none is touched", [await dropAllStreams(unread.folder, undefined, { from: 1, other: () => {} }), videos.size], [null, 2]);
  redis.pipeline = pipe;
  const key = await ownerKey(OLD);
  const record = JSON.parse(String(await one("GET", key)));
  await one("SET", key, JSON.stringify({ ...record, createdAt: "" }));
  is("a store that does not say when it was opened: not seen through, and nothing is touched", [await close(), files.size, videos.size], [{ files: 0, clean: false }, 4, 2]);

  part("a store that had moved before the time of a move was written down answers its opening");
  await one("SET", key, JSON.stringify(record));
  is("its record says nothing of a move, and what is older than its opening stays", [(await storeForEmail(OLD))?.movedAt, (await close()).clean, files.size, videos.size], [undefined, true, 2, 1]);

  part("two runs that fail in a row, and the third one");
  const again = await shared();
  state.failing = true;
  deletes = false;
  for (const run of ["first", "second"]) is(`the ${run} is not seen through, and leaves the other's`, [(await close()).clean, again.theirs.every((path) => files.has(path)), await one("EXISTS", `nl:stream:v:${video(1)}`)], [false, true, 1]);
  state.failing = false;
  deletes = true;
  is("the third takes the rest, and only that", [(await close()).clean, [...files.keys()].sort(), [...videos]], [true, again.theirs, [video(1)]]);
  console.error = quiet;

  part("many videos are read in steps");
  const many = await shared();
  for (let n = 3; n <= 450; n += 1) await film(many.folder, n);
  is("each one of the store's goes", [(await close()).clean, [...videos]], [true, [video(1)]]);
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
