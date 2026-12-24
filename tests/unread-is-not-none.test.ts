/**
 * Three readings that took an answer of another shape for "none" (#4287, CX-123 rule 24): the video job's two lists,
 * read as nothing due and nothing to delete with the job answering that all went well; a course module's wait, read as
 * no wait, so the module opened at once; and when a store's bookings last changed, read as never, so a calendar feed
 * made before a booking was answered as if it were up to date.
 */
import { CALENDAR_BUILDS_PER_DAY, bookedCalendarFeed, ensureFeedToken } from "@/lib/calendar-sync";
import { bookingsChangedKey } from "@/lib/call-records";
import { parseCourse, readCourse, readCourseExact } from "@/lib/course";
import { UnknownReplyError } from "@/lib/redis-reply";
import { claimHandle, ensureStatsId, storeForEmail, storeRef } from "@/lib/store";
import { sweep } from "@/lib/stream";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.BUNNY_STREAM_LIBRARY_ID = "123456";
process.env.BUNNY_STREAM_API_KEY = "synthetic-api-key-0000000000";
process.env.BUNNY_STREAM_TOKEN_KEY = "synthetic-token-key-000000000";
let asked = 0;
globalThis.fetch = (async () => {
  asked += 1;
  return new Response("{}", { status: 404, headers: { "Content-Type": "application/json" } });
}) as typeof fetch;

const VIDEO = "00000000-0000-4000-8000-000000000a01";
const original = redis.pipeline.bind(redis);

/** What `run` gives while the first command named `word` on `key` answers `reply`, and whether it was asked. */
async function answering<T>(word: string, key: string, reply: unknown, run: () => Promise<T>): Promise<[T | string, boolean]> {
  let hit = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const real = await original(commands);
    const at = commands.findIndex((c) => c[0] === word && c[1] === key);
    if (at < 0) return real;
    hit = true;
    return real.map((one, i) => (i === at ? reply : one));
  }) as typeof redis.pipeline;
  try {
    return [await run(), hit];
  } catch (error) {
    return [error instanceof UnknownReplyError ? "unknown" : String(error), hit];
  } finally {
    redis.pipeline = original;
  }
}

async function main(): Promise<void> {
  part("The video job's lists");
  const deadline = () => Date.now() + 30_000;
  for (const reply of ["", 0, null, {}, [7]]) {
    await original([["SADD", "nl:stream:gone", VIDEO]]);
    asked = 0;
    is(`videos due answered ${JSON.stringify(reply)}: said as unknown`, await answering("ZRANGEBYSCORE", "nl:stream:due", reply, () => sweep(deadline())), ["unknown", true]);
    is(`videos to delete answered ${JSON.stringify(reply)}: said as unknown`, await answering("SMEMBERS", "nl:stream:gone", reply, () => sweep(deadline())), ["unknown", true]);
    is("the service is asked for nothing, and the video is still to delete", [asked, await original([["SMEMBERS", "nl:stream:gone"]])], [0, [[VIDEO]]]);
  }
  is("read as they are, the video is deleted", [(await sweep(deadline())).deleted, asked], [1, 1]);
  is("nothing due and nothing to delete is no failure", await sweep(deadline()), { looked: 0, ready: 0, failed: 0, deleted: 0 });
  // A video whose record does not read, and whose move to a later look is not confirmed: the list is read once more.
  await original([["ZADD", "nl:stream:due", 1, VIDEO], ["SET", `nl:stream:v:${VIDEO}`, "not a record"]]);
  let pages = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const real = await original(commands);
    if (commands[0]?.[1] !== "nl:stream:due") return real;
    if (commands[0][0] === "ZADD") return [0];
    return commands[0][0] === "ZRANGEBYSCORE" && (pages += 1) === 2 ? ["QUEUED"] : real;
  }) as typeof redis.pipeline;
  const second = await sweep(deadline()).then(() => "done", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));
  redis.pipeline = original;
  is("the second look at the list, unread: said as unknown too", [second, pages], ["unknown", 2]);

  part("A course module's wait");
  const id = "c".repeat(32);
  const kept = (dripDays: unknown) => JSON.stringify({ id, modules: [{ id: "module000001", title: "Week 2", dripDays, lessons: [] }], certificate: false, startsAt: null });
  for (const wrong of ["", "seven", "7", -1, 1.5, 366, true, {}, []]) {
    await original([["SET", `nl:course:${id}`, kept(wrong)]]);
    const exact = await readCourseExact(id).then(() => "read", () => "unknown");
    is(`kept as ${JSON.stringify(wrong)}: the course does not read, and no module opens`, [parseCourse(kept(wrong)), await readCourse(id), exact], [null, null, "unknown"]);
  }
  is("a wait of 0 to 365 days reads, and none kept is none", [0, 7, 365, undefined, null].map((days) => parseCourse(kept(days))?.modules[0].dripDays), [0, 7, 365, 0, 0]);

  part("When a store's bookings last changed");
  await claimHandle("feed@example.com", "feedshop", "Feed Shop", "");
  const shop = (await storeForEmail("feed@example.com"))!;
  const named = (await ensureStatsId(storeRef(shop)))!;
  await ensureFeedToken(named);
  const owner = { statsId: named.statsId!, handle: "feedshop", callsId: "e".repeat(32) };
  let made = 0;
  const make = async () => ({ ics: `BEGIN:VCALENDAR\r\nX-MADE:${(made += 1)}\r\nEND:VCALENDAR\r\n`, listId: null, named: [] });
  const now = Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth(), new Date().getUTCDate(), 1);
  const ask = async (at: number) => {
    const answer = await bookedCalendarFeed(owner, make, at);
    return [answer.state, made];
  };
  is("made the first time", (await ask(now))[1], 1);
  is("then answered from its copy", await ask(now + 60_000), ["copy", 1]);
  await original([["SET", bookingsChangedKey(owner.callsId), "soon"]]);
  is("a change that does not read: made again, never answered as up to date", await ask(now + 120_000), ["made", 2]);
  is("and no more than the day's own makings: its copy then", [await ask(now + 180_000), CALENDAR_BUILDS_PER_DAY], [["copy", 2], 2]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
