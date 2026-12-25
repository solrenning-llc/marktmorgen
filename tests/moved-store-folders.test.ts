/**
 * A store keeps its folders when its owner changes their address (#6025). An account's first store is kept under its
 * owner's address, and its folders were made from that address each time they were asked for. So a store that moved
 * lost the files its students handed in, its podcast's uploads could not be attached, its month's visits and orders
 * began again at zero, and when it was deleted or closed its old files stayed for good. A store opened later at the
 * old address was handed the folder of the one that had moved.
 *
 * The folders go with the store now, in its record, and a store opened where another one's folder is has its own.
 * Synthetic data, in-memory Redis and file store.
 */
import { backupStoresPage } from "@/lib/backup-stores";
import { BATCH_KEY, WALK_KEY, eraseClosed, markDue, queueDeleted } from "@/lib/closed-store-data";
import { allowanceWindow, calendarWindow } from "@/lib/allowance-window";
import { rememberFolderOwner } from "@/lib/delivery";
import { admitOrders } from "@/lib/order-admission";
import { commitOrderConfirmationSettlement, countOrder, prepareOrderConfirmationSettlement, storeOrdersThisMonth } from "@/lib/orders";
import { finishClosed, removeStored } from "@/lib/plan-closing";
import { orderStore } from "@/lib/store-checkout";
import { type Store, claimHandle, createStore, deleteStore, filesFolder, imageFolder, moveAccount, picturesFolder, setSubscription, settleDoubledStore, storeFolder, storeForEmail, storeForRefExact, storeRef } from "@/lib/store";
import { countKey, recordParts, recordVisit, trafficIn } from "@/lib/traffic";
import { storeOf } from "@/lib/usage-billing";
import { closeForErasure } from "./closed-for-erasure";
import { files, written } from "./store-delete-files-world";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OLD = "maker@example.test";
const NEW = "maker-new@example.test";
const NEWER = "maker-newer@example.test";
process.env.NIMBUS_DATA_KEY = "synthetic-only-moved-store-folders-key";
const pipe = redis.pipeline.bind(redis);
const one = async (...command: (string | number)[]) => (await pipe([command]))[0];
const month = calendarWindow().id;

let broken: ((command: (string | number)[]) => boolean) | undefined;
const served = async (commands: (string | number)[][]) => (await pipe(commands)).map((reply, i) => (broken?.(commands[i]) ? 7 : reply));
redis.pipeline = served;

async function opened(owner: string, handle: string): Promise<Store> {
  const claimed = await claimHandle(owner, handle, "Maker", "");
  if (!claimed.ok) throw new Error(`no store: ${claimed.reason}`);
  return claimed.store;
}

async function moved(from: string, to: string): Promise<Store> {
  const result = await moveAccount(from, to);
  if (!result.ok) throw new Error(`not moved: ${result.reason}`);
  const store = await storeForEmail(to);
  if (!store) throw new Error("no store at the new address");
  return store;
}

const placeOf = async (store: Store) => [await filesFolder(store), await picturesFolder(store)];
const foldersOf = async (key: string) => [await storeFolder(key), await imageFolder(key)];

async function main(): Promise<void> {
  const quiet = console.error;

  part("a store that moves keeps its folders, and what is counted by them");
  redis.clear();
  const store = await opened(OLD, "maker");
  is("its folders are the ones made from its address, and its record says none", [await placeOf(store), store.place], [await foldersOf(OLD), undefined]);
  const folder = await filesFolder(store);
  await recordVisit(store, "203.0.113.1");
  await recordVisit(store, "203.0.113.2");
  await countOrder(store, "checkout:cs_test_MovedFolders01", 1500);
  const there = await moved(OLD, NEW);
  is("moved, it has the same ones", await placeOf(there), await foldersOf(OLD));
  is("its folder is known for its own at once", [await one("GET", `nl:store:folder-owner:${folder}`), (await storeOf(folder))?.sid], [NEW, store.sid]);
  await recordVisit(there, "203.0.113.3");
  await recordParts(there, 5);
  is("its month goes on: visits, room minutes and orders", [(await trafficIn(folder)).visits >= 3, await storeOrdersThisMonth(there), Number(await one("GET", `nl:traffic:x:${folder}:${month}`))], [true, 1, 5]);
  const wrong = await storeFolder(NEW);
  is("nothing is counted under the new address", redis.keys().filter((key) => key.includes(wrong)), []);
  is("nor does its record name the old address", String(JSON.stringify(there)).includes(OLD), false);
  const again = await moved(NEW, NEWER);
  is("moved again, the same", await placeOf(again), await foldersOf(OLD));
  is("and back where it was", await placeOf(await moved(NEWER, OLD)), await foldersOf(OLD));

  part("an order paid for after the move is counted once, in the same folder");
  await moved(OLD, NEW);
  const paid = await setSubscription(NEW, { customerId: "cus_MovedFolders001", subscriptionId: "sub_MovedFolders001", active: true, tier: "creator", period: paidPeriod() });
  if (!paid) throw new Error("no plan");
  const back = (await storeForEmail(NEW))!;
  const now = Date.now();
  const admission = await admitOrders(back, 1, now);
  is("it is admitted", admission.ok, true);
  const token = await prepareOrderConfirmationSettlement(back, "checkout:cs_test_MovedFolders02", admission, { now: () => now });
  let sent: unknown[] = [];
  const settle = (of: Store) => commitOrderConfirmationSettlement(of, "checkout:cs_test_MovedFolders02", token ?? "", 1500, { now: () => now, pipeline: async (commands) => ((sent = commands[0]), [1]) });
  is("its settlement is prepared, and counted", [typeof token, await settle(back)], ["string", "committed"]);
  is("in the store's own folder", [sent.filter((word) => String(word).startsWith("nl:orders:n:")), sent.includes(`nl:store:folder-owner:${folder}`)], [[`nl:orders:n:${folder}:${allowanceWindow(back, now)!.id}`], true]);
  sent = [];
  is("a store with another folder is refused, and nothing is written", [await settle({ ...back, place: { files: "0".repeat(32), images: "0".repeat(24) } }), sent], ["unknown", []]);

  part("the store an order keeps is counted in the folder of the store that sold it");
  is("one that moved names its folder, and one that did not names none", [await filesFolder(orderStore(back)), Object.hasOwn(orderStore({ ...back, place: undefined }), "place")], [folder, false]);

  part("a store opened at the old address has folders of its own");
  const next = await opened(OLD, "makernext");
  is("made from its id", [await placeOf(next), (await storeForEmail(OLD))?.place], [await foldersOf(`#${next.sid}`), next.place]);
  is("the folder of the one that moved is still that one's", (await storeOf(folder))?.sid, store.sid);
  await recordVisit(next, "203.0.113.9");
  is("each has its own visits", [(await trafficIn(await filesFolder(next))).visits, (await trafficIn(folder)).visits >= 3], [1, true]);
  const extra = await createStore(OLD, "makerextra", "Extra", "");
  if (!extra.ok) throw new Error("no other store");
  const extraPlace = await placeOf(extra.store);
  is("an account's other store has the ones made from its id, before and after a move", [extraPlace, await moved(OLD, NEWER).then(async () => placeOf((await storeForRefExact(storeRef(extra.store)))!))], [await foldersOf(`#${extra.store.sid}`), await foldersOf(`#${extra.store.sid}`)]);

  part("a closing takes the files a moved store brought with it, and no others");
  files.clear();
  const put = (path: string) => {
    files.set(path, 1);
    written.set(path, Date.now());
  };
  const mine = [`stores/${folder}/guide.pdf`, `images/${await imageFolder(OLD)}/cover.webp`];
  const others = [`stores/${await filesFolder(next)}/next.pdf`, `images/${await imageFolder(NEW)}/before.webp`];
  for (const path of [...mine, ...others]) put(path);
  // The file store that charges nothing for a download is not set up here, which it says.
  console.error = () => {};
  await removeStored(NEW, undefined, undefined, true);
  console.error = quiet;
  is("its own are gone, the others stay", [...files.keys()].sort(), [...others].sort());

  part("a deleted store is put in line with the folders it brought with it, and no others");
  const inLine = await queueDeleted((await storeForEmail(NEW))!);
  is("its files are looked for there", [inLine.place?.files, inLine.place?.images], await foldersOf(OLD));
  is("and what is counted by its folder is its own, nothing under a folder made from its address now", [folder, wrong].map((mark) => inLine.marks.includes(mark)), [true, false]);

  part("a move that stopped halfway, with no note of what it wrote, is still settled");
  for (const before of [false, true]) {
    const FIRST = `maker-half-${before}@example.test`;
    const HALF = before ? "maker-half@example.test" : FIRST;
    const THERE = `maker-half-new-${before}@example.test`;
    const handle = `half-${before}`;
    const store = await opened(FIRST, handle);
    if (before) await moved(FIRST, HALF);
    // The move stops at its last step: the copy is written, with its folders, and the store is still at the old address.
    redis.pipeline = async (commands: (string | number)[][]) => {
      if (commands.some((command) => command[0] === "SET" && command[1] === `nl:store:handle:${handle}`)) throw new Error("cut");
      return pipe(commands);
    };
    is(`a store ${before ? "that had moved before" : "that never moved"}: it stops`, await moveAccount(HALF, THERE).then(() => "moved", (error: Error) => error.message), "cut");
    redis.pipeline = served;
    const folders = { files: await storeFolder(FIRST), images: await imageFolder(FIRST) };
    is("the copy names its folders", [(await storeForEmail(THERE))?.place, (await storeForEmail(HALF))?.place], [folders, before ? folders : undefined]);
    is("the store stays, the copy goes", [await settleDoubledStore(HALF, THERE), (await storeForEmail(HALF))?.sid, await storeForEmail(THERE)], [HALF, store.sid, null]);
  }

  part("whose a folder is, not read, opens no store");
  redis.clear();
  broken = (command) => command[0] === "GET" && String(command[1]).startsWith("nl:store:folder-owner:");
  is("it is refused, and its name stays free", [await claimHandle(OLD, "maker", "Maker", "").then(() => "made", () => "threw"), await storeForEmail(OLD), await one("GET", "nl:store:handle:maker")], ["threw", null, null]);
  broken = undefined;

  part("folders that do not read are never guessed");
  const odd = await opened(OLD, "maker");
  const key = redis.keys().find((name) => /^nl:store:owner:[0-9a-f]{40}$/.test(name))!;
  const record = JSON.parse(String(await one("GET", key))) as Record<string, unknown>;
  const good = { files: "a".repeat(32), images: "b".repeat(24) };
  console.error = () => {};
  for (const [what, place, reads] of [
    ["whole", good, true],
    ["none", undefined, true],
    ["null", null, false],
    ["no files' folder", { images: good.images }, false],
    ["a files' folder of another shape", { ...good, files: "../x" }, false],
    ["no pictures' folder", { files: good.files }, false],
    ["a pictures' folder of another shape", { ...good, images: "b".repeat(23) }, false],
  ] as const) {
    await one("SET", key, JSON.stringify({ ...record, place }));
    is(`${what}: the store ${reads ? "reads" : "does not read"}`, await storeForRefExact(OLD).then((found) => found?.sid ?? null, () => "threw"), reads ? odd.sid : "threw");
    const page = await backupStoresPage(null, { stopAt: Date.now() + 10_000 }).then((found) => found.stores.map((row) => row.store), () => "threw");
    is(`${what}: ${reads ? "the backup names the same folder" : "nor does the backup name one"}`, page, reads ? [place ? good.files : await storeFolder(OLD)] : "threw");
  }
  console.error = quiet;

  part("whose a deleted store's folder was is forgotten last: a store opened there while the walk goes on has its own");
  {
    redis.clear();
    const leaving = await opened(OLD, "maker");
    const left = await filesFolder(leaving);
    await one("SET", countKey(left, month), 3);
    await moved(OLD, NEW);
    if (!(await deleteStore(NEW, queueDeleted)).ok) throw new Error("not deleted");
    await one("HSET", WALK_KEY, "started", 0);
    // The walk has read the last page of keys, and has not finished the store: somebody opens one at the old address.
    let since: Store | null = null;
    // Told of the folder's going in a way that is not read: the store waits to be finished again.
    broken = (command) => command[0] === "EVAL" && command.includes(`nl:store:folder-owner:${left}`);
    console.error = () => {};
    redis.pipeline = async (commands: (string | number)[][]) => {
      const replies = await served(commands);
      if (!since && commands.some((command) => command[0] === "HSET" && command[1] === WALK_KEY && command.includes("finish"))) since = await opened(OLD, "makeragain");
      return replies;
    };
    await eraseClosed(Date.now() + 20_000, finishClosed, Date.now() + 2 * 3_600_000);
    redis.pipeline = served;
    broken = undefined;
    is("a going that is not confirmed leaves the store to be finished again", await one("HLEN", BATCH_KEY), 1);
    await eraseClosed(Date.now() + 20_000, finishClosed, Date.now() + 2 * 3_600_000);
    console.error = quiet;
    is("and then it is finished", await one("HLEN", BATCH_KEY), 0);
    if (!since) throw new Error("the walk did not reach its end");
    is("the new one's folder is another", (await filesFolder(since)) === left, false);
    is("the walk erased the count, and whose the folder was once it was over", [await one("EXISTS", countKey(left, month)), await one("EXISTS", `nl:store:folder-owner:${left}`)], [0, 0]);
  }

  part("nor does a store opened at the address of one that never moved, whatever page of the walk names its folder's owner");
  for (const closed of [false, true]) {
    redis.clear();
    const gone = await opened(OLD, "maker");
    const left = await filesFolder(gone);
    const named = `nl:store:folder-owner:${left}`;
    await rememberFolderOwner(left, OLD);
    await one("SET", countKey(left, month), 3);
    if (closed) {
      await closeForErasure(OLD);
      await markDue(OLD, Date.now());
    } else if (!(await deleteStore(OLD, queueDeleted)).ok) throw new Error("not deleted");
    await one("HSET", WALK_KEY, "started", 0);
    // The walk in two pages: whose the folder is on the first, everything else on the second.
    let since: Store | null = null;
    redis.pipeline = async (commands: (string | number)[][]) => {
      if (commands.length !== 1 || commands[0][0] !== "SCAN") return served(commands);
      const [, keys] = (await one("SCAN", "0", "COUNT", 100_000)) as [string, string[]];
      if (String(commands[0][1]) === "0") return [["7", keys.filter((key) => key === named)]];
      since ??= await opened(OLD, "makeragain");
      return [["0", keys.filter((key) => key !== named)]];
    };
    await eraseClosed(Date.now() + 20_000, finishClosed, Date.now() + 2 * 3_600_000);
    redis.pipeline = served;
    if (!since) throw new Error("the walk did not reach its second page");
    is(`${closed ? "closed" : "deleted"}: the new one's folder is another`, (await filesFolder(since)) === left, false);
    is("the count of the one gone goes, with whose its folder was, and the store is finished",
      [await one("EXISTS", countKey(left, month)), await one("EXISTS", named), await one("HLEN", BATCH_KEY)], [0, 0, 0]);
  }

  part("a store given the folder once nobody was named as its owner keeps it, when the going is done again");
  for (const later of [false, true]) {
    redis.clear();
    const leaving = await opened(OLD, "maker");
    const left = await filesFolder(leaving);
    const named = `nl:store:folder-owner:${left}`;
    await moved(OLD, NEW);
    if (!(await deleteStore(NEW, queueDeleted)).ok) throw new Error("not deleted");
    await one("HSET", WALK_KEY, "started", 0);
    // The name goes and the answer is lost, so the store waits to be finished again.
    broken = (command) => command[0] === "EVAL" && command.includes(named);
    console.error = () => {};
    await eraseClosed(Date.now() + 20_000, finishClosed, Date.now() + 2 * 3_600_000);
    broken = undefined;
    console.error = quiet;
    is("nobody is named, and the store waits", [await one("EXISTS", named), await one("HLEN", BATCH_KEY)], [0, 1]);
    let since = await opened(OLD, "makeragain");
    await rememberFolderOwner(left, OLD);
    if (later) since = await moved(OLD, NEW);
    is("the store opened there has the folder", await filesFolder(since), left);
    await eraseClosed(Date.now() + 20_000, finishClosed, Date.now() + 2 * 3_600_000);
    is(later ? "it is still named, at the address it moved to" : "it is still named", [await one("GET", named), await one("HLEN", BATCH_KEY)], [later ? NEW : OLD, 0]);
  }

  part("whose a deleted store's folder is, not read, leaves the store to be finished again");
  {
    redis.clear();
    const gone = await opened(OLD, "maker");
    const named = `nl:store:folder-owner:${await filesFolder(gone)}`;
    await rememberFolderOwner(await filesFolder(gone), OLD);
    if (!(await deleteStore(OLD, queueDeleted)).ok) throw new Error("not deleted");
    await one("HSET", WALK_KEY, "started", 0);
    broken = (command) => command[0] === "GET" && command[1] === named;
    console.error = () => {};
    await eraseClosed(Date.now() + 20_000, finishClosed, Date.now() + 2 * 3_600_000);
    broken = undefined;
    console.error = quiet;
    is("it waits, with the name kept", [await one("GET", named), await one("HLEN", BATCH_KEY)], [OLD, 1]);
  }

  part("what a deleted store kept by its folder is erased, though a store is open at its address again");
  for (const own of [true, false]) {
    redis.clear();
    const gone = await opened(OLD, "maker");
    const left = await filesFolder(gone);
    if (own) await rememberFolderOwner(left, OLD);
    await one("SET", countKey(left, month), 3);
    const deleted = await deleteStore(OLD, queueDeleted);
    is("it is deleted", deleted.ok, true);
    const since = await opened(OLD, "makeragain");
    is(own ? "the one open now has another folder" : "the one open now has the same folder", (await filesFolder(since)) === left, !own);
    await one("SET", countKey(await filesFolder(since), month), 5);
    await one("HSET", WALK_KEY, "started", 0);
    await eraseClosed(Date.now() + 20_000, finishClosed, Date.now() + 2 * 3_600_000);
    is(own ? "the count of the one deleted goes, and the one open now keeps its own" : "a count that may be the open one's stays",
      [await one("EXISTS", countKey(left, month)), await one("EXISTS", countKey(await filesFolder(since), month))], [own ? 0 : 1, 1]);
  }
}

main().then(done, (error) => {
  console.error(error);
  process.exit(1);
});
