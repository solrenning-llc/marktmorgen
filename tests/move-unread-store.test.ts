/**
 * An account's move holds the lock of each of its stores and reads it again (lib/store.ts withStores). A store with no
 * record then, or with one that did not read, was left out, and the move went on: the old address's list was deleted,
 * the move was answered as done, and that store was on neither address's list. Now the move stops as busy before it
 * writes or deletes anything of its own. (A store still in the old form is first given its catalog's records, under its
 * lock, as any change to it does.)
 *
 * Synthetic accounts only; the in-memory Redis.
 */
import { createHash } from "node:crypto";
import { accountStores, claimHandle, createStore, moveAccount, storeForEmail } from "@/lib/store";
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
  part("Another store that is not read under its lock stops the move before it writes or deletes anything");
  for (const [what, answer] of [["a record that does not read", "{"], ["no record", null]] as const) {
    const { from, to } = await account();
    const key = otherKey(await accountStores(from));
    let locked = false;
    const changes: string[] = [];
    const unread = async (batch: Batch) => {
      if (batch[0][0] === "SET" && batch[0][1] === key.replace(":owner:", ":lock:")) locked = true;
      changes.push(...written(batch));
      return locked && batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === key ? [answer] : undefined;
    };
    is(
      `${what}: busy, nothing written or deleted, both stores on their account`,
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

  part("A first store in the old form is given its catalog's records, and nothing of the move is written");
  {
    const { from, to } = await account();
    const key = otherKey(await accountStores(from));
    const { catalog: _catalog, ...old } = JSON.parse((await real([["GET", ownerKey(from)]]))[0] as string);
    await real([["SET", ownerKey(from), JSON.stringify({ ...old, products: [] })]]);
    let locked = false;
    const changes: string[] = [];
    const unread = async (batch: Batch) => {
      changes.push(...written(batch));
      if (batch[0][0] === "SET" && batch[0][1] === key.replace(":owner:", ":lock:")) locked = true;
      return locked && batch.length === 1 && batch[0][0] === "GET" && batch[0][1] === key ? [null] : undefined;
    };
    const catalogOf = async () => Boolean(JSON.parse(((await real([["GET", ownerKey(from)]]))[0] as string | null) ?? "null")?.catalog?.id);
    is("(it starts with no catalog of its own)", await catalogOf(), false);
    is("busy, the catalog made, both stores on their account", [await move(from, to, unread), await catalogOf(), await names(from, to), await storesOf(from)], ["StoreBusyError", true, ["First", null], ["First", "Other"]]);
    const record = [ownerKey(from), ownerKey(from).replace(":owner:", ":before-catalog:")];
    is("written: that store's record, its backup and its catalog's count, once each, and no key of the move", changes.map((k) => (k.startsWith("nl:catalog:") ? "catalog" : k)).sort(), ["catalog", ...record].sort());
    is("and the next try moves both", [await move(from, to, async () => undefined), await storesOf(from), await storesOf(to)], ["ok", [], ["First", "Other"]]);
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
