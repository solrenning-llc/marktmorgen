/**
 * Issue #4490, at the route (app/api/store/phone, "renew"): one renewal, sent for the store the cookie or the page
 * names, reaches the person's other stores, their own and the ones they help run, and nobody else's devices. The lists
 * are paid for before they are read and each other store before it is walked; a list or a store that does not read
 * makes the answer 503, so the browser asks again, while the stores that do read are renewed. Synthetic only.
 */
import { createECDH } from "node:crypto";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/phone/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { PHONE_RENEW_LIST_UNITS, addDevice } from "@/lib/phone-alerts";
import { type Store, claimHandle, createStore, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { allowanceUsed } from "@/lib/store-allowance";
import { STORE_ALLOWANCES } from "@/lib/store-allowance-rules";
import { putMember } from "@/lib/team";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { SERVED_COMMANDS } from "./plan-cost-registry";
import { store as redis } from "./redis-stub";

const ORIGIN = "https://marktmorgen.com";
const PERSON = "renewer@example.com";
const curve = createECDH("prime256v1");
curve.generateKeys();
const keys = { p256dh: curve.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") };
const sub = (name: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-${name}`, keys });
const data = (redis as unknown as { data: Map<string, unknown> }).data;
const real = redis.pipeline.bind(redis);

async function firstStore(email: string, handle: string): Promise<Store> {
  await claimHandle(email, handle, handle, "");
  await ensureStoreId(email);
  await setSubscription(email, { customerId: `cus_${handle}Renewal01`, subscriptionId: `sub_${handle}Renewal01`, active: true, tier: "creator", period: paidPeriod() });
  await ensureStatsId(email);
  return (await storeForEmail(email))!;
}

const devices = async (store: Store) => {
  const raw = (await real([["GET", `nl:phone:cfg:${store.statsId}`]]))[0];
  return raw ? (JSON.parse(String(raw)) as { devices: { endpoint: string; events: string[] }[] }).devices : [];
};
const endpoints = async (...stores: Store[]) => (await Promise.all(stores.map(devices))).map((list) => list.map((d) => d.endpoint.split("synthetic-")[1]));

async function main(): Promise<void> {
  console.error = () => {};
  const own = await firstStore(PERSON, "renewfirst");
  const made = await createStore(PERSON, "renewsecond", "Second", "");
  if (!made.ok) throw new Error("no second store");
  const second = made.store;
  const team = await firstStore("teamowner@example.com", "renewteam");
  const team2 = await firstStore("teamowner2@example.com", "renewother");
  const stranger = await firstStore("stranger@example.com", "renewstranger");
  await putMember(team, PERSON, "admin");
  await putMember(team2, PERSON, "admin");
  const mine = [own, second, team, team2];
  await addDevice(own, PERSON, "owner", sub("old"), ["sale"], "Phone");
  await addDevice(second, PERSON, "owner", sub("old"), ["sale"], "Phone");
  await addDevice(team, PERSON, "admin", sub("old"), ["message"], "Phone");
  await addDevice(team2, PERSON, "admin", sub("old"), ["message"], "Phone");
  // Two devices that are not this person's: another person's, and one on a store this person is not on.
  await addDevice(team, "teamowner@example.com", "owner", sub("theirs"), ["sale"], "Phone");
  await addDevice(stranger, "stranger@example.com", "owner", sub("old"), ["sale"], "Phone");
  const session = await openSession(PERSON);
  const renew = async (old: string, next: string, raw?: unknown) => {
    const response = await POST(
      new NextRequest(`${ORIGIN}/api/store/phone?store=${own.sid}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}`, origin: ORIGIN, host: "marktmorgen.com" },
        body: JSON.stringify({ action: "renew", old: sub(old).endpoint, subscription: raw ?? sub(next) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as { ok: boolean; renewed?: number; error?: string } };
  };
  const used = () => allowanceUsed(own, "studio");

  part("One renewal reaches every store of the person");
  is("(setup) every store has its device", await endpoints(...mine), [["old"], ["old"], ["old", "theirs"], ["old"]]);
  const before = await used();
  const cfgReads: string[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    for (const c of commands) if (c[0] === "GET" && String(c[1]).startsWith("nl:phone:cfg:")) cfgReads.push(String(c[1]));
    return real(commands);
  }) as typeof redis.pipeline;
  const first = await renew("old", "new").finally(() => { redis.pipeline = real; });
  is("answered renewed, on all four", first, { status: 200, body: { ok: true, renewed: 4 } });
  is("each store's devices read once, the asking store's too", [cfgReads.length, new Set(cfgReads).size], [4, 4]);
  is("their own two and the two they help run", await endpoints(...mine), [["new"], ["new"], ["new", "theirs"], ["new"]]);
  is("each with its own events", [(await devices(own))[0].events, (await devices(team))[0].events], [["sale"], ["message"]]);
  is("a store the person is not on keeps its device", await endpoints(stranger), [["old"]]);
  is("paid for: the lists, and one for each other store", (await used()) - before, PHONE_RENEW_LIST_UNITS + 3);
  is("the lists' figure covers the most both lists read, at twenty commands each", PHONE_RENEW_LIST_UNITS * 20 >= SERVED_COMMANDS && (PHONE_RENEW_LIST_UNITS - 1) * 20 < SERVED_COMMANDS, true);

  part("What does not read is asked again, never said done");
  const ownersKey = [...data.keys()].find((k) => /team/.test(k) && k.includes(team2.sid!));
  const teamRecord = data.get(ownersKey!);
  is("(setup) the other team's record is there", typeof teamRecord, "string");
  data.set(ownersKey!, "[not a team");
  const beforeUnread = await used();
  const unread = await renew("new", "two");
  is("and the lists are paid for twice, since they are read twice", (await used()) - beforeUnread, 2 * PHONE_RENEW_LIST_UNITS + 2);
  is("a team that does not read: 503", unread, { status: 503, body: { ok: false, renewed: 3, error: "unknown" } });
  is("and every store that reads is renewed", await endpoints(...mine), [["two"], ["two"], ["two", "theirs"], ["new"]]);
  data.set(ownersKey!, teamRecord);
  is("asked again, the one left is renewed", [await renew("new", "two"), await endpoints(team2)], [{ status: 200, body: { ok: true, renewed: 1 } }, [["two"]]]);

  part("A team store that asks for the second step is closed to a session without it, whichever store is asked");
  const asks = { ...JSON.parse(String(teamRecord)), requireTwoStep: true };
  data.set(ownersKey!, JSON.stringify(asks));
  is("passed over; the others are renewed", [await renew("two", "gate"), await endpoints(...mine)], [
    { status: 200, body: { ok: true, renewed: 3 } },
    [["gate"], ["gate"], ["gate", "theirs"], ["two"]],
  ]);
  data.set(ownersKey!, teamRecord);
  is("(control) once it no longer asks, it is reached", [await renew("two", "gate"), await endpoints(team2)], [{ status: 200, body: { ok: true, renewed: 1 } }, [["gate"]]]);
  is("(setup) back", (await renew("gate", "two")).body, { ok: true, renewed: 4 });

  const accountRead = (commands: (string | number)[][]) => commands.length === 2 && commands[0][0] === "GET" && commands[1][0] === "SMEMBERS";
  redis.pipeline = (async (commands: (string | number)[][]) => (accountRead(commands) ? [{ odd: true }, null] : real(commands))) as typeof redis.pipeline;
  const bad = await renew("two", "x", { endpoint: "http://127.0.0.1/" });
  is("not a subscription is invalid, whatever did not read: never asked again", bad, { status: 400, body: { ok: false, renewed: 0, error: "invalid" } });
  const listless = await renew("two", "three").finally(() => { redis.pipeline = real; });
  is("the person's own list does not read: 503, the rest renewed", [listless, await endpoints(...mine)], [
    { status: 503, body: { ok: false, renewed: 3, error: "unknown" } },
    [["three"], ["two"], ["three", "theirs"], ["three"]],
  ]);

  part("Refusals");
  is("nothing held it: missing", await renew("nowhere", "x"), { status: 400, body: { ok: false, renewed: 0, error: "missing" } });
  is("not a subscription: invalid", await renew("three", "x", { endpoint: "http://127.0.0.1/" }), { status: 400, body: { ok: false, renewed: 0, error: "invalid" } });

  part("Paid for before anything is walked");
  // Room for the lists, and one short of the three other stores.
  const month = [...data.keys()].filter((k) => k.startsWith("nl:allow:studio:"));
  is("(setup) one month's figure", month.length, 1);
  const limit = STORE_ALLOWANCES.creator.studio;
  const held = data.get(month[0]);
  data.set(month[0], String(limit - PHONE_RENEW_LIST_UNITS - 2));
  const spent = await renew("three", "four");
  is("refused, and no device changed", [spent.status, spent.body.ok, await endpoints(...mine)], [429, false, [["three"], ["two"], ["three", "theirs"], ["three"]]]);
  let listsRead = 0;
  data.set(month[0], String(limit - PHONE_RENEW_LIST_UNITS + 1));
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (accountRead(commands)) listsRead += 1;
    return real(commands);
  }) as typeof redis.pipeline;
  const early = await renew("three", "four").finally(() => { redis.pipeline = real; });
  is("no room for the lists: refused before they are read", [early.status, listsRead], [429, 0]);
  data.set(month[0], held);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
