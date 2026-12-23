/**
 * 750 [CD1] unit 2: where a buyer's file for review is kept, and the door it
 * goes through (lib/submission-store.ts), on the in-memory Redis with the
 * vault and the upload allowance stood in for. What is checked:
 *
 *   - the creator's settings are read exactly, and counted in the store's data room;
 *   - opening holds one of the buyer's three places, then the month's upload
 *     allowance, then the plan's storage (openReservedVault), in that order,
 *     and each refusal gives back the place; a fourth open is refused before
 *     anything is spent;
 *   - only the buyer who opened an upload, on that lesson of that store, can
 *     sign, close or give it up;
 *   - closing writes the record once, with its time to live the keeping time
 *     and a week, counted in the data room, and holds the place to the keeping time;
 *     a file that does not match, a full room or a record Redis confirms was not
 *     written deletes the file; a record that may have been written (its answer
 *     lost, or another close of the same upload first) keeps it;
 *   - each step's Redis commands stay inside SUBMISSION_STEP_COMMANDS.
 */
import { MAX_SUBMISSION_NOTE, MAX_WAITING_PER_BUYER, type SubmissionSetup } from "@/lib/submission-rules";
import {
  SUBMISSION_SLOT_SWEEP_COMMANDS,
  SUBMISSION_STEP_COMMANDS,
  buyerSlotFor,
  settleSubmissionSlots,
  SUBMISSION_SWEEP_GRACE_SECONDS,
  type DoorSteps,
  abortSubmissionDoor,
  closeSubmissionDoor,
  liveCount,
  openSubmissionDoor,
  readSetupFor,
  readSubmission,
  saveSetupFor,
  signSubmissionDoor,
  submissionOwnerId,
} from "@/lib/submission-store";
import { type DataStore, dataKey, dataUsed, takeData } from "@/lib/store-data";
import { contentRoomFor, dataBytes } from "@/lib/store-data-rules";
import { UPLOAD_SECONDS, readVaultPath } from "@/lib/vault-rules";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const MiB = 1024 * 1024;
const FOLDER = "0123456789abcdef0123456789abcdef";
const COURSE = "course0001ab";
const LESSON = "lesson0001ab";
const ANA = "a".repeat(32);
const BOB = "b".repeat(32);
const SHOP: DataStore & { statsId: string; tier: "creator" } = { sid: "submission-store-0", statsId: "c".repeat(32), tier: "creator", subscriptionActive: true, subscriptionId: "sub_x", trialEnds: 0, planEndedAt: "" };
const SETUP: SubmissionSetup = { instruction: "Film your squat from the side.", kinds: ["video", "pdf"], maxBytes: 200 * MiB, keepDays: 30 };
// The test's time, in seconds: 08:00 UTC some 20 days after the real day. The code under test also reads the real
// clock (the sweep's "due at once" is the real time) and the in-memory store expires keys by it, so the test's time
// stays ahead of the real one; a fixed 1_800_000_000 (2027-01-15) failed once the real clock passed it (#5828).
const NOW = (Math.floor(Date.now() / 1000 / 86_400) + 20) * 86_400 + 8 * 3_600;

/** A stand-in vault and allowance that write down what they were asked, in order. */
function world(overrides: Partial<DoorSteps> = {}) {
  const calls: string[] = [];
  let n = 0;
  const steps: DoorSteps = {
    uploadBudgetCouldOpen: async () => (calls.push("budget:read"), true),
    reserveStoreUpload: async () => (calls.push("budget"), true),
    // As lib/vault-storage.ts: storage first, then the admission (the budget taken), then the session (issue #5004).
    openReservedVault: async (input, _limit, _measure, admit) => {
      if (!(await admit())) return { ok: false, reason: "budget" };
      calls.push("vault:open");
      n += 1;
      const pathname = `vault/${input.folder}/${input.ownerId}/${String(n).padStart(16, "0")}-${input.name}`;
      return { ok: true, sessionId: "s", upload: { pathname, pieces: 1, pieceBytes: 16 * MiB, multipart: true } };
    },
    reserveUploadControl: async () => (calls.push("control"), true),
    signPieces: async (_p, numbers) => (calls.push("sign"), numbers.map((number) => ({ number, url: "https://vault.example.test/p", type: null }))),
    closeReservedVault: async (pathname) => (calls.push("vault:close"), { ok: true, file: { pathname, bytes: 50 * MiB, contentType: "video/mp4" } }),
    abortReservedVault: async () => (calls.push("vault:abort"), true),
    deleteVault: async () => (calls.push("vault:delete"), true),
    ...overrides,
  };
  return { steps, calls };
}
/** The store's identity, carried to the vault (lib/store-live-cache.ts storeLiveFence; Codex G-20261121-0801). */
const FENCE = { live: "nl:store:id:fenced", erasing: "nl:closed:erasing", field: "store-field", statsId: "", ref: "store@example.test" };
const ask = (who = ANA, bytes = 50 * MiB, nowSeconds = NOW) => ({
  store: SHOP,
  data: SHOP as DataStore,
  listId: "list_submission_store",
  fence: FENCE,
  folder: FOLDER,
  courseId: COURSE,
  lessonId: LESSON,
  who,
  email: who === ANA ? "ana@example.com" : "bob@example.com",
  setup: SETUP,
  file: { bytes, type: "video/mp4", name: "squat.mp4", limitBytes: 5 * 1024 * MiB },
  nowSeconds,
});
const where = (who = ANA) => ({ store: SHOP, folder: FOLDER, courseId: COURSE, lessonId: LESSON, who });

/** Counts the commands the in-memory Redis is sent while `work` runs. */
async function commandsOf<T>(work: () => Promise<T>): Promise<{ value: T; commands: number }> {
  const original = redis.pipeline.bind(redis);
  let commands = 0;
  // As Upstash bills: a script is one command plus one for every redis.call it runs (lib/capped-count.ts), counted
  // here at every call the script's text has, its most.
  const billed = (command: (string | number)[]) => (command[0] === "EVAL" ? 1 + (String(command[1]).match(/redis\.call\(/g)?.length ?? 0) : 1);
  redis.pipeline = (async (list: (string | number)[][]) => ((commands += list.reduce((n, command) => n + billed(command), 0)), original(list))) as typeof redis.pipeline;
  try {
    return { value: await work(), commands };
  } finally {
    redis.pipeline = original;
  }
}
/** Answers one pipeline whose first command is `name` with nothing, as a reply out of shape. */
/** A pipeline whose first command is `name`, or the close's one-step record write (lib/submission-store.ts, SUBMISSION_CLOSE_WRITE). */
const CLOSE_WRITE = "close-write";
/** The door's first write (SUBMISSION_DOOR_OPEN_WRITE), one EVAL where it was three commands (Codex L-20261120-2049). */
const OPEN_WRITE = "open-write";
const firstIs = (list: (string | number)[][], name: string) =>
  name === CLOSE_WRITE
    ? String(list[0]?.[0]) === "EVAL" && String(list[0]?.[1]).startsWith("-- marktmorgen:submission-close-write:v1")
    : name === OPEN_WRITE
    ? String(list[0]?.[0]) === "EVAL" && String(list[0]?.[1]).startsWith("-- marktmorgen:submission-door-open-write:v1")
    : String(list[0]?.[0]) === name.split(" ")[0] && (!name.split(" ")[1] || String(list[0]?.[2]) === name.split(" ")[1]);
function breakNext(name: string) {
  const original = redis.pipeline.bind(redis);
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (firstIs(list, name)) {
      redis.pipeline = original;
      return [];
    }
    return original(list);
  }) as typeof redis.pipeline;
}
/**
 * The next pipeline whose first command is `name` is sent to Redis and runs, but its answer is lost on the
 * way back (answered with nothing); with `thenGet`, the read-back after it is answered out of shape too.
 */
function landThenLose(name: string, thenGet = false) {
  const original = redis.pipeline.bind(redis);
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (firstIs(list, name)) {
      redis.pipeline = original;
      if (thenGet) breakNext("GET");
      await original(list);
      return [];
    }
    return original(list);
  }) as typeof redis.pipeline;
}
/** The next pipeline whose first command is `name` is never answered: the request fails, whether it ran is not known. */
function sendThenFail(name: string, runs: boolean) {
  const original = redis.pipeline.bind(redis);
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (firstIs(list, name)) {
      redis.pipeline = original;
      if (runs) await original(list);
      throw new Error("fetch failed");
    }
    return original(list);
  }) as typeof redis.pipeline;
}
/** Redis as it answers when nothing stands in, put back between cases so a stand-in one case left unused never reaches the next. */
const PIPELINE = redis.pipeline;
const idOf = (path: string) => readVaultPath(path)?.ownerId.slice(4) ?? "";
const threw = async (work: () => Promise<unknown>) => work().then(() => "no", (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)));

async function main(): Promise<void> {
  part("The creator's settings, read exactly and counted in the data room");
  {
    is("none asked for", await readSetupFor(COURSE, LESSON), null);
    const before = (await dataUsed(SHOP))?.used ?? -1;
    await saveSetupFor(SHOP, COURSE, LESSON, SETUP);
    is("saved, it reads back", await readSetupFor(COURSE, LESSON), SETUP);
    is("its bytes are counted in the room", ((await dataUsed(SHOP))?.used ?? -1) > before, true);
    await redis.pipeline([["SET", `nl:sub:setup:${COURSE}:other0000001`, "{not json"]]);
    is("a kept setup out of shape is unknown, never none", await threw(() => readSetupFor(COURSE, "other0000001")), "unknown");
    await redis.pipeline([["SET", `nl:sub:setup:${COURSE}:other0000002`, JSON.stringify({ ...SETUP, kinds: ["zip"] })]]);
    is("a kept setup that does not read is unknown", await threw(() => readSetupFor(COURSE, "other0000002")), "unknown");
    breakNext("GET");
    is("a reply out of shape is unknown", await threw(() => readSetupFor(COURSE, LESSON)), "unknown");
    is("a setup that does not read is never saved", await threw(() => saveSetupFor(SHOP, COURSE, LESSON, { ...SETUP, keepDays: 9_999 })), "Error: submission_setup");
    await saveSetupFor(SHOP, COURSE, "lesson0002ab", SETUP);
    const held = (await dataUsed(SHOP))?.used ?? -1;
    await saveSetupFor(SHOP, COURSE, "lesson0002ab", null);
    is("removed, it is gone", await readSetupFor(COURSE, "lesson0002ab"), null);
    is("and its bytes come back", ((await dataUsed(SHOP))?.used ?? -1) < held, true);
  }

  part("Opening: a place, the allowance, then the storage");
  {
    const { steps, calls } = world();
    const counted = await commandsOf(async () => [await liveCount(FOLDER, COURSE, LESSON, ANA, NOW), await openSubmissionDoor(ask(), steps)] as const);
    const opened = counted.value[1];
    is("it opens", opened.ok, true);
    is("the allowance read, then taken once storage has room, then the vault", calls, ["budget:read", "budget", "vault:open"]);
    const path = opened.ok ? opened.upload.pathname : "";
    const parts = readVaultPath(path);
    is("in the store's own vault folder", parts?.folder, FOLDER);
    is("under an owner id no product or lesson has", parts?.ownerId.startsWith("sub_") && parts.ownerId.length === 36, true);
    is("one place held", await liveCount(FOLDER, COURSE, LESSON, ANA, NOW), 1);
    is(`the count and the open stay inside their commands (${counted.commands} billed)`, counted.commands <= SUBMISSION_STEP_COMMANDS.open, true);
    is("another buyer's places are their own", await liveCount(FOLDER, COURSE, LESSON, BOB, NOW), 0);
    is("an open place lapses with its upload, a day on", await liveCount(FOLDER, COURSE, LESSON, ANA, NOW + 86_401), 0);
    is("an owner id is never a lesson's", submissionOwnerId("0".repeat(32)), "sub_" + "0".repeat(32));
  }
  {
    // Codex G-20261121-0801 (MEDIUM): the store's identity fence the route builds must reach openReservedVault, which
    // writes the upload's state only while the store is live (lib/vault-storage.ts); without it, a provider reply that
    // comes back after the store's erasure could write that state again.
    let carried: Parameters<DoorSteps["openReservedVault"]>[0]["fence"];
    const fenced = world({ openReservedVault: async (input) => ((carried = input.fence), { ok: false, reason: "unavailable" }) });
    is("control: the vault was asked", await openSubmissionDoor(ask(BOB), fenced.steps), { ok: false, reason: "unavailable" });
    is("the vault receives the store's exact fence", carried, FENCE);
  }
  {
    const refused = world({ reserveStoreUpload: async () => false });
    is("no allowance left", await openSubmissionDoor(ask(BOB), refused.steps), { ok: false, reason: "budget" });
    is("the vault is never asked: the allowance read, then refused at the admission (issue #5004)", refused.calls, ["budget:read"]);
    is("the place comes back", await liveCount(FOLDER, COURSE, LESSON, BOB, NOW), 0);
    const full = world({ openReservedVault: async () => { throw new Error("storage_limit"); } });
    is("the plan's storage is full", await openSubmissionDoor(ask(BOB), full.steps), { ok: false, reason: "room" });
    is("its place comes back too", await liveCount(FOLDER, COURSE, LESSON, BOB, NOW), 0);
    // Issue #5004: a hand-in refused for storage spends none of the store's monthly upload allowance (as #4019 for
    // the vault door): the allowance is only read before storage is measured, and taken inside the admission.
    is("and spends no allowance: it was only read", full.calls, ["budget:read"]);
    const pendingRoom = world({ openReservedVault: async () => { throw new Error("storage_busy"); } });
    is("room busy: refused", await openSubmissionDoor(ask(BOB), pendingRoom.steps), { ok: false, reason: "pending" });
    is("and spends no allowance either", pendingRoom.calls, ["budget:read"]);
    const spent = world({ uploadBudgetCouldOpen: async () => false });
    is("an allowance read as spent refuses before anything is taken", await openSubmissionDoor(ask(BOB), spent.steps), { ok: false, reason: "budget" });
    is("nothing taken, the vault not asked", [spent.calls, await liveCount(FOLDER, COURSE, LESSON, BOB, NOW)], [[], 0]);
    const pending = world({ openReservedVault: async () => { throw new Error("storage_pending"); } });
    is("room held by uploads still open", await openSubmissionDoor(ask(BOB), pending.steps), { ok: false, reason: "pending" });
    const down = world({ openReservedVault: async () => ({ ok: false, reason: "unavailable" }) });
    is("the vault did not answer", await openSubmissionDoor(ask(BOB), down.steps), { ok: false, reason: "unavailable" });
    const roomUsed = (await dataUsed(SHOP))?.used ?? 0;
  await takeData(SHOP, [{ slot: "p:filler-open", bytes: Math.max(0, contentRoomFor(SHOP, NOW) - roomUsed - 64), set: true }]);
  const noRoom = world();
  is("a full data room takes no place", await openSubmissionDoor(ask(BOB), noRoom.steps), { ok: false, reason: "full" });
  is("and spends nothing: the allowance only read (issue #5004)", noRoom.calls, ["budget:read"]);
  await takeData(SHOP, [{ slot: "p:filler-open", bytes: 0, set: true }]);
  const unknown = world({ openReservedVault: async () => { throw new Error("storage_unknown"); } });
    is("storage that could not be measured is unknown, never room", await threw(() => openSubmissionDoor(ask(BOB), unknown.steps)), "Error: storage_unknown");
    is("and gives its place back", await liveCount(FOLDER, COURSE, LESSON, BOB, NOW), 0);
    const lost = world();
    breakNext(OPEN_WRITE);
    is("a door that could not be written is unknown", await threw(() => openSubmissionDoor(ask(BOB), lost.steps)), "unknown");
    is("its upload is given up before the browser hears of it", lost.calls, ["budget:read", "budget", "vault:open", "vault:abort"]);
    is("and its place comes back", await liveCount(FOLDER, COURSE, LESSON, BOB, NOW), 0);
  }
  {
    const { steps, calls } = world();
    // The lapse checked above let the first place go (time read later than now): open up to three.
    for (let i = await liveCount(FOLDER, COURSE, LESSON, ANA, NOW); i < MAX_WAITING_PER_BUYER; i += 1) await openSubmissionDoor(ask(), steps);
    is("three places held", await liveCount(FOLDER, COURSE, LESSON, ANA, NOW), MAX_WAITING_PER_BUYER);
    calls.length = 0;
    is("a fourth is refused", await openSubmissionDoor(ask(), steps), { ok: false, reason: "busy" });
    is("before anything is spent: the allowance only read (issue #5004)", calls, ["budget:read"]);
    is("and holds nothing", await liveCount(FOLDER, COURSE, LESSON, ANA, NOW), MAX_WAITING_PER_BUYER);
    const both = await Promise.all([openSubmissionDoor(ask(BOB), world().steps), openSubmissionDoor(ask(BOB), world().steps), openSubmissionDoor(ask(BOB), world().steps), openSubmissionDoor(ask(BOB), world().steps)]);
    is("four at once never pass three", both.filter((o) => o.ok).length <= MAX_WAITING_PER_BUYER, true);
    is("and what is held is what opened", await liveCount(FOLDER, COURSE, LESSON, BOB, NOW), both.filter((o) => o.ok).length);
  }

  part("Signing, closing and giving up: only the buyer's own upload");
  {
    const lesson = "lesson0003ab";
    const mine = { ...ask(), lessonId: lesson };
    const { steps, calls } = world();
    const opened = await openSubmissionDoor(mine, steps);
    const path = opened.ok ? opened.upload.pathname : "";
    const at = { ...where(), lessonId: lesson };
    calls.length = 0;
    is("another buyer cannot sign it", await signSubmissionDoor({ ...at, who: BOB }, path, [1], steps), { ok: false, reason: "unknown" });
    is("another lesson's door cannot sign it", await signSubmissionDoor({ ...at, lessonId: LESSON }, path, [1], steps), { ok: false, reason: "unknown" });
    is("a creator's lesson file path is never a submission", await signSubmissionDoor(at, `vault/${FOLDER}/${lesson}/0000000000000001-a.pdf`, [1], steps), { ok: false, reason: "unknown" });
    is("nothing spent for them", calls, []);
    const signed = await commandsOf(() => signSubmissionDoor(at, path, [1], steps));
    is("the buyer signs their own", signed.value.ok, true);
    is("from the month's control requests", calls, ["control", "sign"]);
    is(`inside its commands (${signed.commands} billed)`, signed.commands <= SUBMISSION_STEP_COMMANDS.sign, true);
    const noControl = world({ reserveUploadControl: async () => false });
    is("no control requests left", await signSubmissionDoor(at, path, [1], noControl.steps), { ok: false, reason: "budget" });

    calls.length = 0;
    is("another buyer cannot close it", await closeSubmissionDoor({ ...at, who: BOB, data: SHOP, note: "" }, path, ["e"], NOW, steps), { ok: false, reason: "unknown" });
    is("a note too long is refused before the vault", await closeSubmissionDoor({ ...at, data: SHOP, note: "n".repeat(MAX_SUBMISSION_NOTE + 1) }, path, ["e"], NOW, steps), { ok: false, reason: "note" });
    is("the vault was not asked", calls, []);
    const usedBefore = (await dataUsed(SHOP))?.used ?? -1;
    const closed = await commandsOf(() => closeSubmissionDoor({ ...at, data: SHOP, note: "  First try.\r\n " }, path, ["e"], NOW + 60, steps));
    const kept = closed.value.ok ? closed.value.submission : null;
    is("it closes", closed.value.ok, true);
    is("the record says what was sent", kept && { target: kept.target, buyer: kept.buyer, file: kept.file, note: kept.note, at: kept.at, state: kept.state, reply: kept.reply, closedAt: kept.closedAt }, {
      target: { kind: "lesson", courseId: COURSE, lessonId: lesson },
      buyer: "ana@example.com",
      file: { name: "squat.mp4", bytes: 50 * MiB, type: "video/mp4" },
      note: "First try.",
      at: NOW + 60,
      state: "submitted",
      reply: null,
      closedAt: 0,
    });
    is("kept for the creator's days", kept?.keepUntil, NOW + 60 + 30 * 86_400);
    is(`inside its commands (${closed.commands} billed)`, closed.commands <= SUBMISSION_STEP_COMMANDS.done, true);
    is("it reads back", (await readSubmission(FOLDER, kept?.id ?? ""))?.path, path);
    const ttl = await redis.pipeline([["TTL", `nl:sub:rec:${FOLDER}:${kept?.id}`]]);
    is("its time to live is the keeping time and a week", ttl[0], 30 * 86_400 + SUBMISSION_SWEEP_GRACE_SECONDS);
    // Its record is counted in the room until it expires; the buyer's slot comes down from the open upload's most to
    // the one place the record holds (review of #3568: an upload closed gives its door's room back).
    {
      const room = dataKey(SHOP) ?? "";
      const recKey = `nl:sub:rec:${FOLDER}:${kept?.id}`;
      const recJson = String((await redis.pipeline([["GET", recKey]]))[0]);
      const month = new Date(((kept?.keepUntil ?? 0) + SUBMISSION_SWEEP_GRACE_SECONDS) * 1000).toISOString().slice(0, 7);
      const timed = Number((await redis.pipeline([["HGET", room, `~${month}`]]))[0] ?? 0);
      is("its record's bytes are counted in the data room until it expires", timed >= dataBytes([recKey, recJson], 1), true);
      const slot = Number((await redis.pipeline([["HGET", room, buyerSlotFor(FOLDER, COURSE, lesson, ANA) ?? ""]]))[0] ?? -1);
      // One place weighs its member on the lesson, its entry in the store (with a path at its longest), its line on the
      // course's list, and its slot's turn on the store's list at its longest (review of #3568, Claude 6).
      const longestPath = "v".repeat("vault/".length + 32 + 1 + 36 + 1 + 16 + 1 + 120);
      const turn = dataBytes([`nl:sub:slots:${"f".repeat(64)}`, `sbl:${"0".repeat(32)}|${"c".repeat(64)}|${"l".repeat(64)}|${"b".repeat(64)}`], 1);
      const onePlace =
        dataBytes([`nl:sub:live:${FOLDER}:${COURSE}:${lesson}:${ANA}`, "0".repeat(32)], 1) +
        dataBytes([`nl:sub:who:${FOLDER}:${ANA}`, [COURSE, lesson, "0".repeat(32), longestPath].join("|")], 1) +
        dataBytes([`nl:sub:list:${FOLDER}:${COURSE}`, `${lesson}|${"0".repeat(32)}`], 1) +
        turn;
      is("the buyer's slot holds the one place, not the upload's door", slot, onePlace);
      is("so the room is lighter than with the upload open", ((await dataUsed(SHOP))?.used ?? -1) < usedBefore + dataBytes([recKey, recJson], 1), true);
    }
    is("its place is held to the keeping time", await liveCount(FOLDER, COURSE, lesson, ANA, NOW + 10 * 86_400), 1);
    is("and lapses after it", await liveCount(FOLDER, COURSE, lesson, ANA, NOW + 31 * 86_400), 0);
    is("closed twice, the second finds no door", await closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW + 61, steps), { ok: false, reason: "unknown" });
  }
  {
    const lesson = "lesson0004ab";
    const at = { ...where(), lessonId: lesson };
    const other = world({ closeReservedVault: async (pathname) => ({ ok: true, file: { pathname, bytes: 50 * MiB, contentType: "image/png" } }) });
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, other.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    is("a file that is not what was declared", await closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, other.steps), { ok: false, reason: "invalid" });
    is("is deleted", other.calls.includes("vault:delete"), true);
    is("and gives its place back", await liveCount(FOLDER, COURSE, lesson, ANA, NOW), 0);
  }
  {
    const lesson = "lesson0005ab";
    const at = { ...where(), lessonId: lesson };
    const w = world();
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    breakNext(CLOSE_WRITE);
    is("a record write answered out of shape is unknown", await threw(() => closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps)), "unknown");
    is("and the file it would have named is deleted", w.calls.includes("vault:delete"), true);
    is("Redis confirms no record was written", await readSubmission(FOLDER, idOf(path)), null);
  }
  {
    // Rule 24 on the kept file's turn (review of #3568, MEDIUM A): a turn not known to be written keeps nothing.
    redis.pipeline = PIPELINE;
    const lesson = "lesson0turn1";
    const at = { ...where(), lessonId: lesson };
    const w = world();
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    breakNext("ZADD GT");
    is("a kept file's turn answered out of shape is unknown", await threw(() => closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps)), "unknown");
    is("and nothing is kept: no record, and its file deleted", [await readSubmission(FOLDER, idOf(path)), w.calls.includes("vault:delete")], [null, true]);
    redis.pipeline = PIPELINE;
  }
  part("A record that may have been written never loses its file (review of #3568, Codex C2)");
  {
    const lesson = "lesson0008ab";
    const at = { ...where(), lessonId: lesson };
    const w = world();
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    landThenLose(CLOSE_WRITE);
    is("a record written whose answer was lost is unknown", await threw(() => closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps)), "unknown");
    is("its file is kept", w.calls.includes("vault:delete"), false);
    is("for the record that names it", (await readSubmission(FOLDER, idOf(path)))?.path, path);
  }
  {
    redis.pipeline = PIPELINE;
    const lesson = "lesson0009ab";
    const at = { ...where(), lessonId: lesson };
    const w = world();
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    landThenLose(CLOSE_WRITE, true);
    is("a lost answer whose read-back is out of shape is unknown", await threw(() => closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps)), "unknown");
    is("and the file is kept, never deleted on a guess", w.calls.includes("vault:delete"), false);
  }
  {
    redis.pipeline = PIPELINE;
    const lesson = "lesson0010ab";
    const at = { ...where(), lessonId: lesson };
    const w = world();
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    sendThenFail(CLOSE_WRITE, true);
    is("a write sent and never answered is unknown", await threw(() => closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps)), "Error: fetch failed");
    is("and the file is kept: the write may have landed", w.calls.includes("vault:delete"), false);
    is("as it did here", (await readSubmission(FOLDER, idOf(path)))?.path, path);
  }
  {
    redis.pipeline = PIPELINE;
    const lesson = "lesson0011ab";
    const at = { ...where(), lessonId: lesson };
    let arrived = 0;
    let both: () => void = () => undefined;
    const met = new Promise<void>((resolve) => (both = resolve));
    // The vault confirms every close of the same upload it is asked for, and a close it is asked for does not go on
    // until both have passed the door or the other has already ended.
    const w = world({
      closeReservedVault: async (pathname) => {
        arrived += 1;
        if (arrived === 2) both();
        await met;
        return { ok: true, file: { pathname, bytes: 50 * MiB, contentType: "video/mp4" } };
      },
    });
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    const results = await Promise.all(
      [0, 1].map(() =>
        closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps)
          .then((value) => (value.ok ? "ok" : value.reason), (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)))
          .finally(() => both()),
      ),
    );
    is("two closes at once: one is kept, the other finds the upload no longer open", [...results].sort(), ["ok", "unknown"]);
    is("the vault is asked to close it once", arrived, 1);
    is("the one that lost never deletes the kept one's file", w.calls.includes("vault:delete"), false);
    is("which its record still names", (await readSubmission(FOLDER, idOf(path)))?.path, path);
  }
  {
    // Review of #3568 (Codex C2, focal): close A's record write is answered out of shape and did not land; its
    // read-back really reads "no record", but that answer reaches it only after close B of the same upload has
    // written its own record. A's "no record" is then a snapshot from before B, and must never delete B's file.
    redis.pipeline = PIPELINE;
    const lesson = "lesson0012ab";
    const at = { ...where(), lessonId: lesson };
    const w = world();
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    const close = () =>
      closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps).then(
        (value) => (value.ok ? "ok" : value.reason),
        (error: unknown) => (error instanceof UnknownReplyError ? "unknown" : String(error)),
      );
    let second: Promise<string> = Promise.resolve("not started");
    const original = redis.pipeline.bind(redis);
    let wrote = false;
    let readBack = false;
    redis.pipeline = (async (list: (string | number)[][]) => {
      if (!wrote && firstIs(list, CLOSE_WRITE)) {
        wrote = true;
        return [];
      }
      if (wrote && !readBack && String(list[0]?.[0]) === "GET" && String(list[0]?.[1]).startsWith("nl:sub:rec:")) {
        readBack = true;
        const answer = await original(list);
        second = close();
        await second;
        return answer;
      }
      return original(list);
    }) as typeof redis.pipeline;
    const first = await close();
    redis.pipeline = PIPELINE;
    const kept = await readSubmission(FOLDER, idOf(path));
    const deleted = w.calls.includes("vault:delete");
    is("the first close, its write answered out of shape, is unknown", first, "unknown");
    is("a file is never deleted while a record names it", Boolean(kept) && deleted, false);
    is("and a close told it was kept still has its file", (await second) === "ok" && deleted, false);
  }
  {
    redis.pipeline = PIPELINE;
    const lesson = "lesson0013ab";
    const at = { ...where(), lessonId: lesson };
    let down = true;
    const w = world({
      closeReservedVault: async (pathname) =>
        down ? { ok: false, reason: "unavailable" } : { ok: true, file: { pathname, bytes: 50 * MiB, contentType: "video/mp4" } },
    });
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    is("control: the vault not confirming the close keeps nothing", await closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps), { ok: false, reason: "unavailable" });
    // lib/vault.ts (#3502): a finish refused as "busy" or "tries" is told as itself, and the upload stays open.
    for (const refused of ["busy", "tries"] as const) {
      const held = world({ closeReservedVault: async () => ({ ok: false, reason: refused }) });
      is(`the vault answered "${refused}": nothing is kept, and the buyer is told so`, await closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, held.steps), { ok: false, reason: refused });
    }
    down = false;
    const again = await closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW + 60, w.steps);
    is("and the upload is still open, so closing it again keeps it", again.ok, true);
    is("with no file deleted", w.calls.includes("vault:delete"), false);
  }
  {
    const lesson = "lesson0006ab";
    const at = { ...where(), lessonId: lesson };
    const w = world();
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    const room = contentRoomFor(SHOP, NOW);
    const used = (await dataUsed(SHOP))?.used ?? 0;
    await takeData(SHOP, [{ slot: "p:filler", bytes: Math.max(0, room - used - 64), set: true }]);
    is("a full data room keeps no record", await closeSubmissionDoor({ ...at, data: SHOP, note: "" }, path, ["e"], NOW, w.steps), { ok: false, reason: "full" });
    is("and its file is deleted", w.calls.includes("vault:delete"), true);
    await takeData(SHOP, [{ slot: "p:filler", bytes: 0, set: true }]);
  }
  {
    const lesson = "lesson0007ab";
    const at = { ...where(), lessonId: lesson, data: SHOP as DataStore };
    const w = world();
    const opened = await openSubmissionDoor({ ...ask(), lessonId: lesson }, w.steps);
    const path = opened.ok ? opened.upload.pathname : "";
    is("another buyer cannot give it up", await abortSubmissionDoor({ ...at, who: BOB }, path, w.steps), "unknown");
    const stuck = world({ abortReservedVault: async () => false });
    is("the vault did not confirm", await abortSubmissionDoor(at, path, stuck.steps), "unavailable");
    is("so the place is kept", await liveCount(FOLDER, COURSE, lesson, ANA, NOW), 1);
    // lib/vault.ts (#3502) answers a cancel it did not make with "busy" (another finish or cancel of the upload under
    // way) or "tries" (past the requests one upload may make): neither cancelled the provider's session, so neither
    // is a give-up, and the place and the door stay.
    for (const refused of ["busy", "tries"] as const) {
      const held = world({ abortReservedVault: async () => refused });
      is(`the vault answered "${refused}": not given up`, await abortSubmissionDoor(at, path, held.steps), refused);
      is(`the vault answered "${refused}": the place is kept`, await liveCount(FOLDER, COURSE, lesson, ANA, NOW), 1);
    }
    const given = await commandsOf(() => abortSubmissionDoor(at, path, w.steps));
    is("the buyer gives it up", given.value, "done");
    is(`inside its commands (${given.commands} billed)`, given.commands <= SUBMISSION_STEP_COMMANDS.abort, true);
    is("its place comes back", await liveCount(FOLDER, COURSE, lesson, ANA, NOW), 0);
    is("and its room: the buyer's slot holds nothing", Number((await redis.pipeline([["HGET", dataKey(SHOP) ?? "", buyerSlotFor(FOLDER, COURSE, lesson, ANA) ?? ""]]))[0] ?? 0), 0);
    is("and its door is gone", await signSubmissionDoor(at, path, [1], w.steps), { ok: false, reason: "unknown" });
  }

  // Review of #3568 (Claude 6 and Claude 1, MEDIUM; taken by Claude 3): the room was taken for the place and the door
  // before the place, as entries that expire only with their month, so a refusal or an abort still held it, and one
  // buyer trying again and again filled the store's whole room with nothing kept.
  part("Opens that keep nothing never fill the store's data room");
  {
    const lesson = "lesson0room1";
    const DAN = "d".repeat(32);
    const at = { ...where(DAN), lessonId: lesson, data: SHOP as DataStore };
    const used = async () => (await dataUsed(SHOP))?.used ?? -1;
    const base = await used();
    const w = world();
    const paths: string[] = [];
    for (let i = 0; i < MAX_WAITING_PER_BUYER; i += 1) {
      const opened = await openSubmissionDoor({ ...ask(DAN), lessonId: lesson }, w.steps);
      if (opened.ok) paths.push(opened.upload.pathname);
    }
    is("control: three uploads open", paths.length, MAX_WAITING_PER_BUYER);
    const held = await used();
    is("control: what is open is counted", held > base, true);
    for (let i = 0; i < 25; i += 1) await openSubmissionDoor({ ...ask(DAN), lessonId: lesson }, w.steps);
    is("twenty-five refusals for a full set of places take no room", await used(), held);
    for (const path of paths) await abortSubmissionDoor(at, path, w.steps);
    is("given up, the room comes back to where it was", await used(), base);
    for (let i = 0; i < 30; i += 1) {
      const opened = await openSubmissionDoor({ ...ask(DAN), lessonId: lesson }, w.steps);
      if (opened.ok) await abortSubmissionDoor(at, opened.upload.pathname, w.steps);
    }
    is("thirty uploads opened and given up leave no room taken", await used(), base);
    const broke = world({ reserveStoreUpload: async () => false });
    for (let i = 0; i < 10; i += 1) await openSubmissionDoor({ ...ask(DAN), lessonId: lesson }, broke.steps);
    is("ten refusals for the allowance leave no room taken", await used(), base);
    // The slot is named by a keyed digest: the room never carries the buyer's key in the clear.
    const named = buyerSlotFor(FOLDER, COURSE, lesson, DAN) ?? "";
    is("the slot's name holds neither the buyer, the course nor the lesson", /^sbl:[0-9a-f]{32}$/.test(named) && !named.includes(DAN) && !named.includes(lesson), true);
    // An open that takes its place while a give-back is between its two reads is never left uncounted.
    const racing = await openSubmissionDoor({ ...ask(DAN), lessonId: lesson }, w.steps);
    const live = `nl:sub:live:${FOLDER}:${COURSE}:${lesson}:${DAN}`;
    const original = redis.pipeline.bind(redis);
    let reads = 0;
    redis.pipeline = (async (list: (string | number)[][]) => {
      const answer = await original(list);
      if (String(list[0]?.[0]) === "ZCOUNT" && list.length === 2 && (reads += 1) === 1) {
        await original([["ZADD", live, NOW + 3600, "f".repeat(32)]]);
      }
      return answer;
    }) as typeof redis.pipeline;
    try {
      if (racing.ok) await abortSubmissionDoor(at, racing.upload.pathname, w.steps, NOW);
    } finally {
      redis.pipeline = original;
    }
    const slot = Number((await redis.pipeline([["HGET", dataKey(SHOP) ?? "", buyerSlotFor(FOLDER, COURSE, lesson, DAN) ?? ""]]))[0] ?? 0);
    is("a place taken between the two reads leaves the slot at its most", racing.ok && slot > 0 && (await used()) > base, true);
  }

  // Review of #3568 (Claude 6, MEDIUM): an upload opened and simply left kept the buyer's slot at its most for good,
  // since only a refusal, a close or a give-up set it back. The daily sweep now sets it back to what is still held once
  // every door opened on it has had its day.
  part("An upload opened and left is given back by the daily sweep, never while a newer one may be open");
  {
    const lesson = "lesson0left1";
    const EVE = "e".repeat(32);
    // Only this part's opens on the sweep's lists: the earlier parts' uploads have their own days.
    await redis.pipeline([["DEL", `nl:sub:slots:${FOLDER}`], ["DEL", "nl:sub:slotdue"]]);
    const slotOf = async () => Number((await redis.pipeline([["HGET", dataKey(SHOP) ?? "", buyerSlotFor(FOLDER, COURSE, lesson, EVE) ?? ""]]))[0] ?? 0);
    const w = world();
    const left = await openSubmissionDoor({ ...ask(EVE), lessonId: lesson }, w.steps);
    is("control: the upload opened", left.ok, true);
    const most = await slotOf();
    is("control: its slot is at its most", most > 0, true);
    const before = await commandsOf(() => settleSubmissionSlots(NOW + 3600));
    is("within the door's day, the sweep leaves the slot as it is", [before.value.settled, await slotOf()], [0, most]);
    const later = NOW + UPLOAD_SECONDS + 1;
    const swept = await commandsOf(() => settleSubmissionSlots(later));
    is("once the door's day is over, the sweep sets the slot back to what is held: nothing", [swept.value.settled, await slotOf()], [1, 0]);
    is(`inside the commands each open pays for its sweep (${swept.commands} billed)`, swept.commands <= SUBMISSION_SLOT_SWEEP_COMMANDS, true);
    is("an open's commands hold its turn's write and its sweep, still inside the hundred a buyer action is priced at", SUBMISSION_STEP_COMMANDS.open >= 7 + 2 + SUBMISSION_SLOT_SWEEP_COMMANDS && SUBMISSION_STEP_COMMANDS.open <= 100, true);
    is("and nothing is left on the list for it", await redis.pipeline([["ZCARD", `nl:sub:slots:${FOLDER}`], ["ZSCORE", "nl:sub:slotdue", `${dataKey(SHOP)?.slice(8)}|${FOLDER}`]]), [0, null]);
    const again = await commandsOf(() => settleSubmissionSlots(later + 60));
    is("a second sweep finds nothing to do", again.value.settled, 0);

    // Only the latest door's end counts: an older open never brings the slot's turn forward.
    const first = await openSubmissionDoor({ ...ask(EVE, 50 * MiB, later), lessonId: lesson }, w.steps);
    const second = await openSubmissionDoor({ ...ask(EVE, 50 * MiB, later + 3000), lessonId: lesson }, w.steps);
    is("control: two uploads opened", [first.ok, second.ok], [true, true]);
    const atFirstEnd = await settleSubmissionSlots(later + UPLOAD_SECONDS + 10);
    is("when only the first door's day is over, the slot stays at its most", [atFirstEnd.settled, (await slotOf()) > 0], [0, true]);

    // An open during the sweep is never left uncounted: it lands between the sweep's read of the list and its turn.
    const original = redis.pipeline.bind(redis);
    let opened = false;
    redis.pipeline = (async (list: (string | number)[][]) => {
      if (!opened && list.some((c) => c[0] === "EVAL" && String(c[1]).includes("marktmorgen:submission-slot-take"))) {
        opened = true;
        redis.pipeline = original;
        const racing = await openSubmissionDoor({ ...ask(EVE, 50 * MiB, later + UPLOAD_SECONDS + 4000), lessonId: lesson }, w.steps);
        is("control: an upload opened during the sweep", racing.ok, true);
      }
      return original(list);
    }) as typeof redis.pipeline;
    try {
      await settleSubmissionSlots(later + UPLOAD_SECONDS + 3600);
    } finally {
      redis.pipeline = original;
    }
    is("the open made during the sweep keeps the slot at its most", (await slotOf()) > 0, true);
    is("and its turn is still on the list", Number((await redis.pipeline([["ZCARD", `nl:sub:slots:${FOLDER}`]]))[0]), 1);

    // A file closed and kept stays counted after the sweep: the slot is set to what is held, never below it.
    const kept = "lesson0kept1";
    const keptSlot = async () => Number((await redis.pipeline([["HGET", dataKey(SHOP) ?? "", buyerSlotFor(FOLDER, COURSE, kept, EVE) ?? ""]]))[0] ?? 0);
    const sent = await openSubmissionDoor({ ...ask(EVE), lessonId: kept }, w.steps);
    if (!sent.ok) throw new Error("open refused");
    const closedKept = await closeSubmissionDoor({ ...where(EVE), lessonId: kept, data: SHOP, note: "" }, sent.upload.pathname, ["e"], NOW, w.steps);
    if (!closedKept.ok) throw new Error("close refused");
    const afterClose = await keptSlot();
    await settleSubmissionSlots(NOW + UPLOAD_SECONDS + 1);
    is("a kept file's place stays counted after the sweep", [afterClose > 0, await keptSlot()], [true, afterClose]);

    // Claude 3 and Claude 5 on #3568 (MEDIUM A): the kept file's place was counted until its keeping time, but the
    // slot's only turn was the door's end, so nothing set it back once the place lapsed. Its turn is now the kept file's
    // keeping time: the sweep sets it back then.
    const keptAt = closedKept.submission.keepUntil;
    is("before the keeping time ends, the slot still holds the kept file's place", (await settleSubmissionSlots(keptAt - 60), await keptSlot()), afterClose);
    await settleSubmissionSlots(keptAt + 1);
    is("once the keeping time has ended, the sweep sets the slot back to what is held: nothing", await keptSlot(), 0);

    // Claude 5 on #3568 (MEDIUM B): the store's list expired a month after its last open, so a backlog the daily sweep
    // had not reached yet was lost and its slots stayed at their most. The list now never expires by itself: each turn
    // is counted in its buyer's slot, and goes with the sweep, the store's closing or the buyer's erasure.
    const left2 = await openSubmissionDoor({ ...ask(EVE, 50 * MiB, NOW), lessonId: "lesson0ttl01" }, w.steps);
    is("control: an upload opened", left2.ok, true);
    is("the store's list of turns has no expiry of its own, so a backlog is never lost", (await redis.pipeline([["TTL", `nl:sub:slots:${FOLDER}`]]))[0], -1);
  }
}

main().then(done, (error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
