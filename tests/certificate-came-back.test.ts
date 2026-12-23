/**
 * A student deleted from a store long ago who bought the course again and finished it gets their certificate (#6017).
 * Their print stays on the store's list of the deleted for good, so that the store never emails them again, and the
 * press took any print for a deletion under way (#4783): what it wrote was taken back and nothing was issued, on every
 * try. Now only a deletion that may still be running takes it back. The real route and the stand-in Redis; synthetic
 * people, nothing outside.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/course/certificate/route";
import { certificateOf, certificatesFor } from "@/lib/certificate";
import { editCourse, emptyCourse, saveCourse, type Course } from "@/lib/course";
import { emailKey, markLesson, mintPass, passCookieName, recordEnrollment } from "@/lib/learn";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setProductCourse, setSubscription, storeForEmail } from "@/lib/store";
import { DELETION_RUN_SECONDS, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const OWNER = "certback@example.com";
const STUDENT = "came.back@example.com";
const HOST = "marktmorgen.test";

async function main(): Promise<void> {
  redis.clear();
  globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
  await claimHandle(OWNER, "certback", "Night School", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_certback00001", subscriptionId: "sub_certback00001", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(OWNER, "Bookkeeping", "The basics", "49", null);
  if (!made.ok) throw new Error("no product");
  const empty = emptyCourse();
  const added = editCourse(empty, { op: "lesson-add", moduleId: empty.modules[0].id, title: "One" });
  if (!added.ok) throw new Error("no lesson");
  const course: Course = { ...added.course, certificate: true };
  const lessons = course.modules.flatMap((m) => m.lessons);
  await setProductCourse(OWNER, made.product.id, { id: course.id, lessons: lessons.length });
  const store = (await storeForEmail(OWNER))!;
  const listId = store.listId!;
  await saveCourse(course, store);
  await recordEnrollment(store, STUDENT, made.product.id, Math.floor(Date.now() / 1000) - 60);
  for (const lesson of lessons) await markLesson(course.id, STUDENT, lesson.id, true, store);
  const cookie = `${passCookieName(store)}=${await mintPass(store, STUDENT, "all")}`;
  const who = emailKey(STUDENT);

  const press = async () => {
    const form = new FormData();
    form.set("handle", store.handle);
    form.set("product", made.product.id);
    form.set("name", "Ana Lopes");
    const request = new NextRequest(`https://${HOST}/api/store/course/certificate`, { method: "POST", headers: { host: HOST, origin: `https://${HOST}`, cookie }, body: form });
    answering(request);
    const to = (await POST(request)).headers.get("location") ?? "";
    return to.includes("/certificate/") ? "issued" : to.replace(/^.*\/course\/[^?]*/, "the course");
  };
  const real = Date.now;
  const deletedAgo = (seconds: number) => redis.run(["HSET", suppressedKey(listId), suppressionPrint(listId, STUDENT), String(Math.floor(real() / 1000) - seconds)]);
  const kept = async () => [(await certificateOf(course.id, who)) !== null, (await certificatesFor(course.id))?.list.length ?? 0];

  part("A deletion that may still be running");
  deletedAgo(0);
  is("nothing is issued", await press(), "the course");
  is("and nothing kept", await kept(), [false, 0]);

  part("A press a minute long, begun while the deletion could still run");
  deletedAgo(DELETION_RUN_SECONDS - 30);
  const through = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some(([op, key]) => op === "SET" && String(key).startsWith("nl:cert:"))) Date.now = () => real() + 60_000;
    return through(commands);
  }) as typeof redis.pipeline;
  is("nothing is issued", await press(), "the course");
  Date.now = real;
  redis.pipeline = through;
  is("and nothing kept", await kept(), [false, 0]);

  part("A print that does not read");
  redis.run(["HSET", suppressedKey(listId), suppressionPrint(listId, STUDENT), "yesterday"]);
  is("unknown, never issued", await press().catch((error: Error) => error.name), "UnknownReplyError");
  is("and nothing kept", await kept(), [false, 0]);

  part("Deleted long ago, back, and finished");
  deletedAgo(DELETION_RUN_SECONDS + 5);
  is("issued", await press(), "issued");
  is("and kept, once", await kept(), [true, 1]);
  is("pressed again, it is the same one", [await press(), ...(await kept())], ["issued", true, 1]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
