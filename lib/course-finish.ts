/**
 * A student finishing a course (added 12 October 2026): the moment the last
 * lesson of it is marked done, by a button, a quiz passed or work approved.
 *
 * It is the best moment a course has to offer the next thing — Kajabi and
 * Teachable both start automations on it — and until now nothing happened
 * then. Now the sequences that start "when someone finishes" a course
 * (lib/flows.ts, trigger "finished") start for that student, if they agreed
 * to hear from the creator; nobody else is written to.
 *
 * A student finishes once: a flag kept for 400 days says it happened, so a
 * lesson marked undone and done again does not start anything twice.
 *
 * Opening a course for the first time (added 17 October 2026) starts the
 * sequences that start "when someone opens" it, in the same way and once,
 * which is the welcome into a course that Kajabi and Teachable send.
 *
 *   nl:course:<courseId>:fin:<student>   "1", 400 days
 *   nl:course:<courseId>:open:<student>  "1", 400 days
 */
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { doneLessons, emailKey } from "@/lib/learn";
import { lessonsInOrder, readCourse } from "@/lib/course";
import { enroll } from "@/lib/flows";
import { exactReplies, UnknownReply } from "@/lib/redis-exact";
import { ensureListId, storeRef, type Store } from "@/lib/store";
import { isSuppressed } from "@/lib/suppression";
import { FINISH_KEEP_SECONDS } from "@/lib/course-finish-rules";

export { FINISH_KEEP_SECONDS };

const finishedKeyOf = (courseId: string, learner: string) => `nl:course:${courseId}:fin:${learner}`;
const openedKeyOf = (courseId: string, learner: string) => `nl:course:${courseId}:open:${learner}`;
const finishedKey = (courseId: string, email: string) => finishedKeyOf(courseId, emailKey(email));
const openedKey = (courseId: string, email: string) => openedKeyOf(courseId, emailKey(email));
/**
 * The commands answering 1 when this learner (lib/learn.ts emailKey) has a start or a finish mark in a course: two of a
 * dropped course's probes (lib/person-erasure.ts), since both marks are written with no student row (#4542 review).
 */
export const finishMarkProbes = (courseId: string, learner: string): (string | number)[][] => [["EXISTS", openedKeyOf(courseId, learner)], ["EXISTS", finishedKeyOf(courseId, learner)]];

/** How long a moment's mark lives once its sequences started: a student opens and finishes a course once. */
const KEPT_SECONDS = FINISH_KEEP_SECONDS;
/**
 * How long a mark lives while its sequences are being started. It becomes KEPT_SECONDS only once enroll went through,
 * so a start that failed and whose cleanup DEL was lost or answered in an unknown shape holds the moment for an hour
 * at the most, never 400 days (Codex G and X5 on #4301). Starting again after it is safe: a start is claimed per
 * person and sequence (lib/flows.ts startFlows).
 */
const CLAIM_SECONDS = 3_600;

/**
 * Takes a moment's mark for this invocation, starts its sequences and keeps the mark for good only when they started.
 * When starting failed, the mark goes; if that DEL is not confirmed, the short claim lets the mark lapse within the hour.
 */
async function claimAndStart(store: Store, email: string, key: string, start: () => Promise<boolean>): Promise<boolean> {
  const claim = await redisPipeline([["SET", key, "1", "NX", "EX", CLAIM_SECONDS]]);
  if (!confirmedClaim(claim)) return false;
  // Starting the sequences failed on its way (enroll logged it): the mark goes, so the moment can start them when it
  // comes again; a start is claimed per person and sequence, never twice (lib/flows.ts startFlows).
  // Nor for somebody deleted from the store meanwhile (#4467), or not known not to be: looked at once the mark is there,
  // so a deletion that begins after this finds it, since it writes their print before it takes the marks.
  const deleted = await isDeleted(store, email).catch(() => true);
  if (deleted || !(await start())) {
    await redisPipeline([["DEL", key]]);
    return false;
  }
  // The sequences started: the mark is kept 400 days. An unconfirmed reply leaves the hour-long claim, after which the
  // same moment finds every sequence already claimed for this person and starts nothing twice.
  await redisPipeline([["EXPIRE", key, KEPT_SECONDS]]);
  return true;
}

/** Whether this person was deleted from the store. A store with no list yet is given one, as a deletion gives one. */
async function isDeleted(store: Store, email: string): Promise<boolean> {
  const listId = store.listId ?? (await ensureListId(storeRef(store)))?.listId;
  return !listId || (await isSuppressed(listId, email));
}

/** Only a complete, own acknowledgement confirms this invocation took the claim. */
function confirmedClaim(reply: unknown): boolean {
  if (!Array.isArray(reply) || reply.length !== 1) return false;
  const slot = Object.getOwnPropertyDescriptor(reply, "0");
  return slot !== undefined && Object.hasOwn(slot, "value") && slot.value === "OK";
}

/**
 * After a student opens a course: the first time, starts what opening it
 * starts (lib/flows.ts, trigger "started"). Never throws: opening a lesson
 * must never fail on what comes after it.
 */
export async function noteIfOpened(store: Store, productId: string, courseId: string, email: string): Promise<boolean> {
  try {
    if (!email || !isRedisConfigured()) return false;
    return await claimAndStart(store, email, openedKey(courseId, email), () => enroll(store, email, { joined: false, started: productId }));
  } catch (error) {
    console.error("noting an opened course failed", error);
    return false;
  }
}

/**
 * After a lesson is marked done: whether that finished the course for this
 * student, the first time, and if so starts what finishing starts. Never
 * throws: a lesson marked done must never fail on what comes after it.
 */
export async function noteIfFinished(store: Store, productId: string, courseId: string, email: string): Promise<boolean> {
  try {
    if (!email || !isRedisConfigured()) return false;
    const course = await readCourse(courseId);
    const lessons = course ? lessonsInOrder(course).map(({ lesson }) => lesson.id) : [];
    if (!lessons.length) return false;
    const done = await doneLessons(courseId, email);
    if (!lessons.every((id) => done.has(id))) return false;
    return await claimAndStart(store, email, finishedKey(courseId, email), () => enroll(store, email, { joined: false, finished: productId }));
  } catch (error) {
    console.error("noting a finished course failed", error);
    return false;
  }
}

/** Forgets the marks that one person opened and finished these courses (lib/person-erasure.ts). */
export async function forgetFinishPerson(courseIds: string[], email: string): Promise<number> {
  if (!courseIds.length || !isRedisConfigured()) return 0;
  const what = "the deletion of a person's course opening and finishing marks";
  const keys = [...new Set(courseIds.flatMap((courseId) => [finishedKey(courseId, email), openedKey(courseId, email)]))];
  const [gone] = exactReplies(
    await redisPipeline([["DEL", ...keys]]),
    1,
    what,
  );
  if (typeof gone !== "number" || !Number.isSafeInteger(gone) || gone < 0 || gone > keys.length) throw new UnknownReply(what);
  return gone;
}
