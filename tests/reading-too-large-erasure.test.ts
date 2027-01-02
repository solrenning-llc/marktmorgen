/**
 * A reading of the store's sales or members too large to keep was shown as it was read, without the last look at who was
 * deleted: a person deleted while it was being made was still named on the screen (#4758). So was the copy kept from
 * before, when the new reading failed. Made-up people, in-memory Redis.
 */
import { normaliseEmail } from "@/lib/auth";
import { type Store, storeForEmail } from "@/lib/store";
import { NotRead, READING_COPY_MAX_BYTES, keptReading } from "@/lib/store-readings";
import { suppressCommand } from "@/lib/suppression";
import { done, is, part } from "./check";
import { OWNER, makeWorld } from "./erasure-world";
import { store as redis } from "./redis-stub";

type Reading = { total: number; filler: string; names: string[] };
const GONE = normaliseEmail("erased.during.read@example.com")!;
const STAYS = normaliseEmail("still.here@example.com")!;
const real = redis.pipeline.bind(redis);

async function main(): Promise<void> {
  redis.clear();
  await makeWorld();
  const store = (await storeForEmail(OWNER)) as Store;
  const list = store.listId as string;
  const key = `nl:reading:sales:${store.statsId}`;
  /** One reading of two people, one of whom may be deleted while it is being made, and what the screen gets. */
  const shown = async (filler: string, erase: boolean, listId: string | null = list, people = [GONE, STAYS]) => {
    // Each reading starts with the day's readings unused, and with no copy kept.
    for (const k of redis.keys()) if (k.startsWith("nl:reading:")) redis.run(["DEL", k]);
    redis.run(["DEL", `nl:erased:${list}`]);
    const guard = { listId, names: (v: Reading) => v.names, without: (v: Reading, gone: Set<string>) => ({ ...v, names: v.names.filter((n) => !gone.has(n)) }) };
    const read = async (): Promise<Reading> => {
      if (erase) await real([suppressCommand(list, GONE)]);
      return { total: 1234, filler, names: people };
    };
    const kept = await keptReading(store, "sales", read, Date.now(), true, guard);
    return { names: kept?.value.names, total: kept?.value.total, unnamed: kept?.unnamed === true, copy: redis.run(["EXISTS", key]) };
  };
  const large = "x".repeat(READING_COPY_MAX_BYTES + 1);

  part("A person deleted while the reading is made");
  is("a reading that fits leaves them out", await shown("x", true), { names: [STAYS], total: 1234, unnamed: false, copy: 0 });
  is("one too large to keep does too, with the same totals", await shown(large, true), { names: [STAYS], total: 1234, unnamed: false, copy: 0 });

  part("Nobody deleted");
  is("a reading that fits names both and is kept", await shown("x", false), { names: [GONE, STAYS], total: 1234, unnamed: false, copy: 1 });
  is("one too large names both and is not kept", await shown(large, false), { names: [GONE, STAYS], total: 1234, unnamed: false, copy: 0 });
  is("nor is one too large that names nobody", await shown(large, false, list, []), { names: [], total: 1234, unnamed: false, copy: 0 });

  part("A person deleted while a new reading is made, which then fails: the copy from before is shown");
  const before = async (error: Error, erase: boolean) => {
    await shown("x", false);
    const guard = { listId: list, names: (v: Reading) => v.names, without: (v: Reading, gone: Set<string>) => ({ ...v, names: v.names.filter((n) => !gone.has(n)) }) };
    const kept = await keptReading<Reading>(store, "sales", async () => {
      if (erase) await real([suppressCommand(list, GONE)]);
      throw error;
    }, Date.now(), true, guard);
    return [kept?.value.names, kept?.value.total, kept?.stale, kept?.failed === true];
  };
  is("the supplier fails: without them", await before(new Error("synthetic"), true), [[STAYS], 1234, true, true]);
  is("nothing was asked of it: without them", await before(new NotRead("synthetic"), true), [[STAYS], 1234, true, false]);
  is("nobody deleted: both are named", await before(new Error("synthetic"), false), [[GONE, STAYS], 1234, true, true]);

  part("Who was deleted cannot be known");
  is("a store with no list: too large, it names nobody, says so, and is not kept", await shown(large, false, null), { names: [], total: 1234, unnamed: true, copy: 0 });
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "HMGET" && commands[0][1] === `nl:erased:${list}`) throw new Error("synthetic: no answer");
    return real(commands);
  }) as typeof redis.pipeline;
  is("the list does not answer: it names nobody", await shown(large, false), { names: [], total: 1234, unnamed: false, copy: 0 });
  redis.pipeline = real;
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
