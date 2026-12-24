/**
 * Issue #3936 (MEDIUM, storage paid for ever): a sold file sent to the vault and never put on anything stayed there
 * for good, counted against the store's storage where the creator could not see it, and billed. A closed tab, a dropped
 * connection, a file store that did not answer after joining the parts, or an attach refused each left one.
 *
 * Now every path the upload door opens is listed until its file is on something (lib/loose-uploads.ts), and the daily
 * courses job deletes what is still listed two days on, unless the store's own record names it. Real routes throughout,
 * over the in-memory Redis double and a stand-in for R2 that speaks its dialect; nothing real is stored.
 */
import { createHash } from "node:crypto";
import { NextRequest } from "next/server";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { addOption, addProduct, claimHandle, ensureStatsId, removeProduct, setProductCourse, setSubscription, storeFolder, storeForEmail } from "@/lib/store";
import { readDelivery } from "@/lib/catalog";
import { readPodcast } from "@/lib/podcast";
import { ATTACH_SECONDS, LOOSE_SECONDS, attachable, noteLooseUpload, sweepLooseUploads } from "@/lib/loose-uploads";
import { UnknownReplyError } from "@/lib/redis-reply";
import { LISTINGS_PER_MGET, MAX_PRODUCTS } from "@/lib/catalog-rules";
import { emptyCourse, readCourse, saveCourse } from "@/lib/course";
import { UPLOAD_LOOSE_COMMANDS } from "@/lib/spend-cost-table";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { POST as vault } from "@/app/api/store/vault/route";
import { POST as attach } from "@/app/api/store/file/attach/route";
import { POST as course } from "@/app/api/store/course/route";
import { POST as podcast } from "@/app/api/store/podcast/route";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const BUCKET = "test-files";
process.env.R2_ACCOUNT_ID = ACCOUNT;
process.env.R2_ACCESS_KEY_ID = "1234567890123456";
process.env.R2_SECRET_ACCESS_KEY = "x".repeat(32);
process.env.R2_BUCKET = BUCKET;
const R2 = `https://${ACCOUNT}.r2.cloudflarestorage.com`;

const objects = new Map<string, { bytes: number; type: string }>();
const sessions = new Map<string, { key: string; bytes: number; type: string }>();
let made = 0;
/** What R2 answers instead of doing as asked, for one part of a test. */
let refuse: ((method: string, url: URL) => Response | null) | null = null;
const xml = (body: string, status = 200) => new Response(`<?xml version="1.0" encoding="UTF-8"?>${body}`, { status, headers: { "content-type": "application/xml" } });

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const method = init?.method ?? "GET";
  if (url.origin !== R2) return new Response(null, { status: 404 });
  const refused = refuse?.(method, url);
  if (refused) return refused;
  const key = url.pathname.slice(`/${BUCKET}/`.length);
  if (!key) {
    const all = [...objects].filter(([k]) => k.startsWith(url.searchParams.get("prefix") ?? "")).sort();
    return xml(`<ListBucketResult><IsTruncated>false</IsTruncated>${all.map(([k, o]) => `<Contents><Key>${k}</Key><Size>${o.bytes}</Size></Contents>`).join("")}</ListBucketResult>`);
  }
  const type = new Headers(init?.headers).get("content-type") ?? "";
  if (method === "POST" && url.searchParams.has("uploads")) {
    made += 1;
    sessions.set(`upload-${made}`, { key, bytes: 0, type });
    return xml(`<InitiateMultipartUploadResult><Bucket>${BUCKET}</Bucket><Key>${key}</Key><UploadId>upload-${made}</UploadId></InitiateMultipartUploadResult>`);
  }
  const id = url.searchParams.get("uploadId");
  if (id) {
    const session = sessions.get(id);
    if (!session || session.key !== key) return xml("<Error><Code>NoSuchUpload</Code></Error>", 404);
    if (method === "PUT") {
      const sent = new Uint8Array(init?.body as ArrayBuffer);
      session.bytes += sent.byteLength;
      return new Response(null, { status: 200, headers: { ETag: `"${createHash("md5").update(sent).digest("hex")}"` } });
    }
    sessions.delete(id);
    if (method === "DELETE") return new Response(null, { status: 204 });
    objects.set(key, { bytes: session.bytes, type: session.type });
    return xml(`<CompleteMultipartUploadResult><Key>${key}</Key></CompleteMultipartUploadResult>`);
  }
  if (method === "DELETE") return objects.delete(key), new Response(null, { status: 204 });
  const found = objects.get(key);
  if (!found) return new Response(null, { status: 404 });
  return new Response(null, { status: 200, headers: { "content-length": String(found.bytes), "content-type": found.type } });
}) as typeof fetch;

const OWNER = "loose.uploads@example.com";
const DAY = 86_400_000;
let session = "";
type Said = { status: number; ok?: boolean; error?: string; upload?: { pathname: string }; pieces?: { url: string }[] };
async function ask(route: (request: NextRequest) => Promise<Response>, path: string, body: unknown): Promise<Said> {
  const response = await route(new NextRequest(`https://marktmorgen.com/api/store/${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", host: "marktmorgen.com", cookie: `${SESSION_COOKIE}=${session}` },
    body: JSON.stringify(body),
  }));
  return { ...((await response.json().catch(() => ({}))) as object), status: response.status };
}

/** Opens an upload as the studio does; its path. */
async function open(ownerId: string, name = "guide.pdf", type = "application/pdf"): Promise<string> {
  // The hour's limits and the month's calls have tests of their own.
  const limits = redis.keys().filter((key) => key.startsWith("nl:rl:") || key.startsWith("nl:allow:"));
  if (limits.length) redis.run(["DEL", ...limits]);
  const opened = await ask(vault, "vault", { action: "open", ownerId, name, bytes: 5, type, multipart: true });
  if (!opened.upload) throw new Error(`not opened: ${opened.error}`);
  return opened.upload.pathname;
}
/** Sends the one piece and has the upload finished; what the door answered. */
async function finish(pathname: string): Promise<Said> {
  const signed = await ask(vault, "vault", { action: "sign", pathname, numbers: [1] });
  const sent = await fetch(signed.pieces![0].url, { method: "PUT", body: new Uint8Array(5).buffer });
  return ask(vault, "vault", { action: "done", pathname, etags: [sent.headers.get("ETag")] });
}
async function upload(ownerId: string, name?: string, type?: string): Promise<string> {
  const pathname = await open(ownerId, name, type);
  const closed = await finish(pathname);
  if (!closed.ok) throw new Error(`not finished: ${closed.error}`);
  return pathname;
}
/** Moves the clock on, the app's and the database's, and signs in again. */
async function later(days: number): Promise<void> {
  const before = Date.now;
  Date.now = () => before() + days * DAY;
  session = await openSession(OWNER);
}
const listed = async (path: string) => (await redis.pipeline([["ZSCORE", "nl:vault:loose", path]]))[0] !== null;
/** One run of the daily job's sweep, `days` from now, with what it logs kept off the output. */
async function sweep(days: number): Promise<number> {
  const real = console.error;
  console.error = () => undefined;
  try {
    return await sweepLooseUploads(Date.now() + days * DAY);
  } finally {
    console.error = real;
  }
}

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "looseuploads", "Loose Uploads", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_LooseUploads001", subscriptionId: "sub_LooseUploads001", active: true, tier: "creator", period: paidPeriod() });
  session = await openSession(OWNER);
  const book = await addProduct(OWNER, "Book", "", "20", null);
  if (!book.ok) throw new Error("no product");
  const id = book.product.id;
  const fileOn = async (owner: string) => (await readDelivery((await storeForEmail(OWNER))!, owner))?.product.file?.pathname;

  part("a file sent up and never put on the product is deleted two days on");
  const lost = await upload(id);
  is("it is in the file store, with nothing pointing at it", [objects.has(lost), await fileOn(id)], [true, undefined]);
  is("a day on it is still there, for the creator to finish", [await sweep(1), objects.has(lost)], [0, true]);
  is("two days on it is deleted, and off the list", [await sweep(2.01), objects.has(lost), await listed(lost)], [1, false, false]);
  is("and a later run finds nothing", await sweep(9), 0);

  part("a file the store uses is never deleted");
  const kept = await upload(id);
  is("it goes on the product", (await ask(attach, "file/attach", { id, pathname: kept, name: "guide.pdf" })).status, 200);
  is("and off the list", [await listed(kept), await fileOn(id)], [false, kept]);
  await noteLooseUpload(kept);
  is("listed all the same, it stays: the product names it", [await sweep(3), objects.has(kept), await listed(kept)], [0, true, false]);

  const option = await addOption(OWNER, id, "Deluxe", "40");
  if (!option.ok) throw new Error("no option");
  const optionId = (await readDelivery(option.store, id))!.product.options[0].id;
  const deluxe = await upload(optionId, "deluxe.pdf");
  is("a price option's file goes on it", (await ask(attach, "file/attach", { id: optionId, pathname: deluxe, name: "deluxe.pdf" })).status, 200);
  is("and off the list", await listed(deluxe), false);
  await noteLooseUpload(deluxe);
  is("listed all the same, it stays: the option names it", [await sweep(3), objects.has(deluxe)], [0, true]);

  const show = await addProduct(OWNER, "Show", "", "9", null);
  if (!show.ok) throw new Error("no product");
  is("a podcast is made", (await ask(podcast, "podcast", { action: "enable", id: show.product.id })).status, 200);
  const audio = await upload(show.product.id, "one.mp3", "audio/mpeg");
  is("an episode's audio goes out", (await ask(podcast, "podcast", { action: "add", id: show.product.id, pathname: audio, title: "One", notes: "" })).status, 200);
  is("and off the list", await listed(audio), false);
  await noteLooseUpload(audio);
  is("listed all the same, it stays: the episode plays it", [await sweep(3), objects.has(audio)], [0, true]);

  const class_ = await addProduct(OWNER, "Class", "", "90", null);
  if (!class_.ok) throw new Error("no product");
  const classId = class_.product.id;
  await ask(course, "course", { action: "enable", id: classId });
  const outline = async () => (await readCourse((await readDelivery((await storeForEmail(OWNER))!, classId))!.product.course!.id))!;
  const moduleId = (await outline()).modules[0].id;
  await ask(course, "course", { action: "edit", id: classId, op: "lesson-add", moduleId, title: "First" });
  const lessonId = (await outline()).modules[0].lessons.at(-1)!.id;
  const sheet = await upload(lessonId, "sheet.pdf");
  is("a lesson's file goes on it", (await ask(course, "course", { action: "media", id: classId, lessonId, kind: "file", pathname: sheet, name: "sheet.pdf" })).status, 200);
  is("and off the list", await listed(sheet), false);
  await noteLooseUpload(sheet);
  is("listed all the same, it stays: the lesson names it", [await sweep(3), objects.has(sheet)], [0, true]);
  const spare = await upload(lessonId, "spare.pdf");
  is("a lesson's file that never got on it goes", [await sweep(3), objects.has(spare), objects.has(sheet)], [1, false, true]);

  part("what is not known deletes nothing, and never holds the others up");
  const records: [string, string, RegExp][] = [
    ["the folder's owner", id, /^nl:store:folder-owner:/],
    ["the store", id, /^nl:store:(?!folder-owner)/],
    ["the podcast", show.product.id, /^nl:pod:/],
    ["the courses", lessonId, /^nl:course:/],
  ];
  for (const [what, owner, key] of records) {
    const waiting = await upload(owner, "waiting.pdf");
    const real = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = (await real(commands)) as unknown[];
      return commands.map((c, i) => ((c[0] === "GET" && key.test(String(c[1]))) || (c[0] === "MGET" && key.test(String(c[1]))) ? 7 : replies[i]));
    }) as typeof redis.pipeline;
    const swept = await sweep(3);
    redis.pipeline = real as typeof redis.pipeline;
    is(`${what} that does not read keeps the file, still listed`, [swept, objects.has(waiting), await listed(waiting)], [0, true, true]);
    is("at the back of the line, for a run two days later", [await sweep(4), await sweep(5.01), objects.has(waiting)], [0, 1, false]);
  }
  const stuck = await upload(id, "stuck.pdf");
  refuse = (method) => (method === "DELETE" ? new Response(null, { status: 503 }) : null);
  is("a file store that does not delete it: still listed", [await sweep(3), await listed(stuck)], [0, true]);
  refuse = null;
  is("and deleted by a later run", [await sweep(5.01), objects.has(stuck)], [1, false]);

  part("an upload that never finished, finished without being measured, or was canceled");
  const halfway = await open(id, "halfway.pdf");
  is("its session is open at the file store", [...sessions.values()].map((s) => s.key), [halfway]);
  await later(2.01);
  is("two days on its session is canceled there, and its path let go", [await sweepLooseUploads(), sessions.size, await listed(halfway)], [1, 0, false]);
  const unmeasured = await open(id, "unmeasured.pdf");
  refuse = (method) => (method === "HEAD" ? new Response(null, { status: 503 }) : null);
  is("joined, but its size could not be read: the studio is told it failed", (await finish(unmeasured)).status, 503);
  refuse = null;
  is("the file is there all the same, and goes two days on", [objects.has(unmeasured), await sweep(2.01), objects.has(unmeasured)], [true, 1, false]);
  const dropped = await open(id, "dropped.pdf");
  is("canceled by the creator, it leaves the list at once", [(await ask(vault, "vault", { action: "abort", pathname: dropped })).status, await listed(dropped)], [200, false]);

  part("an attach never meets the job that deletes");
  const late = await upload(id, "late.pdf");
  const noted = Number((await redis.pipeline([["ZSCORE", "nl:vault:loose", late]]))[0]) * 1000;
  is("a file waits an hour less than the job does", LOOSE_SECONDS - ATTACH_SECONDS, 3_600);
  is("until then it may be put on something; after, not", [await attachable(late, noted + ATTACH_SECONDS * 1000), await attachable(late, noted + ATTACH_SECONDS * 1000 + 1000)], [true, false]);
  await redis.pipeline([["ZADD", "nl:vault:loose", Math.floor(Date.now() / 1000) - ATTACH_SECONDS - 60, late]]);
  const old = [
    await ask(attach, "file/attach", { id, pathname: late, name: "late.pdf" }),
    ...(await Promise.all([[podcast, "podcast", { action: "add", id: show.product.id, title: "Two", notes: "" }, show.product.id, "two.mp3", "audio/mpeg"], [course, "course", { action: "media", id: classId, lessonId, kind: "file", name: "b.pdf" }, lessonId, "b.pdf", "application/pdf"]].map(async ([route, path, body, owner, name, type]) => {
      const pathname = await upload(owner as string, name as string, type as string);
      await redis.pipeline([["ZADD", "nl:vault:loose", Math.floor(Date.now() / 1000) - ATTACH_SECONDS - 60, pathname]]);
      return ask(route as typeof course, path as string, { ...(body as object), pathname });
    }))),
  ];
  is("the product, the episode and the lesson each refuse it, by name", old.map((said) => [said.status, said.error]), [[409, "upload_old"], [409, "upload_old"], [409, "upload_old"]]);
  is("nothing of the store names it", [await fileOn(id), (await readPodcast((await readDelivery((await storeForEmail(OWNER))!, show.product.id))!.product.podcast!.id))?.episodes.length], [kept, 1]);
  is("a path that was never listed is not held", await attachable(kept), true);
  for (const reply of [undefined, "", "soon", "-1", [], {}]) {
    const real = redis.pipeline.bind(redis);
    redis.pipeline = (async () => [reply]) as unknown as typeof redis.pipeline;
    const said = await attachable(late).then(String, (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
    redis.pipeline = real as typeof redis.pipeline;
    is(`an answer of ${JSON.stringify(reply)} is unknown, never yes`, said, "unknown");
  }

  part("each upload is priced for what the list costs it");
  await later(2.01);
  await sweepLooseUploads(); // What the parts above left waiting.
  const real = redis.pipeline.bind(redis);
  let most = 0;
  for (const owner of [id, optionId, show.product.id, lessonId]) {
    const path = await open(owner, "count.pdf");
    await later(2.01);
    let sent = 0;
    const scripted = redis.scriptCalls;
    redis.pipeline = (async (commands: (string | number)[][]) => ((sent += commands.length), real(commands))) as typeof redis.pipeline;
    const swept = await sweepLooseUploads();
    redis.pipeline = real as typeof redis.pipeline;
    is(`a run that settles one upload (${path.split("/")[2] === lessonId ? "a lesson's" : "a product's"})`, [swept, sessions.size], [1, 0]);
    most = Math.max(most, sent + redis.scriptCalls - scripted);
  }
  is(`the listing and the settling, ${most + 1} commands, inside the ${UPLOAD_LOOSE_COMMANDS} priced`, [most > 8, most + 1 <= UPLOAD_LOOSE_COMMANDS], [true, true]);

  part("a removed product's file, a closed store's, and a list that does not read");
  const orphan = await upload(classId, "orphan.pdf");
  await removeProduct(OWNER, classId);
  is("the product gone, its file goes too", [await sweep(9) >= 1, objects.has(orphan)], [true, false]);
  const folder = await storeFolder(OWNER);
  const closed = await upload(id, "closed.pdf");
  const owned = (await redis.pipeline([["GET", `nl:store:folder-owner:${folder}`]]))[0] as string;
  await redis.pipeline([["DEL", `nl:store:folder-owner:${folder}`]]);
  is("no store behind the folder: left to its closing, and off the list", [await sweep(3), objects.has(closed), await listed(closed)], [0, true, false]);
  redis.pipeline = (async () => [7]) as unknown as typeof redis.pipeline;
  const unread = await sweepLooseUploads().then(String, (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
  redis.pipeline = real as typeof redis.pipeline;
  is("a list that does not read is said, never 0", unread, "unknown");

  part("one run goes on past its first page, and never round in circles (read before review)");
  await redis.pipeline([["SET", `nl:store:folder-owner:${folder}`, owned]]);
  const several = [await upload(id, "p1.pdf"), await upload(id, "p2.pdf"), await upload(id, "p3.pdf")];
  is("three files, read one at a time, in one run", [await sweepLooseUploads(Date.now() + 3 * DAY, 1), several.some((path) => objects.has(path))], [3, false]);
  const quiet = console.error;
  console.error = () => undefined;
  for (const [what, command] of [["taken off the list", "ZREM"], ["put to its back", "ZADD"]] as const) {
    const path = await upload(id, "stays.pdf");
    if (command === "ZADD") refuse = (method) => (method === "DELETE" ? new Response(null, { status: 503 }) : null);
    let reads = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0][0] === "ZRANGEBYSCORE") reads += 1;
      return commands[0][0] === command ? [null] : real(commands);
    }) as typeof redis.pipeline;
    await sweepLooseUploads(Date.now() + 3 * DAY, 1);
    redis.pipeline = real as typeof redis.pipeline;
    refuse = null;
    is(`one that cannot be ${what} ends the run`, [reads, await listed(path)], [1, true]);
    await sweep(9);
  }

  part("an upload whose listing fails is not left open (read before review)");
  const open_ = sessions.size;
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "ZADD" && commands[0][1] === "nl:vault:loose" ? [null] : real(commands))) as typeof redis.pipeline;
  const refused_ = await ask(vault, "vault", { action: "open", ownerId: id, name: "guide.pdf", bytes: 5, type: "application/pdf", multipart: true }).catch(() => ({ status: 500, ok: false }));
  redis.pipeline = real as typeof redis.pipeline;
  console.error = quiet;
  is("refused, and its session canceled at the file store", [refused_.ok === true, sessions.size - open_], [false, 0]);

  part("a store with many courses: a hundred at a command, and each has to be there (read before review)");
  let lastCourse = "";
  let lastProduct = "";
  for (let i = 0; i < 230; i += 1) {
    const one = await addProduct(OWNER, `Course ${i}`, "", "9", null);
    if (!one.ok) throw new Error(`no product ${one.reason}`);
    const outline_ = emptyCourse();
    await setProductCourse(OWNER, one.product.id, { id: outline_.id, lessons: 0 });
    await saveCourse(outline_, one.store);
    lastCourse = outline_.id;
    lastProduct = one.product.id;
  }
  await ask(course, "course", { action: "edit", id: lastProduct, op: "lesson-add", moduleId: (await readCourse(lastCourse))!.modules[0].id, title: "First" });
  const other = await upload((await readCourse(lastCourse))!.modules[0].lessons.at(-1)!.id, "other.pdf");
  const many = (await storeForEmail(OWNER))!.catalog;
  const asked: string[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => (asked.push(...commands.map((c) => String(c[0]))), real(commands))) as typeof redis.pipeline;
  const outlineOf = (await redis.pipeline([["GET", `nl:course:${lastCourse}`]]))[0] as string;
  asked.length = 0;
  await redis.pipeline([["DEL", `nl:course:${lastCourse}`]]);
  is("a course of its list that is not there may name the file: kept", [await sweep(3), objects.has(other)], [0, true]);
  await redis.pipeline([["SET", `nl:course:${lastCourse}`, outlineOf]]);
  const listingKey = `nl:catalog:${many.id}:l:${lastProduct}`;
  const listing = (await redis.pipeline([["GET", listingKey]]))[0] as string;
  await redis.pipeline([["DEL", listingKey]]);
  is("nor is anything deleted while one of its products is not there", [Boolean(listing), await sweep(5.01), objects.has(other)], [true, 0, true]);
  await redis.pipeline([["SET", listingKey, listing]]);
  asked.length = 0;
  const from = redis.scriptCalls;
  is("all there, and none names it: deleted", [many.items.length > 200, await sweep(8), objects.has(other)], [true, 1, false]);
  redis.pipeline = real as typeof redis.pipeline;
  is("three reads of the products and three of the courses", asked.filter((c) => c === "MGET").length, 6);
  const atMost = asked.length + redis.scriptCalls - from + 1 + 2 * (MAX_PRODUCTS / LISTINGS_PER_MGET - 3);
  is(`with ${MAX_PRODUCTS} courses, ${atMost} commands, inside the ${UPLOAD_LOOSE_COMMANDS} priced`, atMost <= UPLOAD_LOOSE_COMMANDS, true);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
