/**
 * The daily "a new module opened" emails walked every course from the head of the list, with no end of their own. Once
 * they took all of the job's time, the courses at the end were reached on no day, and after three days their students'
 * emails were skipped for good; what the job does after the emails never ran (#4584).
 *
 * Synthetic stores and people, the in-memory Redis and a stand-in sender; time moves only when an email is asked for, and,
 * in the last part, when the job reads its list.
 */
import { NextRequest } from "next/server";
import { GET as cron, maxDuration } from "@/app/api/cron/courses/route";
import { KIND } from "@/lib/catalog";
import type { Course } from "@/lib/course";
import { emailKey, recordEnrollment, sendDripEmails } from "@/lib/learn";
import { addProduct, claimHandle, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

const real = Date.now;
let ahead = 0;
Date.now = () => real() + ahead;
const mail = installSesMailFixture({ onSes: () => { ahead += 1_000; return undefined; } });
const warned: string[] = [];
console.warn = (...said: unknown[]) => void warned.push(said.join(" "));
const DAY = 86_400;
/** The first of three days in a row whose number is a multiple of three, near today. */
const START = Math.floor(real() / 1000 / DAY / 3) * 3 * DAY + 11 * 3_600;
const lesson = { id: "lesson000001", title: "First", preview: false, video: null, files: [], link: null, hasBody: false, quiz: null };
type Row = { course: Course; store: Store; students: string[] };
const rows: Row[] = [];

/** A paying store with one course whose second week opened half a day before START for `n` students. */
async function shop(letter: string, n: number): Promise<Row> {
  const owner = `turn-${letter}@example.com`;
  await claimHandle(owner, `turnshop${letter}`, `Shop ${letter}`, "");
  await setSubscription(owner, { customerId: `cus_DripTurn${letter}01`, subscriptionId: `sub_DripTurn${letter}01`, active: true, tier: "pro", period: paidPeriod() });
  const course = { id: letter.repeat(32), certificate: false, startsAt: null, modules: [{ id: "module000002", title: "Week two", dripDays: 1, lessons: [lesson] }] } as unknown as Course;
  const product = { id: `prodturn000${letter}`, title: "The Course", summary: "", priceCents: 6900, createdAt: 1, course: { id: course.id } };
  const kept = (await storeForEmail(owner))!;
  const store = { ...kept, catalog: { ...kept.catalog, items: [{ id: product.id, kind: KIND.paid | KIND.course, options: [] }], inline: [product] } } as unknown as Store;
  const students: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const email = `student-${letter}-${i}@example.com`;
    students.push(email);
    await recordEnrollment(store, email, product.id, START - 36 * 3600);
    redis.run(["HSET", `nl:course:${course.id}:students`, emailKey(email), JSON.stringify({ e: email, s: START - 36 * 3600, l: START - i })]);
  }
  redis.run(["SADD", "nl:courses:drip", `${course.id}|${store.handle}|${product.id}`]);
  const row = { course, store, students };
  rows.push(row);
  return row;
}
function fresh(): void {
  redis.clear();
  mail.configure();
  mail.clearCaptured();
  mail.setSesOutcome("ok");
  rows.length = 0;
}
/** The run of day `day`, which starts nothing new after `seconds` (a second an email). */
const run = (day: number, seconds?: number) =>
  sendDripEmails(
    async (handle) => rows.find((r) => r.store.handle === handle)?.store ?? null,
    async (id) => rows.find((r) => r.course.id === id)?.course ?? null,
    "https://marktmorgen.com",
    START + day * DAY,
    seconds === undefined ? undefined : Date.now() + seconds * 1000,
  );
const got = (row: Row) => row.students.map((email) => mail.sent.filter((m) => m.to.includes(email)).length);

async function main(): Promise<void> {
  part("A run has time for one course of three");
  fresh();
  // Listed out of order: the walk has an order of its own.
  const [c, a, b] = [await shop("c", 2), await shop("a", 2), await shop("b", 2)];
  is("the first day", [await run(0, 2), got(a), got(b), got(c)], [{ sent: 2, courses: 1 }, [1, 1], [0, 0], [0, 0]]);
  is("the next day starts at the second", [await run(1, 2), got(a), got(b), got(c)], [{ sent: 2, courses: 1 }, [1, 1], [1, 1], [0, 0]]);
  is("and the last day at the third", [await run(2, 2), got(a), got(b), got(c)], [{ sent: 2, courses: 1 }, [1, 1], [1, 1], [1, 1]]);

  part("Time is over inside a course");
  fresh();
  const long = await shop("d", 5);
  warned.length = 0;
  is("it stops at the next student", [(await run(0, 2)).sent, got(long)], [2, [1, 1, 0, 0, 0]]);
  is("and says so in the log, once", warned.filter((line) => line.startsWith("the drip emails' time is over")).length, 1);
  is("and goes on the next day, nobody twice", [(await run(1, 9)).sent, got(long)], [3, [1, 1, 1, 1, 1]]);

  part("With time for all");
  fresh();
  const both = [await shop("e", 2), await shop("f", 3)];
  is("every course, whatever the day", [await run(2), ...both.map(got)], [{ sent: 5, courses: 2 }, [1, 1], [1, 1, 1]]);

  part("The job itself leaves time for what comes after the emails");
  fresh();
  const owner = "turn-job@example.com";
  await claimHandle(owner, "turnjob", "Turn Job", "");
  await setSubscription(owner, { customerId: "cus_DripTurnJob01", subscriptionId: "sub_DripTurnJob01", active: true, tier: "pro", period: paidPeriod() });
  const made = await addProduct(owner, "The Course", "", "49", null);
  if (!made.ok) throw new Error("no product");
  const pipeline = redis.pipeline.bind(redis);
  let asked = 0;
  let slow = 199_000;
  // How long reading the list of courses takes, of the time that the emails may take.
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "SMEMBERS" && commands[0][1] === "nl:courses:drip") {
      ahead += slow;
      return [[`${"9".repeat(32)}|turnjob|${made.product.id}`]];
    }
    if (commands.some((command) => command[0] === "SREM" && command[1] === "nl:courses:drip")) asked += 1;
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const job = async () => {
    asked = 0;
    const answer = (await (await cron(new NextRequest("http://localhost/api/cron/courses"))).json()) as Record<string, unknown>;
    return [asked, answer.ok, answer.sent, answer.courses, answer.unusedUploads];
  };
  is("199 seconds in, the course is opened", await job(), [1, true, 0, 0, 0]);
  slow = 200_000;
  is("200 seconds in, no course is opened, and the rest of the job runs", await job(), [0, true, 0, 0, 0]);
  redis.pipeline = pipeline;
  is("within the function's own time, with room", maxDuration, 300);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
