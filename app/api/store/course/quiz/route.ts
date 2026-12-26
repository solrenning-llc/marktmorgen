import { windowId } from "@/lib/allowance-window";
import type { NextRequest } from "next/server";
import { DataRoomError } from "@/lib/store-data";
import { DATA_FULL_BUYER_WORDS } from "@/lib/store-data-rules";
import { cookies } from "next/headers";
import { NoDeletedList, membersFence } from "@/lib/erasure-fence";
import { originFrom } from "@/lib/request-origin";
import { fromAnotherSite } from "@/lib/studio-route";
import { normaliseHandle, storeForHandle } from "@/lib/store";
import { findLesson, isOpen, readCourse } from "@/lib/course";
import { courseAccess, emailKey, markLesson } from "@/lib/learn";
import { MAX_QUESTIONS, heldBack, passedForGate, readAnswers, readQuizFor, submitQuiz } from "@/lib/quiz";
import { clientAddress, limited, limitUnknownResponse, withinLimit } from "@/lib/request-guard";
import { restingAway, takeBuyerRead } from "@/lib/buyer-actions";
import { QUIZ_TRIES_PER_CONNECTION_MINUTE, QUIZ_TRIES_PER_STUDENT_HOUR, QUIZ_TRY_UNITS } from "@/lib/quiz-usage-rules";
import { readCourseListing } from "@/lib/catalog";
import { noteIfFinished } from "@/lib/course-finish";

/**
 * "Check my answers": marks one try at a lesson's quiz and goes back to the
 * lesson with the result. A plain form, so it works without scripts.
 *
 * Only a student the lesson is open for can answer, and the creator looking
 * at their own course is shown the answers instead of being marked. Passing
 * marks the lesson done, which is what the course's progress and its
 * certificate count.
 *
 * A try is limited per connection, then takes QUIZ_TRY_UNITS of the store's
 * public requests on the buyers' side before the listing, the student's
 * access or the course is read, and is limited per student before the quiz is
 * read. It never takes one of the store's buyer actions: the 1,000 monthly
 * submissions the quiz editor promises are counted on their own, marked tries
 * only (lib/quiz.ts, QUIZ_TRY).
 */
export async function POST(request: NextRequest) {
  // When this request began: nothing of a student deleted from the store in the last minutes or since is kept (lib/erasure-fence.ts).
  const startedAt = Date.now();
  const origin = originFrom(request);
  if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });

  let form: FormData;
  try {
    form = await (await limited(request, 8_000)).formData();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const handle = normaliseHandle(String(form.get("handle") ?? ""));
  const productId = String(form.get("product") ?? "").slice(0, 40);
  const lessonId = String(form.get("lesson") ?? "").slice(0, 20);
  const store = handle ? await storeForHandle(handle) : null;
  if (!store) return new Response("Not found.", { status: 404 });
  // Nothing was counted; the answer says how long to wait before sending it again.
  const slow = (wait: string, seconds: number) => new Response(`Too many quiz answers were sent. Nothing was counted. Please wait ${wait} and send your answers again.`, { status: 429, headers: { "Cache-Control": "no-store", "Retry-After": String(seconds) } });
  if (!(await withinLimit("quiz-connection", `${store.sid}|${clientAddress(request)}`, QUIZ_TRIES_PER_CONNECTION_MINUTE, 60))) return slow("one minute", 60);
  // Paid for before anything of the course is read, from the store's public requests (a try sends at most two later pages' commands).
  if (!(await takeBuyerRead(store, QUIZ_TRY_UNITS))) return restingAway(origin, store);
  const product = await readCourseListing(store, productId);
  if (!product?.course) return new Response("Not found.", { status: 404 });
  const base = `${origin}/@${store.handle}/course/${product.id}`;
  const away = (path: string) => new Response(null, { status: 303, headers: { Location: path, "Cache-Control": "no-store" } });

  const course = await readCourse(product.course.id);
  const access = await courseAccess(store, product, await cookies(), course);
  const found = course ? findLesson(course, lessonId) : null;
  if (access.state !== "open" || !course || !found || !isOpen(course, found.unit, access.start)) return away(base);
  if (access.learner.owner) return away(`${base}/${lessonId}#quiz`);

  const who = emailKey(access.learner.email);
  if (!(await withinLimit("quiz-student", `${store.sid}|${who}`, QUIZ_TRIES_PER_STUDENT_HOUR, 3_600))) return slow("one hour", 3_600);
  // A lesson a required quiz still holds shut cannot be answered from here either.
  if (heldBack(course, await passedForGate(course.id, who)).has(lessonId)) return away(base);
  const quiz = await readQuizFor(course.id, lessonId);
  if (!quiz || !found.lesson.quiz) return away(`${base}/${lessonId}`);

  let result: Awaited<ReturnType<typeof submitQuiz>>;
  try {
    // The question ids the page showed, so a try drawn from a bank is marked on those (lib/quiz.ts).
    const shown = String(form.get("shown") ?? "").split(",").filter(Boolean).slice(0, MAX_QUESTIONS);
    result = await submitQuiz(course.id, lessonId, who, quiz, readAnswers(quiz, form), store.sid, windowId(store), store, shown, await membersFence(store, [access.learner.email], startedAt));
  } catch (error) {
    // No room in the store's data room: the try was not counted (lib/store-data.ts).
    if (error instanceof DataRoomError) return new Response(DATA_FULL_BUYER_WORDS, { status: 409, headers: { "Cache-Control": "no-store" } });
    // No list of deleted people to ask: no try was counted, and it can be sent again (lib/erasure-fence.ts).
    if (error instanceof NoDeletedList) return limitUnknownResponse();
    throw error;
  }
  if (!result.ok && result.reason === "usage_limit") return new Response("This store has reached its monthly quiz submission allowance. It resets at the start of the next UTC month.", { status: 429, headers: { "Cache-Control": "no-store" } });
  if (!result.ok && result.reason === "unavailable") return new Response("Quiz submissions are temporarily unavailable. Please try again later.", { status: 503, headers: { "Cache-Control": "no-store" } });
  // Deleted while this request ran: what anyone the course is not open to is told, and nothing was counted.
  if (!result.ok && result.reason === "erased") return away(base);
  // Too soon after the last try, or questions that are no longer this try's:
  // nothing was counted, and the lesson says why.
  if (!result.ok && result.reason === "wait") return away(`${base}/${lessonId}#quiz`);
  if (!result.ok && result.reason === "stale") return away(`${base}/${lessonId}?quiz=stale#quiz`);
  if (result.ok && result.grade.passed) {
    // Deleted since the quiz was counted: nothing more is written, and they are told what the course is to them now.
    if ((await markLesson(course.id, access.learner.email, lessonId, true, store, true, await membersFence(store, [access.learner.email], startedAt))) === "erased") return away(base);
    await noteIfFinished(store, product.id, course.id, access.learner.email, startedAt);
  }
  return away(`${base}/${lessonId}?quiz=marked#quiz`);
}
