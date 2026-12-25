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
    // The door's own count of quick presses is not what is under test.
    for (const key of [...data.keys()]) if (key.startsWith("nl:rl:")) data.delete(key);
    const response = await POST(
      new NextRequest(`${ORIGIN}/api/store/phone?store=${own.sid}`, {
        method: "POST",
        headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}`, origin: ORIGIN, host: "marktmorgen.com" },
        body: JSON.stringify({ action: "renew", old: sub(old).endpoint, subscription: raw ?? sub(next) }),
      }),
    );
    return { status: response.status, body: (await response.json()) as { ok: boolean; renewed?: number; passed?: number; error?: string } };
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
  is("answered renewed, on all four", first, { status: 200, body: { ok: true, renewed: 4, passed: 0 } });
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
  is("a team that does not read: 503", unread, { status: 503, body: { ok: false, renewed: 3, passed: 0, error: "unknown" } });
  is("and every store that reads is renewed", await endpoints(...mine), [["two"], ["two"], ["two", "theirs"], ["new"]]);
  data.set(ownersKey!, teamRecord);
  is("asked again, the one left is renewed", [await renew("new", "two"), await endpoints(team2)], [{ status: 200, body: { ok: true, renewed: 1, passed: 0 } }, [["two"]]]);

  part("A team store that asks for the second step is closed to a session without it, whichever store is asked");
  const asks = { ...JSON.parse(String(teamRecord)), requireTwoStep: true };
  data.set(ownersKey!, JSON.stringify(asks));
  is("passed over, and said; the others are renewed", [await renew("two", "gate"), await endpoints(...mine)], [
    { status: 200, body: { ok: true, renewed: 3, passed: 1 } },
    [["gate"], ["gate"], ["gate", "theirs"], ["two"]],
  ]);
  is("one that never held the old address is not said", await renew("gate", "other"), { status: 200, body: { ok: true, renewed: 3, passed: 0 } });
  is("(setup) and back", (await renew("other", "gate")).body.renewed, 3);
  data.set(ownersKey!, teamRecord);
  is("(control) once it no longer asks, it is reached", [await renew("two", "gate"), await endpoints(team2)], [{ status: 200, body: { ok: true, renewed: 1, passed: 0 } }, [["gate"]]]);
  is("(setup) back", (await renew("gate", "two")).body, { ok: true, renewed: 4, passed: 0 });

  const accountRead = (commands: (string | number)[][]) => commands.length === 2 && commands[0][0] === "GET" && commands[1][0] === "SMEMBERS";
  redis.pipeline = (async (commands: (string | number)[][]) => (accountRead(commands) ? [{ odd: true }, null] : real(commands))) as typeof redis.pipeline;
  const bad = await renew("two", "x", { endpoint: "http://127.0.0.1/" });
  is("not a subscription is invalid, whatever did not read: never asked again", bad, { status: 400, body: { ok: false, renewed: 0, error: "invalid" } });
  const listless = await renew("two", "three").finally(() => { redis.pipeline = real; });
  is("the person's own list does not read: 503, the rest renewed", [listless, await endpoints(...mine)], [
    { status: 503, body: { ok: false, renewed: 3, passed: 0, error: "unknown" } },
    [["three"], ["two"], ["three", "theirs"], ["three"]],
  ]);

  part("Refusals");
  is("nothing held it: missing", await renew("nowhere", "x"), { status: 400, body: { ok: false, renewed: 0, passed: 0, error: "missing" } });
  is("not a subscription: invalid", await renew("three", "x", { endpoint: "http://127.0.0.1/" }), { status: 400, body: { ok: false, renewed: 0, error: "invalid" } });

  part("Only the store asked about held it, and that store does not answer");
  await addDevice(own, PERSON, "owner", sub("alone"), ["sale"], "Phone");
  is("one store alone: renewed", await renew("alone", "alone2"), { status: 200, body: { ok: true, renewed: 1, passed: 0 } });
  const ownCfg = `nl:phone:cfg:${own.statsId}`;
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "EVAL" && commands[0][3] === ownCfg ? [{ odd: true }] : real(commands))) as typeof redis.pipeline;
  const odd = await renew("alone2", "alone3").finally(() => { redis.pipeline = real; });
  is("its write is not known: 503, so it is asked again", odd, { status: 503, body: { ok: false, renewed: 0, passed: 0, error: "unknown" } });
  await addDevice(second, PERSON, "owner", sub("alone2"), ["sale"], "Phone");
  const secondCfg = `nl:phone:cfg:${second.statsId}`;
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "EVAL" && commands[0][3] === secondCfg ? [{ odd: true }] : real(commands))) as typeof redis.pipeline;
  const other = await renew("alone2", "alone3").finally(() => { redis.pipeline = real; });
  is("another store's write is not known: 503 too, with this one renewed", other, { status: 503, body: { ok: false, renewed: 1, passed: 0, error: "unknown" } });
  const second2 = JSON.parse(String(data.get(secondCfg))) as { devices: { endpoint: string }[] };
  data.set(secondCfg, JSON.stringify({ ...second2, devices: second2.devices.filter((d) => !d.endpoint.includes("alone")) }));
  const cfg = JSON.parse(String(data.get(ownCfg))) as { devices: { endpoint: string }[] };
  data.set(ownCfg, JSON.stringify({ ...cfg, devices: cfg.devices.filter((d) => !d.endpoint.includes("alone")) }));

  part("Turned on again on the new address before the renewal came");
  const before2 = await devices(own);
  await addDevice(own, PERSON, "owner", sub("again"), ["sale", "message"], "Phone");
  is("(setup) both addresses are kept", await endpoints(own), [["three", "again"]]);
  is("one device stays for that address, with the choices and the name it had", [(await renew("three", "again")).body.ok, (await devices(own)).map(({ endpoint, events }) => [endpoint, events])], [true, [[sub("again").endpoint, before2[0].events]]]);
  is("(setup) back on the old one", [(await renew("again", "three")).body.ok, await endpoints(own)], [true, [["three"]]]);
  is("(setup) every store on one address again", [await renew("two", "three"), await endpoints(second)].length, 2);

  part("The other stores are paid for before any is walked; the one asked about already is");
  // Room for the lists, and one short of the three other stores.
  const month = [...data.keys()].filter((k) => k.startsWith("nl:allow:studio:"));
  is("(setup) one month's figure", month.length, 1);
  const limit = STORE_ALLOWANCES.creator.studio;
  const held = data.get(month[0]);
  data.set(month[0], String(limit - PHONE_RENEW_LIST_UNITS - 2));
  const spent = await renew("three", "four");
  is("refused, and no other store's device changed: the one asked about is renewed, on the request already paid for", [spent.status, spent.body.ok, spent.body.renewed, await endpoints(...mine)], [429, false, 1, [["four"], ["three"], ["three", "theirs"], ["three"]]]);
  let listsRead = 0;
  data.set(month[0], String(limit - PHONE_RENEW_LIST_UNITS + 1));
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (accountRead(commands)) listsRead += 1;
    return real(commands);
  }) as typeof redis.pipeline;
  const early = await renew("four", "five").finally(() => { redis.pipeline = real; });
  is("no room for the lists: refused before they are read, the store asked about renewed", [early.status, listsRead, await endpoints(own)], [429, 0, [["five"]]]);
  data.set(month[0], held);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
