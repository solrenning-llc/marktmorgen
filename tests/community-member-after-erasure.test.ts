/**
 * Somebody deleted from the store while the community was letting them in is not made a member again. The page asks
 * Stripe what they hold and then writes their first record, with their address and name; a deletion made in between had
 * nothing to take, and the record stayed (lib/community-access.ts communityViewer). Real deletion, in-memory Redis;
 * synthetic people only.
 */
import { NextRequest } from "next/server";
import { communityViewer } from "@/lib/community-access";
import { freshConfig, memberKey, readConfig, saveConfig } from "@/lib/community";
import { mintPass, passCookieName } from "@/lib/learn";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, ownerKey, setCommunity, setSubscription, storeForEmail, storeRef, type Store } from "@/lib/store";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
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
  const around = (when: "before" | "after", then: () => Promise<unknown>, lost = false) => {
    let ran = false;
    redis.pipeline = (async (commands: Command[]) => {
      const here = !ran && commands.some((c) => c[0] === "EVAL" && c.includes("HSETNX") && c.includes(`nl:cm:${id}:m`));
      if (!here) return real(commands);
      ran = true;
      if (when === "before") await then();
      const out = await real(commands);
      if (when === "after") await then();
      if (lost) throw new Error("the database did not answer (synthetic)");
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
    // After the record is made, the deletion finds it and takes it, as it would a minute later.
    is(`the deletion lands ${when} the record: nothing is kept`, [await enter(who), stop()], [[when === "before" ? "unknown" : "in", false], true]);
    is("and they are nobody to it from then on", await enter(who), ["out", false]);
    is("the room it took is given back, but for one rounding step (lib/order-data.ts)", room() - before <= 16, true);
  }

  part("Somebody deleted a while ago, who has bought again, is let in");
  const back = await buyer("back@example.com");
  await erasePerson(club, back.email, { kind: "person" });
  redis.advance(16 * 60_000);
  const again = await buyer("back@example.com");
  is("in", await enter(again), ["in", true]);

  part("The write lands and its answer is lost: the deletion that follows takes it, and one before it left nothing to take");
  for (const when of ["before", "after"] as const) {
    const who = await buyer(`lost-${when}@example.com`);
    const stop = around(when, () => erasePerson(club, who.email, { kind: "person" }), true);
    is(`the deletion lands ${when} the record`, [await enter(who).catch((error: Error) => error.message), stop(), record(who)], ["the database did not answer (synthetic)", true, null]);
  }

  part("When they were deleted does not read: nothing is kept, and it is not said as full");
  const odd = await buyer("odd@example.com");
  redis.run(["HSET", suppressedKey(club.listId!), suppressionPrint(club.listId!, odd.email), "soon"]);
  is("nothing is written", [await enter(odd).catch((error: Error) => error.name), record(odd)], ["UnknownReplyError", null]);

  part("Somebody whose purchases cannot all be read is told to come back, not to write to the creator");
  const many = await buyer("many@example.com");
  redis.run(["SET", `nl:cm:${id}:h:${many.k}`, JSON.stringify({ v: version, ids: [ticket.product.id], held: [ticket.product.id], lasting: true, why: "volume" })]);
  const stopMany = around("before", () => erasePerson(club, many.email, { kind: "person" }));
  const seen = await communityViewer(club, many.cookies as never);
  is("not known just now", [seen.state, "lasting" in seen && seen.lasting, stopMany()], ["unknown", false, true]);

  part("A store with no list of deleted people, and no way to make one now: not known, and nothing kept");
  const fay = await buyer("fay@example.com");
  const key = await ownerKey(storeRef(club));
  const kept = redis.run(["GET", key]) as string;
  const { listId: _gone, ...without } = JSON.parse(kept) as Record<string, unknown>;
  redis.run(["SET", key, JSON.stringify(without)]);
  redis.run(["SET", `nl:list:try:${club.statsId}:${new Date().toISOString().slice(0, 10)}`, "1"]);
  is("not known", await enter(fay, { ...club, listId: null }), ["unknown", false]);
  redis.run(["SET", key, kept]);
  is("with its list, in", await enter(fay, { ...club, listId: null }), ["in", true]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
