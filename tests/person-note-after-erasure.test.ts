/**
 * A note about a buyer sent before they were deleted from the store is not kept once they are (#4385, Codex L): it is
 * written in one step with the check that the mark of their deletion is not there (lib/buyer-profile.ts,
 * ADD_PERSON_NOTE). The deletion writes that mark before it takes the notes (lib/crm.ts, then lib/buyer-profile.ts),
 * so a note that lands later writes nothing until the person comes back. (A sequence's note is held by its run's lease,
 * which the deletion takes away first: tests/flow-lease-effect.test.ts.)
 *
 * The real route and the real deletion, on the stand-in Redis. Every person here is synthetic.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/person/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { ADD_PERSON_NOTE, addPersonNote, readPersonNotes } from "@/lib/buyer-profile";
import { CrmPersonGone, personReturned } from "@/lib/crm";
import { ERASERS, erasePerson } from "@/lib/person-erasure";
import { personKey } from "@/lib/person-key";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, storeForEmail } from "@/lib/store";
import { dataKey } from "@/lib/store-data";
import { personNoteFailureWords } from "@/components/person-notes";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "notes-owner@example.com";
const DANA = "dana.gone@example.com";
const HAL = "hal.stays@example.com";
type Batch = (string | number)[][];

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "noteshop", "Note shop", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  const store = (await storeForEmail(OWNER))!;
  const stats = store.statsId!;
  const session = await openSession(OWNER);
  const room = () => Number(redis.run(["HGET", dataKey(store)!, "pn"]) ?? 0);
  const words = async (email: string) => (await readPersonNotes(stats, personKey(stats, email))).map((note) => note.text);
  const send = async (email: string, text: string) => {
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/person", {
      method: "POST",
      headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` },
      body: JSON.stringify({ action: "note", person: personKey(stats, email), text }),
    }));
    return [response.status, ((await response.json()) as { error?: string }).error ?? "saved"];
  };

  part("The buyer is deleted between the note's room and its write");
  is("control: a note about them is kept", [await send(DANA, "Likes sourdough."), await words(DANA)], [[200, "saved"], ["Likes sourdough."]]);
  await send(HAL, "Asked about rye.");
  const halAlone = room() / 2; // two notes of the same length each
  const real = redis.pipeline.bind(redis);
  let erased: boolean | null = null;
  redis.pipeline = (async (commands: Batch) => {
    if (erased === null && commands[0]?.[1] === ADD_PERSON_NOTE) {
      erased = false;
      erased = (await erasePerson(store, DANA, { kind: "person" })).ok;
    }
    return real(commands);
  }) as typeof redis.pipeline;
  const late = await send(DANA, "Private follow-up.").finally(() => {
    redis.pipeline = real as typeof redis.pipeline;
  });
  is("control: the deletion completed in between", erased, true);
  is("the note is refused, and the studio is told why", late, [404, "person_deleted"]);
  is("no note about them is kept, and nobody is listed for one", [await words(DANA), redis.run(["SMEMBERS", `nl:person:${stats}:who`])], [[], [personKey(stats, HAL)]]);
  is("its room went back, with the first note's", room(), halAlone);
  is("the box says it did not save, and why", personNoteFailureWords({ ok: false, error: "person_deleted" }), "That did not save. This person was deleted from your store, so no notes are kept about them.");

  part("After the deletion");
  is("another note, sent after it, is refused too", await addPersonNote(stats, personKey(stats, DANA), "sequence", "Day 3 done.", store).catch((error: unknown) => error instanceof CrmPersonGone), true);
  is("control: another buyer's note is kept", [await send(HAL, "Bought the course."), (await words(HAL)).length], [[200, "saved"], 2]);
  await personReturned(stats, DANA, Date.now() + 1_000);
  is("once they come back on their own, a note is kept again", [await send(DANA, "Back again."), await words(DANA)], [[200, "saved"], ["Back again."]]);

  part("The deletion's own order");
  const at = (module: string) => ERASERS.findIndex((eraser) => eraser.module === module);
  is("the mark is written before the notes are taken", at("lib/crm.ts") >= 0 && at("lib/crm.ts") < at("lib/buyer-profile.ts"), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
