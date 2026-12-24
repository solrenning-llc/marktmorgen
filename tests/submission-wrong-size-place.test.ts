/**
 * A buyer's file for review whose size is not the one declared is deleted at the close, with its upload's record
 * (lib/vault.ts joinAndMeasure). The close then put the upload's door back, so that the buyer could close it or give it
 * up again, and neither could be done any more: one of their places on the lesson, and one of their entries in the store,
 * stayed taken until the upload's day was over, though no file was there (#5988). The close now lets go of them at once,
 * but only when the vault confirms that the upload is over: its record read back as gone and its object as absent.
 *
 * The real close and the real vault (lib/submission-store.ts, lib/vault-storage.ts, lib/vault.ts), on the in-memory
 * Redis and a stand-in of R2. Synthetic data only.
 */
import { VAULT_STEPS, type DoorSteps, abortSubmissionDoor, closeSubmissionDoor, liveCount, openSubmissionDoor } from "@/lib/submission-store";
import { dataKey } from "@/lib/store-data";
import { storeFolder, storeRef } from "@/lib/store";
import { storeLiveFence } from "@/lib/store-live-cache";
import { openReservedVault } from "@/lib/vault-storage";
import { MAX_WAITING_PER_BUYER } from "@/lib/submission-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const GiB = 1024 * 1024 * 1024;
const COURSE = "c".repeat(32);
const LESSON = "lesson0001ab";
const WHO = "a".repeat(32);
const TYPE = "video/mp4";
const BYTES = 1_000;
const SHOP = { sid: "5".repeat(32), statsId: "c".repeat(32), tier: "creator" as const, subscriptionActive: true, subscriptionId: "sub_x", trialEnds: 0, planEndedAt: "", email: "wrong-size-owner@example.com", extra: false };
Object.assign(process.env, { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_ACCESS_KEY_ID: "a-stand-in-access-key-id", R2_SECRET_ACCESS_KEY: "a-stand-in-secret-access-key-for-tests-only", R2_BUCKET: "sold-files" });

/** The files R2 has, by path, with their bytes, and how many bytes it finds in the next one finished. */
const stored = new Map<string, number>();
let arrives = BYTES;
/** What R2 says that a file is. */
let sends = TYPE;
/** Whether R2 says what a file is after it deleted it: false, it does not answer. */
let answers = true;
let sessions = 0;
let deleted = 0;
const over = new Set<string | null>();
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = decodeURIComponent(url.pathname).replace(/^\/sold-files\//, "");
  const session = url.searchParams.get("uploadId");
  if (init?.method === "POST" && url.searchParams.has("uploads")) return new Response(`<InitiateMultipartUploadResult><UploadId>session-${(sessions += 1)}</UploadId></InitiateMultipartUploadResult>`);
  if (init?.method === "POST") {
    over.add(session);
    stored.set(path, arrives);
    return new Response("<CompleteMultipartUploadResult/>");
  }
  if (init?.method === "HEAD") {
    if (stored.has(path)) return new Response(null, { headers: { "content-length": String(stored.get(path)), "content-type": sends } });
    return new Response(null, { status: answers ? 404 : 503 });
  }
  if (init?.method === "DELETE") {
    if (session && over.has(session)) return new Response("<Error><Code>NoSuchUpload</Code></Error>", { status: 404 });
    if (session) over.add(session);
    else deleted += Number(stored.delete(path));
    return new Response(null, { status: 204 });
  }
  throw new Error(`unexpected request ${init?.method} ${url.pathname}`);
}) as typeof fetch;

const ROOM = { available: true, full: false, brake: 200 * GiB, left: 200 * GiB, bytes: 0 };
const steps: DoorSteps = {
  ...VAULT_STEPS,
  reserveStoreUpload: async () => true,
  reserveUploadControl: async () => true,
  openReservedVault: (input, limit, _measure, admit) => openReservedVault(input, limit, async () => ROOM, admit),
};
const now = () => Math.floor(Date.now() / 1000);

async function main(): Promise<void> {
  const folder = await storeFolder(storeRef(SHOP));
  const fence = await storeLiveFence(SHOP);
  await redis.pipeline([["SET", fence.live, fence.ref]]);
  const open = async () => {
    const opened = await openSubmissionDoor({
      store: SHOP, data: SHOP, listId: "list_wrong_size", fence, folder, courseId: COURSE, lessonId: LESSON, who: WHO, email: "wrong-size@example.com",
      setup: { instruction: "Send your form check.", kinds: ["video"], maxBytes: GiB, keepDays: 30 },
      file: { bytes: BYTES, type: TYPE, name: "form.mp4", limitBytes: 200 * GiB }, nowSeconds: now(),
    } as Parameters<typeof openSubmissionDoor>[0], steps);
    return opened.ok ? opened.upload.pathname : opened.reason;
  };
  const where = { store: SHOP, folder, courseId: COURSE, lessonId: LESSON, who: WHO } as unknown as Parameters<typeof abortSubmissionDoor>[0];
  const close = (pathname: string, etags = [`"${"a".repeat(32)}"`]) => closeSubmissionDoor({ ...where, data: SHOP, note: "" }, pathname, etags, now(), steps);
  const giveUp = (pathname: string) => abortSubmissionDoor({ ...where, data: SHOP }, pathname, steps, now());
  const keys = (start: string) => redis.keys().filter((name) => name.startsWith(start));
  /** What the buyer holds: places on the lesson, entries in the store, doors open; and the bytes their places take in the store's room. */
  const holds = async () => [
    await liveCount(folder, COURSE, LESSON, WHO, now()),
    keys("nl:sub:who:").reduce((sum, name) => sum + Number(redis.run(["ZCARD", name])), 0),
    keys("nl:sub:door:").length,
  ];
  /** The lines of the daily sweep, and what the store's list of uploads under way still reserves. */
  const lines = () => Number(redis.run(["ZCARD", "nl:sub:due"]));
  const reserved = () => (JSON.parse(String(redis.run(["GET", `nl:storage:pending:${folder}`]) ?? "[]")) as { pathname?: string }[]).length;
  const room = () => Number(redis.run(["HGET", String(dataKey(SHOP)), "#"]) ?? 0);

  part("A file of another size than declared: its place, entry and room come back with the refusal");
  const empty = room();
  const wrong = await open();
  is("(control) an upload under way takes a place, an entry and a door", await holds(), [1, 1, 1]);
  const held = room();
  is("(control) and room in the store", held > empty, true);
  arrives = BYTES + 1;
  is("the close is refused, as before", await close(wrong), { ok: false, reason: "invalid" });
  is("(control) and the file is deleted", [deleted, stored.size], [1, 0]);
  is("nothing of it is held any more", await holds(), [0, 0, 0]);
  is("nor any room", room() < held, true);
  is("nor a line for the daily sweep to delete a file that is not there", lines(), 0);
  is("so the buyer may open as many as before", [await open(), await open(), await open()].every((path) => path.startsWith("vault/")), true);
  is("(control) and no more than that", [MAX_WAITING_PER_BUYER, await open()], [3, "busy"]);
  is("closed or given up once more, it is not known, and takes nothing from the others", [await close(wrong), await giveUp(wrong), await holds()], [{ ok: false, reason: "unknown" }, "unknown", [3, 3, 3]]);

  part("The store of files does not say whether the file is gone: nothing is let go on a guess");
  const paths = keys("nl:sub:door:").map((name) => (JSON.parse(String(redis.run(["GET", name]))) as { pathname: string }).pathname);
  answers = false;
  is("refused", await close(paths[0]), { ok: false, reason: "invalid" });
  is("the place, the entry and the door are kept", await holds(), [3, 3, 3]);
  answers = true;
  is("once it says so, closing again is refused the same and lets go of them", [await close(paths[0]), await holds()], [{ ok: false, reason: "invalid" }, [2, 2, 2]]);

  part("(control) A refusal that leaves the upload as it was keeps its place, to be closed or given up");
  is("a piece missing from the list", [await close(paths[1], []), await holds()], [{ ok: false, reason: "invalid" }, [2, 2, 2]]);
  is("given up, its place comes back", [await giveUp(paths[1]), await holds()], ["done", [1, 1, 1]]);
  arrives = BYTES;
  is("a file of the size declared is kept, with its place", [(await close(paths[2])).ok, stored.size, (await holds()).slice(0, 2)], [true, 1, [1, 1]]);
  is("(control) with its line for the end of its keeping time; the one given up after a refused close has its own", lines(), 2);

  part("What it reserved in the store does not go back: the upload is not over, and closing again finishes it");
  const pipeline = redis.pipeline.bind(redis);
  type Command = (string | number)[];
  /** Runs `work` with every request that `hit` finds in lost, before it runs or after. */
  const losing = async <T,>(hit: (c: Command) => boolean, landed: boolean, work: () => Promise<T>): Promise<T> => {
    redis.pipeline = (async (commands: Command[]) => {
      if (!commands.some(hit)) return pipeline(commands);
      if (landed) await pipeline(commands);
      throw new Error("the database did not answer (synthetic)");
    }) as typeof redis.pipeline;
    try {
      return await work();
    } finally {
      redis.pipeline = pipeline;
    }
  };
  arrives = BYTES + 1;
  const before = await holds();
  const listed = (c: Command) => c.some((x) => String(x) === `nl:storage:pending:${folder}`);
  const stuck = await open();
  is("(control) one more is under way", [reserved(), (await holds())[0]], [1, Number(before[0]) + 1]);
  is("the list does not answer: refused, and its place is kept", [await losing(listed, false, () => close(stuck)), (await holds())[2], reserved()], [{ ok: false, reason: "invalid" }, 1, 1]);
  is("closed again: refused the same, with nothing of it held", [await close(stuck), await holds(), reserved(), lines()], [{ ok: false, reason: "invalid" }, before, 0, 2]);

  part("A file of another type than declared: the same");
  arrives = BYTES;
  sends = "image/png";
  is("refused, with nothing of it held", [await close(await open()), await holds(), reserved(), lines()], [{ ok: false, reason: "invalid" }, before, 0, 2]);
  sends = TYPE;
  arrives = BYTES + 1;

  part("The place does not go back: the door comes back, and closing again finishes it");
  const live = (c: Command) => c[0] === "ZREM" && String(c[1]).startsWith("nl:sub:live:");
  const lost = await open();
  is("lost before it ran", [await losing(live, false, () => close(lost)), (await holds())[2]], [{ ok: false, reason: "invalid" }, 1]);
  is("closed again", [await close(lost), await holds(), reserved()], [{ ok: false, reason: "invalid" }, before, 0]);
  const late = await open();
  is("lost after it ran: no door comes back for a place that is gone", [await losing(live, true, () => close(late)), await holds()], [{ ok: false, reason: "invalid" }, before]);
  done();
}

void main();
