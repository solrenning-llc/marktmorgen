/**
 * Issue #3974 (Codex V, uploads/storage): a community post that failed before its own write left its picture taken
 * (TAKEN mark, off the sweep's list) and never swept, its place counted for good. createPost now throws
 * PostNotWritten for every failure before the post's own write (its count, its number, its room), and the route gives
 * the picture back to the member (untakeCommunityUpload): listed again for the sweep, which deletes it and gives its
 * place back a day later unless they post it again. A failure of the write itself is not PostNotWritten: the post may
 * exist, and its picture is kept, as before.
 *
 * Synthetic only: the real lib/community.ts and lib/community-files.ts, the in-memory Redis and file store.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { POST as communityPost } from "@/app/api/store/community/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import * as community from "@/lib/community";
import { holdComment, holdPost, setApproval } from "@/lib/community-approval";
import { memberKey, type Member } from "@/lib/community";
import { emailKey, mintPass, passCookieName } from "@/lib/learn";
import { communityFolder } from "@/lib/community-image";
import { noteCommunityUpload, sweepCommunityUploads, takeCommunityUpload, untakeCommunityUpload } from "@/lib/community-files";
import { DataRoomError, dataUsed, giveData, needDataBytes } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setCommunity, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { files } from "./failure-cleanup-world";
import { advance, store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const DAY_MS = 86_400_000;
const ID = "c".repeat(32);
const AUTHOR = "a".repeat(32);
const folder = communityFolder(ID);
const noteOf = (path: string) => `nl:cimg:${createHash("sha256").update(path).digest("hex").slice(0, 32)}`;
const named = (c: string) => `community/${folder}/${c.repeat(32)}.webp`;
const post = (img: { path: string; w: number; h: number; alt: string } | null) => ({ space: "general", author: AUTHOR, title: "Hello", text: "A post", img, kind: "post" as const, poll: null });

/** Runs `body` with every pipeline that holds `command` answered by `answer` (a reply list, or a throw). */
async function withReply<T>(command: string, answer: unknown[] | Error, body: () => Promise<T>): Promise<T> {
  const original = redis.pipeline.bind(redis);
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (batch.some((c) => c[0] === command)) {
      if (answer instanceof Error) throw answer;
      return [...answer];
    }
    return original(batch);
  }) as typeof redis.pipeline;
  try {
    return await body();
  } finally {
    redis.pipeline = original;
  }
}
// Read from the module, so this test also runs (and fails) on code without it.
const PostNotWritten = (community as Record<string, unknown>).PostNotWritten as (abstract new (...args: never[]) => Error) | undefined;
const { createPost, freshConfig, saveConfig } = community;
const outcome = (run: () => Promise<unknown>) =>
  run().then(() => "made", (error: unknown) => (PostNotWritten && error instanceof PostNotWritten ? "not written" : error instanceof DataRoomError ? "full" : "other"));

/** The first bytes of a WebP picture of 10 by 10 pixels. */
const WEBP = new Uint8Array([...new TextEncoder().encode("RIFF0000WEBPVP8X"), 10, 0, 0, 0, 0, 0, 0, 0, 9, 0, 0, 9, 0, 0]);

async function main(): Promise<void> {
  const OWNER = "postnotwritten@example.com";
  await claimHandle(OWNER, "postnotwritten", "Post Not Written", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_PostNotWrit1", subscriptionId: "sub_PostNotWrit1", active: true, period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const error = console.error;
  console.error = () => {};
  try {
    part("Every failure before the post's own write is PostNotWritten, and nothing is written");
    const feed = `nl:cm:${ID}:feed`;
    const before = Number(redis.run(["ZCARD", feed]));
    is("its count answered in another shape", await withReply("ZCARD", ["many"], () => outcome(() => createPost(ID, post(null), store))), "not written");
    is("its count's connection lost", await withReply("ZCARD", new Error("synthetic: connection reset"), () => outcome(() => createPost(ID, post(null), store))), "not written");
    is("its number answered in another shape", await withReply("INCR", [0], () => outcome(() => createPost(ID, post(null), store))), "not written");
    is("its number's connection lost", await withReply("INCR", new Error("synthetic: connection reset"), () => outcome(() => createPost(ID, post(null), store))), "not written");
    is("its room could not be counted", await withReply("EVAL", ["garbled"], () => outcome(() => createPost(ID, post(null), store))), "not written");
    is("and no post was written by any of them", Number(redis.run(["ZCARD", feed])), before);

    part("A failure of the write itself is not PostNotWritten: the post may exist");
    is("the write's connection lost", await withReply("SET", new Error("synthetic: reply lost"), () => outcome(() => createPost(ID, post(null), store))), "other");
    is("and a healthy post is still made", await outcome(() => createPost(ID, post(null), store)), "made");

    // Claude 3 wtXk's LEVE on #5442 @c69c775484: a post held for the creator's approval (holdPost) failed the same way
    // before its own write when its room could not be counted, a plain Error, so its picture stayed taken too.
    part("A held post that fails before its own write is PostNotWritten as well");
    is("its room could not be counted", await withReply("EVAL", ["garbled"], () => outcome(() => holdPost(ID, post(null), store))), "not written");
    const said = await withReply("EVAL", ["garbled"], () => holdPost(ID, post(null), store).then(() => "", (error: unknown) => (error instanceof Error ? error.message : "")));
    is("and its message names a held post, never a comment as a post", said.includes("a held community post, before it was written"), true);
    // Claude 3 wtXk's NIT on the patch (7117972295): the held comment's own words, through holdComment.
    const comment = { post: "1", space: "general", parent: "", author: AUTHOR, text: "A comment" };
    const saidComment = await withReply("EVAL", ["garbled"], () => holdComment(ID, comment, store).then(() => "", (error: unknown) => (error instanceof Error ? error.message : "")));
    is("a held comment that fails the same way names a held comment, never a post", [saidComment.includes("a held community comment, before it was written"), saidComment.includes("post")], [true, false]);

    part("A store with no room left is said as full, never as a post not written: its picture is deleted at once");
    const filler = contentRoomFor(store) - (await dataUsed(store))!.used - 64 - 60;
    await needDataBytes(store, "filler", filler);
    is("a post", await outcome(() => createPost(ID, post(null), store)), "full");
    is("a held post", await outcome(() => holdPost(ID, post(null), store)), "full");
    await giveData(store, [{ slot: "filler", bytes: filler }]);
    is("and with room again a held post is made", await outcome(() => holdPost(ID, post(null), store)), "made");

    part("A picture whose post was certainly not written goes back to the sweep, which deletes it a day later");
    const path = named("d");
    is("its door noted", await noteCommunityUpload(path, AUTHOR, Date.now()), true);
    files.set(path, { bytes: new Uint8Array(16), contentType: "image/webp", at: Date.now() });
    is("the post takes it", await takeCommunityUpload(path, AUTHOR), true);
    is("the post fails before its write", await withReply("INCR", new Error("synthetic: connection reset"), () => outcome(() => createPost(ID, post({ path, w: 10, h: 10, alt: "" }), store))), "not written");
    await untakeCommunityUpload(path, AUTHOR);
    is("the member can post it again", await takeCommunityUpload(path, AUTHOR), true);
    for (const reply of [[null], ["garbled"], [2], []]) {
      is(`given back, answered ${JSON.stringify(reply)}: not known, so it throws and the route logs it`, await withReply("EVAL", reply, () => untakeCommunityUpload(path, AUTHOR).then(() => "said nothing", (e: Error) => e.name)), "UnknownReplyError");
    }
    is("another member's giving back changes nothing, and is known to", await untakeCommunityUpload(path, "b".repeat(32)).then(() => redis.run(["GET", noteOf(path)]) === AUTHOR), false);
    await untakeCommunityUpload(path, AUTHOR);
    is("its own member's does", redis.run(["GET", noteOf(path)]), AUTHOR);
    advance(DAY_MS + 1_000);
    await sweepCommunityUploads(Date.now() + DAY_MS + 2 * 3_600_000);
    is("unposted, the sweep deletes it a day and an hour later", files.has(path), false);
  } finally {
    console.error = error;
  }

  part("Through the route: a picture not there yet is the creator's to send again, and one that is there is the post's");
  await ensureStoreId(OWNER);
  await setCommunity(OWNER, true);
  const club = (await storeForEmail(OWNER))!;
  await saveConfig(club.community!.id, freshConfig(club.name));
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const send = async (path: string) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ handle: club.handle, action: "post", text: "Look at this", img: path, img_w: "10", img_h: "10" })) form.set(name, value);
    const response = await communityPost(new NextRequest("https://marktmorgen.com/api/store/community", { method: "POST", headers: { cookie }, body: form }));
    return [(response.headers.get("location") ?? "").includes("=image"), redis.run(["GET", noteOf(path)])];
  };
  const mine = `community/${communityFolder(club.community!.id)}/${"e".repeat(32)}.webp`;
  await noteCommunityUpload(mine, community.CREATOR);
  is("not there yet: refused, and still theirs", await send(mine), [true, community.CREATOR]);
  files.set(mine, { bytes: WEBP, contentType: "image/webp", at: Date.now() });
  const [refused, mark] = await send(mine);
  is("sent again once it is: posted, and no longer theirs for another post", [refused, mark === community.CREATOR, typeof mark], [false, false, "string"]);

  part("Through the route, a post that fails: its picture is the member's again only when it was certainly not written");
  const quiet = console.error;
  console.error = () => {};
  const shown = (c: string) => `community/${communityFolder(club.community!.id)}/${c.repeat(32)}.webp`;
  const ready = async (path: string, by: string) => {
    await noteCommunityUpload(path, by);
    files.set(path, { bytes: WEBP, contentType: "image/webp", at: Date.now() });
  };
  /** Presses with every pipeline that begins with `command` on a key with `on` answered by a lost connection; whose the picture is after. */
  const failing = async (command: string, on: string, path: string, as: string, by: string): Promise<string> => {
    await ready(path, by);
    const original = redis.pipeline.bind(redis);
    let lost = 0;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      if (batch.some((c) => c[0] === command && String(c[1]).includes(on))) { lost += 1; throw new Error("synthetic: connection reset"); }
      return original(batch);
    }) as typeof redis.pipeline;
    try {
      const form = new FormData();
      for (const [name, value] of Object.entries({ handle: club.handle, action: "post", title: "Hello", text: "Look at this", img: path, img_w: "10", img_h: "10" })) form.set(name, value);
      await communityPost(new NextRequest("https://marktmorgen.com/api/store/community", { method: "POST", headers: { cookie: as }, body: form })).catch(() => null);
    } finally {
      redis.pipeline = original;
    }
    return lost === 0 ? "nothing was lost" : redis.run(["GET", noteOf(path)]) === by ? "theirs" : "the post's";
  };
  const cid = club.community!.id;
  is("its number could not be taken: the picture is theirs again", await failing("INCR", `nl:cm:${cid}:`, shown("1"), cookie, community.CREATOR), "theirs");
  is("the write itself was not answered: it stays the post's", await failing("SET", `nl:cm:${cid}:`, shown("2"), cookie, community.CREATOR), "the post's");

  const EMAIL = "member@postnotwritten.example";
  const key = memberKey(EMAIL);
  const ticket = await addProduct(OWNER, "Club pass", "", "0", null);
  if (!ticket.ok) throw new Error("no product");
  await saveConfig(cid, { ...(await community.readConfig(cid))!, access: [ticket.product.id] });
  const config = (await community.readConfig(cid))!;
  redis.run(["SET", `nl:cm:${cid}:ok:${emailKey(EMAIL)}`, JSON.stringify({ v: config.v, ok: true })]);
  redis.run(["SET", `nl:cm:${cid}:h:${emailKey(EMAIL)}`, JSON.stringify({ v: config.v, ids: [ticket.product.id], held: [ticket.product.id] })]);
  redis.run(["HSET", `nl:cm:${cid}:m`, key, JSON.stringify({ k: key, e: EMAIL, n: "Mia Member", h: "mia", dir: false, mail: false, at: 1, seen: 1, muted: false, removed: false, t: "", q: [], qa: 0, qq: [], s: [] } satisfies Member)]);
  await setApproval(cid, config.spaces[0].id, { posts: { mode: "all", n: 0 }, comments: { mode: "off", n: 0 } }, config.spaces.map((space) => space.id));
  const pass = `${passCookieName(club)}=${await mintPass(club, EMAIL, "all")}`;
  is("a post that waits for the creator, with no room counted for it: theirs again", await failing("EVAL", "marktmorgen:store-data:", shown("3"), pass, key), "theirs");
  is("and one whose own write was not answered keeps it: it may be waiting for the creator", await failing("SET", `nl:cm:${cid}:`, shown("4"), pass, key), "the post's");
  console.error = quiet;

  part("The route gives the picture back only on PostNotWritten");
  const route = readFileSync("app/api/store/community/route.ts", "utf8");
  const published = route.slice(route.indexOf("made = await createPost("), route.indexOf("if (!made.ok)"));
  is("it gives it back to its member on PostNotWritten", published.includes("else if (error instanceof PostNotWritten && img) await untakeCommunityUpload(img.path, key)"), true);
  is("and still deletes it when the room is full", published.includes("if (error instanceof DataRoomError && img) await dropCommunityImage(img.path);"), true);
  const held = route.slice(route.indexOf("waiting = await holdPost("), route.indexOf("if (!waiting.ok)"));
  is("a held post gives it back on PostNotWritten too", held.includes("else if (error instanceof PostNotWritten && img) await untakeCommunityUpload(img.path, key)"), true);
  is("every giving back that is not confirmed is said in the log", [route.split("untakeCommunityUpload(").length - 1, route.split(", key).catch(notGivenBack)").length - 1], [4, 4]);
  is("and no comment says a picture is never given back (Claude 3 wtXk's NIT)", route.includes("Not given back if this fails"), false);
  done();
}

void main();
