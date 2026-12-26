/**
 * A student's comment sent before they were deleted from the store is not kept once they are (#4406, Codex L): their
 * name and their comment are each written in one step with the check that they were not just deleted
 * (lib/lesson-comments.ts, CLAIM_LESSON_NAME and ADD_LESSON_COMMENT). The deletion's first step is the student's print,
 * and it takes their name and comments after it, so whichever write lands after it writes nothing.
 *
 * The real route, the real deletion, the stand-in Redis. Controls: another student, the creator, and a student deleted
 * long ago. Every person here is synthetic.
 */
import { NextRequest } from "next/server";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { editCourse, emptyCourse, saveCourse, type Course } from "@/lib/course";
import { readListing } from "@/lib/catalog";
import { emailKey, recordOpenEnrollment } from "@/lib/learn";
import { ADD_LESSON_COMMENT, CLAIM_LESSON_NAME, addComment, commenterName, lessonComments } from "@/lib/lesson-comments";
import { membersFence } from "@/lib/erasure-fence";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, ownerKey, setProductCourse, storeForEmail, storeRef, type Store } from "@/lib/store";
import { dataKey } from "@/lib/store-data";
import { DELETION_RUN_SECONDS, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { coursesWords } from "@/lib/buyer-words/courses";
import { LANGUAGES } from "@/lib/store-language";
import { POST } from "@/app/api/store/course/comment/route";
import { ROOM } from "./data-room";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

/** One change of an outline that must go through. */
function edited(...change: Parameters<typeof editCourse>): Course {
  const done = editCourse(...change);
  if (!done.ok) throw new Error(`the outline was not changed: ${done.reason}`);
  return done.course;
}

const OWNER = "lesson-owner@example.com";
const DANA = "dana.gone@example.com";
const HAL = "hal.stays@example.com";
type Batch = (string | number)[][];
type Shop = { store: Store; product: string; course: string; lesson: string };

async function shop(): Promise<Shop> {
  redis.clear();
  await claimHandle(OWNER, "lessonshop", "Lesson shop", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  const made = await addProduct(OWNER, "Bread course", "", "29", null);
  if (!made.ok) throw new Error("no product");
  let outline = edited(emptyCourse(), { op: "module-add", title: "Start" });
  outline = edited(outline, { op: "lesson-add", moduleId: outline.modules[0].id, title: "One" });
  await saveCourse(outline, ROOM);
  if (!(await setProductCourse(OWNER, made.product.id, { id: outline.id, lessons: 1 })).ok) throw new Error("not a course");
  const store = (await storeForEmail(OWNER))!;
  if (!(await readListing(store, made.product.id))?.course) throw new Error("no course on the product");
  for (const email of [DANA, HAL]) await recordOpenEnrollment(store, email, made.product.id, Math.floor(Date.now() / 1000) - 86_400);
  return { store, product: made.product.id, course: outline.id, lesson: outline.modules[0].lessons[0].id };
}

const real = redis.pipeline.bind(redis);
/** Posts as `email` from the lesson's page, running `during` once just before `script` is sent. Answers where they were sent. */
async function post(at: Shop, email: string, fields: Record<string, string>, script = "", during?: () => Promise<unknown>): Promise<string> {
  const session = await openSession(email);
  let ran = false;
  redis.pipeline = (async (commands: Batch) => {
    if (during && !ran && commands.some((command) => command[1] === script)) {
      ran = true;
      await during();
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/course/comment", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie: `${SESSION_COOKIE}=${session}` },
      body: new URLSearchParams({ handle: "lessonshop", product: at.product, lesson: at.lesson, ...fields }).toString(),
    }));
    if (during && !ran) throw new Error("the moment never came, so nothing was tested");
    if (response.status === 503) return `503 ${/Nothing was changed\./.exec(await response.text())?.[0] ?? "said nothing"}`;
    const to = new URL(response.headers.get("location") ?? "https://nowhere.invalid");
    return `${to.pathname.replace(at.product, "P").replace(at.lesson, "L")}${to.search}`;
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
}
const said = async (at: Shop) => (await lessonComments(at.course, at.lesson)).map((comment) => `${comment.name}: ${comment.text}`);
const room = async (at: Shop) => Number(((await real([["HGET", dataKey(at.store)!, `lc:${at.course}`]])) as unknown[])[0] ?? 0);

async function main(): Promise<void> {
  for (const [moment, script] of [["their name is kept", CLAIM_LESSON_NAME], ["their comment is kept", ADD_LESSON_COMMENT]] as const) {
    part(`Deleted just before ${moment}`);
    const at = await shop();
    const before = await room(at);
    let erased = false;
    const where = await post(at, DANA, { name: "Dana", text: "Sent before the deletion." }, script, async () => {
      erased = (await erasePerson(at.store, DANA, { kind: "person" })).ok;
    });
    is("control: the deletion completed", erased, true);
    is("neither their name nor their comment is kept", [await commenterName(at.course, emailKey(DANA)), await said(at)], ["", []]);
    is("the room taken for them went back", await room(at), before);
    is("they are sent back to the lesson, which says so if the course is open to them", where, "/@lessonshop/course/P/L?c=erased");
    is("in each of the seven languages", Object.keys(LANGUAGES).map((language) => coursesWords(language).commentNotices.erased).filter((said, i, all) => /20/.test(said) && all.indexOf(said) === i).length, 7);
    is("control: another student still posts", [await post(at, HAL, { name: "Hal", text: "Hello." }), await said(at)], ["/@lessonshop/course/P/L?c=posted", ["Hal: Hello."]]);
  }

  part("Controls: nobody just deleted");
  {
    const at = await shop();
    is("a first comment keeps the name with it", [await post(at, DANA, { name: "Dana", text: "First." }), await said(at)], ["/@lessonshop/course/P/L?c=posted", ["Dana: First."]]);
    // The creator once asked for their own details as a buyer to be deleted: they still answer under their lessons.
    const list = at.store.listId!;
    redis.run(["HSET", suppressedKey(list), suppressionPrint(list, OWNER), String(Math.floor(Date.now() / 1000))]);
    is("the creator's comment is written without a print to ask", [await post(at, OWNER, { text: "Welcome." }), (await said(at)).length], ["/@lessonshop/course/P/L?c=posted", 2]);
  }

  part("A store with no list of deleted people whose one try of the day is used");
  {
    const at = await shop();
    const key = await ownerKey(storeRef(at.store));
    const kept = String(redis.run(["GET", key]));
    const without = JSON.parse(kept) as Record<string, unknown>;
    delete without.listId;
    redis.run(["SET", key, JSON.stringify(without)]);
    redis.run(["SET", `nl:list:try:${at.store.statsId}:${new Date().toISOString().slice(0, 10)}`, "1"]);
    is("the student is told nothing was posted, never a broken page", [await post(at, DANA, { name: "Dana", text: "Hello." }), await said(at)], ["503 Nothing was changed.", []]);
    redis.run(["SET", key, kept]);
    is("control: with its list back, it is posted", [await post(at, DANA, { name: "Dana", text: "Hello." }), await said(at)], ["/@lessonshop/course/P/L?c=posted", ["Dana: Hello."]]);
  }

  part("The two writes themselves");
  {
    const at = await shop();
    const list = at.store.listId!;
    const print = (value: string | number) => redis.run(["HSET", suppressedKey(list), suppressionPrint(list, DANA), String(value)]);
    const fence = await membersFence(at.store, [DANA], Date.now());
    const write = async (text: string, name: string | undefined, ranSeconds = 0) => {
      const result = await addComment({ courseId: at.course, lessonId: at.lesson, by: emailKey(DANA), text, name, room: at.store, fence: { ...fence!, ranSeconds } });
      return result.ok ? "written" : result.reason;
    };
    const now = Math.floor(Date.now() / 1000);
    print("yesterday");
    is("a print that does not read: no name is kept, and it is not said why", [await write("One.", "Dana"), await commenterName(at.course, emailKey(DANA)), await room(at)], ["unknown", "", 0]);
    print(now - DELETION_RUN_SECONDS - 30);
    is("the time the request already ran counts, for the name", [await write("Two.", "Dana", 60), await commenterName(at.course, emailKey(DANA))], ["erased", ""]);
    is("a deletion that is over does not stop somebody who came back", [await write("Three.", "Dana"), await said(at)], ["written", ["Dana: Three."]]);
    const kept = await room(at);
    is("and for the comment, once the name is there", [await write("Four.", undefined, 60), await room(at)], ["erased", kept]);
    print("yesterday");
    is("a print that does not read never lets a comment in, and the room goes back", [await write("Five.", undefined), await said(at), await room(at)], ["unknown", ["Dana: Three."], kept]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
