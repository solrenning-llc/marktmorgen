/**
 * What the erasure of a person's files sent for review costs in Redis with the REAL cancel of each open upload
 * (lib/vault-storage.ts, on a stand-in of R2): every command sent and every one inside a script, as Upstash bills them,
 * against what lib/erasure-rules.ts counts for it (ERASE_SUBMISSIONS). The worst person is the one with the most
 * uploads open, each in a lesson of its own, in a store whose list of uploads under way is as long as it may be
 * (#5837, #5859).
 */
import { VAULT_STEPS, type DoorSteps, forgetSubmissionsPerson, openSubmissionDoor } from "@/lib/submission-store";
import { takeDataCommands } from "@/lib/store-data";
import { MAX_SUBMISSIONS_PER_PERSON } from "@/lib/submission-rules";
import { openReservedVault } from "@/lib/vault-storage";
import { ERASE_SUBMISSIONS } from "@/lib/erasure-rules";
import type { DataStore } from "@/lib/store-data";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const MiB = 1024 * 1024;
const FOLDER = "0123456789abcdef0123456789abcdef";
const PENDING = `nl:storage:pending:${FOLDER}`;
/** The most uploads under way that one store's list holds (lib/storage-reservations.ts). */
const MOST_PENDING = 64;
/** What one change of that list may wait for its lock (lib/storage-reservations.ts), and the tries in it (takeLock). */
const LOCK_WAIT_MS = 5_000;
const LOCK_TRIES = 4 + Math.ceil((LOCK_WAIT_MS - (20 + 40 + 80 + 160)) / 250) + 1;
/** What each script sent runs inside itself, which Upstash bills too: read here from its name, the most it can be. */
const INSIDE: [string, number][] = [
  ["-- marktmorgen:release:v1", 2], // GET, DEL
  ["-- marktmorgen:fenced-set:v1", 2], // GET, SET
  ["-- marktmorgen:store-data", takeDataCommands(MAX_SUBMISSIONS_PER_PERSON) - 1],
];
const COURSE = "course0001ab";
const WHO = "a".repeat(32);
const SHOP = { sid: "submission-vault-0", statsId: "c".repeat(32), tier: "creator" as const, subscriptionActive: true, subscriptionId: "sub_x", trialEnds: 0, planEndedAt: "" } satisfies DataStore & Record<string, unknown>;
const FENCE = { live: "nl:store:id:submission-vault-0", erasing: "nl:closed:erasing", field: "store-field", statsId: "", ref: "store@example.test" };

Object.assign(process.env, { R2_ACCOUNT_ID: "0123456789abcdef0123456789abcdef", R2_ACCESS_KEY_ID: "a-stand-in-access-key-id", R2_SECRET_ACCESS_KEY: "a-stand-in-secret-access-key-for-tests-only", R2_BUCKET: "sold-files" });
/** The longest session id of R2 that an upload's record is read with (lib/vault.ts UPLOAD_ID). */
const LONGEST_SESSION = 1_024;
let sessions = 0;
/** The cancels asked of R2, and which of them it refuses (0: none). */
let asked = 0, refuses = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (init?.method === "POST" && url.searchParams.has("uploads")) {
    sessions += 1;
    return new Response(`<InitiateMultipartUploadResult><UploadId>${String(sessions).padStart(LONGEST_SESSION, "s")}</UploadId></InitiateMultipartUploadResult>`, { status: 200 });
  }
  if (init?.method === "DELETE") { asked += 1; return new Response(null, { status: asked === refuses ? 503 : 204 }); }
  throw new Error(`unexpected request ${init?.method} ${url.pathname}`);
}) as typeof fetch;

const steps: DoorSteps = {
  ...VAULT_STEPS,
  reserveStoreUpload: async () => true,
  reserveUploadControl: async () => true,
  openReservedVault: (input, limit, _measure, admit) => openReservedVault(input, limit, async () => ({ available: true, full: false, brake: 5 * 1024 * MiB, left: 5 * 1024 * MiB, bytes: 0 }), admit),
};

const pending = async () => JSON.parse(String((await redis.pipeline([["GET", PENDING]]))[0] ?? "[]")) as { pathname?: string }[];

async function main(): Promise<void> {
  part("A person with every upload open, each in its own lesson, in a store whose list of uploads is full");
  await redis.pipeline([["SET", FENCE.live, FENCE.ref]]);
  const open = async (i: number) => {
    const opened = await openSubmissionDoor({
      store: SHOP, data: SHOP, listId: "list_submission_vault", fence: FENCE, folder: FOLDER, courseId: COURSE, lessonId: `lesson${String(i).padStart(4, "0")}ab`,
      who: WHO, email: "ana@example.com", setup: { instruction: "Send your form check.", kinds: ["video"], maxBytes: 200 * MiB, keepDays: 30 },
      file: { bytes: 5 * MiB, type: "video/mp4", name: "form.mp4", limitBytes: 5 * 1024 * MiB }, nowSeconds: Math.floor(Date.now() / 1000),
    } as Parameters<typeof openSubmissionDoor>[0], steps);
    if (!opened.ok) throw new Error(`open refused: ${opened.reason}`);
  };
  for (let i = 0; i < MAX_SUBMISSIONS_PER_PERSON; i += 1) await open(i);
  for (let i = MAX_SUBMISSIONS_PER_PERSON; i < MOST_PENDING; i += 1) {
    const other = await openReservedVault({ folder: FOLDER, ownerId: "product01", name: "form.mp4", bytes: 5 * MiB, type: "video/mp4" }, 5 * 1024 * MiB, async () => ({ available: true, full: false, brake: 5 * 1024 * MiB, left: 5 * 1024 * MiB, bytes: 0 }), async () => true);
    if (!other.ok) throw new Error(`open refused: ${other.reason}`);
  }
  is("control: every upload of theirs holds its bytes, among the most a store may have under way", (await pending()).length, MOST_PENDING);

  const send = redis.pipeline.bind(redis);
  let sent = 0, inside = 0, locks = 0, bytes = 0;
  redis.pipeline = (async (list: (string | number)[][]) => {
    const reply = await send(list);
    sent += list.length;
    bytes += JSON.stringify(list).length + JSON.stringify(reply).length;
    for (const command of list) {
      if (command[0] === "SET" && command[1] === `${PENDING}:lock`) locks += 1;
      if (command[0] !== "EVAL") continue;
      const script = INSIDE.find(([name]) => String(command[1]).startsWith(name));
      if (!script) throw new Error(`a script this test does not price: ${String(command[1]).slice(0, 60)}`);
      inside += script[1];
    }
    return reply;
  }) as typeof redis.pipeline;
  const files: string[] = [];
  try { await forgetSubmissionsPerson(FOLDER, WHO, files, steps, SHOP); } finally { redis.pipeline = send; }
  // Each time the lock is taken it may wait its whole time, with every try sent and billed.
  const billed = sent + inside + locks * (LOCK_TRIES - 1);
  if (process.env.SHOW) console.error({ sent, inside, locks, billed, bytes, rows: JSON.stringify(await pending()).length });
  is("every file of theirs is handed to the erasure", files.length, MAX_SUBMISSIONS_PER_PERSON);
  is("the store's list of uploads is changed once for all of them", locks, 1);
  is("and every byte they held is given back, nobody else's", (await pending()).length, MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON);
  is(`it bills no more commands than it counts (${billed} of ${ERASE_SUBMISSIONS[0]})`, billed <= ERASE_SUBMISSIONS[0], true);
  is(`nor moves more bytes (${bytes} of ${ERASE_SUBMISSIONS[1]})`, bytes <= ERASE_SUBMISSIONS[1], true);

  part("One upload the provider does not give up");
  for (let i = 0; i < 3; i += 1) await open(i);
  asked = 0;
  refuses = 2;
  const said = await forgetSubmissionsPerson(FOLDER, WHO, [], steps, SHOP).then(() => "done", (error: Error) => error.message);
  is("the erasure says it is not finished", said, "a submission upload could not be given up");
  is("the bytes of the one given up before it are given back, those of the other two still held", (await pending()).length, MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON + 2);
  refuses = 0;
  await forgetSubmissionsPerson(FOLDER, WHO, [], steps, SHOP);
  is("and pressing again gives back the rest", (await pending()).length, MOST_PENDING - MAX_SUBMISSIONS_PER_PERSON);
}

main().then(done);
