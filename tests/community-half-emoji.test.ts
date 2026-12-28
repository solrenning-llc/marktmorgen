/**
 * A text cut to its limit never keeps half an emoji (issue #6063). An emoji is written in two halves, and a cut
 * between them left the first one in the record: JSON.stringify keeps it as an escape (\ud83d), and Redis's own JSON
 * reader refuses the whole record. A member whose answer was cut that way could then not change their name without an
 * error, and a notice that reached them and others reached nobody (lib/community-push.ts STILL_IN). The in-memory
 * stand-in takes such an escape, so what is held here is that none is ever kept. Synthetic data only.
 */
import { CREATOR, freshConfig, memberKey, readMember, saveConfig, setProfile, type Member } from "@/lib/community";
import { heldOf, holdPost, removeHeld } from "@/lib/community-approval";
import { inbox, parseDmSetting, send, thread } from "@/lib/community-dm";
import { noticesFor, tell } from "@/lib/community-notify";
import { payloadFor } from "@/lib/community-push";
import { MAX_ANSWER, MAX_COMMUNITY_NAME, MAX_DISPLAY_NAME, cleanLine, cleanText, startOf } from "@/lib/community-text";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const HEART = "\u{1F496}";
const escaped = (text: string) => /\\ud[89a-f]/i.test(JSON.stringify(text));

async function main(): Promise<void> {
  part("The cut");
  for (const [name, clean] of [["a text", cleanText], ["a line", cleanLine]] as const) {
    is(`${name}: an emoji written in two halves, with the limit between them, is left out whole`, clean(`${"a".repeat(9)}${HEART}b`, 10), "a".repeat(9));
    is(`${name}: one that fits is kept`, clean(`${"a".repeat(8)}${HEART}b`, 10), `${"a".repeat(8)}${HEART}`);
    is(`${name}: and no space is left at its end`, clean(`${"a".repeat(8)} ${HEART}b`, 10), "a".repeat(8));
    is(`${name}: halves sent alone are kept as the unknown sign, as Redis reads it`, clean("\udc96one \ud83dtwo\ud83d", 40), "\ufffdone \ufffdtwo\ufffd");
    is(`${name}: one that ends a text exactly at the limit too, since nothing was cut`, clean(`${"a".repeat(9)}\ud83d`, 10), `${"a".repeat(9)}\ufffd`);
    is(`${name}: emoji one after another stay as they are`, clean(HEART.repeat(5), 10), HEART.repeat(5));
    // A line's own text is read at twice its limit.
    const read = (name === "a line" ? 20 : 10) * 2 + 1_000;
    is(`${name}: nor of one where a long text is cut before its empty lines are folded`, clean(`a${"\n".repeat(read - 2)}${HEART}b`, 10), "a");
    is(`${name}: cut at every length, no half is kept`, Array.from({ length: 24 }, (_, max) => escaped(clean(`x${HEART.repeat(12)}`, max))).includes(true), false);
  }

  part("A member's record");
  redis.clear();
  process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
  const OWNER = "club@halfemoji.example";
  if (!(await claimHandle(OWNER, "halfemojiclub", "Half Emoji Club", "")).ok) throw new Error("no store");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_HalfEmoji1", subscriptionId: "sub_HalfEmoji1", active: true, tier: "creator", period: paidPeriod() });
  await setCommunity(OWNER, true);
  const club = (await storeForEmail(OWNER))!;
  const cid = club.community!.id;
  await saveConfig(cid, freshConfig(club.name));
  const email = "ana@halfemoji.example";
  const key = memberKey(email);
  const record: Member = { k: key, e: email, n: "", h: "", dir: false, mail: false, at: 1, seen: 1, muted: false, removed: false, t: "", q: [], qa: 0, qq: [], s: [] };
  await redis.pipeline([["HSET", `nl:cm:${cid}:m`, key, JSON.stringify(record)]]);
  await setProfile(cid, (await readMember(cid, key))!, {
    name: `${"n".repeat(MAX_DISPLAY_NAME - 1)}${HEART}`,
    dir: true,
    mail: false,
    answers: [`${"a".repeat(MAX_ANSWER - 1)}${HEART}`],
    questions: ["What do you make?"],
  }, club);
  const kept = String((await redis.pipeline([["HGET", `nl:cm:${cid}:m`, key]]))[0]);
  const read = JSON.parse(kept) as Member;
  is("the name and the answer are cut before the emoji", [read.n, read.q], ["n".repeat(MAX_DISPLAY_NAME - 1), ["a".repeat(MAX_ANSWER - 1)]]);
  is("so the record holds no escape Redis would refuse", /\\ud[89a-f]/i.test(kept), false);

  part("Read before review: the other cuts of what a member wrote");
  // Each is cut where the emoji begins its second half.
  const upTo = (limit: number) => `${"a".repeat(limit - 1)}${HEART}b`;
  await tell(cid, [key], { kind: "reply", by: CREATOR, post: "p0000000000001", comment: "", words: upTo(140) } as Parameters<typeof tell>[2], club);
  is("a notice", (await noticesFor(cid, key)).notices.map((one) => one.words), ["a".repeat(139)]);
  await send(cid, parseDmSetting({ on: true, between: true, ask: false }), CREATOR, key, upTo(2_000), club);
  const pair = (await inbox(cid, key))[0].pair;
  is("a private message", (await thread(cid, key, pair))?.messages.map((one) => one.text), ["a".repeat(1_999)]);
  const held = await holdPost(cid, { author: key, space: "s1", title: "A title", text: upTo(140), img: null, poll: null } as unknown as Parameters<typeof holdPost>[1], club);
  if (!held.ok) throw new Error(held.reason);
  await removeHeld(cid, held.held.id, "");
  is("the note of a post not published", (await heldOf(cid, key)).map((one) => one.text), ["a".repeat(139)]);
  const alert = JSON.parse(payloadFor({ title: upTo(79), body: upTo(179), url: "/" })) as { title: string; body: string };
  is("a phone's notification", [alert.title, alert.body], [`${"a".repeat(78)}…`, `${"a".repeat(178)}…`]);
  is("the start of a long post in the feed", [startOf(upTo(600), 600), startOf("one two three", 9), startOf("one two", 9)], [`${"a".repeat(599)}…`, "one two…", "one two"]);
  is("a new community's name, made from its store's", freshConfig(upTo(MAX_COMMUNITY_NAME)).name, "a".repeat(MAX_COMMUNITY_NAME - 1));
  done();
}

void main();
