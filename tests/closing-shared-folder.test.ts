/**
 * A closing store leaves what another living store left in the folders named from its address (#6025). A store that
 * moves to another address leaves its files in the old one's folders: until 31 December 2026 a second store at the old
 * address emptied those folders, and its place at the video service, when it closed, and the store that had moved,
 * alive and paid for, lost its files.
 *
 * Synthetic stores, in-memory Redis, file stores and video service.
 */
import { addProduct, claimHandle, closeStoreRecord, createStore, imageFolder, moveAccount, ownerKey, setCommunity, setProductFile, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { communityFolder } from "@/lib/community-image";
import { copyFolder } from "@/lib/pdf-stamp";
import { marksOf } from "@/lib/closed-store-data";
import { idsIn } from "@/lib/data-recount";
import { removeStored } from "@/lib/plan-closing";
import { readProduct } from "@/lib/catalog";
import { streamPath } from "@/lib/stream-rules";
import { files, state, written } from "./store-delete-files-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OLD = "maker@example.test";
const NEW = "maker-new@example.test";
const OTHER = "other@example.test";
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
/** The other file store, served one file to a page, in this order: each file's path and when it says it was written. */
let vault: [string, string][] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname.endsWith(".r2.cloudflarestorage.com")) {
    if (init?.method === "DELETE") {
      vault = vault.filter(([key]) => !url.pathname.endsWith(`/${key}`));
      return new Response(null, { status: 204 });
    }
    const at = Number(url.searchParams.get("continuation-token") ?? 0);
    const more = at + 1 < vault.length;
    const rows = vault.slice(at, at + 1).map(([key, when]) => `<Contents><Key>${key}</Key><LastModified>${when}</LastModified><Size>5</Size></Contents>`).join("");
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

/** What is left, in both file stores and at the video service. */
const kept = () => [...files.keys(), ...vault.map(([key]) => key), ...videos].sort();
/** The list of who left the address, as kept. */
const list = async () => (await one("ZRANGE", `nl:store:left:${await storeFolder(OLD)}`, 0, -1)) as string[];
const copy = (original: string, name: string) => `${copyFolder({ pathname: original })}${name}`;
const open = async (handle: string, at = OLD) => {
  if (!(await claimHandle(at, handle, handle, "")).ok) throw new Error(`${handle} not opened`);
};
const move = async (from: string, to: string) => {
  clock += DAY;
  if (!(await moveAccount(from, to)).ok) throw new Error(`${from} not moved`);
  clock += DAY;
};

/** What the store at the address puts in its folders: a product's file, sold; another file; a picture; a video. */
async function work(n: number) {
  const [folder, images] = [await storeFolder(OLD), await imageFolder(OLD)];
  await one("SET", `nl:stream:col:${folder}`, COLLECTION);
  const added = await addProduct(OLD, `Guide ${n}`, "", "19", null);
  if (!added.ok) throw new Error("no product");
  const sold = `stores/${folder}/${added.product.id}/0123456789abcde${n}/guide.pdf`;
  const loose = `stores/${folder}/loose/0123456789abcde${n}/${n}.pdf`;
  const picture = `images/${images}/${n}.webp`;
  for (const path of [sold, loose, picture]) put(path);
  if (!(await setProductFile(OLD, added.product.id, { pathname: sold, name: "guide.pdf", bytes: 1, contentType: "application/pdf", addedAt: "2026-10-01T00:00:00.000Z" })).ok) throw new Error("no file");
  await film(folder, n);
  return { product: added.product.id, sold, loose, all: [sold, loose, picture, video(n)].sort() };
}

function clear(): void {
  redis.clear();
  files.clear();
  written.clear();
  videos.clear();
  vault = [];
  clock = 0;
}

/** A store that worked at the address and moved away, and the next one there: opened there, or moved there (`arrives`). */
async function shared(arrives = false) {
  clear();
  if (arrives) await open("nextone", OTHER);
  await open("firstone");
  const first = await work(1);
  await move(OLD, NEW);
  if (arrives) await move(OTHER, OLD);
  else await open("nextone");
  const next = await work(2);
  clock += DAY;
  return { folder: await storeFolder(OLD), first, next };
}

/** Answers changed on their way back, for the commands `on` picks. */
const answering = async <T,>(on: (command: string[]) => boolean, reply: (real: unknown) => unknown, run: () => Promise<T>): Promise<T> => {
  redis.pipeline = async (commands: (string | number)[][]) => (await pipe(commands)).map((real, i) => (on(commands[i].map(String)) ? reply(real) : real));
  try {
    return await run();
  } finally {
    redis.pipeline = pipe;
  }
};

async function main(): Promise<void> {
  Object.assign(process.env, { BUNNY_STREAM_LIBRARY_ID: "4242", BUNNY_STREAM_API_KEY: "stand-in-key-that-is-long-enough", BUNNY_STREAM_TOKEN_KEY: "stand-in-token-key-long-enough", R2_ACCOUNT_ID: "a".repeat(32), R2_ACCESS_KEY_ID: "b".repeat(20), R2_SECRET_ACCESS_KEY: "c".repeat(40), R2_BUCKET: "vault-test" });
  const loud = console.error;
  console.error = () => {};

  for (const arrives of [false, true]) {
    part(`the next store at the address ${arrives ? "moved there" : "was opened there"}: it takes its own files, and leaves those of the one that moved`);
    const { first, next } = await shared(arrives);
    // Made while the next store stands there: buyers' copies and the preview of the file that was left, and copies of its own.
    const copies = [copy(first.sold, "0123456789abcdef01234567/guide.pdf"), copy(first.sold, "preview-3-0123456789ab.pdf")];
    for (const path of [...copies, copy(next.loose, "0123456789abcdef01234567/2.pdf")]) put(path);
    // A community's pictures are under the community's own id: they go whatever the time.
    const id = (await setCommunity(OLD, true))?.community?.id;
    if (!id) throw new Error("no community");
    put(`community/${communityFolder(id)}/post.webp`, 1);
    const closed = await close();
    const theirs = [...first.all, ...copies].sort();
    is("what the living store left stays, its copies and its video too, and nothing else", kept(), theirs);
    is("it is seen through, and says something was left", [closed.clean, closed.others], [true, true]);
    is("the video that is left still plays from its record", [await one("EXISTS", `nl:stream:v:${video(1)}`), await one("EXISTS", `nl:stream:v:${video(2)}`)], [1, 0]);
    is("run again, it is the same", [(await close()).clean, kept()], [true, theirs]);
    files.clear();
    is("with only a video left, that is said too", (await close()).others, true);
    is("who left is still written down", (await list()).length, 1);
    videos.clear();
    is("nothing of it left: seen through, and who left, still open, stays on the list", [await close(), (await list()).length], [{ files: 0, clean: true }, 1]);
  }

  part("a store that leaves and comes back, nobody in between, takes everything, whatever its dates");
  for (const failing of [false, true]) {
    clear();
    await open("firstone");
    const { sold, loose } = await work(1);
    await move(OLD, NEW);
    put(copy(sold, "0123456789abcdef01234567/guide.pdf"));
    await move(NEW, OLD);
    await work(2);
    written.set(loose, Number.NaN);
    await film(await storeFolder(OLD), 3, "{cut");
    if (failing) {
      state.failing = true;
      deletes = false;
      is("the files could not be deleted: not seen through", [(await close()).clean, kept().length], [false, 10]);
      state.failing = false;
      deletes = true;
    }
    const closed = await close();
    is(`nothing is left${failing ? " by the next run" : ""}, and nothing is said to be`, [closed.clean, closed.others, kept(), await list()], [true, undefined, [], []]);
  }

  clear();
  await open("firstone");
  await work(1);
  let sent = 0;
  await answering((c) => c.some((word) => word.startsWith("nl:store:left:")), (real) => ((sent += 1), real), () => close());
  is("a store at an address nobody left asks twice, and changes no list", [sent, kept()], [2, []]);

  part("the store that moved closed before the next one: nothing at the address is anybody's");
  for (const arrives of [false, true]) {
    const { first, next } = await shared(arrives);
    await closeStoreRecord((await storeForEmail(NEW))!);
    is("(the first store is gone, its files are not)", [await storeForEmail(NEW), kept()], [null, [...first.all, ...next.all].sort()]);
    is("all of it goes", [(await close()).clean, kept()], [true, []]);
  }

  part("the first store comes back after the next one moved away, and closes: only the other's stay");
  for (const alive of [true, false]) {
    const { first, next } = await shared();
    await move(OLD, OTHER);
    await move(NEW, OLD);
    const again = await work(3);
    // Copies made since the other one moved away, of its file; and while it stood there, of the first store's.
    const theirs = copy(next.loose, "0123456789abcdef01234567/2.pdf");
    put(theirs);
    put(copy(first.loose, "0123456789abcdef01234567/1.pdf"), written.get(next.loose)!);
    if (!alive) await closeStoreRecord((await storeForEmail(OTHER))!);
    is("(all of it is there)", kept().length, first.all.length + next.all.length + again.all.length + 2);
    is(`the other one ${alive ? "lives" : "is gone"}`, [(await close()).clean, kept(), (await list()).length], [true, alive ? [...next.all, theirs].sort() : [], 1]);
  }

  part("the other file store, one file to a page: the copy comes before its original, or after");
  for (const back of [false, true]) {
    const { folder, first, next } = await shared();
    const iso = (path: string) => new Date(written.get(path)!).toISOString();
    const place = `vault/${folder}/`;
    const [theirs, own] = [`${place}moved/guide.pdf`, `${place}own/guide.pdf`];
    vault = [[copy(theirs, "a/guide.pdf"), iso(next.sold)], [theirs, iso(first.sold)], [own, iso(next.sold)], [copy(own, "a/guide.pdf"), iso(next.sold)]];
    if (back) vault.reverse();
    is("what the living store left, and its copies", [(await close()).clean, vault.map(([key]) => key).sort()], [true, [theirs, copy(theirs, "a/guide.pdf")].sort()]);
  }

  part("one of an account's other stores empties its own folders, and asks nobody");
  clear();
  await open("firstone");
  const second = await createStore(OLD, "secondone", "Second", "");
  if (!second.ok) throw new Error("no second store");
  const ref = storeRef(second.store);
  await one("SET", `nl:stream:col:${await storeFolder(ref)}`, COLLECTION);
  put(`stores/${await storeFolder(ref)}/loose/0123456789abcdef/own.pdf`, Number.NaN);
  await film(await storeFolder(ref), 3, "{cut");
  let asked = 0;
  is("nothing is left", [await answering((c) => c[1].startsWith("nl:store:left:"), (real) => ((asked += 1), real), () => close(ref)), kept(), asked], [{ files: 0, clean: true }, [], 0]);

  part("the leaving is written down before anything changes, or the store does not move");
  for (const [what, reply] of [["nothing", null], ["text", "1"], ["more than was sent", 2]] as const) {
    clear();
    await open("firstone");
    const before = await one("GET", await ownerKey(OLD));
    const moved = await answering((c) => c[0] === "ZADD" && c[1].startsWith("nl:store:left:"), () => reply, () => moveAccount(OLD, NEW).then((r) => r.ok, () => "thrown"));
    is(`answered with ${what}: nothing moved`, [moved, await one("GET", await ownerKey(OLD)), await one("GET", await ownerKey(NEW))], ["thrown", before, null]);
  }
  clear();
  await open("firstone");
  await open("nextone", NEW);
  const stayed = await work(1);
  is("the new address is taken: the store stays, its leaving written down", [(await moveAccount(OLD, NEW)).ok, (await list()).length], [false, 1]);
  clock += DAY;
  const later = await work(2);
  await move(OLD, "maker-third@example.test");
  await open("thirdone");
  await work(3);
  is("and once it has moved, what it left before and after that stays", [(await close()).clean, kept()], [true, [...stayed.all, ...later.all].sort()]);

  part("who left, or whether it still exists, does not read: nothing is touched");
  const { first, next } = await shared();
  const all = [...first.all, ...next.all].sort();
  const id = (await storeForEmail(NEW))!.sid;
  const named = async () => (await readProduct((await storeForEmail(OLD))!, next.product))?.file?.pathname;
  const unread: [string, (command: string[]) => boolean, (real: unknown) => unknown][] = [
    ["the list, nothing", (c) => c[0] === "ZRANGE" && c[1].startsWith("nl:store:left:"), () => null],
    ["the list, a member of another shape", (c) => c[0] === "ZRANGE" && c[1].startsWith("nl:store:left:"), (real) => [...(real as string[]), `${id}:soon`]],
    ["where the store is", (c) => c[1] === `nl:store:id:${id}`, () => 7],
    ["the store's record", (c) => c[1] === `nl:store:owner:${NEW}` || c[1].startsWith("nl:store:owner:"), (real) => (String(real).includes(id) ? "{cut" : real)],
  ];
  for (const [what, on, reply] of unread) {
    is(`${what}: not seen through, nothing deleted, no record changed`, [await answering(on, reply, () => close()), kept(), await named()], [{ files: 0, clean: false }, all, next.sold]);
  }

  part("a move that ends while the store is looked for does not make it gone");
  let looks = 0;
  const NEWER = "maker-newer@example.test";
  redis.pipeline = async (commands: (string | number)[][]) => {
    const replies = await pipe(commands);
    if (commands[0][1] === `nl:store:id:${id}` && (looks += 1) === 1) {
      redis.pipeline = pipe;
      await moveAccount(NEW, NEWER);
    }
    return replies;
  };
  is("its files stay", [(await close()).clean, kept(), (await storeForEmail(NEWER))?.sid], [true, first.all, id]);
  redis.pipeline = pipe;

  part("with another living store, what does not say when it was put there is never taken for the closing store's");
  for (const at of [Number.NaN, 0]) {
    const undated = await shared();
    written.set(undated.next.loose, at);
    is(`a file dated ${at}: not seen through; it stays with the other's, and the store's product file, picture and video still go`, [(await close()).clean, kept()], [false, [...undated.first.all, undated.next.loose].sort()]);
  }
  for (const when of ["", "not a date"]) {
    const undated = await shared();
    vault = [[`vault/${undated.folder}/a.zip`, when]];
    is(`a file of the other store dated "${when}": not seen through, and it stays`, [(await close()).clean, vault.length], [false, 1]);
  }
  for (const [what, record] of [["damaged", "{cut"], ["with no time", { id: video(3), path: streamPath("f".repeat(32), LESSON, video(3)), name: "a", type: "", bytes: 1, state: "ready" }]] as const) {
    const at = await shared();
    await film(at.folder, 3, record);
    is(`a video whose record is ${what}: not seen through, and none is touched; the store's files still go`, [(await close()).clean, kept()], [false, [...at.first.all, video(2), video(3)].sort()]);
  }
  await shared();
  is("records that did not all answer: none is touched", [await answering((c) => c[0] === "MGET" && c[1].startsWith("nl:stream:v:"), () => [null], async () => (await close()).clean), videos.size], [false, 2]);
  const bare = await shared();
  await film(bare.folder, 3, null);
  is("a video with no record, which no page plays, goes", [(await close()).clean, [...videos]], [true, [video(1)]]);

  part("a store that stays after its plan ended keeps the other one's files, for the day it closes");
  const stays = await shared();
  for (const path of files.keys()) if (path.startsWith("stores/")) files.delete(path);
  videos.clear();
  is("only pictures are left of the other one", [(await removeStored(OLD)).clean, (await list()).length], [true, 1]);
  state.listFailing = true;
  is("a folder that is not read on that day: not seen through, and the list is kept", [(await close()).clean, (await list()).length], [false, 1]);
  state.listFailing = false;
  const day = await close();
  is("read the next day, they stay, and that is said", [day.clean, day.others, kept()], [true, true, stays.first.all.filter((path) => path.startsWith("images/"))]);

  part("a store that closes leaves its id on no list, whatever addresses it left; the others' ids stay");
  const [THIRD, FOURTH] = ["maker-third@example.test", "maker-fourth@example.test"];
  const { next: held } = await shared();
  is("(a store that never moved has nothing of it on its record)", String(await one("GET", await ownerKey(OLD))).includes("leftFolders"), false);
  await move(OLD, OTHER);
  for (const [from, to] of [[NEW, THIRD], [THIRD, NEW], [NEW, FOURTH]]) await move(from, to);
  is("(a move that stops, at the address it is at)", (await moveAccount(FOURTH, OTHER)).ok, false);
  if (!(await addProduct(FOURTH, "Later", "", "5", null)).ok) throw new Error("no product");
  const mover = (await storeForEmail(FOURTH))!;
  const folders = await Promise.all([OLD, NEW, THIRD].map(storeFolder));
  is("each address it left is on its record once, after a later change too", mover.leftFolders, folders.map((folder) => `left-${folder}`));
  const lists = async () => (await Promise.all([OLD, NEW, THIRD, FOURTH].map(async (at) => (await one("ZRANGE", `nl:store:left:${await storeFolder(at)}`, 0, -1)) as string[]))).map((all) => all.map((member) => (member.startsWith(mover.sid) ? "its own" : member.slice(0, 32))));
  const nextId = (await storeForEmail(OTHER))!.sid;
  const whole = [["its own", nextId], ["its own", "its own"], ["its own"], ["its own"]];
  is("(on the lists)", await lists(), whole);
  is("a store that stays after its plan ended stays on them", [(await removeStored(FOURTH)).clean, await lists()], [true, whole]);
  // Its product's file, which was in the first folder, is off its records by now.
  const stripped = (await storeForEmail(FOURTH))!;
  is("no folder it left is taken for an id of its own", [(await marksOf(stripped)).marks, idsIn(JSON.stringify(stripped))].map((ids) => folders.filter((folder) => ids.includes(folder))), [[], []]);
  state.listFailing = true;
  is("and so does one whose files are not seen through", [(await close(FOURTH)).clean, await lists()], [false, whole]);
  state.listFailing = false;
  const atNew = `nl:store:left:${folders[1]}`;
  for (const [what, op, reply] of [["is not read", "ZRANGE", null], ["is not confirmed changed", "ZREM", null], ["answers more than was asked", "ZREM", 3]] as const) {
    // Its entry is there again, whatever the run before took off.
    await one("ZADD", atNew, 1, `${mover.sid}:1`);
    is(`a list that ${what}: not seen through`, (await answering((c) => c[0] === op && c[1] === atNew, () => reply, () => close(FOURTH))).clean, false);
  }
  is("the next run takes it off the rest, and only it", [(await close(FOURTH)).clean, await lists()], [true, [[nextId], [], [], []]]);
  is("and the other store closes the same way", [(await close(OTHER)).clean, await lists(), kept().includes(held.sold)], [true, [[], [], [], []], false]);
  const plain = String(await one("GET", await ownerKey(OTHER)));
  await one("SET", await ownerKey(OTHER), JSON.stringify({ ...JSON.parse(plain), leftFolders: ["left-short", [`left-${folders[0]}`], folders[0]] }));
  is("what is not such a folder is not read as one", (await storeForEmail(OTHER))!.leftFolders, undefined);

  part("two runs that fail in a row, and the third one");
  const again = await shared();
  state.failing = true;
  deletes = false;
  for (const run of ["first", "second"]) is(`the ${run} is not seen through, and leaves the other's`, [(await close()).clean, again.first.all.every((path) => kept().includes(path)), await one("EXISTS", `nl:stream:v:${video(1)}`)], [false, true, 1]);
  state.failing = false;
  deletes = true;
  is("the third takes the rest, and only that", [(await close()).clean, kept()], [true, again.first.all]);

  part("many videos are read in steps");
  const many = await shared();
  for (let n = 3; n <= 450; n += 1) await film(many.folder, n);
  is("each one of the store's goes", [(await close()).clean, [...videos]], [true, [video(1)]]);
  console.error = loud;
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
