/**
 * What a course writes of a student after their page or press was let in is not kept once they are deleted from the
 * store: their row among the students (#4393, Codex L), a lesson marked done and one passed with work handed in or
 * approved (#4435, Codex L). A row is written only over the one that was read (lib/learn.ts, KEEP_STUDENT_ROW), and
 * whatever was not there to compare is written in one step with the check that the student was not just deleted
 * (KEEP_STUDENT_ROW; lib/suppression.ts, ADD_UNLESS_ERASED).
 *
 * The real routes and the real deletion, on the stand-in Redis. Controls: another student, and a deletion that is over.
 * Every person here is synthetic, and nothing outside is reached.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/course/progress/route";
import { POST as STUDIO } from "@/app/api/store/course/route";
import { handIn, review, submissionOf } from "@/lib/assignment";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { editCourse, emptyCourse, saveCourse, type Course } from "@/lib/course";
import { membersFence } from "@/lib/erasure-fence";
import { KEEP_STUDENT_ROW, doneLessons, emailKey, markLesson, mintPass, noteStudentStamp, passCookieName, recordEnrollment, redateStudent, touchStudent } from "@/lib/learn";
import { ERASERS, erasePerson } from "@/lib/person-erasure";
import { markPassed, passedQuizzes } from "@/lib/quiz";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, ownerKey, setProductCourse, setSubscription, storeForEmail, storeRef, type Store } from "@/lib/store";
import { dataKey } from "@/lib/store-data";
import { ADD_UNLESS_ERASED, DELETION_RUN_SECONDS, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const HOST = "marktmorgen.test";
const DANA = "dana.gone@example.com";
const HAL = "hal.stays@example.com";
type Batch = (string | number)[][];
type World = { store: Store; product: string; course: Course; lesson: string };
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
const NOW = () => Math.floor(Date.now() / 1000);

async function world(): Promise<World> {
  redis.clear();
  const owner = "rowschool@example.com";
  await claimHandle(owner, "rowschool", "Row School", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  await setSubscription(owner, { customerId: "cus_rowschool0001", subscriptionId: "sub_rowschool0001", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(owner, "Kiln safety", "", "49", null);
  if (!made.ok) throw new Error("no product");
  const empty = emptyCourse();
  const one = editCourse(empty, { op: "lesson-add", moduleId: empty.modules[0].id, title: "One" });
  if (!one.ok) throw new Error("no lesson");
  if (!(await setProductCourse(owner, made.product.id, { id: one.course.id, lessons: 1 })).ok) throw new Error("no course");
  const store = (await storeForEmail(owner))!;
  await saveCourse(one.course, store);
  for (const email of [DANA, HAL]) await recordEnrollment(store, email, made.product.id, NOW() - 60);
  return { store, product: made.product.id, course: one.course, lesson: one.course.modules[0].lessons[0].id };
}

const real = redis.pipeline.bind(redis);
/** Runs `act`, with `during` run once just before the first batch that `moment` picks is sent. */
async function between<T>(moment: (command: (string | number)[]) => boolean, during: () => Promise<unknown>, act: () => Promise<T>): Promise<T> {
  let ran = false;
  redis.pipeline = (async (commands: Batch) => {
    if (!ran && commands.some(moment)) {
      ran = true;
      await during();
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    return await act();
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
    if (!ran) throw new Error("the moment never came, so nothing was tested");
  }
}
const sends = (script: string) => (command: (string | number)[]) => command[1] === script;
let deletedWhole = false;
const deletion = (w: World) => async () => { deletedWhole = (await erasePerson(w.store, DANA, { kind: "person" })).ok; };
const deletionOf = async (w: World, email: string) => { if (!(await erasePerson(w.store, email, { kind: "person" })).ok) throw new Error("the deletion did not complete"); };
const one = async (command: (string | number)[]) => ((await real([command])) as unknown[])[0];
const row = async (w: World, email: string) => (await one(["HGET", `nl:course:${w.course.id}:students`, emailKey(email)])) as string | null;
/** What the course holds of the store's room: the students and lessons done, and the passes. */
const room = async (w: World) => [Number((await one(["HGET", dataKey(w.store)!, `cd:${w.course.id}`])) ?? 0), Number((await one(["HGET", dataKey(w.store)!, `ct:${w.course.id}`])) ?? 0)];
const fence = (w: World, email: string, startedAt = Date.now()) => membersFence(w.store, [email], startedAt);

async function main(): Promise<void> {
  part("The course page's own write, made after it answered");
  {
    const w = await world();
    const before = await fence(w, DANA, Date.now() - 5_000);
    await deletion(w)();
    await touchStudent(w.course.id, DANA, NOW() - 100, w.store, null, undefined, before);
    is("control: the deletion completed", deletedWhole, true);
    is("a write that only begins after the deletion keeps no row", await row(w, DANA), null);
    is("and gives back the room it took", (await room(w))[0], 0);
    await touchStudent(w.course.id, HAL, NOW() - 100, w.store, null, undefined, await fence(w, HAL));
    is("control: another student's row is kept, and its room", [typeof (await row(w, HAL)), (await room(w))[0] > 0], ["string", true]);
  }
  for (const known of [false, true]) {
    const w = await world();
    if (known) await touchStudent(w.course.id, DANA, NOW() - 100, w.store);
    // The room of a row that was there comes back with the store's own recount (lib/data-recount.ts), not with this write.
    const held = (await room(w))[0];
    await between(sends(KEEP_STUDENT_ROW), deletion(w), async () => touchStudent(w.course.id, DANA, NOW() - 100, w.store, NOW() + 86_400, undefined, await fence(w, DANA)));
    is(`a deletion between its read and its write keeps no row (${known ? "a row was there" : "the first visit"})`, [deletedWhole, await row(w, DANA), (await room(w))[0]], [true, null, held]);
  }

  part("The other writes of a student's row, which compare it with the one they read");
  {
    const w = await world();
    await touchStudent(w.course.id, DANA, NOW() - 100, w.store);
    const held = (await room(w))[0];
    await noteStudentStamp(w.course.id, DANA, async () => { await deletion(w)(); return NOW() + 86_400; }, w.store);
    is("the end of their access, once Stripe answered", [deletedWhole, await row(w, DANA), (await room(w))[0]], [true, null, held]);
    await touchStudent(w.course.id, HAL, NOW() - 100, w.store);
    await noteStudentStamp(w.course.id, HAL, async () => 1_999_999_999, w.store);
    is("control: another student's end is kept", JSON.parse((await row(w, HAL))!).x, 1_999_999_999);
    // They open the course while Stripe is asked: the row is another by the time it is written.
    const visit = async (to: number) => { const now = JSON.parse((await row(w, HAL))!); await real([["HSET", `nl:course:${w.course.id}:students`, emailKey(HAL), JSON.stringify({ ...now, l: to })]]); };
    await noteStudentStamp(w.course.id, HAL, async () => { await visit(1_800_000_000); return 1_999_999_000; }, w.store);
    is("an end is kept over the visit they made meanwhile, and the visit with it", (({ x, l }) => [x, l])(JSON.parse((await row(w, HAL))!)), [1_999_999_000, 1_800_000_000]);
    // They bought again while Stripe was asked, and another request of theirs has already kept that later answer.
    await noteStudentStamp(w.course.id, HAL, async () => { await noteStudentStamp(w.course.id, HAL, async () => null, w.store); return 1_888_888_888; }, w.store);
    is("an end that a later answer took off meanwhile is not put back", JSON.parse((await row(w, HAL))!).x, undefined);
    await noteStudentStamp(w.course.id, HAL, async () => 1_999_999_000, w.store);
    const took = (await room(w))[0];
    await noteStudentStamp(w.course.id, HAL, async () => { await deletionOf(w, HAL); return 1_999_999_500; }, w.store);
    is("control: deleted meanwhile, no row comes back, nor is more room taken", [await row(w, HAL), (await room(w))[0] <= took], [null, true]);
    await touchStudent(w.course.id, HAL, NOW() - 100, w.store);
    await redateStudent(w.course, HAL, 1_700_000_000, NOW(), "unknown");
    is("control: and their moved start", JSON.parse((await row(w, HAL))!).s, 1_700_000_000);
  }
  {
    const w = await world();
    await touchStudent(w.course.id, DANA, NOW() - 100, w.store);
    const said = await between(sends(KEEP_STUDENT_ROW), deletion(w), () => redateStudent(w.course, DANA, 1_700_000_000, NOW(), "unknown").then(() => "moved", (error: Error) => error.name));
    is("a start moved by the emails' run: not written, and not said to be", [deletedWhole, await row(w, DANA), said], [true, null, "UnknownReplyError"]);
  }

  part("A lesson marked done just before its student is deleted, through the page's form");
  {
    const w = await world();
    const press = async (email: string) => {
      const cookie = `${passCookieName(w.store)}=${await mintPass(w.store, email, "all")}`;
      const request = new Request(`https://${HOST}/api/store/course/progress`, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", host: HOST, origin: `https://${HOST}`, cookie, "x-forwarded-for": "203.0.113.20" },
        body: new URLSearchParams({ handle: w.store.handle, product: w.product, lesson: w.lesson, done: "1" }).toString(),
      });
      answering(request);
      try {
        const response = await POST(request as unknown as NextRequest);
        return [response.status, new URL(response.headers.get("location") ?? "/", `https://${HOST}`).pathname];
      } finally { answering(null); }
    };
    const front = `/@${w.store.handle}/course/${w.product}`;
    is("they are sent to the course's front page, not back to a lesson as if it were done", await between(sends(ADD_UNLESS_ERASED), deletion(w), () => press(DANA)), [303, front]);
    is("nothing is marked done, and the room went back", [deletedWhole, [...await doneLessons(w.course.id, DANA)], (await room(w))[0]], [true, [], 0]);
    is("control: another student's is", [await press(HAL), [...await doneLessons(w.course.id, HAL)]], [[303, `${front}/${w.lesson}`], [w.lesson]]);
    const held = (await room(w))[0];
    await between(sends(ADD_UNLESS_ERASED), () => real([["SADD", `nl:course:${w.course.id}:done:${emailKey(DANA)}`, w.lesson]]), async () => markLesson(w.course.id, DANA, w.lesson, true, w.store, false, await fence(w, HAL)));
    is("a lesson another press marked first is charged once", (await room(w))[0], held);
  }

  part("A store with no list of deleted people whose one try of the day is used");
  const unlisted = async (w: World) => {
    const key = await ownerKey(storeRef(w.store));
    const without = JSON.parse(String(redis.run(["GET", key]))) as Record<string, unknown>;
    delete without.listId;
    redis.run(["SET", key, JSON.stringify(without)]);
    redis.run(["SET", `nl:list:try:${w.store.statsId}:${new Date().toISOString().slice(0, 10)}`, "1"]);
  };
  {
    const w = await world();
    const cookie = `${passCookieName(w.store)}=${await mintPass(w.store, DANA, "all")}`;
    await unlisted(w);
    const request = new Request(`https://${HOST}/api/store/course/progress`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", host: HOST, origin: `https://${HOST}`, cookie, "x-forwarded-for": "203.0.113.20" },
      body: new URLSearchParams({ handle: w.store.handle, product: w.product, lesson: w.lesson, done: "1" }).toString(),
    });
    answering(request);
    const response = await POST(request as unknown as NextRequest).finally(() => answering(null));
    is("the student is told nothing was changed, and the lesson stays as it was", [response.status, /Nothing was changed\./.test(await response.text()), [...await doneLessons(w.course.id, DANA)]], [503, true, []]);
  }
  for (const [verdict, status, state] of [["approved", 503, "waiting"], ["again", 200, "again"]] as const) {
    const w = await world();
    // The lesson asks for work that the creator reads, and Dana's row holds her address.
    const tasked = { ...w.course, modules: w.course.modules.map((one) => ({ ...one, lessons: one.lessons.map((lesson) => ({ ...lesson, task: { prompt: "Send your kiln log.", review: true, gate: false, file: false } })) })) } as Course;
    await saveCourse(tasked, w.store);
    await touchStudent(w.course.id, DANA, NOW() - 100, w.store);
    await handIn({ courseId: w.course.id, lessonId: w.lesson, who: emailKey(DANA), email: DANA, task: { review: true } as Parameters<typeof handIn>[0]["task"], text: "My kiln log", file: null, data: w.store, erasure: { listId: w.store.listId!, email: DANA } });
    await unlisted(w);
    const request = new NextRequest(`https://${HOST}/api/store/course`, {
      method: "POST",
      headers: { "content-type": "application/json", host: HOST, origin: `https://${HOST}`, cookie: `${SESSION_COOKIE}=${await openSession("rowschool@example.com")}`, "x-forwarded-for": "203.0.113.20" },
      body: JSON.stringify({ action: "review", id: w.product, lessonId: w.lesson, who: emailKey(DANA), verdict, feedback: verdict === "again" ? "Add the cooling times." : "" }),
    });
    answering(request);
    const response = await STUDIO(request).finally(() => answering(null));
    is(verdict === "approved" ? "the creator approves work: told it did not go, and the work still waits" : "control: asking for another try marks nothing as the student's, so it needs no list", [response.status, (await submissionOf(w.course.id, w.lesson, emailKey(DANA)))?.state, [...await doneLessons(w.course.id, DANA)]], [status, state, []]);
  }

  part("A lesson done by work handed in, or approved");
  const work = (w: World, email: string, asks: boolean) => handIn({ courseId: w.course.id, lessonId: w.lesson, who: emailKey(email), email, task: { review: asks } as Parameters<typeof handIn>[0]["task"], text: "My kiln log", file: null, data: w.store, erasure: { listId: w.store.listId!, email } });
  const keptOf = async (w: World, email: string) => [[...await passedQuizzes(w.course.id, emailKey(email))], [...await doneLessons(w.course.id, email)]];
  const approve = async (w: World, email: string, known: boolean) => review({ courseId: w.course.id, lessonId: w.lesson, who: emailKey(email), email: known ? email : "", verdict: "approved", feedback: "", data: w.store, fence: known ? await fence(w, email) : null });
  {
    const w = await world();
    await between(sends(ADD_UNLESS_ERASED), deletion(w), () => work(w, DANA, false));
    is("work nobody reads: neither passed nor done", [deletedWhole, await keptOf(w, DANA), await room(w)], [true, [[], []], [0, 0]]);
    await work(w, HAL, false);
    is("control: another student's is both", await keptOf(w, HAL), [[w.lesson], [w.lesson]]);
  }
  for (const known of [true, false]) {
    const w = await world();
    await work(w, DANA, true);
    const passes = (command: (string | number)[]) => command[1] === ADD_UNLESS_ERASED || (command[0] === "SADD" && String(command[1]).includes(":passed:"));
    await between(passes, deletion(w), () => approve(w, DANA, known));
    is(`work approved (${known ? "their address known" : "no address"}): neither passed nor done`, [deletedWhole, await keptOf(w, DANA), await submissionOf(w.course.id, w.lesson, emailKey(DANA)), await room(w)], [true, [[], []], null, [0, 0]]);
    await work(w, HAL, true);
    await approve(w, HAL, known);
    is("control: another student's is passed", (await keptOf(w, HAL))[0], [w.lesson]);
  }
  const at = (module: string) => ERASERS.findIndex((eraser) => eraser.module === module);
  is("their work is deleted before their passes, as an approval with no address counts on", at("lib/assignment.ts") >= 0 && at("lib/assignment.ts") < at("lib/quiz.ts"), true);

  part("Which deletion counts");
  {
    const w = await world();
    const print = (value: string | number) => real([["HSET", suppressedKey(w.store.listId!), suppressionPrint(w.store.listId!, DANA), String(value)]]);
    const both = async (startedAt: number) => {
      const said = await Promise.all([
        touchStudent(w.course.id, DANA, NOW() - 100, w.store, null, undefined, await fence(w, DANA, startedAt)).then(() => "", (error: Error) => error.name),
        markLesson(w.course.id, DANA, w.lesson, true, w.store, false, await fence(w, DANA, startedAt)).then(() => "", (error: Error) => error.name),
      ]);
      return [(await row(w, DANA)) !== null, (await doneLessons(w.course.id, DANA)).size, ...said];
    };
    await print("yesterday");
    const free = await room(w);
    is("a mark of deletion that does not read keeps nothing, and says so", await both(Date.now()), [false, 0, "UnknownReplyError", "UnknownReplyError"]);
    is("and the room it took goes back, however many times it is tried", [await both(Date.now()), await room(w)], [[false, 0, "UnknownReplyError", "UnknownReplyError"], free]);
    is("nor is a lesson passed", [await markPassed(w.course.id, emailKey(DANA), w.lesson, w.store, await fence(w, DANA, Date.now())).then(() => "", (error: Error) => error.name), (await keptOf(w, DANA))[0], await room(w)], ["UnknownReplyError", [], free]);
    await print(NOW() - DELETION_RUN_SECONDS - 30);
    is("the time the request already ran counts", await both(Date.now() - 60_000), [false, 0, "", ""]);
    is("a deletion that is over stops nobody who came back", await both(Date.now()), [true, 1, "", ""]);
  }

  part("Every page and press says when its request began");
  for (const [file, call] of [
    ["app/[handle]/course/[product]/page.tsx", /touchStudent\([^;]*membersFence\(store, \[email\], startedAt\)\)/],
    ["app/api/store/course/start/route.ts", /touchStudent\([^;]*membersFence\(store, \[order\.email\], startedAt\)\)/],
    // With no list of deleted people to ask, the buyer still goes on to their course.
    ["app/api/store/course/start/route.ts", /if \(!\(error instanceof NoDeletedList\)\) throw error;[^}]*}\s*const token = await mintPass/],
    ["app/api/store/course/progress/route.ts", /markLesson\([^;]*membersFence\(store, \[access\.learner\.email\], startedAt\)/],
    ["app/api/store/course/quiz/route.ts", /markLesson\([^;]*membersFence\(store, \[access\.learner\.email\], startedAt\)\)/],
    ["app/api/store/course/route.ts", /if \(to && verdict === "approved"\) \{\s*try \{\s*fence = await membersFence\(store, \[to\], startedAt\);[^;]*;?[^}]*}[\s\S]{0,400}review\([^;]*data: store, fence \}\)/],
  ] as const) is(file, call.test(readFileSync(file, "utf8")), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
