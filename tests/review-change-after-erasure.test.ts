/**
 * A review changed while its store is being erased (lib/reviews.ts, creatorChange). The refund job, a creator who
 * hides or answers a review and one who takes a photo off all read the review, wait, and write it whole. The erasure
 * takes no product's lock, so when it deleted the review in between, the write put the buyer's name and words back,
 * with nothing left to delete them again.
 */
import { deleteReview, markRefunded, readReview, saveReview, setHidden, setReply, setReviewPhoto } from "@/lib/reviews";
import { dataUsed, noteData } from "@/lib/store-data";
import { ROOM } from "./data-room";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const STATS = "a".repeat(32);
const PRODUCT = "abcdef012345";
const PI = "pi_reviewchange";
const ROW = `nl:rev:${STATS}:${PRODUCT}`;
const one = async (command: (string | number)[]) => (await redis.pipeline([command]))[0];
const left = () => redis.keys().filter((key) => key.startsWith("nl:rev:") || key.startsWith("nl:rsum:")).filter((key) => !key.startsWith("nl:rev:lock:"));

async function review(): Promise<string> {
  redis.clear();
  const saved = await saveReview(STATS, { productId: PRODUCT, email: "reader@example.com", reference: "cs_test_reviewchange0001", pi: PI, rating: 5, text: "Kept me going all winter.", name: "Rowan Reader" }, ROOM);
  if (typeof saved !== "object" || !("review" in saved)) throw new Error(`not saved: ${JSON.stringify(saved)}`);
  return saved.review.id;
}

/** Everything of the store's reviews gone, as its erasure leaves it, right after the first command `picks` is answered. */
async function erasedAfter<T>(picks: (command: (string | number)[]) => boolean, work: () => Promise<T>): Promise<T | "threw"> {
  const pipeline = redis.pipeline.bind(redis);
  let erased = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await pipeline(commands);
    if (!erased && commands.some(picks)) {
      erased = true;
      for (const key of left()) await pipeline([["DEL", key]]);
    }
    return replies;
  }) as typeof redis.pipeline;
  try {
    const answer = await work();
    is("the erasure came in the middle", erased, true);
    return answer;
  } catch {
    return "threw";
  } finally {
    redis.pipeline = pipeline;
  }
}
const readsRow = (c: (string | number)[]) => c[0] === "HGET" && c[1] === ROW;

async function main(): Promise<void> {
  part("deleted between the read and the write: nothing comes back");
  const changes: [string, (id: string) => Promise<unknown>, unknown][] = [
    ["marked refunded", () => markRefunded(STATS, PI), "threw"],
    ["hidden", (id) => setHidden(STATS, PRODUCT, id, true, "private"), "busy"],
    ["answered", (id) => setReply(STATS, PRODUCT, id, "Thank you!", ROOM), "busy"],
    ["its photo taken off", (id) => setReviewPhoto(STATS, PRODUCT, id, null), "busy"],
  ];
  for (const [what, change, says] of changes) {
    const id = await review();
    const answer = await erasedAfter(readsRow, () => change(id));
    is(`${what}: no key of the store's reviews is written again`, left(), []);
    is(`${what}: said as not done`, answer, says);
  }

  part("deleted while its numbers are counted again: no numbers are kept for it");
  {
    const id = await review();
    await erasedAfter((c) => c[0] === "HGETALL" && c[1] === ROW, () => setHidden(STATS, PRODUCT, id, true, "private"));
    is("nothing is left", left(), []);
  }

  part("deleted by its buyer while the store is erased: neither its hide nor the other reviews' numbers are kept");
  {
    const id = await review();
    await setHidden(STATS, PRODUCT, id, true, "private");
    await saveReview(STATS, { productId: PRODUCT, email: "second@example.com", reference: "cs_test_reviewchange0002", pi: "pi_other", rating: 4, text: "Good.", name: "Sam" }, ROOM);
    await erasedAfter((c) => c[0] === "HGETALL" && c[1] === ROW, () => deleteReview(STATS, PRODUCT, id, ROOM));
    is("nothing is left", left(), []);
    const again = await review();
    await setHidden(STATS, PRODUCT, again, true, "private");
    const hidden = String(await one(["HGET", ROW, again]));
    // Two reviews' worth, for the one deleted twice below.
    await noteData(ROOM, [{ slot: `rv:${PRODUCT}`, bytes: 1_000 }]);
    const full = (await dataUsed(ROOM))?.used ?? 0;
    is("with nothing in the way its hide stays", [await deleteReview(STATS, PRODUCT, again, ROOM), await one(["HGET", `nl:rev:hid:${STATS}:${PRODUCT}`, again]), await one(["EXISTS", ROW])], ["deleted", "private", 0]);
    is("and the review's room comes back", full - ((await dataUsed(ROOM))?.used ?? 0) > 100, true);
    // Written again by the same buyer it is still hidden, and its hide is already kept when it is deleted again.
    await redis.pipeline([["HSET", ROW, again, hidden]]);
    const twice = (await dataUsed(ROOM))?.used ?? 0;
    is("deleted again, its room comes back too", [await deleteReview(STATS, PRODUCT, again, ROOM), twice - ((await dataUsed(ROOM))?.used ?? 0) > 100], ["deleted", true]);
  }

  part("an answer not written gives back the room it took");
  {
    const id = await review();
    const used = await dataUsed(ROOM);
    await erasedAfter(readsRow, () => setReply(STATS, PRODUCT, id, "Thank you, and see you in spring.", ROOM));
    is("as much as before", await dataUsed(ROOM), used);
  }

  part("a review changed meanwhile is not written over");
  {
    const id = await review();
    const pipeline = redis.pipeline.bind(redis);
    let other = "";
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await pipeline(commands);
      if (!other && commands.some(readsRow)) {
        other = String(replies[0]).replace("all winter", "all year");
        await pipeline([["HSET", ROW, id, other]]);
      }
      return replies;
    }) as typeof redis.pipeline;
    const answer = await setHidden(STATS, PRODUCT, id, true, "private");
    redis.pipeline = pipeline;
    is("told to try again, and the newer words stay", [answer, await one(["HGET", ROW, id])], ["busy", other]);
  }

  part("with nothing in the way, each change is made as before");
  {
    const id = await review();
    const shown = () => one(["ZSCORE", `nl:rev:vis:${STATS}:${PRODUCT}`, id]);
    const at = String((await readReview(STATS, PRODUCT, id))?.createdAt);
    await redis.pipeline([["ZADD", `nl:rsum:${STATS}:${PRODUCT}:themes`, Date.now() + 60_000, "a theme"]]);
    await setReply(STATS, PRODUCT, id, "Thank you!", ROOM);
    is("answered: shown where it was, and the summary stays", [(await readReview(STATS, PRODUCT, id))?.reply?.text, await shown(), await one(["EXISTS", `nl:rsum:${STATS}:${PRODUCT}:themes`]), await one(["EXISTS", `nl:rsum:ver:${STATS}:${PRODUCT}`])], ["Thank you!", at, 1, 0]);
    await setHidden(STATS, PRODUCT, id, true, "private");
    is("hidden: off the page, and the summary that counted it goes", [(await readReview(STATS, PRODUCT, id))?.hidden, await shown(), await one(["EXISTS", `nl:rsum:${STATS}:${PRODUCT}:themes`])], [true, null, 0]);
    const life = Number(await one(["TTL", `nl:rsum:ver:${STATS}:${PRODUCT}`]));
    is("the summary's mark lives eight days", life > 8 * 86_400 - 10 && life <= 8 * 86_400, true);
    await setHidden(STATS, PRODUCT, id, false);
    is("shown again, in its place", await shown(), at);
    is("still in the store's list", await one(["ZSCORE", `nl:rev:all:${STATS}`, `${PRODUCT}|${id}`]), at);
    is("a refund marks it once", [await markRefunded(STATS, PI), await markRefunded(STATS, PI), (await readReview(STATS, PRODUCT, id))?.refunded], [1, 0, true]);
  }

  part("an answer in no known shape is not taken as written");
  {
    const id = await review();
    const pipeline = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await pipeline(commands);
      return commands.map((c, i) => (String(c[1]).startsWith("-- marktmorgen:review-change:") ? null : replies[i]));
    }) as typeof redis.pipeline;
    const threw = await setHidden(STATS, PRODUCT, id, true, "private").then(() => false, () => true);
    redis.pipeline = pipeline;
    is("it fails, and is tried again by whoever asked", threw, true);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
