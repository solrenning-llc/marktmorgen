/**
 * #4761 (Codex L): an agreement's id was put in the person's index, and its text and record were written a moment later
 * without the agreement's lock. A person's erasure that ran in between finished, and the late write brought their name,
 * email and text back where no later erasure would find them. Synthetic store and person; the in-memory Redis.
 */
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { readDraft } from "@/lib/agreement-rules";
import { createAgreement, forgetAgreementsPerson } from "@/lib/agreement-store";
import { erasePerson } from "@/lib/person-erasure";
import { ERASED_WITHIN, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;
const original = redis.pipeline.bind(redis);
const PERSON = "person@example.com";

async function world(): Promise<{ store: Store; id: string; sha: string }> {
  redis.clear();
  const owner = "owner@example.com";
  await claimHandle(owner, "agreesign", "Synthetic store", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setStripeAccount(owner, "acct_1AgrSignxxxxx", true);
  await setSubscription(owner, { customerId: "cus_agreesign", subscriptionId: "sub_agreesign", active: true, tier: "creator", period: paidPeriod() });
  const store = (await storeForEmail(owner))!;
  const draft = readDraft({ kind: "agreement", email: PERSON, name: "Synthetic Person", title: "Synthetic agreement", body: "Synthetic text.", lines: [], consent: true }, "usd");
  if (!("draft" in draft)) throw Error("invalid fixture draft");
  const made = await createAgreement(store, draft.draft);
  if (!made.ok) throw Error(made.message);
  return { store, id: made.agreement.id, sha: made.version.sha256 };
}

async function second(store: Store): Promise<{ id: string; sha: string }> {
  const draft = readDraft({ kind: "agreement", email: PERSON, name: "Synthetic Person", title: "Second agreement", body: "More synthetic text.", lines: [], consent: true }, "usd");
  if (!("draft" in draft)) throw Error("invalid fixture draft");
  const made = await createAgreement(store, draft.draft);
  if (!made.ok) throw Error(made.message);
  return { id: made.agreement.id, sha: made.version.sha256 };
}


const agreements = () => redis.keys().filter((key) => key.startsWith("nl:agree:r:") || key.startsWith("nl:agree:v:"));

/** A second agreement for the same person, with `meanwhile` run just before its text and record are written. */
async function during(meanwhile: (w: { store: Store; key: string }) => Promise<unknown>, answer?: unknown) {
  const w = await world();
  let key = "";
  let said: unknown;
  redis.pipeline = (async (commands: Parameters<typeof original>[0]) => {
    const written = commands.flat().map(String).find((part) => /^nl:agree:v:[0-9a-f]{32}:1$/.test(part) && part !== `nl:agree:v:${w.id}:1`);
    if (!written || key) return original(commands);
    key = written;
    redis.pipeline = original;
    said = await meanwhile({ store: w.store, key: `nl:agree:lock:${written.split(":")[3]}` });
    const replies = await original(commands);
    return answer === undefined ? replies : answer;
  }) as typeof redis.pipeline;
  const saved = await second(w.store).then(() => true, () => false);
  redis.pipeline = original;
  if (!key) throw new Error("the fixture never reached the creation's write");
  return { ...w, saved, said };
}

async function main(): Promise<void> {
  part("the lock ran out while the creation was held up, and the person's erasure finished");
  const late = await during(async ({ store, key }) => {
    redis.run(["DEL", key]);
    return forgetAgreementsPerson(store.sid!, PERSON);
  });
  is("the erasure deleted both", late.said, 2);
  is("the creation is not said to be saved, and nothing of the person is written after it", [late.saved, agreements()], [false, []]);
  is("nor is anything left in the store's list or the person's index", redis.keys().filter((key) => key.startsWith("nl:agree:") && !key.startsWith("nl:agree:lock:")), []);

  part("the erasure starts while the creation still holds its lock");
  let erasing: Promise<number | null> | undefined;
  const early = await during(async ({ store }) => {
    erasing = forgetAgreementsPerson(store.sid!, PERSON) as Promise<number | null>;
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  is("the creation is saved, then the erasure deletes it with the other", [early.saved, await erasing, agreements()], [true, 2, []]);

  part("the creation starts after the erasure read who is listed");
  // The erasure is held up right after its reading, before anything is deleted: the new agreement's id is not in what it read.
  const w = await world();
  const person = redis.keys().find((key) => redis.run(["TYPE", key]) === "set" && (redis.run(["SMEMBERS", key]) as string[]).includes(w.id));
  if (!person) throw new Error("the fixture did not find the person's index");
  const reading = (times: number) => {
    let asked = 0;
    redis.pipeline = (async (commands: Parameters<typeof original>[0]) => {
      const replies = await original(commands);
      if (commands[0][0] === "SMEMBERS" && commands[0][1] === person && creating === null && asked < times) {
        asked += 1;
        creating = second(w.store);
        await creating;
        creating = null;
      }
      return replies;
    }) as typeof redis.pipeline;
  };
  // The creation reads the same index itself: only the erasure's own reading starts one.
  let creating: Promise<unknown> | null = null;
  reading(1);
  const between = await forgetAgreementsPerson(w.store.sid!, PERSON);
  redis.pipeline = original;
  is("it is read again, and both are deleted", [between, agreements(), redis.run(["EXISTS", person])], [2, [], 0]);

  const busy = await second(w.store).then((made) => made.id);
  reading(99);
  const never = await forgetAgreementsPerson(w.store.sid!, PERSON).then(() => "done", (e: Error) => e.name);
  redis.pipeline = original;
  const listed = redis.run(["SMEMBERS", person]) as string[];
  is("one created at every reading: not finished, and the one left is still listed", [never, listed.length, listed.includes(busy), agreements().length], ["UnknownReplyError", 1, false, 2]);
  is("so the next try finishes it", [await forgetAgreementsPerson(w.store.sid!, PERSON), agreements(), redis.run(["EXISTS", person])], [1, [], 0]);

  part("the write's answer is lost");
  const lost = await during(async () => undefined, []);
  is("not said to be saved, and the person's erasure still finds it", [lost.saved, agreements().length, await forgetAgreementsPerson(lost.store.sid!, PERSON), agreements()], [false, 4, 2, []]);

  part("the erasure finished before the new agreement's id was in the person's index");
  for (const listed of [true, false]) {
    const w = await world();
    await ensureListId("owner@example.com");
    const read = (await storeForEmail("owner@example.com"))!;
    const store = listed ? read : { ...read, listId: null };
    is(`(setup) the copy the request holds ${listed ? "names" : "does not name"} the store's list of deleted people`, Boolean(store.listId), listed);
    const draft = readDraft({ kind: "agreement", email: PERSON, name: "Synthetic Person", title: "Second agreement", body: "More synthetic text.", lines: [], consent: true }, "usd");
    if (!("draft" in draft)) throw Error("invalid fixture draft");
    let erased: unknown = null;
    redis.pipeline = (async (commands: Parameters<typeof original>[0]) => {
      if (erased === null && commands.some((c) => c[0] === "ZADD" && String(c[1]).startsWith("nl:agree:"))) {
        redis.pipeline = original;
        erased = (await erasePerson(store, PERSON, { kind: "person" })).ok;
      }
      return original(commands);
    }) as typeof redis.pipeline;
    const made = await createAgreement(store, draft.draft);
    redis.pipeline = original;
    is("the erasure finished, the creation is refused with the reason, and nothing of the person is there",
      [erased, made.ok ? "made" : made.reason, agreements(), redis.keys().filter((key) => key.startsWith("nl:agree:") && !key.startsWith("nl:agree:lock:")), w.id.length], [true, "erased", [], [], 32]);
    const listId = (await storeForEmail("owner@example.com"))!.listId!;
    redis.pipeline = (async (commands: Parameters<typeof original>[0]) => (commands[0][1] === ERASED_WITHIN ? [null] : original(commands))) as typeof redis.pipeline;
    const unknown = await createAgreement(store, draft.draft);
    redis.pipeline = original;
    is("whether they were deleted does not read: not saved, and nothing is left", [unknown.ok ? "made" : unknown.reason, agreements()], ["unavailable", []]);
    redis.run(["HSET", suppressedKey(listId), suppressionPrint(listId, PERSON), Math.floor(Date.now() / 1000) - 16 * 60]);
    is("(control) deleted longer ago, an agreement can be made with them again", (await createAgreement(store, draft.draft)).ok, true);
  }

  part("(control) nothing in the way");
  const plain = await during(async () => undefined);
  is("saved, both records there, and the lock let go", [plain.saved, agreements().length, redis.keys().filter((key) => key.startsWith("nl:agree:lock:"))], [true, 4, []]);
  done();
}
main().catch((e) => {
  console.error(e);
  process.exit(1);
});
