/**
 * The daily job's "a new module opened" emails, bounded (#4584; lib/learn.ts, sendDripEmails; app/api/cron/courses).
 *
 * The run walked every course from the head of the list, one student after the other, with no end of its own: once it
 * reached the function's time limit, the courses at the end of the list were not reached that day nor on the next ones,
 * their students' emails were skipped for good after three days, and the sweeps after the emails never ran. One
 * exception ended the walk at the same course every day, a reply that did not read took a course off the list for good,
 * the students past the 5,000 most recent were never emailed, and a store with no email left had a mark written and
 * taken back for every student.
 *
 * Synthetic stores and people, the stand-in Redis and SES; time moves only when an email is asked for.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { GET as cron, maxDuration } from "@/app/api/cron/courses/route";
import { KIND } from "@/lib/catalog";
import type { Course } from "@/lib/course";
import { emailKey, recordEnrollment, sendDripEmails } from "@/lib/learn";
import { claimHandle, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { takeAllowance } from "@/lib/store-allowance";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

const real = Date.now;
let ahead = 0;
Date.now = () => real() + ahead;
const mail = installSesMailFixture({ onSes: () => { ahead += 1_000; return undefined; } });
console.warn = () => {};
const NOW = Math.floor(real() / 1000);
const lesson = { id: "lesson000001", title: "First", preview: false, video: null, files: [], link: null, hasBody: false, quiz: null };
const LIST = "nl:courses:drip";
const CURSOR = "nl:courses:cursor";
const original = redis.pipeline.bind(redis);

type Row = { course: Course; store: Store; member: string; students: string[] };
let made = 0;
const world = new Map<string, Row>();

/** A paying store with one course whose second week opened half a day ago for `n` students. */
async function shop(letter: string, n: number): Promise<Row> {
  made += 1;
  const owner = `drip-${letter}@example.com`;
  await claimHandle(owner, `dripshop${letter}`, `Shop ${letter}`, "");
  await setSubscription(owner, { customerId: `cus_DripBounded${letter}1`, subscriptionId: `sub_DripBounded${letter}1`, active: true, tier: "pro", cycle: "month", trialEnds: 0, period: paidPeriod() });
  const course = { id: letter.repeat(32), certificate: false, startsAt: null, modules: [{ id: "module000002", title: "Week two", dripDays: 1, lessons: [lesson] }] } as unknown as Course;
  const product = { id: `prod0000000${made}`, title: "The Course", summary: "", priceCents: 6900, createdAt: 1, course: { id: course.id } };
  const kept = (await storeForEmail(owner))!;
  const store = { ...kept, catalog: { ...kept.catalog, items: [{ id: product.id, kind: KIND.paid | KIND.course, options: [] }], inline: [product] } } as unknown as Store;
  const students: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const email = `student-${letter}-${i}@example.com`;
    students.push(email);
    await recordEnrollment(store, email, product.id, NOW - 36 * 3600);
    redis.run(["HSET", `nl:course:${course.id}:students`, emailKey(email), JSON.stringify({ e: email, s: NOW - 36 * 3600, l: NOW - i })]);
  }
  const row = { course, store, member: `${course.id}|${store.handle}|${product.id}`, students };
  redis.run(["SADD", LIST, row.member]);
  world.set(row.member, row);
  return row;
}

function fresh(): void {
  redis.clear();
  mail.configure();
  mail.clearCaptured();
  mail.setSesOutcome("ok");
  world.clear();
  made = 0;
  ahead = 0;
}
const rows = () => [...world.values()];
const load = async (handle: string) => rows().find((r) => r.store.handle === handle || r.store.sid === handle)?.store ?? null;
const loadCourse = async (id: string) => rows().find((r) => r.course.id === id)?.course ?? null;
/** One run that starts nothing new after `seconds` (a second an email). */
const run = (seconds = 10_000, open = loadCourse) => sendDripEmails(load, open, "https://marktmorgen.com", NOW, Date.now() + seconds * 1000);
const got = (row: Row) => row.students.map((email) => mail.sent.filter((m) => m.to.includes(email)).length);
const listed = () => (redis.run(["SMEMBERS", LIST]) as string[]).map((m) => m[0]).sort().join("");
const marks = () => redis.keys().filter((key) => key.includes(":dripmail:")).length;

async function main(): Promise<void> {
  part("A run out of time stops, and the next goes on where it stopped");
  {
    fresh();
    const [a, b, c] = [await shop("a", 3), await shop("b", 3), await shop("c", 3)];
    is("it stops inside its time", await run(5), { sent: 5, courses: 2, failed: 0, pending: 2 });
    is("the place is kept", redis.run(["GET", CURSOR]), b.course.id);
    is("the next run starts there and ends", await run(5), { sent: 4, courses: 3, failed: 0, pending: 0 });
    is("every student is emailed once", [got(a), got(b), got(c)].flat(), Array(9).fill(1));
    is("the place is let go", redis.run(["EXISTS", CURSOR]), 0);
  }

  part("A course that takes a whole run lets the next one go first");
  {
    fresh();
    const [a, b] = [await shop("a", 9), await shop("b", 2)];
    is("the first run ends inside the first course", await run(4), { sent: 4, courses: 1, failed: 0, pending: 2 });
    is("the next one reaches the other first, then goes on", await run(4), { sent: 4, courses: 2, failed: 0, pending: 1 });
    is("whose students are all emailed", got(b), [1, 1]);
    await run(4);
    is("and the long one ends", got(a), Array(9).fill(1));
  }

  part("A long course listed twice lets the next one go first too");
  {
    fresh();
    const [a, b] = [await shop("a", 9), await shop("b", 2)];
    const again = a.member.replace(`|${a.store.handle}|`, "|zz-old-address|");
    redis.run(["SADD", LIST, again]);
    const both = async (who: string) => (who === "zz-old-address" ? a.store : load(who));
    const twice = () => sendDripEmails(both, loadCourse, "https://marktmorgen.com", NOW, Date.now() + 4_000);
    await twice();
    is("the place kept is the other course's", redis.run(["GET", CURSOR]), b.course.id);
    await twice();
    is("whose students are emailed on the next run", got(b), [1, 1]);
  }

  part("The place cannot be written down: the emails that went out are still said");
  {
    fresh();
    await shop("a", 5);
    const log = console.error;
    console.error = () => {};
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0][0] === "SET" && commands[0][1] === CURSOR) throw new Error("fetch failed");
      return original(commands);
    }) as typeof redis.pipeline;
    is("the counts", await run(3), { sent: 3, courses: 1, failed: 0, pending: 1 });
    redis.pipeline = original;
    console.error = log;
  }

  part("Stopped further on, the next run starts at that very course");
  {
    fresh();
    const c = [await shop("a", 1), await shop("b", 1), await shop("c", 3)][2];
    is("two courses done, the third begun", await run(3), { sent: 3, courses: 3, failed: 0, pending: 1 });
    is("its place is kept", redis.run(["GET", CURSOR]), c.course.id);
  }

  part("Stopped inside a course whose place the run had just moved to the store's id: the next run starts at it");
  {
    fresh();
    const [a, b, c] = [await shop("a", 1), await shop("b", 5), await shop("c", 3)];
    // Kept under an address that sorts after any id, from before the ids were.
    b.store.handle = "zebra";
    redis.run(["SREM", LIST, b.member]);
    redis.run(["SADD", LIST, `${b.course.id}|zebra|${b.member.split("|")[2]}`]);
    is("the second is begun", await run(3), { sent: 3, courses: 2, failed: 0, pending: 2 });
    is("its place names the store by its id now", redis.run(["SISMEMBER", LIST, `${b.course.id}|${b.store.sid}|${b.member.split("|")[2]}`]), 1);
    await run(4);
    is("the next run ends it before the third", [got(a), got(b), got(c)], [[1], [1, 1, 1, 1, 1], [1, 0, 0]]);
  }

  part("Time already over: nothing is started");
  {
    fresh();
    const a = await shop("a", 1);
    is("one course waits", await run(0), { sent: 0, courses: 0, failed: 0, pending: 1 });
    is("nobody is emailed", got(a), [0]);
  }

  part("A place that does not read, or names a course no longer there, still walks every course");
  for (const place of ["zzz", ""]) {
    fresh();
    const [a, b] = [await shop("a", 1), await shop("b", 1)];
    redis.run(["SET", CURSOR, place]);
    await run();
    is(`from "${place}"`, [got(a), got(b)], [[1], [1]]);
  }

  part("One course that cannot be read holds back no other, and stays on the list");
  {
    fresh();
    const [a, b, c] = [await shop("a", 1), await shop("b", 1), await shop("c", 1)];
    const log = console.error;
    const said: string[] = [];
    console.error = (...words: unknown[]) => { said.push(words.map(String).join(" ")); };
    const out = await run(100, async (id) => { if (id === b.course.id) throw new Error("synthetic: the course did not answer"); return loadCourse(id); });
    is("counted as failed", out, { sent: 2, courses: 2, failed: 1, pending: 0 });
    is("said in the log", said.some((line) => line.includes(b.member)), true);
    is("the others are emailed", [got(a), got(b), got(c)], [[1], [0], [1]]);
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "HGETALL" && String(commands[0][1]).includes(b.course.id) ? [5, []] : original(commands))) as typeof redis.pipeline;
    is("students that do not read: failed too, never none", (await run()).failed, 1);
    redis.pipeline = original;
    console.error = log;
    is("all three stay on the list", listed(), "abc");
    await run();
    is("and the next run emails it", got(b), [1]);
  }

  part("Only a course that is gone comes off the list");
  {
    fresh();
    await shop("a", 1);
    const b = await shop("b", 1);
    await run(100, async (id) => (id === b.course.id ? null : loadCourse(id)));
    is("the one that is gone", listed(), "a");
    const c = await shop("c", 1);
    const items = c.store.catalog as unknown as { inline: unknown; id: string; head: unknown[] };
    items.inline = null;
    items.id = "catalogc";
    items.head = [];
    const log = console.error;
    console.error = () => {};
    redis.run(["SET", `nl:catalog:catalogc:${c.store.catalog.items[0].id}`, "{not json"]);
    redis.pipeline = (async (commands: (string | number)[][]) => (commands.length === 1 && commands[0][0] === "GET" && String(commands[0][1]).includes("catalogc") ? ["{not json"] : original(commands))) as typeof redis.pipeline;
    is("a product that does not read is failed, and stays", [(await run()).failed, listed()], [1, "ac"]);
    redis.pipeline = (async (commands: (string | number)[][]) => (commands.length === 1 && commands[0][0] === "GET" && String(commands[0][1]).includes("catalogc") ? [null] : original(commands))) as typeof redis.pipeline;
    is("a product that is gone comes off", [(await run()).failed, listed()], [0, "a"]);
    redis.pipeline = original;
    console.error = log;
  }

  part("Every student of a long course, the least active too");
  {
    fresh();
    const a = await shop("a", 0);
    for (let i = 0; i < 5_001; i += 1) redis.run(["HSET", `nl:course:${a.course.id}:students`, `filler${i}`, JSON.stringify({ e: `filler-${i}@example.com`, s: NOW, l: NOW })]);
    const last = "least-active@example.com";
    await recordEnrollment(a.store, last, a.store.catalog.items[0].id, NOW - 36 * 3600);
    redis.run(["HSET", `nl:course:${a.course.id}:students`, emailKey(last), JSON.stringify({ e: last, s: NOW - 36 * 3600, l: 1 })]);
    let lists = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      lists += commands.filter((c) => c[0] === "SMEMBERS" && String(c[1]).includes(":done:")).length;
      return original(commands);
    }) as typeof redis.pipeline;
    is("emailed", (await run()).sent, 1);
    redis.pipeline = original;
    is("and nobody's marked lessons are read for it", lists, 0);
  }

  part("A store with no email left is asked once, not once a student");
  {
    fresh();
    const [a, b] = [await shop("a", 30), await shop("b", 1)];
    let left = 1;
    while (left > 0) { const taken = await takeAllowance(a.store, "email", 50); left = taken.ok ? 1 : 0; }
    for (let i = 0; i < 50; i += 1) await takeAllowance(a.store, "email", 1);
    let written = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      written += commands.filter((c) => c[0] === "SET" && String(c[1]).includes(`${a.course.id}:dripmail:`)).length;
      return original(commands);
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = original;
    is("no mark is written", written, 0);
    is("the other store's student is emailed", got(b), [1]);
  }

  part("Many addresses refused one after the other hide no student after them");
  {
    fresh();
    const a = await shop("a", 31);
    mail.setSesOutcome([...Array(30).fill("refused"), "ok"]);
    is("the last student is emailed in the same run", [(await run()).sent, got(a)[30]], [1, 1]);
    is("and no mark of a refused one stays", marks(), 1);
    mail.setSesOutcome("ok");
    is("so the next run tries each of them again", [(await run()).sent, got(a).every((n) => n === 1)], [30, true]);
  }

  part("A store's figure used by its first course is not asked again for its second");
  {
    fresh();
    const [a, b] = [await shop("a", 3), await shop("b", 5)];
    // The second course is the first store's too.
    redis.run(["SREM", LIST, b.member]);
    redis.run(["SADD", LIST, b.member.replace(b.store.handle, a.store.handle)]);
    (a.store.catalog as unknown as { items: unknown[]; inline: unknown[] }).items.push(...b.store.catalog.items);
    (a.store.catalog as unknown as { items: unknown[]; inline: unknown[] }).inline.push(...(b.store.catalog as unknown as { inline: unknown[] }).inline);
    for (const email of b.students) await recordEnrollment(a.store, email, b.store.catalog.items[0].id, NOW - 36 * 3600);
    while ((await takeAllowance(a.store, "email", 50)).ok);
    while ((await takeAllowance(a.store, "email", 1)).ok);
    let asked = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => c.some((part) => String(part).startsWith("nl:allow:email:")))) asked += 1;
      return original(commands);
    }) as typeof redis.pipeline;
    await run();
    redis.pipeline = original;
    is("one ask, and nobody tried", [asked, mail.sesAttempts.length], [1, 0]);
  }

  part("The job: what comes after the emails has its turn");
  {
    fresh();
    const source = readFileSync("app/api/cron/courses/route.ts", "utf8");
    const errors = console.error;
    console.error = () => {};
    const ask = async () => (await cron(new NextRequest("https://local.example/api/cron/courses"))).json() as Promise<Record<string, unknown>>;
    let held = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      for (const c of commands) if (c[0] === "SET" && c[1] === "nl:courses:lock") held = Number(c[c.indexOf("EX") + 1]);
      return commands[0]?.[0] === "SMEMBERS" && commands[0][1] === LIST ? ["x", null] : original(commands);
    }) as typeof redis.pipeline;
    const failed = await ask();
    redis.pipeline = original;
    is("a list that does not read is said, never 0 sent", [failed.ok, failed.sent, failed.dripsFailed], [true, null, true]);
    is("and the sweeps ran", [failed.unusedUploads, failed.unusedPictures, failed.expiredSubmissions !== null], [0, 0, true]);
    is("the emails end well before the function", /sendDripEmails\([^\n]*, Date\.now\(\) \+ DRIP_MS\)/.test(source) && Number(/const DRIP_MS = ([\d_]+);/.exec(source)?.[1].replaceAll("_", "")) <= (maxDuration * 1000 * 3) / 4, true);
    is("its lock outlasts the function", held > maxDuration, true);
    const healthy = await ask();
    is("healthy: the counts, and no failure said", [healthy.sent, healthy.failed, healthy.pending, "dripsFailed" in healthy], [0, 0, 0, false]);
    console.error = errors;
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
