/**
 * The link at the foot of a store's numbers emails stops that store, whatever becomes of its address (#4598).
 *
 * It was signed for the address alone, and the stop kept under it. A store that took the address later could have its
 * emails stopped or started by an old link, and began with them silently off when the first store had stopped its own;
 * a store that changed its address lost the stop its owner had pressed. Synthetic data, in-memory Redis.
 */
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/store/weekly/route";
import { eraseClosed, queueDeleted } from "@/lib/closed-store-data";
import { setHeardOff } from "@/lib/heard";
import { finishClosed } from "@/lib/plan-closing";
import { setWeeklyOff, setWeeklyTeam, weeklyMemberStopUrl, weeklyMemberToken, weeklyOff, weeklyOffState, weeklyStopUrl, weeklyTeam, weeklyToken } from "@/lib/stats-report";
import { type Store, claimHandle, createStore, deleteStore, ensureStatsId, ensureStoreId, moveAccount, releaseHandle, renameHandle, storeForEmail, storeForHandle, storeRef } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
const OFF = "nl:weekly:off";
const FIRST = "first@example.com";
const SECOND = "second@example.com";
const MOVING = "moving@example.com";
const MEMBER = "ana@example.com";

async function storeAt(owner: string, handle: string): Promise<Store> {
  const claimed = await claimHandle(owner, handle, "Harbor", "");
  if (!claimed.ok) throw new Error(`no store: ${JSON.stringify(claimed)}`);
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  return (await storeForEmail(owner))!;
}
async function open(url: string): Promise<{ status: number; page: string }> {
  const response = await GET(new NextRequest(url));
  return { status: response.status, page: await response.text() };
}
async function press(url: string, what = "off"): Promise<{ status: number; page: string }> {
  const response = await POST(new NextRequest(url, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ do: what }) }));
  return { status: response.status, page: await response.text() };
}
/** Where the page's own button sends, as the browser reads it. */
const buttonOf = (page: string) => new URL((/<form method="post" action="([^"]+)"/.exec(page)?.[1] ?? "").replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code))), "https://marktmorgen.com").toString();
/** The handle is let go for good: its hold is over. */
const release = (handle: string) => redis.pipeline([["DEL", `nl:store:handle:${handle}`]]);
const title = (page: string) => /<title>([^<]+)</.exec(page)?.[1];

async function main(): Promise<void> {
  redis.clear();
  let first = await storeAt(FIRST, "harbor");

  part("The link in the email: its page, its button, and back on again");
  const opened = await open(weeklyStopUrl(first));
  is("the page opens and names the store", [opened.status, opened.page.includes("@harbor")], [200, true]);
  is("opening it stops nothing", await weeklyOff(first), false);
  const stopped = await press(buttonOf(opened.page));
  is("the button stops it", [title(stopped.page), await weeklyOff(first)], ["Weekly email stopped", true]);
  is("and starts it again", [title((await press(buttonOf(stopped.page), "on")).page), await weeklyOff(first)], ["Emails on", false]);
  const own = weeklyToken(first);
  is(
    "a link with another store's id, another address, no id or no token is not one",
    await Promise.all([`h=harbor&s=${"b".repeat(32)}&t=${own}`, `h=other&s=${first.sid}&t=${own}`, `h=harbor&t=${own}`, `h=harbor&s=${first.sid}`, `h=harbor&s=&t=`].map(async (query) => (await press(`https://marktmorgen.com/api/store/weekly?${query}`)).status)),
    [400, 400, 400, 400, 400],
  );
  await setWeeklyTeam(first, [MEMBER, "ben@example.com"]);
  const copy = await open(weeklyMemberStopUrl(first, MEMBER));
  is("a team member's link opens the page for their own copy", copy.page.includes("Your copy of the weekly email"), true);
  const theirs = weeklyMemberToken(first, MEMBER);
  is(
    "theirs with another store's id or another person's address is not one",
    await Promise.all([`h=harbor&s=${"b".repeat(32)}&e=${MEMBER}&t=${theirs}`, `h=harbor&s=${first.sid}&e=ben@example.com&t=${theirs}`].map(async (query) => (await press(`https://marktmorgen.com/api/store/weekly?${query}`)).status)),
    [400, 400],
  );
  is("the button stops their copy, and only theirs", [title((await press(buttonOf(copy.page))).page), await weeklyTeam(first)], ["Stopped", ["ben@example.com"]]);
  is("and none of them stopped anything", await redis.pipeline([["SCARD", OFF]]), [0]);

  part("The store changes its address: the stop goes along, and the old email's link still works");
  const before = weeklyStopUrl(first);
  const memberBefore = weeklyMemberStopUrl(first, MEMBER);
  await setWeeklyOff(first, true);
  await renameHandle(FIRST, "harbor-kitchen");
  first = (await storeForEmail(FIRST))!;
  is("(control) it has the new address and the same id", [first.handle, before.includes(first.sid)], ["harbor-kitchen", true]);
  is("still stopped", await weeklyOff(first), true);
  is("started and stopped again from the old link", [(await press(before, "on")).status, await weeklyOff(first), (await press(before)).status, await weeklyOff(first)], [200, false, 200, true]);
  await setWeeklyTeam(first, [MEMBER]);
  is("a team member's old link stops the copy they get now", [title((await press(memberBefore)).page), await weeklyTeam(first)], ["Stopped", []]);
  // As lists were kept before: under the address.
  await redis.pipeline([["SADD", "nl:weekly:to:harbor", MEMBER], ["SADD", `nl:weekly:to:${first.handle}`, MEMBER]]);
  is("(control) a list from before is read", await weeklyTeam(first), [MEMBER]);
  await press(memberBefore);
  is("and the copy the old address would send if the store went back to it", [await weeklyTeam(first), await weeklyTeam({ ...first, handle: "harbor" })], [[], []]);

  part("Another store takes the old address: the old links are not its own");
  is("(control) the first store lets it go", (await releaseHandle(FIRST, "harbor")).ok, true);
  await release("harbor");
  const second = await storeAt(SECOND, "harbor");
  await setWeeklyTeam(second, [MEMBER]);
  is("it starts with its emails on", await weeklyOff(second), false);
  await press(before);
  await press(memberBefore);
  is("the first store's links stop neither its emails nor its team's copies", [await weeklyOff(second), await weeklyTeam(second)], [false, [MEMBER]]);
  await setWeeklyOff(second, true);
  await press(before, "on");
  is("nor start them again", await weeklyOff(second), true);

  part("A deleted store: its stop goes with it, and its link writes nothing back");
  await createStore(FIRST, "harbor-two", "Harbor Two", "");
  const two = (await storeForHandle("harbor-two"))!;
  await setWeeklyOff(two, true);
  await setWeeklyOff(first, false);
  await setWeeklyTeam(two, [MEMBER]);
  await setHeardOff(two, true);
  // As both were kept before, under its address; and another store's mark from before.
  await redis.pipeline([["SADD", "nl:heard:off", "harbor-two", second.handle]]);
  is("(control) both are stopped", await redis.pipeline([["SCARD", OFF]]), [2]);
  const link = weeklyStopUrl(two);
  const memberLink = weeklyMemberStopUrl(two, MEMBER);
  is("(control) it is deleted", (await deleteStore(storeRef(two), queueDeleted)).ok, true);
  await eraseClosed(Date.now() + 60_000, finishClosed, Date.now() + 2 * 3_600_000);
  is("the walk takes its stop out, and only its own", await redis.pipeline([["SMEMBERS", OFF]]), [[second.sid]]);
  is("with who got its weekly email and what it asked buyers, and nobody else's", [await redis.pipeline([["EXISTS", `nl:weekly:copies:${two.sid}`], ["SMEMBERS", "nl:heard:off"]]), await weeklyTeam(second)], [[0, [second.handle]], [MEMBER]]);
  is("its links say there is nothing to stop", [title((await press(link)).page), title((await press(link, "on")).page), title((await press(memberLink)).page)], ["Nothing to stop", "Nothing to stop", "Nothing to stop"]);
  is("and nothing is written", await redis.pipeline([["SMEMBERS", OFF]]), [[second.sid]]);

  part("A store deleted while its link's button is being answered");
  await createStore(FIRST, "harbor-three", "Harbor Three", "");
  const three = (await storeForHandle("harbor-three"))!;
  const lastLink = weeklyStopUrl(three);
  const whole = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "SADD" && commands[0]?.[1] === OFF) {
      redis.pipeline = whole;
      is("(control) deleted before the stop is written", (await deleteStore(storeRef(three), queueDeleted)).ok, true);
    }
    return whole(commands);
  }) as typeof redis.pipeline;
  is("there is nothing to stop", title((await press(lastLink)).page), "Nothing to stop");
  is("and nothing of it stays", await redis.pipeline([["SISMEMBER", OFF, three.sid]]), [0]);

  part("The owner's address changes while the button is being answered: the store is not gone");
  const four = await storeAt(MOVING, "harbor-four");
  await setWeeklyTeam(four, [MEMBER]);
  const [stopLink, copyLink] = [weeklyStopUrl(four), weeklyMemberStopUrl(four, MEMBER)];
  let owner = MOVING;
  for (const [what, url, nth, said] of [
    ["at the first look", stopLink, 1, "Not changed yet"],
    ["at the second", stopLink, 2, "Weekly email stopped"],
    ["for a team member's copy", copyLink, 1, "Not changed yet"],
  ] as const) {
    await setWeeklyOff(four, false);
    let seen = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await whole(commands);
      if (commands[0]?.[0] === "GET" && commands[0]?.[1] === `nl:store:id:${four.sid}` && ++seen === nth) {
        redis.pipeline = whole;
        const to = `moved-${what.replace(/\W/g, "")}@example.com`;
        await moveAccount(owner, to);
        owner = to;
      }
      return replies;
    }) as typeof redis.pipeline;
    is(`${what}`, [title((await press(url)).page), seen, await weeklyOff(four)], [said, nth, said !== "Not changed yet"]);
    redis.pipeline = whole;
  }
  is("pressed again, the emails stop", [title((await press(stopLink)).page), await weeklyOff(four)], ["Weekly email stopped", true]);
  is("pressed again, the member's copy stops", [title((await press(copyLink)).page), await weeklyTeam(four)], ["Stopped", []]);

  part("A store that cannot be read is not a store that is gone; one with no id of its own is not written to");
  const real = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => (String(commands[0]?.[1]).startsWith("nl:store:id:") ? [undefined] : real(commands))) as typeof redis.pipeline;
  is("not confirmed", [(await press(weeklyStopUrl(second), "on")).status, (await press(weeklyMemberStopUrl(second, MEMBER))).status], [503, 503]);
  redis.pipeline = real;
  is("and nothing changed", [await weeklyOff(second), await weeklyTeam(second)], [true, [MEMBER]]);
  const none = { sid: "", handle: "harbor" };
  is("no id: no link, and no email", [weeklyStopUrl(none), weeklyMemberToken(none, MEMBER), await weeklyOffState(none)], ["", "", true]);
  is("no id: a stop is refused, never kept under nothing", await setWeeklyOff(none, true).then(() => "kept", () => "refused"), "refused");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
