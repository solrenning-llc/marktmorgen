/**
 * R30 (uploads, parsing a creator's PDF for strangers): GET /api/store/preview
 * (app/api/store/preview/route.ts) makes the first pages of a product's PDF for any visitor, through
 * previewCopy (lib/pdf-preview.ts). For a PDF pdf-lib cannot open (one with an owner password, which
 * many sold ebooks carry, or a damaged one), it used to take PREVIEW_RECORD_BYTES of the store's data
 * room for 400 days BEFORE reading the file, give nothing back when the preview failed and note nothing,
 * so every visitor request read the whole PDF again (up to MAX_STAMP_BYTES, 50 MB), parsed it again and
 * took another kilobyte of the store's data room, until the room was full.
 *
 * Held here:
 *   - a PDF pdf-lib cannot open is read and parsed once, takes nothing from the data room, and is noted
 *     as "unreadable" in lib/pdf-stamp.ts's note (the studio shows it), so later requests return at once;
 *   - a readable PDF still gets its preview, taking one record once and reading the file once;
 *   - a store whose data room is full does not read the file at all;
 *   - every Redis reply on that path is read in its exact shape (rule 24): an unknown one is refused,
 *     with no file read and no room taken.
 * Synthetic stores, synthetic PDFs made with pdf-lib, an in-memory file store, the Redis stub.
 */
import { NextRequest } from "next/server";
import { PDFDocument } from "pdf-lib";
import { addProduct, claimHandle, closeStoreRecord, ensureStatsId, ERASING_KEY, erasingField, moveAccount, setProductFile, setProductPreview, setStripeAccount, setSubscription, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { dataKey, dataUsed, noteData } from "@/lib/store-data";
import { problemKey, stampProblems } from "@/lib/pdf-stamp";
import type { ProductFile } from "@/lib/product-file";
import { previewKey } from "@/lib/pdf-preview";
import { GET } from "@/app/api/store/preview/route";
import { store as redis } from "./redis-stub";
import { files, reads as blobReads } from "./r30-blob-world";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const OWNER = "r30.preview@example.com";
const HANDLE = "r30preview";

async function readablePdf(pages = 4): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < pages; i += 1) doc.addPage([300, 400]);
  return doc.save({ useObjectStreams: false });
}

async function encryptedPdf(): Promise<Uint8Array> {
  const doc = await PDFDocument.create();
  for (let i = 0; i < 4; i += 1) doc.addPage([300, 400]);
  // An /Encrypt entry in the trailer, as an owner-password PDF has: pdf-lib refuses to open it.
  const encrypt = doc.context.obj({ Filter: "Standard", V: 2, R: 3, Length: 128, P: -3904, O: "x".repeat(32), U: "y".repeat(32) });
  doc.context.trailerInfo.Encrypt = doc.context.register(encrypt);
  return doc.save({ useObjectStreams: false });
}

let made = 0;
async function product(name: string, pdf: Uint8Array, fileName?: string): Promise<{ id: string; file: ProductFile }> {
  const added = await addProduct(OWNER, name, `${name}, synthetic`, "12");
  if (!added.ok) throw new Error(`product: ${JSON.stringify(added)}`);
  const id = added.product.id;
  const folder = await storeFolder(OWNER);
  made += 1;
  const pathname = `stores/${folder}/${id}/book-${made}.pdf`;
  files.set(pathname, { bytes: pdf, contentType: "application/pdf" });
  const file: ProductFile = { pathname, name: fileName ?? `book-${made}.pdf`, bytes: pdf.byteLength, contentType: "application/pdf", addedAt: "2026-11-01T00:00:00.000Z" };
  const set = await setProductFile(OWNER, id, file);
  if (!set.ok) throw new Error(`file: ${JSON.stringify(set)}`);
  const pv = await setProductPreview(OWNER, id, 3);
  if (!pv.ok) throw new Error(`preview: ${JSON.stringify(pv)}`);
  return { id, file };
}

let address = 0;
async function ask(id: string): Promise<number> {
  address += 1;
  const response = await GET(new NextRequest(`https://marktmorgen.com/api/store/preview?handle=${HANDLE}&product=${id}`, { headers: { "x-forwarded-for": `203.0.113.${1 + (address % 200)}` } }));
  return response.status;
}

/** Replaces the replies of the pipelines `which` picks, for the requests inside `run`; counts the picks. */
async function tampered<T>(which: (commands: (string | number)[][]) => boolean, reply: (real: unknown[]) => unknown, run: () => Promise<T>): Promise<{ result: T; picked: number }> {
  const real = redis.pipeline;
  let picked = 0;
  redis.pipeline = async (commands) => {
    const out = await real(commands);
    if (!which(commands)) return out;
    picked += 1;
    return reply(out) as unknown[];
  };
  try {
    return { result: await run(), picked };
  } finally {
    redis.pipeline = real;
  }
}

/** The pipeline previewCopy opens with: its record and the file's note, read together. */
const isPreviewRead = (commands: (string | number)[][]) => commands.length === 2 && commands[0][0] === "GET" && String(commands[0][1]).startsWith("nl:preview:") && commands[1][0] === "GET" && String(commands[1][1]).startsWith("nl:stamp:problem:");

async function main(): Promise<void> {
  redis.clear();
  files.clear();
  await claimHandle(OWNER, HANDLE, "R30 Preview", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1R30Preview01", true);
  await setSubscription(OWNER, { customerId: "cus_R30Preview", subscriptionId: "sub_R30Preview", active: true, period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const used = async () => (await dataUsed(store))!.used;

  part("A stranger asks for the preview of a product whose PDF pdf-lib cannot open");
  const locked = await product("Locked ebook", await encryptedPdf());
  const before = await used();
  const N = 60;
  const statuses = new Map<number, number>();
  for (let i = 0; i < N; i += 1) {
    const status = await ask(locked.id);
    statuses.set(status, (statuses.get(status) ?? 0) + 1);
  }
  const grown = (await used()) - before;
  const reads = blobReads.get(locked.file.pathname) ?? 0;
  console.log(`        ${N} requests: statuses ${JSON.stringify([...statuses])}; data room +${grown} bytes; whole-PDF reads ${reads}`);
  is("every request answered 'no preview right now'", statuses.get(404), N);
  is("a failed preview takes nothing from the store's data room", grown, 0);
  is("the same unreadable PDF is read and parsed once, not on every request", reads, 1);
  is("the file is noted as unreadable in the stamp's note, which costs no data room", await redis.pipeline([["GET", problemKey(locked.file.pathname)]]), ["unreadable"]);
  is("the studio's stamp notes say why (lib/pdf-stamp.ts stampProblems)", (await stampProblems([locked.file])).get(locked.file.pathname), "unreadable");

  part("A readable PDF keeps its preview (healthy control)");
  const book = await product("Readable ebook", await readablePdf());
  const roomBefore = await used();
  is("the first request is served", await ask(book.id), 200);
  const took = (await used()) - roomBefore;
  is("its record takes one record's room, once (1,024 bytes and the month's own field at most)", took >= 1_024 && took <= 1_024 + 64, true);
  is("the first request reads the PDF once", blobReads.get(book.file.pathname), 1);
  is("the second request is served from the kept preview", await ask(book.id), 200);
  is("without reading the PDF again", blobReads.get(book.file.pathname), 1);
  is("or taking more room", (await used()) - roomBefore, took);

  part("Every reply on the preview's path is read in its exact shape (rule 24)");
  const fresh = await product("Fresh ebook", await readablePdf());
  const roomFresh = await used();
  const shapes: [string, (real: unknown[]) => unknown][] = [
    ["no list", () => undefined],
    ["a short list", () => [null]],
    ["an extra reply", (real) => [...real, "extra"]],
    ["a hole", () => { const holed = new Array(2); holed[1] = null; return holed; }],
    ["a number for the record", (real) => [1, real[1]]],
    ["an object for the record", (real) => [{}, real[1]]],
    ["a number for the note", (real) => [real[0], 0]],
    ["a list for the note", (real) => [real[0], ["unreadable"]]],
    ["true for the note", (real) => [real[0], true]],
  ];
  for (const [name, reply] of shapes) {
    const { result, picked } = await tampered(isPreviewRead, reply, () => ask(fresh.id));
    is(`${name}: refused as no preview right now, the path reached once`, [result, picked], [404, 1]);
  }
  is("no unknown reply read the PDF", blobReads.get(fresh.file.pathname) ?? 0, 0);
  is("or took any room", (await used()) - roomFresh, 0);
  const room = await tampered((commands) => commands.length === 1 && commands[0][0] === "HMGET" && commands[0][2] === "#", () => [["x", null]], () => ask(fresh.id));
  is("an unknown count of the store's room is refused before the PDF is read", [room.result, room.picked >= 1, blobReads.get(fresh.file.pathname) ?? 0], [404, true, 0]);
  const record = await tampered((commands) => commands.length === 1 && ((commands[0][0] === "SET" && String(commands[0][1]).startsWith("nl:preview:")) || (commands[0][0] === "EVAL" && String(commands[0][5]).startsWith("nl:preview:"))), () => ["QUEUED"], () => ask(fresh.id));
  is("an unknown answer to keeping the record is not taken as kept", [record.result, record.picked], [404, 1]);
  // The stub ran the keeper before its answer was replaced, so the record is there: the next request is served from it.
  is("with no unknown reply, the same product is served (control)", await ask(fresh.id), 200);
  is("from the record, without reading the PDF again", [await ask(fresh.id), blobReads.get(fresh.file.pathname)], [200, 1]);
  const noted = await product("Noted ebook", await readablePdf());
  for (const value of ["too_big", "signed", "encrypted"]) {
    await redis.pipeline([["SET", problemKey(noted.file.pathname), value, "EX", 60]]);
    is(`a stamp note "${value}" does not hide a readable PDF's preview`, await ask(noted.id), 200);
    await redis.pipeline([["DEL", previewKey(noted.file, 3)]]);
  }

  part("A preview whose file cannot be written takes no room, however often it is asked for (#4215)");
  const unwritten = await product("Unwritten ebook", await readablePdf());
  const roomUnwritten = await used();
  const put = files.set;
  files.set = () => { throw new Error("synthetic: the file store refused the write"); };
  const asked: number[] = [];
  for (let i = 0; i < 5; i += 1) asked.push(await ask(unwritten.id));
  files.set = put;
  is("no preview right now, five times", asked, [404, 404, 404, 404, 404]);
  is("and nothing taken", (await used()) - roomUnwritten, 0);

  part("A preview written with no room for its record is not shown, and its file is left for the next one");
  const kept = () => [...files.keys()].filter((path) => path.includes("preview-")).length;
  const filesBefore = kept();
  const isRoomTake = (commands: (string | number)[][]) => commands[0]?.[0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:store-data:v1") && kept() > filesBefore;
  const noRoom = await tampered(isRoomTake, () => [[0, 0]], () => ask(unwritten.id));
  is("no preview right now, the room asked for once", [noRoom.result, noRoom.picked], [404, 1]);
  is("with room, it is kept, in the same file", [await ask(unwritten.id), kept()], [200, filesBefore + 1]);

  part("No room for its record, and the store is being erased by then: its file goes at once");
  const leaving = await product("Leaving ebook", await readablePdf());
  const keptThen = kept();
  const erasing = await erasingField(storeRef((await storeForEmail(OWNER))!));
  const isLateTake = (commands: (string | number)[][]) => commands[0]?.[0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:store-data:v1") && kept() > keptThen;
  const late = await tampered(isLateTake, () => { redis.run(["HSET", ERASING_KEY, erasing, String(Date.now())]); return [[0, 0]]; }, () => ask(leaving.id));
  redis.run(["HDEL", ERASING_KEY, erasing]);
  is("no preview, and no file left in its folder", [late.result, late.picked, kept()], [404, 1, keptThen]);

  part("Two visitors at once, and the second finds no room: the first one's preview still opens");
  const both = await product("Two at once ebook", await readablePdf());
  const filesThen = kept();
  const pipeline = redis.pipeline.bind(redis);
  let first = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (first !== 0 || kept() === filesThen || commands[0]?.[0] !== "EVAL" || !String(commands[0][1]).startsWith("-- marktmorgen:store-data:v1")) return pipeline(commands);
    first = -1;
    first = await ask(both.id);
    return [[0, 0]];
  }) as typeof redis.pipeline;
  const secondVisitor = await ask(both.id);
  redis.pipeline = pipeline;
  is("one is shown it, the other not right now", [first, secondVisitor], [200, 404]);
  is("and the next visitor is shown it, its file still there", [await ask(both.id), kept()], [200, filesThen + 1]);

  part("A store whose data room is full does not read the PDF for a preview it cannot keep");
  const full = await product("Full-room ebook", await readablePdf());
  const left = (await dataUsed(store))!;
  await noteData(store, [{ slot: "r30-fill", bytes: left.room }]);
  is("no preview right now", await ask(full.id), 404);
  is("and the PDF is not read", blobReads.get(full.file.pathname) ?? 0, 0);

  for (const state of ["live", "erasing", "erased-before-write", "closed", "moved-live", "moved-erasing"] as const) {
    part(`A final preview record at the store boundary: ${state}`);
    redis.clear();
    files.clear();
    await claimHandle(OWNER, HANDLE, "R30 Preview", "");
    await ensureStatsId(OWNER);
    await setStripeAccount(OWNER, "acct_1R30Preview01", true);
    await setSubscription(OWNER, { customerId: "cus_R30Preview", subscriptionId: "sub_R30Preview", active: true, period: paidPeriod() });
    const parent = (await storeForEmail(OWNER))!;
    const personalName = "Rosa Vale private workbook.pdf";
    const privateLabel = "Rosa Vale private workbook";
    const f = await product("Personal preview fixture", await readablePdf(), personalName);
    const key = previewKey(f.file, 3);
    const pipeline = redis.pipeline.bind(redis);
    let hits = 0;
    redis.pipeline = async (commands) => {
      const final = commands.some((c) => (c[0] === "SET" && c[1] === key) || (c[0] === "EVAL" && c[5] === key));
      if (!hits && final) {
        hits++;
        let current = parent;
        if (state.startsWith("moved")) {
          const moved = await moveAccount(OWNER, "moved-preview@example.test");
          is("the real account move completes", moved.ok, true);
          const found = await storeForEmail("moved-preview@example.test");
          if (!moved.ok || !found || found.sid !== parent.sid || found.statsId !== parent.statsId) throw new Error("move fixture");
          current = found;
        }
        if (state === "closed") {
          is("the real store close deletes this preview and its room", await closeStoreRecord(current, [key, dataKey(current)!]), true);
          files.clear(); // The file-store double stands for the completed folder cleanup.
        } else if (state === "erasing" || state === "moved-erasing") {
          await pipeline([["HSET", ERASING_KEY, await erasingField(storeRef(current)), String(Date.now())], ["DEL", key, dataKey(current)!]]);
          files.clear(); // This record's family and its already-created copy have been visited by the walk.
        } else if (state === "erased-before-write") {
          // The erasure's folder cleanup finished before the preview's file was written (Claude 4 Z's LOW on #5068,
          // 7073862902): its walk passed an empty folder, and the file written since is still there when the keeper
          // answers "gone". Nothing is cleared here, so what stays is exactly what the preview left behind.
          await pipeline([["HSET", ERASING_KEY, await erasingField(storeRef(current)), String(Date.now())], ["DEL", key, dataKey(current)!]]);
        }
      }
      return pipeline(commands);
    };
    let status: number;
    try { status = await ask(f.id); }
    finally { redis.pipeline = pipeline; }
    is("the real route reached its final preview write exactly once", hits, 1);
    const kept = (await pipeline([["GET", key]]))[0];
    if (state === "live") {
      is("the live route serves and keeps its preview name", [status, typeof kept === "string" && kept.includes(privateLabel)], [200, true]);
    } else {
      is("the stale/erased request is refused, with no retained preview record", [status, kept], [404, null]);
      if (state === "erased-before-write") {
        is("and no preview file is left in the erased store's folder", [...files.keys()].filter((p) => /\/preview-[^/]+\.pdf$/.test(p)), []);
      }
      if (state === "erasing" || state === "moved-erasing") {
        const finishing = await storeForEmail(state === "moved-erasing" ? "moved-preview@example.test" : OWNER);
        if (!finishing) throw new Error("closing fixture missing");
        // Its record family was already visited; final close does not delete this preview a second time.
        is("the real final close completes", await closeStoreRecord(finishing), true);
        is("no personal preview name survives final closure", (await pipeline([["GET", key]]))[0], null);
      } else if (state === "moved-live") {
        is("a fresh lookup of the moved live store still serves the preview", await ask(f.id), 200);
        const fresh = (await pipeline([["GET", key]]))[0];
        is("that fresh request keeps its own preview record", typeof fresh === "string" && fresh.includes(privateLabel), true);
      }
    }
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
