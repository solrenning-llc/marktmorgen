/**
 * Issues #4020 and #4261 (Codex V, uploads/storage): taking one of the pictures a community may keep was an INCR read
 * after the fact. A reply in another shape, or a lost one, answered "not taken" with no undo, though the INCR may have
 * landed: the place stayed counted for good, and enough of them filled the community's pictures with nothing kept.
 * Now the take is one step that marks itself (a mark of its own, kept an hour) as it counts (lib/community-files.ts,
 * TAKE_PLACE), and a take whose reply is not known is undone only when its mark shows it landed (UNDO_PLACE): never
 * a place given back that was not taken. A count past the limit is undone inside the same step.
 *
 * Synthetic only: the real lib/community-files.ts on the repository's in-memory Redis, with replies bent on demand.
 */
import { removeCommunityImage, takePicturePlace } from "@/lib/community-files";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const folder = "a".repeat(24);
const COUNT = `nl:cimg:n:${folder}`;
let n = 0;
const fresh = () => `community/${folder}/picture-${++n}.webp`;
const count = async () => Number((await redis.pipeline([["GET", COUNT]]))[0] ?? 0);
const real = redis.pipeline.bind(redis);

/** Runs a take with the first batch answered as `bend` says: sent and then lost, sent and bent, never sent, or late. */
async function take(path: string, bend: "lost after" | "bent after" | "lost before" | "late" | null, limit = 3): Promise<boolean> {
  let first = true;
  let late: (string | number)[][] | null = null;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (!first || bend === null) return real(batch);
    first = false;
    if (bend === "lost before") throw new Error("synthetic: the request never reached the database");
    if (bend === "late") {
      late = batch;
      throw new Error("synthetic: no reply in time, and the request is still on its way");
    }
    await real(batch);
    if (bend === "lost after") throw new Error("synthetic: the reply was lost");
    return ["garbled"];
  }) as typeof redis.pipeline;
  try {
    return await takePicturePlace(path, limit);
  } finally {
    redis.pipeline = real;
    if (late) await real(late);
  }
}

/** Removes a picture with the first askings for its place back answered as `bends` says, one after the other. */
async function give(path: string, bends: ("lost after" | "bent after" | "lost before" | "bent before")[]): Promise<boolean> {
  const left = [...bends];
  redis.pipeline = (async (batch: (string | number)[][]) => {
    const bend = String(batch[0]?.[1]).includes("picture-place-give") ? left.shift() : undefined;
    if (!bend) return real(batch);
    if (bend === "bent before") return ["garbled"];
    if (bend === "lost before") throw new Error("synthetic: the request never reached the database");
    await real(batch);
    if (bend === "lost after") throw new Error("synthetic: the reply was lost");
    return ["garbled"];
  }) as typeof redis.pipeline;
  try {
    return await removeCommunityImage(path);
  } finally {
    redis.pipeline = real;
  }
}

async function main(): Promise<void> {
  redis.clear();
  const quiet = console.error;
  console.error = () => {};
  try {
    part("A take whose reply is lost or bent after it landed is undone: the place is not kept");
    is("control: a healthy take", [await take(fresh(), null), await count()], [true, 1]);
    is("its reply lost after it landed: not taken", await take(fresh(), "lost after"), false);
    is("and the count is as it was", await count(), 1);
    is("its reply in another shape after it landed: not taken", await take(fresh(), "bent after"), false);
    is("and the count is as it was", await count(), 1);

    part("A take that never landed gives nothing back: never fewer counted than kept");
    is("never reached the database: not taken", await take(fresh(), "lost before"), false);
    is("and the count is as it was, not one less", await count(), 1);

    is("arrived only after it was undone: not taken", await take(fresh(), "late"), false);
    is("and it counts nothing", await count(), 1);

    part("A count past the limit is undone in the same step");
    is("two more fill the three", [await take(fresh(), null), await take(fresh(), null), await count()], [true, true, 3]);
    is("a fourth is refused", await take(fresh(), null), false);
    is("and the count stays at the limit", await count(), 3);

    part("Each take has its own mark: an undo never touches another request's place");
    redis.clear();
    const same = fresh();
    is("a take of a path", await take(same, null), true);
    is("a second take of the same path whose reply is lost is undone alone", [await take(same, "lost after"), await count()], [false, 1]);
    const scanned = (await redis.pipeline([["SCAN", "0", "MATCH", `nl:cimg:took:${folder}:*`, "COUNT", "1000"]]))[0] as [string, string[]];
    const marks = await redis.pipeline(scanned[1].map((key) => ["GET", key]));
    is("the first take's mark is still there, and the other says it was undone", marks.map(String).sort(), ["1", "undone"]);

    part("A place given back goes back once, whatever happened to the reply");
    for (const bend of ["lost after", "bent after", "lost before", "bent before"] as const) {
      redis.clear();
      await take(fresh(), null);
      const gone = fresh();
      await take(gone, null);
      is(`${bend}: the picture is gone and one place is back`, [await give(gone, [bend]), await count()], [true, 1]);
    }
    redis.clear();
    const never = fresh();
    await take(never, null);
    is("asked twice and never reached: it stays counted, and nothing throws", [await give(never, ["lost before", "lost before"]), await count()], [true, 1]);
    redis.clear();
    is("a count already gone is never under zero", [await give(fresh(), []), await count()], [true, 0]);
    is("and is not written again (its store was erased)", (await redis.pipeline([["EXISTS", `nl:cimg:n:${folder}`]]))[0], 0);
  } finally {
    console.error = quiet;
  }
  done();
}

void main();
