/**
 * Three readings that took an answer of another shape for "none" (#4287, CX-123 rule 24): the video job's two lists,
 * read as nothing due and nothing to delete with the job answering that all went well; a course module's wait, read as
 * no wait, so the module opened at once; and a course's start date, read as none, so its first module opened before it.
 */
import { readFileSync } from "node:fs";
import { parseCourse, readCourse, readCourseExact } from "@/lib/course";
import { UnknownReplyError } from "@/lib/redis-reply";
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

  part("A course's start date");
  const from = (startsAt: unknown) => JSON.stringify({ id, modules: [], certificate: false, startsAt });
  for (const wrong of ["", "1800000000", true, {}, []]) {
    await original([["SET", `nl:course:${id}`, from(wrong)]]);
    const exact = await readCourseExact(id).then(() => "read", () => "unknown");
    is(`kept as ${JSON.stringify(wrong)}: the course does not read, never as one with no date`, [parseCourse(from(wrong)), await readCourse(id), exact], [null, null, "unknown"]);
  }
  is("a date reads, and none kept is none", [1_800_000_000, 1_800_000_000.5, undefined, null].map((at) => parseCourse(from(at))?.startsAt), [1_800_000_000, 1_800_000_000, null, null]);

  part("The daily job keeps such a course on its list");
  is("read exactly: never as gone", /sendDripEmails\([^\n]*storeForHandleExact[^\n]*, \(id\) => readCourseExact\(/.test(readFileSync("app/api/cron/courses/route.ts", "utf8")), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
