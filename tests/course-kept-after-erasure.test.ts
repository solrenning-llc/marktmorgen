/**
 * What a course keeps of a student is not kept once they are deleted from the store: a quiz try sent before the
 * deletion (#4446, Codex L) and the marks that they opened or finished a course, written after the page answered
 * (#4418, Codex L). Each is written in one step with the check that the student was not just deleted (lib/quiz.ts,
 * QUIZ_TRY; lib/course-finish.ts, CLAIM_COURSE_MOMENT), so whichever lands after the deletion writes nothing.
 *
 * The real quiz route, the real deletion, the stand-in Redis. Controls: another student, and a student deleted long
 * ago. Every person here is synthetic, and nothing outside is reached.
 */
import { readFileSync } from "node:fs";
import type { NextRequest } from "next/server";
import { POST } from "@/app/api/store/course/quiz/route";
import { editCourse, emptyCourse, saveCourse, type Course } from "@/lib/course";
import { CLAIM_COURSE_MOMENT, noteIfFinished, noteIfOpened } from "@/lib/course-finish";
import { emailKey, markLesson, mintPass, passCookieName, recordEnrollment } from "@/lib/learn";
import { erasePerson } from "@/lib/person-erasure";
import { QUIZ_TRY, attemptOf, passedQuizzes, readQuiz, saveQuiz, setupOf, type Quiz } from "@/lib/quiz";
import { quizUsageKey } from "@/lib/quiz-usage-rules";
import { allowanceWindow } from "@/lib/allowance-window";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setProductCourse, setSubscription, ownerKey, storeForEmail, storeRef, type Store } from "@/lib/store";
import { dataKey } from "@/lib/store-data";
import { ADD_UNLESS_ERASED, DELETION_RUN_SECONDS, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const HOST = "marktmorgen.test";
/** One change of an outline that must go through. */
function edited(...change: Parameters<typeof editCourse>): Course {
  const done = editCourse(...change);
  if (!done.ok) throw new Error(`the outline was not changed: ${done.reason}`);
  return done.course;
}

const DANA = "dana.gone@example.com";
const HAL = "hal.stays@example.com";
type Batch = (string | number)[][];
type World = { store: Store; product: string; course: Course; lesson: string; quiz: Quiz };
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;

async function world(): Promise<World> {
  redis.clear();
  const owner = "keptschool@example.com";
  await claimHandle(owner, "keptschool", "Kept School", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  await setSubscription(owner, { customerId: "cus_keptschool01", subscriptionId: "sub_keptschool01", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(owner, "Kiln safety", "", "49", null);
  if (!made.ok) throw new Error("no product");
  let course = emptyCourse();
  course = edited(course, { op: "lesson-add", moduleId: course.modules[0].id, title: "One" });
  const read = readQuiz({ passPercent: 100, attempts: 3, waitMinutes: 0, questions: [{ text: "Pick yes", choices: ["Yes", "No"], correct: [0] }] });
  if (!read.ok) throw new Error("no quiz");
  const lesson = course.modules[0].lessons[0].id;
  course = { ...course, modules: [{ ...course.modules[0], lessons: course.modules[0].lessons.map((l) => ({ ...l, quiz: setupOf(read.quiz) })) }] };
  if (!(await setProductCourse(owner, made.product.id, { id: course.id, lessons: 1 })).ok) throw new Error("no course");
  const store = (await storeForEmail(owner))!;
  await saveCourse(course, store);
  await saveQuiz(course.id, lesson, read.quiz, store);
  for (const email of [DANA, HAL]) await recordEnrollment(store, email, made.product.id, Math.floor(Date.now() / 1000) - 60);
  return { store, product: made.product.id, course, lesson, quiz: read.quiz };
}

const real = redis.pipeline.bind(redis);
/** Runs `act`, with `during` run once just before `script` is sent. */
async function between<T>(script: string, during: () => Promise<unknown>, act: () => Promise<T>): Promise<T> {
  let ran = false;
  redis.pipeline = (async (commands: Batch) => {
    if (!ran && commands.some((command) => command[1] === script)) {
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

/** Sends the quiz's right answer as `email`. Answers the status and where they were sent. */
async function attempt(w: World, email: string, cookie: string): Promise<string> {
  const request = new Request(`https://${HOST}/api/store/course/quiz`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", host: HOST, origin: `https://${HOST}`, cookie, "x-forwarded-for": email === DANA ? "203.0.113.20" : "203.0.113.21" },
    body: new URLSearchParams({ handle: w.store.handle, product: w.product, lesson: w.lesson, [`q_${w.quiz.questions[0].id}`]: "0" }).toString(),
  });
  answering(request);
  try {
    const response = await POST(request as unknown as NextRequest);
    const to = response.headers.get("location");
    return `${response.status} ${to ? new URL(to).pathname.replace(w.product, "P").replace(w.lesson, "L") + new URL(to).search : ""}`.trim();
  } finally {
    answering(null);
  }
}
const pass = async (w: World, email: string) => `${passCookieName(w.store)}=${await mintPass(w.store, email, "all")}`;
/** Every key kept under a student's name in the course, by its last parts. */
const keptOf = (w: World, email: string) => redis.keys().filter((key) => key.startsWith(`nl:course:${w.course.id}:`) && key.includes(emailKey(email))).map((key) => key.slice(`nl:course:${w.course.id}:`.length).replace(emailKey(email), "who").replace(w.lesson, "L")).sort();
const room = async (w: World) => Number((await real([["HGET", dataKey(w.store)!, `ct:${w.course.id}`]]) as unknown[])[0] ?? 0);
const spent = async (w: World) => Number((await real([["GET", quizUsageKey(w.store.sid ?? "", Date.now(), allowanceWindow(w.store)!.id)!]]) as unknown[])[0] ?? 0);

async function main(): Promise<void> {
  part("A quiz try sent just before its student is deleted");
  {
    const w = await world();
    const cookie = await pass(w, DANA);
    let erased = false;
    const where = await between(QUIZ_TRY, async () => {
      erased = (await erasePerson(w.store, DANA, { kind: "person" })).ok;
    }, () => attempt(w, DANA, cookie));
    is("control: the deletion completed", erased, true);
    is("no try, answer, pass or course mark of theirs is kept", keptOf(w, DANA), []);
    is("the room taken for it went back, and the store's submissions are untouched", [await room(w), await spent(w)], [0, 0]);
    is("they are sent where anyone the course is not open to is sent", where, "303 /@keptschool/course/P");
    is("control: another student's try is marked", [await attempt(w, HAL, await pass(w, HAL)), await spent(w), [...await passedQuizzes(w.course.id, emailKey(HAL))]], ["303 /@keptschool/course/P/L?quiz=marked", 1, [w.lesson]]);
    is("control: and finishing the course is kept for them", keptOf(w, HAL).some((key) => key === "fin:who"), true);
    // Counted first, and deleted before the lesson is marked done.
    const later = await world();
    const hers = await pass(later, DANA);
    is("deleted once the try was counted: the same place, and nothing of theirs", [await between(ADD_UNLESS_ERASED, () => erasePerson(later.store, DANA, { kind: "person" }), () => attempt(later, DANA, hers)), keptOf(later, DANA)], ["303 /@keptschool/course/P", []]);
  }

  part("A store with no list of deleted people whose one try of the day is used");
  {
    const w = await world();
    const cookie = await pass(w, DANA);
    const key = await ownerKey(storeRef(w.store));
    const kept = String(redis.run(["GET", key]));
    const without = JSON.parse(kept) as Record<string, unknown>;
    delete without.listId;
    redis.run(["SET", key, JSON.stringify(without)]);
    redis.run(["SET", `nl:list:try:${w.store.statsId}:${new Date().toISOString().slice(0, 10)}`, "1"]);
    is("the student is told so, never shown a broken page, and nothing is counted", [await attempt(w, DANA, cookie), keptOf(w, DANA), await spent(w)], ["503", [], 0]);
    redis.run(["SET", key, kept]);
    is("control: with its list back, the try is marked", await attempt(w, DANA, cookie), "303 /@keptschool/course/P/L?quiz=marked");
  }

  part("The marks that a course was opened and finished, written after its student is deleted");
  for (const [name, note, mark] of [["opened", noteIfOpened, "open:who"], ["finished", noteIfFinished, "fin:who"]] as const) {
    const w = await world();
    for (const email of [DANA, HAL]) await markLesson(w.course.id, email, w.lesson, true, w.store);
    let erased = false;
    const kept = await between(CLAIM_COURSE_MOMENT, async () => {
      erased = (await erasePerson(w.store, DANA, { kind: "person" })).ok;
    }, () => note(w.store, w.product, w.course.id, DANA));
    is(`${name}: control, the deletion completed`, erased, true);
    is(`${name}: the mark stays away`, [kept, keptOf(w, DANA)], [false, []]);
    await note(w.store, w.product, w.course.id, DANA);
    is(`${name}: and when the page's work only begins after it`, keptOf(w, DANA), []);
    await note(w.store, w.product, w.course.id, HAL);
    is(`${name}: control, another student's is kept`, keptOf(w, HAL).includes(mark), true);
  }

  part("Which deletion counts");
  {
    const w = await world();
    const now = Math.floor(Date.now() / 1000);
    const print = (value: string | number) => redis.run(["HSET", suppressedKey(w.store.listId!), suppressionPrint(w.store.listId!, DANA), String(value)]);
    const openedAfter = async (ranSeconds: number) => {
      await noteIfOpened(w.store, w.product, w.course.id, DANA, Date.now() - ranSeconds * 1000);
      return keptOf(w, DANA).includes("open:who");
    };
    print(now - DELETION_RUN_SECONDS - 30);
    is("the time the request already ran counts", await openedAfter(60), false);
    is("a deletion that is over stops nobody who came back", await openedAfter(0), true);
    is("nor their quiz", [await attempt(w, DANA, await pass(w, DANA)), (await attemptOf(w.course.id, w.lesson, emailKey(DANA))).used], ["303 /@keptschool/course/P/L?quiz=marked", 1]);
    // Let in while the mark still reads: with one that does not, no pass is given either (tests/pass-kept-after-erasure.test.ts).
    const cookie = await pass(w, DANA);
    print("yesterday");
    redis.run(["DEL", `nl:course:${w.course.id}:open:${emailKey(DANA)}`]);
    is("a mark of deletion that does not read keeps nothing", await openedAfter(0), false);
    for (const key of redis.keys().filter((name) => /:(quiz|passed):/.test(name) && name.includes(emailKey(DANA)))) redis.run(["DEL", key]);
    const before = await spent(w);
    is("and a try is said not to have been taken", [await attempt(w, DANA, cookie), await spent(w)], ["503", before]);
  }

  part("Every page says when its request began");
  for (const [file, call] of [
    ["app/api/store/course/quiz/route.ts", /noteIfFinished\([^;]*, startedAt\)/],
    ["app/api/store/course/quiz/route.ts", /membersFence\(store, \[access\.learner\.email\], startedAt\)/],
    ["app/api/store/course/progress/route.ts", /noteIfFinished\([^;]*, startedAt\)/],
    ["app/api/store/course/task/route.ts", /noteIfFinished\([^;]*, startedAt\)/],
    ["app/api/store/course/route.ts", /noteIfFinished\([^;]*, startedAt\)/],
    ["app/[handle]/course/[product]/page.tsx", /noteIfOpened\([^;]*, startedAt\)/],
  ] as const) is(file, call.test(readFileSync(file, "utf8")), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
