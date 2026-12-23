/**
 * What the erasure of a person's files sent for review costs in Redis with the REAL cancel of each open upload
 * (lib/vault-storage.ts, on a stand-in of R2): every command sent and every one inside a script, as Upstash bills them,
 * against what lib/erasure-rules.ts counts for it (ERASE_SUBMISSIONS). The worst person is the one with the most
 * uploads open, each in a lesson of its own, in a store whose list of uploads under way is as long as it may be, with
 * every name, address and id at its longest (#5837, #5859). And what those uploads reserved in the store is given back
 * in one step, or the erasure says that it is not finished.
 */
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { VAULT_STEPS, type DoorSteps, closeSubmissionDoor, openSubmissionDoor } from "@/lib/submission-store";
import { ERASERS } from "@/lib/person-erasure";
import { storeFolder, storeRef } from "@/lib/store";
import { storeLiveFence } from "@/lib/store-live-cache";
import type { StoreLiveFence } from "@/lib/live-fence";
import { takeDataCommands } from "@/lib/store-data";
import { MAX_SUBMISSIONS_PER_PERSON, MAX_SUBMISSION_BYTES } from "@/lib/submission-rules";
import { MAX_EMAIL_LENGTH } from "@/lib/auth";
import { eraseVaultUpload, retireExpiredVaultSession } from "@/lib/vault";
import { abortReservedVault, openReservedVault } from "@/lib/vault-storage";
import { pieceCount } from "@/lib/vault-rules";
import { GIVE_BACK_TRIES, giveStorageBack, type HeldUpload, retireStorage, storageHeldBy } from "@/lib/storage-reservations";
import { ERASE_SUBMISSIONS } from "@/lib/erasure-rules";
import { R2_CLASS_B_MICRO_USD_PER_MILLION, UPSTASH_MICRO_USD_PER_MILLION_COMMANDS } from "@/lib/spend-cost-table";
import { REDIS_TIMEOUT_MS, timed } from "@/lib/fetch-timeout";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const GiB = 1024 * 1024 * 1024;
/** The most uploads under way that one store's list holds (lib/storage-reservations.ts). */
const MOST_PENDING = 64;
/** What each script sent runs inside itself, which Upstash bills too: read here from its name, the most it can be. */
const INSIDE: [string, number][] = [
  ["-- marktmorgen:storage-give-back:v3", 3], // EXISTS, GET, SET
  ["-- marktmorgen:storage-held-by:v2", 1], // GET
  ["-- marktmorgen:store-data", takeDataCommands(MAX_SUBMISSIONS_PER_PERSON) - 1],
];
const COURSE = "c".repeat(32);
const WHO = "a".repeat(32);
/** The longest name a file is kept under (cleanFileName), each letter of it three bytes, and one in the file's path (keyName). */
const NAME = `${"\u1ebf".repeat(116)}.mp4`;
/** The longest address (lib/auth.ts MAX_EMAIL_LENGTH), of the buyer and of the store's owner. */
const EMAIL = `${"b".repeat(MAX_EMAIL_LENGTH - "@example.com".length)}@example.com`;
const REF = `${"o".repeat(MAX_EMAIL_LENGTH - "@example.com".length)}@example.com`;
const TYPE = "video/quicktime";
const SHOP = { sid: "5".repeat(32), statsId: "c".repeat(32), tier: "creator" as const, subscriptionActive: true, subscriptionId: "sub_x", trialEnds: 0, planEndedAt: "", email: REF, extra: false };
/** The store's folder, its list of uploads under way and its fence, as the erasure itself makes them (main). */
let FOLDER = "", PENDING = "", FENCE: StoreLiveFence;

Object.assign(process.env, { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_ACCESS_KEY_ID: "a-stand-in-access-key-id", R2_SECRET_ACCESS_KEY: "a-stand-in-secret-access-key-for-tests-only", R2_BUCKET: "sold-files" });
/** The longest session id of R2 that an upload's record is read with (lib/vault.ts UPLOAD_ID). */
const LONGEST_SESSION = 1_024;
let sessions = 0;
/** The cancels asked of R2 (a session's, or the deletion of a file), and which of them it refuses (0: none). */
let asked = 0, refuses = 0;
/** The files R2 has, by path, with their bytes: a finished upload's. And how many bytes it finds in the next one finished. */
const stored = new Map<string, number>();
let arrives = 0;
/** The sessions R2 has no more, canceled or finished: it answers 404 for them; and null, for any file, when it has no such bucket. */
const over = new Set<string | null>();
const NO_SESSION = '<?xml version="1.0" encoding="UTF-8"?><Error><Code>NoSuchUpload</Code><Message>The specified multipart upload does not exist.</Message></Error>';
let missing = NO_SESSION;
/** What happens while a cancel is at R2. */
let atDelete = async () => {};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (init?.method === "POST" && url.searchParams.has("uploads")) {
    sessions += 1;
    return new Response(`<InitiateMultipartUploadResult><UploadId>${String(sessions).padStart(LONGEST_SESSION, "s")}</UploadId></InitiateMultipartUploadResult>`, { status: 200 });
  }
  const path = decodeURIComponent(url.pathname).replace(/^\/sold-files\//, "");
  if (init?.method === "POST") {
    over.add(url.searchParams.get("uploadId"));
    stored.set(path, arrives);
    return new Response("<CompleteMultipartUploadResult/>", { status: 200 });
  }
  if (init?.method === "HEAD") return stored.has(path) ? new Response(null, { headers: { "content-length": String(stored.get(path)), "content-type": TYPE } }) : new Response(null, { status: 404 });
  if (init?.method === "DELETE") {
    asked += 1;
    await atDelete();
    if (asked === refuses) return new Response(null, { status: 503 });
    const session = url.searchParams.get("uploadId");
    if (over.has(session)) return new Response(missing, { status: 404 });
    if (session === null) stored.delete(path); else over.add(session);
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

/** The step of a person's erasure that does this, run as the erasure runs it (lib/person-erasure.ts). */
const eraser = ERASERS.find((one) => one.module === "lib/submission-store.ts")!;
const forget = (files: string[] = []) => eraser.run({ store: SHOP, learner: WHO } as unknown as Parameters<typeof eraser.run>[0], files, new Set());
const outcome = () => forget().then(() => "done", (error: Error) => error.message);
const pending = async () => JSON.parse(String((await redis.pipeline([["GET", PENDING]]))[0] ?? "[]")) as { id: string; pathname?: string; uploadId?: string }[];
/** The uploads of this person that still hold their bytes, by the paths that name their files. */
const theirs = async () => (await pending()).filter((row) => row.pathname?.includes("/sub_")).map((row) => row.pathname!);

async function main(): Promise<void> {
  part("A person with every upload open, each in its own lesson, in a store whose list of uploads is full");
  FOLDER = await storeFolder(storeRef(SHOP));
  PENDING = `nl:storage:pending:${FOLDER}`;
  FENCE = await storeLiveFence(SHOP);
  await redis.pipeline([["SET", FENCE.live, FENCE.ref]]);
  const bytes = MAX_SUBMISSION_BYTES;
  const open = async (i: number) => {
    const opened = await openSubmissionDoor({
      store: SHOP, data: SHOP, listId: "list_submission_vault", fence: FENCE, folder: FOLDER, courseId: COURSE, lessonId: `lesson${String(i).padStart(4, "0")}ab`,
      who: WHO, email: EMAIL, setup: { instruction: "Send your form check.", kinds: ["video"], maxBytes: MAX_SUBMISSION_BYTES, keepDays: 30 },
      file: { bytes, type: TYPE, name: NAME, limitBytes: 200 * GiB }, nowSeconds: Math.floor(Date.now() / 1000),
    } as Parameters<typeof openSubmissionDoor>[0], steps);
    if (!opened.ok) throw new Error(`open refused: ${opened.reason}`);
  };
  for (let i = 0; i < MAX_SUBMISSIONS_PER_PERSON; i += 1) await open(i);
  for (let i = MAX_SUBMISSIONS_PER_PERSON; i < MOST_PENDING; i += 1) {
    const other = await openReservedVault({ folder: FOLDER, ownerId: "p".repeat(40), name: NAME, bytes, type: TYPE }, 200 * GiB, async () => ROOM, async () => true);
    if (!other.ok) throw new Error(`open refused: ${other.reason}`);
  }
  is("control: every upload of theirs holds its bytes, among the most a store may have under way", (await pending()).length, MOST_PENDING);

  const send = redis.pipeline.bind(redis);
  const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
  /** Whether a pipeline writes down that R2 confirmed a cancel. */
  const writesDown = (list: (string | number)[][]) => list.some((command) => command[0] === "SET" && /^nl:vault:ctl:.*:abort$/.test(String(command[1])) && String(command[2]).includes('"answered"'));
  const givesBack = (list: (string | number)[][]) => list.some((command) => command[0] === "EVAL" && String(command[1]).startsWith("-- marktmorgen:storage-give-back:"));
  const records = () => redis.keys().filter((name) => name.startsWith("nl:vault:up:")).length;
  /** The records and the doors of the person's open uploads, which end a day after each was opened. */
  const recordsOf = () => redis.keys().filter((name) => name.startsWith("nl:vault:up:") && String(redis.run(["GET", name])).includes("/sub_"));
  const doorsOf = () => redis.keys().filter((name) => name.startsWith("nl:sub:door:"));
  // With the record of each upload there; with none of them, when each session is asked of the store's list; and with no
  // door either, when the list is asked which files are still being sent too (#5997).
  for (const what of ["each record there", "each record gone", "each record and door gone"]) {
    if (what !== "each record there") {
      for (let i = 0; i < MAX_SUBMISSIONS_PER_PERSON; i += 1) await open(i);
      for (const name of recordsOf()) redis.run(["DEL", name]);
    }
    if (what === "each record and door gone") for (const name of doorsOf()) redis.run(["DEL", name]);
    let sent = 0, inside = 0, given = 0, moved = 0, retry = 0;
    asked = 0;
    // R2 has none of their sessions any more: each was canceled by a press before this one that Redis wrote nothing of.
    for (let n = 1; n <= sessions; n += 1) over.add(String(n).padStart(LONGEST_SESSION, "s"));
    redis.pipeline = (async (list: (string | number)[][]) => {
      const reply = await send(list);
      sent += list.length;
      moved += size(list) + size(reply);
      for (const command of list) {
        if (command[0] !== "EVAL") continue;
        const priced = INSIDE.find(([name]) => String(command[1]).startsWith(name));
        if (!priced) throw new Error(`a script this test does not price: ${String(command[1]).slice(0, 60)}`);
        inside += priced[1];
      }
      if (givesBack(list)) { given += 1; retry = size(list) + size([-1]); }
      return reply;
    }) as typeof redis.pipeline;
    const files: string[] = [];
    try { await forget(files); } finally { redis.pipeline = send; }
    // Each try before it did what it was asked, or found nothing left to do, and its answer was lost: its EVAL, and the
    // EXISTS and the GET in it. More than one that finds the list's lock taken (its EVAL and the EXISTS).
    // And R2's answer to each cancel, that it has no such session, which it may bill as a read: counted as one command more,
    // as the deletion of the file after it is, since the erasure pays in commands, and pressed again it may ask for each once
    // more (review of #5972).
    const billed = sent + inside + 3 * (GIVE_BACK_TRIES - 1) + asked;
    is(`control: ${what}: R2 was asked to cancel each of them, and to delete the file a finish of it may have left, once for this press`, asked, 2 * MAX_SUBMISSIONS_PER_PERSON);
    is("and a read billed by R2 costs no more than a command", R2_CLASS_B_MICRO_USD_PER_MILLION <= UPSTASH_MICRO_USD_PER_MILLION_COMMANDS, true);
    const all = moved + retry * (GIVE_BACK_TRIES - 1);
    if (process.env.SHOW) console.error(what, { sent, inside, billed, moved, all });
    is(`${what}: no record of an upload of theirs is left at the vault`, records(), MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON);
    is("every file of theirs is handed to the erasure", files.length, MAX_SUBMISSIONS_PER_PERSON);
    is("the store's list of uploads is changed once for all of them", given, 1);
    is("and every byte they held is given back, nobody else's", [(await pending()).length, (await theirs()).length], [MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON, 0]);
    is(`${what}: it bills no more commands than it counts (${billed} of ${ERASE_SUBMISSIONS[0]})`, billed <= ERASE_SUBMISSIONS[0], true);
    is(`nor moves more bytes (${all} of ${ERASE_SUBMISSIONS[1]})`, all <= ERASE_SUBMISSIONS[1], true);
  }

  const left = MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON;
  /** Runs the erasure while the script that gives storage back meets what `meet` does: a reply in its place, or null to let it run. */
  const during = async (meet: (list: (string | number)[][]) => unknown[] | null | Promise<unknown[] | null>) => {
    let tries = 0;
    redis.pipeline = (async (list: (string | number)[][]) => {
      if (givesBack(list)) { tries += 1; return (await meet(list)) ?? send(list); }
      return send(list);
    }) as typeof redis.pipeline;
    try { return [await outcome(), tries]; } finally { redis.pipeline = send; }
  };
  const UNDONE = "the storage of a submission upload could not be given back";

  part("One upload the provider does not give up");
  for (let i = 0; i < 3; i += 1) await open(i);
  asked = 0;
  refuses = 2;
  is("the erasure says it is not finished", await outcome(), "a submission upload could not be given up");
  is("the bytes of the one given up before it are given back, those of the other two still held", (await pending()).length, left + 2);
  refuses = 0;
  is("and pressing again gives back the rest", [await outcome(), (await pending()).length], ["done", left]);

  part("An answer lost on the way");
  for (let i = 0; i < 3; i += 1) await open(i);
  let lost = 0;
  is("the script is sent again, and the erasure finishes", await during(async (list) => { if ((lost += 1) > 1) return null; await send(list); throw new Error("connection reset"); }), ["done", 2]);
  is("with nothing of theirs left on the list", [await theirs(), (await pending()).length], [[], left]);

  part("A cancel confirmed, and not written down");
  /** Runs the erasure while `lost` says which pipelines Redis neither does nor answers. */
  const without = async (lost: (list: (string | number)[][]) => boolean) => {
    redis.pipeline = (async (list: (string | number)[][]) => { if (lost(list)) throw new Error("connection reset"); return send(list); }) as typeof redis.pipeline;
    try { return await outcome(); } finally { redis.pipeline = send; }
  };
  const recordGone = (list: (string | number)[][]) => list[0][0] === "DEL" && list.some((command) => command[0] === "ZADD" && command[1] === "nl:sub:due");
  const kept = records();
  for (let i = 0; i < 3; i += 1) await open(i);
  asked = 0;
  await send([["SET", `${PENDING}:lock`, "somebody", "EX", 120]]);
  const presses: unknown[] = [];
  for (let press = 0; press < 5; press += 1) presses.push(await without(writesDown));
  is("nor what they held given back, however many times it is pressed: the erasure is not finished", [presses, (await theirs()).length], [Array(5).fill(UNDONE), 3]);
  is("the provider was asked again each time, as it has to be: the first, to cancel each; the others, to delete what a finish may have left too", asked, 3 + 4 * 6);
  await send([["DEL", `${PENDING}:lock`]]);
  is("pressed again, it finishes, though Redis still writes none of them down", [await without(writesDown), await theirs(), records()], ["done", [], kept]);
  for (let i = 0; i < 3; i += 1) await open(i);
  asked = 0;
  is("written down, and a record then not deleted: not finished", await without(recordGone), "connection reset");
  is("and pressed again, it finishes, the provider asked again to cancel each, and to delete what a finish may have left", [await outcome(), await theirs(), asked, records()], ["done", [], 3 + 6, kept]);
  for (let i = 0; i < 3; i += 1) await open(i);
  let deleted = 0;
  await without((list) => writesDown(list) || (recordGone(list) && (deleted += 1) === 3));
  is("neither written down, nor the last record deleted: pressed again, it finishes", [await outcome(), await theirs(), records()], ["done", [], kept]);
  // Redis refuses one command of a pipeline and runs the others: never the record of an upload gone and its door there.
  const doors = () => redis.keys().filter((name) => name.startsWith("nl:sub:door:")).length;
  for (let i = 0; i < 3; i += 1) await open(i);
  is("control: each has a door", doors(), 3);
  const doorRefused = async () => {
    redis.pipeline = (async (list: (string | number)[][]) => {
      if (writesDown(list)) throw new Error("connection reset");
      if (!recordGone(list)) return send(list);
      await send(list.filter((command) => command[0] !== "DEL" || !String(command[1]).startsWith("nl:sub:door:")));
      throw new Error("ERR one command refused");
    }) as typeof redis.pipeline;
    try { return await outcome(); } finally { redis.pipeline = send; }
  };
  is("a door not deleted, and the cancel not written down: not finished, and its record stays with it", [await doorRefused(), doors(), records()], ["ERR one command refused", 3, kept + 3]);
  is("pressed again, it finishes", [await outcome(), await theirs(), doors(), records()], ["done", [], 0, kept]);

  part("A cancel of the buyer's own under way, or never answered");
  const claims = () => redis.keys().filter((name) => /^nl:vault:ctl:.*:abort$/.test(name));
  for (const [what, first] of [["under way", { state: "pending", at: Date.now() }], ["never answered", { state: "pending", at: 0 }], ["written down as no cancel", { state: "answered", answer: false }]] as const) {
    await open(0);
    const door = redis.keys().find((name) => name.startsWith("nl:vault:up:") && String(redis.run(["GET", name])).includes("/sub_"))!;
    const claim = door.replace("nl:vault:up:", "nl:vault:ctl:") + ":abort";
    await send([["SET", claim, JSON.stringify(first)]]);
    asked = 0;
    is(`${what}: the provider is asked, and the erasure finishes`, [await outcome(), asked, await theirs(), JSON.parse(String(redis.run(["GET", claim]))), claims().includes(claim)], ["done", 1, [], { state: "answered", answer: true }, true]);
  }

  part("A session that R2 has no more");
  /** The record and the path of the one upload of theirs that is open. */
  const theOpen = () => {
    const [record] = redis.keys().filter((name) => name.startsWith("nl:vault:up:") && String(redis.run(["GET", name])).includes("/sub_"));
    return { record, ...(JSON.parse(String(redis.run(["GET", record]))) as { pathname: string; uploadId: string }) };
  };
  const GIVEN_UP = "a submission upload could not be given up";
  for (const [what, control] of [["being finished", { state: "pending", at: Date.now() }], ["finished, and the answer lost", { state: "answered", answer: { ok: false, reason: "unavailable" } }]] as const) {
    await open(0);
    const { record, pathname, uploadId } = theOpen();
    over.add(uploadId);
    stored.set(pathname, bytes);
    await send([["SET", record.replace("nl:vault:up:", "nl:vault:ctl:") + ":done", JSON.stringify(control)]]);
    // The cancel of the session, and then the deletion, which R2 refuses.
    refuses = asked + 2;
    is(`${what}: while the file it left is not deleted, the erasure is not finished, and its bytes stay held`, [await outcome(), stored.has(pathname), (await theirs()).length], [GIVEN_UP, true, 1]);
    refuses = 0;
    is("pressed again, the file is deleted, and it finishes", [await outcome(), stored.has(pathname), await theirs()], ["done", false, []]);
  }

  part("An upload whose record is gone, and its door there (#5979)");
  const doorsLeft = () => redis.keys().filter((name) => name.startsWith("nl:sub:door:")).length;
  await open(0);
  const wrong = theOpen().pathname;
  arrives = 5;
  const tags = Array(pieceCount(bytes)).fill("0".repeat(32));
  is("control: a file of another size is refused, and what is left of it is the door", [
    await closeSubmissionDoor({ store: SHOP, data: SHOP, folder: FOLDER, courseId: COURSE, lessonId: "lesson0000ab", who: WHO, note: "" } as Parameters<typeof closeSubmissionDoor>[0], wrong, tags, Math.floor(Date.now() / 1000), steps),
    stored.has(wrong), records(), doorsLeft(),
  ], [{ ok: false, reason: "invalid" }, false, kept, 1]);
  is("the person's erasure finishes", [await outcome(), doorsLeft(), await theirs()], ["done", 0, []]);
  await open(0);
  const lapsed = theOpen();
  await send([["DEL", lapsed.record]]);
  over.add(lapsed.uploadId);
  stored.set(lapsed.pathname, bytes);
  refuses = asked + 2;
  is("while a file is there that R2 does not delete, the erasure is not finished", [await outcome(), doorsLeft()], [GIVEN_UP, 1]);
  refuses = 0;
  over.add(null);
  is("nor when R2 has no such bucket", [await outcome(), doorsLeft()], [GIVEN_UP, 1]);
  over.delete(null);
  is("once it is deleted, it finishes, and its bytes are given back", [await outcome(), stored.size, doorsLeft(), await theirs()], ["done", 0, 0, []]);
  // The record ends a moment before the door, which is written after it, and the session may still hold what was sent.
  await open(0);
  const ended = theOpen();
  await send([["DEL", ended.record]]);
  const whole = String((await send([["GET", PENDING]]))[0]);
  asked = 0;
  for (const [what, unread] of [["does not read", "{"], ["says the file's row with no session", JSON.stringify([{ id: "a".repeat(32), bytes: 1, at: 1, pathname: ended.pathname }])],
    ["says the file's row with no id", JSON.stringify([{ bytes: 1, at: 1, pathname: ended.pathname, uploadId: ended.uploadId }])],
    ["holds a session that does not say its file", JSON.stringify([{ id: "a".repeat(32), bytes: 1, at: 1, uploadId: ended.uploadId }])]] as const) {
    await send([["SET", PENDING, unread]]);
    is(`a session still open, and a list of the store that ${what}: not finished, and nothing asked of R2`, [await outcome(), asked, doorsLeft()], ["storage_unknown", 0, 1]);
  }
  await send([["SET", PENDING, whole]]);
  refuses = asked + 1;
  is("nor while R2 does not cancel that session", [await outcome(), over.has(ended.uploadId), doorsLeft(), (await theirs()).length], [GIVEN_UP, false, 1, 1]);
  refuses = 0;
  is("once that session is canceled, it finishes, and its bytes are given back", [await outcome(), over.has(ended.uploadId), doorsLeft(), await theirs()], ["done", true, 0, []]);

  // Canceled at R2 and written down, with its record gone, and its bytes not given back: the next press gives them.
  await open(0);
  const owes = theOpen();
  await send([["DEL", owes.record]]);
  redis.pipeline = (async (list: (string | number)[][]) => (givesBack(list) ? [-2] : send(list))) as typeof redis.pipeline;
  const undone = await outcome();
  redis.pipeline = send;
  is("one canceled whose bytes are not given back is not finished", [undone, over.has(owes.uploadId), doorsLeft(), await theirs()], [UNDONE, true, 1, [owes.pathname]]);
  asked = 0;
  is("pressed again, they are, R2 asked again for the session and the file", [await outcome(), asked, doorsLeft(), await theirs()], ["done", 2, 0, []]);

  // A cancel written down does not say of which session it was: one that the list holds for the file now is canceled
  // before its bytes are given back (GPT-6.1 Terra, #5989, N3).
  await open(0);
  const other = theOpen();
  await send([["DEL", other.record], ["SET", other.record.replace("nl:vault:up:", "nl:vault:ctl:") + ":abort", JSON.stringify({ state: "answered", answer: true })]]);
  refuses = asked + 1;
  is("a cancel written down, and a session of the file that R2 does not cancel: not finished, and its bytes stay held", [await outcome(), over.has(other.uploadId), doorsLeft(), await theirs()], [GIVEN_UP, false, 1, [other.pathname]]);
  refuses = 0;
  is("once that session is canceled, it finishes, and its bytes are given back", [await outcome(), over.has(other.uploadId), doorsLeft(), await theirs()], ["done", true, 0, []]);
  is("what is no file of the vault's has nothing to give up", await eraseVaultUpload(`vault/${FOLDER}/stamped/abc/file.pdf`), true);

  part("An upload left half sent for more than a day: its record and its door are gone (#5997)");
  /** Opens one and lets its day pass: its path and its session. */
  const lapse = async (i: number) => {
    await open(i);
    const { record, pathname, uploadId } = theOpen();
    await send([["DEL", record], ["DEL", ...doorsOf()]]);
    return { pathname, uploadId };
  };
  const entriesLeft = () => redis.keys().filter((name) => name.startsWith("nl:sub:who:")).length;
  const old = await lapse(0);
  const wholeList = String((await send([["GET", PENDING]]))[0]);
  asked = 0;
  await send([["SET", PENDING, "{"]]);
  const none: string[] = [];
  is("while the store's list does not read, the erasure is not finished, nothing is asked of R2, and its entry stays", [await forget(none).catch((error: Error) => error.message), asked, none, entriesLeft()], ["storage_unknown", 0, [], 1]);
  await send([["SET", PENDING, wholeList]]);
  refuses = 1;
  is("nor while R2 does not cancel its session", [await forget(none).catch((error: Error) => error.message), over.has(old.uploadId), (await theirs()).length, none, entriesLeft()], [GIVEN_UP, false, 1, [], 1]);
  refuses = 0;
  is("a cancel confirmed whose bytes are not given back is not the end of it", [(await during(() => [null]))[0], over.has(old.uploadId), await theirs(), entriesLeft()], [UNDONE, true, [old.pathname], 1]);
  asked = 0;
  is("pressed again, its bytes are given back, R2 asked again for the session and the file, and its file is handed to the erasure", [await forget(none), await theirs(), none, asked, entriesLeft()], [0, [], [old.pathname], 2, 0]);
  // One such upload that R2 does not cancel, and one with its door: the other is finished all the same.
  await lapse(0);
  await open(1);
  asked = 0;
  refuses = 2;
  is("one with its door is given up and let go, though the other is not", [await forget(none).catch((error: Error) => error.message), (await theirs()).length, none.length, records()], [GIVEN_UP, 1, 2, kept]);
  refuses = 0;
  is("pressed again, it finishes", [await outcome(), await theirs(), entriesLeft()], ["done", [], 0]);
  // A file whose upload is over holds nothing on the list: nothing is asked of R2 for it.
  const over2 = await lapse(0);
  await send([["SET", PENDING, JSON.stringify((await pending()).filter((one) => one.pathname !== over2.pathname))]]);
  asked = 0;
  is("a file of theirs that nobody is sending any more is only handed to the erasure", [await forget(none), asked, none.at(-1), entriesLeft()], [0, 0, over2.pathname, 0]);

  part("A 404 of something else");
  await open(0);
  over.add(theOpen().uploadId);
  // A 404 of something else, as of a bucket that is not there once the settings name another, says nothing of the session.
  for (const body of ["<Error><Code>NoSuchBucket</Code><Message>NoSuchUpload</Message></Error>", ""]) {
    missing = body;
    is(`a 404 that does not name the session (${body ? "another bucket" : "no body"}) is no cancel, and its bytes stay held`, [await outcome(), (await theirs()).length], ["a submission upload could not be given up", 1]);
  }
  missing = NO_SESSION;
  is("one that names it is", [await outcome(), await theirs()], ["done", []]);
  // The list's cleanup, at the next upload in the store, with the settings so for a while: it must not take the row, all
  // that names a session still open once the upload's record is gone, or the erasure takes that session for over
  // (GPT-6.1 Terra, #6005, A1).
  await open(0);
  const strayed = theOpen();
  await send([["DEL", strayed.record]]);
  over.add(strayed.uploadId);
  // One cleanup asks for two sessions at most, from the front of the list, so this one stands alone there meanwhile.
  const others = (await pending()).filter((row) => row.pathname !== strayed.pathname);
  await send([["SET", PENDING, JSON.stringify((await pending()).filter((row) => row.pathname === strayed.pathname))]]);
  const cleanup = () => retireStorage(FOLDER, Date.now() + 1, async (row) => !!row.pathname && !!row.uploadId && retireExpiredVaultSession(row.pathname, row.uploadId));
  for (const body of ["<Error><Code>NoSuchBucket</Code><Message>NoSuchUpload</Message></Error>", ""]) {
    missing = body;
    is(`the cleanup keeps the row of a session that a 404 does not name (${body ? "another bucket" : "no body"})`, [await cleanup(), await theirs()], [false, [strayed.pathname]]);
  }
  missing = NO_SESSION;
  over.delete(strayed.uploadId);
  is("so, with the settings right again, the erasure asks for that session, and it is canceled", [await outcome(), over.has(strayed.uploadId), await theirs()], ["done", true, []]);
  await send([["SET", PENDING, JSON.stringify(others)]]);
  // A file sent whole has no session: canceling it deletes its object, which R2 answers 204 to even when there is none.
  await open(0);
  const [sentWhole] = redis.keys().filter((name) => name.startsWith("nl:vault:up:") && String(redis.run(["GET", name])).includes("/sub_"));
  await send([["SET", sentWhole, JSON.stringify({ ...(JSON.parse(String(redis.run(["GET", sentWhole]))) as object), uploadId: "" })]]);
  over.add(null);
  is("of a file sent whole, a 404 is no cancel", [await outcome(), (await theirs()).length], ["a submission upload could not be given up", 1]);
  over.delete(null);
  const listedThen = await pending();
  is("and its object deleted is one; the row that says a session its record does not say stays", [await outcome(), (await theirs()).length], ["done", 1]);
  await send([["SET", PENDING, JSON.stringify(listedThen.filter((row) => !row.pathname?.includes("/sub_")))]]);

  part("Redis answers late, or not at all");
  /** A request of the real client (lib/redis.ts): given up at its own limit, or at the end of the work it is part of. */
  const slowly = (ms: number) => timed(REDIS_TIMEOUT_MS, () => new Promise<unknown[]>((resolve) => { setTimeout(() => resolve([-1]), ms).unref(); }));
  for (const [what, first, then] of [["each answer takes most of a second", 800, 800], ["the second answer never comes", 3_000, 60_000]] as const) {
    for (let i = 0; i < 3; i += 1) await open(i);
    let lastBegan = -1;
    const began = Date.now();
    const [said] = await during(async () => { const last = lastBegan; lastBegan = Date.now() - began; return slowly(last < 0 ? first : then); });
    const took = Date.now() - began;
    is(`${what}: not finished, in the five seconds and no more (${took} ms)`, [said, took < 5_600], [UNDONE, true]);
    is("and no try begins after them", lastBegan < 5_000, true);
    is("pressed again once it answers, it finishes", [await outcome(), await theirs()], ["done", []]);
  }

  part("The same file, held by another session");
  await open(0);
  const listed = (await pending()).map((row) => (row.pathname?.includes("/sub_") ? { ...row, id: "e".repeat(32), uploadId: "another session" } : row));
  await send([["SET", PENDING, JSON.stringify(listed)]]);
  is("the erasure finishes, and gives back only what its own upload reserved", [await outcome(), (await theirs()).length], ["done", 1]);
  await send([["SET", PENDING, JSON.stringify(listed.filter((row) => row.id !== "e".repeat(32)))]]);

  part("Whose a reservation is (#5986)");
  /** Gives an open upload up as its buyer does, while Redis cannot give its bytes back. */
  const notGivenBack = async (pathname: string) => {
    redis.pipeline = (async (list: (string | number)[][]) => (givesBack(list) ? [-2] : send(list))) as typeof redis.pipeline;
    try { return await abortReservedVault(pathname); } finally { redis.pipeline = send; }
  };
  await open(0);
  const again = theOpen().pathname;
  is("an ordinary cancel is confirmed, and its bytes are not given back", [await notGivenBack(again), await theirs()], [true, [again]]);
  is("the person's erasure gives them back, though the upload's record is gone", [await outcome(), await theirs()], ["done", []]);
  /** Changes on the list the row of the one upload of theirs, and tells what is left of it after `act`; then takes it off. */
  const damaged = async (change: object, act: () => Promise<unknown>) => {
    const { pathname } = theOpen();
    await send([["SET", PENDING, JSON.stringify((await pending()).map((row) => (row.pathname === pathname ? { ...row, ...change } : row)))]]);
    const said = await act();
    const rows = await pending();
    await send([["SET", PENDING, JSON.stringify(rows.slice(0, left))]]);
    return [said, rows.length - left];
  };
  const another = { pathname: `vault/${FOLDER}/${"p".repeat(40)}/${"9".repeat(16)}-another.mp4`, uploadId: "another" };
  for (const [what, change] of [["another file's row, with their id", another], ["their file's row, of another session", { uploadId: "another" }], ["their file's row, under another id", { id: "e".repeat(32) }]] as const) {
    await open(0);
    is(`${what}, stays when the person is erased`, await damaged(change, outcome), ["done", 1]);
    await open(0);
    const { pathname } = theOpen();
    is(`${what}, stays when the upload is canceled`, await damaged(change, () => abortReservedVault(pathname)), [true, 1]);
    // Written down as canceled, with its record still there, as an erasure that stopped then leaves it.
    await open(0);
    const { record } = theOpen();
    await send([["SET", record.replace("nl:vault:up:", "nl:vault:ctl:") + ":abort", JSON.stringify({ state: "answered", answer: true })]]);
    is(`${what}, stays when the cancel was already written down`, await damaged(change, outcome), ["done", 1]);
    is("control: nothing else of theirs is left", await outcome(), "done");
  }

  // An upload whose record says no reservation holds nothing on the list: the list is not asked for it.
  await open(0);
  const unreserved = theOpen();
  const { reservation: _, ...withNone } = JSON.parse(String((await send([["GET", unreserved.record]]))[0]));
  await send([["SET", unreserved.record, JSON.stringify(withNone)], ["SET", PENDING, JSON.stringify((await pending()).slice(0, left))]]);
  let asks = 0;
  redis.pipeline = (async (list: (string | number)[][]) => { asks += Number(givesBack(list)); return send(list); }) as typeof redis.pipeline;
  try { is("an upload that reserved nothing is canceled, and nothing is given back for it", [await abortReservedVault(unreserved.pathname), asks], [true, 0]); } finally { redis.pipeline = send; }
  is("control: and nothing of theirs is left", await outcome(), "done");

  part("Somebody else is changing the list");
  for (let i = 0; i < 3; i += 1) await open(i);
  const LOCK = `${PENDING}:lock`;
  await send([["SET", LOCK, "somebody", "EX", 120]]);
  let held = 0;
  is("it waits for them, and finishes", await during(async () => { if ((held += 1) === 3) await send([["DEL", LOCK]]); return null; }), ["done", 3]);
  is("with nothing of theirs left on the list", await theirs(), []);

  part("The storage cannot be given back at all");
  for (let i = 0; i < 3; i += 1) await open(i);
  await send([["SET", LOCK, "somebody", "EX", 120]]);
  asked = 0;
  const started = Date.now();
  is("the erasure says it is not finished, after all its tries", await during(() => null), [UNDONE, GIVE_BACK_TRIES]);
  is("which take less than five seconds", Date.now() - started < 5_000, true);
  is("with their bytes still held", (await theirs()).length, 3);
  is("no reply that is not a count is taken for a yes", await during(() => [null]), [UNDONE, GIVE_BACK_TRIES]);
  is("nor is a count of more files than were asked for", await during(() => [4]), [UNDONE, GIVE_BACK_TRIES]);
  await send([["DEL", LOCK]]);
  const list = (await send([["GET", PENDING]]))[0] as string;
  await send([["SET", PENDING, "not a list"]]);
  is("a list that does not read is left as it is, and not asked for again", [await during(() => null), (await send([["GET", PENDING]]))[0]], [[UNDONE, 1], "not a list"]);
  await send([["SET", PENDING, list]]);
  is("pressed again once it can be, it finishes", await outcome(), "done");
  is("and nothing of theirs is left on the list", [await theirs(), (await pending()).length], [[], left]);
  is("the provider was asked each of the five times: the first, to cancel each; the others, to delete what a finish may have left too", asked, 3 + 4 * 6);

  part("A cancel the provider does not confirm, however many times it is asked");
  await open(0);
  const said: unknown[] = [];
  for (let press = 0; press < 4; press += 1) { refuses = asked + 1; said.push(await outcome()); }
  is("it is not taken for confirmed: the erasure is not finished, and the bytes are still held", [said, (await theirs()).length], [Array(4).fill(GIVEN_UP), 1]);
  refuses = 0;
  is("once it is confirmed, it finishes", [await outcome(), await theirs()], ["done", []]);

  part("The store's account moves to another address while the uploads are given up");
  for (let i = 0; i < 3; i += 1) await open(i);
  atDelete = async () => void (await send([["SET", FENCE.live, "moved@example.com"]]));
  is("the person's erasure finishes, and nothing of theirs is left on the list", [await outcome(), await theirs()], ["done", []]);
  await send([["SET", FENCE.live, FENCE.ref]]);
  atDelete = async () => {};

  part("The store itself is erased while the uploads are given up");
  for (let i = 0; i < 3; i += 1) await open(i);
  const taken = asked;
  atDelete = async () => { if (asked === taken + 3) await send([["DEL", PENDING], ["DEL", FENCE.live]]); };
  is("the person's erasure still finishes", await outcome(), "done");
  is("and writes no list back for the store that is gone", (await send([["GET", PENDING]]))[0], null);

  await sameOnRedis();
}

/** One reply of Redis in what was read, from `at`, and where it ends; null while it is not whole. */
function reply(read: Buffer, at: number): [unknown, number] | null {
  const line = read.indexOf("\r\n", at);
  if (line < 0) return null;
  const kind = String.fromCharCode(read[at]), first = read.subarray(at + 1, line).toString(), next = line + 2;
  if (kind === "-") return [new Error(first), next];
  if (kind === "+") return [first, next];
  if (kind === ":") return [Number(first), next];
  const size = Number(first);
  if (size < 0) return [null, next];
  if (kind === "$") return read.length < next + size + 2 ? null : [read.subarray(next, next + size).toString(), next + size + 2];
  const list: unknown[] = [];
  let end = next;
  while (list.length < size) {
    const one = reply(read, end);
    if (!one) return null;
    list.push(one[0]);
    end = one[1];
  }
  return [list, end];
}

/** A Redis of this test's own, on a socket in a new folder, and one command at a time sent to it; an error reply is thrown. */
async function realRedis(binary: string) {
  const version = spawnSync(binary, ["--version"], { encoding: "utf8" });
  if (!/Redis server v=7\./.test(version.stdout ?? "")) throw new Error("REDIS_ARITY_SERVER is not a Redis 7");
  const folder = mkdtempSync(join(tmpdir(), "give-back-redis-"));
  const child = spawn(binary, ["--port", "0", "--unixsocket", join(folder, "r.sock"), "--dir", folder, "--save", "", "--appendonly", "no"], { stdio: ["ignore", "pipe", "ignore"] });
  const over = once(child, "close");
  const stop = async () => { child.kill(); await over; rmSync(folder, { recursive: true, force: true }); };
  try {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", () => reject(new Error("Redis stopped before it was ready")));
      child.stdout.on("data", (chunk) => { if (/ready to accept connections/i.test(String(chunk))) resolve(); });
    });
    const socket = createConnection({ path: join(folder, "r.sock") });
    await once(socket, "connect");
    const run = (command: (string | number)[]) =>
      new Promise<unknown>((resolve, reject) => {
        let read = Buffer.alloc(0);
        const more = (chunk: Buffer) => {
          read = Buffer.concat([read, chunk]);
          const whole = reply(read, 0);
          if (!whole) return;
          socket.off("data", more);
          if (whole[0] instanceof Error) reject(whole[0]);
          else resolve(whole[0]);
        };
        socket.on("data", more);
        socket.write(`*${command.length}\r\n${command.map((value) => `$${Buffer.byteLength(String(value))}\r\n${value}\r\n`).join("")}`);
      });
    return { run, stop: async () => { socket.destroy(); await stop(); } };
  } catch (error) {
    await stop();
    throw error;
  }
}

/** With REDIS_ARITY_SERVER, a real redis-server: the script's own words give what the stand-in of it gives (lib/redis-memory.ts). */
async function sameOnRedis(): Promise<void> {
  part("The scripts on a real Redis");
  let script = "";
  const path = (n: number, { folder = FOLDER, owner = "sub_-9Z", name = "x-_.mp4" } = {}) => `vault/${folder}/${owner}/${String(n).padStart(16, "0")}-${name}`;
  const send = redis.pipeline.bind(redis);
  redis.pipeline = (async (list: (string | number)[][]) => { if (list[0][0] === "EVAL") script = String(list[0][1]); return send(list); }) as typeof redis.pipeline;
  let heldBy = "";
  try {
    is("no list, nothing on it", await storageHeldBy(FOLDER, ["x"]), []);
    heldBy = script;
    is("no list, nothing to give back", await giveStorageBack(FOLDER, [{ pathname: path(1), id: "a".repeat(32), uploadId: "s" }]), true);
    const good = [1, "a".repeat(32), "s"];
    const saying = (answer: unknown) => { redis.pipeline = (async () => [answer]) as unknown as typeof redis.pipeline; return storageHeldBy(FOLDER, ["x"]).then((held) => held.length, (error: Error) => error.message); };
    is("a row whole is one", await saying([good]), 1);
    for (const [what, answer] of [["no list at all", -2], ["a row that is none", ["x"]], ["a file nobody asked for", [[2, good[1], "s"]]], ["no id", [[1, "", "s"]]], ["an id of another shape", [[1, "A".repeat(32), "s"]]], ["no session", [[1, good[1], ""]]], ["a session that is no word", [[1, good[1], 5]]], ["a row cut short", [good.slice(0, 2)]], ["a row with more in it", [[...good, "s"]]], ["one whole and one not", [good, [1]]]] as const) {
      is(`an answer with ${what} is not known, and never taken for no upload`, await saying(answer), "storage_unknown");
    }
  } finally { redis.pipeline = send; }
  const session = (n: number) => `${"~+/=-._A".repeat(20)}${n}`;
  const row = (n: number, more: object = {}) => ({ id: String(n).padStart(32, "0"), bytes: 5_497_558_138_880, at: 1_798_000_000_000 + n, ...more });
  const file = (n: number, more: object = {}) => ({ ...row(n), pathname: path(n), uploadId: session(n), ...more });
  /** What the script is told of these uploads, by the real giveStorageBack. */
  const named = new Map<string, HeldUpload>();
  const told = async (given: HeldUpload[]) => {
    let words: string[] = [];
    redis.pipeline = (async (list: (string | number)[][]) => { words = list[0].slice(5).map(String); return [0]; }) as typeof redis.pipeline;
    try { await giveStorageBack(FOLDER, given); } finally { redis.pipeline = send; }
    given.forEach((one, i) => named.set(words[i], one));
    return words;
  };
  const read = (n: number, more: object = {}): HeldUpload => ({ pathname: path(n), id: row(n).id, uploadId: session(n), ...more });
  const uploads = async (...numbers: number[]) => told(numbers.map((n) => read(n)));
  /** What a row of the list must not say, or must: a list with one such row does not read, for either script. */
  const unread: [string, object][] = [
    ["no id", { id: undefined }], ["an id of another length", { id: "1" }], ["an id with another letter", { id: "g".repeat(32) }], ["an id that is no text", { id: 1 }],
    ["no bytes", { bytes: undefined }], ["bytes that are text", { bytes: "5" }], ["0 bytes", { bytes: 0 }], ["half a byte", { bytes: 1.5 }], ["bytes past what is written back as it was", { bytes: 100_000_000_000_000 }],
    ["no time", { at: undefined }], ["a time before any", { at: -1 }], ["a file and no session", { uploadId: undefined }], ["a session and no file", { pathname: undefined }],
    ["a session of no letters", { uploadId: "" }], ["a session that is no text", { uploadId: 7 }], ["a file that is none", { pathname: null }],
    ["a file of another store", { pathname: path(1, { folder: "f".repeat(32) }) }], ["a file that is not one of the vault's", { pathname: "x" }],
    ["a file under a name of no letters", { pathname: path(1, { name: "" }) }], ["a file's name past the longest", { pathname: path(1, { name: "n".repeat(121) }) }], ["a file's name with a space", { pathname: path(1, { name: "a b.mp4" }) }],
    ["a file under nothing", { pathname: path(1, { owner: "" }) }], ["a file under an id past the longest", { pathname: path(1, { owner: "o".repeat(41) }) }], ["a file under an id with a dot", { pathname: path(1, { owner: ".." }) }],
  ];
  const LONGEST = { pathname: path(1, { owner: "o".repeat(40), name: "n".repeat(120) }) };
  const [first, second] = [await uploads(1), await uploads(2)];
  const cases: [string, string | null, boolean, string[], number][] = [
    ["theirs go, and a row with no file yet stays", JSON.stringify([file(1), row(2), file(3), file(4)]), false, await uploads(1, 4), 2],
    ["all of them", JSON.stringify([file(1), file(2)]), false, await uploads(2, 1), 2],
    ["a row with no file yet stays, though its id is theirs", JSON.stringify([file(1), row(2)]), false, await uploads(2), 0],
    ["a row of another file stays, though its id and its session are theirs", JSON.stringify([file(1, { pathname: path(5) })]), false, await uploads(1), 0],
    ["a row of the file under another id stays", JSON.stringify([file(1, { id: row(7).id })]), false, await uploads(1), 0],
    ["a row of the file under another session stays", JSON.stringify([file(1, { uploadId: session(2) })]), false, await uploads(1), 0],
    ["a session of few letters", JSON.stringify([file(1, { uploadId: "s" })]), false, await told([read(1, { uploadId: "s" })]), 1],
    ["what is no file of the vault's names no row", JSON.stringify([file(1), row(2)]), false, await told([read(1, { pathname: "x" }), read(1, { pathname: "" })]), 0],
    ["a path at its longest", JSON.stringify([file(1, LONGEST), file(2)]), false, await told([read(1, LONGEST)]), 1],
    ["none of them there", JSON.stringify([file(1), row(2)]), false, await uploads(3), 0],
    ["an empty list", "[]", false, await uploads(3), 0],
    ["no list", null, false, await uploads(3), 0],
    ["the lock is held", JSON.stringify([file(1)]), true, await uploads(1), -1],
    ["not a list", "not a list", false, await uploads(1), -2],
    ["not a list, but an object", "{}", false, await uploads(1), -2],
    ["a row that is none", "[null]", false, await uploads(1), -2],
    ["the most rows", JSON.stringify(Array.from({ length: 64 }, (_, n) => file(n))), false, await uploads(1), 1],
    ["more rows than the most", JSON.stringify(Array.from({ length: 65 }, (_, n) => file(n))), false, await uploads(1), -2],
    ["the largest numbers kept as they are", JSON.stringify([file(1), row(2, { bytes: 99_999_999_999_999, at: 0 })]), false, await uploads(1), 1],
    ...unread.flatMap(([what, more]): [string, string, boolean, string[], number][] => [
      [`a row of theirs with ${what}`, JSON.stringify([file(1, more), file(2)]), false, first, -2],
      [`another's row with ${what}, after theirs`, JSON.stringify([file(2), file(1, more)]), false, second, -2],
    ]),
    ["two rows of one id", JSON.stringify([file(1), file(2, { id: file(1).id })]), false, await uploads(1), -2],
    ["one file on two rows, of two sessions", JSON.stringify([file(1), file(2, { pathname: path(1) })]), false, await uploads(1), -2],
  ];
  /** What is on the list for the files of rows 2 and 5: the list, and the answer. */
  const lists: [string, string | null, unknown][] = [
    ["its row, after others", JSON.stringify([row(1), file(3), file(2), file(4)]), [[1, row(2).id, file(2).uploadId]]],
    ["both, in the list's order", JSON.stringify([file(5), file(3), file(2)]), [[2, row(5).id, file(5).uploadId], [1, row(2).id, file(2).uploadId]]],
    ["the longest list, its row the last", JSON.stringify([...Array.from({ length: 63 }, (_, n) => file(n + 10)), file(2)]), [[1, row(2).id, file(2).uploadId]]],
    ["rows of others", JSON.stringify([file(1), row(2)]), []],
    ["an empty list", "[]", []],
    ["no list", null, []],
    ["not a list", "not a list", -2],
    ["an object", "{}", -2],
    ["a row that is none, before it", JSON.stringify([5, file(2)]), -2],
    ["a row that is none, after it", JSON.stringify([file(2), 5]), -2],
    ["more rows than the most", JSON.stringify([...Array.from({ length: 64 }, (_, n) => file(n + 10)), file(2)]), -2],
    ["two rows of one id", JSON.stringify([file(2), file(1, { id: file(2).id })]), -2],
    ["the file on two rows, of two sessions", JSON.stringify([file(2), file(1, { pathname: path(2) })]), -2],
    ...unread.flatMap(([what, more]): [string, string, unknown][] => [
      [`its row with ${what}`, JSON.stringify([file(2, more)]), -2],
      [`another's row with ${what}, after its own`, JSON.stringify([file(2), file(1, more)]), -2],
    ]),
  ];
  const server = process.env.REDIS_ARITY_SERVER;
  if (!server) console.log("not run here: the scripts on a real Redis (REDIS_ARITY_SERVER names no server)");
  const worlds: [string, (command: (string | number)[]) => Promise<unknown>][] = [["the stand-in", async (command) => (await send([command]))[0]]];
  const real = server ? await realRedis(server) : null;
  if (real) worlds.push(["Redis", real.run]);
  /** What a script answers, and how many calls it made: what Redis itself says ran, the EVAL and the reset aside; the stand-in counts its own. */
  const counted = async (run: (typeof worlds)[number][1], command: (string | number)[]): Promise<[unknown, number]> => {
    const onRedis = run !== worlds[0][1];
    const calls = redis.scriptCalls;
    if (onRedis) await run(["CONFIG", "RESETSTAT"]);
    const answer = await run(command);
    return [answer, onRedis
      ? [...String(await run(["INFO", "commandstats"])).matchAll(/cmdstat_(\w+)(?:\|\w+)?:calls=(\d+)/g)].reduce((all, [, name, n]) => all + (["eval", "config"].includes(name) ? 0 : Number(n)), 0)
      : redis.scriptCalls - calls];
  };
  try {
    for (const [name, run] of worlds) {
      for (const [what, before, said] of lists) {
        const list = `held:${FOLDER}`;
        await run(["DEL", list]);
        if (before !== null) await run(["SET", list, before]);
        const [answer, ran] = await counted(run, ["EVAL", heldBy, 1, list, path(2), path(5)]);
        is(`${name}: the sessions of two files, ${what}, in one call in the script`, [answer, await run(["GET", list]), ran], [said, before, 1]);
      }
      for (const [what, before, locked, theirs, said] of cases) {
        const give = `give:${FOLDER}`;
        await run(["DEL", give, "give:lock"]);
        if (before !== null) await run(["SET", give, before]);
        if (locked) await run(["SET", "give:lock", "somebody"]);
        const [answer, ran] = await counted(run, ["EVAL", script, 2, give, "give:lock", ...theirs]);
        is(`${name}: ${what}: every call in the script is counted`, ran, locked ? 1 : said > 0 ? 3 : 2);
        const after = await run(["GET", give]);
        const goes = (one: HeldUpload) => theirs.some((word) => ["id", "pathname", "uploadId"].every((what) => named.get(word)?.[what as keyof HeldUpload] === one[what as keyof HeldUpload]));
        const kept = said > 0 ? (JSON.parse(before!) as HeldUpload[]).filter((one) => !goes(one)) : null;
        // Lua writes a row's fields in an order of its own.
        const fields = (rows: object[]) => rows.map((one) => Object.entries(one).sort());
        is(`${name}: ${what}`, [answer, kept ? fields(JSON.parse(String(after))) : after], [said, kept ? fields(kept) : before]);
      }
    }
  } finally { await real?.stop(); }
}

main().then(done);
