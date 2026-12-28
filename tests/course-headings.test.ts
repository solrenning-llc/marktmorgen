/**
 * A course's own structure is headings, and a lesson's outline is a named navigation (#4595; WCAG 2.2 SC 1.3.1, 2.4.1,
 * 2.4.10). "In this course", each module's title and "Downloads" were paragraphs drawn to look like headings, so a
 * screen reader's list of headings skipped them all and its list of landmarks had no course outline.
 *
 * The two real pages, drawn to HTML from a synthetic store and course on the in-memory Redis, in English and in German.
 */
import { NextRequest } from "next/server";
import { renderToReadableStream } from "react-dom/server";
import CoursePage from "@/app/[handle]/course/[product]/page";
import LessonPage from "@/app/[handle]/course/[product]/[lesson]/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { coursesWords } from "@/lib/buyer-words/courses";
import { saveCourse, type Course } from "@/lib/course";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setProductCourse, setLanguage, setSubscription, storeFolder } from "@/lib/store";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";
import { done, is, part } from "./check";

const OWNER = "headings@example.com";

/** The words of a piece of a page: what stands after each tag, or React's empty comment, closes. */
const text = (html: string) =>
  html.split("<").map((piece, at) => (at === 0 ? piece : piece.slice(piece.indexOf(">") + 1))).join("").replace(/\s+/g, " ").trim();
/** Every heading of a page in order: its level and its words. */
const headings = (html: string) => [...html.matchAll(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/g)].map((h) => `${h[1]} ${text(h[2])}`);
/** The name each navigation landmark takes from a heading of the page. */
const namedByHeading = (html: string) =>
  [...html.matchAll(/<nav\b[^>]*aria-labelledby="([^"]+)"/g)].map((nav) => text(new RegExp(`<h[1-6]\\b[^>]*id="${nav[1]}"[^>]*>([\\s\\S]*?)</h`).exec(html)?.[1] ?? ""));

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "headings", "Headings", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_headings01", subscriptionId: "sub_headings01", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(OWNER, "Oil Painting", "", "49", null);
  if (!made.ok) throw new Error("no product");
  const id = made.product.id;
  const sheet = { pathname: `${await storeFolder(OWNER)}/worksheet.pdf`, name: "worksheet.pdf", bytes: 10, contentType: "application/pdf", addedAt: "2026-11-05T00:00:00.000Z" };
  const lesson = (n: number, files: unknown[] = []) => ({ id: `lesson00000${n}`, title: `Lesson ${n}`, preview: true, video: null, files, link: null, hasBody: false, quiz: null });
  const course = {
    id: "c".repeat(32),
    certificate: false,
    startsAt: null,
    modules: [
      { id: "module000001", title: "Clay bodies", dripDays: 0, lessons: [lesson(1, [sheet])] },
      { id: "module000002", title: "Glazes", dripDays: 0, lessons: [lesson(2)] },
    ],
  } as unknown as Course;
  await saveCourse(course, ROOM, true);
  if (!(await setProductCourse(OWNER, id, { id: course.id, lessons: 2 })).ok) throw new Error("no course");
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const draw = async (page: (props: never) => Promise<unknown>, params: Record<string, string>) => {
    answering(new NextRequest(`https://marktmorgen.com/@headings/course/${id}`, { headers: { cookie } }));
    const stream = await renderToReadableStream((await page({ params: Promise.resolve({ handle: "@headings", product: id, ...params }), searchParams: Promise.resolve({}) } as never)) as React.ReactElement, { onError: () => {} });
    await stream.allReady;
    return new Response(stream).text();
  };

  for (const language of ["en", "de"] as const) {
    part(`In ${language}`);
    if (language !== "en") await setLanguage(OWNER, language);
    const w = coursesWords(language);
    const modules = [`3 ${w.module(1)} Clay bodies`, `3 ${w.module(2)} Glazes`];
    const html = await draw(LessonPage, { lesson: "lesson000001" });
    const list = headings(html);
    is("the lesson, then its downloads one level below", [list[0], list.includes(`2 ${w.downloads}`)], ["1 Lesson 1", true]);
    const at = list.indexOf(`2 ${w.inThisCourse}`);
    is("the outline's heading, then each module one level below it", list.slice(at, at + 3), [`2 ${w.inThisCourse}`, ...modules]);
    is("the outline is a navigation, named by its heading", namedByHeading(html).includes(w.inThisCourse), true);
    is("and holds the lessons", /<nav\b[^>]*aria-labelledby="in-this-course"[\s\S]*?Lesson 1[\s\S]*?Lesson 2[\s\S]*?<\/nav>/.test(html), true);
    const front = headings(await draw(CoursePage, {}));
    const inside = front.indexOf(`2 ${w.inside}`);
    is("on the course's own page, the modules under what is inside", front.slice(inside, inside + 3), [`2 ${w.inside}`, ...modules]);
  }
  answering(null);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
