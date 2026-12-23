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
import { membersFence } from "@/lib/erasure-fence";
import { erasePerson } from "@/lib/person-erasure";
import { claimHandle, ensureStatsId, ensureStoreId, setSitePages, storeForEmail, type Store } from "@/lib/store";
import { DELETION_RUN_SECONDS, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { dataKey } from "@/lib/store-data";
import { POST } from "@/app/api/store/form/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "late-forms-owner@example.com";
const ANA = "ana.late@example.com";
const BEN = "ben.late@example.com";
const PAGE = "pagelate01";
type Batch = (string | number)[][];

const form = (id: string) =>
  parseForm({
    id,
    name: "Application",
    fields: [
      { id: "email1", type: "email", label: "Email", required: true },
      { id: "friend", type: "short", label: "Who sent you", required: false },
    ],
    offerList: false,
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
async function send(email: string, friend = "", during?: () => Promise<unknown>): Promise<string> {
  const real = redis.pipeline.bind(redis);
  let ran = false;
  redis.pipeline = (async (commands: Batch) => {
    if (during && !ran && commands.some((command) => command[1] === KEEP_FORM_RESPONSE)) {
      ran = true;
      await during();
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    const body = new URLSearchParams({ handle: "lateforms", form: "lateform01", page: PAGE, q_email1: email, q_friend: friend });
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
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
