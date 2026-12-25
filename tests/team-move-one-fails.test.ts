/**
 * Moving a teammate's sign-in address when one of their teams goes wrong (lib/team.ts moveMemberships). Before, a team
 * whose save was not answered, was busy or did not read threw: the teams after it were not carried, and the move's
 * clean-up (dropMemberships, which app/api/auth/move runs) took the person off every one of them. A save that had landed
 * with its answer lost was taken as not made. Synthetic in-memory Redis only.
 */
import { keyRecords, makeKey, makerPrint } from "@/lib/api-keys";
import { readPipelineAccess, writePipelineAccess } from "@/lib/pipeline-access";
import { type Store, claimHandle, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { dropMemberships, memberStores, moveMemberships, putMember, readTeam } from "@/lib/team";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const OLD = "old@onefails.example";
const NEW = "new@onefails.example";

async function shop(n: number): Promise<Store> {
  const owner = `owner${n}@onefails.example`;
  await claimHandle(owner, `one-fails-${n}`, `One Fails ${n}`, "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setSubscription(owner, { customerId: `cus_OneFails000${n}`, subscriptionId: `sub_OneFails000${n}`, active: true, tier: "pro", trialEnds: 0, period: paidPeriod() });
  const store = (await storeForEmail(owner))!;
  await putMember(store, OLD, "admin");
  await writePipelineAccess(store.statsId!, OLD, { sales0: "none" }, store);
  const made = await makeKey(store.sid!, `Key ${n}`, Date.now(), false, "none", { by: makerPrint(store.sid!, OLD)!, owner: false, step: false });
  if (!made.ok) throw new Error("no key");
  return store;
}

async function main(): Promise<void> {
  /** For each of the three teams: whose place it is, whose key, who is restricted. */
  const whose = async (stores: Store[]) =>
    Promise.all(
      stores.map(async (store) => {
        const name = (email: string) => (email === OLD ? "old" : email === NEW ? "new" : email);
        const maker = (await keyRecords(store.sid!, true))[0]?.maker?.by;
        const restricted = (await Promise.all([OLD, NEW].map(async (who) => (Object.keys((await readPipelineAccess(store.statsId!, who)) ?? { unread: true }).length ? name(who) : "")))).filter(Boolean);
        return [(await readTeam(store.sid!)).members.map((m) => name(m.email)).join(), maker === makerPrint(store.sid!, NEW) ? "new" : maker === makerPrint(store.sid!, OLD) ? "old" : "other", restricted.join()];
      }),
    );
  const found = async (email: string) => (await memberStores(email)).map((m) => m.store.handle);
  const MOVED = ["new", "new", "new"];

  /** The move, with one request about the second team going wrong; then what the route does with the answer. */
  async function moving(how: (commands: Command[], sid: string) => Promise<unknown[]> | null, prepare?: (sid: string) => void) {
    redis.pipeline = real;
    redis.clear();
    const stores = [await shop(1), await shop(2), await shop(3)];
    const sid = stores[1].sid!;
    prepare?.(sid);
    const quiet = console.error;
    console.error = () => {};
    redis.pipeline = (async (commands: Command[]) => how(commands, sid) ?? real(commands)) as typeof redis.pipeline;
    const answer = await moveMemberships(OLD, NEW).then((stayed) => stayed.map((id) => stores.findIndex((s) => s.sid === id) + 1), (error: Error) => error.name);
    redis.pipeline = real;
    const after = { answer, whose: await whose(stores), old: await found(OLD), new: await found(NEW) };
    if (!Array.isArray(answer) || answer.length) await dropMemberships(OLD);
    console.error = quiet;
    return { ...after, kept: (await Promise.all(stores.map(async (s) => (await readTeam(s.sid!)).members.some((m) => m.email === NEW)))).filter(Boolean).length };
  }
  const saves = (commands: Command[], sid: string) => commands.some((c) => c[0] === "SET" && c[1] === `nl:team:${sid}`);
  const once = (how: (commands: Command[], sid: string) => Promise<unknown[]> | null) => {
    let spent = false;
    return (commands: Command[], sid: string) => {
      const out = spent ? null : how(commands, sid);
      if (out) spent = true;
      return out;
    };
  };
  const ALL = { answer: [], whose: [MOVED, MOVED, MOVED], old: [], new: ["one-fails-1", "one-fails-2", "one-fails-3"], kept: 3 };

  part("(control) Nothing goes wrong");
  is("the three teams, their keys and their restrictions follow", await moving(() => null), ALL);

  part("The save of the second team lands, and its answer is lost");
  is("no answer: the record is read, and it is moved like the others", await moving(once((commands, sid) => (saves(commands, sid) ? real(commands).then(() => { throw new Error("timeout"); }) : null))), ALL);
  is("an answer of another kind", await moving(once((commands, sid) => (saves(commands, sid) ? real(commands).then((replies) => replies.map(() => ["odd"])) : null))), ALL);

  const STAYED = { answer: [2], old: ["one-fails-2"], new: ["one-fails-1", "one-fails-3"], kept: 2 };
  part("Trouble with the second team only: the other two are carried, and kept by the clean-up");
  const unsaved = await moving(once((commands, sid) => (saves(commands, sid) ? Promise.reject(new Error("down")) : null)));
  is("its save fails: its place and its key stay whole on the old address", [{ ...unsaved, whose: undefined }, unsaved.whose.map((w) => w.slice(0, 2))], [{ ...STAYED, whose: undefined }, [["new", "new"], ["old", "old"], ["new", "new"]]]);
  is("and both addresses are restricted there: the save may still land", unsaved.whose[1][2], "old,new");
  let held: (() => Promise<unknown>) | null = null;
  const late = await moving((commands, sid) => {
    if (saves(commands, sid) && !held) {
      held = () => real(commands);
      return Promise.reject(new Error("timeout"));
    }
    const read = held as (() => Promise<unknown>) | null;
    if (read && commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === `nl:team:${sid}`) return real(commands).then(async (replies) => { await read(); return replies; });
    return null;
  });
  is("its save lands after the record was read again: the new address has the team, and is restricted there", [late.answer, late.whose[1][0], late.whose[1][2].includes("new")], [[2], "new", true]);
  const busy = await moving((commands, sid) => (commands.some((c) => c[0] === "SET" && c.includes("NX") && String(c[1]).includes(sid)) ? Promise.resolve(commands.map(() => null)) : null));
  is("it is busy", [busy.answer, busy.whose, busy.new, busy.kept], [[2], [MOVED, ["old", "old", "old"], MOVED], STAYED.new, 2]);
  const unread = await moving(once((commands, sid) => (commands.some((c) => c[0] === "GET" && c[1] === `nl:team:${sid}`) ? Promise.resolve([["odd"]]) : null)));
  is("it does not read", [unread.answer, unread.whose, unread.new, unread.kept], [[2], [MOVED, ["old", "old", "old"], MOVED], STAYED.new, 2]);

  const away = await moving(once((commands, sid) => (commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === `nl:store:id:${sid}` ? Promise.reject(new Error("down")) : null)));
  is("the read of its store fails", [away.answer, away.whose, away.new, away.kept], [[2], [MOVED, ["old", "old", "old"], MOVED], STAYED.new, 2]);

  part("Saved or not, not known: never said as moved");
  let lost = false;
  const unknown = await moving((commands, sid) => {
    if (saves(commands, sid) && !lost) return real(commands).then(() => { lost = true; throw new Error("timeout"); });
    if (lost && commands.some((c) => c[0] === "GET" && c[1] === `nl:team:${sid}`)) return Promise.reject(new Error("down"));
    return null;
  });
  is("the record cannot be read again: that team is said as not carried, the others are", [unknown.answer, unknown.whose[0], unknown.whose[2]], [[2], MOVED, MOVED]);
  is("and the new address, on the record after all, still has its restrictions there", [unknown.whose[1][0], unknown.whose[1][2].includes("new")], ["new", true]);
  lost = false;
  const unlisted = await moving((commands, sid) => {
    if (saves(commands, sid) && !lost) return real(commands).then(() => { lost = true; throw new Error("timeout"); });
    if (lost && commands.length === 1 && commands[0][0] === "SADD" && commands[0][2] === sid) return Promise.resolve(["odd"]);
    return null;
  });
  is("nor when the new address's list is not known to have it", unlisted.answer, [2]);
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
