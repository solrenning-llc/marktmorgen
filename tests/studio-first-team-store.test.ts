/**
 * Somebody with no store of their own, on the team of many, opens the studio without saying which store. Every one of
 * those stores was read, up to fifty, before anything was counted (#6292). The first one they can use is enough.
 *
 * Synthetic stores and the in-memory Redis.
 */
import { createHash } from "node:crypto";
import { resolveAccess } from "@/lib/studio-route";
import { claimHandle, ensureStatsId, ensureStoreId, storeForEmail } from "@/lib/store";
import { memberStores, putMember } from "@/lib/team";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const PERSON = "helper@firststore.example";
const indexKey = `nl:team:of:${createHash("sha256").update(`nimbus-team-of:${PERSON}`).digest("hex").slice(0, 40)}`;

async function main(): Promise<void> {
  redis.clear();
  const sids: string[] = [];
  for (let i = 0; i < 6; i += 1) {
    const owner = `owner${i}@firststore.example`;
    await claimHandle(owner, `firststore${i}`, `Shop ${9 - i}`, "");
    await ensureStatsId(owner);
    await ensureStoreId(owner);
    const store = (await storeForEmail(owner))!;
    if (!(await putMember(store, PERSON, "editor"))) throw new Error("not on the team");
    sids.push(store.sid);
  }
  sids.sort();
  // Redis keeps a set in no order of ours: here it answers the last id first.
  redis.run(["DEL", indexKey]);
  redis.run(["SADD", indexKey, ...[...sids].reverse()]);
  const real = redis.pipeline.bind(redis);
  let sent = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    sent += commands.length;
    return real(commands);
  }) as typeof redis.pipeline;
  /** The store the studio opens, and the commands that took. */
  const open = async () => {
    sent = 0;
    const found = await resolveAccess(PERSON, {}, null);
    return [found.ok ? found.access.store.sid : found.reason, sent] as const;
  };
  const team = (sid: string) => `nl:team:${sid}`;

  part("On six teams");
  const [first, six] = await open();
  is("the first store opens", first, sids[0]);
  is("and the same one again", (await open())[0], sids[0]);
  is("all six are still listed", (await memberStores(PERSON)).map((m) => m.store.sid).sort(), sids);

  part("It costs what being on one team costs");
  redis.run(["DEL", indexKey]);
  redis.run(["SADD", indexKey, sids[0]]);
  is("as many commands", (await open())[1], six);
  redis.run(["SADD", indexKey, ...sids]);

  part("The first is not theirs any more, and the second does not read");
  redis.run(["DEL", team(sids[0])]);
  redis.run(["SET", team(sids[1]), "{"]);
  is("the next one opens", (await open())[0], sids[2]);
  is("the one that is gone leaves their list, the one that does not read stays", [redis.run(["SISMEMBER", indexKey, sids[0]]), redis.run(["SISMEMBER", indexKey, sids[1]])], [0, 1]);

  part("On no team");
  redis.run(["DEL", indexKey]);
  is("no store", (await open())[0], "no_store");
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
