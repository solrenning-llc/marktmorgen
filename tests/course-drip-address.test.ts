/**
 * The "a new module opened" emails and a store that changes its address (lib/learn.ts, registerDrip and sendDripEmails;
 * app/api/cron/courses). The daily job kept each course under the store's address. A creator who renamed the store and
 * let the old address go lost every course kept under it: the job read "no such store", took the course off its list,
 * and the students were told of no module any more, with nothing said to the creator.
 *
 * Through the real job, rename and release. Synthetic only: the in-memory Redis and the synthetic SES.
 */
import { NextRequest } from "next/server";
import { GET as courses } from "@/app/api/cron/courses/route";
import { emptyCourse, saveCourse, type Course } from "@/lib/course";
import { emailKey, recordEnrollment, registerDrip } from "@/lib/learn";
import { readListing } from "@/lib/catalog";
import { addProduct, claimHandle, ensureStoreId, moveAccount, releaseHandle, renameHandle, setProductCourse, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";
import { done, is, part } from "./check";

const mail = installSesMailFixture();
process.env.CRON_SECRET = "drip-address-secret";
const OWNER = "drip-address@example.com";
const NEW_OWNER = "drip-address-new@example.com";
const LIST = "nl:courses:drip";
const NOW = Math.floor(Date.now() / 1000);
const HALF_A_DAY = 12 * 3_600;

async function main(): Promise<void> {
  let course = emptyCourse() as Course;
  let id = "";
  const store = async () => (await storeForEmail(OWNER))!;
  const listed = () => (redis.run(["SMEMBERS", LIST]) as string[]).sort();
  const place = (who: string) => `${course.id}|${who}|${id}`;
  /** A store with a course whose second module opens a day after a student starts. */
  const setUp = async () => {
    redis.clear();
    mail.configure();
    mail.clearCaptured();
    mail.setSesOutcome("ok");
    await claimHandle(OWNER, "firstname", "My Store", "");
    await ensureStoreId(OWNER);
    await setSubscription(OWNER, { customerId: "cus_dripaddr", subscriptionId: "sub_dripaddr", active: true, tier: "pro", period: paidPeriod() });
    const made = await addProduct(OWNER, "Sourdough at Home", "", "40");
    id = made.ok ? made.product.id : "";
    const start = emptyCourse();
    course = { ...start, modules: [{ ...start.modules[0], dripDays: 1, lessons: [{ id: "lesson000001", title: "First", preview: false, video: null, files: [], link: null, hasBody: false, quiz: null }] }] } as unknown as Course;
    is("the course is kept", (await setProductCourse(OWNER, id, { id: course.id, lessons: 1 })).ok, true);
    await saveCourse(course, await store(), true);
    await registerDrip(await store(), (await readListing(await store(), id))!, course);
  };
  let n = 0;
  /** A new student whose module opened half a day ago. */
  const student = async () => {
    n += 1;
    const email = `student-${n}@example.com`;
    const at = NOW - 86_400 - HALF_A_DAY;
    await recordEnrollment(await store(), email, id, at);
    redis.run(["HSET", `nl:course:${course.id}:students`, emailKey(email), JSON.stringify({ e: email, s: at, l: NOW })]);
    return email;
  };
  const job = () => courses(new NextRequest("https://marktmorgen.com/api/cron/courses", { headers: { authorization: "Bearer drip-address-secret" } }));
  const run = async () => (await (await job()).json()) as { courses?: number };
  const told = (email: string) => mail.sent.filter((m) => m.to.includes(email)).length;
  const move = async () => [(await renameHandle(OWNER, "secondname")).ok, (await releaseHandle(OWNER, "firstname")).ok];

  part("The store changes its address and lets the old one go");
  await setUp();
  const sid = (await store()).sid;
  is("the course is listed under the store's id", listed(), [place(sid)]);
  is("renamed, and the old address let go", await move(), [true, true]);
  const first = await student();
  is("the job runs", (await job()).status, 200);
  is("the student is told of the module, once", told(first), 1);
  is("the course stays on the list", listed(), [place(sid)]);

  part("A course listed under an address, from before");
  await setUp();
  redis.run(["DEL", LIST]);
  redis.run(["SADD", LIST, place("firstname")]);
  const second = await student();
  await job();
  is("its student is told", told(second), 1);
  is("it is now under the store's id alone", listed(), [place((await store()).sid)]);
  await move();
  const third = await student();
  await job();
  is("so a change of address after that loses nobody", [told(second), told(third)], [1, 1]);

  part("Listed both ways: looked at once");
  redis.run(["SADD", LIST, place("secondname")]);
  const fourth = await student();
  is("one course looked at, though it is listed twice", (await run()).courses, 1);
  is("told once, one place left", [told(fourth), listed()], [1, [place((await store()).sid)]]);

  part("Saved again, and turned back to opening at once");
  redis.run(["SADD", LIST, place("secondname")]);
  const listing = (await readListing(await store(), id))!;
  await registerDrip(await store(), listing, course);
  is("saved: the place under the address goes", listed(), [place((await store()).sid)]);
  redis.run(["SADD", LIST, place("secondname")]);
  await registerDrip(await store(), listing, { ...course, modules: [] });
  is("no module opens later any more: both places go", listed(), []);

  part("A store whose id leads nowhere yet keeps its address");
  await setUp();
  redis.run(["DEL", LIST]);
  redis.run(["DEL", `nl:store:id:${(await store()).sid}`]);
  await registerDrip(await store(), (await readListing(await store(), id))!, course);
  is("listed under the address", listed(), [place("firstname")]);
  const fifth = await student();
  await job();
  is("its student is told, and the place stays", [told(fifth), listed()], [1, [place("firstname")]]);

  part("Whether the id leads to the store does not read: the place stays under the address");
  const whole = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "EXISTS" && String(commands[0][1]).startsWith("nl:store:id:") ? ["odd"] : whole(commands))) as typeof redis.pipeline;
  await job();
  redis.pipeline = whole;
  is("listed as it was", listed(), [place("firstname")]);

  for (const [what, under] of [["the store's id", () => store().then((s) => s.sid as string)], ["its address", async () => "firstname"]] as const) {
    part(`The owner's address changes while the job looks for the store by ${what}`);
    await setUp();
    const who = await under();
    redis.run(["DEL", LIST]);
    redis.run(["SADD", LIST, place(who)]);
    const last = await student();
    const key = who === "firstname" ? "nl:store:handle:firstname" : `nl:store:id:${who}`;
    let moved = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await whole(commands);
      if (!moved && commands[0]?.[0] === "GET" && commands[0][1] === key) {
        moved = true;
        redis.pipeline = whole;
        await moveAccount(OWNER, NEW_OWNER);
      }
      return replies;
    }) as typeof redis.pipeline;
    const log = console.error;
    console.error = () => {};
    const answer = (await (await job()).json()) as { failed?: number };
    console.error = log;
    redis.pipeline = whole;
    is("said as failed, and the course stays on the list", [moved, answer.failed, listed()], [true, 1, [place(who)]]);
    await job();
    is("the next run tells its student", told(last), 1);
  }

  part("A store that is gone");
  await setUp();
  redis.run(["DEL", LIST]);
  redis.run(["SADD", LIST, `${course.id}|${"0".repeat(32)}|${id}`]);
  await job();
  is("its course comes off the list", listed(), []);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
