/**
 * What a store left under an address it lets go of (lib/store.ts, releaseHandle; lib/store-exact.ts, storeForWork). The
 * jobs and the private podcasts find their store by the address it had when a call was booked, an offer taken or a
 * feed given. Letting that address go ended all of it at once, with nothing said: a buyer's private feed answered 410
 * for good, and a booked call's reminder was never sent. The name now holds the id of the store that let it go, for
 * that store's own work alone, and visitors still find nobody there.
 *
 * Synthetic only: Redis is the in-memory stand-in.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { GET as feed } from "@/app/api/store/podcast/feed/[token]/route";
import { POST as leave } from "@/app/api/store/waitlist/leave/route";
import { GET as play } from "@/app/api/store/podcast/play/[token]/[episode]/route";
import { exitAnswerForValue } from "@/lib/exit-redirect-rules";
import { readListing } from "@/lib/catalog";
import { runEventQueue } from "@/lib/community-event-mail";
import { EVENT_QUEUE } from "@/lib/community-events";
import { grantImported } from "@/lib/imported-purchases";
import { editPodcast, newPodcastId, savePodcast } from "@/lib/podcast";
import { type Podcast } from "@/lib/podcast-rules";
import { feedToken } from "@/lib/podcast-access";
import { UnknownReplyError } from "@/lib/redis-reply";
import {
  addProduct, claimHandle, ensureStatsId, ensureStoreId, handleForPage, handleLeadsToStore, handleLookup, releaseHandle, releasedStoreId, renameHandle, setPastBuyers, setPodcastEpisodes, setProductPodcast,
  setStripeAccount, setSubscription, storeFolder, storeForEmail, storeForHandle, storeForHandleExact,
} from "@/lib/store";
import { storeOrGone } from "@/lib/store-gone";
import { storeForHandleExactly, storeForScheduledWork, storeForWork, storeForWorkExactly } from "@/lib/store-exact";
import { runLaunches } from "@/lib/waitlist";
import { waitlistTokenKey } from "@/lib/waitlist-tokens";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_podcast_only_a_stand_in";
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }))) as typeof fetch;
process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
const OWNER = "left@example.com";
const BUYER = "listener@example.com";
const KEY = "nl:store:handle:firstname";
const store = async () => (await storeForEmail(OWNER))!;
const who = (found: Awaited<ReturnType<typeof storeForWorkExactly>> | null) => (found === null || typeof found === "string" ? found : found.handle);
const real = redis.pipeline.bind(redis);
/** The next GET of `key` answers `reply`. */
const bend = (key: string, reply: unknown[]) => {
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === key) {
      redis.pipeline = real;
      return reply;
    }
    return real(commands);
  }) as typeof redis.pipeline;
};
const thrown = (work: Promise<unknown>) => work.then(() => "answered", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));

async function main(): Promise<void> {
  const setUp = async () => {
    redis.clear();
    await claimHandle(OWNER, "firstname", "My Store", "");
    await ensureStatsId(OWNER);
    await ensureStoreId(OWNER);
    await setStripeAccount(OWNER, "acct_1Leftxxxxxxxxx", true);
    await setSubscription(OWNER, { customerId: "cus_left", subscriptionId: "sub_left", active: true, tier: "pro", period: paidPeriod() });
  };
  const move = async () => [(await renameHandle(OWNER, "secondname")).ok, (await releaseHandle(OWNER, "firstname")).ok];

  part("The store's own work goes on under the address it let go of");
  await setUp();
  is("renamed, and the old address let go", await move(), [true, true]);
  is("a job finds the store, by every reader it uses", [who(await storeForWork("firstname")), who(await storeForWorkExactly("firstname")), who(await storeForScheduledWork("firstname"))], Array(3).fill("secondname"));
  is("the reminders of booked calls are handed a reader that follows it", readFileSync("app/api/cron/mail/route.ts", "utf8").includes("sendCallReminders(storeForScheduledWork, "), true);
  is("and by its address of now", who(await storeForWork("secondname")), "secondname");
  is("a visitor finds nobody", [await storeForHandle("firstname"), await storeForHandleExact("firstname"), await storeForHandleExactly("firstname"), (await handleForPage("firstname")).store], [null, null, "none", null]);
  const held = redis.run(["GET", KEY]);
  is("the name leads to no store, and shows no notice of a closed one", [handleLeadsToStore(held), exitAnswerForValue((await handleLookup("firstname")).released, Date.now()).kind], [false, "none"]);
  is("nobody else can take it meanwhile", (await claimHandle("other@example.com", "firstname", "Other", "")).ok, false);
  is("it is held back for thirty days", Math.round(Number(redis.run(["TTL", KEY])) / 86_400), 30);

  part("Only as long as it is that store's to answer for");
  const sid = (await store()).sid;
  is("the id is read only as it is written", [held, "released:2026-12-24T12:00:00.000Z", `released: store:${sid}`, `released:x store:${sid}0`, `x store:${sid}`, OWNER, null, 7].map(releasedStoreId), [sid, null, null, null, null, null, null, null]);
  redis.run(["DEL", KEY]);
  is("a name no longer held back leads nowhere", [await storeForWork("firstname"), await storeForWorkExactly("firstname")], [null, "none"]);
  redis.run(["SET", KEY, `released:2026-12-24T12:00:00.000Z store:${"0".repeat(32)}`]);
  is("a store that is gone is gone", [await storeForWork("firstname"), await storeForWorkExactly("firstname"), await storeForScheduledWork("firstname")], [null, "none", null]);
  await claimHandle("other@example.com", "othername", "Other", "");
  redis.run(["SET", KEY, "other@example.com"]);
  is("a name that somebody else has now is theirs", who(await storeForWork("firstname")), "othername");

  part("What does not read is not known, never gone");
  await setUp();
  await move();
  bend(KEY, []);
  is("the name: thrown for a scheduled send", await thrown(storeForScheduledWork("firstname")), "unknown");
  bend(`nl:store:id:${(await store()).sid}`, [7]);
  is("the id behind it: thrown for a reminder of a call as well", await thrown(storeForScheduledWork("firstname")), "unknown");
  bend(KEY, [7]);
  is("a job that asks for a store or nothing gets nothing", await storeForWork("firstname"), null);
  const idKey = `nl:store:id:${(await store()).sid}`;
  const once = (reply: unknown[], load = storeForWork) => {
    bend(idKey, reply);
    return thrown(storeOrGone(load, "firstname"));
  };
  is("and one that drops its work when the store is gone waits (review requests, call meetings)", await once([7]), "unknown");
  is("with the id still not read the second time", await once([7], async () => null), "unknown");
  is("once it reads, the store is found", who(await storeOrGone(storeForWork, "firstname")), "secondname");
  const launch = async () => {
    redis.run(["SADD", "nl:wl:jobs", `${(await store()).statsId}|${"d".repeat(24)}`]);
    redis.run(["SET", `nl:wl:${(await store()).statsId}:${"d".repeat(24)}:job`, JSON.stringify({ handle: "firstname", at: Date.now(), sent: 0, failed: 0, total: 1, batch: 0 })]);
    await runLaunches(storeForWork, readListing, Date.now() + 5_000);
    return Number(redis.run(["SCARD", "nl:wl:jobs"]));
  };
  bend(idKey, [7]);
  is("a launch in line stays in line", await launch(), 1);
  const entry = `${"c".repeat(32)}|firstname|${"e".repeat(12)}|p|${Date.now() + 600_000}`;
  const due = async () => {
    redis.run(["ZADD", EVENT_QUEUE, "1", entry]);
    bend(idKey, [7]);
    await runEventQueue(storeForWork, Date.now() + 5_000, { mail: false });
    return Number(redis.run(["ZCARD", EVENT_QUEUE]));
  };
  is("an event's notice in line stays in line", await due(), 1);
  redis.run(["DEL", idKey]);
  is("a store that is gone is gone", await storeOrGone(storeForWork, "firstname"), null);
  is("and its launch leaves the line", await launch(), 0);

  part("A buyer's private podcast");
  await setUp();
  const made = await addProduct(OWNER, "Members' episodes", "", "9");
  const product = made.ok ? made.product.id : "";
  const id = newPodcastId();
  await setProductPodcast(OWNER, product, { id, episodes: 0 });
  const added = editPodcast({ id, episodes: [] } as Podcast, { op: "add", pathname: `stores/${storeFolder(OWNER)}/${product}/one.mp3`, bytes: 10, contentType: "audio/mpeg", title: "Episode one", notes: "", at: 1 });
  if (!added.ok) throw new Error("no episode");
  await savePodcast(added.podcast);
  await setPodcastEpisodes(OWNER, product, 1);
  await grantImported((await store()).statsId!, "gift:gft_left", [{ email: BUYER, productId: product, items: null }]);
  await setPastBuyers(OWNER);
  const token = (await feedToken(await store(), product, BUYER))!;
  const grantKey = redis.keys().find((key) => key.startsWith("nl:pod:t:"))!;
  const grant = () => JSON.parse(String(redis.run(["GET", grantKey]))) as { h: string };
  const ask = async () => {
    const answer = await feed(new Request(`https://marktmorgen.com/api/store/podcast/feed/${token}.xml`) as never, { params: Promise.resolve({ token: `${token}.xml` }) });
    return [answer.status, (await answer.text()).includes("Episode one")];
  };
  is("opens", await ask(), [200, true]);
  is("kept under the store's address", grant().h, "firstname");
  is("the store moves, and lets the old address go", await move(), [true, true]);
  const episode = await play(new Request("https://marktmorgen.com/play") as never, { params: Promise.resolve({ token, episode: `${added.podcast.episodes[0].id}.mp3` }) });
  is("an episode is not refused", [403, 404, 410].includes(episode.status), false);
  is("the feed still opens, at the very same link", await ask(), [200, true]);
  is("and is kept under the address of now", grant().h, "secondname");
  redis.run(["DEL", KEY]);
  is("so it opens when the old name is free again", await ask(), [200, true]);

  part("A feed no app read before the old name was free again");
  redis.run(["SET", grantKey, JSON.stringify({ ...grant(), h: "firstname" })]);
  is("its link does not open", await ask(), [410, false]);
  is("asked for again: the same link", await feedToken(await store(), product, BUYER), token);
  is("which opens", [await ask(), grant().h], [[200, true], "secondname"]);

  part("A feed's grant deleted while it is read is not written again");
  redis.run(["SET", grantKey, JSON.stringify({ ...grant(), h: "firstname" })]);
  redis.run(["SET", KEY, `released:2026-12-24T12:00:00.000Z store:${(await store()).sid}`]);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "EVAL" && c.some((x) => String(x).includes("secondname")))) redis.run(["DEL", grantKey]);
    return real(commands);
  }) as typeof redis.pipeline;
  await ask();
  redis.pipeline = real;
  is("it stays deleted", redis.run(["EXISTS", grantKey]), 0);

  part("A person leaves a waitlist from an email sent under the address let go of");
  await setUp();
  const statsId = (await store()).statsId!;
  const waiting = "d".repeat(24);
  const listed = "a".repeat(48);
  redis.run(["SET", waitlistTokenKey(listed), JSON.stringify({ s: statsId, h: "firstname", p: waiting, e: BUYER, k: "leave" })]);
  redis.run(["HSET", `nl:wl:${statsId}:${waiting}`, BUYER, JSON.stringify({ at: 1, ok: 1, c: false, t: listed, w: 1 })]);
  await move();
  const answer = await leave(new NextRequest("https://marktmorgen.com/api/store/waitlist/leave", { method: "POST", headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com" }, body: new URLSearchParams({ token: listed }) }));
  const target = new URL(answer.headers.get("location")!);
  is("they are off it, and land on the page that the store has now", [answer.status, target.pathname, target.searchParams.get("status"), redis.run(["HLEN", `nl:wl:${statsId}:${waiting}`])], [303, "/@secondname/waitlist", "left", 0]);

  part("The mail job finds every store this way");
  const mailJob = readFileSync("app/api/cron/mail/route.ts", "utf8");
  is("work that ends when its store is gone is handed the reader that never takes an unread answer for that", ["sendAsked", "sendAssistReminders", "advanceAnnouncements"].map((name) => mailJob.includes(`${name}(storeForScheduledWork, `)), [true, true, true]);
  is("no reader of visitors' addresses in it", /storeForHandle/.test(readFileSync("app/api/cron/mail/route.ts", "utf8")), false);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
