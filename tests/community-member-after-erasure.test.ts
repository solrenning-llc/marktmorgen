/**
 * Somebody deleted from the store while the community was letting them in is not made a member again. The page asks
 * Stripe what they hold and then writes their first record, with their address and name; a deletion made in between had
 * nothing to take, and the record stayed (lib/community-access.ts communityViewer). Real deletion, in-memory Redis;
 * synthetic people only.
 */
import { NextRequest } from "next/server";
import { communityViewer } from "@/lib/community-access";
import { freshConfig, memberKey, readConfig, saveConfig } from "@/lib/community";
import { deletedDuring } from "@/lib/erasure-fence";
import { mintPass, passCookieName } from "@/lib/learn";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setCommunity, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { dataKey } from "@/lib/store-data";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
globalThis.fetch = (async () => Response.json({ object: "list", data: [], has_more: false })) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  const CLUB = "club@late-member.example";
  await claimHandle(CLUB, "latemember", "Late Member Club", "");
  await ensureStatsId(CLUB);
  await ensureStoreId(CLUB);
  await ensureListId(CLUB);
  await setSubscription(CLUB, { customerId: "cus_LateMember1", subscriptionId: "sub_LateMember1", active: true, tier: "creator", period: paidPeriod() });
  const ticket = await addProduct(CLUB, "Club pass", "", "0", null);
  if (!ticket.ok) throw new Error("no product");
  await setCommunity(CLUB, true);
  const club: Store = (await storeForEmail(CLUB))!;
  const id = club.community!.id;
  await saveConfig(id, { ...freshConfig(club.name), access: [ticket.product.id] });
  const version = (await readConfig(id))!.v;

  /** Somebody who holds the ticket, and the cookies their browser sends. */
  const buyer = async (email: string) => {
    const k = memberKey(email);
    redis.run(["SET", `nl:cm:${id}:ok:${k}`, JSON.stringify({ v: 1, ok: true })]);
    redis.run(["SET", `nl:cm:${id}:h:${k}`, JSON.stringify({ v: version, ids: [ticket.product.id], held: [ticket.product.id] })]);
    const pass = await mintPass(club, email, "all");
    return { email, k, cookies: new NextRequest("https://marktmorgen.com/", { headers: { cookie: `${passCookieName(club)}=${pass}` } }).cookies };
  };
  type Buyer = Awaited<ReturnType<typeof buyer>>;
  const record = (who: Buyer) => redis.run(["HGET", `nl:cm:${id}:m`, who.k]);
  const room = () => Number(redis.run(["HGET", dataKey(club)!, "o"]) ?? 0);
  const enter = async (who: Buyer, store = club) => {
    const seen = await communityViewer(store, who.cookies as never);
    return [seen.state, record(who) !== null];
  };
  /** Runs `then` once, right before or right after the member's record is written. */
  const around = (when: "before" | "after", then: () => Promise<unknown>) => {
    let ran = false;
    redis.pipeline = (async (commands: Command[]) => {
      const here = !ran && commands.some((c) => c[0] === "EVAL" && c.includes("HSETNX") && c.includes(`nl:cm:${id}:m`));
      if (!here) return real(commands);
      ran = true;
      if (when === "before") await then();
      const out = await real(commands);
      if (when === "after") await then();
      return out;
    }) as typeof redis.pipeline;
    return () => {
      redis.pipeline = real;
      return ran;
    };
  };

  part("Nobody deleted: let in, with a record");
  const ana = await buyer("ana@example.com");
  is("in", await enter(ana), ["in", true]);
  is("and again, the same record", await enter(ana), ["in", true]);

  part("Deleted while being let in");
  for (const when of ["before", "after"] as const) {
    const who = await buyer(`gone-${when}@example.com`);
    const before = room();
    const stop = around(when, async () => is("control: the deletion completes", (await erasePerson(club, who.email, { kind: "person" })).ok, true));
    is(`the deletion lands ${when} the record: it could not be checked, and nothing is kept`, [await enter(who), stop()], [["unknown", false], true]);
    is("the room it took is given back, but for one rounding step (lib/order-data.ts)", room() - before <= 16, true);
  }

  part("Somebody deleted a while ago, who has bought again, is let in");
  const back = await buyer("back@example.com");
  await erasePerson(club, back.email, { kind: "person" });
  redis.advance(16 * 60_000);
  const again = await buyer("back@example.com");
  is("in", await enter(again), ["in", true]);

  part("Whether they were deleted does not read: nothing is kept, and the next visit lets them in");
  const within = (c: Command) => String(c[1]).startsWith("-- marktmorgen:erased-within:v1");
  for (const [name, answer] of [["lost", undefined], ["another shape", ["x"]], ["a mark that is not a time", [-1]]] as const) {
    const who = await buyer(`${name.length}@example.com`);
    redis.pipeline = (async (commands: Command[]) => {
      if (!commands.some(within)) return real(commands);
      if (!answer) throw new Error("the database did not answer (synthetic)");
      return [...answer];
    }) as typeof redis.pipeline;
    is(name, await enter(who), ["unknown", false]);
    redis.pipeline = real;
    is("the next visit", await enter(who), ["in", true]);
  }

  part("A store read before its first deletion made its list");
  const dee = await buyer("dee@example.com");
  await erasePerson(club, dee.email, { kind: "person" });
  is("its record is asked for the list", await deletedDuring({ ...club, listId: null }, dee.email, Date.now()), true);
  is("somebody else was not deleted", await deletedDuring({ ...club, listId: null }, "eve@example.com", Date.now()), false);
  is("a request that ran for long is counted from its start", [redis.advance(16 * 60_000), await deletedDuring(club, dee.email, Date.now()), await deletedDuring(club, dee.email, Date.now() - 5 * 60_000)].slice(1), [false, true]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
