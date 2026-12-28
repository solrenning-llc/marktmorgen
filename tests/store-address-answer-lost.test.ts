/**
 * A store made, or moved to a new address, whose answer was lost keeps that address (lib/store.ts, landedAnyway).
 *
 * claimHandle, createStore and renameHandle take the address first and write the store after. When the write landed and
 * only its answer was lost, the address was given back all the same: the store was on an address that led nowhere, and
 * the next press said "already" or "same". The record is now read again first. Synthetic, in-memory Redis.
 */
import { claimHandle, createStore, ownerKey, renameHandle, storeForEmail, storeForHandle, accountStores } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

console.error = () => {};
type Commands = (string | number)[][];
const original = redis.pipeline.bind(redis);
/** The next write of a store's record is lost before it runs, or its answer after; the read after it can fail too. */
let fault: "before" | "after" | "after, then unread" | "before, then unread" | "after, then unread twice" | "first only" | "second only" | null = null;
let failRead = "";
/** The next id written on its own fails. */
let idFails = false;
/** Runs once, just after the next write whose answer is lost. */
let then: (() => void) | null = null;
let failures = 0;
redis.pipeline = (async (commands: Commands) => {
  const record = commands.flatMap((c) => c).find((arg) => String(arg).startsWith("nl:store:owner:"));
  if (failRead && commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === failRead) {
    failures -= 1;
    if (failures === 0) failRead = "";
    // Unreadable, then not answered.
    if (failures % 2 === 1) throw new Error("synthetic: not answered");
    return ["{"];
  }
  if (idFails && commands.length === 1 && String(commands[0][1]).startsWith("nl:store:id:") && commands[0][0] === "SET") {
    idFails = false;
    throw new Error("synthetic: the id was not written");
  }
  if (fault && record && (commands[0][0] === "SET" || commands[0][0] === "EVAL")) {
    const kind = fault;
    fault = null;
    if (kind.startsWith("after")) await original(commands);
    // Redis stopped after the first command, or did the second and not the first.
    if (kind === "first only") await original(commands.slice(0, 1));
    if (kind === "second only") await original(commands.slice(1));
    if (kind.includes("unread")) {
      failRead = String(record);
      failures = kind.endsWith("twice") ? 2 : 3;
    }
    then?.();
    then = null;
    throw new Error("synthetic: the answer was lost");
  }
  return original(commands);
}) as typeof redis.pipeline;

const said = async (work: Promise<{ ok: boolean; reason?: string }>) => work.then((result) => (result.ok ? "ok" : String(result.reason)), () => "failed");
const leads = async (handle: string) => (await storeForHandle(handle))?.handle ?? null;
const key = (handle: string) => redis.run(["GET", `nl:store:handle:${handle}`]);

async function main(): Promise<void> {
  const OWNER = "address-lost@example.com";

  part("A first store");
  redis.clear();
  fault = "before";
  is("not written: said so, and the address is free again", [await said(claimHandle(OWNER, "lostone", "Lost", "")), key("lostone")], ["failed", null]);
  fault = "after";
  is("written, its answer lost: it is made, on its address", [await said(claimHandle(OWNER, "lostone", "Lost", "")), await leads("lostone")], ["ok", "lostone"]);
  const first = (await storeForEmail(OWNER))!;
  is("and found by its id", redis.run(["GET", `nl:store:id:${first.sid}`]), OWNER);

  part("One more store on the account");
  fault = "before";
  is("not written: said so, the address free and no place taken", [await said(createStore(OWNER, "losttwo", "Two", "")), key("losttwo"), (await accountStores(OWNER)).length], ["failed", null, 1]);
  fault = "after";
  is("written, its answer lost: it is made, on its address, in the account", [await said(createStore(OWNER, "losttwo", "Two", "")), await leads("losttwo"), (await accountStores(OWNER)).length], ["ok", "losttwo", 2]);

  part("A new address");
  fault = "before";
  is("not written: said so, the address free, the store where it was", [await said(renameHandle(OWNER, "lostnew")), key("lostnew"), await leads("lostone")], ["failed", null, "lostone"]);
  fault = "after";
  is("written, its answer lost: moved, both addresses lead to it", [await said(renameHandle(OWNER, "lostnew")), await leads("lostnew"), await leads("lostone")], ["ok", "lostnew", "lostnew"]);
  fault = "after";
  is("back to an address it already has: the same", [await said(renameHandle(OWNER, "lostone")), await leads("lostone"), await leads("lostnew")], ["ok", "lostone", "lostone"]);

  part("A new store's id");
  const third = "address-lost-three@example.com";
  fault = "after";
  idFails = true;
  is("made, its answer lost and its id not written again: it is made", await said(claimHandle(third, "lostid", "Id", "")), "ok");
  is("and found by its id, which went before the record", redis.run(["GET", `nl:store:id:${(await storeForEmail(third))!.sid}`]), third);
  const ids = () => redis.keys().filter((k) => k.startsWith("nl:store:id:")).length;
  const before = ids();
  fault = "before";
  await said(createStore(third, "lostidtwo", "Id", ""));
  is("a store that was not made leaves no id", ids(), before);
  const cut = "address-lost-cut@example.com";
  fault = "first only";
  is("only the id was written: the store is not made, and its id goes", [await said(claimHandle(cut, "lostcut", "Cut", "")), ids(), key("lostcut")], ["failed", before, null]);
  fault = "second only";
  is("the record was written and not its id: made, and the id is written again", [await said(claimHandle(cut, "lostcut", "Cut", "")), redis.run(["GET", `nl:store:id:${(await storeForEmail(cut))!.sid}`])], ["ok", cut]);
  fault = "first only";
  is("one more store: the same", [await said(createStore(cut, "lostcuttwo", "Cut", "")), ids(), (await accountStores(cut)).length], ["failed", before + 1, 1]);
  fault = "second only";
  is("and the same", [await said(createStore(cut, "lostcuttwo", "Cut", "")), await leads("lostcuttwo"), ids()], ["ok", "lostcuttwo", before + 2]);

  part("Another tab moves the store again before the lost answer is looked into");
  fault = "after";
  const at = await ownerKey(third);
  then = () => {
    const kept = JSON.parse(String(redis.run(["GET", at])));
    redis.run(["SET", at, JSON.stringify({ ...kept, handle: "lostlater", previousHandles: [...kept.previousHandles, kept.handle] })]);
    redis.run(["SET", "nl:store:handle:lostlater", third]);
  };
  is("the address in between stays the store's own", [await said(renameHandle(third, "lostmiddle")), await leads("lostmiddle")], ["failed", "lostlater"]);
  fault = "before";
  is("an address it already had, and a move that was not written: said so, both still its own", [await said(renameHandle(third, "lostid")), await leads("lostid"), await leads("lostlater")], ["failed", "lostlater", "lostlater"]);

  fault = "before";
  then = () => void redis.run(["SET", "nl:store:handle:losttaken", "address-lost-other@example.com"]);
  is("a move that was not written, its address another creator's by then: never taken from them", [await said(renameHandle(third, "losttaken")), key("losttaken")], ["failed", "address-lost-other@example.com"]);

  part("The record cannot be read after the failed write");
  fault = "after, then unread";
  is("said as a failure, and the address the store is on is kept", [await said(renameHandle(OWNER, "lostfar")), await leads("lostfar")], ["failed", "lostfar"]);
  is("the record itself is whole", (await storeForEmail(OWNER))?.previousHandles.sort(), ["lostnew", "lostone"]);
  const other = "address-lost-two@example.com";
  fault = "after, then unread";
  is("a first store: the same", [await said(claimHandle(other, "lostother", "Other", "")), await leads("lostother")], ["failed", "lostother"]);
  is("(its record is at its own key)", redis.run(["GET", await ownerKey(other)]) !== null, true);
  fault = "after, then unread twice";
  is("read at the third try: moved", [await said(renameHandle(OWNER, "lostthree")), await leads("lostthree")], ["ok", "lostthree"]);
  fault = "before, then unread";
  is("never read, and the store was not made: said so, the address stays taken", [await said(createStore(OWNER, "lostnever", "Never", "")), key("lostnever") !== null, await leads("lostnever")], ["failed", true, null]);
  done();
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
