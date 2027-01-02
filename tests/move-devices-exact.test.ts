/**
 * The browsers an account knows, carried to its new address (moveDevices in lib/auth.ts, #4227): a list that could not
 * be read is never taken for an empty one and deleted, and what is carried is kept with its end.
 *
 * Synthetic addresses.
 */
import { moveDevices, noteSignIn } from "@/lib/auth";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY = "tests-only-not-a-real-deployment-secret";

type Batch = (string | number)[][];
const [OLD, NEW] = ["lia@example.com", "lia-new@example.com"];
const DAYS = 400 * 24 * 60 * 60;
const send = redis.pipeline.bind(redis);
/** What each address's list has, and whether it ends in its days. */
const lists = () => redis.keys().filter((key) => key.startsWith("nl:auth:devices:")).map((key) => [Number(redis.run(["SCARD", key])), Number(redis.run(["TTL", key])) > DAYS - 60]);
/** Moves an account with two browsers, the batch that `first` names answered by `how`; says how it ended, and how often it was asked. */
async function moved(first: string, how: (batch: Batch) => Promise<unknown[]>, times = 1): Promise<[string, number]> {
  redis.clear();
  for (const browser of ["a", "b"]) await noteSignIn(OLD, browser.repeat(64), "link", "");
  let asked = 0;
  redis.pipeline = (async (batch: Batch) => (batch[0][0] === first && (asked += 1) <= times ? how(batch) : send(batch))) as typeof redis.pipeline;
  const end = await moveDevices(OLD, NEW).then(() => "done", () => "failed");
  redis.pipeline = send as typeof redis.pipeline;
  return [end, asked];
}
const lost = async (): Promise<unknown[]> => { throw new Error("synthetic: no answer"); };

async function main(): Promise<void> {
  part("A list that could not be read stays where it is");
  for (const [what, how] of [["not a list", async () => [null]], ["a member that is not text", async () => [["x", 7]]], ["no answer", async () => []], ["refused", lost]] as [string, () => Promise<unknown[]>][]) {
    is(what, [await moved("SMEMBERS", how), lists()], [["failed", 1], [[2, true]]]);
  }

  part("A list that was read is carried, with its end");
  is("control", [await moved("-", lost), lists()], [["done", 0], [[2, true]]]);
  const [key] = redis.keys().filter((one) => one.startsWith("nl:auth:devices:"));
  await moveDevices(OLD, NEW);
  is("an address with none: nothing is written, and the new one's list stays", [lists(), redis.keys().includes(key)], [[[2, true]], true]);
  is("carried, its answer lost: asked again", [await moved("SADD", async (batch) => { await send(batch); return lost(); }), lists()], [["done", 2], [[2, true]]]);
  is("the new one refused each time: failed, and the old list stays", [await moved("SADD", async (batch) => [null, ...(await send(batch.slice(1)))], 2), lists()], [["failed", 2], [[2, true]]]);
  is("its end not kept: asked again", [await moved("SADD", async (batch) => [...(await send([batch[0]])), 0]), lists()], [["done", 2], [[2, true]]]);
  is("nothing written, twice: failed, and the old list stays", [await moved("SADD", lost, 2), lists()], [["failed", 2], [[2, true]]]);
  is("its end not kept, twice: failed, and the old list stays", [await moved("SADD", async () => [2, 0], 2), lists()], [["failed", 2], [[2, true]]]);
  is("the old list not confirmed deleted: asked again", [await moved("DEL", async () => [null]), lists()], [["done", 2], [[2, true]]]);
  is("nor the second time: failed, with the browsers known at both", [await moved("DEL", async () => [null], 2), lists()], [["failed", 2], [[2, true], [2, true]]]);
  is("the new list refused, its end confirmed: asked again", [await moved("SADD", async () => [null, 1]), lists()], [["done", 2], [[2, true]]]);
  redis.clear();
  let asked = 0;
  redis.pipeline = (async (batch: Batch) => (batch[0][0] === "DEL" && (asked += 1) ? lost() : send(batch))) as typeof redis.pipeline;
  is("an address with none, its deletion never answered: failed", [await moveDevices(OLD, NEW).then(() => "done", () => "failed"), asked], ["failed", 2]);
  redis.pipeline = send as typeof redis.pipeline;
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
