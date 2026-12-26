/**
 * A form's answers are read against the form and the store as they were when the request began, and written after
 * (app/api/store/form/route.ts, lib/form-store.ts addResponse). What is deleted in between stays deleted:
 *
 * - the form (#4368, Codex L): its answers made again after it are a list no deletion of a person looks in;
 * - somebody the answers name (#4459, Codex L): their answers written after their deletion are never deleted again.
 *
 * The real route, the real deletions, the stand-in Redis. Controls: an answer with nothing deleted is kept, as is one
 * from somebody else, one sent long after a deletion and one that names nobody. Every person here is synthetic.
 */
import { NextRequest } from "next/server";
import { parseForm, type FormResponse } from "@/lib/forms";
import { KEEP_FORM_RESPONSE, addResponse, dropForm, forgetFormsPerson, namedIn, readResponses, writeForm } from "@/lib/form-store";
import { justDeleted, membersFence } from "@/lib/erasure-fence";
import { erasePerson } from "@/lib/person-erasure";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, ownerKey, setSitePages, setSubscription, storeForEmail, storeRef, type Store } from "@/lib/store";
import { DELETION_RUN_SECONDS, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { dataKey } from "@/lib/store-data";
import { POST } from "@/app/api/store/form/route";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "late-forms-owner@example.com";
const ANA = "ana.late@example.com";
const BEN = "ben.late@example.com";
const PAGE = "pagelate01";
type Batch = (string | number)[][];

const form = (id: string, offerList = false) =>
  parseForm({
    id,
    name: "Application",
    fields: [
      { id: "email1", type: "email", label: "Email", required: true },
      { id: "friend", type: "short", label: "Who sent you", required: false },
    ],
    offerList,
  })!;

async function shop(): Promise<Store> {
  redis.clear();
  await claimHandle(OWNER, "lateforms", "Late forms", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setSitePages(OWNER, [{ id: PAGE, slug: "apply", title: "Apply", nav: false, target: "", from: 0 }]);
  const store = (await storeForEmail(OWNER))!;
  await writeForm(store.statsId!, form("lateform01"));
  return store;
}

/** Sends the form, running `during` once just before the answers are written. Answers where the person was sent. */
async function send(email: string, friend = "", during?: () => Promise<unknown>, consent = false, lostAfter = false): Promise<string> {
  const real = redis.pipeline.bind(redis);
  let ran = false;
  let lost = false;
  redis.pipeline = (async (commands: Batch) => {
    if (during && !ran && commands.some((command) => command[1] === KEEP_FORM_RESPONSE)) {
      ran = true;
      await during();
      const answer = await real(commands);
      lost = lostAfter;
      return answer;
    }
    if (lost) throw new Error("synthetic: the store's records could not be reached");
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    const body = new URLSearchParams({ handle: "lateforms", form: "lateform01", page: PAGE, q_email1: email, q_friend: friend, ...(consent ? { consent: "yes" } : {}) });
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/form", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: body.toString() }));
    if (during && !ran) throw new Error("the answers were never written, so nothing was tested");
    return new URL(response.headers.get("location") ?? "https://nowhere.invalid").search;
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
}

const list = (store: Store) => `nl:form:r:${store.statsId}:lateform01`;
const slot = async (store: Store) => Number(((await redis.pipeline([["HGET", dataKey(store)!, "fr:lateform01"]])) as unknown[])[0] ?? 0);
const kept = async (store: Store) => (await readResponses(store.statsId, "lateform01")).responses.map((r) => r.answers.email1);

const mailed: string[] = [];
/** The email service takes what it is asked to send, and its answer is lost. */
let down = false;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (new URL(String(input)).hostname !== "api.resend.com") return new Response("{}", { status: 404 });
  mailed.push(...[(JSON.parse(String(init?.body)) as { to: string | string[] }).to].flat());
  return down ? new Response("{}", { status: 500 }) : new Response(JSON.stringify({ id: "email_1" }), { status: 200 });
}) as typeof fetch;

async function main(): Promise<void> {
  part("The form is deleted while an answer to it is on its way");
  {
    const store = await shop();
    const where = await send(ANA, "", () => dropForm(store.statsId!, "lateform01", store));
    is("no list of answers is left for a form that is gone", redis.run(["EXISTS", list(store)]), 0);
    is("the person is told the form takes no answers", new URLSearchParams(where).get("status"), "closed");
    is("the room taken for the answer went back", await slot(store), 0);
    is("a deletion of the person finds nothing of theirs left anywhere", [await forgetFormsPerson(store.statsId, ANA, store), JSON.stringify([...(redis as unknown as { data: Map<string, unknown> }).data.entries()].filter(([key]) => key.startsWith("nl:form:"))).includes(ANA)], [0, false]);
  }

  part("Somebody the answers name is deleted while they are on their way");
  {
    const store = await shop();
    let erased = false;
    const where = await send(ANA, "", async () => {
      erased = (await erasePerson(store, ANA, { kind: "person" })).ok;
    });
    is("control: the deletion completed", erased, true);
    is("their answers are not kept", await kept(store), []);
    is("they are told nothing was sent", new URLSearchParams(where).get("status"), "error");
    is("the room taken for the answers went back", await slot(store), 0);
    const friend = await send(BEN, ` ${ANA.toUpperCase()} `, () => Promise.resolve());
    is("nor answers of somebody else that give their address, as a deletion of them would take", [await kept(store), new URLSearchParams(friend).get("status")], [[], "error"]);
    await send(BEN, "a friend");
    is("control: somebody else is still heard", await kept(store), [BEN]);
  }

  part("What the page says once an email went out");
  {
    // The person asks to join the list too, so the email that asks them to confirm goes out before the answers are kept.
    process.env.RESEND_API_KEY = "re_test_actions_only_a_stand_in";
    const store = await shop();
    await ensureListId(OWNER);
    await setSubscription(OWNER, { customerId: "cus_LateForms0001", subscriptionId: "sub_LateForms0001", active: true, period: paidPeriod() });
    await writeForm(store.statsId!, form("lateform01", true));
    const status = async (during?: () => Promise<unknown>, consent = true, lostAfter = false) => {
      mailed.length = 0;
      const where = new URLSearchParams(await send(ANA, "", during, consent, lostAfter)).get("status");
      return [mailed, where];
    };
    is("control: nothing deleted, the thank-you", await status(), [[ANA], null]);
    is("the form deleted meanwhile: it takes no answers", await status(() => dropForm(store.statsId!, "lateform01", store)), [[ANA], "closed"]);
    await writeForm(store.statsId!, form("lateform01", true));
    // Whether the person was deleted does not read, so nothing is kept.
    const listId = (await storeForEmail(OWNER))!.listId!;
    const unread = async () => redis.run(["HSET", suppressedKey(listId), suppressionPrint(listId, ANA), "soon"]);
    is("whether they were deleted does not read: never that nothing was sent", await status(unread), [[ANA], "unsure"]);
    is("the same with no email asked for: nothing was sent, and it is said", await status(unread, false), [[], "error"]);
    redis.run(["HDEL", suppressedKey(listId), suppressionPrint(listId, ANA)]);
    const before = (await kept(store)).length;
    is("kept, and what follows fails: the thank-you all the same", [await status(async () => {}, false, true), (await kept(store)).length], [[[], null], before + 1]);
    is("the person deleted meanwhile: never that nothing was sent", await status(() => erasePerson(store, ANA, { kind: "person" })), [[ANA], "closed"]);
    redis.run(["HDEL", suppressedKey(listId), suppressionPrint(listId, ANA)]);
    down = true;
    is("the email's own answer is unknown, and the person is deleted: nor then", await status(() => erasePerson(store, ANA, { kind: "person" })), [[ANA], "closed"]);
    down = false;
    mailed.length = 0;
    const box = async (email: string) => new URLSearchParams(await send(email, "", undefined, true)).get("status");
    redis.run(["HSET", suppressedKey(listId), suppressionPrint(listId, BEN), String(Math.floor(Date.now() / 1000) - 60)]);
    is("somebody deleted a minute ago checks the box: no email, and told that nothing was sent", [await box(BEN), mailed], ["error", []]);
    redis.run(["HDEL", suppressedKey(listId), suppressionPrint(listId, BEN)]);
    is("control: the same person, not deleted, gets it", [await box(BEN), mailed], [null, [BEN]]);
    delete process.env.RESEND_API_KEY;
  }

  part("A store from before lists: the day's one try to make its list landed, and its answer was lost");
  {
    const store = await shop();
    const key = await ownerKey(storeRef(store)), record = JSON.parse(redis.run(["GET", key]) as string) as Record<string, unknown>;
    delete record.listId;
    redis.run(["SET", key, JSON.stringify(record)]);
    const real = redis.pipeline;
    let lost = 0;
    redis.pipeline = (async (commands: Batch) => {
      const answer = await real.call(redis, commands);
      if (String(commands[0]?.[1]).startsWith("nl:list:try:") && !lost++) throw new Error("synthetic: the answer was lost");
      return answer;
    }) as typeof redis.pipeline;
    const first = new URLSearchParams(await send(BEN)).get("status");
    redis.pipeline = real;
    is("the list is made all the same, and the answers are kept", [lost, first, await kept(store)], [1, null, [BEN]]);
    is("and those sent after it", [new URLSearchParams(await send(ANA)).get("status"), (await kept(store)).length], [null, 2]);
  }

  part("Controls: nothing deleted, or deleted long ago");
  {
    const store = await shop();
    is("an answer goes on to the thank-you", new URLSearchParams(await send(ANA)).get("status"), null);
    is("and is kept", await kept(store), [ANA]);
    const long = Math.floor(Date.now() / 1000) - DELETION_RUN_SECONDS - 60;
    redis.run(["HSET", suppressedKey(store.listId!), suppressionPrint(store.listId!, BEN), String(long)]);
    await send(BEN);
    is("somebody deleted long ago who writes again is heard again", await kept(store), [BEN, ANA]);
  }

  part("The write itself");
  {
    const store = await shop();
    const answer = (answers: FormResponse["answers"]): FormResponse => ({ at: 1, page: "", answers, outcome: "", joined: false });
    const fence = await membersFence(store, [ANA], Date.now());
    const print = (value: string) => redis.run(["HSET", suppressedKey(store.listId!), suppressionPrint(store.listId!, ANA), value]);
    is("who the answers name: each address once, however typed, and nothing that is not one", namedIn({ a: ANA, b: ` ${ANA.toUpperCase()} `, c: "call me @ noon", d: [BEN], e: "@", f: ` ${BEN}\n` }), [ANA, BEN]);
    is("answers that name nobody are kept without asking who was deleted", [await membersFence(store, [], Date.now()), await addResponse(store.statsId!, "lateform01", answer({ friend: "nobody" }), store)], [null, "kept"]);
    const before = await slot(store);
    print("yesterday");
    const unreadable = await addResponse(store.statsId!, "lateform01", answer({ email1: ANA }), store, fence).then((said) => said, (error: Error) => error.name);
    is("a print that does not read is never taken for nobody deleted: nothing is written, and the room goes back", [unreadable, redis.run(["LLEN", list(store)]), await slot(store)], ["UnknownReply", 1, before]);
    const seconds = Math.floor(Date.now() / 1000);
    print(String(seconds - DELETION_RUN_SECONDS - 30));
    is("the time this request already ran counts: a deletion that began with it is still found", [await addResponse(store.statsId!, "lateform01", answer({ email1: ANA }), store, { ...fence!, ranSeconds: 60 }), await slot(store)], ["erased", before]);
    is("without it, that deletion is over", await addResponse(store.statsId!, "lateform01", answer({ email1: ANA }), store, fence), "kept");
    is("a form that never was", [await addResponse(store.statsId!, "neverform1", answer({ email1: BEN }), store), redis.run(["EXISTS", `nl:form:r:${store.statsId}:neverform1`])], ["gone", 0]);
  }

  part("The question before the email: one for everybody named, and the newest deletion decides");
  {
    const store = await shop();
    const crowd = Array.from({ length: 12 }, (_, i) => `friend${i}@example.com`);
    const fence = await membersFence(store, crowd, Date.now());
    const seconds = Math.floor(Date.now() / 1000);
    const print = (email: string, at: string) => redis.run(["HSET", suppressedKey(store.listId!), suppressionPrint(store.listId!, email), at]);
    const run = redis.run;
    let ran = 0;
    const ask = async () => {
      ran = 0;
      redis.run = ((command: (string | number)[]) => {
        ran += 1;
        return run.call(redis, command);
      }) as typeof redis.run;
      const said = await justDeleted(fence).catch((error: Error) => error.name).finally(() => { redis.run = run; });
      return [said, ran];
    };
    is("twelve addresses, nobody ever deleted: one command", await ask(), [false, 1]);
    print(crowd[2], String(seconds - DELETION_RUN_SECONDS - 600));
    is("one deleted long ago", (await ask())[0], false);
    print(crowd[7], String(seconds - 60));
    print(crowd[9], String(seconds - DELETION_RUN_SECONDS - 300));
    is("another a minute ago, between two older ones", (await ask())[0], true);
    print(crowd[11], "soon");
    is("one print that does not read: not known, never no", (await ask())[0], "UnknownReplyError");
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
