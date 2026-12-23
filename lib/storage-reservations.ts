import { createHash } from "node:crypto";
import { readVaultPath } from "@/lib/vault-rules";
import { redisPipeline } from "@/lib/redis";
import { withCutoff } from "@/lib/fetch-timeout";
import { takeLock, type Held } from "@/lib/redis-lock";
import type { StoreLiveFence } from "@/lib/live-fence";

export type StorageReservation = { id: string; bytes: number; at: number; pathname?: string; uploadId?: string };
const key = (folder: string) => {
  if (!/^[a-f0-9]{32}$/.test(folder)) throw new Error("storage_folder");
  return "nl:storage:pending:" + folder;
};
// The same two atomic steps as lib/redis-lock.ts's release and fenced set, under their names, so the repository's
// in-memory Redis (lib/redis-memory.ts) runs them as Upstash does for every caller's tests.
const RELEASE = '-- marktmorgen:release:v1\nif redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) else return 0 end';
const WRITE = '-- marktmorgen:fenced-set:v1\nif redis.call("GET", KEYS[1]) == ARGV[1] then redis.call("SET", KEYS[2], ARGV[2]) return 1 else return 0 end';
/**
 * The same write, also fenced on the store (lib/live-fence.ts): while its live key is there and its erasing mark is
 * absent, read in the same step. An open whose provider answers after the store's erasure began writes no row back
 * (Codex L-20261120-0141): -1, and nothing is written. A store with an id (ARGV[4] "") is live only while its id key
 * holds ARGV[5], its own ref, as SET_IF_STORE_LIVE v3: after moveAccount the key holds the new ref (Claude 2 on #4937,
 * 7058724674). A store from before ids (ARGV[4] its statsId) is live only while its owner's record still carries that statsId, as SET_IF_STORE_LIVE v3: its owner's
 * next store under the same key never lets the erased store's row back in (Codex X8 on #4951, X5 on #4942; Claude 2 on
 * #4937). A record that does not parse is unknown: -2, and nothing is written.
 */
const WRITE_LIVE = `-- marktmorgen:fenced-set-live:v3
if redis.call("GET", KEYS[1]) ~= ARGV[1] then return 0 end
if redis.call("HGET", KEYS[4], ARGV[3]) then return -1 end
if ARGV[4] == "" then
  if redis.call("GET", KEYS[3]) ~= ARGV[5] then return -1 end
else
  local raw = redis.call("GET", KEYS[3])
  if not raw then return -1 end
  local ok, record = pcall(cjson.decode, raw)
  if not ok or type(record) ~= "table" then return -2 end
  if record["statsId"] ~= ARGV[4] then return -1 end
end
redis.call("SET", KEYS[2], ARGV[2])
return 1`;
/** What a fenced write adds to an unfenced one: HGET and one GET (the id key or the owner's record) (lib/spend-cost-table.ts UPLOAD_OPEN_FENCE_EXTRA_COMMANDS). */
export const STORAGE_FENCE_EXTRA_COMMANDS = 2;

function decode(raw: unknown): StorageReservation[] {
  if (raw === null) return [];
  let rows: unknown;
  try { if (typeof raw !== "string") throw new Error(); rows = JSON.parse(raw); }
  catch { throw new Error("storage_unknown"); }
  if (!Array.isArray(rows) || rows.length > 64) throw new Error("storage_unknown");
  const ids = new Set<string>();
  for (const row of rows) {
    if (!row || !/^[a-f0-9]{32}$/.test(row.id) || ids.has(row.id) ||
      !Number.isSafeInteger(row.bytes) || row.bytes <= 0 ||
      !Number.isSafeInteger(row.at) || row.at < 0 ||
      (row.pathname !== undefined && (typeof row.pathname !== "string" || !row.pathname)) ||
      (row.uploadId !== undefined && (typeof row.uploadId !== "string" || !row.uploadId)) ||
      ((row.pathname === undefined) !== (row.uploadId === undefined))) throw new Error("storage_unknown");
    ids.add(row.id);
  }
  return rows;
}

async function change<T>(folder: string, work: (rows: StorageReservation[]) => Promise<T>, fence?: StoreLiveFence): Promise<T> {
  const record = key(folder);
  // A store from before ids with no statsId cannot be told from its owner's next store: nothing is known, nothing written.
  if (fence && fence.statsId === null) throw new Error("storage_unknown");
  const held: Held = await takeLock(record + ":lock", 120, 5000);
  try {
    const [raw] = await redisPipeline([["GET", record]]);
    const rows = decode(raw);
    if (rows.some(row => row.pathname !== undefined && readVaultPath(row.pathname)?.folder !== folder)) throw new Error("storage_unknown");
    const result = await work(rows);
    // No GET/SET fallback: a lost lease must never overwrite another admission.
    const [written] = await redisPipeline([fence
      ? ["EVAL", WRITE_LIVE, 4, held.key, record, fence.live, fence.erasing, held.token, JSON.stringify(rows), fence.field, fence.statsId ?? "", fence.ref]
      : ["EVAL", WRITE, 2, held.key, record, held.token, JSON.stringify(rows)]]);
    if (written === -1 && fence) throw new Error("storage_store_gone");
    if (written === -2 && fence) throw new Error("storage_unknown");
    if (written !== 1) throw new Error("storage_lease_lost");
    return result;
  } finally {
    await redisPipeline([["EVAL", RELEASE, 1, held.key, held.token]]).catch(() => undefined);
  }
}

/** Measures complete objects while holding the same lease used for pending uploads.
 * Pending bytes never expire automatically: the provider must first acknowledge retirement.
 */
export async function reserveStorage(folder: string, bytes: number, limit: number, measure: () => Promise<number>, fence?: StoreLiveFence): Promise<StorageReservation> {
  if (!Number.isSafeInteger(bytes) || bytes <= 0 || !Number.isSafeInteger(limit) || limit < 0) throw new Error("storage_invalid");
  return change(folder, async rows => {
    if (rows.length >= 64) throw new Error("storage_busy");
    const used = await measure();
    if (!Number.isSafeInteger(used) || used < 0) throw new Error("storage_unknown");
    let total = used;
    for (const row of rows) {
      total += row.bytes;
      if (!Number.isSafeInteger(total)) throw new Error("storage_unknown");
    }
    if (bytes > limit - total) throw new Error(bytes <= limit - used ? "storage_pending" : "storage_limit");
    const entry = { id: crypto.randomUUID().replaceAll("-", ""), bytes, at: Date.now() };
    rows.push(entry);
    return entry;
  }, fence);
}

export async function bindStorage(folder: string, id: string, pathname: string, uploadId: string, fence?: StoreLiveFence): Promise<void> {
  if (readVaultPath(pathname)?.folder !== folder || !uploadId) throw new Error("storage_invalid");
  await change(folder, async rows => {
    const row = rows.find(row => row.id === id);
    if (!row || row.pathname !== undefined) throw new Error("storage_reservation_missing");
    row.pathname = pathname;
    row.uploadId = uploadId;
  }, fence);
}

/** Call only after completion or confirmed provider cancellation. */
export async function releaseStorage(folder: string, id: string, fence?: StoreLiveFence): Promise<void> {
  await change(folder, async rows => {
    const index = rows.findIndex(row => row.id === id);
    if (index >= 0) rows.splice(index, 1);
  }, fence);
}

/** An upload whose bytes are given back: its file, and the reservation and the session that were its own. */
export type HeldUpload = { pathname: string; id: string; uploadId: string };

/**
 * Reads the store's list (KEYS[1], as Redis keeps it in raw) whole into rows, or answers -2: every row is held to what
 * decode and change hold it to (its id, its own; its bytes and its time, here below 10^14 too, the most digits that cjson
 * writes back as they were; its file, of this store's folder and as readVaultPath of lib/vault-rules.ts reads one, with
 * its session, or neither), and no file is on two rows.
 */
const WHOLE_LIST = `local ok, rows = pcall(cjson.decode, raw)
if not ok or string.sub(raw, 1, 1) ~= "[" or #rows > 64 then return -2 end
local ids, files = {}, {}
local hex = string.rep("[0-9a-f]", 16)
local whose = "^vault/" .. string.sub(KEYS[1], -32) .. "/([A-Za-z0-9_%-]+)/" .. hex .. "%-([A-Za-z0-9%._%-]+)$"
local function count(n, least) return type(n) == "number" and n >= least and n < 100000000000000 and n % 1 == 0 end
for i = 1, #rows do
  local row = rows[i]
  if type(row) ~= "table" then return -2 end
  local id, file, session = row["id"], row["pathname"], row["uploadId"]
  if type(id) ~= "string" or not string.find(id, "^" .. hex .. hex .. "$") or ids[id] or not count(row["bytes"], 1) or not count(row["at"], 0) then return -2 end
  ids[id] = true
  if file ~= nil or session ~= nil then
    if type(file) ~= "string" or files[file] or type(session) ~= "string" or session == "" then return -2 end
    local owner, name = string.match(file, whose)
    if not owner or #owner > 40 or #name > 120 then return -2 end
    files[file] = true
  end
end`;

/**
 * The rows of these files (ARGV) on the store's list: of each, which of them it is for (1 is the first), its reservation's
 * id and its session at the provider. {} when none is for them, and -2 for a list that does not read whole (WHOLE_LIST), as
 * a row that lost its file may be one of theirs. Read inside Redis, so that not the whole list travels for a few rows.
 */
const HELD_BY = `-- marktmorgen:storage-held-by:v2
local raw = redis.call("GET", KEYS[1])
if not raw then return {} end
${WHOLE_LIST}
local asked, held = {}, {}
for i = 1, #ARGV do asked[ARGV[i]] = i end
for i = 1, #rows do
  local n = asked[rows[i]["pathname"]]
  if n then held[#held + 1] = {n, rows[i]["id"], rows[i]["uploadId"]} end
end
return held`;

/** What the store's list still holds for these files, each at most once; none only when Redis says that nothing is. */
export async function storageHeldBy(folder: string, pathnames: readonly string[]): Promise<HeldUpload[]> {
  const [said] = await redisPipeline([["EVAL", HELD_BY, 1, key(folder), ...pathnames]]);
  if (!Array.isArray(said)) throw new Error("storage_unknown");
  return said.map((row: unknown) => {
    const [n, id, uploadId] = Array.isArray(row) && row.length === 3 ? (row as unknown[]) : [];
    const pathname = typeof n === "number" ? pathnames[n - 1] : undefined;
    if (!pathname || typeof id !== "string" || !/^[a-f0-9]{32}$/.test(id) || typeof uploadId !== "string" || !uploadId) throw new Error("storage_unknown");
    return { pathname, id, uploadId };
  });
}

/**
 * What GIVE_BACK is told of an upload: one short word of its reservation's id, its file and its session, for each of
 * which it would send some 300 letters more. Neither an id nor a file of the vault's has a line's end in it.
 */
const heldAs = ({ pathname, id, uploadId }: HeldUpload) => createHash("sha1").update(`${id}\n${pathname}\n${uploadId}`).digest("hex");

/**
 * The reservations of these uploads (ARGV, heldAs) taken off the store's list, in one step and with no lock of its own:
 * a row goes when it is for the upload's file, under its id and its session. One that says another file or another
 * session is not the upload's, whatever its id, and stays (#5986). While somebody holds the list's lock (KEYS[2]) it is
 * theirs to write, so -1 and nothing is read. How many went (0 when they were already gone, or the list is: a store erased
 * meanwhile is never given a list again); -2, and nothing written, for a list that does not read whole (WHOLE_LIST).
 */
const GIVE_BACK = `-- marktmorgen:storage-give-back:v3
if redis.call("EXISTS", KEYS[2]) == 1 then return -1 end
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
${WHOLE_LIST}
local theirs, kept, gone = {}, {}, 0
for i = 1, #ARGV do theirs[ARGV[i]] = true end
for i = 1, #rows do
  local row = rows[i]
  if row["pathname"] and theirs[redis.sha1hex(row["id"] .. "\\n" .. row["pathname"] .. "\\n" .. row["uploadId"])] then gone = gone + 1 else kept[#kept + 1] = row end
end
if gone > 0 then redis.call("SET", KEYS[1], gone < #rows and cjson.encode(kept) or "[]") end
return gone`;
/** How long giveStorageBack waits after its first try, and the longest it takes in all, its own requests included, in milliseconds. */
const GIVE_BACK_FIRST_MS = 60;
const GIVE_BACK_MOST_MS = 5_000;
/** The most times it may send its script in that time (each wait is twice the one before), for what it may cost. */
export const GIVE_BACK_TRIES = 1 + Math.floor(Math.log2(GIVE_BACK_MOST_MS / GIVE_BACK_FIRST_MS));

/**
 * Gives back at once what uploads of a store reserved: whatever else is on the list, of another file or session too,
 * stays. Call only after the provider confirmed each cancel, or each file is kept or gone. True when Redis says that none
 * of them is on the list any more, with how many it took off it, so no more than these are; false when it did not say so
 * in time (the lock stayed taken, or no answer could be read). The step is the same however often it is made, so a try
 * whose answer was lost is made again. The time is one end for all of it: a request still out by then is given up
 * (lib/fetch-timeout.ts withCutoff), and no try begins after it.
 */
export async function giveStorageBack(folder: string, uploads: readonly HeldUpload[]): Promise<boolean> {
  const record = key(folder);
  const end = Date.now() + GIVE_BACK_MOST_MS;
  const ask = () => withCutoff(end, () => redisPipeline([["EVAL", GIVE_BACK, 2, record, record + ":lock", ...uploads.map(heldAs)]]));
  for (let tried = 1, wait = GIVE_BACK_FIRST_MS; ; tried += 1, wait *= 2) {
    const said = await ask().then((replies) => replies[0], () => null);
    if (Number.isSafeInteger(said) && (said as number) >= 0 && (said as number) <= uploads.length) return true;
    if (said === -2 || tried === GIVE_BACK_TRIES || Date.now() + wait >= end) return false;
    await new Promise((resolve) => setTimeout(resolve, wait));
  }
}

/** Provider sessions one cleanup may ask to retire. Each ask is a DELETE and at most a HEAD,
 * each under VAULT_TIMEOUT_MS, so the asks stay well inside the 120-second lease. */
export const RETIRE_ATTEMPTS = 2;

/** Retires at most one expired session, asking the provider at most RETIRE_ATTEMPTS times.
 * Failure (a refusal or an error) retains every reserved byte. A session the provider did not retire goes to the
 * back of the line, so one that can never be retired does not block the cleanup of others.
 */
export async function retireStorage(folder: string, before: number, retire: (entry: Readonly<StorageReservation>) => Promise<boolean>, fence?: StoreLiveFence): Promise<boolean> {
  if (!Number.isSafeInteger(before) || before < 0) throw new Error("storage_invalid");
  return change(folder, async rows => {
    const refused: StorageReservation[] = [];
    let retired = false;
    for (let index = 0, asked = 0; index < rows.length;) {
      const entry = rows[index];
      if (entry.at > before) { index++; continue; }
      if (entry.pathname !== undefined) {
        if (asked >= RETIRE_ATTEMPTS) break;
        asked++;
        let done = false;
        // A provider error is a refusal (main's a61304c06d): logged, every reserved byte kept, the session moved back.
        try { done = await retire(Object.freeze({ ...entry })); }
        catch (error) { console.error("an expired upload session could not be retired", error); }
        if (!done) { refused.push(...rows.splice(index, 1)); continue; }
      }
      rows.splice(index, 1);
      retired = true;
      break;
    }
    rows.push(...refused);
    return retired;
  }, fence);
}
