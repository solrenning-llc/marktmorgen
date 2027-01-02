/**
 * The browsers an account knows, carried to its new address (moveDevices in lib/auth.ts, #4227): the old list is
 * deleted only once its copy, with its end, is confirmed.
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
  const both = [[2, true], [2, true]];
  part("The old list goes once the new one is there, with its end");
  is("control", [await moved("-", lost), lists()], [["done", 0], [[2, true]]]);
  const [key] = redis.keys().filter((one) => one.startsWith("nl:auth:devices:"));
  await moveDevices(OLD, NEW);
  is("an address with none: the new one's list stays", [lists(), redis.keys().includes(key)], [[[2, true]], true]);
  await noteSignIn(OLD, "c".repeat(64), "link", "");
  await moveDevices(OLD, NEW);
  is("a list on each side: one list of both", lists(), [[3, true]]);
  redis.clear();
  await moveDevices(OLD, NEW);
  is("none on either: done, and no list is made", redis.keys(), []);
  is("copied, its answer lost: asked again", [await moved("SUNIONSTORE", async (batch) => { await send(batch); return lost(); }), lists()], [["done", 2], [[2, true]]]);
  is("its end not kept: asked again", [await moved("SUNIONSTORE", async (batch) => [...(await send([batch[0]])), 0]), lists()], [["done", 2], [[2, true]]]);
  is("the old list not confirmed deleted: asked again", [await moved("DEL", async () => [null]), lists()], [["done", 2], [[2, true]]]);

  part("A copy that is not confirmed leaves the old list where it is");
  for (const [what, answer] of [["refused, with no new list", [null, 0]], ["refused, with a list there from before", [null, 1]], ["of no list, with an end", [0, 1]], ["of a list, with no end", [2, 0]], ["with one answer short", [2]], ["that is text", ["2", 1]]] as [string, unknown[]][]) {
    is(`one ${what}, twice: failed`, [await moved("SUNIONSTORE", async () => answer, 2), lists()], [["failed", 2], [[2, true]]]);
  }
  is("one never answered: failed", [await moved("SUNIONSTORE", lost, 2), lists()], [["failed", 2], [[2, true]]]);
  is("copied, and the old list never confirmed deleted: failed, with the browsers known at both", [await moved("DEL", async () => [null], 2), lists()], [["failed", 2], both]);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
