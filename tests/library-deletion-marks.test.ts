/**
 * lib/buyer-library.ts rememberBuyersAt and rememberBuyerAt (#4754), step by step: whose purchase is noted against the
 * second they were deleted from the store, and what happens when a deletion lands in the middle or a mark does not read.
 * tests/i4754-sweep-library.test.ts and tests/i4754-thanks-library.test.ts go through the sweep and the thanks page.
 * Synthetic addresses, in-memory Redis.
 */
import { rememberBuyerAt, rememberBuyersAt, storesBoughtFrom } from "@/lib/buyer-library";
import { claimHandle, ensureListId, ensureStoreId, storeForEmail } from "@/lib/store";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Command = (string | number)[];
const ANA = "ana@example.com";
const BEN = "ben@example.com";
const DELETED = 1_700_000_000;

async function main(): Promise<void> {
  console.error = () => {};
  await claimHandle("library@example.com", "library", "Harbor Books", "");
  await ensureStoreId("library@example.com");
  await ensureListId("library@example.com");
  const { sid, listId } = (await storeForEmail("library@example.com"))! as { sid: string; listId: string };
  const mark = (email: string, at: number | string) => redis.run(["HSET", suppressedKey(listId), suppressionPrint(listId, email), at]);
  const clear = () => redis.run(["DEL", ...redis.keys().filter((key) => key.startsWith("nl:lib:")), suppressedKey(listId)]);
  const noted = async (...emails: string[]) => (await Promise.all(emails.map(storesBoughtFrom))).map((stores) => stores.length);
  const readsMarks = (c: Command) => (c[0] === "HMGET" || c[0] === "HGET") && c[1] === suppressedKey(listId);
  let writes = 0;
  /** Runs `work`; the `nth` read of the marks is met by `meet`, which may write a deletion or answer in its place. */
  const meeting = async (nth: number, meet: () => unknown[] | void, work: () => Promise<void>): Promise<void> => {
    const real = redis.pipeline;
    let read = 0;
    writes = 0;
    redis.pipeline = (async (commands: Command[]) => {
      if (commands.some((c) => c[0] === "EVAL" && c.some((arg) => String(arg).startsWith("nl:lib:")))) writes += 1;
      if (commands.some(readsMarks) && (read += 1) === nth) {
        const answered = meet();
        if (answered) return answered;
      }
      return real.call(redis, commands);
    }) as typeof redis.pipeline;
    try {
      await work();
    } finally {
      redis.pipeline = real;
    }
    if (read < nth) throw new Error("the marks were not read that often");
  };

  for (const [name, note] of [
    ["the sweep", (at: number) => rememberBuyersAt(sid, listId, [{ email: ANA, at }])],
    ["the thanks page", (at: number) => rememberBuyerAt(sid, listId, ANA, at)],
  ] as const) {
    part(`${name}: only a purchase after the deletion is noted`);
    for (const [when, at, stores] of [["before", DELETED - 1, 0], ["in the same second", DELETED, 0], ["after", DELETED + 1, 1]] as const) {
      clear();
      mark(ANA, DELETED);
      await note(at);
      is(when, await noted(ANA), [stores]);
    }
    clear();
    mark(ANA, "not a time");
    await note(DELETED + 1);
    is("a mark that does not read notes nothing", await noted(ANA), [0]);
  }

  part("the sweep: several purchases of one person in a pass, the latest decides whatever their order");
  for (const [order, times] of [["newest first", [DELETED + 5, DELETED - 5]], ["oldest first", [DELETED - 5, DELETED + 5]]] as const) {
    clear();
    mark(ANA, DELETED);
    await rememberBuyersAt(sid, listId, times.map((at) => ({ email: ANA, at })));
    is(order, await noted(ANA), [1]);
  }

  part("the sweep: one buyer's deletion says nothing of another's purchase");
  clear();
  mark(ANA, DELETED);
  await meeting(1, () => undefined, () => rememberBuyersAt(sid, listId, [{ email: ANA, at: DELETED - 1 }, { email: BEN, at: DELETED - 1 }]));
  is("the other one is noted", await noted(ANA, BEN), [0, 1]);
  for (const at of [DELETED - 1, DELETED]) {
    await meeting(1, () => undefined, () => rememberBuyersAt(sid, listId, [{ email: ANA, at }]));
    is(`somebody known to be deleted is never written, not even to be taken back (${at - DELETED})`, writes, 0);
  }

  part("the sweep: a deletion, or no answer, between its two reads");
  for (const [what, at, stores] of [["deleted in the purchase's second: taken back", DELETED, 0], ["deleted before the purchase: kept", DELETED - 1, 1]] as const) {
    clear();
    await meeting(2, () => void mark(ANA, at), () => rememberBuyersAt(sid, listId, [{ email: ANA, at: DELETED }]));
    is(what, await noted(ANA), [stores]);
  }
  clear();
  await meeting(2, () => [], () => rememberBuyersAt(sid, listId, [{ email: ANA, at: DELETED }]));
  is("the second read does not answer: taken back, for the next pass to note", await noted(ANA), [0]);
  await meeting(1, () => [], () => rememberBuyersAt(sid, listId, [{ email: ANA, at: DELETED }])).catch(() => {});
  is("the first read does not answer: nothing is written", [writes, await noted(ANA)], [0, [0]]);
  await rememberBuyersAt(sid, listId, [{ email: ANA, at: DELETED }]);
  is("(control) the next pass notes it", await noted(ANA), [1]);

  done();
}
void main();
