/**
 * A ceiling on the photos one review can take (Claude 4, C4-20261106-2720-C5-160). Every new review photo is a put
 * to Vercel Blob, a paid operation the SDK may retry, made before anything else; the only ceilings were the store's
 * public figure and ten changes per order an hour, so one buyer could make many puts. Now:
 *
 *   - each review takes at most MAX_REVIEW_PHOTOS new photos over its whole life, counted on the review's own
 *     record (photoPuts) and on a hash beside it, by the write the review already makes (one more read and write in
 *     the same requests), under the product's lock;
 *   - the slot is granted by that write BEFORE the put; a write that fails, is busy or has no room never puts;
 *   - a photo past the ceiling is not stored, the words are, and the buyer is told so in plain words;
 *   - a put that fails after its slot was granted keeps the slot used (the cost side fails closed), the words stay
 *     saved and the buyer is told the photo was not added;
 *   - taking a photo off needs no put and no slot;
 *   - a counter that cannot be read is taken as the ceiling, never as zero;
 *   - deleting the review and writing it again does not reset the count (review M1 on #2863): the count is also kept
 *     on its own hash beside the product's reviews, which a buyer's delete leaves in place; it goes with a person's
 *     erasure (second review of #2863: the id is computed again from their address), with the product's reviews
 *     (dropReviews) or with the store;
 *   - no helper puts a review photo without a slot.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/review/route";
import { addProduct, claimHandle, ensureStatsId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { CHANGE_REVIEW, dropReviews, forgetReviewsPerson, parseReview, readReview, reviewId, setHidden, summaryOf } from "@/lib/reviews";
import { dataUsed } from "@/lib/store-data";
import * as summaryRules from "@/lib/review-summary";
import * as reviewPhoto from "@/lib/review-photo";
import { sweepTaskUploads } from "@/lib/assignment";
import { deleteFile } from "@/lib/file-store";
import { REVIEW_NOTICES } from "@/components/review-form";
import { GIVING_WORDS } from "@/lib/buyer-words/giving";
import { PERSON_DATA } from "@/lib/person-data";
import { paidPeriod } from "./billing-period-fixture";
import { ORDERS_INCLUDED } from "@/lib/order-rules";
import { store as redis } from "./redis-stub";
import { blobControl } from "./review-photo-limit-blob";
import { files } from "./failure-cleanup-world";
import { afterTasks } from "./next-server-after-world";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_review_photo_limit_only";

const OWNER = "photo-limit@example.com";
const HANDLE = "photo-limit-shop";
const ACCOUNT = "acct_1TestPhotoL001";
const SESSIONS: Record<string, { email: string; pi: string }> = {
  cs_test_reviewphotolimit00001: { email: "buyer-one@example.com", pi: "pi_ReviewPhotoLimit01" },
  cs_test_reviewphotolimit00002: { email: "buyer-two@example.com", pi: "pi_ReviewPhotoLimit02" },
};
const [ONE, TWO] = Object.keys(SESSIONS);

let productId = "";
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const session = url.pathname.replace("/v1/checkout/sessions/", "");
  if (url.hostname === "api.stripe.com" && SESSIONS[session]) {
    return Response.json({
      id: session,
      status: "complete",
      payment_status: "paid",
      amount_total: 1000,
      created: Math.floor(Date.now() / 1000) - 3600,
      mode: "payment",
      metadata: { store: HANDLE, product: productId },
      customer_details: { email: SESSIONS[session].email },
      payment_intent: { id: SESSIONS[session].pi, latest_charge: { refunded: false, amount_refunded: 0 } },
    });
  }
  return Response.json({ error: { message: "not in this test" } }, { status: 404 });
}) as typeof fetch;

/** A JPEG's first bytes, enough to be read (as in tests/review-photo.test.ts). */
function jpeg(width: number, height: number): string {
  const bytes = [0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 3, ...new Array(12).fill(0)];
  return `data:image/jpeg;base64,${Buffer.from(bytes).toString("base64")}`;
}

/** The order an hour allows ten changes; the ceiling under test is not that one, so each send starts a fresh hour. */
function forgetOrderHour(): void {
  for (const key of redis.keys()) if (key.includes("review-order")) redis.run(["DEL", key]);
}

async function send(session: string, fields: Record<string, string>) {
  forgetOrderHour();
  const form = new FormData();
  for (const [k, v] of Object.entries({ handle: HANDLE, product: productId, session_id: session, back: "review", rating: "5", text: "Great recipes.", ...fields })) form.set(k, v);
  return POST(new NextRequest("https://marktmorgen.com/api/store/review", { method: "POST", body: form, headers: { origin: "https://marktmorgen.com", host: "marktmorgen.com" } }));
}
const statusOf = (res: Response) => new URL(res.headers.get("location") ?? "https://x/").searchParams.get("status");

async function main() {
  redis.clear();
  await claimHandle(OWNER, HANDLE, "Photo Limit Shop", "");
  await ensureStatsId(OWNER);
  const linked = await setStripeAccount(OWNER, ACCOUNT, true);
  if (!linked.ok) throw new Error(`no account: ${linked.reason}`);
  const added = await addProduct(OWNER, "Weeknight recipes", "Thirty dinners.", "10");
  if (!("product" in added) || !added.product) throw new Error("no product");
  productId = (added as { product: { id: string } }).product.id;
  await setSubscription(OWNER, { customerId: "cus_ReviewPhotoLimit", subscriptionId: "sub_ReviewPhotoLimit", active: true, tier: "pro", cycle: "month", period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const statsId = store.statsId as string;
  const idOne = reviewId(statsId, productId, SESSIONS[ONE].email);
  const idTwo = reviewId(statsId, productId, SESSIONS[TWO].email);
  const kept = (id: string) => readReview(statsId, productId, id);
  const MAX = (summaryRules as Record<string, unknown>).MAX_REVIEW_PHOTOS;

  part("The ceiling is a number of the code, the same everywhere");
  is("three new photos per review over its whole life", MAX, 3);

  part("A write that cannot be made never puts a photo");
  const lock = `nl:rev:lock:${statsId}:${productId}`;
  redis.run(["SET", lock, "someone-else", "EX", 60]);
  is("the product is busy: the buyer is told", statusOf(await send(ONE, { photo: jpeg(1200, 900) })), "busy");
  is("and no photo was put, not even one deleted after", blobControl.puts.length, 0);
  redis.run(["DEL", lock]);

  part("Healthy: the first photo, then two replacements");
  is("the first review with a photo is saved", statusOf(await send(ONE, { photo: jpeg(1200, 900) })), "saved");
  const first = (await kept(idOne))?.photo ?? null;
  is("its photo is on the review", Boolean(first && files.has(first.path)), true);
  is("one put", blobControl.puts.length, 1);
  is("the review counts one photo granted", (await kept(idOne) as unknown as { photoPuts?: number })?.photoPuts, 1);
  is("a second photo replaces it", statusOf(await send(ONE, { photo: jpeg(1000, 800), text: "Second photo." })), "updated");
  const second = (await kept(idOne))?.photo ?? null;
  is("the new one is on, the old one deleted", { on: second?.path !== first?.path && files.has(second?.path ?? ""), old: files.has(first?.path ?? "") }, { on: true, old: false });
  is("a third photo replaces it too", statusOf(await send(ONE, { photo: jpeg(900, 700), text: "Third photo." })), "updated");
  const third = (await kept(idOne))?.photo ?? null;
  is("three puts in all", blobControl.puts.length, 3);
  is("the review counts three", (await kept(idOne) as unknown as { photoPuts?: number })?.photoPuts, 3);

  part("Past the ceiling: the words are saved, the photo is not put");
  is("a fourth photo: the buyer is told it was not added", statusOf(await send(ONE, { photo: jpeg(800, 600), text: "Fourth try." })), "photoLimit");
  is("its words were saved", (await kept(idOne))?.text, "Fourth try.");
  is("the third photo is still the one shown", (await kept(idOne))?.photo, third);
  is("no fourth put", blobControl.puts.length, 3);
  is("a fifth photo: the same answer", statusOf(await send(ONE, { photo: jpeg(700, 500), text: "Fifth try." })), "photoLimit");
  is("still three puts", blobControl.puts.length, 3);
  is("the count stays at the ceiling", (await kept(idOne) as unknown as { photoPuts?: number })?.photoPuts, 3);
  is("an edit with no photo is the usual answer", statusOf(await send(ONE, { text: "Just words." })), "updated");

  part("Taking the photo off needs no put and no slot");
  is("removed", statusOf(await send(ONE, { photo_remove: "yes", text: "No photo now." })), "updated");
  is("the review has no photo", (await kept(idOne))?.photo ?? null, null);
  is("the old photo is deleted", files.has(third?.path ?? ""), false);
  is("no put for it", blobControl.puts.length, 3);
  is("over the review's whole life: a photo after it was taken off is not put either", statusOf(await send(ONE, { photo: jpeg(800, 600) })), "photoLimit");
  is("still three puts", blobControl.puts.length, 3);

  part("Deleting the review and writing it again does not reset the count (review M1 on #2863)");
  for (let round = 1; round <= 3; round += 1) {
    // Altered 2026-11-09 (rule 23): a delete now asks first (Claude 6's audit 21, WCAG 3.3.6); the buyer's yes is confirm=yes.
    is(`round ${round}: the buyer deletes their review`, statusOf(await send(ONE, { action: "delete", confirm: "yes" })), "deleted");
    is(`round ${round}: the review is gone`, await kept(idOne), null);
    is(`round ${round}: written again with a photo, the words are saved and the photo is refused`, statusOf(await send(ONE, { photo: jpeg(800, 600), text: `Again ${round}.` })), "photoLimit");
    is(`round ${round}: no new put`, blobControl.puts.length, 3);
    is(`round ${round}: the new record carries the kept count`, (await kept(idOne) as unknown as { photoPuts?: number })?.photoPuts, 3);
  }
  const countKey = `nl:rev:${statsId}:${productId}:photos`;
  // Altered 2026-11-09 (rule 23): the delete carries the buyer's yes (confirm=yes), as the confirm step now requires.
  is("control: the buyer's own delete keeps the count", [statusOf(await send(ONE, { action: "delete", confirm: "yes" })), redis.run(["HGET", countKey, idOne])], ["deleted", "3"]);

  part("A person's erasure takes the count too (second review of #2863): nothing is left under an id their address gives again");
  is("erased with their review already deleted: no review to delete", (await forgetReviewsPerson(statsId, [productId], SESSIONS[ONE].email, store)).records, 0);
  is("the count under their id is gone", redis.run(["HGET", countKey, idOne]), null);
  is("written again after the erasure, a photo is a new review's first", statusOf(await send(ONE, { photo: jpeg(800, 600), text: "After erasure." })), "saved");
  is("one new put, inside a new slot", blobControl.puts.length, 4);
  const healthy = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const reply = await healthy(commands);
    // The count's deletion answered in an unknown shape; every other command as Redis answers it.
    return reply.map((r, i) => (commands[i][0] === "HDEL" && String(commands[i][1]).endsWith(":photos") ? "garbled" : r));
  }) as typeof redis.pipeline;
  const refused = await forgetReviewsPerson(statsId, [productId], SESSIONS[ONE].email, store).then(() => "done", (error: unknown) => (error as Error).name);
  redis.pipeline = healthy;
  is("the count's deletion answered in an unknown shape: the erasure is not said as done", refused, "UnknownReplyError");
  is("and the review, with its photo to delete, is still there for the erasure's next try", Boolean((await kept(idOne))?.photo), true);
  is("erased with the review there", (await forgetReviewsPerson(statsId, [productId], SESSIONS[ONE].email, store)).records, 1);
  is("its count goes with it", redis.run(["HGET", countKey, idOne]), null);

  part("A put that fails after its slot was granted");
  blobControl.fail = true;
  is("the buyer is told the photo was not added", statusOf(await send(TWO, { photo: jpeg(1200, 900), text: "Words from two." })), "photoFailed");
  blobControl.fail = false;
  is("the words were saved", (await kept(idTwo))?.text, "Words from two.");
  is("with no photo", (await kept(idTwo))?.photo ?? null, null);
  is("the slot stays used: the cost side fails closed", (await kept(idTwo) as unknown as { photoPuts?: number })?.photoPuts, 1);
  is("one put was tried", blobControl.puts.length, 5);

  part("The kept count read in an unknown shape is the ceiling, never zero");
  const SESSION_THREE = "cs_test_reviewphotolimit00003";
  SESSIONS[SESSION_THREE] = { email: "buyer-three@example.com", pi: "pi_ReviewPhotoLimit03" };
  const original = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const reply = await original(commands);
    // The kept count's read, answered in an unknown shape; every other command as Redis answers it.
    return reply.map((r, i) => (commands[i][0] === "HGET" && String(commands[i][1]).endsWith(":photos") ? ["garbled"] : r));
  }) as typeof redis.pipeline;
  const unknownStatus = statusOf(await send(SESSION_THREE, { photo: jpeg(1200, 900), text: "Words from three." }));
  redis.pipeline = original;
  is("a new review whose kept count reads garbled: the words are saved, the photo refused", unknownStatus, "photoLimit");
  is("no put for it", blobControl.puts.length, 5);

  part("A photo no review holds any more is always deleted, at once or by the daily job (#5467)");
  const FOUR = "cs_test_reviewphotolimit00004";
  SESSIONS[FOUR] = { email: "buyer-four@example.com", pi: "pi_ReviewPhotoLimit04" };
  // The hour's ceiling of one connection is not the one under test either.
  for (const key of redis.keys()) if (key.startsWith("nl:rl:")) redis.run(["DEL", key]);
  const idFour = reviewId(statsId, productId, SESSIONS[FOUR].email);
  const daily = async (at: number) => (await sweepTaskUploads((paths) => deleteFile(paths, "site_cleanup"), at)).filter((path) => path.startsWith("images/"));
  // The put that failed above left its name to the job as well: taken first.
  await daily(Date.now() + 2 * 86_400_000);
  await send(FOUR, { photo: jpeg(1200, 900), text: "Words from four." });
  const old = (await kept(idFour))!.photo!.path;
  blobControl.failDel = true;
  is("replaced while the file store deletes nothing: the buyer's review is saved with the new one", statusOf(await send(FOUR, { photo: jpeg(1000, 800) })), "updated");
  const now = (await kept(idFour))!.photo!.path;
  blobControl.failDel = false;
  is("(control) the old one is still kept", [now !== old, files.has(old), files.has(now)], [true, true, true]);
  is("the next daily run deletes it, and only it", [await daily(Date.now() + 86_400_000), files.has(old), files.has(now)], [[old], false, true]);
  blobControl.failDel = true;
  await send(FOUR, { action: "delete", confirm: "yes" });
  blobControl.failDel = false;
  is("a deleted review's photo goes the same way", [await kept(idFour), files.has(now), await daily(Date.now() + 86_400_000), files.has(now)], [null, true, [now], false]);
  blobControl.lost = true;
  const before = new Set(files.keys());
  is("a photo kept by a put that did not answer: the buyer is told it was not added", statusOf(await send(FOUR, { photo: jpeg(900, 700), text: "Again." })), "photoFailed");
  blobControl.lost = false;
  const left = [...files.keys()].filter((path) => !before.has(path));
  is("(control) the file store has it, and no review does", [left.length, (await kept(idFour))?.photo ?? null], [1, null]);
  is("not deleted within the day, while a late put could still land", [await daily(Date.now() + 3_600_000), files.has(left[0])], [[], true]);
  is("deleted by the daily job after it", [await daily(Date.now() + 2 * 86_400_000), files.has(left[0])], [left, false]);

  part("A database that does not answer in the middle leaves no photo behind either");
  const real = redis.pipeline.bind(redis);
  const reviewsKey = `nl:rev:${statsId}:${productId}`;
  const writes = (verb: string) => (commands: (string | number)[][]) => commands.some((c) => c[0] === verb && c[1] === reviewsKey);
  /** One request whose answer is lost: `landed` says whether it was done. What comes after it is answered, unless `deaf`. */
  const losing = async <T>(which: (commands: (string | number)[][]) => boolean, landed: boolean, work: () => Promise<T>, deaf = false): Promise<T> => {
    let lost = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (lost && deaf && commands.some((c) => c[0] === "HGET" && c[1] === reviewsKey)) throw new Error("no answer (test)");
      if (lost || !which(commands)) return real(commands);
      lost = true;
      if (landed) await real(commands);
      throw new Error("no answer (test)");
    }) as typeof redis.pipeline;
    try {
      return await work();
    } finally {
      redis.pipeline = real;
      if (!lost) throw new Error("the request to lose was never made");
    }
  };
  /** A buyer of their own, with a photo on their review: its path, and what sends for them. */
  let buyers = 0;
  const withPhoto = async () => {
    buyers += 1;
    for (const key of redis.keys()) if (key.startsWith("nl:rl:")) redis.run(["DEL", key]);
    const session = `cs_test_reviewphotolost0000${buyers}`;
    SESSIONS[session] = { email: `buyer-lost-${buyers}@example.com`, pi: `pi_ReviewPhotoLost0${buyers}` };
    const id = reviewId(statsId, productId, SESSIONS[session].email);
    await send(session, { photo: jpeg(1200, 900), text: `Lost ${buyers}.` });
    return { id, session, path: (await kept(id))!.photo!.path };
  };
  const gone = await withPhoto();
  is("deleted, the answer lost: said as deleted", await losing(writes("HDEL"), true, async () => statusOf(await send(gone.session, { action: "delete", confirm: "yes" }))), "deleted");
  is("and its photo is deleted", [await kept(gone.id), files.has(gone.path)], [null, false]);
  const count = async () => (await summaryOf(statsId, productId)).count;
  const counts = (commands: (string | number)[][]) => commands.some((c) => c[0] === "HGETALL" && c[1] === reviewsKey);
  /** The product's numbers written or taken away, by themselves or in the script that asks whether the store is there. */
  const stars = (c: (string | number)[]) => (String(c[1]).startsWith("nl:rev") && c[2] === productId) || (c[0] === "EVAL" && c.map(String).includes(productId));
  const drop = async (session: string) => statusOf(await send(session, { action: "delete", confirm: "yes" }));
  const uncounted = await withPhoto();
  const others = await count();
  is("the other reviews not read: the buyer is told to try again", await losing(counts, false, () => drop(uncounted.session)), "error");
  is("and nothing changed: the review, its photo and its stars", [(await kept(uncounted.id))?.photo?.path, files.has(uncounted.path), await count()], [uncounted.path, true, others]);
  is("pressed again, the review goes with its photo and its stars", [await drop(uncounted.session), await kept(uncounted.id), files.has(uncounted.path), await count()], ["deleted", null, false, others - 1]);
  const half = await withPhoto();
  let sent = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (sent && counts(commands)) throw new Error("no answer (test)");
    if (!writes("HDEL")(commands)) return real(commands);
    sent = true;
    await real(commands);
    throw new Error("no answer (test)");
  }) as typeof redis.pipeline;
  const told = await drop(half.session);
  redis.pipeline = real;
  is("deleted, its answer lost and nothing counted after it: told to try again, and its photo and its stars are gone", [told, await kept(half.id), files.has(half.path), await count()], ["error", null, false, others - 1]);
  const part2 = await withPhoto();
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!writes("HDEL")(commands)) return real(commands);
    redis.pipeline = real;
    await real(commands.filter((c) => !stars(c)));
    throw new Error("no answer (test)");
  }) as typeof redis.pipeline;
  is("deleted without its stars, which are counted again", [await drop(part2.session), await count()], ["deleted", others - 1]);
  const twice = await withPhoto();
  let gone1 = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (gone1 && counts(commands)) throw new Error("no answer (test)");
    if (!writes("HDEL")(commands)) return real(commands);
    gone1 = true;
    await real(commands.filter((c) => !stars(c)));
    throw new Error("no answer (test)");
  }) as typeof redis.pipeline;
  const lost = await drop(twice.session);
  is("deleted without its stars, and not counted again: told to try again, its stars still there", [lost, await kept(twice.id), await count()], ["error", null, others]);
  is("pressed again while they cannot be counted: still not said as deleted", await drop(twice.session), "error");
  redis.pipeline = real;
  is("pressed once more, its stars go before it is said as deleted", [await drop(twice.session), await count()], ["deleted", others - 1]);
  const hid = await withPhoto();
  await setHidden(statsId, productId, hid.id, true, "unrelated");
  const roomUsed = async () => (await dataUsed((await storeForEmail(OWNER))!))?.used;
  const room = await roomUsed();
  if (!room) throw new Error("the room did not read");
  is("a hidden one, the other reviews not read: nothing deleted, and no room taken", [await losing(counts, false, () => drop(hid.session)), (await kept(hid.id))?.hidden, (await roomUsed()) === room], ["error", true, true]);
  const still = await withPhoto();
  is("not deleted: the buyer is told to try again", await losing(writes("HDEL"), false, async () => statusOf(await send(still.session, { action: "delete", confirm: "yes" }))), "error");
  is("and the review keeps its photo", [(await kept(still.id))?.photo?.path, files.has(still.path)], [still.path, true]);

  // What the route leaves for after its answer (tests/next-server-after-world.ts holds it), run now.
  const month = `nl:voice:${statsId}:${new Date().toISOString().slice(0, 7)}`;
  const quote = (text: string) =>
    redis.run(["SET", month, JSON.stringify({ month: new Date().toISOString().slice(0, 7), at: Date.now(), days: 90, texts: 9, sources: ["review"], themes: [{ name: "Size", note: "", count: 1, examples: [{ source: "review", text }] }] })]);
  const later = async () => { for (const task of afterTasks.splice(0)) if (typeof task === "function") await task(); };
  const unsure = async (landed: boolean, readAfter: boolean) => {
    const buyer = await withPhoto();
    await later();
    quote(`Lost ${buyers}.`);
    const said = await losing(writes("HDEL"), landed, async () => {
      const status = statusOf(await send(buyer.session, { action: "delete", confirm: "yes" }));
      if (!readAfter) await later();
      return status;
    }, true);
    await later();
    return { buyer, left: [said, Boolean(await kept(buyer.id)), files.has(buyer.path), redis.keys().includes(month)] };
  };
  const both = await unsure(true, true);
  is("deleted, and neither that nor the look after it answered: once the buyer is told to try again, its photo and its quoted words go", both.left, ["error", false, false, false]);
  is("(pressed again, it is said as deleted)", await drop(both.buyer.session), "deleted");
  // After the answer, the review is read as gone and the summaries do not answer, once or for good.
  for (const times of [1, 9]) {
    const buyer = await withPhoto();
    await later();
    quote(`Lost ${buyers}.`);
    await losing(writes("HDEL"), true, () => drop(buyer.session), true);
    let misses = 0;
    const answering = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (misses < times && commands.some((c) => c[0] === "GET" && c[1] === month)) {
        misses += 1;
        throw new Error("no answer (test)");
      }
      return real(commands);
    }) as typeof redis.pipeline;
    await later().catch(() => {});
    redis.pipeline = answering;
    is(`the words not forgotten at first, ${times === 1 ? "once" : "nor again"}: the photo goes all the same${times === 1 ? ", and the words on the second try" : ""}`, [files.has(buyer.path), redis.keys().includes(month)], [false, times !== 1]);
    redis.run(["DEL", month]);
  }
  is("not deleted, and neither answered: the review keeps its photo, and its words stay quoted", (await unsure(false, true)).left, ["error", true, true, true]);
  is("nor the read after the answer: the photo is not touched on a guess, and the words go", (await unsure(false, false)).left, ["error", true, true, false]);
  const rewritten = await withPhoto();
  await later();
  await losing(writes("HDEL"), true, () => drop(rewritten.session), true);
  await send(rewritten.session, { photo: jpeg(1000, 800), text: "Written again." });
  await later();
  const written = (await kept(rewritten.id))?.photo?.path ?? "";
  is("written again before it: only the old photo goes", [files.has(rewritten.path), files.has(written)], [false, true]);

  const tabs = await withPhoto();
  redis.pipeline = (async (commands: (string | number)[][]) => {
    // The other tab's photo lands after this one read the review, and before it deletes it.
    if (!writes("HDEL")(commands) && commands.some((c) => c[0] === "SET" && String(c[1]).startsWith("nl:rev:lock:"))) {
      redis.pipeline = real;
      await send(tabs.session, { photo: jpeg(1000, 800), text: "From the other tab." });
    }
    return real(commands);
  }) as typeof redis.pipeline;
  const held = new Set(files.keys());
  is("a photo put on in another tab, meanwhile: deleted", statusOf(await send(tabs.session, { action: "delete", confirm: "yes" })), "deleted");
  redis.pipeline = real;
  is("with the review, and neither photo stays", [await kept(tabs.id), files.has(tabs.path), [...files.keys()].filter((path) => !held.has(path))], [null, false, []]);

  /** The write of the photo itself, not the one of the words before it. */
  const photoWrite = (commands: (string | number)[][]) => commands.some((c) => c[1] === CHANGE_REVIEW && c[3] === reviewsKey && [...files.keys()].some((path) => path.startsWith("images/") && !shown.has(path) && String(c[10]).includes(path)));
  let shown = new Set<string>();
  const swap = async (landed: boolean, deaf = false) => {
    const buyer = await withPhoto();
    shown = new Set(files.keys());
    const status = await losing(photoWrite, landed, async () => statusOf(await send(buyer.session, { photo: jpeg(1000, 800), text: "Swapped." })), deaf);
    const fresh = [...files.keys()].filter((path) => !shown.has(path));
    return { status, on: (await kept(buyer.id))?.photo?.path, old: buyer.path, oldKept: files.has(buyer.path), fresh };
  };
  const swapped = await swap(true);
  is("a photo replaced, the answer lost: the new one is on, and the old one is deleted", [swapped.status, swapped.fresh, swapped.oldKept], ["updated", [swapped.on], false]);
  const unswapped = await swap(false);
  is("not replaced: the buyer is told, the old one stays, and the new one is deleted", [unswapped.status, unswapped.on, unswapped.oldKept, unswapped.fresh], ["photoFailed", unswapped.old, true, []]);
  const unknown = await swap(true, true);
  is("not known, even read again: neither is deleted, since the review may show either", [unknown.status, unknown.oldKept, unknown.fresh], ["error", true, [unknown.on]]);

  part("A store keeps new photos for as many orders as its plan covers, whatever an order holds (#4180)");
  {
    const mine = () => redis.keys().filter((key) => key.startsWith("nl:rl:review-photos:"));
    const most = ORDERS_INCLUDED.pro * Number(MAX);
    is("one count for the store, for thirty days", [mine().length, Number(redis.run(["TTL", mine()[0]])) > 29 * 86_400], [1, true]);
    const fresh = async () => {
      redis.run(["DEL", ...redis.keys().filter((key) => key.startsWith("nl:rl:") && !key.startsWith("nl:rl:review-photos:"))]);
      await dropReviews(statsId, productId);
    };
    const press = async (): Promise<unknown[]> => {
      await fresh();
      const before = blobControl.puts.length;
      return [statusOf(await send(ONE, { photo: jpeg(800, 600) })), blobControl.puts.length - before, (await kept(idOne))?.text !== undefined, Boolean((await kept(idOne))?.photo)];
    };
    redis.run(["SET", mine()[0], String(most - 1), "EX", 1_000]);
    is("the last one is kept", await press(), ["saved", 1, true, true]);
    is("past it the words are saved, no photo is put, and the buyer is told", await press(), ["photoPaused", 0, true, false]);
    is("the store's next window opens again", [redis.run(["DEL", mine()[0]]), await press()], [1, ["saved", 1, true, true]]);
    const real = redis.pipeline.bind(redis);
    for (const lost of [true, false]) {
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (!commands.some((c) => String(c[1]).startsWith("nl:rl:review-photos:"))) return real(commands);
        if (lost) throw new Error("the database did not answer (synthetic)");
        return [];
      }) as typeof redis.pipeline;
      const said = await press().finally(() => { redis.pipeline = real; });
      is(`the count ${lost ? "is lost" : "comes back in another shape"}: no photo is put on a guess`, said, ["photoPaused", 0, true, false]);
    }
    await fresh();
    const again = async (width: number) => {
      for (const key of redis.keys()) if (key.startsWith("nl:rl:") && !key.startsWith("nl:rl:review-photos:")) redis.run(["DEL", key]);
      return statusOf(await send(ONE, { photo: jpeg(width, 600) }));
    };
    const window = mine()[0] ?? `nl:rl:review-photos:${statsId}`;
    redis.run(["SET", window, String(most), "EX", 1_000]);
    is("the same review, sent four times while the store can keep no more", [await again(800), await again(801), await again(802), await again(803)], Array(4).fill("photoPaused"));
    is("none of its own three is used", [(await kept(idOne))?.photoPuts, redis.run(["HGET", `nl:rev:${statsId}:${productId}:photos`, idOne])], [undefined, null]);
    redis.run(["DEL", ...mine()]);
    is("so in the store's next window it takes all three, and no more", [await again(800), await again(801), await again(802), await again(803), (await kept(idOne))?.photoPuts], ["updated", "updated", "updated", "photoLimit", 3]);
    is("and the one past its own three takes nothing from the store's count", mine().map((key) => redis.run(["GET", key])), ["3"]);
    await fresh();
  }

  part("A photo put on while its review is taken away by something else");
  {
    /** The buyer puts a new photo on from another tab right before the first request `when` picks. */
    const meanwhile = async <T>(when: (command: (string | number)[]) => boolean, put: () => Promise<unknown>, work: () => Promise<T>): Promise<T> => {
      const real = redis.pipeline.bind(redis);
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (commands.some(when)) {
          redis.pipeline = real;
          await put();
        }
        return real(commands);
      }) as typeof redis.pipeline;
      return work().finally(() => { redis.pipeline = real; });
    };
    const pictures = () => [...files.keys()].filter((path) => path.startsWith("images/"));
    const erased = await withPhoto();
    let before = new Set(pictures());
    const handed: string[] = [];
    const other = (session: string) => send(session, { photo: jpeg(1000, 800), text: "From the other tab." });
    const listed = (await meanwhile((c) => c[0] === "SET" && String(c[1]).startsWith("nl:rev:lock:"), () => other(erased.session), async () =>
      forgetReviewsPerson(statsId, [productId], SESSIONS[erased.session].email, (await storeForEmail(OWNER))!, handed))).photos;
    const fresh = pictures().filter((path) => !before.has(path));
    is("the person erased: the photo that was read and the new one are both handed on to be deleted", [await kept(erased.id), fresh.length, listed, handed], [null, 1, [erased.path, ...fresh], [erased.path, ...fresh]]);

    const plain = await withPhoto();
    is("no other tab: its one photo, once", (await forgetReviewsPerson(statsId, [productId], SESSIONS[plain.session].email, (await storeForEmail(OWNER))!)).photos, [plain.path]);

    const dropped = await withPhoto();
    before = new Set(pictures());
    let said: string | null = null;
    const back = await meanwhile((c) => c[0] === "DEL" && c[1] === reviewsKey, async () => { said = statusOf(await other(dropped.session)); }, () => dropReviews(statsId, productId));
    is("the product removed: the other tab is told nothing was saved, and no photo is left out", [said, back.includes(dropped.path), pictures().filter((path) => !before.has(path))], ["busy", true, []]);
    const held = await withPhoto();
    redis.run(["SET", `nl:rev:lock:${statsId}:${productId}`, "another", "EX", 60]);
    is("its reviews being changed all the while: nothing is deleted, and it says so", [await dropReviews(statsId, productId).then(() => "done", () => "failed"), (await kept(held.id))?.photo?.path], ["failed", held.path]);
    redis.run(["DEL", `nl:rev:lock:${statsId}:${productId}`]);
    await dropReviews(statsId, productId);
  }

  part("The kept count goes with the product's reviews");
  await send(ONE, { photo: jpeg(800, 600) });
  is("control: the count is kept on its own hash", redis.keys().includes(countKey), true);
  await dropReviews(statsId, productId);
  is("dropReviews deletes it with the reviews", redis.keys().includes(countKey), false);
  is(
    "the person's own page says the count is erased with their reviews",
    PERSON_DATA.some((line) => line.file === "lib/reviews.ts" && line.how === "erased" && /new photos/.test(line.what)),
    true,
  );
  is("and never that it is kept", PERSON_DATA.some((line) => line.file === "lib/reviews.ts" && line.how === "kept" && /new photos|one-way id/.test(line.what)), false);

  part("No put outside a granted slot (second review of #2863, LEVE)");
  is("the photo module has no helper that puts without a slot", "keepReviewPhoto" in reviewPhoto, false);

  part("The counter as kept");
  const raw = (extra: Record<string, unknown>) =>
    JSON.stringify({ id: "a".repeat(24), productId: "prod000001", reference: "cs_x", pi: "pi_x", rating: 5, text: "x", name: "", createdAt: 1, editedAt: 0, hidden: false, refunded: false, reply: null, photo: null, ...extra });
  const puts = (extra: Record<string, unknown>) => (parseReview(raw(extra)) as unknown as { photoPuts?: number } | null)?.photoPuts ?? 0;
  is("a review written before the counter counts none", puts({}), 0);
  is("a count kept is read as kept", puts({ photoPuts: 2 }), 2);
  is("a count that is not a whole number is taken as the ceiling, never as zero", [puts({ photoPuts: "1" }), puts({ photoPuts: -1 }), puts({ photoPuts: 1.5 }), puts({ photoPuts: null })], [3, 3, 3, 3]);
  is("a count past the ceiling is the ceiling", puts({ photoPuts: 99 }), 3);

  part("What the buyer reads");
  is("the ceiling's notice is a done notice: the review was saved", REVIEW_NOTICES.photoLimit, { text: GIVING_WORDS.en.reviewNotices.photoLimit });
  is("a failed put is said as something that went wrong", REVIEW_NOTICES.photoFailed?.alert, true);
  is("every buyer language says both", Object.values(GIVING_WORDS).every((w) => ["photoLimit", "photoFailed"].every((k) => typeof (w.reviewNotices as Record<string, string>)[k] === "string")), true);
  is("each names the ceiling's number", Object.values(GIVING_WORDS).every((w) => (w.reviewNotices as Record<string, string>).photoLimit?.includes(String(MAX))), true);
  is("German in the formal register", /\bIhre\b/.test((GIVING_WORDS.de.reviewNotices as Record<string, string>).photoLimit ?? ""), true);
  is("the store-paused notice keeps its own words", GIVING_WORDS.en.reviewNotices.photoPaused, "Your review was saved, but the new photo was not added: this store is not taking new photos right now.");

  done();
}

main();
