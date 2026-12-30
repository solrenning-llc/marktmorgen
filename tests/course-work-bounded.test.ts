/**
 * The studio's course page reads the work waiting to be read in one command, and its students' addresses in another.
 * It asked for each on its own: two commands for each of the 50 it lists, on a page priced at STUDIO_PAGE_UNITS studio
 * requests, some 80 commands.
 *
 * The real page, drawn for its creator from synthetic work in the in-memory Redis; nothing outside is reached.
 */
import { NextRequest } from "next/server";
import { renderToReadableStream } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement } from "react";
import StudioCoursePage from "@/app/studio/course/[product]/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { type Course, saveCourse } from "@/lib/course";
import { emailKey, studentEmails } from "@/lib/learn";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setProductCourse, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";

globalThis.fetch = (async () => Response.json({ object: "list", data: [], has_more: false })) as typeof fetch;
const OWNER = "bounded-work@example.com";
const LESSON = "c1c1c1c1c1c1";
const T0 = 1_760_000_000;
const real = redis.pipeline.bind(redis);
let sent: (string | number)[][] = [];
let swap: ((batch: (string | number)[][]) => unknown[] | null) | null = null;
redis.pipeline = (async (batch: (string | number)[][]) => {
  sent.push(...batch);
  return swap?.(batch) ?? real(batch);
}) as typeof redis.pipeline;

async function main(): Promise<void> {
  redis.clear();
  process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
  await claimHandle(OWNER, "boundedwork", "Bounded School", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_BoundedWork00001", subscriptionId: "sub_BoundedWork00001", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(OWNER, "Writing course", "Learn to write", "49", null);
  if (!made.ok) throw new Error("no product");
  const lesson = { id: LESSON, title: "Welcome", preview: false, video: null, files: [], link: null, hasBody: false, quiz: null, task: { prompt: "Write a page.", review: true, gate: false, file: false } } as unknown as Course["modules"][number]["lessons"][number];
  const course: Course = { id: "ab".repeat(16), certificate: false, startsAt: null, modules: [{ id: "aa".repeat(6), title: "Part 1", dripDays: 0, lessons: [lesson] }] };
  await setProductCourse(OWNER, made.product.id, { id: course.id, lessons: 1 });
  const store = (await storeForEmail(OWNER))!;
  await saveCourse(course, store);
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const STUDENTS = `nl:course:${course.id}:students`;
  const WAITING = `nl:course:${course.id}:tasks:waiting`;
  const name = (i: number) => `w${String(i).padStart(3, "0")}@example.com`;
  const work = (i: number) => `nl:course:${course.id}:task:${LESSON}:sub:${emailKey(name(i))}`;
  const seat = (count: number) => {
    for (let i = 1; i <= count; i += 1) {
      redis.run(["HSET", STUDENTS, emailKey(name(i)), JSON.stringify({ e: name(i), s: T0, l: T0 })]);
      redis.run(["SET", work(i), JSON.stringify({ text: `Answer number ${i}.`, file: null, at: T0 + i, state: "waiting", feedback: "", reviewedAt: 0, tries: 1 })]);
      redis.run(["ZADD", WAITING, T0 + i, `${LESSON}|${emailKey(name(i))}`]);
    }
  };
  const draw = async () => {
    answering(new NextRequest(`https://marktmorgen.com/studio/course/${made.product.id}`, { headers: { host: "marktmorgen.com", cookie } }));
    sent = [];
    const node = await StudioCoursePage({ params: Promise.resolve({ product: made.product.id }), searchParams: Promise.resolve({ store: store.sid! }) });
    const asked = sent.filter((c) => String(c[1]).includes(":sub:") || (String(c[0]) === "HGET" && c[1] === STUDENTS) || (String(c[0]) === "HMGET" && c[1] === STUDENTS)).length;
    const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
    const stream = await renderToReadableStream(createElement(AppRouterContext.Provider, { value: router as never }, node), { onError: () => {} });
    await stream.allReady;
    const html = (await new Response(stream).text()).replace(/<!-- -->/g, "");
    return { asked, answers: [...html.matchAll(/Answer number (\d+)\./g)].map((m) => Number(m[1])), html };
  };
  const up = (count: number) => Array.from({ length: count }, (_, i) => i + 1);

  part("Work waiting to be read");
  seat(60);
  const page = await draw();
  is("the 50 that waited longest are listed", page.answers, up(50));
  is("one command for their work, one for their addresses", page.asked, 2);
  is("each student's address is there", up(50).filter((i) => !page.html.includes(name(i))), []);

  part("What does not read");
  redis.run(["HSET", STUDENTS, emailKey(name(2)), "{"]);
  redis.run(["HSET", STUDENTS, emailKey(name(3)), "null"]);
  redis.run(["HDEL", STUDENTS, emailKey(name(4))]);
  const keys = [1, 2, 3, 4, 5].map((i) => emailKey(name(i)));
  is("a row that does not read, or is not there, has no address; the others keep theirs", await studentEmails(course.id, keys), [name(1), null, null, null, name(5)]);
  is("nobody asked: nothing is read", [await studentEmails(course.id, []), sent.at(-1)?.[0]], [[], "HMGET"]);
  for (const [what, reply] of [["one short", [keys.slice(1).map((_, i) => JSON.stringify({ e: name(i + 2) }))]], ["not a list", ["OK"]], ["none", []]] as [string, unknown[]][]) {
    swap = () => reply;
    is(`an answer ${what}: no address, never another student's`, await studentEmails(course.id, keys), keys.map(() => null));
  }
  swap = (batch) => (batch[0]?.[0] === "HMGET" && batch[0][1] === STUDENTS ? [] : null);
  is("the work is listed all the same", (await draw()).answers, up(50));
  swap = null;
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
