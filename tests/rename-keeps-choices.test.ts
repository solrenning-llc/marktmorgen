/**
 * What a creator chose in the studio goes along when the store changes its address: who on the team gets the weekly
 * email, and whether buyers are asked where they heard about the store. Both were kept under the address, so a rename
 * lost the first with nothing said and asked again after the creator had said not to; a store that took the address
 * later began with the first store's choice. Synthetic data, in-memory Redis.
 */
import { heardOff, setHeardOff } from "@/lib/heard";
import { carryWeeklyTeam, leaveWeeklyTeam, setWeeklyTeam, weeklyTeam, weeklyTeamShown } from "@/lib/stats-report";
import { releaseAddress, renameAddress } from "@/lib/release-address";
import { type Store, claimHandle, ensureStatsId, ensureStoreId, storeForEmail } from "@/lib/store";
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
  if (!(await renameAddress(OWNER, handle)).ok) throw new Error(`not renamed to ${handle}`);
  return (await storeForEmail(OWNER))!;
}

/** What is kept under an address from before: how many of the team, and whether buyers are asked. */
const kept = (handle: string) => redis.pipeline([["SCARD", `nl:weekly:to:${handle}`], ["SISMEMBER", "nl:heard:off", handle]]);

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

  part("A choice from before goes along with a rename; an older one never comes back");
  await before();
  store = await renamed("harbor-bakery");
  is("still read under the new address", [await weeklyTeam(store), await heardOff(store)], [[ANA], true]);
  is("and nothing of it is left under the old one", await kept("harbor-kitchen"), [0, 0]);
  await setHeardOff(store, false);
  await leaveWeeklyTeam(store, ANA);
  // Left under an address by a rename from before this: the creator has chosen again since, at the address after it.
  await before();
  is("a choice left under an address it had is not read", [await weeklyTeam(store), await heardOff(store)], [[], false]);
  store = await renamed("harbor-kitchen");
  is("nor when the store goes back to that address", [await weeklyTeam(store), await heardOff(store), await kept("harbor-kitchen")], [[], false, [0, 0]]);
  store = await renamed("harbor-bakery");
  await before();
  const real = redis.pipeline;
  const odd = async (change: () => Promise<{ ok: boolean }>, command: string, key: string) => {
    redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === command && commands[0][1] === key ? ["?"] : real.call(redis, commands))) as typeof redis.pipeline;
    const told = await change().then((r) => r.ok, () => "failed");
    redis.pipeline = real;
    const now = (await storeForEmail(OWNER))!;
    return [told, now.handle, now.previousHandles.includes("harbor-kitchen")];
  };
  const go = () => releaseAddress(OWNER, "harbor-kitchen");
  const move = () => renameAddress(OWNER, "harbor-cafe");
  is("the list not known deleted: the address is not let go", await odd(go, "DEL", "nl:weekly:to:harbor-kitchen"), ["failed", "harbor-bakery", true]);
  is("nor when the mark is not", await odd(go, "SREM", "nl:heard:off"), ["failed", "harbor-bakery", true]);
  is("the list now does not read: the store is not moved", await odd(move, "SUNIONSTORE", `nl:weekly:copies:${store.sid}`), ["failed", "harbor-bakery", true]);
  is("nor when the mark does not", await odd(move, "SISMEMBER", "nl:heard:off"), ["failed", "harbor-bakery", true]);
  is("and the address it asked for is free again", await redis.pipeline([["GET", "nl:store:handle:harbor-cafe"]]), [null]);
  {
    // The list does not read, nor does the look before the address is given back.
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => c[0] === "SUNIONSTORE" || (c[0] === "GET" && c[1] === "nl:store:handle:harbor-lost"))) throw new Error("no answer (test)");
      return real.call(redis, commands);
    }) as typeof redis.pipeline;
    const told = await renameAddress(OWNER, "harbor-lost").then((r) => r.ok, () => "failed");
    redis.pipeline = real;
    is("(control) not moved, and the address could not be given back", [told, (await storeForEmail(OWNER))!.handle, await redis.pipeline([["GET", "nl:store:handle:harbor-lost"]])], ["failed", "harbor-bakery", [OWNER]]);
    is("asked for again, it is still this store's to take", (await renameAddress(OWNER, "harbor-lost")).ok, true);
    is("one held by somebody else is not", [await redis.pipeline([["SET", "nl:store:handle:harbor-else", "else@example.com"]]), await renameAddress(OWNER, "harbor-else")], [["OK"], { ok: false, reason: "taken" }]);
    store = await renamed("harbor-bakery");
  }
  // Somebody stops their copy while the store moves, at each of the two requests the move makes of the list.
  for (const at of ["SUNIONSTORE", "after"]) {
    await redis.pipeline([["SADD", "nl:weekly:to:harbor-bakery", ANA, BEN]]);
    let met = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (met || commands[0]?.[0] !== "SUNIONSTORE") return real.call(redis, commands);
      met = true;
      const first = at === "after" ? await real.call(redis, commands) : null;
      await leaveWeeklyTeam(store, ANA);
      return first ?? real.call(redis, commands);
    }) as typeof redis.pipeline;
    await carryWeeklyTeam(store, "harbor-bakery");
    redis.pipeline = real;
    is(`a copy stopped while the list moves (${at}) stays stopped`, [met, await weeklyTeam(store)], [true, [BEN]]);
    await setWeeklyTeam(store, []);
  }
  const stops: unknown[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => { stops.push(...commands.map((c) => c[1])); return real.call(redis, commands); }) as typeof redis.pipeline;
  await leaveWeeklyTeam(store, ANA);
  redis.pipeline = real;
  is("and it leaves the store's own list last", stops[stops.length - 1], `nl:weekly:copies:${store.sid}`);
  is("somebody chosen and off the team since is not shown, nor sent back with the next change", weeklyTeamShown([{ email: "Ben@Example.com", role: "admin" }, { email: "sue@example.com", role: "support" }], [ANA, BEN, "sue@example.com"]), { members: [BEN], chosen: [BEN] });
  await before();
  is("(control) let go", (await go()).ok, true);
  store = (await storeForEmail(OWNER))!;
  is("its store's own choices stand", [await weeklyTeam(store), await heardOff(store)], [[], false]);
  await redis.pipeline([["DEL", "nl:store:handle:harbor-kitchen"]]);
  const third = await storeAt("third@example.com", "harbor-kitchen");
  is("whoever takes it next begins with neither", [await weeklyTeam(third), await heardOff(third)], [[], false]);
  done();
}

void main();
