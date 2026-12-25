/**
 * The students a course's studio page lists (#4304): STUDENTS_SHOWN at a time, so a draw reads about as much whatever
 * the course holds, as its certificates do (lib/certificate-pages.ts).
 *
 *   - Up to STUDENTS_BY_DATE students, their rows are read in one command and put by when each was last here; only the
 *     ones shown have their lessons read.
 *   - Past it, the rows themselves are too many for one draw: they are read a part at a time, in the order Redis keeps
 *     them (lib/learn.ts studentPage), and the page says that they are in no order.
 *
 * How many finished a lesson, or all of it, takes a read a student. With one page of students it is there already;
 * with more it is counted when the creator asks, and paid for in studio requests before it is read.
 */
import { courseHref } from "@/lib/certificate-pages";
import { type Course, lessonCount } from "@/lib/course";
import { type Student, studentCount, studentPage, studentsOf } from "@/lib/learn";
import type { Store } from "@/lib/store";
import { STUDENTS_BY_DATE, listUnits } from "@/lib/student-bulk-rules";

/** Students on one page of the list. */
export const STUDENTS_SHOWN = 25;
/**
 * HSCAN's COUNT is a hint: a part comes back with some rows more than asked for (30 for 25, seen on Redis 7.4), and
 * each is a command more. So fewer are asked for than a page shows; a part of more than STUDENTS_SHOWN all the same is
 * paid for in studio requests before it is read further, and one of more than PART_MOST is said as not read.
 */
const PART_COUNT = 20;
const PART_MOST = 4 * STUDENTS_SHOWN;

/** What the page's address asks for: a page of the list by date, or a part of a longer one; and the counts. */
export type StudentsAsked = { page: number; after: string; counted: boolean };

/** `?students=3` is a page, `?students=after-512` a part, `?progress=count` the counts; anything else, the first. */
export function studentsAsked(query: Record<string, string | string[] | undefined>): StudentsAsked {
  const at = typeof query.students === "string" ? query.students : "";
  const part = /^after-([0-9]{1,20})$/.exec(at);
  return { page: /^[0-9]{1,4}$/.test(at) ? Number(at) : 0, after: part ? part[1] : "0", counted: query.progress === "count" };
}

type Query = Record<string, string | string[] | undefined>;
/** The address of another page of the list, the first when `at` is null; the page's other choices kept. */
export const studentsHref = (store: Pick<Store, "sid">, productId: string, query: Query, at: string | null) => courseHref(store, productId, query, { students: at }, "students-title");
/** The address of the same page with the counts read. */
export const progressHref = (store: Pick<Store, "sid">, productId: string, query: Query) => courseHref(store, productId, query, { progress: "count" }, "students-title");

export type StudentsShown = {
  students: Student[];
  total: number;
  /** Students whose record could not be read, of this part when past STUDENTS_BY_DATE: said, and the others still shown. */
  unread: number;
  /** The first one's place in the list by date, from 1; null when the students are in no order. */
  from: number | null;
  /** `students=` of the page before and after this one: undefined when there is none, null for the first page. */
  before: string | null | undefined;
  after: string | undefined;
  /** How many finished a lesson and the whole course; null when not counted. */
  progress: { started: number; finished: number } | null;
  /** Studio requests that counting them takes; null when it is done, or cannot be done here (too many, or one unread). */
  progressUnits: number | null;
};

/**
 * One page of a course's students. `pay` is asked for the counts' studio requests before a page more is read; when it
 * says no, the list comes without them (or, for a part larger than a page, is said as not read). Null when Redis's answer cannot be read: unknown, never "nobody".
 */
export async function studentsShown(course: Course, asked: StudentsAsked, pay: (units: number) => Promise<boolean>): Promise<StudentsShown | null> {
  const count = await studentCount(course);
  if (count === null) return null;
  if (count > STUDENTS_BY_DATE) {
    let unread = 0;
    const allow = async (rows: number) => rows <= STUDENTS_SHOWN || (rows <= PART_MOST && (await pay(listUnits(rows - STUDENTS_SHOWN))));
    const part = await studentPage(course, asked.after, PART_COUNT, allow, (rows) => {
      unread = rows;
    });
    if (!part) return null;
    return {
      students: [...part.students].sort((a, b) => b.lastSeen - a.lastSeen),
      total: part.total,
      unread,
      from: null,
      before: asked.after === "0" ? undefined : null,
      after: part.next === "0" ? undefined : `after-${part.next}`,
      progress: null,
      progressUnits: null,
    };
  }
  const more = count > STUDENTS_SHOWN;
  const units = listUnits(count);
  const all = !more || (asked.counted && (await pay(units)));
  const start = asked.page * STUDENTS_SHOWN;
  const read = await (all ? studentsOf(course, STUDENTS_BY_DATE) : studentsOf(course, STUDENTS_SHOWN, start));
  if (!read) return null;
  const lessons = lessonCount(course);
  // Those whose record could not be read: said, and then nobody is counted, never a part shown as the whole.
  const { unread } = read;
  // Counted only over everyone: a list that grew past what was read meanwhile is never counted short.
  const whole = all && unread === 0 && read.students.length === read.total;
  return {
    students: all ? read.students.slice(start, start + STUDENTS_SHOWN) : read.students,
    total: read.total + unread,
    unread,
    from: start + 1,
    before: asked.page === 0 ? undefined : asked.page === 1 ? null : String(asked.page - 1),
    after: start + STUDENTS_SHOWN < read.total ? String(asked.page + 1) : undefined,
    progress: whole ? { started: read.students.filter((s) => s.done > 0).length, finished: read.students.filter((s) => lessons > 0 && s.done >= lessons).length } : null,
    progressUnits: whole || unread ? null : units,
  };
}
