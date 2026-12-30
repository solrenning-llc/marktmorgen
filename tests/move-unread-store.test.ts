/**
 * An account's move holds the lock of each of its stores and reads it again (lib/store.ts withStores). A store
 * whose record did not read then was left out, and the move went on: the old address's list was deleted, the move was
 * answered as done, and that store was on neither address's list. Now the move stops as busy before it changes either
 * address or list. Only a store deleted since the list was read is left out.
 *
 * Synthetic accounts only; the in-memory Redis.
 */
import { createHash } from "node:crypto";
import { accountStores, claimHandle, createStore, deleteStore, moveAccount, storeForEmail } from "@/lib/store";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Batch = (string | number)[][];
const real = redis.pipeline.bind(redis);
const ownerKey = (email: string) => `nl:store:owner:${createHash("sha256").update(`nimbus-store:${email}`).digest("hex").slice(0, 40)}`;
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
const READS = ["GET", "MGET", "SMEMBERS", "SCARD", "SISMEMBER", "ZSCORE", "EXISTS"];
/** Every key that these commands write or delete, a script's keys included; a store's lock is not one of them. */
const written = (batch: Batch) =>
  batch
    .filter((c) => !READS.includes(String(c[0])))
    .flatMap((c) => (c[0] === "EVAL" ? c.slice(3, 3 + Number(c[2])) : c[0] === "DEL" ? c.slice(1) : [c[1]]))
    .map(String)
    .filter((key) => !key.startsWith("nl:store:lock:"));
/** Where the account's other store is kept. */
const otherKey = (stores: { extra: boolean; sid: string }[]) => ownerKey(`#${stores.find((s) => s.extra)!.sid}`);

async function main(): Promise<void> {
  redis.clear();
  part("Another store whose record does not read under its lock stops the move before it writes or deletes anything");
  {
    const { from, to } = await account();
    const key = otherKey(await accountStores(from));
    let locked = false;
    const changes: string[] = [];
    const unread = async (batch: Batch) => {
      if (batch[0][0] === "SET" && batch[0][1] === key.replace(":owner:", ":lock:")) locked = true;
      changes.push(...written(batch));
      return locked && batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === key ? ["{"] : undefined;
    };
    is(
      "busy, nothing written or deleted, both stores on their account",
      [await move(from, to, unread), locked, changes, await names(from, to), await storesOf(from)],
      ["StoreBusyError", true, [], ["First", null], ["First", "Other"]],
    );
    is("and the next try moves both", [await move(from, to, async () => undefined), await storesOf(from), await storesOf(to)], ["ok", [], ["First", "Other"]]);
  }

  part("No answer from Redis for it, thrown by the client, stops the move too");
  {
    const { from, to } = await account();
    const key = otherKey(await accountStores(from));
    let locked = false;
    const changes: string[] = [];
    const lost = async (batch: Batch) => {
      changes.push(...written(batch));
      if (batch[0][0] === "SET" && batch[0][1] === key.replace(":owner:", ":lock:")) locked = true;
      if (locked && batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === key) throw new UnknownReplyError("a pipeline with a missing or extra reply");
      return undefined;
    };
    is("the error goes up, nothing written or deleted, both stores on their account", [await move(from, to, lost), locked, changes, await names(from, to), await storesOf(from)], ["UnknownReplyError", true, [], ["First", null], ["First", "Other"]]);
  }

  part("Another store deleted after the list was read does not stop a move");
  for (const unsure of [undefined, true]) {
    const { from, to } = await account();
    const stores = await accountStores(from);
    const key = otherKey(stores);
    let deleted: unknown = null;
    const meanwhile = async (batch: Batch) => {
      if (deleted !== null || batch[0][0] !== "SET" || batch[0][1] !== key.replace(":owner:", ":lock:")) return undefined;
      deleted = false;
      const hooked = redis.pipeline;
      // `unsure`: the record is gone, and the step that takes the store's id off the list is lost.
      redis.pipeline = (async (step: Batch) => {
        if (unsure && step.some((c) => c[0] === "SREM")) throw new Error("connection lost");
        return real(step);
      }) as typeof redis.pipeline;
      deleted = await deleteStore(`#${stores.find((s) => s.extra)!.sid}`, async () => undefined);
      redis.pipeline = hooked;
      return undefined;
    };
    const answer = await move(from, to, meanwhile);
    const { ok, unsure: said } = deleted as unknown as { ok: boolean; unsure?: boolean };
    is(`${unsure ? "its id still on the list" : "its id off the list"}: the account moves with the store it has`, [answer, ok, said, await names(from, to), await storesOf(from), await storesOf(to)], ["ok", true, unsure, [null, "First"], [], ["First"]]);
  }

  part("Another store that is gone, its id still in the account's list, does not stop a move");
  {
    const { from, to } = await account();
    await createStore(from, `goneshop${shops}`, "Gone", "");
    await real([["DEL", ownerKey(`#${(await accountStores(from)).find((s) => s.name === "Gone")!.sid}`)]]);
    is("the account moves with the stores it has", [await move(from, to, async () => undefined), await storesOf(from), await storesOf(to)], ["ok", [], ["First", "Other"]]);
  }
  done();
}

main().catch((error) => {
  console.info(error);
  process.exit(1);
});
