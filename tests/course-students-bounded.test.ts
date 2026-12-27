/**
 * The studio's course page reads its students a page at a time (#4304). It read every student of the course on each
 * draw, then what each of the first 500 had done, and their quizzes: about 1,000 commands at 600 students, for a page
 * priced at STUDIO_PAGE_UNITS studio requests.
 *
 * The real page, drawn for its creator from synthetic students in the in-memory Redis; nothing outside is reached.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { renderToReadableStream } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { createElement, useState } from "react";
import StudioCoursePage from "@/app/studio/course/[product]/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { type Course, saveCourse } from "@/lib/course";
import { emailKey } from "@/lib/learn";
import { allowanceUsed } from "@/lib/store-allowance";
import { STUDENTS_SHOWN, progressHref, studentsAsked, studentsHref } from "@/lib/student-pages";
import { STUDENTS_BY_DATE } from "@/lib/student-bulk-rules";
import { STUDIO_PAGE_UNITS } from "@/lib/studio-allowance-rules";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setProductCourse, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { mount } from "./client-hooks";
import { OnceInAddress } from "@/components/once-in-address";

globalThis.fetch = (async () => Response.json({ object: "list", data: [], has_more: false })) as typeof fetch;
const OWNER = "bounded-students@example.com";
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
  part("The page asked for");
  is("a page, a part, the counts", [studentsAsked({ students: "3" }), studentsAsked({ students: "after-512" }), studentsAsked({ progress: "count" })], [{ page: 3, after: "0", counted: false }, { page: 0, after: "512", counted: false }, { page: 0, after: "0", counted: true }]);
  const first = { page: 0, after: "0", counted: false };
  is("anything else is the first page", ["-1", "1.5", "12345", "after-", "after-x", ["2"]].map((students) => studentsAsked({ students, progress: "1" })), Array(6).fill(first));
  const queryOf = (href: string) => Object.fromEntries(new URL(href, "https://marktmorgen.com").searchParams);
  const at = { store: "s1", work: "all", certs: "1", students: "2", progress: "count" };
  is("another page keeps the other choices, never the paid count", queryOf(studentsHref({ sid: "s1" }, "p1", at, "3")), { store: "s1", work: "all", certs: "1", students: "3" });
  is("the first page writes none", queryOf(studentsHref({ sid: "s1" }, "p1", at, null)), { store: "s1", work: "all", certs: "1" });
  is("the count keeps the page it is asked from", queryOf(progressHref({ sid: "s1" }, "p1", { students: "2" })), { store: "s1", students: "2", progress: "count" });

  redis.clear();
  process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
  await claimHandle(OWNER, "boundedstudents", "Bounded School", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_BoundedStudents1", subscriptionId: "sub_BoundedStudents1", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(OWNER, "Writing course", "Learn to write", "49", null);
  if (!made.ok) throw new Error("no product");
  const lesson = { id: LESSON, title: "Welcome", preview: false, video: null, files: [], link: null, hasBody: false, quiz: { questions: 1, passPercent: 100, attempts: 1, required: true } } as unknown as Course["modules"][number]["lessons"][number];
  const course: Course = { id: "ab".repeat(16), certificate: false, startsAt: null, modules: [{ id: "aa".repeat(6), title: "Part 1", dripDays: 0, lessons: [lesson] }] };
  await setProductCourse(OWNER, made.product.id, { id: course.id, lessons: 1 });
  const store = (await storeForEmail(OWNER))!;
  await saveCourse(course, store);
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;

  const name = (i: number) => `s${String(i).padStart(5, "0")}@example.com`;
  /** `count` students, each here a day after the one before; one in three finished, one in two passed the quiz. */
  const seat = (count: number) => {
    redis.run(["DEL", `nl:course:${course.id}:students`]);
    for (let i = 1; i <= count; i += 1) {
      redis.run(["HSET", `nl:course:${course.id}:students`, emailKey(name(i)), JSON.stringify({ e: name(i), s: T0, l: T0 + i * 86_400 })]);
      if (i % 3 === 0) redis.run(["SADD", `nl:course:${course.id}:done:${emailKey(name(i))}`, LESSON]);
      if (i % 2 === 0) redis.run(["SADD", `nl:course:${course.id}:passed:${emailKey(name(i))}`, LESSON]);
    }
  };
  /** The page drawn: who it lists, its figures, its links, and what it asked of the database for students. */
  const draw = async (query: Record<string, string> = {}) => {
    answering(new NextRequest(`https://marktmorgen.com/studio/course/${made.product.id}`, { headers: { host: "marktmorgen.com", cookie } }));
    const before = await allowanceUsed(store, "studio");
    sent = [];
    const node = await StudioCoursePage({ params: Promise.resolve({ product: made.product.id }), searchParams: Promise.resolve({ store: store.sid!, ...query }) });
    const all = sent.length;
    const asked = sent.filter((c) => /:(students|blocked|done:.*|passed:.*)$/.test(String(c[1]))).length;
    const units = Number(await allowanceUsed(store, "studio")) - Number(before);
    const router = { push() {}, replace() {}, refresh() {}, back() {}, forward() {}, prefetch() {} };
    const stream = await renderToReadableStream(createElement(AppRouterContext.Provider, { value: router as never }, node), { onError: () => {} });
    await stream.allReady;
    const html = (await new Response(stream).text()).replace(/<!-- -->/g, "").replace(/&#x27;/g, "'").replace(/&amp;/g, "&");
    const section = html.slice(html.indexOf('aria-labelledby="students-title"'));
    const link = (text: string) => new RegExp(`href="([^"]*)"[^>]*>${text}`).exec(section)?.[1] ?? null;
    return {
      text: section.replace(/<[^>]+>/g, "|"),
      listed: [...section.matchAll(/s(\d{5})@example\.com<\/td>/g)].map((m) => Number(m[1])),
      figures: [...section.matchAll(/tabular-nums">(\d+)<\/p><p[^>]*>([^<]+)</g)].map((m) => [m[2], Number(m[1])]),
      more: link("More students"),
      back: link("(?:Students before these|First page of students)"),
      count: link("Count how many finished"),
      units,
      all,
      asked,
    };
  };
  const down = (from: number, count: number) => Array.from({ length: count }, (_, i) => from - i);

  part("One page of students");
  seat(3);
  const few = await draw();
  is("all of them, the last here first, with their progress counted", [few.listed, few.figures], [[3, 2, 1], [["opened it", 3], ["finished a lesson", 1], ["finished it all", 1]]]);
  is("no other page, and nothing to pay for", [few.more, few.back, few.count, few.units], [null, null, null, STUDIO_PAGE_UNITS]);
  seat(STUDENTS_SHOWN);
  const full = await draw();
  is("a full page is counted too", [full.listed.length, full.figures.length, full.more], [STUDENTS_SHOWN, 3, null]);

  part("More than a page");
  seat(60);
  const one = await draw();
  is("the last 25 here", [one.listed, one.figures], [down(60, 25), [["opened it", 60]]]);
  is("which ones is said", one.text.includes("Students 1 to 25 of 60, the last here first."), true);
  const two = await draw(queryOf(one.more!));
  is("the next 25, and back to the first with no page in the address", [two.listed, queryOf(two.back!).students], [down(35, 25), undefined]);
  const three = await draw(queryOf(two.more!));
  is("the last ten, and nothing after", [three.listed, three.more, queryOf(three.back!).students], [down(10, 10), null, "1"]);
  const past = await draw({ students: "9" });
  is("a page past the end says so, never that nobody came", [past.listed, past.text.includes("No students on this page."), past.text.includes("No students yet")], [[], true, false]);

  part("Who finished, when it is asked for");
  is("the link says what it takes", one.text.includes("Count how many finished (uses 3 studio requests)"), true);
  const counted = await draw(queryOf(two.count!));
  is("counted over everyone, on the page it was asked from, and paid for", [counted.figures, counted.listed, counted.units, counted.count], [[["opened it", 60], ["finished a lesson", 20], ["finished it all", 20]], down(35, 25), STUDIO_PAGE_UNITS + 3, null]);
  is("another page does not count again", queryOf(counted.more!).progress, undefined);
  // The page itself is paid for before the students are counted (HLEN); what is taken after it is for the counts.
  swap = (batch) => (String(batch[0][0]).startsWith("INCR") && sent.some((c) => c[0] === "HLEN") ? [] : null);
  const unpaid = await draw({ progress: "count" });
  swap = null;
  is("not paid for: the page all the same, said, and nobody's progress read past the 25", [unpaid.listed.length, unpaid.figures.length, unpaid.text.includes("Who finished could not be counted just now."), unpaid.asked <= 2 * STUDENTS_SHOWN + 3], [25, 1, true, true]);

  part("The address no longer asks for them once they are drawn");
  for (const listening of [true, false]) {
    const address = { href: "https://marktmorgen.com/studio/course/x?store=1&progress=count&students=1#students-title" };
    const wrote: [unknown, string][] = [];
    const replaceState = (state: unknown, _: string, href: string) => {
      wrote.push([state, href]);
      address.href = href;
    };
    const history: Record<string, unknown> = listening ? { state: "next", replaceState } : Object.assign(Object.create({ replaceState }) as object, { state: "next" });
    const before = globalThis.window;
    Object.assign(globalThis, { window: { location: address, history } });
    // The page draws it again in its place, as Next does when the same page is asked for with other words.
    let again: (n: number) => void = () => {};
    const keepAgain = (set: (n: number) => void) => void (again = set);
    const Page = () => {
      keepAgain(useState(0)[1]);
      return OnceInAddress({ name: "progress" });
    };
    const drawn = mount(Page as never, {} as never);
    if (!listening) history.replaceState = replaceState;
    await new Promise((resolve) => setTimeout(resolve, 5));
    const first = wrote.splice(0);
    // Pressed again on the same page, as after a count that failed.
    address.href = "https://marktmorgen.com/studio/course/x?store=1&progress=count&students=1#students-title";
    again(1);
    await (await drawn).settle();
    Object.assign(globalThis, { window: before });
    const clean = "https://marktmorgen.com/studio/course/x?store=1&students=1#students-title";
    is(`taken out, and told to the router ${listening ? "at once" : "when it listens"}`, first, listening ? [[null, clean]] : [["next", clean], [null, clean]]);
    is("asked for again on the same page: taken out again", wrote, [[null, clean]]);
  }
  const page = readFileSync(join(process.cwd(), "app/studio/course/[product]/page.tsx"), "utf8");
  is("on the page whenever the counts were asked for", page.includes('{asked.counted ? <OnceInAddress name="progress" /> : null}'), true);

  part("A record that does not read, in a list put by date");
  for (const [count, torn, listed] of [[3, 1, 2], [3, 3, 0], [60, 40, 20]]) {
    seat(count);
    for (let i = 1; i <= torn; i += 1) redis.run(["HSET", `nl:course:${course.id}:students`, emailKey(name(i)), "{"]);
    const some = await draw();
    const said = torn === 1 ? "One student could not be shown here: their record" : `${torn} students could not be shown here: their records`;
    is(`${torn} of ${count}: said, all counted as here, never nobody, and who finished is neither counted nor offered`, [some.listed.length, some.figures, some.text.includes(said), some.text.includes("So who finished is not counted."), some.text.includes("No students yet"), some.count], [listed, [["opened it", count]], true, true, false, null]);
  }

  part("A record that is no student's hides nobody else");
  for (const row of ["null", "{}", "5", '"x"', "[]", '{"e":"","s":1,"l":1}', '{"e":"a@example.com"}']) {
    seat(3);
    redis.run(["HSET", `nl:course:${course.id}:students`, emailKey(name(1)), row]);
    const some = await draw();
    is(`${row}: said, and the two others listed`, [some.listed, some.text.includes("One student could not be shown here: their record")], [[3, 2], true]);
  }

  part("A student deleted, or one who joins, while the page is drawn");
  for (const [what, change, listed] of [
    ["deleted", () => redis.run(["HDEL", `nl:course:${course.id}:students`, emailKey(name(1))]), 2],
    ["joins", () => redis.run(["HSET", `nl:course:${course.id}:students`, emailKey(name(4)), JSON.stringify({ e: name(4), s: T0, l: T0 })]), 4],
  ] as const) {
    seat(3);
    swap = (batch) => {
      if (batch[0][0] === "HGETALL" && String(batch[0][1]).endsWith(":students")) change();
      return null;
    };
    const some = await draw();
    swap = null;
    is(`${what}: nobody is said to be unread, and who is there is counted`, [some.listed.length, some.figures[0], some.figures.length, some.text.includes("could not be shown here")], [listed, ["opened it", listed], 3, false]);
  }

  part("More than can be put by date in one draw");
  seat(STUDENTS_BY_DATE + 100);
  // The database gives a part of the hash and where the next begins, as Redis does.
  const rows = (redis.run(["HGETALL", `nl:course:${course.id}:students`]) as string[]).slice();
  swap = (batch) => (batch[0][0] === "HSCAN" ? ([[batch[0][2] === "0" ? "77" : "0", batch[0][2] === "0" ? rows.slice(0, 50) : rows.slice(50, 100)], ...batch.slice(1).map((c) => redis.run(c))]) : null);
  const long = await draw();
  is("a part of them, and it says they are in no order", [long.listed.length, long.figures, long.text.includes("25 of 612 students. With this many, the pages are in no order.")], [25, [["opened it", 612]], true]);
  const next = await draw(queryOf(long.more!));
  is("the next part, and back to the first", [next.listed.length, next.listed.some((i) => long.listed.includes(i)), next.more, queryOf(next.back!).students], [25, false, null, undefined]);
  is("no count is offered", long.count, null);
  is("the rows are never read whole", sent.some((c) => c[0] === "HGETALL" && String(c[1]).endsWith(":students")), false);
  const kept = rows[1];
  rows[1] = "{";
  const torn = await draw();
  is("a record that does not read is said, and the others and the next part are there", [torn.listed.length, torn.text.includes("One student could not be shown here: their record could not be read."), Boolean(torn.more)], [24, true, true]);
  for (let i = 1; i < 50; i += 2) rows[i] = "{";
  const allTorn = await draw();
  is("nor does a whole part of them hide the next", [allTorn.listed.length, allTorn.text.includes("25 students could not be shown here"), allTorn.text.includes("No students to show on this page."), Boolean(allTorn.more)], [0, true, true, true]);
  rows[1] = kept;
  for (let i = 1; i < 60; i += 2) rows[i] = JSON.stringify({ e: name((i + 1) / 2), s: T0, l: T0 });
  // A part of 30, as Redis gives now and then, in a course where 201 were taken off: the five past a page are paid for.
  for (let i = 1; i <= 201; i += 1) redis.run(["SADD", `nl:course:${course.id}:blocked`, i <= 2 ? emailKey(name(i)) : `gone-${i}`]);
  swap = (batch) => (batch[0][0] === "HSCAN" ? ([["77", rows.slice(0, 60)], ...batch.slice(1).map((c) => redis.run(c))]) : null);
  const large = await draw();
  is("a larger part is listed whole, and paid for", [large.listed.length, large.units, large.all <= large.units * 20], [30, STUDIO_PAGE_UNITS + 1, true]);
  is("who was taken off is asked in one command", sent.filter((c) => String(c[1]).endsWith(":blocked") && c[0] !== "SCARD").map((c) => [c[0], c.length]), [["SMISMEMBER", 32]]);
  is("and two of them are shown as taken off", large.text.match(/Let back in/g)?.length ?? 0, 2);
  swap = null;
  redis.run(["DEL", `nl:course:${course.id}:blocked`]);
  is("a part of far more rows than asked for is said as not read", (await draw()).text.includes("The students could not be read just now."), true);

  part("What a draw asks of the database");
  is("the same at 60 students as at 25", [one.asked <= 2 * STUDENTS_SHOWN + 3, full.asked <= 2 * STUDENTS_SHOWN + 3, long.asked <= 2 * STUDENTS_SHOWN + 5], [true, true, true]);
  is("a page with a full list of students stays within what the page is priced at", [one.all, long.all].map((n) => n <= STUDIO_PAGE_UNITS * 20), [true, true]);

  part("An answer that does not read");
  seat(60);
  for (const answer of ["60", null, -1]) {
    swap = (batch) => (batch[0][0] === "HLEN" ? [answer] : null);
    const unread = await draw();
    is(`how many, answered ${JSON.stringify(answer)}: said, never nobody`, [unread.text.includes("The students could not be read just now."), unread.text.includes("No students yet")], [true, false]);
  }
  swap = null;
  seat(0);
  is("control: nobody", (await draw()).text.includes("No students yet"), true);
  answering(null);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
