/**
 * A student's hand-in that replaces an earlier file (app/api/store/course/task/route.ts, POST; handIn in
 * lib/assignment.ts) gives that file's room back exactly once, and only once the file is gone from storage
 * (CX-123 rule 24, money audit rule 24 of Claude 6, follow-up to #3088). Two ways it did not:
 *
 * - The replaced file's delete failed: the error was only logged and its bytes were given back anyway, so a file
 *   the store still keeps was counted nowhere (storage nobody pays for).
 * - Two hand-ins of the same student on the same lesson at once each read the same earlier work, so each answered
 *   that earlier file as the one it replaced: its bytes were given back twice, and the file one of them handed in
 *   stayed in storage and in the lesson's files with no work keeping it.
 *
 * The invariant held here: the bytes counted for the store's task room are exactly the bytes of this student's files
 * still in the file store (each stand-in file weighs 1,000 bytes), and the work keeps one current file.
 *
 * Real route, Redis on tests/redis-stub.ts, files in tests/buyer-actions-blob.ts, next/headers from
 * tests/security/next-headers.ts (tests/test-config.mjs). Nothing real is reached.
 */
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import type { NextRequest } from "next/server";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { paidPeriod } from "./billing-period-fixture";
import { deleted, files, setFailDeletes } from "./buyer-actions-blob";
import { POST } from "@/app/api/store/course/task/route";
import { addProduct, claimHandle, ensureStatsId, setProductCourse, setSubscription, storeFolder, storeForEmail, storeRef, type Store } from "@/lib/store";
import { editCourse, emptyCourse, saveCourse } from "@/lib/course";
import { emailKey, mintPass, passCookieName, recordEnrollment, storeKey } from "@/lib/learn";
import { OWED_SECONDS, noteOwedBytes, noteReplacedFile, noteTaskUpload, saveTask, submissionOf, sweepTaskUploads } from "@/lib/assignment";
import { taskFolder } from "@/lib/assignment-rules";
import { CLOSING } from "@/lib/data-families";

const HOST = "marktmorgen.test";
const BUYER = "student@example.com";
const realPipeline = redis.pipeline.bind(redis);
const realFetch = globalThis.fetch;

type World = { store: Store; productId: string; courseId: string; lessonId: string; cookie: string; folder: string; room: string };

beforeEach(() => {
  redis.clear();
  redis.pipeline = realPipeline;
  files.clear();
  deleted.length = 0;
  setFailDeletes(false);
  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
});

afterEach(() => {
  redis.pipeline = realPipeline;
  setFailDeletes(false);
  globalThis.fetch = realFetch;
  answering(null);
});

/** A paying store selling one course whose lesson takes a file, a buyer enrolled in it. */
async function world(handle: string, review: boolean): Promise<World> {
  const owner = `${handle}@example.com`;
  assert.ok((await claimHandle(owner, handle, "School", "")).ok);
  await ensureStatsId(owner);
  await setSubscription(owner, { customerId: `cus_${handle}00001`, subscriptionId: `sub_${handle}00001`, active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(owner, "Writing course", "Learn to write", "49", null);
  assert.ok(made.ok);
  const productId = made.product.id;
  let course = emptyCourse();
  const added = editCourse(course, { op: "lesson-add", moduleId: course.modules[0].id, title: "Opening" });
  assert.ok(added.ok);
  course = added.course;
  const lessonId = course.modules[0].lessons[0].id;
  const withTask = editCourse(course, { op: "task", lessonId, task: { review, gate: false, file: true } });
  assert.ok(withTask.ok);
  course = withTask.course;
  assert.ok((await setProductCourse(owner, productId, { id: course.id, lessons: 1 })).ok);
  const store = (await storeForEmail(owner))!;
  await saveCourse(course, store);
  await saveTask(course.id, lessonId, { prompt: "Write your opening paragraph.", review, gate: false, file: true }, store);
  await recordEnrollment(store, BUYER, productId, Math.floor(Date.now() / 1000) - 60);
  const token = await mintPass(store, BUYER, "all");
  const folder = taskFolder(await storeFolder(storeRef(store)), course.id, lessonId, emailKey(BUYER));
  return { store, productId, courseId: course.id, lessonId, cookie: `${passCookieName(store)}=${token}`, folder, room: storeKey(store) };
}

/** What the upload route leaves behind: a fresh name in the student's folder, its door noted, the file stored. */
async function uploaded(w: World): Promise<string> {
  const path = `${w.folder}${randomBytes(16).toString("hex")}.jpg`;
  await noteTaskUpload(path);
  files.add(path);
  return path;
}

async function handIn(w: World, path: string): Promise<{ status: number; body: { ok: boolean; error?: string } }> {
  const request = new Request(`https://${HOST}/api/store/course/task`, {
    method: "POST",
    headers: { "content-type": "application/json", host: HOST, origin: `https://${HOST}`, cookie: w.cookie },
    body: JSON.stringify({ handle: w.store.handle, product: w.productId, lesson: w.lessonId, text: "My go.", file: { path, name: "work.jpg" } }),
  });
  answering(request);
  const response = await POST(request as unknown as NextRequest);
  return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string } };
}

async function counted(w: World): Promise<number> {
  const [used] = await realPipeline([["GET", `nl:tasks:bytes:${w.room}`]]);
  return Number(used ?? 0);
}

/** The sweep's way of deleting from the stand-in file store. */
const removeFiles = async (paths: string[]): Promise<void> => {
  for (const p of paths) files.delete(p);
};

/** The key that keeps a replaced file's room for the daily job (lib/assignment.ts, noteOwedBytes). */
const owedKeyOf = (path: string) => `nl:tasks:owed:${createHash("sha256").update(path).digest("hex").slice(0, 40)}`;

/** This student's files still in the file store. */
const keptFiles = (w: World) => [...files].filter((p) => p.startsWith(w.folder));

async function lessonFiles(w: World): Promise<string[]> {
  const [keys] = await realPipeline([["HKEYS", `nl:course:${w.courseId}:task:${w.lessonId}:files`]]);
  return (Array.isArray(keys) ? keys.map(String) : []).sort();
}

for (const review of [true, false]) {
  const how = review ? "read by the creator" : "done at once";

  test(`the replaced file's delete failed (${how}): its room stays counted, never given back while it is kept`, async () => {
    const w = await world(review ? "replfailrev" : "replfailnow", review);
    const first = await uploaded(w);
    assert.equal((await handIn(w, first)).status, 200);
    assert.equal(await counted(w), 1000);

    const second = await uploaded(w);
    setFailDeletes(true);
    const result = await handIn(w, second);
    setFailDeletes(false);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal((await submissionOf(w.courseId, w.lessonId, emailKey(BUYER)))?.file?.path, second, "the new work keeps the new file");
    assert.ok(files.has(first), "the earlier file is still in the file store (its delete failed)");
    assert.ok(!deleted.includes(first), "the earlier file is not reported deleted");
    assert.equal(await counted(w), keptFiles(w).length * 1000, `both files kept in storage stay counted: ${keptFiles(w).length} kept, ${await counted(w)} bytes counted`);
    // #5285 row #4531 (Codex X6's LOW): a replaced file whose delete failed is no longer anybody's work, so nothing
    // else would ever delete it. It goes to the daily job that deletes uploads nobody keeps (lib/file-drop.ts).
    const [held, door] = await realPipeline([["ZSCORE", "nl:tasks:held", first], ["ZSCORE", "nl:tasks:doors", first]]);
    assert.notEqual(held, null, "RED: the earlier file is handed to the daily job that deletes uploads nobody keeps");
    assert.equal(door, null, "and never listed as a file that may be handed in");
    // Handed in again, the old name is refused: its bytes are never counted a second time.
    const again = await handIn(w, first);
    assert.equal(again.body.ok, false, `the old file cannot be handed in again: ${JSON.stringify(again)}`);
    assert.equal((await submissionOf(w.courseId, w.lessonId, emailKey(BUYER)))?.file?.path, second, "the work still keeps the new file");
    assert.equal(await counted(w), 2000, "still counted once each");
  });

  test(`the replaced file the daily job deletes gives its room back once (${how}; Claude 1's NIT on #5350)`, async () => {
    const w = await world(review ? "replowedrev" : "replowednow", review);
    const first = await uploaded(w);
    assert.equal((await handIn(w, first)).status, 200);
    const second = await uploaded(w);
    setFailDeletes(true);
    assert.equal((await handIn(w, second)).status, 200);
    setFailDeletes(false);
    assert.equal(await counted(w), 2000, "both files kept in storage stay counted");
    const [ttl] = await realPipeline([["TTL", owedKeyOf(first)]]);
    assert.ok(typeof ttl === "number" && ttl > 0 && ttl <= OWED_SECONDS, `the room it still takes is kept a week at most (TTL ${String(ttl)})`);
    // A closing or an erasure need not walk it: the walks read it as a family that expires within its week, holding no person.
    assert.deepEqual(CLOSING["nl:tasks:owed:"], { how: "expires", days: OWED_SECONDS / 86_400 }, "the closing and erasure walks know the mark expires in a week");

    const swept = await sweepTaskUploads(removeFiles);
    assert.ok(swept.includes(first) && !files.has(first), "the daily job deletes the replaced file");
    assert.ok(files.has(second), "the file the work keeps stays");
    assert.equal(await counted(w), 1000, "RED: once the replaced file is gone, its room comes back; the count is the one file kept");
    const [mark] = await realPipeline([["EXISTS", owedKeyOf(first)]]);
    assert.equal(mark, 0, "the mark goes with the room given back");

    // The same name listed and deleted again (a door for it, say): its room is never given back twice.
    await noteTaskUpload(first, 0);
    files.add(first);
    await sweepTaskUploads(removeFiles);
    // The second run deletes the file again (Claude 3 poda's NIT on #5350: the pair that put it back and took it out
    // did nothing, since counted reads only Redis, and hid whether it was deleted).
    assert.ok(!files.has(first), "the second run deletes it again");
    assert.equal(await counted(w), 1000, "a second run gives nothing back");
  });

  test(`a store closed before the daily job deletes the replaced file never has its room written again (${how})`, async () => {
    const w = await world(review ? "replclosedrev" : "replclosednow", review);
    const first = await uploaded(w);
    assert.equal((await handIn(w, first)).status, 200);
    const second = await uploaded(w);
    setFailDeletes(true);
    assert.equal((await handIn(w, second)).status, 200);
    setFailDeletes(false);
    // The store's closing erases its counter (nl:tasks:bytes: is a store's own family, lib/data-families.ts).
    await realPipeline([["DEL", `nl:tasks:bytes:${w.room}`]]);
    await sweepTaskUploads(removeFiles);
    assert.ok(!files.has(first), "the replaced file is deleted");
    const [there] = await realPipeline([["EXISTS", `nl:tasks:bytes:${w.room}`]]);
    assert.equal(there, 0, "the closed store's counter is not written again by the give-back");
  });

  test(`the room comes back only for a file that is gone, once, and never below zero (${how})`, async () => {
    const w = await world(review ? "replguardrev" : "replguardnow", review);
    const first = await uploaded(w);
    assert.equal((await handIn(w, first)).status, 200);
    const second = await uploaded(w);
    setFailDeletes(true);
    assert.equal((await handIn(w, second)).status, 200);
    setFailDeletes(false);

    // The sweep's own delete fails: nothing given back, the mark stays, and the next run does both.
    const swept = await sweepTaskUploads(async () => { throw new Error("the file store did not answer (synthetic)"); });
    assert.deepEqual([swept.includes(first), await counted(w)], [false, 2000], "still kept, still counted");
    assert.equal((await realPipeline([["EXISTS", owedKeyOf(first)]]))[0], 1, "its mark stays");

    // Another sweep took the mark between this one's read and its give-back: never given twice.
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "EVAL" && String(commands[0][1]).includes("task-owed-give-back")) await realPipeline([["SET", owedKeyOf(first), `7|${w.room}`]]);
      return realPipeline(commands);
    }) as typeof redis.pipeline;
    try {
      await sweepTaskUploads(removeFiles);
    } finally {
      redis.pipeline = realPipeline;
    }
    assert.deepEqual([files.has(first), await counted(w)], [false, 2000], "deleted; a mark that changed gives nothing back");

    // More owed than is counted: zero, never below.
    files.add(first);
    await noteOwedBytes(first, w.room, 5_000);
    await noteReplacedFile(first);
    await sweepTaskUploads(removeFiles);
    assert.equal(await counted(w), 0, "never below zero");
  });

  test(`a file's room is back as soon as it is deleted, before the next one is (${how})`, async () => {
    const w = await world(review ? "replcutrev" : "replcutnow", review);
    const [one, two] = [`${w.folder}${"1".repeat(32)}.jpg`, `${w.folder}${"2".repeat(32)}.jpg`];
    await realPipeline([["SET", `nl:tasks:bytes:${w.room}`, 2000]]);
    for (const path of [one, two]) {
      files.add(path);
      await noteOwedBytes(path, w.room, 1000);
      await noteReplacedFile(path);
    }
    const atDelete: number[] = [];
    await sweepTaskUploads(async (paths) => { atDelete.push(await counted(w)); await removeFiles(paths); });
    assert.deepEqual(atDelete, [2000, 1000], "the first file's room is back before the second delete");
    assert.equal(await counted(w), 0);
  });

  test(`a run stopped while it deletes leaves every file it did not reach on the list, and the next run deletes them (${how})`, async () => {
    const w = await world(review ? "replstoprev" : "replstopnow", review);
    const paths = ["1", "2", "3", "4"].map((n) => `${w.folder}${n.repeat(32)}.jpg`);
    for (const path of paths) {
      files.add(path);
      await noteReplacedFile(path);
    }
    // The first delete fails and the second never answers: the function is ended there.
    let deletes = 0;
    let stopped = () => {};
    const atSecond = new Promise<void>((resolve) => { stopped = resolve; });
    void sweepTaskUploads(async () => {
      deletes += 1;
      if (deletes === 1) throw new Error("the file store did not answer (synthetic)");
      stopped();
      await new Promise(() => {});
    });
    await atSecond;
    const [left] = await realPipeline([["ZRANGE", "nl:tasks:held", 0, -1]]);
    assert.deepEqual((left as string[]).map(String).sort(), [paths[0], paths[2], paths[3]], "only the one it was at is on no list");
    assert.equal((await sweepTaskUploads(removeFiles)).length, 3, "the next run deletes the three");
  });

  test(`Redis stops answering during a run (${how}): the names not reached stay listed`, async () => {
    const w = await world(review ? "replmuterev" : "replmutenow", review);
    const paths = ["1", "2", "3"].map((n) => `${w.folder}${n.repeat(32)}.jpg`);
    for (const path of paths) {
      files.add(path);
      await noteReplacedFile(path);
    }
    let asked = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "ZREM") {
        asked += 1;
        await realPipeline(commands);
        throw new Error("fetch failed (synthetic)");
      }
      return realPipeline(commands);
    }) as typeof redis.pipeline;
    try {
      assert.deepEqual(await sweepTaskUploads(removeFiles), []);
    } finally {
      redis.pipeline = realPipeline;
    }
    assert.equal(asked, 1, "nothing more is taken off the list");
    assert.equal((await sweepTaskUploads(removeFiles)).length, 2, "the other two go on the next run");
  });

  test(`what the job cannot tell keeps the file (${how})`, async () => {
    const w = await world(review ? "replkeeprev" : "replkeepnow", review);
    const kept = await uploaded(w);
    assert.equal((await handIn(w, kept)).status, 200);
    const sub = `nl:course:${w.courseId}:task:${w.lessonId}:sub:${emailKey(BUYER)}`;
    const listed = async () => (await realPipeline([["ZSCORE", "nl:tasks:held", kept]]))[0] !== null;
    // One answer that does not read: whether the name came off the list, then the work that may keep the file.
    for (const [what, wrong, there] of [
      ["the list's answer", (c: (string | number)[]) => c[0] === "ZREM", false],
      ["the student's work", (c: (string | number)[]) => c[0] === "GET" && c[1] === sub, true],
    ] as const) {
      await noteReplacedFile(kept);
      let asked = 0;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const replies = await realPipeline(commands);
        return commands.map((c, i) => (wrong(c) ? ((asked += 1), { odd: true }) : replies[i]));
      }) as typeof redis.pipeline;
      try {
        assert.deepEqual(await sweepTaskUploads(removeFiles), [], what);
      } finally {
        redis.pipeline = realPipeline;
      }
      assert.deepEqual([asked > 0, files.has(kept), await listed()], [true, true, there], `${what}: the file stays`);
    }
    // Nor is a file no work keeps deleted when the list's answer does not read.
    const loose = await uploaded(w);
    await noteReplacedFile(loose);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await realPipeline(commands);
      return commands.map((c, i) => (c[0] === "ZREM" ? { odd: true } : replies[i]));
    }) as typeof redis.pipeline;
    try {
      assert.deepEqual([await sweepTaskUploads(removeFiles, Date.now() + 2 * 86_400_000), files.has(loose)], [[], true]);
    } finally {
      redis.pipeline = realPipeline;
    }
    await noteReplacedFile(kept);
    // Read, the work keeps it: the file stays, and its name is not asked about again.
    assert.deepEqual([await sweepTaskUploads(removeFiles, Date.now() + 2 * 86_400_000), files.has(kept), await listed()], [[], true, false]);
  });

  test(`a hand-in that fails after its work was written leaves the file it replaced to the daily job (${how})`, async () => {
    const w = await world(review ? "replafterrev" : "replafternow", review);
    const first = await uploaded(w);
    assert.equal((await handIn(w, first)).status, 200);
    const second = await uploaded(w);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await realPipeline(commands);
      if (commands[0]?.[0] === "HDEL" && commands[0][2] === first) throw new Error("fetch failed (synthetic)");
      return replies;
    }) as typeof redis.pipeline;
    let answer;
    try {
      answer = await handIn(w, second);
    } finally {
      redis.pipeline = realPipeline;
    }
    assert.equal(answer.status, 500);
    assert.equal((await submissionOf(w.courseId, w.lessonId, emailKey(BUYER)))?.file?.path, second, "the work keeps the new file");
    await sweepTaskUploads(removeFiles, Date.now() + 2 * 86_400_000);
    assert.deepEqual(keptFiles(w), [second], "the replaced file is deleted, the new one kept");
  });

  test(`a hand-in that wrote nothing leaves the file of the work alone (${how})`, async () => {
    const w = await world(review ? "replnonerev" : "replnonenow", review);
    const first = await uploaded(w);
    assert.equal((await handIn(w, first)).status, 200);
    const second = await uploaded(w);
    redis.pipeline = (async (commands: (string | number)[][]) =>
      commands[0]?.[0] === "EVAL" && String(commands[0][3]).endsWith(`:sub:${emailKey(BUYER)}`) ? [0] : realPipeline(commands)) as typeof redis.pipeline;
    try {
      assert.equal((await handIn(w, second)).body.ok, false);
    } finally {
      redis.pipeline = realPipeline;
    }
    const [held] = await realPipeline([["ZSCORE", "nl:tasks:held", first]]);
    assert.equal(held, null, "it is not handed to the daily job");
  });

  test(`a replaced file whose bytes this hand-in did not free leaves no room to give back (${how})`, async () => {
    const w = await world(review ? "replfreerev" : "replfreenow", review);
    const first = await uploaded(w);
    assert.equal((await handIn(w, first)).status, 200);
    // Another hand-in already took it out of the lesson's files, and gave its bytes back.
    await realPipeline([["HDEL", `nl:course:${w.courseId}:task:${w.lessonId}:files`, first]]);
    const second = await uploaded(w);
    setFailDeletes(true);
    assert.equal((await handIn(w, second)).status, 200);
    setFailDeletes(false);
    const [mark, held] = await realPipeline([["EXISTS", owedKeyOf(first)], ["ZSCORE", "nl:tasks:held", first]]);
    assert.equal(mark, 0, "no room is owed for it");
    assert.notEqual(held, null, "the file still goes to the daily job");
  });

  test(`a give-back that does not read never undoes the delete (${how}): a mark that does not read gives nothing back`, async () => {
    const w = await world(review ? "replgarbrev" : "replgarbnow", review);
    const first = await uploaded(w);
    assert.equal((await handIn(w, first)).status, 200);
    const second = await uploaded(w);
    setFailDeletes(true);
    assert.equal((await handIn(w, second)).status, 200);
    setFailDeletes(false);
    for (const shape of ["mark", "eval"] as const) {
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const replies = await realPipeline(commands);
        return commands.map((c, i) => (c[0] === (shape === "mark" ? "GET" : "EVAL") && (shape === "mark" ? String(c[1]) === owedKeyOf(first) : String(c[1]).includes("task-owed-give-back")) ? "garbled" : replies[i]));
      }) as typeof redis.pipeline;
      try {
        if (shape === "eval") {
          await noteTaskUpload(first, 0);
          files.add(first);
        }
        await sweepTaskUploads(removeFiles);
      } finally {
        redis.pipeline = realPipeline;
      }
      assert.ok(!files.has(first), `${shape}: the delete itself is never undone`);
      // A mark that did not read gives nothing back: the room stays counted, which only refuses sooner. (An EVAL whose
      // reply is lost may have run; it is said in the log, and the sweep goes on.)
      if (shape === "mark") assert.equal(await counted(w), 2000, "mark: nothing given back on a reply that does not read");
    }
  });

  test(`two hand-ins at once over an earlier file (${how}): its room is given back once, and one current file is kept`, async () => {
    const w = await world(review ? "replracerev" : "replracenow", review);
    const earlier = await uploaded(w);
    assert.equal((await handIn(w, earlier)).status, 200);
    assert.equal(await counted(w), 1000);

    const a = await uploaded(w);
    const b = await uploaded(w);
    // The first write of the work waits until the other hand-in has read the work twice (in the route and in handIn),
    // or half a second: without one hand-in at a time, both read the earlier work before either writes.
    const sub = `nl:course:${w.courseId}:task:${w.lessonId}:sub:${emailKey(BUYER)}`;
    let reads = 0;
    let gated = false;
    redis.pipeline = async (commands: (string | number)[][]) => {
      const first = commands[0];
      if (first?.[0] === "GET" && first[1] === sub) reads += 1;
      if (first?.[0] === "SET" && first[1] === sub && !gated) {
        gated = true;
        const from = reads;
        for (const until = Date.now() + 500; reads < from + 2 && Date.now() < until; ) await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return realPipeline(commands);
    };
    const results = await Promise.all([handIn(w, a), handIn(w, b)]);
    redis.pipeline = realPipeline;
    for (const r of results) assert.ok(r.status === 200 || r.body.ok === false, `each hand-in is kept or refused: ${JSON.stringify(r)}`);
    assert.ok(results.some((r) => r.status === 200), `at least one hand-in went through: ${JSON.stringify(results)}`);

    const current = (await submissionOf(w.courseId, w.lessonId, emailKey(BUYER)))?.file?.path;
    assert.ok(current === a || current === b, "the work keeps one of the two new files");
    assert.equal(deleted.filter((p) => p === earlier).length, 1, "the earlier file is deleted exactly once");
    assert.deepEqual(keptFiles(w), [current], `only the current file stays in the file store: ${keptFiles(w).length} kept`);
    assert.equal(await counted(w), 1000, `exactly the current file's bytes are counted (${await counted(w)})`);
    assert.deepEqual(await lessonFiles(w), [current], "the lesson's files list only the current file");
  });
}
