/**
 * The booking calendar a creator subscribes to is kept as a file, and made again when a mark says a booking changed. A
 * mark that did not read was taken for "no change", so a call booked since could be missing for up to
 * CALENDAR_REFRESH_SECONDS (#3958).
 *
 * The real feed on the in-memory Redis, with a synthetic store and files. No request leaves the test.
 */
import { bookingCreditsKey, bookingsChangedKey } from "@/lib/call-records";
import { CALENDAR_BUILDS_PER_DAY, bookedCalendarFeed, ensureFeedToken } from "@/lib/calendar-sync";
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
  // Each check is far enough from the last for the feed's own pace, and all are in one UTC day.
  let at = Date.UTC(2027, 0, 5, 0, 1);
  let tried = 0;
  const check = async (name: string, fails = false) => {
    at += 30 * MINUTE;
    const answer = await bookedCalendarFeed(owner, async () => {
      tried += 1;
      if (fails) throw new Error("synthetic");
      return { ics: name, listId: null, named: [] };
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
  is("and no more than the day allows", [await check("no"), await check("no"), tried], [["copy", "second"], ["copy", "second"], CALENDAR_BUILDS_PER_DAY + 1]);

  part("the next booking writes the mark over");
  mark(String(at + 1));
  redis.run(["SET", bookingCreditsKey(CALLS, new Date(at).toISOString().slice(0, 10)), "1"]);
  is("its file is made with the booking's own credit", await check("booked"), ["made", "booked"]);
  is("and is then the one answered", await check("no"), ["copy", "booked"]);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
