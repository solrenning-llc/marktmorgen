/**
 * A lesson video whose record's write is not confirmed (lib/stream.ts openUpload; #4177). The service's video is taken
 * away, then the record that may be there; `kept` says whether it may still be, so its caller knows whether the room
 * taken for it can be given back. Before, a write that broke left the service's video with nothing to take it away.
 *
 * The real function on the stand-in Redis; the video service is played by a stand-in for `fetch`.
 */
import { openUpload } from "@/lib/stream";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.BUNNY_STREAM_LIBRARY_ID = "4242";
process.env.BUNNY_STREAM_API_KEY = "stand-in-key-that-is-long-enough";
process.env.BUNNY_STREAM_TOKEN_KEY = "stand-in-token-key-long-enough";

const VIDEO = "dddddddd-0000-4000-8000-000000000001";
const FOLDER = "b".repeat(32);
const deleted: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const path = new URL(String(input)).pathname.replace(/^\/library\/4242/, "");
  if (init?.method === "POST" && path === "/collections") return Response.json({ guid: "cccccccc-0000-4000-8000-000000000001" });
  if (init?.method === "POST" && path === "/videos") return Response.json({ guid: VIDEO });
  if (init?.method === "DELETE") {
    deleted.push(path);
    return Response.json({});
  }
  return Response.json({}, { status: 404 });
}) as typeof fetch;

type Batch = (string | number)[][];
const real = redis.pipeline.bind(redis);
const record = () => redis.keys().filter((key) => key.includes(VIDEO)).length;
const due = () => redis.run(["ZSCORE", "nl:stream:due", VIDEO]) !== null;
const upload = () => openUpload({ folder: FOLDER, lessonId: "abcdefghij12", name: "Lesson.mp4", bytes: 1_000_000, type: "video/mp4" }).then((got) => (got.ok ? "opened" : got), () => "threw");
/** Opens a video with the replies to its record's write, its deletion's queue and the record's own deletion changed. */
async function opened(change: { write?: () => unknown; lands?: boolean; queue?: () => unknown; drop?: () => unknown }): Promise<unknown> {
  redis.clear();
  deleted.length = 0;
  redis.pipeline = (async (batch: Batch) => {
    const [first] = batch;
    const which = first[0] === "SET" && batch[1]?.[0] === "ZADD" ? change.write : first[0] === "SADD" ? change.queue : first[0] === "DEL" && batch[1]?.[0] === "ZREM" ? change.drop : undefined;
    if (!which) return real(batch);
    if (which === change.write && change.lands) await real(batch);
    return which();
  }) as typeof redis.pipeline;
  try {
    return await upload();
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
}
const breaks = () => { throw new Error("connection reset (synthetic)"); };

async function main(): Promise<void> {
  console.error = () => {};
  is("control: a record written opens the door, and is looked at again", [await opened({}), record() > 0, due(), deleted.length], ["opened", true, true, 0]);

  part("The write answered in a shape it cannot give, or broke");
  for (const lands of [true, false]) {
    for (const [name, write] of [["nothing", () => []], ["one reply", () => ["OK"]], ["not OK", () => ["QUEUED", 1]], ["a count out of range", () => ["OK", 2]], ["it broke", breaks]] as const) {
      is(`${name}${lands ? ", after it landed" : ""}: refused, nothing kept here or at the service`, [await opened({ write, lands }), record(), due(), deleted], [{ ok: false, reason: "unavailable" }, 0, false, [`/videos/${VIDEO}`]]);
    }
  }

  part("What it left could not be taken away for certain");
  const kept = { ok: false, reason: "unavailable", kept: true };
  is("the record's deletion broke: it may be there", await opened({ write: () => [], lands: true, drop: breaks }), kept);
  is("or was not answered as one", await opened({ write: () => [], lands: true, drop: () => [1, "x"] }), kept);
  is("the service's video could not be put down for deletion: the record stays, for the five-minute job", [await opened({ write: () => [], lands: true, queue: breaks }), record() > 0, due()], [kept, true, true]);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
