/**
 * Issues #4341 and #4343 (Codex G): an account's move writes the store at the new address under the old address's lock,
 * and one that then could not write one of the account's other stores took that copy back with a plain DEL. A change
 * saved at the new address in between was deleted with it. The copy now goes only while it is still exactly what the
 * move wrote (lib/store.ts takeCopyBack); otherwise it stays, and the move is stopped as before.
 *
 * The other store is taken back as well, also when its own write landed and only the answer was lost. One that is not
 * known to be back keeps the copy there, so that the move is repaired: with its record naming the new address and the
 * account back at the old one, no list of the account had it.
 *
 * Another store that is not read under its lock stops the move before anything is written; one that is gone stops nothing.
 *
 * And the copy's own write, refused with its answer lost, was said as "taken" and left the copy at the new address.
 *
 * Synthetic accounts only; the in-memory Redis.
 */
import { createHash } from "node:crypto";
import { accountStores, claimHandle, createStore, moveAccount, settleDoubledStore, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Batch = (string | number)[][];
const real = redis.pipeline.bind(redis);
const ownerKey = (email: string) => `nl:store:owner:${createHash("sha256").update(`nimbus-store:${email}`).digest("hex").slice(0, 40)}`;
const isWrite = (batch: Batch, key: string) => batch.length === 1 && batch[0][0] === "EVAL" && String(batch[0][1]).includes("fenced-set") && String(batch[0][4]) === key;

/** Whether this deletes the copy a move wrote at the new address. */
const takesCopy = (batch: Batch, to: string) => batch.length === 1 && batch[0][0] === "EVAL" && String(batch[0][1]).startsWith("-- marktmorgen:move-copy-settle:v1") && String(batch[0][7]) === ownerKey(to);

let shops = 0;
/** An account with a first store and one more, and the free address it moves to. */
async function account() {
  shops += 1;
  const from = `mover${shops}@example.com`;
  const to = `moved${shops}@example.com`;
  if (!(await claimHandle(from, `firstshop${shops}`, "First", "")).ok) throw new Error("no store");
  if (!(await createStore(from, `othershop${shops}`, "Other", "")).ok) throw new Error("no other store");
  return { from, to };
}
/** Moves with `hook` answering each pipeline first, or letting the stand-in answer when it returns undefined. */
async function move(from: string, to: string, hook: (batch: Batch) => Promise<unknown[] | undefined>): Promise<string> {
  redis.pipeline = (async (batch: Batch) => (await hook(batch)) ?? (await real(batch))) as typeof redis.pipeline;
  try {
    const result = await moveAccount(from, to);
    return result.ok ? "ok" : result.reason;
  } catch (error) {
    return (error as Error).constructor.name;
  } finally {
    redis.pipeline = real;
  }
}
const names = async (from: string, to: string) => [(await storeForEmail(from))?.name ?? null, (await storeForEmail(to))?.name ?? null];

/** The names of the stores on this address's account. */
const storesOf = async (address: string) => (await accountStores(address)).map((s) => s.name).sort();
/** Where the account's other store is kept. */
const otherKey = (stores: { extra: boolean; sid: string }[]) => ownerKey(`#${stores.find((s) => s.extra)!.sid}`);

/** A change saved to the store at this address. */
const edited = async (address: string) => {
  const [text] = await real([["GET", ownerKey(address)]]);
  await real([["SET", ownerKey(address), JSON.stringify({ ...(JSON.parse(String(text)) as object), name: "Edited there" })]]);
};

/** Whether this writes the record of the account's other store. */
const writesOther = (batch: Batch, from: string, to: string) =>
  batch.length === 1 && batch[0][0] === "EVAL" && String(batch[0][1]).includes("fenced-set") && ![ownerKey(from), ownerKey(to)].includes(String(batch[0][4]));

/** Refuses the write of the account's other store, after `before` ran. */
const otherRefused = (from: string, to: string, before: () => Promise<void>) => async (batch: Batch) => {
  if (!writesOther(batch, from, to)) return undefined;
  await before();
  return [0];
};

async function main(): Promise<void> {
  redis.clear();
  const logged: string[] = [];
  console.error = (...words: unknown[]) => void logged.push(words.map(String).join(" "));

  part("A move stopped at the account's other store takes its own copy back");
  {
    const { from, to } = await account();
    is("stopped as busy, the store at the old address alone", [await move(from, to, otherRefused(from, to, async () => {})), await names(from, to)], ["StoreBusyError", ["First", null]]);
    is("nothing to say", logged.filter((line) => line.includes("copy")), []);
    is("and it can be moved after", [await move(from, to, async () => undefined), await names(from, to)], ["ok", [null, "First"]]);
  }

  part("A change saved at the new address in between is kept, never deleted");
  {
    const { from, to } = await account();
    is("the edit and the old record are both there, for the repair", [await move(from, to, otherRefused(from, to, () => edited(to))), await names(from, to)], ["StoreBusyError", ["First", "Edited there"]]);
    is("and it is said in the log", logged.filter((line) => line.includes("copy is not known to be taken back")).length, 1);
  }

  part("The copy's own write not confirmed");
  {
    const { from, to } = await account();
    const lost = async (batch: Batch) => {
      if (!isWrite(batch, ownerKey(to))) return undefined;
      await real(batch);
      throw new Error("connection lost");
    };
    is("written with its answer lost: taken back, and said as busy, not as another store's", [await move(from, to, lost), await names(from, to)], ["StoreBusyError", ["First", null]]);
  }
  for (const leads of ["nowhere", "to another address"]) {
    // The store's id was saved and its own key was not (ensureStoreId), or it leads elsewhere.
    const { from, to } = await account();
    const { sid } = (await storeForEmail(from))!;
    await real([leads === "nowhere" ? ["DEL", `nl:store:id:${sid}`] : ["SET", `nl:store:id:${sid}`, "someone@example.com"]]);
    const lost = async (batch: Batch) => {
      if (!isWrite(batch, ownerKey(to))) return undefined;
      await real(batch);
      throw new Error("connection lost");
    };
    is(
      `the same, the store's id leading ${leads}: ${leads === "nowhere" ? "it is led to the old address, and the copy taken back" : "the copy stays, and so does what it leads to"}`,
      [await move(from, to, lost), await names(from, to), (await real([["GET", `nl:store:id:${sid}`]]))[0]],
      leads === "nowhere" ? ["StoreBusyError", ["First", null], from] : ["StoreBusyError", ["First", "First"], "someone@example.com"],
    );
  }
  {
    const { from, to } = await account();
    const never = async (batch: Batch) => (isWrite(batch, ownerKey(to)) ? [0] : undefined);
    is("refused with nothing there: busy", [await move(from, to, never), await names(from, to)], ["StoreBusyError", ["First", null]]);
  }
  {
    const { from, to } = await account();
    const made = async (batch: Batch) => {
      if (isWrite(batch, ownerKey(to))) await claimHandle(to, `newshop${shops}`, "Made meanwhile", "");
      return undefined;
    };
    is("a store made there meanwhile: taken, and kept", [await move(from, to, made), await names(from, to)], ["taken", ["First", "Made meanwhile"]]);
  }
  // One thing in common does not make it this store: made in the same instant, or neither with an id (an old record).
  for (const same of ["createdAt", "sid"] as const) {
    const { from, to } = await account();
    const alike = async (batch: Batch) => {
      if (isWrite(batch, ownerKey(to))) {
        await claimHandle(to, `alikeshop${shops}`, "Made meanwhile", "");
        const [mine, theirs] = (await real([["GET", ownerKey(from)], ["GET", ownerKey(to)]])).map((text) => JSON.parse(String(text)) as Record<string, unknown>);
        await real([["SET", ownerKey(to), JSON.stringify({ ...theirs, createdAt: "2026-01-01T00:00:00.000Z", [same]: mine[same] })]]);
      }
      return undefined;
    };
    is(`another store there with the same ${same}: taken, and kept`, [await move(from, to, alike), await names(from, to)], ["taken", ["First", "Made meanwhile"]]);
  }
  {
    const { from, to } = await account();
    let refused = false;
    const unread = async (batch: Batch) => {
      if (isWrite(batch, ownerKey(to))) {
        refused = true;
        return [0];
      }
      return refused && batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === ownerKey(to) ? [] : undefined;
    };
    is("refused, and whose record is there does not read: unknown, never taken", [await move(from, to, unread), await names(from, to)], ["UnknownReplyError", ["First", null]]);
  }
  {
    const { from, to } = await account();
    const lostTwice = async (batch: Batch) => {
      if (isWrite(batch, ownerKey(to))) {
        await real(batch);
        throw new Error("connection lost");
      }
      if (takesCopy(batch, to)) throw new Error("connection lost");
      return undefined;
    };
    is("its own copy left there, not taken back: busy, never taken", [await move(from, to, lostTwice), await names(from, to)], ["StoreBusyError", ["First", "First"]]);
  }
  {
    const { from, to } = await account();
    const lostEdited = async (batch: Batch) => {
      if (!isWrite(batch, ownerKey(to))) return undefined;
      await real(batch);
      await edited(to);
      throw new Error("connection lost");
    };
    is("this same store, changed there before it was taken back: kept on both for the repair, never another's", [await move(from, to, lostEdited), await names(from, to)], ["StoreBusyError", ["First", "Edited there"]]);
  }
  {
    const { from, to } = await account();
    const damaged = async (batch: Batch) => {
      if (!isWrite(batch, ownerKey(to))) return undefined;
      await real([["SET", ownerKey(to), "{"]]);
      return undefined;
    };
    is("a record there that does not read: unknown, never taken", [await move(from, to, damaged), await names(from, to)], ["UnknownReplyError", ["First", null]]);
  }

  part("Another store that is not read under its lock stops the move before anything is written");
  for (const [what, answer] of [["no reply", []], ["a record that does not read", ["{"]], ["no record", [null]]] as const) {
    const { from, to } = await account();
    const key = otherKey(await accountStores(from));
    let locked = false;
    let changes = 0;
    const unread = async (batch: Batch) => {
      if (batch[0][0] === "SET" && batch[0][1] === key.replace(":owner:", ":lock:")) locked = true;
      if (batch.some((c) => c[0] === "DEL" || (c[0] === "EVAL" && String(c[1]).includes("fenced-set")))) changes += 1;
      return locked && batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === key ? [...answer] : undefined;
    };
    is(
      `${what}: busy, nothing written or deleted, both stores on their account`,
      [await move(from, to, unread), locked, changes, await names(from, to), await storesOf(from)],
      ["StoreBusyError", true, 0, ["First", null], ["First", "Other"]],
    );
    is("and the next try moves both", [await move(from, to, async () => undefined), await storesOf(from), await storesOf(to)], ["ok", [], ["First", "Other"]]);
  }

  part("Another store that is gone, its id still in the account's list, stops neither a move nor a repair at the old address");
  {
    const { from, to } = await account();
    await createStore(from, `goneshop${shops}`, "Gone", "");
    await real([["DEL", ownerKey(`#${(await accountStores(from)).find((s) => s.name === "Gone")!.sid}`)]]);
    is("the account moves with the stores it has", [await move(from, to, async () => undefined), await storesOf(from), await storesOf(to)], ["ok", [], ["First", "Other"]]);
  }
  {
    const { from, to } = await account();
    await createStore(from, `goneshop${shops}`, "Gone", "");
    const goneSid = (await accountStores(from)).find((s) => s.name === "Gone")!.sid;
    const gone = ownerKey(`#${goneSid}`);
    let copy = "";
    // The last step is lost: the first store is on both addresses, the other one names the new address.
    redis.pipeline = (async (batch: Batch) => {
      if (batch.some((c) => c[0] === "DEL" && c[1] === ownerKey(from))) throw new Error("connection lost");
      return real(batch);
    }) as typeof redis.pipeline;
    await moveAccount(from, to, async (print) => void (copy = print)).catch(() => null);
    await real([["DEL", gone]]);
    redis.pipeline = (async (batch: Batch) => (batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === gone ? [] : real(batch))) as typeof redis.pipeline;
    is("no reply about it: the repair stops, the copy kept", [await settleDoubledStore(from, to, copy).catch((error) => (error as Error).constructor.name), await names(from, to)], ["StoreBusyError", ["First", "First"]]);
    redis.pipeline = real;
    is("no record: the repair ends, with the stores there are back on the account", [await settleDoubledStore(from, to, copy).catch((error) => (error as Error).constructor.name), await names(from, to), await storesOf(from)], [from, ["First", null], ["First", "Other"]]);
    // It was one being made: written now, at the old address, it is on the account's list, which was not touched.
    const other = JSON.parse(String((await real([["GET", otherKey(await accountStores(from))]]))[0])) as object;
    await real([["SET", gone, JSON.stringify({ ...other, sid: goneSid, name: "Made late" })]]);
    is("and a store that was being made is on the account once it is written", await storesOf(from), ["First", "Made late", "Other"]);
  }
  {
    // The store's address already points to the new address: its list would be written, so the repair waits.
    const { from, to } = await account();
    await createStore(from, `goneshop${shops}`, "Gone", "");
    const gone = ownerKey(`#${(await accountStores(from)).find((s) => s.name === "Gone")!.sid}`);
    let copy = "";
    redis.pipeline = (async (batch: Batch) => {
      if (!batch.some((c) => c[0] === "DEL" && c[1] === ownerKey(from))) return real(batch);
      await real(batch.filter((c) => c[0] === "SET"));
      throw new Error("connection lost");
    }) as typeof redis.pipeline;
    await moveAccount(from, to, async (print) => void (copy = print)).catch(() => null);
    redis.pipeline = real;
    await real([["DEL", gone]]);
    // The old record as every later write leaves it: the exact text its reader gives back.
    await real([["SET", ownerKey(from), JSON.stringify({ ...(JSON.parse(String((await real([["GET", ownerKey(to)]]))[0])) as object), email: from })]]);
    is("at the new address the repair waits, and both records stay", [await settleDoubledStore(from, to, copy).catch((error) => (error as Error).constructor.name), await names(from, to)], ["StoreBusyError", ["First", "First"]]);
  }

  part("A delete of the copy that reaches Redis late");
  {
    const { from, to } = await account();
    let late: Batch | null = null;
    const refused = otherRefused(from, to, async () => undefined);
    const delayed = async (batch: Batch) => {
      if (!takesCopy(batch, to)) return refused(batch);
      late = batch;
      throw new Error("timed out");
    };
    let copy = "";
    redis.pipeline = (async (batch: Batch) => (await delayed(batch)) ?? (await real(batch))) as typeof redis.pipeline;
    const first = await moveAccount(from, to, async (print) => void (copy = print)).catch((error) => (error as Error).constructor.name);
    redis.pipeline = real;
    is("the move stops with the copy kept", [first, late !== null, await names(from, to)], ["StoreBusyError", true, ["First", "First"]]);
    is("it is repaired, and the next move goes through", [await settleDoubledStore(from, to, copy), await move(from, to, async () => undefined), await names(from, to)], [from, "ok", [null, "First"]]);
    is("the late delete takes nothing: the store of the move made since stays", [(await real(late!))[0], await names(from, to), await storesOf(to)], [0, [null, "First"], ["First", "Other"]]);
  }

  part("The other store's own write, landed with its answer lost");
  {
    const { from, to } = await account();
    let writes = 0;
    const landed = async (batch: Batch) => {
      if (!writesOther(batch, from, to)) return undefined;
      writes += 1;
      const answer = await real(batch);
      if (writes === 1) throw new Error("connection lost");
      return answer;
    };
    is("it is taken back too", [await move(from, to, landed), await names(from, to), (await accountStores(from)).map((s) => s.name).sort()], ["StoreBusyError", ["First", null], ["First", "Other"]]);
  }
  {
    // Two other stores: the first one written cannot be taken back, the second one can.
    const { from, to } = await account();
    if (!(await createStore(from, `thirdshop${shops}`, "Third", "")).ok) throw new Error("no third store");
    const order: string[] = [];
    const uneven = async (batch: Batch) => {
      if (!writesOther(batch, from, to)) return undefined;
      const key = String(batch[0][4]);
      const again = order.includes(key);
      order.push(key);
      if (order.length === 1) return undefined;
      if (!again) return [0];
      if (key === order[0]) throw new Error("connection lost");
      return undefined;
    };
    is("one of two not taken back is enough to keep the copy", [await move(from, to, uneven), await names(from, to), new Set(order).size], ["StoreBusyError", ["First", "First"], 2]);
  }
  for (const then of ["its record is read at the new address", "nor can it be read", "nor is it known what it holds"]) {
    const { from, to } = await account();
    const before = logged.length;
    let writes = 0;
    let otherKey = "";
    const stuck = async (batch: Batch) => {
      const read = otherKey && batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === otherKey;
      if (read && then === "nor can it be read") return [7];
      if (read && then === "nor is it known what it holds") return [];
      if (!writesOther(batch, from, to)) return undefined;
      otherKey = String(batch[0][4]);
      writes += 1;
      if (writes === 1) await real(batch);
      throw new Error("connection lost");
    };
    is(`not taken back, ${then}: the copy stays, so the move waits for a repair`, [await move(from, to, stuck), await names(from, to)], ["StoreBusyError", ["First", "First"]]);
    is("and it is said in the log", logged.slice(before).filter((line) => line.includes("were not all taken back")).length, 1);
  }
  done();
}

main().catch((error) => {
  console.info(error);
  process.exit(1);
});
