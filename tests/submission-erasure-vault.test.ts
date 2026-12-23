/**
 * What the erasure of a person's files sent for review costs in Redis with the REAL cancel of each open upload
 * (lib/vault-storage.ts, on a stand-in of R2): every command sent and every one inside a script, as Upstash bills them,
 * against what lib/erasure-rules.ts counts for it (ERASE_SUBMISSIONS). The worst person is the one with the most
 * uploads open, each in a lesson of its own, in a store whose list of uploads under way is as long as it may be, with
 * every name, address and id at its longest (#5837, #5859).
 */
import { VAULT_STEPS, type DoorSteps, openSubmissionDoor } from "@/lib/submission-store";
import { ERASERS } from "@/lib/person-erasure";
import { storeFolder, storeRef } from "@/lib/store";
import { storeLiveFence } from "@/lib/store-live-cache";
import type { StoreLiveFence } from "@/lib/live-fence";
import { UPLOAD_SECONDS } from "@/lib/vault-rules";
import { takeDataCommands } from "@/lib/store-data";
import { MAX_SUBMISSIONS_PER_PERSON, MAX_SUBMISSION_BYTES } from "@/lib/submission-rules";
import { MAX_EMAIL_LENGTH } from "@/lib/auth";
import { openReservedVault } from "@/lib/vault-storage";
import { ERASE_SUBMISSIONS } from "@/lib/erasure-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const GiB = 1024 * 1024 * 1024;
/** The most uploads under way that one store's list holds (lib/storage-reservations.ts). */
const MOST_PENDING = 64;
/** What one change of that list may wait for its lock (lib/storage-reservations.ts), and the tries in it (takeLock). */
const LOCK_WAIT_MS = 5_000;
const LOCK_TRIES = 4 + Math.ceil((LOCK_WAIT_MS - (20 + 40 + 80 + 160)) / 250) + 1;
/** What each script sent runs inside itself, which Upstash bills too: read here from its name, the most it can be. */
const INSIDE: [string, number][] = [
  ["-- marktmorgen:release:v1", 2], // GET, DEL
  ["-- marktmorgen:fenced-set-kept:v1", 2], // GET, SET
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
/** The cancels asked of R2, and which of them it refuses (0: none). */
let asked = 0, refuses = 0;
/** What happens while a cancel is at R2. */
let atDelete = async () => {};
/** The sessions R2 no longer has, the files it keeps, and what it answers when asked for a file (0: whether it is there). */
const over = new Set<string>(), kept = new Set<string>();
let answers = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (init?.method === "POST" && url.searchParams.has("uploads")) {
    sessions += 1;
    return new Response(`<InitiateMultipartUploadResult><UploadId>${String(sessions).padStart(LONGEST_SESSION, "s")}</UploadId></InitiateMultipartUploadResult>`, { status: 200 });
  }
  if (init?.method === "DELETE") {
    asked += 1;
    await atDelete();
    if (asked === refuses) return new Response(null, { status: 503 });
    const session = url.searchParams.get("uploadId")!;
    const status = over.has(session) ? 404 : 204;
    over.add(session);
    return new Response(null, { status });
  }
  if (init?.method === "HEAD") return new Response(null, { status: answers || (kept.has(decodeURIComponent(url.pathname)) ? 200 : 404), headers: { "content-length": "5" } });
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
const pending = async () => JSON.parse(String((await redis.pipeline([["GET", PENDING]]))[0] ?? "[]")) as { pathname?: string; uploadId?: string }[];
/** The uploads of this person that still hold their bytes, by the paths that name their files. */
const theirs = async () => (await pending()).filter((row) => row.pathname?.includes("/sub_")).map((row) => row.pathname!);
const idOf = (pathname: string) => /\/sub_([0-9a-f]{32})\//.exec(pathname)![1];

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
  let sent = 0, inside = 0, locks = 0, moved = 0, waits = 0, script = "";
  redis.pipeline = (async (list: (string | number)[][]) => {
    const reply = await send(list);
    sent += list.length;
    moved += size(list) + size(reply);
    for (const command of list) {
      if (command[0] === "SET" && command[1] === `${PENDING}:lock`) { locks += 1; waits += (LOCK_TRIES - 1) * (size(list) + size([null])); }
      if (command[0] !== "EVAL") continue;
      const priced = INSIDE.find(([name]) => String(command[1]).startsWith(name));
      if (!priced) throw new Error(`a script this test does not price: ${String(command[1]).slice(0, 60)}`);
      inside += priced[1];
      if (priced[0].includes("fenced-set-kept")) script = String(command[1]);
    }
    return reply;
  }) as typeof redis.pipeline;
  const files: string[] = [];
  try { await forget(files); } finally { redis.pipeline = send; }
  // Each time the lock is taken it may wait its whole time, with every try sent and billed.
  const billed = sent + inside + locks * (LOCK_TRIES - 1);
  const all = moved + waits;
  if (process.env.SHOW) console.error({ sent, inside, locks, billed, moved, waits });
  is("every file of theirs is handed to the erasure", files.length, MAX_SUBMISSIONS_PER_PERSON);
  is("the store's list of uploads is changed once for all of them", locks, 1);
  is("and every byte they held is given back, nobody else's", (await pending()).length, MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON);
  is(`it bills no more commands than it counts (${billed} of ${ERASE_SUBMISSIONS[0]})`, billed <= ERASE_SUBMISSIONS[0], true);
  is(`nor moves more bytes (${all} of ${ERASE_SUBMISSIONS[1]})`, all <= ERASE_SUBMISSIONS[1], true);

  // This Redis runs a stand-in of the script, by its name (lib/redis-memory.ts): what the script itself says is held here.
  is("the script that gives them back writes over a list that is there, never a new one", script.split("\n").slice(1), [
    'if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end',
    'if redis.call("SET", KEYS[2], ARGV[2], "XX") then return 1 end',
    "return -1",
  ]);

  part("One upload the provider does not give up");
  for (let i = 0; i < 3; i += 1) await open(i);
  asked = 0;
  refuses = 2;
  const said = await outcome();
  is("the erasure says it is not finished", said, "a submission upload could not be given up");
  is("the bytes of the one given up before it are given back, those of the other two still held", (await pending()).length, MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON + 2);
  refuses = 0;
  await forget();
  is("and pressing again gives back the rest", (await pending()).length, MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON);

  part("The bytes of the uploads given up could not be given back");
  for (let i = 0; i < 3; i += 1) await open(i);
  let failing = true;
  redis.pipeline = (async (list: (string | number)[][]) => {
    if (failing && list.some((command) => command[0] === "EVAL" && String(command[1]).startsWith("-- marktmorgen:fenced-set-kept:"))) throw new Error("connection reset");
    return send(list);
  }) as typeof redis.pipeline;
  try {
    is("the erasure says it is not finished, each time it is pressed", [await outcome(), await outcome()], ["connection reset", "connection reset"]);
    is("with their bytes, and the names of their files, still on the list", (await theirs()).length, 3);
  } finally { failing = false; redis.pipeline = send; }
  // Later than anything an upload's own records keep, the cancel written down among them.
  const now = Date.now;
  Date.now = () => now() + (UPLOAD_SECONDS + 60) * 1000;
  try {
    answers = 503;
    is("pressed again a day later while the provider cannot say that they are over, it is still not finished", await outcome(), "the storage of an upload could not be given back");
    is("and gives nothing back", (await theirs()).length, 3);
    answers = 0;
    is("pressed again once the provider says it, it finishes", await outcome(), "done");
  } finally { Date.now = now; }
  is("and nothing of theirs is left on the list", await theirs(), []);

  part("Uploads whose door is gone, with their bytes still held");
  await open(0);
  await open(1);
  const [mine, sent2] = await theirs();
  await send([["DEL", `nl:sub:door:${FOLDER}:${idOf(mine)}`, `nl:sub:door:${FOLDER}:${idOf(sent2)}`]]);
  // The second one was sent whole and its record written, but giving its bytes back failed (lib/vault-storage.ts release).
  await send([["SET", `nl:sub:rec:${FOLDER}:${idOf(sent2)}`, "{}"]]);
  over.add((await pending()).find((row) => row.pathname === sent2)!.uploadId!);
  kept.add(`/sold-files/${sent2}`);
  const handed: string[] = [];
  asked = 0;
  await forget(handed);
  is("both files are handed to the erasure, and both give their bytes back", [handed.sort(), await theirs()], [[mine, sent2].sort(), []]);
  is("each once the provider was asked about its session", asked, 2);

  part("The store's account moves to another address while the uploads are given up");
  for (let i = 0; i < 3; i += 1) await open(i);
  atDelete = async () => void (await send([["SET", FENCE.live, "moved@example.com"]]));
  is("the person's erasure finishes", await outcome(), "done");
  is("and nothing of theirs is left on the list", await theirs(), []);
  await send([["SET", FENCE.live, FENCE.ref]]);
  atDelete = async () => {};

  part("The store itself is erased while the uploads are given up");
  for (let i = 0; i < 3; i += 1) await open(i);
  const taken = asked;
  atDelete = async () => { if (asked === taken + 3) await send([["DEL", PENDING], ["DEL", FENCE.live]]); };
  is("the person's erasure still finishes", await outcome(), "done");
  is("and writes no list back for the store that is gone", (await send([["GET", PENDING]]))[0], null);
}

main().then(done);
