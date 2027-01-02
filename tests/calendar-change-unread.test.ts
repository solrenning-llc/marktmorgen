/**
 * The booking calendar a creator subscribes to is kept as a file, and made again when a mark says a booking changed. A
 * mark that did not read was taken for "no change", so a call booked since could be missing for up to
 * CALENDAR_REFRESH_SECONDS (#3958).
 *
 * The real feed on the in-memory Redis, with a synthetic store and files. No request leaves the test.
 */
import { bookingCreditsKey, bookingsChangedKey } from "@/lib/call-records";
import { CALENDAR_BUILDS_PER_DAY, bookedCalendarFeed, ensureFeedToken } from "@/lib/calendar-sync";
import { UNREAD_MARK_COMMANDS } from "@/lib/read-ceilings";
import { claimHandle, ensureStatsId, storeForEmail } from "@/lib/store";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const OWNER = "owner@unreadmark.example";
const CALLS = "f".repeat(16);
const MINUTE = 60_000;

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "unreadmark", "Unread Mark", "");
  await ensureStatsId(OWNER);
  const store = (await storeForEmail(OWNER))!;
  await ensureFeedToken({ ...store, callsId: CALLS });
  const owner = { statsId: store.statsId!, handle: "unreadmark", callsId: CALLS };
  // Each check is far enough from the last for the feed's own pace, and none crosses into the next UTC day.
  let at = Date.UTC(2027, 0, 5, 0, 1);
  let tried = 0;
  let named: string[] = [];
  const check = async (name: string, fails = false, meanwhile = () => {}) => {
    at += 30 * MINUTE;
    const answer = await bookedCalendarFeed(owner, async () => {
      tried += 1;
      meanwhile();
      if (fails) throw new Error("synthetic");
      return { ics: name, listId: null, named };
    }, at);
    return [answer.state, "ics" in answer ? answer.ics : null];
  };
  const mark = (value: string) => redis.run(["SET", bookingsChangedKey(CALLS), value]);

  part("a mark that reads says which");
  is("the first file is made", await check("first"), ["made", "first"]);
  mark(String(at - 1));
  is("no booking since: the same file", await check("no"), ["copy", "first"]);

  part("a mark that does not read is taken for a change");
  mark("not a time");
  const quiet = console.error;
  console.error = () => {};
  is("when it cannot be made, the one before is answered, as for any change", [await check("no", true), tried], [["copy", "first"], 2]);
  console.error = quiet;
  is("the file is made again", await check("second"), ["made", "second"]);
  is("and the mark let go, so that file is then the one answered", [redis.run(["EXISTS", bookingsChangedKey(CALLS)]), await check("no"), tried], [0, ["copy", "second"], 3]);

  part("a booking while the file is being made keeps its own mark");
  at += 24 * 60 * MINUTE;
  mark("not a time");
  const during = String(at + 31 * MINUTE);
  is("the file is made", await check("third", false, () => mark(during)), ["made", "third"]);
  is("the mark is the booking's", redis.run(["GET", bookingsChangedKey(CALLS)]), during);

  part("a file that is answered and not kept leaves the mark");
  at += 24 * 60 * MINUTE;
  mark("not a time");
  named = ["buyer@unreadmark.example"];
  is("it is answered", await check("not kept"), ["made", "not kept"]);
  named = [];
  is("so the next one is made, not the older one answered", [redis.run(["GET", bookingsChangedKey(CALLS)]), await check("kept")], ["not a time", ["made", "kept"]]);

  part("letting the mark go costs what the making's ceiling counts for it");
  at += 24 * 60 * MINUTE;
  const sent = async (value: string) => {
    mark(value);
    const real = redis.pipeline, list: string[] = [];
    redis.pipeline = (async (batch: (string | number)[][]) => { list.push(...batch.map((one) => String(one[0] === "EVAL" ? one[1] : one[0]))); return real.call(redis, batch); }) as typeof redis.pipeline;
    await check("kept");
    redis.pipeline = real;
    return list;
  };
  const read = await sent(String(at + 30 * MINUTE - 1)), unread = await sent("not a time");
  // One step more, billed as itself and each command in it.
  const steps = unread.filter((one) => one.includes("redis.call") && !read.includes(one));
  is("as many as UNREAD_MARK_COMMANDS", [unread.length - read.length, steps.length, 1 + (steps[0]?.match(/redis\.call/g) ?? []).length], [1, 1, UNREAD_MARK_COMMANDS]);

  part("with no making left in the day, the file before is answered, as for any change");
  at += 24 * 60 * MINUTE;
  redis.run(["DEL", bookingsChangedKey(CALLS)]);
  for (let i = 0; i < CALENDAR_BUILDS_PER_DAY; i += 1) {
    mark("not a time");
    is("one making more", await check("fourth"), ["made", "fourth"]);
  }
  mark("not a time");
  is("the file before is answered", await check("no"), ["copy", "fourth"]);
  mark(String(at + 1));
  redis.run(["SET", bookingCreditsKey(CALLS, new Date(at).toISOString().slice(0, 10)), "1"]);
  is("the next booking's file is made with the booking's own credit", await check("booked"), ["made", "booked"]);
  is("and is then the one answered, its mark left as it is", [await check("no"), redis.run(["EXISTS", bookingsChangedKey(CALLS)])], [["copy", "booked"], 1]);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
