/**
 * Issue #4137 (Codex V, uploads/storage): deleting a folder of buyers' stamped copies listed the whole folder in one
 * go (every page the file store had, every name kept in memory) before deleting anything, so one try of one folder
 * could ask for any number of paid listings. Now a try lists at most STAMP_DROP_LIST_PAGES pages of a folder, deletes
 * what those pages named, and leaves the folder on the list until a try reaches its last page; later tries go on
 * from what is left, and the copies are all deleted in the end.
 *
 * Vercel Blob is stood in for in memory (tests/stamped-drop-retry-world.ts), listing a hundred names a page with a
 * cursor each, with a deletion that can take the test's own time; Redis is the repository's in-memory stand-in; every file is synthetic.
 */
import * as stamp from "@/lib/pdf-stamp";
import * as world from "./stamped-drop-retry-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const FOLDER = "0123456789abcdef0123456789abcdef";
const PAGE = 100;
const COPIES = 2_500;
const queued = async (folder: string) => (await redis.pipeline([["SISMEMBER", stamp.DROP_QUEUE, folder]]))[0] === 1;
const left = (folder: string) => [...world.files.keys()].filter((pathname) => pathname.startsWith(folder)).length;
// Read from the module, so this test also runs (and fails) on code without it.
const pages = (stamp as Record<string, unknown>).STAMP_DROP_LIST_PAGES as number | undefined;

async function main(): Promise<void> {
  redis.clear();
  world.listInPagesOf(PAGE);
  const file = { pathname: `stores/${FOLDER}/0000000001/Workbook.pdf`, name: "Workbook.pdf", contentType: "application/pdf" };
  const folder = stamp.copyFolder(file);
  for (let i = 0; i < COPIES; i += 1) world.files.set(`${folder}${String(i).padStart(6, "0")}.pdf`, new Uint8Array(1));
  await redis.pipeline([["SADD", stamp.DROP_QUEUE, folder]]);

  part("A try lists at most its pages of a folder, and the folder stays on the list until its last page");
  is("STAMP_DROP_LIST_PAGES is a whole number of pages", Number.isSafeInteger(pages) && (pages ?? 0) >= 1, true);
  const each = (pages ?? 1) * PAGE;
  let tries = 0;
  while (tries < 10 && (await queued(folder))) {
    world.listed.length = 0;
    const before = left(folder);
    const emptied = await stamp.retryStampDrops(1);
    tries += 1;
    is(`try ${tries}: at most ${pages} listing page(s) asked`, world.listed.length <= (pages ?? 1), true);
    is(`try ${tries}: deletes what its pages named, never more`, before - left(folder), Math.min(each, before));
    is(`try ${tries}: the folder stays listed while copies are left`, [emptied, await queued(folder)], left(folder) > 0 ? [0, true] : [1, false]);
  }
  is("every copy is deleted in the end", left(folder), 0);
  is(`over ${Math.ceil(COPIES / each)} tries`, tries, Math.ceil(COPIES / each));

  part("A removal empties the folder a part at a time too, putting it down for the tries after");
  const other = { pathname: `stores/${FOLDER}/0000000002/Guide.pdf`, name: "Guide.pdf", contentType: "application/pdf" };
  const otherFolder = stamp.copyFolder(other);
  for (let i = 0; i < each + 10; i += 1) world.files.set(`${otherFolder}${String(i).padStart(6, "0")}.pdf`, new Uint8Array(1));
  world.listed.length = 0;
  await stamp.dropStamped(other);
  is("its own folder lists at most its pages", world.listed.filter((call) => call.prefix === otherFolder).length <= (pages ?? 1), true);
  is("what was left is put down for later", [left(otherFolder), await queued(otherFolder)], [10, true]);
  await stamp.retryStampDrops(1);
  is("and the next try finishes it", [left(otherFolder), await queued(otherFolder)], [0, false]);

  part("A removal stopped midway leaves its folder on the list, which it wrote before its first deletion");
  const third = { pathname: `stores/${FOLDER}/0000000003/Notes.pdf`, name: "Notes.pdf", contentType: "application/pdf" };
  const thirdFolder = stamp.copyFolder(third);
  const fill = (into: string, count: number) => { for (let i = 0; i < count; i += 1) world.files.set(`${into}${String(i).padStart(6, "0")}.pdf`, new Uint8Array(1)); };
  fill(thirdFolder, 60);
  const seen: boolean[] = [];
  world.beforeDeletes(async () => { seen.push(await queued(thirdFolder)); });
  await stamp.dropStamped(third);
  is("on the list at each deletion, off it once the folder is empty", [seen, left(thirdFolder), await queued(thirdFolder)], [[true, true], 0, false]);

  part("And a try stops when its time is up, with one step done at least");
  const real = Date.now;
  let clock = real();
  Date.now = () => clock;
  try {
    fill(thirdFolder, 1_000);
    world.beforeDeletes(() => { clock += 2_000; });
    await stamp.dropStamped(third);
    is("a removal: three steps of fifty in five seconds", [1_000 - left(thirdFolder), await queued(thirdFolder)], [150, true]);
    await stamp.retryStampDrops(1, [], stamp.STAMP_DROP_AFTER_COPY_MS);
    is("after a buyer's copy: one step", [1_000 - left(thirdFolder), await queued(thirdFolder)], [200, true]);
    await stamp.retryStampDrops(1, [], 0);
    is("with no time at all: one step still, so each try moves on", 1_000 - left(thirdFolder), 250);
    fill(otherFolder, 1_000);
    await redis.pipeline([["SADD", stamp.DROP_QUEUE, otherFolder]]);
    await stamp.retryStampDrops(2, [], stamp.STAMP_DROP_AFTER_COPY_MS);
    is("and one folder of the two", 2_000 - left(thirdFolder) - left(otherFolder), 300);
    await redis.pipeline([["DEL", stamp.DROP_QUEUE]]);

    // A page of a hundred names takes two steps: the time ends with the first page, and the second is not asked for.
    world.listed.length = 0;
    world.beforeDeletes(() => { clock += 2_600; });
    await stamp.dropStamped(third);
    is("no page is asked for once the time is up", world.listed.length, 1);
    await redis.pipeline([["DEL", stamp.DROP_QUEUE]]);

    part("One copy that does not delete holds back only its own fifty of the page");
    for (const path of [...world.files.keys()]) world.files.delete(path);
    fill(thirdFolder, 100);
    world.beforeDeletes(() => {});
    world.failDeletes(1);
    await stamp.dropStamped(third);
    is("the other fifty go, and the folder is tried again", [left(thirdFolder), await queued(thirdFolder)], [50, true]);

    part("A removal of several files puts every folder down before it deletes a copy of any, or tries what was left before");
    fill(otherFolder, 10);
    const fourth = { pathname: `stores/${FOLDER}/0000000004/Index.pdf`, name: "Index.pdf", contentType: "application/pdf" };
    const fourthFolder = stamp.copyFolder(fourth);
    fill(fourthFolder, 10);
    const down: boolean[] = [];
    world.beforeDeletes(async () => { if (!down.length) down.push(await queued(otherFolder), await queued(fourthFolder)); });
    await stamp.dropStamped(other, { ...fourth, contentType: "image/png", name: "cover.png" }, fourth);
    is("both on the list at the first deletion", down, [true, true]);
    is("and all of it gone in the end, what was left before too", [left(otherFolder), left(fourthFolder), left(thirdFolder), (await redis.pipeline([["SCARD", stamp.DROP_QUEUE]]))[0]], [0, 0, 0, 0]);

    part("The five seconds are for all the files of a removal, with fifty copies at least asked of each");
    fill(otherFolder, 100);
    fill(fourthFolder, 100);
    world.beforeDeletes(() => { clock += 5_100; });
    await stamp.dropStamped(other, fourth);
    is("each kept its last fifty", [left(otherFolder), left(fourthFolder), await queued(otherFolder), await queued(fourthFolder)], [50, 50, true, true]);
    world.beforeDeletes(() => {});
    await stamp.dropStamped(other, fourth);

    part("A copy that could not be deleted, put down while a removal takes its folder off the list");
    const late = `${otherFolder}${"a".repeat(24)}/${other.name}`;
    const plain = redis.pipeline;
    let once = false;
    redis.pipeline = (async (commands: Parameters<typeof plain>[0]) => {
      if (!once && commands[0]?.[0] === "SREM") {
        once = true;
        world.files.set(late, new Uint8Array(1));
        world.failDeletes(1);
        await stamp.dropWrittenCopy(other, late);
      }
      return plain.call(redis, commands);
    }) as typeof redis.pipeline;
    await stamp.dropStamped(other);
    redis.pipeline = plain;
    is("it is still on the list", [once, left(late), await queued(late), await queued(otherFolder)], [true, 1, true, false]);
    is("not deleted by a new copy of the same file", [await stamp.retryStampDrops(5, [otherFolder]), left(late)], [0, 1]);
    is("and the next try deletes it", [await stamp.retryStampDrops(5), left(late), await queued(late)], [1, 0, false]);

    part("A removal's own folders, still on the list, never take the place of those left before");
    fill(thirdFolder, 1);
    await redis.pipeline([["SADD", stamp.DROP_QUEUE, otherFolder, fourthFolder, thirdFolder]]);
    is("the one left before is tried", [await stamp.retryStampDrops(1, [otherFolder, fourthFolder]), left(thirdFolder), await queued(thirdFolder)], [1, 0, false]);
    is("and no more than were asked for", [await stamp.retryStampDrops(1, ["another folder"]), (await redis.pipeline([["SCARD", stamp.DROP_QUEUE]]))[0]], [1, 1]);
  } finally {
    Date.now = real;
    world.beforeDeletes(() => {});
  }
  done();
}

void main();
