/**
 * A student deleted while an email to them was on its way is not emailed: the answer to a comment of theirs
 * (lib/lesson-comment-notify.ts, #5173) and what the creator made of their work (lib/assignment-notify.ts, #5194). Their
 * address was read at the start of the request and used at its end, whatever happened in between. It is now asked
 * again right before the email is handed over (lib/student-mail.ts). Somebody deleted who takes the course again is
 * emailed like any other student, though the print of their old deletion is still there.
 *
 * Synthetic people and store; the email provider is a stand-in; MemoryRedis.
 */
import { createHash } from "node:crypto";
import type { LessonComment } from "@/lib/lesson-comments-rules";
import { CREATOR_AUTHOR } from "@/lib/lesson-comments-rules";
import { tellStudentOfReview } from "@/lib/assignment-notify";
import { emailKey, studentEmail, touchStudent } from "@/lib/learn";
import { tellStudent } from "@/lib/lesson-comment-notify";
import { type Listing, type Store, claimHandle, ensureListId, ensureStatsId, storeForEmail } from "@/lib/store";
import { STUDENT_ERASED_SECONDS, STUDENT_MAIL_CHECK_COMMANDS, studentMayBeEmailed } from "@/lib/student-mail";
import { suppressCommand } from "@/lib/suppression";
import { ERASURE_SECONDS } from "@/lib/waitlist";
import { done, is, part } from "./check";
import { ROOM } from "./data-room";
import { store as redis } from "./redis-stub";

const COURSE = "c".repeat(32);
const LESSON = "lessonone001";
const STUDENT = "dana@example.com";
const WHO = emailKey(STUDENT);
const PRODUCT = { id: "p1aaaaaa", title: "Sourdough" } as Listing;
const ORIGIN = "https://marktmorgen.com";
type Commands = (string | number)[][];

const emails: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (new URL(String(input)).hostname !== "api.resend.com") return new Response("{}", { status: 404 });
  emails.push([(JSON.parse(String(init?.body)) as { to: string | string[] }).to].flat()[0]);
  return new Response(JSON.stringify({ id: "email_1" }));
}) as typeof fetch;

const comment = (by: string, id: string): LessonComment => ({ id, lesson: LESSON, by, name: "", text: "How warm?", at: 100, parent: null, hidden: false }) as unknown as LessonComment;
const MAILS = {
  "the answer to a comment": (store: Store) =>
    tellStudent({ store, product: PRODUCT, courseId: COURSE, lessonTitle: "Starter", parent: comment(WHO, "cm0000000001"), reply: comment(CREATOR_AUTHOR, "cm0000000002"), origin: ORIGIN }),
  // The route reads the address, keeps the answer to the work, then tells the student.
  "what the creator made of their work": async (store: Store) => {
    const to = await studentEmail(COURSE, WHO);
    await redis.pipeline([["SET", "nl:test:work-kept", "1"]]);
    return to ? tellStudentOfReview({ store, product: PRODUCT, courseId: COURSE, lessonId: LESSON, lessonTitle: "Starter", who: WHO, to, submission: { text: "", file: null, at: 1, state: "again", feedback: "Add salt.", reviewedAt: 2, tries: 1 }, origin: ORIGIN }) : false;
  },
};

async function shop(): Promise<Store> {
  redis.clear();
  emails.length = 0;
  await claimHandle("owner@example.com", "harbor", "Harbor Kitchen", "");
  await ensureStatsId("owner@example.com");
  await touchStudent(COURSE, STUDENT, 1_000, ROOM);
  return { ...(await storeForEmail("owner@example.com"))!, listId: "list00000001" };
}

const printed = (store: Store) => redis.pipeline([suppressCommand(store.listId!, STUDENT)]);
const ownerHash = createHash("sha256").update("nimbus-store:owner@example.com").digest("hex").slice(0, 40);
/** The student's row, last opened that long ago. */
const seenAgo = async (seconds: number) => {
  const key = `nl:course:${COURSE}:students`;
  const row = JSON.parse(String(redis.run(["HGET", key, WHO]))) as Record<string, unknown>;
  redis.run(["HSET", key, WHO, JSON.stringify({ ...row, l: Math.floor(Date.now() / 1000) - seconds })]);
};
const rowGone = () => redis.pipeline([["HDEL", `nl:course:${COURSE}:students`, WHO]]);
const printedAgo = (store: Store, seconds: number) => redis.pipeline([suppressCommand(store.listId!, STUDENT, Math.floor(Date.now() / 1000) - seconds)]);

/** Runs `work` with `between` done at the first write it makes: the address is read by then, the email not yet sent. */
async function during<T>(between: () => Promise<unknown>, work: () => Promise<T>): Promise<T> {
  const real = redis.pipeline;
  let waiting = true;
  redis.pipeline = (async (commands: Commands) => {
    const reply = await real.call(redis, commands);
    if (waiting && commands[0]?.[0] === "SET") {
      waiting = false;
      await between();
    }
    return reply;
  }) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = real;
    is("control: it happened while the email was on its way", waiting, false);
  }
}

async function main(): Promise<void> {
  process.env.RESEND_API_KEY = "re_test_lesson_comments_only";
  for (const [name, send] of Object.entries(MAILS)) {
    part(`${name}: the student deleted meanwhile`);
    let store = await shop();
    is("begun, their row still there: not emailed", [await during(() => printed(store), () => send(store)), emails], [false, []]);
    store = await shop();
    is("finished: not emailed", [await during(async () => (await printed(store), rowGone()), () => send(store)), emails], [false, []]);
    store = { ...(await shop()), listId: null };
    is("finished, in a store with no list when the request began: not emailed", [await during(rowGone, () => send(store)), emails], [false, []]);

    store = { ...(await shop()), listId: null };
    is("begun, in a store with no list when the request began: not emailed", [await during(async () => {
      await ensureListId("owner@example.com");
      await printed((await storeForEmail("owner@example.com"))!);
    }, () => send(store)), emails], [false, []]);
    store = { ...(await shop()), listId: null };
    is("the store itself deleted meanwhile: not emailed", [await during(() => redis.pipeline([["DEL", `nl:store:owner:${ownerHash}`]]), () => send(store)), emails], [false, []]);

    store = { ...(await shop()), listId: null };
    is("another store under the same record by then: not emailed", [await during(async () => {
      const key = `nl:store:owner:${ownerHash}`;
      redis.run(["SET", key, JSON.stringify({ ...JSON.parse(String(redis.run(["GET", key]))), sid: "e".repeat(32) })]);
    }, () => send(store)), emails], [false, []]);
    store = await shop();
    is("their row naming another address by then: not emailed", [await during(async () => {
      const key = `nl:course:${COURSE}:students`;
      redis.run(["HSET", key, WHO, String(redis.run(["HGET", key, WHO])).replace(STUDENT, "someone@example.com")]);
    }, () => send(store)), emails], [false, []]);

    part(`${name}: everyone else is emailed`);
    store = await shop();
    is("a student", [await send(store), emails], [true, [STUDENT]]);
    store = { ...(await shop()), listId: null };
    is("a student of a store that got its list since", [await send(store), emails], [true, [STUDENT]]);
    store = { ...(await shop()), listId: null };
    const record = `nl:store:owner:${ownerHash}`;
    redis.run(["SET", record, JSON.stringify({ ...JSON.parse(String(redis.run(["GET", record]))), listId: null })]);
    is("a student of a store with no list", [(await storeForEmail("owner@example.com"))?.listId, await send(store), emails], [null, true, [STUDENT]]);
    for (const odd of ["", 7]) {
      store = await shop();
      const rows = `nl:course:${COURSE}:students`;
      redis.run(["HSET", rows, WHO, JSON.stringify({ ...JSON.parse(String(redis.run(["HGET", rows, WHO]))), e: odd })]);
      is(`but a row whose address is ${JSON.stringify(odd)} has none: not emailed`, [await studentEmail(COURSE, WHO), await send(store), emails], [null, false, []]);
    }
    store = await shop();
    await printedAgo(store, STUDENT_ERASED_SECONDS + 60);
    is("one deleted before who takes the course again", [await send(store), emails], [true, [STUDENT]]);
    store = await shop();
    await printedAgo(store, STUDENT_ERASED_SECONDS + 60);
    await seenAgo(STUDENT_ERASED_SECONDS + 120);
    is("one whose deletion stopped halfway, their row still there and not seen since: not emailed", [await send(store), emails], [false, []]);
    await seenAgo(STUDENT_ERASED_SECONDS + 60);
    is("nor one last seen in the second it began", [await send(store), emails], [false, []]);
    store = await shop();
    await printedAgo(store, STUDENT_ERASED_SECONDS - 60);
    is("one deleted so recently that the deletion may still be running waits for the next email", [await send(store), emails], [false, []]);

    part(`${name}: an answer that does not read is never a yes`);
    for (const odd of [[], [null, null], ["0", null], [-1, null], [0], [0, null, null], [0, 1], [0, ""], [0, "QUEUED"]]) {
      store = await shop();
      const real = redis.pipeline;
      redis.pipeline = (async (commands: Commands) => (String(commands[0]?.[1]).startsWith("-- marktmorgen:erased-within:") ? odd : real.call(redis, commands))) as typeof redis.pipeline;
      is(`${JSON.stringify(odd)}: not emailed`, [await send(store), emails], [false, []]);
      redis.pipeline = real;
    }
  }

  part("A deletion counts for as long as one may run and the request beside it");
  is("twice the time a deletion may take", STUDENT_ERASED_SECONDS, 2 * ERASURE_SECONDS);

  part("What the check costs is what the registry prices on every studio request");
  const store = await shop();
  const billed = async (work: () => Promise<unknown>) => {
    const real = redis.pipeline;
    let sent = 0;
    redis.pipeline = (async (commands: Commands) => {
      for (const c of commands) sent += c[0] === "EVAL" ? 3 : 1;
      return real.call(redis, commands);
    }) as typeof redis.pipeline;
    try {
      await work();
    } finally {
      redis.pipeline = real;
    }
    return sent;
  };
  await ensureListId("owner@example.com");
  await printedAgo((await storeForEmail("owner@example.com"))!, STUDENT_ERASED_SECONDS + 60);
  is("the store read again, the row, the print's script with its two calls, and the print", await billed(() => studentMayBeEmailed({ ...store, listId: null }, COURSE, WHO, STUDENT)), STUDENT_MAIL_CHECK_COMMANDS);

  part("An answer that sent no email leaves the hour's one email to the next");
  {
    const shopNow = await shop();
    await printed(shopNow);
    is("refused", [await MAILS["the answer to a comment"](shopNow), emails], [false, []]);
    await redis.pipeline([["DEL", suppressCommand(shopNow.listId!, STUDENT, 1)[1]]]);
    is("the next answer in the same hour is emailed", [await MAILS["the answer to a comment"](shopNow), emails], [true, [STUDENT]]);
    is("and the one after it waits", [await MAILS["the answer to a comment"](shopNow), emails], [false, [STUDENT]]);
  }
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
