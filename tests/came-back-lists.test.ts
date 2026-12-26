/**
 * Two lists the studio shows leave out whoever the store has deleted, and showed them no more once they came back
 * (#6018, items 3 and 4): the members' scores (lib/member-health.ts) and the biggest buyers (lib/store-readings.ts
 * keptSales, lib/stats.ts topBuyersSince). A deletion's print stays for good, with its second: a membership started
 * after it, and what was bought after it, are the person's again; everything up to it stays unnamed.
 *
 * The real readings over a stand-in Stripe and Redis. Every person here is synthetic.
 */
import { forgetHealthCopy, memberHealth } from "@/lib/member-health";
import { forgetReadingsPerson, keptSales } from "@/lib/store-readings";
import { suppressCommand } from "@/lib/suppression";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setStripeAccount, storeForEmail, type Store } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const [ANA, BEN] = ["ana.back@example.com", "ben.stays@example.com"];
const OWNER = "owner@example.com";
let product = "";
/** Checkouts: [who, seconds from now, cents]. Memberships: [id, who, seconds from now it started]. */
let bought: [string, number, number][] = [];
let joined: [string, string, number][] = [];
const now = () => Math.floor(Date.now() / 1000);

globalThis.fetch = (async (input: string | URL | Request) => {
  const path = new URL(String(input)).pathname;
  const data = path === "/v1/checkout/sessions"
    ? bought.map(([email, at, cents], n) => ({
        id: `cs_test_${String(n).padStart(12, "0")}`, status: "complete", payment_status: "paid", mode: "payment", created: now() + at,
        amount_total: cents, currency: "usd", customer_details: { email }, payment_intent: `pi_${String(n).padStart(14, "0")}`, metadata: { store: "harbor", product },
      }))
    : path === "/v1/subscriptions"
      ? joined.map(([id, email, at]) => ({
          id, status: "active", currency: "usd", start_date: now() + at, customer: { id: `cus_${id.slice(4)}`, email }, metadata: { store: "harbor", product },
          items: { data: [{ quantity: 1, current_period_end: now() + 10 * 86_400, price: { unit_amount: 2_000, recurring: { interval: "month", interval_count: 1 } } }] },
        }))
      : [];
  return new Response(JSON.stringify({ object: "list", data, has_more: false }));
}) as typeof fetch;

const real = redis.pipeline.bind(redis);
/** Runs `during` once, just before (or after) the first command that matches reaches Redis. */
async function around<T>(when: "before" | "after", matches: (command: (string | number)[]) => boolean, during: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  let waiting = true;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (!waiting || !batch.some(matches)) return real(batch);
    waiting = false;
    if (when === "before") await during();
    const replies = await real(batch);
    if (when === "after") await during();
    return replies;
  }) as typeof redis.pipeline;
  try {
    return await run();
  } finally {
    redis.pipeline = real;
    if (waiting) throw new Error("the moment never came");
  }
}

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_came_back_only_a_stand_in";
  console.error = () => {};
  redis.clear();
  if (!(await claimHandle(OWNER, "harbor", "Harbor Kitchen", "")).ok) throw new Error("no store");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestHarbor0001", true);
  const club = await addProduct(OWNER, "Weeknight Club", "", "20", { interval: "month", trialDays: 0, payments: 0 });
  if (!club.ok) throw new Error("no product");
  product = club.product.id;
  const store = (await storeForEmail(OWNER)) as Store;
  const healthKey = `nl:health:${store.statsId}`;
  const salesKey = `nl:reading:sales:${store.statsId}`;
  /** As lib/person-erasure.ts deletes a person: their print first, then the copies go. */
  const erase = async (email: string, seconds = 0) => {
    await real([suppressCommand(store.listId as string, email)]);
    if (seconds) await real([["HSET", `nl:erased:${store.listId}`, (await printOf(email)), String(now() + seconds)]]);
    await forgetHealthCopy(store);
    await forgetReadingsPerson(store.statsId);
  };
  const members = async () => (await memberHealth(store, true))?.members.map((m) => m.sub).sort() ?? null;
  const keptMembers = () => (JSON.parse(String(redis.run(["GET", healthKey]) ?? "null")) as { members: { sub: string }[] } | null)?.members.map((m) => m.sub).sort() ?? null;
  const freshDay = () => { for (const key of redis.keys()) if (key.startsWith("nl:reading:day:")) redis.run(["DEL", key]); };
  const top = async () => { freshDay(); return (await keptSales(store, Date.now(), true)).value?.buyers?.top.map((b) => [b.email, b.cents, b.orders]) ?? null; };
  const keptTop = () => (JSON.parse(String(redis.run(["GET", salesKey]) ?? "null")) as { value: { buyers: { top: { email: string }[] } } } | null)?.value.buyers.top.map((b) => b.email) ?? null;

  part("The members' scores: a membership started after the person's deletion is shown again");
  joined = [["sub_AnaBefore00001", ANA, -3 * 86_400], ["sub_AnaSince000001", ANA, -3_600], ["sub_Ben0000000001", BEN, -5 * 86_400]];
  is("control: nobody deleted, all three", await members(), ["sub_AnaBefore00001", "sub_AnaSince000001", "sub_Ben0000000001"]);
  await erase(ANA, -86_400);
  is("the one from before the deletion stays out, the one since is there", [await members(), keptMembers()], [["sub_AnaSince000001", "sub_Ben0000000001"], ["sub_AnaSince000001", "sub_Ben0000000001"]]);
  joined = [["sub_AnaSince000001", ANA, -3_600]];
  is("alone in the list too", [await members(), keptMembers()], [["sub_AnaSince000001"], ["sub_AnaSince000001"]]);
  joined = [["sub_AnaSame0000001", ANA, -86_400], ["sub_Ben0000000001", BEN, -5 * 86_400]];
  is("one started in the deletion's own second is not", await members(), ["sub_Ben0000000001"]);
  joined = [["sub_AnaSince000001", ANA, -3_600], ["sub_Ben0000000001", BEN, -5 * 86_400]];
  const writesHealth = (c: (string | number)[]) => (c[0] === "SET" && c[1] === healthKey) || (c[0] === "EVAL" && c[3] === healthKey);
  for (const when of ["before", "after"] as const) {
    await erase(ANA, -86_400);
    is(`deleted again just ${when} the copy is written: neither shown nor kept`, [await around(when, writesHealth, () => erase(ANA), members), keptMembers()], [["sub_Ben0000000001"], ["sub_Ben0000000001"]]);
  }
  await erase(ANA, -86_400);
  await real([["HSET", `nl:erased:${store.listId}`, await printOf(ANA), "not a time"]]);
  is("a deletion whose time does not read: nothing is after it", await members(), ["sub_Ben0000000001"]);

  part("The biggest buyers: what somebody bought after their deletion is counted, and only that");
  await real([["DEL", `nl:erased:${store.listId}`]]);
  bought = [[ANA, -3 * 86_400, 9_900], [ANA, -3_600, 700], [BEN, -5 * 86_400, 1_900]];
  is("control: nobody deleted, by all they paid", await top(), [[ANA, 10_600, 2], [BEN, 1_900, 1]]);
  await erase(ANA, -86_400);
  is("deleted between the two: the second purchase alone, in its place", [await top(), keptTop()], [[[BEN, 1_900, 1], [ANA, 700, 1]], [BEN, ANA]]);
  bought = [[ANA, -3_600, 700]];
  is("alone in the list too", [await top(), keptTop()], [[[ANA, 700, 1]], [ANA]]);
  bought = [[ANA, -86_400, 9_900], [BEN, -5 * 86_400, 1_900]];
  is("one bought in the deletion's own second is not theirs again", [await top(), keptTop()], [[[BEN, 1_900, 1]], [BEN]]);
  bought = [[ANA, -3 * 86_400, 9_900], [ANA, -3_600, 700], ...Array.from({ length: 10 }, (_, n): [string, number, number] => [`buyer${n}@example.com`, -7_200, 1_000 + n])];
  is("behind ten who paid more, they are not among the biggest, and nobody unasked is named", (await top())?.map(([email]) => email), Array.from({ length: 9 }, (_, n) => `buyer${9 - n}@example.com`));
  bought = [[ANA, -3_600, 700], [BEN, -5 * 86_400, 1_900]];
  const writesSales = (c: (string | number)[]) => (c[0] === "SET" && c[1] === salesKey) || (c[0] === "EVAL" && c.includes(salesKey));
  await erase(ANA, -86_400);
  is("deleted again just before the copy is written: not shown, and no copy is kept", [await around("before", writesSales, () => erase(ANA), top), keptTop()], [[[BEN, 1_900, 1]], null]);
  await erase(ANA, -86_400);
  is("deleted again just after it, as anybody named in it: this answer was already made, and no copy is kept", [(await around("after", writesSales, () => erase(ANA), top))?.length, keptTop()], [2, null]);

  part("Neither copy names somebody deleted again, not even between two steps");
  // The deletion has written its print and not yet let the copies go: what each copy holds the moment its step ends.
  const print = async () => { await real([["HSET", `nl:erased:${store.listId}`, await printOf(ANA), String(now())]]); };
  for (const [name, writes, read, kept] of [["the scores", writesHealth, members, keptMembers], ["the buyers", writesSales, top, keptTop]] as const) {
    await erase(ANA, -86_400);
    const atOnce: string[] = [];
    redis.pipeline = (async (batch: (string | number)[][]) => {
      const written = batch.some(writes);
      if (written && !atOnce.length) await print();
      const replies = await real(batch);
      if (written) atOnce.push(JSON.stringify(kept()));
      return replies;
    }) as typeof redis.pipeline;
    await read().finally(() => { redis.pipeline = real; });
    is(name, [atOnce.length > 0, atOnce.filter((text) => text.includes("AnaSince") || text.includes(ANA))], [true, []]);
  }
  await erase(ANA, -86_400);
  is("the other one deleted just before the copy is written: not shown, not kept", [await around("before", writesSales, () => erase(BEN), top), keptTop()], [[[ANA, 700, 1]], null]);
  done();
}

/** The one-way print an address goes by, as the deletion itself writes it. */
async function printOf(email: string): Promise<string> {
  const { suppressionPrint } = await import("@/lib/suppression");
  const store = (await storeForEmail(OWNER)) as Store;
  return suppressionPrint(store.listId as string, email);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
