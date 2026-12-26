/**
 * What a creator chose in the studio goes along when the store changes its address: who on the team gets the weekly
 * email, and whether buyers are asked where they heard about the store. Both were kept under the address, so a rename
 * lost the first with nothing said and asked again after the creator had said not to; a store that took the address
 * later began with the first store's choice. Synthetic data, in-memory Redis.
 */
import { heardOff, setHeardOff } from "@/lib/heard";
import { leaveWeeklyTeam, setWeeklyTeam, weeklyTeam } from "@/lib/stats-report";
import { releaseAddress } from "@/lib/release-address";
import { type Store, claimHandle, ensureStatsId, ensureStoreId, renameHandle, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
const OWNER = "first@example.com";
const NEXT = "second@example.com";
const ANA = "ana@example.com";
const BEN = "ben@example.com";

async function storeAt(owner: string, handle: string): Promise<Store> {
  const claimed = await claimHandle(owner, handle, "Harbor", "");
  if (!claimed.ok) throw new Error(`no store: ${JSON.stringify(claimed)}`);
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  return (await storeForEmail(owner))!;
}
async function renamed(handle: string): Promise<Store> {
  if (!(await renameHandle(OWNER, handle)).ok) throw new Error(`not renamed to ${handle}`);
  return (await storeForEmail(OWNER))!;
}

async function main(): Promise<void> {
  redis.clear();
  let store = await storeAt(OWNER, "harbor");
  is("(control) nobody chosen, and buyers are asked", [await weeklyTeam(store), await heardOff(store)], [[], false]);

  part("The choices go along with the store");
  await setWeeklyTeam(store, [ANA, BEN]);
  await setHeardOff(store, true);
  store = await renamed("harbor-kitchen");
  is("(control) it has the new address", store.handle, "harbor-kitchen");
  is("the same two people, and still not asked", [await weeklyTeam(store), await heardOff(store)], [[ANA, BEN], true]);

  part("Another store that takes the old address starts with its own");
  is("(control) the address is let go", (await releaseAddress(OWNER, "harbor")).ok, true);
  await redis.pipeline([["DEL", "nl:store:handle:harbor"]]);
  const next = await storeAt(NEXT, "harbor");
  is("nobody chosen, and buyers are asked", [await weeklyTeam(next), await heardOff(next)], [[], false]);
  await setHeardOff(next, true);
  await setWeeklyTeam(next, [BEN]);
  await setHeardOff(store, false);
  await setWeeklyTeam(store, []);
  is("and neither store changes the other's", [await weeklyTeam(next), await heardOff(next), await weeklyTeam(store), await heardOff(store)], [[BEN], true, [], false]);

  part("A choice kept under the address from before is read, and changed whole");
  const before = (): Promise<unknown[]> => redis.pipeline([["SADD", "nl:weekly:to:harbor-kitchen", ANA], ["SADD", "nl:heard:off", "harbor-kitchen"]]);
  await before();
  is("read", [await weeklyTeam(store), await heardOff(store)], [[ANA], true]);
  await setWeeklyTeam(store, [BEN]);
  await setHeardOff(store, false);
  is("the new choice alone stands", [await weeklyTeam(store), await heardOff(store)], [[BEN], false]);
  await before();
  await leaveWeeklyTeam(store, ANA);
  await leaveWeeklyTeam(store, BEN);
  is("somebody who stops their copy is off both", await weeklyTeam(store), []);
  await setHeardOff(store, false);

  part("A choice from before goes along with a rename, and stays with its store when the address is let go");
  await before();
  store = await renamed("harbor-bakery");
  is("still read under the new address", [await weeklyTeam(store), await heardOff(store)], [[ANA], true]);
  await setHeardOff(store, false);
  store = await renamed("harbor-kitchen");
  is("asked again, and back at the old address: still asked", await heardOff(store), false);
  store = await renamed("harbor-bakery");
  await redis.pipeline([["SADD", "nl:heard:off", "harbor-kitchen"]]);
  const real = redis.pipeline;
  const odd = async (command: string, key: string) => {
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === command && commands[0][1] === key ? ["?"] : real.call(redis, commands))) as typeof redis.pipeline;
    const told = await releaseAddress(OWNER, "harbor-kitchen").then((r) => r.ok, () => "failed");
    redis.pipeline = real;
    return [told, (await storeForEmail(OWNER))!.previousHandles.includes("harbor-kitchen")];
  };
  is("the list does not read: the address is not let go", await odd("SMEMBERS", "nl:weekly:to:harbor-kitchen"), ["failed", true]);
  is("nor when the mark does not", await odd("SISMEMBER", "nl:heard:off"), ["failed", true]);
  is("(control) let go", (await releaseAddress(OWNER, "harbor-kitchen")).ok, true);
  store = (await storeForEmail(OWNER))!;
  is("its store keeps both", [await weeklyTeam(store), await heardOff(store)], [[ANA], true]);
  await redis.pipeline([["DEL", "nl:store:handle:harbor-kitchen"]]);
  const third = await storeAt("third@example.com", "harbor-kitchen");
  is("whoever takes it next begins with neither", [await weeklyTeam(third), await heardOff(third)], [[], false]);
  done();
}

void main();
