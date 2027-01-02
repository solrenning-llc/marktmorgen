/**
 * Two daily sweeps read their Redis answers exactly (CX-123 rule 24).
 *
 * 1. The quiet-sales pass (app/api/cron/quiet): the stores today's walk has
 *    reached are read exactly. A list of folders is what it says (empty at the
 *    start); anything else is unknown, and the pass reads nothing on it and
 *    writes nothing. A store first visited later in the day is reached that day
 *    wherever it sorts (issue #4005). A store that cannot be read is tried
 *    again at once; if it still cannot be, it is counted as failed and said in
 *    the log, never passed over as "no store", and the stores after it are
 *    still looked at in the same pass. The next day's walk tries it again. A
 *    closed store's name leaves the day's list with the rest of its data.
 * 2. The sweep of community pictures never put in a post
 *    (lib/community-files.ts): a ZREM answered in another shape than 0 or 1
 *    may have taken the picture off the list; it is put back, so a later
 *    sweep deletes it and gives its place back, rather than leaving it kept
 *    and counted for ever; a ZREM that throws (a timeout after it was sent)
 *    is the same. A list of pictures answered in another shape is unknown,
 *    never "none to sweep", and the courses job says so in its log and
 *    answer rather than "0 swept".
 *
 * Synthetic data only; the healthy and confirmed answers work as before.
 */
import { GET as quiet } from "@/app/api/cron/quiet/route";
import { GET as courses } from "@/app/api/cron/courses/route";
import { rememberFolderOwner } from "@/lib/delivery";
import { claimHandle, storeFolder, storeForEmail, storeRef } from "@/lib/store";
import { communityFolder } from "@/lib/community-image";
import { noteCommunityUpload, picturesKept, sweepCommunityUploads, takePicturePlace } from "@/lib/community-files";
import { type Batched, walkPage } from "@/lib/closed-store-data";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
delete process.env.CRON_SECRET;
delete process.env.BLOB_READ_WRITE_TOKEN;
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

type Command = (string | number)[];
/** What the test does in place of Redis for a command it picks: a reply, or a throw. */
let inject: ((commands: Command[]) => Promise<unknown[]> | null) | null = null;
/** The commands Redis itself answered (not those the test answered or failed). */
let seen: Command[] = [];
const pipeline = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: Command[]) => {
  const instead = inject?.(commands);
  if (instead) return instead;
  seen.push(...commands);
  return pipeline(commands);
}) as typeof redis.pipeline;

const MALFORMED: [string, () => unknown[]][] = [
  ["no reply at all", () => []],
  ["undefined", () => [undefined]],
  ["QUEUED", () => ["QUEUED"]],
  ["two replies", () => [0, 0]],
];

async function quietPass(): Promise<void> {
  const month = new Date().toISOString().slice(0, 7);
  const stores: { email: string; folder: string; ownerKey: string }[] = [];
  for (const handle of ["alder", "birch", "cedar"]) {
    const email = `${handle}@example.com`;
    await claimHandle(email, handle, handle, "");
    const store = (await storeForEmail(email))!;
    const folder = await storeFolder(storeRef(store));
    await rememberFolderOwner(folder, email);
    await pipeline([["SADD", `nl:traffic:folders:${month}`, folder]]);
    // The key the store's record is read from, as storeForEmail asks for it.
    seen = [];
    await storeForEmail(email);
    const ownerKey = String(seen.find((c) => c[0] === "GET" && String(c[1]).startsWith("nl:store:owner:"))?.[1]);
    stores.push({ email, folder, ownerKey });
  }
  stores.sort((a, b) => (a.folder < b.folder ? -1 : 1));
  const doneKey = `nl:quiet:done:${new Date().toISOString().slice(0, 10)}`;
  const run = async () => {
    seen = [];
    const response = await quiet({ headers: new Headers(), nextUrl: new URL("https://marktmorgen.com/api/cron/quiet") } as unknown as Parameters<typeof quiet>[0]).catch(() => null);
    // A store looked at is one whose record was read; one walked is kept in the day's set.
    const looked = stores.map((s, i) => (seen.some((c) => c[0] === "GET" && c[1] === s.ownerKey) ? i : -1)).filter((i) => i >= 0);
    const [members] = await pipeline([["SMEMBERS", doneKey]]);
    const walked = stores.map((s, i) => ((members as string[]).includes(s.folder) ? i : -1)).filter((i) => i >= 0);
    const body = response ? ((await response.json()) as { failed?: number }) : {};
    return { status: response?.status ?? -1, looked, walked, failed: body.failed ?? null };
  };

  part("Quiet pass: the stores today's walk has reached, read exactly");
  is("nothing kept yet: every store looked at, each kept as reached", await run(), { status: 200, looked: [0, 1, 2], walked: [0, 1, 2], failed: 0 });
  const [left] = await pipeline([["TTL", doneKey]]);
  is("and the day's set ends by itself, within two days", Number(left) > 0 && Number(left) <= 2 * 86_400, true);
  await pipeline([["DEL", doneKey], ["SADD", doneKey, stores[0].folder]]);
  is("one kept as reached: the walk goes on with the others", await run(), { status: 200, looked: [1, 2], walked: [0, 1, 2], failed: 0 });
  for (const [label, reply] of [...MALFORMED, ["a number", () => [7]], ["a list holding a number", () => [[stores[0].folder, 7]]]] as [string, () => unknown[]][]) {
    await pipeline([["DEL", doneKey], ["SADD", doneKey, stores[0].folder]]);
    inject = (commands) => (commands.length === 1 && commands[0][0] === "SMEMBERS" && commands[0][1] === doneKey ? Promise.resolve(reply()) : null);
    is(`the stores reached answered ${label}: nothing read, nothing written`, await run(), { status: 503, looked: [], walked: [0], failed: null });
    inject = null;
  }

  part("Quiet pass: a day whose walk is done reads nothing");
  await pipeline([["SADD", doneKey, stores[1].folder, stores[2].folder]]);
  // The set's end lost right after its folders were kept: the next run sets it again, with nothing left to look at.
  await pipeline([["PERSIST", doneKey]]);
  is("(setup) the day's set has no end", (await pipeline([["TTL", doneKey]]))[0], -1);
  is("every store kept as reached: nothing read", await run(), { status: 200, looked: [], walked: [0, 1, 2], failed: 0 });
  is("and the set ends by itself again", Number((await pipeline([["TTL", doneKey]]))[0]) > 0, true);

  part("Quiet pass: a run out of time stops, and the next one goes on from there");
  await pipeline([["DEL", doneKey]]);
  const clock = Date.now;
  inject = (commands) => {
    // Reading the first store takes longer than the run may.
    if (commands.some((c) => c[0] === "GET" && c[1] === stores[0].ownerKey)) Date.now = () => clock() + 46_000;
    return null;
  };
  const cut = await run().finally(() => { Date.now = clock; inject = null; });
  is("only the stores it had time for are looked at, and kept", cut, { status: 200, looked: [0], walked: [0], failed: 0 });
  is("the next run looks at the others", await run(), { status: 200, looked: [1, 2], walked: [0, 1, 2], failed: 0 });

  part("Quiet pass: a store that cannot be read is never passed over");
  const middle = stores[1].ownerKey;
  let failures = 0;
  inject = (commands) => {
    if (failures > 0 && commands.some((c) => c[0] === "GET" && c[1] === middle)) {
      failures -= 1;
      return Promise.reject(new Error("the database did not answer"));
    }
    return null;
  };
  await pipeline([["DEL", doneKey]]);
  failures = 1;
  is("it fails once: tried again at once, and every store looked at", await run(), { status: 200, looked: [0, 1, 2], walked: [0, 1, 2], failed: 0 });
  await pipeline([["DEL", doneKey]]);
  failures = Infinity;
  const errors: string[] = [];
  const log = console.error;
  console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
  const failing = await run().finally(() => { console.error = log; });
  is("it cannot be read at all: tried twice, counted as failed, the stores after it still looked at", failing, { status: 200, looked: [0, 2], walked: [0, 1, 2], failed: 1 });
  is("and it is said in the log, by its folder", errors.some((e) => e.includes(stores[1].folder)), true);
  failures = 0;
  await pipeline([["DEL", doneKey]]);
  is("the next day's walk reads it again", await run(), { status: 200, looked: [0, 1, 2], walked: [0, 1, 2], failed: 0 });
  inject = null;

  // Issue #4005 (Codex U): a store first visited later in the day can sort anywhere in the day's list, before the
  // stores already walked too; it is still looked at that day, and the stores already looked at are not read again.
  part("Quiet pass: a store visited for the first time later in the day is looked at that day");
  const folders = `nl:traffic:folders:${month}`;
  await pipeline([["DEL", doneKey, folders], ["SADD", folders, stores[1].folder, stores[2].folder]]);
  is("the first run of the day looks at the two stores there", (await run()).looked, [1, 2]);
  await pipeline([["SADD", folders, stores[0].folder]]);
  is("a store added before them is looked at by the next run, and only it", (await run()).looked, [0]);
  is("a later run that day reads no store again", (await run()).looked, []);
}

async function pictures(): Promise<void> {
  const folder = communityFolder("d".repeat(32));
  const path = (n: number) => `community/${folder}/${String(n).padStart(16, "0")}.jpg`;
  const now = Date.now();
  const listed = async (p: string) => (await pipeline([["ZSCORE", "nl:cimg:doors", p]]))[0] !== null;

  part("Pictures: a ZREM answered in another shape never loses the picture");
  for (const [n, [label, reply]] of MALFORMED.entries()) {
    const p = path(n + 1);
    await noteCommunityUpload(p, "member", now - 2 * 86_400_000);
    await takePicturePlace(p, 50);
    const kept = await picturesKept(folder);
    // The ZREM is carried out, and its answer comes back in another shape.
    inject = (commands) => (commands.length === 1 && commands[0][0] === "ZREM" ? pipeline(commands).then(() => reply()) : null);
    const swept = await sweepCommunityUploads(now).catch(() => -1);
    inject = null;
    is(`ZREM landed, answered ${label}: the picture is listed again for a later sweep, its place still counted`, [swept, await listed(p), await picturesKept(folder)], [0, true, kept]);
    await pipeline([["ZREM", "nl:cimg:doors", p]]);
  }

  part("Pictures: a ZREM carried out and then thrown never loses the picture");
  {
    // A timeout after the command was sent: Redis took it off the list, the answer never came (C5-2902).
    const p = path(20);
    await noteCommunityUpload(p, "member", now - 2 * 86_400_000);
    await takePicturePlace(p, 50);
    const kept = await picturesKept(folder);
    inject = (commands) =>
      commands.length === 1 && commands[0][0] === "ZREM" ? pipeline(commands).then(() => Promise.reject(new Error("the database did not answer in time"))) : null;
    const swept = await sweepCommunityUploads(now).catch(() => -1);
    inject = null;
    is("ZREM landed, then threw: listed again for a later sweep, its place still counted", [swept, await listed(p), await picturesKept(folder)], [0, true, kept]);
    // This test has no file store (no blob token), so the later sweep's delete is not run here: it is found again.
    seen = [];
    await sweepCommunityUploads(now).catch(() => -1);
    is("a later sweep finds it again", seen.some((c) => c[0] === "ZREM" && c[2] === p), true);
    await pipeline([["ZREM", "nl:cimg:doors", p]]);
  }

  part("Pictures: the courses job says when the list could not be read");
  {
    inject = (commands) => (commands.length === 1 && commands[0][0] === "ZRANGEBYSCORE" ? Promise.resolve(["QUEUED"]) : null);
    const errors: string[] = [];
    const log = console.error;
    console.error = (...args: unknown[]) => { errors.push(args.map(String).join(" ")); };
    const response = await courses({ headers: new Headers(), nextUrl: new URL("https://marktmorgen.com/api/cron/courses") } as unknown as Parameters<typeof courses>[0]).finally(() => {
      console.error = log;
    });
    inject = null;
    const body = (await response.json()) as { unusedPictures?: unknown; picturesFailed?: unknown };
    is("the job answers that the pictures were not swept, never 0 swept", [body.unusedPictures, body.picturesFailed], [null, true]);
    is("and says it in the log", errors.some((e) => e.includes("community pictures")), true);
    const healthy = (await (await courses({ headers: new Headers(), nextUrl: new URL("https://marktmorgen.com/api/cron/courses") } as unknown as Parameters<typeof courses>[0])).json()) as Record<string, unknown>;
    is("healthy: the count, and no failure said", [healthy.unusedPictures, "picturesFailed" in healthy], [0, false]);
  }

  part("Pictures: the list read exactly");
  for (const [label, reply] of [...MALFORMED, ["a list holding a number", () => [[1]]]] as [string, () => unknown[]][]) {
    inject = (commands) => (commands.length === 1 && commands[0][0] === "ZRANGEBYSCORE" ? Promise.resolve(reply()) : null);
    const answer = await sweepCommunityUploads(now).then(() => "answered", () => "unknown");
    inject = null;
    is(`the list answered ${label}: unknown, never "none to sweep"`, answer, "unknown");
  }
  is("an empty list (confirmed): none to sweep", await sweepCommunityUploads(now), 0);
}

/** The day's list names stores, so the walk that removes a closed store's data (walkPage) takes that store out of it. */
async function closedStoreLeaves(): Promise<void> {
  part("Quiet sales: a closed store's name leaves the day's list, and the others stay");
  redis.clear();
  const [closed, open] = [await storeFolder("closed@example.com"), await storeFolder("open@example.com")];
  const day = `nl:quiet:done:${new Date().toISOString().slice(0, 10)}`;
  await redis.pipeline([["SADD", day, closed, open]]);
  const entry = { ref: "ref-closed", email: "", sid: "", statsId: null, name: "", handle: "closed", handles: [], marks: [closed], endedAt: 0, at: 0 } as Batched;
  await walkPage([day], new Map([[entry.ref, entry]]), { byMark: new Map([[closed, entry.ref]]), byHandle: new Map(), byRef: new Map([[entry.ref, entry.ref]]) });
  is("only the open store is named", await redis.pipeline([["SMEMBERS", day]]), [[open]]);
}

async function main(): Promise<void> {
  redis.clear();
  await quietPass();
  await closedStoreLeaves();
  await pictures();
  done();
}

void main();
