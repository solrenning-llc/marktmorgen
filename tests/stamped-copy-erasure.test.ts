/**
 * A buyer's stamped copies go when the buyer is deleted (board #5427, row #3312; the ALTO first written in
 * 13f87a3273, never merged).
 *
 * A stamped PDF or EPUB carries "Sold to <the buyer's address>" on every page (lib/pdf-stamp.ts). It is kept in the
 * store's folder, at a path made from the sale and the file, and before this fix only deleting the file it was made
 * from deleted it: deleting the person (lib/person-erasure.ts) left every copy, with the address in it, for as long
 * as the product kept its file. Now each copy kept is noted under the person first (stampedCopiesOf), deleting the
 * person deletes each one with its record, and an answer about the note that is not read exactly leaves the erasure
 * unfinished, never done with a copy left.
 *
 * Real erasure, real stamping; Vercel Blob in memory (tests/stamped-drop-retry-world.ts), in-memory Redis. Nothing
 * real is reached.
 */
import { PDFDocument } from "pdf-lib";
import * as stamp from "@/lib/pdf-stamp";
import { erasePerson, erasureScope } from "@/lib/person-erasure";
import { copyPerson } from "@/lib/person-copy";
import { PERSON_DATA } from "@/lib/person-data";
import { COPIES_PER_PERSON, COPY_NOTE_BYTES, COPY_NOTE_UNITS, COPY_PATH_MOST, UNNOTE_PAGE, UNNOTE_PAGES_PER_CALL } from "@/lib/stamp-cost-rules";
import { ERASE_STAMPED } from "@/lib/erasure-rules";
import { RECORD_BYTES_MOST } from "@/lib/backup-deletions";
import { takeDataCommands } from "@/lib/store-data";
import type { ProductFile } from "@/lib/product-file";
import { noteTaskUpload, sweepTaskUploads } from "@/lib/assignment";
import { claimHandle, ensureListId, ensureStatsId, setSubscription, storeForEmail } from "@/lib/store";
import { storeLiveFence } from "@/lib/store-live-cache";
import { paidPeriod } from "./billing-period-fixture";
import * as world from "./stamped-drop-retry-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const FOLDER = "0123456789abcdef0123456789abcdef";
const meter = { take: async () => true, give: async () => {} };

async function pdfFile(name: string, at: string): Promise<ProductFile> {
  const doc = await PDFDocument.create();
  doc.addPage([300, 400]);
  const pdf = await doc.save();
  const pathname = `stores/${FOLDER}/${name.replace(/\W/g, "")}/${name}`;
  world.files.set(pathname, pdf);
  return { pathname, name, bytes: pdf.byteLength, contentType: "application/pdf", addedAt: at };
}

async function main(): Promise<void> {
  redis.clear();
  const owner = "stamp-erasure@example.com";
  await claimHandle(owner, "stamperasure", "Stamp Erasure", "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  await setSubscription(owner, { customerId: "cus_StampErasure01", subscriptionId: "sub_StampErasure01", active: true, tier: "scale", period: paidPeriod() });
  const shop = await storeForEmail(owner);
  if (!shop?.statsId) throw new Error("fixture: no store");

  const maya = { reference: "cs_test_m4Y8a1B2c3D4", email: "maya@example.com", paidAt: Date.UTC(2026, 10, 20) / 1000 };
  const lee = { reference: "cs_test_l7E3e9F1g2H5", email: "lee@example.com", paidAt: Date.UTC(2026, 10, 21) / 1000 };
  const book = await pdfFile("Workbook.pdf", "2026-11-20T12:00:01.000Z");
  const guide = await pdfFile("Guide.pdf", "2026-11-20T12:00:02.000Z");

  part("Deleting a buyer deletes every stamped copy made for them, with its record");
  const mine = await Promise.all([book, guide].map((file) => stamp.stampedDelivery(file, maya, shop, meter)));
  const theirs = await stamp.stampedDelivery(book, lee, shop, meter);
  const paths = mine.map((answer) => (answer.kind === "kept" ? answer.copy.pathname : ""));
  const other = theirs.kind === "kept" ? theirs.copy.pathname : "";
  is("control: both of Maya's copies are kept, with her address in them", [mine.map((a) => a.kind), paths.every((p) => world.files.has(p))], [["kept", "kept"], true]);
  is("control: Lee's copy is kept too", [theirs.kind, world.files.has(other)], ["kept", true]);
  const copy = await copyPerson((await erasureScope(shop, maya.email))!);
  const listed = copy.sections.find((s) => s.module === "lib/pdf-stamp.ts")?.records as { stampedCopyOf: string }[] | undefined;
  is("her copy of her data names her stamped copies", listed?.map((r) => r.stampedCopyOf).sort(), ["Guide.pdf", "Workbook.pdf"]);
  const result = await erasePerson(shop, maya.email, { kind: "person" });
  is("the deletion is done", result.ok, true);
  is("her copies are gone from the file store", paths.map((p) => world.files.has(p)), [false, false]);
  is("and their records", (await redis.pipeline([["GET", stamp.copyKey(maya.reference, book)], ["GET", stamp.copyKey(maya.reference, guide)]])), [null, null]);
  is("another buyer's copy of the same file is kept", [world.files.has(other), typeof (await redis.pipeline([["GET", stamp.copyKey(lee.reference, book)]]))[0]], [true, "string"]);
  is("the confirmation counts the copies", result.ok ? result.parts.find((p) => p.module === "lib/pdf-stamp.ts")?.records : null, 2);
  is("lib/person-data.ts says so", PERSON_DATA.some((line) => line.file === "lib/pdf-stamp.ts" && line.how === "erased"), true);

  part("A copy handed over again after the deletion is noted again, and the next deletion finds it");
  const again = await stamp.stampedDelivery(book, maya, shop, meter);
  is("control: a new copy is made", [again.kind, again.kind === "kept" && world.files.has(again.copy.pathname)], ["kept", true]);
  is("the next deletion deletes it", [(await erasePerson(shop, maya.email, { kind: "person" })).ok, world.files.has(paths[0])], [true, false]);

  part("A note that is not read exactly: the deletion is not done, and the copy stays to be deleted by the next try");
  const kept = await stamp.stampedDelivery(guide, lee, shop, meter);
  const leeGuide = kept.kind === "kept" ? kept.copy.pathname : "";
  const real = redis.pipeline.bind(redis);
  const who = stamp.stampedCopiesKey(shop.sid, lee.email);
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands.length === 1 && commands[0][0] === "SMEMBERS" && commands[0][1] === who ? [["not", 1]] : real(commands)) as typeof redis.pipeline;
  let unknown;
  try {
    unknown = await erasePerson(shop, lee.email, { kind: "person" });
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("never answered done", [unknown.ok, !unknown.ok && unknown.reason === "incomplete" ? unknown.failed.includes("lib/pdf-stamp.ts") : false], [false, true]);
  is("control: the copies are still there, still noted", [world.files.has(other), world.files.has(leeGuide)], [true, true]);
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands.some((c) => c[0] === "SADD" && c.includes(leeGuide)) ? commands.map(() => "OK") : real(commands)) as typeof redis.pipeline;
  let unkept;
  try {
    unkept = await erasePerson(shop, lee.email, { kind: "person" });
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("nor when their paths could not be kept for a repeat first: the notes that find them stay", [unkept.ok, !unkept.ok && unkept.reason === "incomplete" ? unkept.failed : [], Number((await redis.pipeline([["SCARD", who]]))[0])], [false, ["lib/pdf-stamp.ts"], 2]);
  const retried = await erasePerson(shop, lee.email, { kind: "person" });
  is("pressed again, it finishes and deletes both", [retried.ok, world.files.has(other), world.files.has(leeGuide)], [true, false, false]);

  part("A store whose note cannot be confirmed never keeps a copy it could not find again");
  const pat = { reference: "cs_test_p1A2t3Q4r5S6", email: "pat@example.com", paidAt: Date.UTC(2026, 10, 22) / 1000 };
  const patWho = stamp.stampedCopiesKey(shop.sid, pat.email);
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands.some((c) => c[0] === "SADD" && c[1] === patWho) ? commands.map(() => "OK") : real(commands)) as typeof redis.pipeline;
  let unnoted;
  try {
    unnoted = await stamp.stampedDelivery(book, pat, shop, meter);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  const unkeptAt = `${stamp.copyFolder(book)}`;
  is("the copy is sent stamped, not kept", [unnoted.kind, [...world.files.keys()].filter((p) => p.startsWith(unkeptAt)).length], ["fly", 0]);

  part("A deletion that read the note between the note and the write: the copy written is deleted again, and sent unkept");
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands[0][0] === "SISMEMBER" && commands[0][1] === patWho ? commands.map(() => 0) : real(commands)) as typeof redis.pipeline;
  let raced;
  try {
    raced = await stamp.stampedDelivery(book, pat, shop, meter);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("sent stamped, nothing left in the file store", [raced.kind, [...world.files.keys()].filter((p) => p.startsWith(unkeptAt)).length], ["fly", 0]);

  part(`At most ${COPIES_PER_PERSON} copies noted for one person: past them a copy is stamped on the fly and not kept`);
  await redis.pipeline([["DEL", patWho], ["SADD", patWho, ...Array.from({ length: COPIES_PER_PERSON }, (_, i) => `nl:stamp:copy:${String(i).padStart(40, "0")} stores/${FOLDER}/stamped/${"a".repeat(24)}/${"b".repeat(24)}/n${i}.pdf`)]]);
  const past = await stamp.stampedDelivery(guide, pat, shop, meter);
  is("sent on the fly", past.kind, "fly");
  is("not noted, and nothing kept", [Number((await redis.pipeline([["SCARD", patWho]]))[0]), [...world.files.keys()].filter((p) => p.startsWith(stamp.copyFolder(guide))).length], [COPIES_PER_PERSON, 0]);

  part("A copy whose path is longer than a note may hold is not kept");
  const longName = await pdfFile(`${"L".repeat(COPY_PATH_MOST)}.pdf`, "2026-11-20T12:00:07.000Z");
  const long = await stamp.stampedDelivery(longName, { reference: "cs_test_z9A8m7Q6r5T4", email: "zoe@example.com", paidAt: Date.UTC(2026, 10, 23) / 1000 }, shop, meter);
  is("sent on the fly, nothing kept", [long.kind, [...world.files.keys()].filter((p) => p.startsWith(stamp.copyFolder(longName))).length], ["fly", 0]);

  part("What the note and its deletion cost stays inside what is counted for them");
  const member = 54 + 1 + COPY_PATH_MOST;
  // A note is in two places: the buyer's note, and its file's list after the buyer's 32-byte key and a space.
  const entry = 32 + 1 + member;
  const listKey = stamp.stampedFileKey(shop.sid, book).length;
  is("a note's room covers its member, its file's entry and both sets' own overhead", COPY_NOTE_BYTES >= member + entry + 2 * 64, true);
  is("an erasure's bytes cover every copy at its longest, its file's entry and list's key too", COPIES_PER_PERSON * (2 * member + 4 * COPY_PATH_MOST + 2 * 54 + RECORD_BYTES_MOST + entry + listKey) <= ERASE_STAMPED[1], true);
  is("and its commands, one SREM a file's list at most one a copy", 1 + 1 + 2 + takeDataCommands(1) + 2 + 4 + COPIES_PER_PERSON + 1 <= ERASE_STAMPED[0], true);
  const sent: string[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    sent.push(...commands.map((c) => String(c[0])));
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    const found = await stamp.stampedCopiesOf(shop.sid, pat.email);
    await stamp.forgetStampedPerson(shop, pat.email, found);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  // Pat's fifty notes name one file, so one list's SREM.
  is("measured: the note read, its records and members deleted, its file's entries taken off, its room given back", sent.length <= 5 + takeDataCommands(1) && sent.includes("SMEMBERS") && sent.includes("SREM"), true);

  // Claude 5 iYwjc's MÉDIO on #5475 @4f980f9bee: removing or replacing a file deleted its copies but left every buyer's
  // note of them, for good: each kept its room in the store's data room and one of the buyer's places, and the buyer's
  // copy of their data still named the deleted file.
  part("Removing a file takes its copies out of every buyer's note, frees their places and gives their room back");
  const slot = async () => Number((await redis.pipeline([["HGET", `nl:data:${shop.sid}`, "stamp:who"]]))[0] ?? 0);
  const sam = { reference: "cs_test_s9A8m7Q6r5T4", email: "sam@example.com", paidAt: Date.UTC(2026, 10, 23) / 1000 };
  const kim = { reference: "cs_test_k1I2m3Q4r5T6", email: "kim@example.com", paidAt: Date.UTC(2026, 10, 23) / 1000 };
  const samWho = stamp.stampedCopiesKey(shop.sid, sam.email);
  const notes = await pdfFile("Notes.pdf", "2026-11-20T12:00:05.000Z");
  const map = await pdfFile("Map.pdf", "2026-11-20T12:00:06.000Z");
  const before = await slot();
  const handed = await Promise.all([stamp.stampedDelivery(notes, sam, shop, meter), stamp.stampedDelivery(map, sam, shop, meter), stamp.stampedDelivery(notes, kim, shop, meter)]);
  is("control: three copies kept and noted, their room counted", [handed.map((a) => a.kind), Number((await redis.pipeline([["SCARD", samWho]]))[0]), (await slot()) - before], [["kept", "kept", "kept"], 2, 3 * COPY_NOTE_BYTES]);
  await stamp.dropStamped(notes, shop);
  const left = await stamp.stampedCopiesOf(shop.sid, sam.email);
  is("Sam's note keeps only the copy of the file still on sale: one of his places is free again", left.paths.map((p) => p.slice(p.lastIndexOf("/") + 1)), ["Map.pdf"]);
  is("Kim's note is empty", (await stamp.stampedCopiesOf(shop.sid, kim.email)).members, []);
  is("the room of the two removed notes is given back", (await slot()) - before, COPY_NOTE_BYTES);
  is("the file's own list of notes is gone, and nothing waits on the queue", [Number((await redis.pipeline([["EXISTS", stamp.stampedFileKey(shop.sid, notes)]]))[0]), (await redis.pipeline([["SMEMBERS", stamp.UNNOTE_QUEUE]]))[0]], [0, []]);
  const samCopy = await copyPerson((await erasureScope(shop, sam.email))!);
  const samListed = samCopy.sections.find((s) => s.module === "lib/pdf-stamp.ts")?.records as { stampedCopyOf: string }[] | undefined;
  is("Sam's copy of his data no longer names the removed file", samListed?.map((r) => r.stampedCopyOf), ["Map.pdf"]);

  part("Deleting a buyer also takes their copies off each file's list of notes, and gives their room back");
  is("control: the map's list holds Sam's copy", Number((await redis.pipeline([["SCARD", stamp.stampedFileKey(shop.sid, map)]]))[0]), 1);
  is("the notes are forgotten", await stamp.forgetStampedPerson(shop, sam.email, left), 1);
  is("no entry is left on the map's list, and the room is back", [Number((await redis.pipeline([["EXISTS", stamp.stampedFileKey(shop.sid, map)]]))[0]), (await slot()) - before], [0, 0]);

  part("A removed file with more notes than one call takes is finished by the next calls, never reported done early");
  const big = await pdfFile("Big.pdf", "2026-11-20T12:00:03.000Z");
  const bigList = stamp.stampedFileKey(shop.sid, big);
  const bigFolder = stamp.copyFolder(big);
  const call = UNNOTE_PAGE * UNNOTE_PAGES_PER_CALL;
  const many = 2 * call + 1;
  const people = Array.from({ length: many }, (_, i) => `${i.toString(16).padStart(32, "0")}`);
  const members = people.map((_, i) => `nl:stamp:copy:${i.toString(16).padStart(40, "0")} ${bigFolder}${i.toString(16).padStart(24, "0")}/Big.pdf`);
  await redis.pipeline([
    ["SADD", bigList, ...people.map((p, i) => `${p} ${members[i]}`)],
    ...people.map((p, i) => ["SADD", `nl:stamp:who:${shop.sid}:${p}`, members[i]]),
    ["HINCRBY", `nl:data:${shop.sid}`, "stamp:who", many * COPY_NOTE_BYTES],
    ["HINCRBY", `nl:data:${shop.sid}`, "#", many * COPY_NOTE_BYTES],
  ]);
  const roomBefore = await slot();
  await stamp.dropStamped(big, shop);
  is("one call takes out at most its pages, and puts the rest down to finish", [Number((await redis.pipeline([["SCARD", bigList]]))[0]), (await redis.pipeline([["SMEMBERS", stamp.UNNOTE_QUEUE]]))[0]], [call + 1, [`${shop.sid} ${bigFolder.split("/")[3]}`]]);
  is("the room of every note taken out is back", roomBefore - (await slot()), call * COPY_NOTE_BYTES);
  is("a next call that does not finish it says so, and it stays on the queue", [await stamp.retryUnnotes(1), Number((await redis.pipeline([["SCARD", bigList]]))[0]), ((await redis.pipeline([["SMEMBERS", stamp.UNNOTE_QUEUE]]))[0] as string[]).length], [0, 1, 1]);
  const next = await stamp.stampedDelivery(guide, kim, shop, meter);
  is("control: the next kept copy is kept", next.kind, "kept");
  is("and it finishes the rest: the list is gone, the queue empty, every note out", [Number((await redis.pipeline([["EXISTS", bigList]]))[0]), (await redis.pipeline([["SMEMBERS", stamp.UNNOTE_QUEUE]]))[0], Number((await redis.pipeline([["SCARD", `nl:stamp:who:${shop.sid}:${people[many - 1]}`]]))[0])], [0, [], 0]);
  is("and the last note's room is back (Kim's new note counted instead)", roomBefore + COPY_NOTE_BYTES - (await slot()), many * COPY_NOTE_BYTES);

  part("An answer about the file's list that is not read exactly: the notes stay, the work stays on the queue, nothing is given back early");
  const odd = await pdfFile("Odd.pdf", "2026-11-20T12:00:04.000Z");
  const oddCopy = await stamp.stampedDelivery(odd, kim, shop, meter);
  is("control: kept and noted", [oddCopy.kind, Number((await redis.pipeline([["SCARD", stamp.stampedFileKey(shop.sid, odd)]]))[0])], ["kept", 1]);
  const oddRoom = await slot();
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands.some((c) => c[0] === "SREM" && c[1] === stamp.stampedFileKey(shop.sid, odd)) ? commands.map(() => "OK") : real(commands)) as typeof redis.pipeline;
  try {
    await stamp.dropStamped(odd, shop);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("the room is not given back on an unknown answer", await slot(), oddRoom);
  is("the file stays on the queue to be finished", ((await redis.pipeline([["SMEMBERS", stamp.UNNOTE_QUEUE]]))[0] as string[]).length, 1);
  await redis.pipeline([["SADD", stamp.UNNOTE_QUEUE, "not an item"]]);
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands.some((c) => c[0] === "SREM" && c[1] === stamp.UNNOTE_QUEUE) ? commands.map(() => "OK") : real(commands)) as typeof redis.pipeline;
  const unsure = await stamp.retryUnnotes(2).then(() => "done", (error: unknown) => (error as Error).name).finally(() => { redis.pipeline = real as typeof redis.pipeline; });
  is("an item whose removal from the queue is not confirmed is never called finished", unsure, "UnknownReplyError");
  await redis.pipeline([["SREM", stamp.UNNOTE_QUEUE, "not an item"], ["SADD", stamp.UNNOTE_QUEUE, `${shop.sid} ${stamp.copyFolder(odd).split("/")[3]}`]]);
  const later = await stamp.stampedDelivery(map, kim, shop, meter);
  is("control: the next copy is kept (its own note counted)", later.kind, "kept");
  is("and it finishes the removed file's notes", [(await redis.pipeline([["SMEMBERS", stamp.UNNOTE_QUEUE]]))[0], Number((await redis.pipeline([["EXISTS", stamp.stampedFileKey(shop.sid, odd)]]))[0]), oddRoom + COPY_NOTE_BYTES - (await slot())], [[], 0, COPY_NOTE_BYTES]);
  part("A copy found with no note is noted before it is handed over, and given no record");
  const ann = { reference: "cs_test_a1N2n3A4b5C6", email: "ann@example.com", paidAt: Date.UTC(2026, 10, 24) / 1000 };
  const annWho = stamp.stampedCopiesKey(shop.sid, ann.email);
  const atlas = await pdfFile("Atlas.pdf", "2026-11-20T12:00:08.000Z");
  const fence = await storeLiveFence(shop);
  const run = async (...command: (string | number)[]) => (await redis.pipeline([command]))[0];
  const annFirst = await stamp.stampedDelivery(atlas, ann, shop, meter, fence);
  const annPath = annFirst.kind === "kept" ? annFirst.copy.pathname : "";
  const annRecord = stamp.copyKey(ann.reference, atlas);
  is("control: kept, noted and recorded", [annFirst.kind, await run("SCARD", annWho), typeof (await run("GET", annRecord))], ["kept", 1, "string"]);
  // As a deletion leaves it when the file could not be deleted: its note and record gone, the file waiting for the daily job.
  await redis.pipeline([["DEL", annWho], ["DEL", stamp.stampedFileKey(shop.sid, atlas)], ["DEL", annRecord]]);
  const asked: number[] = [];
  const counted = { take: async (units: number) => (asked.push(units), true), give: async () => {} };
  const found = await stamp.stampedDelivery(atlas, ann, shop, counted, fence);
  is("the same copy is handed over, noted again, its note paid for first", [found.kind === "kept" && found.copy.pathname === annPath, await run("SCARD", annWho), asked], [true, 1, [COPY_NOTE_UNITS]]);
  is("no record names a file that may be about to go", await run("GET", annRecord), null);
  asked.length = 0;
  const twice = await stamp.stampedDelivery(atlas, ann, shop, counted, fence);
  is("the next download finds the note: nothing more to pay, still no record", [twice.kind, asked, await run("GET", annRecord)], ["kept", [], null]);
  is("so the buyer's next deletion deletes it", [(await erasePerson(shop, ann.email, { kind: "person" })).ok, world.files.has(annPath)], [true, false]);
  const remade = await stamp.stampedDelivery(atlas, ann, shop, meter, fence);
  is("control: once the file is gone, the next download makes the copy again", [remade.kind, world.files.has(annPath), typeof (await run("GET", annRecord))], ["kept", true, "string"]);
  await redis.pipeline([["DEL", annWho], ["DEL", stamp.stampedFileKey(shop.sid, atlas)], ["DEL", annRecord]]);
  const refused = await stamp.stampedDelivery(atlas, ann, shop, { take: async (units: number) => units !== COPY_NOTE_UNITS, give: async () => {} }, fence);
  is("a note that is not paid for is not written, and the copy found is not handed over", [refused.kind === "kept" && (await run("GET", annRecord)) === null, Number(await run("SCARD", annWho))], [false, 1]);
  await redis.pipeline([["DEL", annWho], ["DEL", stamp.stampedFileKey(shop.sid, atlas)], ["DEL", annRecord]]);

  part("A copy recorded before copies were noted is noted at the buyer's next download, so their deletion finds it");
  const joy = { reference: "cs_test_j1O2y3A4b5C6", email: "joy@example.com", paidAt: Date.UTC(2026, 10, 24) / 1000 };
  const joyWho = stamp.stampedCopiesKey(shop.sid, joy.email);
  const joyRecord = stamp.copyKey(joy.reference, atlas);
  const joyFirst = await stamp.stampedDelivery(atlas, joy, shop, meter, fence);
  const joyPath = joyFirst.kind === "kept" ? joyFirst.copy.pathname : "";
  is("control: a copy made now has a record that says it is noted, and the word stays out of the answer", [(JSON.parse(String(await run("GET", joyRecord))) as { noted?: unknown }).noted, "noted" in (joyFirst as { copy: object }).copy], [true, false]);
  asked.length = 0;
  const fromRecord = await stamp.stampedDelivery(atlas, joy, shop, counted, fence);
  is("control: it is handed over from the record", [fromRecord, asked], [joyFirst, []]);
  // As it was before: the copy and its record, with no note and nothing said of one.
  await redis.pipeline([["DEL", joyWho], ["DEL", stamp.stampedFileKey(shop.sid, atlas)], ["SET", joyRecord, JSON.stringify((joyFirst as { copy: object }).copy)]]);
  const old = await stamp.stampedDelivery(atlas, joy, shop, counted, fence);
  is("the same copy is handed over, noted now, its note paid for", [old.kind === "kept" && old.copy.pathname === joyPath, await run("SCARD", joyWho), asked], [true, 1, [COPY_NOTE_UNITS]]);
  is("so their deletion deletes the copy and its record", [(await erasePerson(shop, joy.email, { kind: "person" })).ok, world.files.has(joyPath), await run("GET", joyRecord)], [true, false, null]);
  await redis.pipeline([["DEL", stamp.stampedFileKey(shop.sid, atlas)]]);

  part("A write whose answer was lost is checked against the note too");
  const ben = { reference: "cs_test_b1E2n3B4c5D6", email: "ben@example.com", paidAt: Date.UTC(2026, 10, 24) / 1000 };
  const benWho = stamp.stampedCopiesKey(shop.sid, ben.email);
  const benCopies = () => [...world.files.keys()].filter((path) => path.startsWith(stamp.copyFolder(guide)) && !leftBefore.has(path)).length;
  const leftBefore = new Set(world.files.keys());
  world.loseAnswers(1);
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands[0][0] === "SISMEMBER" && commands[0][1] === benWho ? [0, ...commands.slice(1).map(() => null)] : real(commands)) as typeof redis.pipeline;
  let lost;
  try {
    lost = await stamp.stampedDelivery(guide, ben, shop, meter, fence);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("the copy that landed is deleted again, and one is sent unkept", [lost.kind, benCopies()], ["fly", 0]);

  part("A store being deleted keeps no new note and no new copy");
  const cat = { reference: "cs_test_c1A2t3C4d5E6", email: "cat@example.com", paidAt: Date.UTC(2026, 10, 24) / 1000 };
  const catWho = stamp.stampedCopiesKey(shop.sid, cat.email);
  const listBefore = await run("SCARD", stamp.stampedFileKey(shop.sid, guide));
  for (const [label, begin, end] of [
    ["its deletion begun", ["HSET", fence.erasing, fence.field, Date.now()], ["HDEL", fence.erasing, fence.field]],
    ["its id gone", ["DEL", fence.live], ["SET", fence.live, fence.ref]],
  ] as const) {
    await run(...begin);
    const late = await stamp.stampedDelivery(guide, cat, shop, meter, fence);
    is(`${label}: sent unkept, no copy and no note left`, [late.kind, benCopies(), Number(await run("SCARD", catWho)), await run("SCARD", stamp.stampedFileKey(shop.sid, guide))], ["fly", 0, 0, listBefore]);
    await run(...end);
  }
  is("control: with the store live again the copy is kept", (await stamp.stampedDelivery(guide, cat, shop, meter, fence)).kind, "kept");

  part("One buyer's copy that could not be deleted never takes another buyer's with it");
  const eve = { reference: "cs_test_e1V2e3E4f5G6", email: "eve@example.com", paidAt: Date.UTC(2026, 10, 24) / 1000 };
  const fay = { reference: "cs_test_f1A2y3F4g5H6", email: "fay@example.com", paidAt: Date.UTC(2026, 10, 24) / 1000 };
  const almanac = await pdfFile("Almanac.pdf", "2026-11-20T12:00:10.000Z");
  const evesFirst = await stamp.stampedDelivery(almanac, eve, shop, meter, fence);
  const evePath = evesFirst.kind === "kept" ? evesFirst.copy.pathname : "";
  const fayWho = stamp.stampedCopiesKey(shop.sid, fay.email);
  const fayAt = () => [...world.files.keys()].filter((path) => path.startsWith(stamp.copyFolder(almanac)) && path !== evePath);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0][0] !== "SISMEMBER" || commands[0][1] !== fayWho) return real(commands);
    world.failDeletes(1);
    return [0, ...commands.slice(1).map(() => null)];
  }) as typeof redis.pipeline;
  let fays;
  try {
    fays = await stamp.stampedDelivery(almanac, fay, shop, meter, fence);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  const fayPath = fayAt()[0];
  is("control: hers is sent unkept, and its file could not be deleted", [fays.kind, fayAt().length], ["fly", 1]);
  await stamp.retryStampDrops(5);
  is("the other buyer's copy stays", [world.files.has(evePath), (await stamp.stampedDelivery(almanac, eve, shop, meter, fence)).kind], [true, "kept"]);
  const sweep = () => sweepTaskUploads(async (gone) => void gone.forEach((path) => world.files.delete(path)));
  await sweep();
  is("and the daily job deletes hers alone", [world.files.has(evePath), world.files.has(fayPath)], [true, false]);

  part("A copy made again where the daily job was to delete an earlier one is not deleted by it");
  const fayRecord = stamp.copyKey(fay.reference, almanac);
  await noteTaskUpload(fayPath, 0);
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands[0][0] === "ZREM" && commands[0][2] === fayPath ? ["1"] : real(commands)) as typeof redis.pipeline;
  try {
    await stamp.stampedDelivery(almanac, fay, shop, meter, fence);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("while it is not known to be off the job's list, no record names it", [world.files.has(fayPath), await run("GET", fayRecord)], [true, null]);
  world.files.delete(fayPath);
  const fayAgain = await stamp.stampedDelivery(almanac, fay, shop, meter, fence);
  await sweep();
  is("off the list, it is recorded and stays", [fayAgain.kind, world.files.has(fayPath), typeof (await run("GET", fayRecord))], ["kept", true, "string"]);

  part("The buyer's deletion runs whole just before the copy's record is written: neither stays");
  const gus = { reference: "cs_test_g1U2s3G4h5J6", email: "gus@example.com", paidAt: Date.UTC(2026, 10, 24) / 1000 };
  const gusRecord = stamp.copyKey(gus.reference, almanac);
  let deleted: boolean | null = null;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (deleted === null && commands[0][0] === "SET" && commands[0][1] === gusRecord) {
      deleted = false;
      deleted = (await erasePerson(shop, gus.email, { kind: "person" })).ok;
    }
    return real(commands);
  }) as typeof redis.pipeline;
  let guss;
  try {
    guss = await stamp.stampedDelivery(almanac, gus, shop, meter, fence);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("sent unkept, with no record of a file that is gone", [deleted, guss.kind, await run("GET", gusRecord)], [true, "fly", null]);

  part("Copies that could not be deleted with their file keep their buyers' notes until they are gone");
  const dee = { reference: "cs_test_d1E2e3D4e5F6", email: "dee@example.com", paidAt: Date.UTC(2026, 10, 24) / 1000 };
  const deeWho = stamp.stampedCopiesKey(shop.sid, dee.email);
  const deeFile = await pdfFile("Diary.pdf", "2026-11-20T12:00:09.000Z");
  const deeCopy = await stamp.stampedDelivery(deeFile, dee, shop, meter, fence);
  const deePath = deeCopy.kind === "kept" ? deeCopy.copy.pathname : "";
  world.failDeletes(1);
  await stamp.dropStamped(deeFile, shop);
  is("control: the copy is still in the file store", world.files.has(deePath), true);
  is("still noted under the buyer", await run("SCARD", deeWho), 1);
  is("a try to take the notes out waits for the folder", [await stamp.retryUnnotes(5), await run("SCARD", deeWho)], [0, 1]);
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands[0][0] === "SISMEMBER" && commands[0][1] === stamp.DROP_QUEUE ? ["0"] : real(commands)) as typeof redis.pipeline;
  try {
    await stamp.retryUnnotes(5).catch(() => 0);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("nor on an answer that is not read exactly", await run("SCARD", deeWho), 1);
  await stamp.retryStampDrops(5);
  is("the folder emptied, the notes go too", [world.files.has(deePath), await stamp.retryUnnotes(5), Number(await run("SCARD", deeWho)), (await run("SMEMBERS", stamp.UNNOTE_QUEUE))], [false, 1, 0, []]);

  part("A file removed while a buyer's download is making its copy: no copy is left that a deletion cannot find");
  const eva = { reference: "cs_test_e4V5a6B7c8D9", email: "eva@example.com", paidAt: Date.UTC(2026, 10, 25) / 1000 };
  const deck = await pdfFile("Deck.pdf", "2026-11-20T12:00:10.000Z");
  await stamp.stampedDelivery(deck, lee, shop, meter, fence);
  const deckCopies = () => [...world.files.keys()].filter((p) => p.startsWith(stamp.copyFolder(deck))).length;
  is("control: another buyer's copy is kept", deckCopies(), 1);
  // Their download reads the file before it is removed, and writes its copy once the folder has been emptied.
  let late: Awaited<ReturnType<typeof stamp.stampedDelivery>> | null = null;
  let begun = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!begun && commands[0][0] === "SRANDMEMBER" && commands[0][1] === stamp.stampedFileKey(shop.sid, deck)) {
      begun = true;
      late = await stamp.stampedDelivery(deck, eva, shop, meter, fence);
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    await stamp.dropStamped(deck, shop);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("the buyer gets one made for that download, and none is left", [(late as { kind: string } | null)?.kind, deckCopies(), await run("GET", stamp.copyKey(eva.reference, deck))], ["fly", 0, null]);
  is("no note is left either, nor the file on the list to be tried again", [await run("SCARD", stamp.stampedCopiesKey(shop.sid, eva.email)), await run("SCARD", stamp.stampedFileKey(shop.sid, deck)), await run("SMEMBERS", stamp.UNNOTE_QUEUE)], [0, 0, []]);

  part("A removed file that could not be put down keeps its notes, so a deletion still finds what is left");
  const globe = await pdfFile("Globe.pdf", "2026-11-20T12:00:11.000Z");
  await stamp.stampedDelivery(globe, eva, shop, meter, fence);
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "SADD" && commands[0][1] === stamp.UNNOTE_QUEUE ? ["OK"] : real(commands))) as typeof redis.pipeline;
  try {
    await stamp.dropStamped(globe, shop);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("the copy is gone and its note is kept", [[...world.files.keys()].some((p) => p.startsWith(stamp.copyFolder(globe))), await run("SCARD", stamp.stampedCopiesKey(shop.sid, eva.email))], [false, 1]);

  part("Two downloads of one sale at once, and the second cannot read the note after it wrote");
  const flo = { reference: "cs_test_f5L6o7P8q9R0", email: "flo@example.com", paidAt: Date.UTC(2026, 10, 26) / 1000 };
  const score = await pdfFile("Score.pdf", "2026-11-20T12:00:12.000Z");
  const scoreRecord = stamp.copyKey(flo.reference, score);
  let first: string | null = null;
  let unread = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    // The first download runs whole while the second, which found no record, is about to note its own.
    if (first === null && commands[0][0] === "SADD" && commands[0][1] === stamp.stampedCopiesKey(shop.sid, flo.email)) {
      first = "";
      first = (await stamp.stampedDelivery(score, flo, shop, meter, fence)).kind;
      unread = 1;
    }
    if (unread === 1 && commands[0][0] === "SISMEMBER" && commands[0][1] === stamp.stampedCopiesKey(shop.sid, flo.email)) {
      unread = 2;
      throw new Error("synthetic: nothing answers");
    }
    return real(commands);
  }) as typeof redis.pipeline;
  let second;
  try {
    second = await stamp.stampedDelivery(score, flo, shop, meter, fence);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("the copy goes with the record the first one wrote", [first, unread, second.kind, await run("GET", scoreRecord)], ["kept", 2, "fly", null]);
  const third = await stamp.stampedDelivery(score, flo, shop, meter, fence);
  is("so the next download has a file", [third.kind, third.kind === "kept" && world.files.has(third.copy.pathname)], ["kept", true]);

  part("A download that notes its copy while the buyer is being deleted leaves no record of a file that is gone");
  // Two downloads of one sale: the second, begun when no copy was there, notes and writes its own once the deletion has
  // taken the first one's note and record out, and before it deletes the file at the path both share.
  const ivy = { reference: "cs_test_i7V8y9Z1a2B3", email: "ivy@example.com", paidAt: Date.UTC(2026, 10, 27) / 1000 };
  const ivyRecord = stamp.copyKey(ivy.reference, score);
  const ivyWho = stamp.stampedCopiesKey(shop.sid, ivy.email);
  let erasure: Promise<{ ok: boolean }> | null = null;
  let taken: () => void = () => {};
  let finished: () => void = () => {};
  const notesOut = new Promise<void>((resolve) => { taken = resolve; });
  const downloaded = new Promise<void>((resolve) => { finished = resolve; });
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (erasure === null && commands[0][0] === "SADD" && commands[0][1] === ivyWho) {
      erasure = Promise.resolve({ ok: false });
      await stamp.stampedDelivery(score, ivy, shop, meter, fence);
      erasure = erasePerson(shop, ivy.email, { kind: "person" });
      await notesOut;
    }
    const replies = await real(commands);
    if (commands[0][0] === "DEL" && commands[0][1] === ivyRecord && commands.length > 1) {
      taken();
      await downloaded;
    }
    return replies;
  }) as typeof redis.pipeline;
  let during;
  let written: unknown;
  let gone;
  try {
    during = await stamp.stampedDelivery(score, ivy, shop, meter, fence);
    written = await run("GET", ivyRecord);
    finished();
    gone = await (erasure as Promise<{ ok: boolean }> | null);
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
  is("(setup) the second wrote its record during the deletion", [during.kind, typeof written], ["kept", "string"]);
  is("deleted, with the file and its record", [gone?.ok, during.kind === "kept" && world.files.has(during.copy.pathname), await run("GET", ivyRecord)], [true, false, null]);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
