/**
 * A full list lets go of places nobody confirmed (lib/unconfirmed-places.ts). A waitlist and a sold-out product's
 * back-in-stock list count a place from the moment an address is typed. Its link to confirm ends after seven days,
 * and the place stayed for as long as the list, so a full list turned away people who would have confirmed.
 */
import { readFileSync } from "node:fs";
import { readListing } from "@/lib/catalog";
import { askBackInStock } from "@/lib/stock-alert-send";
import { askStockAlert } from "@/lib/stock-alerts";
import { MAX_STOCK_ALERTS } from "@/lib/stock-alert-rules";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setSubscription, storeForEmail } from "@/lib/store";
import { dataUsed, giveData, noteData } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { PLACES_FREED, PLACES_READ } from "@/lib/unconfirmed-places";
import { joinWaitlist, setSoon } from "@/lib/waitlist";
import { CONFIRM_SECONDS, MAX_WAITLIST } from "@/lib/waitlist-rules";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { request, TAKE_COMMANDS } from "./plan-cost-registry";
import { store as redis } from "./redis-stub";
import { laterPageCost } from "./traffic-cost";

globalThis.fetch = (async (input: string | URL | Request) =>
  new URL(String(input)).hostname === "api.resend.com" ? new Response(JSON.stringify({ id: "email_1" })) : new Response("{}", { status: 404 })) as typeof fetch;

const OWNER = "owner@example.com";
const seconds = () => Math.floor(Date.now() / 1000);
const token = (n: number) => n.toString(16).padStart(48, "0");

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_waitlist_only";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_harbor00001", subscriptionId: "sub_harbor00001", active: true, tier: "pro", period: paidPeriod() });
  const made = await addProduct(OWNER, "The Bread Book", "", "39", null);
  if (!made.ok) throw new Error("no product");
  await setSoon((await storeForEmail(OWNER))!, made.product.id, true);
  const store = (await storeForEmail(OWNER))!;
  const product = (await readListing(store, made.product.id))!;
  const pid = product.id;

  const requests = () => redis.keys().filter((key) => key.startsWith("nl:traffic:")).reduce((sum, key) => sum + Number(redis.run(["GET", key]) ?? 0), 0);
  const has = (list: string, email: string) => typeof redis.run(["HGET", list, email]) === "string";
  let ip = 0;
  const lists = [
    {
      what: "waitlist", most: MAX_WAITLIST, key: `nl:wl:${store.statsId}:${pid}`,
      entry: (at: number, ok: number, n: number) => JSON.stringify({ at, ok, c: false, t: token(n), w: 1 }),
      ask: (email: string) => { ip += 1; return joinWaitlist({ store, product, email, consent: false, ip: `10.0.${ip >> 8}.${ip & 255}`, origin: "https://marktmorgen.com" }); },
      full: "full" as unknown, yes: (said: unknown) => said === "sent",
    },
    {
      what: "back-in-stock list", most: MAX_STOCK_ALERTS, key: `nl:sa:${store.statsId}:${pid}`,
      entry: (at: number, ok: number, n: number) => JSON.stringify({ at, ok, t: token(n) }),
      ask: (email: string) => askStockAlert({ store, productId: pid, email, left: 0, pays: async () => { redis.run(["INCRBY", "nl:traffic:asked", 1]); return pays; } }),
      full: { ok: false, reason: "full" } as unknown, yes: (said: unknown) => (said as { ok: boolean }).ok,
    },
  ];
  let pays = true;

  for (const { what, most, key, ask, entry, full, yes } of lists) {
    /** A full list: `ended` places nobody confirmed eight days ago first, then one asked for yesterday, then confirmed ones. */
    const fill = (ended: number) => {
      redis.run(["DEL", key]);
      const fields: (string | number)[] = [];
      for (let i = 0; i < most; i += 1) {
        const at = seconds() - (i === ended ? 86_400 : CONFIRM_SECONDS + 86_400);
        fields.push(`p${i}@example.com`, entry(at, i <= ended ? 0 : at + 60, i + 1));
      }
      redis.run(["HSET", key, ...fields]);
    };
    const size = () => redis.run(["HLEN", key]);

    part(`${what}: full, with places whose link to confirm ended`);
    redis.run(["DEL", key]);
    let before = requests();
    await ask("room@example.com");
    const usual = requests() - before;
    fill(3);
    before = requests();
    is("the new address gets a place", yes(await ask("new1@example.com")), true);
    is("two of the ended ones went, and the list is within its limit", [has(key, "p0@example.com"), has(key, "p1@example.com"), has(key, "p2@example.com"), size()], [false, false, true, most - 1]);
    is("the one asked for yesterday and the confirmed ones stay", [has(key, "p3@example.com"), has(key, "p4@example.com")], [true, true]);
    is("one more of the store's requests was taken for it than with room", requests() - before, usual + 1);

    part(`${what}: full of people who confirmed, or may still`);
    fill(0);
    is("it says it is full", await ask("new2@example.com"), full);
    is("and nobody lost a place", [has(key, "p0@example.com"), size()], [true, most]);

    part(`${what}: what is read or written in the middle`);
    const pipeline = redis.pipeline.bind(redis);
    const during = async (picks: string, change: (commands: (string | number)[][]) => unknown[] | null, email: string) => {
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const hit = commands.some((c) => c[0] === picks || String(c[1]).startsWith(`-- marktmorgen:${picks}`));
        const instead = hit ? change(commands) : null;
        return instead ?? pipeline(commands);
      }) as typeof redis.pipeline;
      try {
        return await ask(email);
      } finally {
        redis.pipeline = pipeline;
      }
    };
    fill(2);
    is("places that cannot be read: full", await during("HRANDFIELD", () => [null], "new3@example.com"), full);
    is("a list cut short: full", await during("HRANDFIELD", () => [["p0@example.com", String(redis.run(["HGET", key, "p0@example.com"])), "p1@example.com"]], "new4@example.com"), full);
    // Both confirm while they are looked at.
    const confirmed = (n: number) => entry(seconds() - CONFIRM_SECONDS - 86_400, seconds(), n);
    is("confirmed meanwhile: they stay, and it is full", await during("hdel-if-equal:", () => (redis.run(["HSET", key, "p0@example.com", confirmed(1), "p1@example.com", confirmed(2)]), null), "new5@example.com"), full);
    is("both are there", [has(key, "p0@example.com"), has(key, "p1@example.com")], [true, true]);

    part(`${what}: asked for again, a place is as old as its latest link`);
    redis.run(["DEL", key]);
    redis.run(["HSET", key, "again@example.com", entry(seconds() - CONFIRM_SECONDS - 86_400, 0, 1), "sure@example.com", entry(1_700_000_000, 1_700_000_060, 2)]);
    await ask("again@example.com");
    await ask("sure@example.com");
    const at = (email: string) => (JSON.parse(String(redis.run(["HGET", key, email]))) as { at: number }).at;
    is("the one not confirmed is new", seconds() - at("again@example.com") < 60, true);
    is("the confirmed one keeps its date", at("sure@example.com"), 1_700_000_000);
  }

  part("The room they took comes back, with their links");
  {
    const [wait, stock] = lists;
    for (const { key, ask, entry, most, yes, what } of [wait, stock]) {
      redis.run(["DEL", key]);
      await ask("first@example.com");
      const used = (await dataUsed(store))!.used;
      const old = JSON.parse(String(redis.run(["HGET", key, "first@example.com"]))) as { t: string };
      const links = redis.keys().filter((k) => String(redis.run(["TYPE", k])) === "string" && String(redis.run(["GET", k])).includes('"first@example.com"') && String(redis.run(["GET", k])).includes('"leave"'));
      redis.run(["HSET", key, "first@example.com", JSON.stringify({ ...JSON.parse(String(redis.run(["HGET", key, "first@example.com"]))), at: seconds() - CONFIRM_SECONDS - 1 })]);
      const fields: (string | number)[] = [];
      for (let i = 1; i < most; i += 1) fields.push(`c${i}@example.com`, entry(1_700_000_000, 1_700_000_060, i));
      redis.run(["HSET", key, ...fields]);
      is(`${what}: another takes the place`, yes(await ask("later@example.com")), true);
      is(`${what}: its link to leave went`, [links.length, links.filter((k) => redis.run(["EXISTS", k]) === 1).length, typeof old.t], [1, 0, "string"]);
      // The second address is as long as the first; only its link to confirm, counted for its month, is more on the back-in-stock list.
      is(`${what}: no more room is taken than for one place`, (await dataUsed(store))!.used - used < 700, true);
    }
  }

  part("No storage left: the same places make room");
  for (const { what, key, ask, entry, yes, full } of lists) {
    redis.run(["DEL", key]);
    const slot = `${what === "waitlist" ? "wl" : "sa"}:${pid}`;
    const { used } = (await dataUsed(store))!;
    const room = contentRoomFor(store);
    await noteData(store, [{ slot, bytes: 3_000 }, { slot: "x:filled", bytes: room - used - 3_000 - 10 }]);
    is(`${what}: with nobody to let go it is full`, await ask("tight1@example.com"), full);
    redis.run(["HSET", key, "e1@example.com", entry(1_700_000_000, 0, 1), "e2@example.com", entry(1_700_000_000, 0, 2)]);
    is(`${what}: two ended places make room for one`, [yes(await ask("tight2@example.com")), redis.run(["HLEN", key])], [true, 1]);
    await giveData(store, [{ slot: "x:filled", bytes: room }]);
  }

  part("From the product's page");
  {
    await setMailSettings(OWNER, { fromName: "Harbor Kitchen", address: "1 Main St, Portland, OR 97201" });
    const now = (await storeForEmail(OWNER))!;
    const { key, entry, most } = lists[1];
    redis.run(["DEL", key]);
    const fields: (string | number)[] = [];
    for (let i = 0; i < most; i += 1) fields.push(`e${i}@example.com`, entry(1_700_000_000, 0, i + 1));
    redis.run(["HSET", key, ...fields]);
    is("a full back-in-stock list takes the new address", await askBackInStock({ store: now, product, email: "shopper@example.com", left: 0, origin: "https://marktmorgen.com" }), "sent");
  }

  part("The store has no request left for it");
  {
    pays = false;
    const { key, ask, entry, most, full } = lists[1];
    redis.run(["DEL", key]);
    const fields: (string | number)[] = [];
    for (let i = 0; i < most; i += 1) fields.push(`e${i}@example.com`, entry(1_700_000_000, 0, i + 1));
    redis.run(["HSET", key, ...fields]);
    is("full, and nothing is let go", [await ask("no@example.com"), redis.run(["HLEN", key])], [full, most]);
  }

  part("One request of the store's pays for it");
  {
    // The read, a script of two calls for each place let go, their links and the room given back; each place at 400 bytes.
    const commands = 1 + 3 * PLACES_FREED + 1 + TAKE_COMMANDS;
    is("at its most", laterPageCost() >= request("light", commands, PLACES_READ * 400) - request("light", 0), true);
  }
  part("The privacy policy says it, of both lists");
  const policy = readFileSync("app/privacy/page.tsx", "utf8").replace(/\s+/g, " ");
  const about = (id: string) => policy.slice(policy.indexOf(`<p id="${id}">`)).split("</p>")[0];
  is("an unconfirmed place may go sooner on a full list", [/when the list, or the store&apos;s storage, is full, one whose button has ended may be deleted sooner/.test(about("waitlists")), /sooner when the list, or the store&apos;s storage, is full and their button has ended/.test(about("back-in-stock"))], [true, true]);

  is("how long the link that removes an address works, in both", ["waitlists", "back-in-stock"].map((id) => /removes your address; it works for a year\./.test(about(id))), [true, true]);
  is("and what becomes of requests nobody confirmed", /If nobody confirmed, they stay until the list ends\./.test(about("back-in-stock")), true);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
