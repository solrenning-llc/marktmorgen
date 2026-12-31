/**
 * Each lesson and each file of a course is a target of at least 44 by 44 px (#4594; WCAG 2.2 SC 2.5.5, AAA). A lesson's
 * link in the course's outline, and a download's, was only as tall as its line of text, about 20 px, and a short title
 * such as "Intro" was narrow too. Each stands alone in its list, so the exception for a link in a sentence is not theirs.
 *
 * So do a course's certificate and its free lesson, a product's first pages, and "Mark it not done": each is alone in its
 * paragraph or its form, and was 17 to 38 px tall.
 *
 * The three real pages, drawn to HTML from a synthetic store and course on the in-memory Redis.
 */
import { NextRequest } from "next/server";
import { renderToReadableStream } from "react-dom/server";
import CoursePage from "@/app/[handle]/course/[product]/page";
import LessonPage from "@/app/[handle]/course/[product]/[lesson]/page";
import ProductPage from "@/app/[handle]/p/[product]/page";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { saveCourse, type Course } from "@/lib/course";
import { markLesson, mintPass, passCookieName, recordEnrollment } from "@/lib/learn";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setProductCourse, setProductFile, setProductPreview, setSubscription, storeFolder, storeForEmail } from "@/lib/store";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";
import { done, is, part } from "./check";

const OWNER = "taps@example.com";
const STUDENT = "student@example.com";

/** The classes of every link whose address holds `part`. */
const links = (html: string, part: string) => [...html.matchAll(/<a\b[^>]*>/g)].map((a) => a[0]).filter((a) => a.includes(part)).map((a) => /class="([^"]*)"/.exec(a)?.[1].split(" ") ?? []);
/** 44 px at least each way, on a box that takes a height, with the words in its middle. */
const large = (classes: string[]) => ["inline-block", "min-h-11", "min-w-11", "py-3"].every((name) => classes.includes(name));
/** The same height for words that stand alone in a paragraph or a form: a flex box of 44 px at least, its words in the middle. */
const tall = (classes: string[]) => ["inline-flex", "min-h-11", "items-center"].every((name) => classes.includes(name));

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "taps", "Taps", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_taps01", subscriptionId: "sub_taps01", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(OWNER, "Oil Painting", "", "49", null);
  if (!made.ok) throw new Error("no product");
  const id = made.product.id;
  const sheet = { pathname: `${await storeFolder(OWNER)}/worksheet.pdf`, name: "worksheet.pdf", bytes: 10, contentType: "application/pdf", addedAt: "2026-11-05T00:00:00.000Z" };
  const lesson = (n: number, files: unknown[] = []) => ({ id: `lesson00000${n}`, title: n === 1 ? "Intro" : `Lesson ${n}`, preview: true, video: null, files, link: null, hasBody: false, quiz: null });
  const course = {
    id: "c".repeat(32),
    certificate: true,
    startsAt: null,
    modules: [
      { id: "module000001", title: "Clay bodies", dripDays: 0, lessons: [lesson(1, [sheet, { ...sheet, name: "a.md" }])] },
      { id: "module000002", title: "Glazes", dripDays: 0, lessons: [lesson(2)] },
    ],
  } as unknown as Course;
  await saveCourse(course, ROOM, true);
  if (!(await setProductCourse(OWNER, id, { id: course.id, lessons: 2 })).ok) throw new Error("no course");
  const session = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const draw = async (page: (props: never) => Promise<unknown>, params: Record<string, string>, cookie = session) => {
    answering(new NextRequest(`https://marktmorgen.com/@taps/course/${id}`, { headers: { cookie } }));
    const stream = await renderToReadableStream((await page({ params: Promise.resolve({ handle: "@taps", product: id, ...params }), searchParams: Promise.resolve({}) } as never)) as React.ReactElement, { onError: () => {} });
    await stream.allReady;
    return new Response(stream).text();
  };

  part("The lesson's page");
  const html = await draw(LessonPage, { lesson: "lesson000001" });
  const outline = /<nav\b[^>]*aria-labelledby="in-this-course"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? "";
  is("both lessons of the outline", links(outline, "/lesson00000").map(large), [true, true]);
  is("both files", links(html, "/api/store/course/file").map(large), [true, true]);

  part("The course's own page");
  is("both lessons of the outline", links((await draw(CoursePage, {})).split("<ol").slice(1).join(""), "/lesson00000").map(large), [true, true]);

  // A box of its own is as wide as its longest word, unless a word may break anywhere: at 320 px "Lebensmittelversicherungsgesellschaft" ran out of the page.
  is("a long word in a title breaks inside its box", links((await draw(CoursePage, {})).split("<ol").slice(1).join(""), "/lesson00000").map((c) => c.includes("[overflow-wrap:anywhere]")), [true, true]);

  part("What stands alone in a paragraph or a form");
  is("the creator's link to the certificate that students get", links(await draw(CoursePage, {}), "/certificate/sample?product=").map(tall), [true]);
  is("a visitor's links to a free lesson: the one that offers it, and the outline's", links(await draw(CoursePage, {}, ""), "/lesson000001").map((c) => tall(c) || large(c)), [true, true]);
  const store = (await storeForEmail(OWNER))!;
  await recordEnrollment(store, STUDENT, id, Math.floor(Date.now() / 1000) - 60);
  await markLesson(course.id, STUDENT, "lesson000001", true, store, true);
  const studied = await draw(LessonPage, { lesson: "lesson000001" }, `${passCookieName(store)}=${await mintPass(store, STUDENT, "all")}`);
  const undo = /<form\b[^>]*"\/api\/store\/course\/progress"[\s\S]*?name="done" value="0"[\s\S]*?<\/form>/.exec(studied)?.[0] ?? "";
  is("a student's button that takes a lesson's mark off", [...undo.matchAll(/<button\b[^>]*class="([^"]*)"/g)].map((b) => tall(b[1].split(" "))), [true]);

  const book = await addProduct(OWNER, "Glaze Notes", "", "9", null);
  if (!book.ok) throw new Error("no book");
  if (!(await setProductFile(OWNER, book.product.id, sheet)).ok || !(await setProductPreview(OWNER, book.product.id, 3)).ok) throw new Error("no first pages");
  is("the first pages of a product's file", links(await draw(ProductPage, { product: book.product.id }), "/api/store/preview?").map(tall), [true]);
  answering(null);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
