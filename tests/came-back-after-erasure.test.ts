/**
 * Somebody deleted from a store who buys there again is a student and a member like any other. A deletion leaves a
 * one-way print of the address for good, so that the store never emails them again (lib/suppression.ts). Three writes
 * asked only whether that print was there, not whether the deletion was under way, so for whoever came back a hand-in
 * was refused for good, a file could not be sent for review, and an RSVP answered that the event was over. Each now
 * refuses only a deletion that may still be running (DELETION_RUN_SECONDS and the time the request already ran).
 *
 * Synthetic people, the stand-in Redis, nothing outside.
 */
import { HandInErasedError, handIn, submissionOf } from "@/lib/assignment";
import type { Task } from "@/lib/assignment-rules";
import { cancelRsvp, createEvent, rsvp, rsvpsOf } from "@/lib/community-events";
import { memberKey } from "@/lib/community";
import { openSubmissionDoor, type DoorAsk, type DoorSteps } from "@/lib/submission-store";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { DELETION_RUN_SECONDS, justErased, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { dataUsed } from "@/lib/store-data";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const EMAIL = "came.back@example.com";
const WHO = "0123456789abcdef";
const TASK = { prompt: "Write it.", review: true, gate: false, file: false } as Task;
const now = () => Math.floor(Date.now() / 1000);

async function main(): Promise<void> {
  const owner = "cameback@example.com";
  await claimHandle(owner, "cameback", "Came Back School", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await ensureListId(owner);
  await setSubscription(owner, { customerId: "cus_cameback00001", subscriptionId: "sub_cameback00001", active: true, tier: "creator", period: paidPeriod() });
  const club = (await setCommunity(owner, true))!;
  const store = (await storeForEmail(owner))! as Store;
  const listId = store.listId!;
  const made = await createEvent(club, { title: "Bread night", about: "Synthetic only.", start: Date.now() + 86_400_000, minutes: 60, tz: "UTC", cap: 0, where: "room", link: "", meet: null, only: [] });
  if (!made.ok) throw new Error("no event");
  const community = club.community!.id;

  const print = (value: string | number) => redis.run(["HSET", suppressedKey(listId), suppressionPrint(listId, EMAIL), String(value)]);
  let lesson = 0;
  const said = (error: unknown) => (error instanceof HandInErasedError ? "deleted" : error instanceof Error ? error.name : "?");
  /** Work handed in on a lesson of its own: what it answered, and whether it is kept. */
  const hand = async (startedAt: number) => {
    const id = `lsncameback${String((lesson += 1)).padStart(2, "0")}`.slice(-12);
    const answer = await handIn({ courseId: "crs_came_back", lessonId: id, who: WHO, email: EMAIL, task: TASK, text: "My work.", file: null, data: store, erasure: { listId, email: EMAIL, startedAt } }).then((r) => r.state, said);
    return [answer, (await submissionOf("crs_came_back", id, WHO)) !== null];
  };
  const steps = { uploadBudgetCouldOpen: async () => true, reserveStoreUpload: async () => true, openReservedVault: async () => ({ ok: false, reason: "full" }) } as unknown as DoorSteps;
  /** A file sent for review, in a store with no space left: "full" says the door got past the question of a deletion. */
  const send = async (startedAt: number) => {
    const opened = await openSubmissionDoor({
      store, data: store, listId, folder: "0123456789abcdef0123456789abcdef", courseId: "crs_came_back", lessonId: "lessonfile01", who: WHO, email: EMAIL,
      setup: { instruction: "Send it.", kinds: ["video"], maxBytes: 1_000_000, keepDays: 30 }, file: { bytes: 1_000, type: "video/mp4", name: "form.mp4", limitBytes: 1_000_000_000 }, nowSeconds: startedAt / 1000,
    } as unknown as DoorAsk, steps).catch(said);
    return typeof opened === "string" ? opened : opened.ok ? "open" : opened.reason;
  };
  const come = async (startedAt: number) => {
    // The place taken by the try before is given back first, so each one starts with none.
    await cancelRsvp(community, made.event, memberKey(EMAIL), club);
    const answer = await rsvp(community, made.event, memberKey(EMAIL), club, Date.now(), { listId, email: EMAIL, startedAt }).catch(said);
    return [answer, (await rsvpsOf(community, memberKey(EMAIL))).length];
  };
  const all = async (startedAt = Date.now()) => [await hand(startedAt), await send(startedAt), await come(startedAt)];

  part("Nobody was deleted");
  is("control: the work, the file and the place are taken", await all(), [["waiting", true], "full", ["added", 1]]);

  part("Deleted long ago, and back");
  for (const [name, ago] of [["a year ago", 365 * 86_400], ["as soon as the deletion is over", DELETION_RUN_SECONDS + 5]] as const) {
    print(now() - ago);
    is(name, await all(), [["waiting", true], "full", ["added", 1]]);
  }

  part("A deletion that may still be running");
  for (const [name, ago, ran] of [["just now", 0, 0], ["fourteen minutes ago", 14 * 60, 0], ["a request that ran for a minute since", DELETION_RUN_SECONDS + 30, 60]] as const) {
    print(now() - ago);
    is(name, await all(Date.now() - ran * 1000), [["deleted", false], "unavailable", ["closed", 0]]);
  }

  part("A print that does not read");
  print("yesterday");
  is("nothing is kept, and none of the three says otherwise", await all(), [["deleted", false], "UnknownReplyError", ["UnknownReplyError", 0]]);
  const before = (await dataUsed(store))?.used;
  await come(Date.now());
  is("the room taken for the place is given back", (await dataUsed(store))?.used, before);
  is("asked by itself, it is unknown", await justErased({ listId, emails: [EMAIL], ranSeconds: 0 }).catch(said), "UnknownReplyError");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
