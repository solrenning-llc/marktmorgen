/**
 * Studio pictures nothing shows are deleted two days on, and one somebody sees never is (issues #3950 and #3990).
 *
 * A picture let in through the picture door (lib/picture-door.ts) and never put on anything, or taken by a page save
 * that then failed, stayed in the file store for good: its note ended in a day and nothing else named it. Each picture
 * is now listed until the record that shows it is saved, and the daily courses job (lib/loose-pictures.ts) deletes
 * what is still listed after two days, once every record of the store that could show it was read exactly.
 *
 * The real routes and the real job, with synthetic pictures in a file store held in memory
 * (tests/failure-cleanup-world.ts) and the in-memory Redis.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { addProduct, addStoreLink, claimHandle, ensureStatsId, imageFolder, setSitePages, storeForEmail } from "@/lib/store";
import { productIds, readListing } from "@/lib/catalog";
import { LOOSE_PICTURES_PER_RUN, sweepLoosePictures } from "@/lib/loose-pictures";
import { LOOSE_ATTACH_SECONDS, LOOSE_PAGE, LOOSE_PICTURE_SECONDS } from "@/lib/picture-door";
import { siteKey } from "@/lib/site-page-rules";
import { store as redis } from "./redis-stub";
import { files } from "./failure-cleanup-world";
import { done, is, part } from "./check";
import { GET as coursesCron } from "@/app/api/cron/courses/route";
import { POST as productImage } from "@/app/api/store/image/route";
import { POST as door } from "@/app/api/store/image/upload/route";
import { POST as linkImage } from "@/app/api/store/link-image/route";
import { POST as pageRoute } from "@/app/api/store/page/route";
import { POST as sitePage } from "@/app/api/store/site-page/route";

const OWNER = "loose.pictures@example.com";
const OTHER = "loose.pictures.other@example.com";
const ORIGIN = "https://marktmorgen.com";
const LOOSE = "nl:pictures:loose";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 16, 74, 70, 73, 70, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]);
Object.assign(process.env, { RESEND_API_KEY: "re_test_actions_only_a_stand_in" });
delete process.env.CRON_SECRET;
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;

type Commands = (string | number)[][];
const realPipeline = redis.pipeline.bind(redis);
let bend: ((commands: Commands, replies: unknown[]) => unknown[]) | null = null;
redis.pipeline = (async (commands: Commands) => {
  const replies = await realPipeline(commands);
  return bend ? bend(commands, replies) : replies;
}) as typeof redis.pipeline;
/** Runs `body` with the reply to each command `on` picks changed to `answer` (an Error is thrown), after it was carried out. */
async function bent<T>(on: (command: (string | number)[]) => boolean, answer: unknown, body: () => Promise<T>): Promise<T> {
  bend = (commands, replies) => {
    if (answer instanceof Error && commands.some(on)) throw answer;
    return replies.map((reply, i) => (on(commands[i]) ? answer : reply));
  };
  try {
    return await body();
  } finally {
    bend = null;
  }
}

const post = (path: string, session: string, body: unknown) =>
  new NextRequest(`${ORIGIN}${path}`, { method: "POST", headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify(body) });
const result = async (response: Response) => [response.status, ((await response.json().catch(() => ({}))) as { error?: string }).error ?? "ok"];

async function shopOf(email: string, handle: string) {
  await claimHandle(email, handle, "Loose Pictures", "");
  await ensureStatsId(email);
  const made = await addProduct(email, "Guide", "", "19", null);
  const linked = await addStoreLink(email, "My blog", "https://example.com/blog");
  const paged = await setSitePages(email, [{ id: "pagepage01", slug: "about", title: "About", nav: true, target: "", from: -1 }]);
  if (!made.ok || !linked.ok || !paged.ok) throw new Error("setup");
  const store = (await storeForEmail(email))!;
  const session = await openSession(email);
  const folder = await imageFolder(email);
  let n = 0;
  const listedAt = (path: string) => redis.run(["ZSCORE", LOOSE, `${store.sid}|${path}`]) as string | null;
  /** As if its door had opened this many seconds ago. */
  const age = (path: string, seconds: number) => redis.run(["ZADD", LOOSE, Math.floor(Date.now() / 1000) - seconds, `${store.sid}|${path}`]);
  const ask = (pathname: string) =>
    door(post("/api/store/image/upload", session, { type: "blob.generate-presigned-url", payload: { pathname, clientPayload: JSON.stringify({ productId: made.product.id }), multipart: false } }));
  const name = () => `images/${folder}/${(++n).toString(16).padStart(32, "0")}.jpg`;
  const upload = async () => {
    const pathname = name();
    const asked = await ask(pathname);
    if (asked.status !== 200) throw new Error(`door ${asked.status}`);
    files.set(pathname, { bytes: JPEG, contentType: "image/jpeg", at: Date.now() + 1 });
    return pathname;
  };
  const pictures = (id: string, paths: string[]) => ({ blocks: [{ id, kind: "pictures", heading: "", items: paths.map((path) => ({ path, width: 1200, height: 800, alt: "A page", caption: "" })) }] });
  return {
    store, listedAt, age, ask, name, upload, product: made.product.id, link: linked.store.links[0].id,
    onProduct: (path: string, more: Record<string, unknown> = {}) => productImage(post("/api/store/image", session, { action: "attach", id: made.product.id, path, width: 1200, height: 800, ...more })).then(result),
    onLink: (path: string) => linkImage(post("/api/store/link-image", session, { action: "attach", id: linked.store.links[0].id, path, width: 320, height: 180 })).then(result),
    onPage: (paths: string[]) => pageRoute(post("/api/store/page", session, { id: made.product.id, page: pictures("pics0001", paths) })).then(result),
    onSitePage: (paths: string[]) => sitePage(post("/api/store/site-page", session, { action: "save", id: "pagepage01", page: pictures("pics0002", paths) })).then(result),
    claim: (path: string) => redis.run(["HGET", `nl:product:pics:${store.statsId}`, path]) as string | null,
  };
}

const LATE = LOOSE_PICTURE_SECONDS + 60;
const listed = () => redis.run(["ZCARD", LOOSE]) as number;

async function main(): Promise<void> {
  redis.clear();
  files.clear();
  const quiet = console.error;
  const shop = await shopOf(OWNER, "loosepictures");

  part("A picture never put on anything is deleted two days on, not before");
  const left = await shop.upload();
  is("its door lists it", shop.listedAt(left) !== null, true);
  is("the job leaves it for its two days", [await sweepLoosePictures(Date.now() + (LOOSE_PICTURE_SECONDS - 60) * 1000), files.has(left)], [0, true]);
  is("then deletes it", [await sweepLoosePictures(Date.now() + LATE * 1000), files.has(left)], [1, false]);
  is("and it is off the list", shop.listedAt(left), null);
  console.error = () => {};
  is("a door whose picture cannot be listed is not opened", await bent((c) => c[0] === "ZADD" && c[1] === LOOSE, "OK", async () => result(await shop.ask(shop.name()))), [503, "pictures_unavailable"]);
  redis.run(["DEL", LOOSE]);

  part("A picture something shows comes off the list once that is saved");
  const [big, small, thumb, onLink, onPage, onSite] = [await shop.upload(), await shop.upload(), await shop.upload(), await shop.upload(), await shop.upload(), await shop.upload()];
  is("six are listed", listed(), 6);
  is("a product's picture, its smaller copy and its thumbnail", await shop.onProduct(big, { small: { path: small, width: 400 }, thumb: { path: thumb, width: 200 } }), [200, "ok"]);
  is("off the list", [shop.listedAt(big), shop.listedAt(small), shop.listedAt(thumb)], [null, null, null]);
  is("a link's", [await shop.onLink(onLink), shop.listedAt(onLink)], [[200, "ok"], null]);
  is("a product page's", [await shop.onPage([onPage]), shop.listedAt(onPage)], [[200, "ok"], null]);
  is("a store page's", [await shop.onSitePage([onSite]), shop.listedAt(onSite)], [[200, "ok"], null]);

  part("One still listed though something shows it is never deleted");
  const shown = [big, small, thumb, onLink, onPage, onSite];
  for (const path of shown) shop.age(path, LATE);
  is("the job deletes none", await sweepLoosePictures(), 0);
  is("every file is there", shown.filter((path) => !files.has(path)), []);
  is("the pages keep their claims", [shop.claim(onPage), shop.claim(onSite)], [shop.product, siteKey("pagepage01")]);
  is("and the list is empty", listed(), 0);

  part("#3990: a page save that fails after taking its picture");
  const writes = (c: (string | number)[]) => c[0] === "SET" && String(c[1]).startsWith("nl:product:page:");
  const failing = async (path: string) => {
    // Refused before it is carried out: the page is never written.
    const before = redis.pipeline;
    redis.pipeline = (async (commands: Commands) => {
      if (commands.some(writes)) throw new Error("synthetic: the page write failed");
      return realPipeline(commands);
    }) as typeof redis.pipeline;
    const said = await shop.onPage([onPage, path]);
    redis.pipeline = before;
    return said;
  };
  const again = await shop.upload();
  is("the save fails, the picture claimed by a page that does not show it", [await failing(again), shop.claim(again)], [[500, "server_error"], shop.product]);
  is("it stays listed", shop.listedAt(again) !== null, true);
  shop.age(again, LOOSE_ATTACH_SECONDS - 60);
  is("tried again in time, it is saved and off the list", [await shop.onPage([onPage, again]), shop.listedAt(again)], [[200, "ok"], null]);
  const never = await shop.upload();
  await failing(never);
  shop.age(never, LOOSE_ATTACH_SECONDS + 60);
  is("tried again an hour before the job may delete it, it is refused: add it again", await shop.onPage([onPage, again, never]), [400, "pictures"]);
  const siteNever = await shop.upload();
  redis.run(["HSET", `nl:product:pics:${shop.store.statsId}`, siteNever, siteKey("pagepage01")]);
  shop.age(siteNever, LOOSE_ATTACH_SECONDS + 60);
  is("on a store page as well", await shop.onSitePage([onSite, siteNever]), [400, "pictures"]);
  is("an age that does not read saves nothing", await bent((c) => c[0] === "ZMSCORE", ["soon"], () => shop.onPage([onPage, again, never])), [500, "server_error"]);
  is("nor does an answer for fewer pictures", await bent((c) => c[0] === "ZMSCORE", [], () => shop.onPage([onPage, again, never])), [500, "server_error"]);
  const old = shop.name();
  files.set(old, { bytes: JPEG, contentType: "image/jpeg", at: Date.now() });
  redis.run(["HSET", `nl:product:pics:${shop.store.statsId}`, old, shop.product]);
  is("one its page claimed before the list was kept is still saved", [await shop.onPage([onPage, again, old]), files.has(old)], [[200, "ok"], true]);
  is("and taken off again", [await shop.onPage([onPage, again]), files.has(old)], [[200, "ok"], false]);
  shop.age(never, LATE);
  shop.age(siteNever, LATE);
  is("the job deletes both", [await sweepLoosePictures(), files.has(never), files.has(siteNever)], [2, false, false]);
  is("and lets their claims go", [shop.claim(never), shop.claim(siteNever)], [null, null]);
  is("the pages' own pictures stay", [files.has(onPage), files.has(again), files.has(onSite), shop.claim(again)], [true, true, true, shop.product]);

  part("Anything that does not read keeps the picture, listed for a later run");
  const doubted = await shop.upload();
  await failing(doubted);
  const kept = async (what: string, on: (c: (string | number)[]) => boolean, answer: unknown) => {
    shop.age(doubted, LATE);
    is(what, [await bent(on, answer, () => sweepLoosePictures()), files.has(doubted)], [0, true]);
    is("  and it is at the back of the line", Date.now() / 1000 - Number(shop.listedAt(doubted)) < 60, true);
  };
  await kept("the store's id answers out of shape", (c) => c[0] === "GET" && c[1] === `nl:store:id:${shop.store.sid}`, 7);
  await kept("which page claimed it does not read", (c) => c[0] === "HMGET" && String(c[1]).startsWith("nl:product:pics:"), "many");
  await kept("the claims are fewer than asked", (c) => c[0] === "HMGET" && String(c[1]).startsWith("nl:product:pics:"), []);
  await kept("a claim is not a name", (c) => c[0] === "HMGET" && String(c[1]).startsWith("nl:product:pics:"), [0]);
  await kept("the page that claimed it does not read", (c) => c[0] === "GET" && String(c[1]).startsWith("nl:product:page:"), "{");
  await kept("letting the claim go is not confirmed", (c) => c[0] === "EVAL" && c[3] === `nl:product:pics:${shop.store.statsId}`, 0);
  shop.age(doubted, LATE);
  const removeFile = files.delete.bind(files);
  files.delete = () => {
    throw new Error("synthetic: the file store is down");
  };
  is("the file store does not delete it", [await sweepLoosePictures(), files.has(doubted), shop.listedAt(doubted) !== null], [0, true, true]);
  files.delete = removeFile;
  shop.age(doubted, LATE);
  is("read again whole, it is deleted", [await sweepLoosePictures(), files.has(doubted), listed()], [1, false, 0]);
  is("a list that does not read throws", await bent((c) => c[0] === "ZRANGEBYSCORE" && c[1] === LOOSE, "none", () => sweepLoosePictures().then(() => "swept", () => "threw")), "threw");

  part("A product the store lists but that is not in its record");
  const text = "word ".repeat(380);
  while ((await storeForEmail(OWNER))!.catalog.head.length === productIds((await storeForEmail(OWNER))!).length) {
    const more = await addProduct(OWNER, "Another", text, "19", null);
    if (!more.ok) throw new Error("setup: more products");
  }
  const full = (await storeForEmail(OWNER))!;
  const outside = productIds(full).find((id) => !full.catalog.head.some((listing) => listing.id === id))!;
  const waiting = await shop.upload();
  shop.age(waiting, LATE);
  const listing = (c: (string | number)[]) => c[0] === "MGET" && c.some((key) => String(key).endsWith(outside));
  is("its listing gone: the picture may have been on it, and is kept", [await bent(listing, [null], () => sweepLoosePictures()), files.has(waiting)], [0, true]);
  shop.age(waiting, LATE);
  is("its listing read: deleted", [await sweepLoosePictures(), files.has(waiting)], [1, false]);
  is("the first product still shows its picture", (await readListing((await storeForEmail(OWNER))!, shop.product))?.image?.path, big);

  part("Several stores, a limit to each run and to its time");
  const next = await shopOf(OTHER, "loosepicturestwo");
  const [first, second, third] = [await shop.upload(), await next.upload(), await next.upload()];
  shop.age(first, LATE + 30);
  next.age(second, LATE + 20);
  next.age(third, LATE + 10);
  is("the oldest first, no more than the run reads", [await sweepLoosePictures(Date.now(), 2), files.has(first), files.has(second), files.has(third)], [2, false, false, true]);
  const fourth = await shop.upload();
  shop.age(fourth, LATE + 30);
  const clock = Date.now;
  files.delete = (path: string) => {
    const at = clock();
    Date.now = () => at + 61_000;
    return removeFile(path);
  };
  is("past its minute, what is left waits", [await sweepLoosePictures(clock()), files.has(fourth), files.has(third), next.listedAt(third) !== null], [1, false, true, true]);
  Date.now = clock;
  files.delete = removeFile;
  is("a run looks at this many", LOOSE_PICTURES_PER_RUN, 60_000);
  redis.run(["DEL", `nl:store:id:${next.store.sid}`]);
  is("a store that is gone: left to its closing, and off the list", [await sweepLoosePictures(), files.has(third), listed()], [0, true, 0]);

  part("More than one reading of the list holds, and each store read once a run (read before review)");
  {
    const old = Math.floor(Date.now() / 1000) - LATE;
    const many = (sid: string, count: number) => Array.from({ length: count }, (_, i) => [old, `${sid}|images/${"a".repeat(24)}/${i.toString(16).padStart(32, "0")}.jpg`]).flat();
    redis.run(["ZADD", LOOSE, ...many(next.store.sid, LOOSE_PAGE)]);
    redis.run(["ZADD", LOOSE, ...many(shop.store.sid, 1_050)]);
    const sent: string[] = [];
    bend = (commands, replies) => (commands.forEach((c) => sent.push(c[0] === "MGET" ? "listings" : c[0] === "ZRANGEBYSCORE" && c[1] === LOOSE ? "list" : "")), replies);
    const swept = await sweepLoosePictures();
    bend = null;
    is("all of them, in one run", [swept, listed(), sent.filter((c) => c === "list").length], [1_050, 0, 2]);
    is("the store's products read once, though its pictures go a thousand at a time", sent.filter((c) => c === "listings").length, 1);
    redis.run(["ZADD", LOOSE, ...many(shop.store.sid, 1_050)]);
    is("its products not read: every one is kept, at the back of the line", [await bent((c) => c[0] === "MGET", [null], () => sweepLoosePictures()), listed(), await sweepLoosePictures()], [0, 1_050, 0]);
    redis.run(["DEL", LOOSE]);
  }

  part("The daily courses job runs it, and says when it could not");
  const last = await shop.upload();
  shop.age(last, LATE);
  type Answer = { loosePictures?: number | null; loosePicturesFailed?: boolean };
  const cron = async () => (await (await coursesCron(new NextRequest("https://local.example/api/cron/courses"))).json()) as Answer;
  const failed = await bent((c) => c[0] === "ZRANGEBYSCORE" && c[1] === LOOSE, "none", cron);
  is("not read: said, never none", [failed.loosePictures, failed.loosePicturesFailed, files.has(last)], [null, true, true]);
  const ran = await cron();
  is("read: deleted", [ran.loosePictures, ran.loosePicturesFailed ?? false, files.has(last)], [1, false, false]);
  is("a picture copied to the pictures' own bucket goes from there too", readFileSync("lib/loose-pictures.ts", "utf8").includes('await deleteFile(gone, "site_cleanup");') && readFileSync("lib/loose-pictures.ts", "utf8").includes("await dropMirroredPicture(gone);"), true);
  console.error = quiet;
  done();
}
void main();
