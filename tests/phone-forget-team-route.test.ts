/**
 * #4811: what the team route answers when a removed teammate's phone alerts could not be confirmed gone
 * (app/api/store/team/route.ts). The person is off the team either way; the answer is never "done" while a phone is
 * still listed, and pressing Remove again finishes it. The real route, a synthetic store, no request leaves.
 */
import { createECDH } from "node:crypto";
import { NextRequest } from "next/server";
import { POST as teamRoute } from "@/app/api/store/team/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { makeKey, makerPrint } from "@/lib/api-keys";
import { addDevice, forgetPerson } from "@/lib/phone-alerts";
import { type Store, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { putMember, readTeam } from "@/lib/team";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
const ORIGIN = "https://marktmorgen.com";
const OWNER = "forget-route-owner@example.com";
const curve = createECDH("prime256v1");
curve.generateKeys();
const keys = { p256dh: curve.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") };

type Commands = (string | number)[][];
const real = redis.pipeline.bind(redis);
/** The commands whose answer is lost, before they run. */
let lost: (command: (string | number)[]) => boolean = () => false;
redis.pipeline = (async (commands: Commands) => (commands.some((c) => lost(c)) ? [] : real(commands))) as typeof redis.pipeline;
const phones = (c: (string | number)[]) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:phone-unlist-forget:v1\n");

let store: Store;
let n = 0;
async function mate(name: string): Promise<{ email: string; cookie: string; listed: () => Promise<boolean> }> {
  const email = `forget-route-${name}@example.com`;
  await putMember(store, email, "admin");
  n += 1;
  const added = await addDevice(store, email, "admin", { endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-route-${n}`, keys }, ["sale"], `${name} phone`);
  if (!added.ok) throw new Error(`setup: ${added.reason}`);
  return { email, cookie: await openSession(email), listed: async () => String((await real([["GET", `nl:phone:cfg:${store.statsId}`]]))[0]).includes(email) };
}
async function press(cookie: string, body: Record<string, unknown>): Promise<[number, string | true]> {
  const response = await teamRoute(
    new NextRequest(`${ORIGIN}/api/store/team?store=${store.sid}`, {
      method: "POST",
      headers: { origin: ORIGIN, host: "marktmorgen.com", "content-type": "application/json", cookie: `${SESSION_COOKIE}=${cookie}` },
      body: JSON.stringify(body),
    }),
  );
  const said = (await response.json()) as { ok: boolean; error?: string };
  return [response.status, said.ok ? true : String(said.error)];
}

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "forgetroute", "Harbor Goods", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_ForgetRoute1", subscriptionId: "sub_ForgetRoute1", active: true, tier: "pro", period: paidPeriod() });
  store = (await storeForEmail(OWNER))!;
  const owner = await openSession(OWNER);
  const onTeam = async (email: string) => (await readTeam(store.sid!)).members.some((m) => m.email === email);
  const quiet = console.error;
  console.error = () => {};

  part("Remove, with the phones' answer lost: said, and pressing again finishes it");
  const mia = await mate("mia");
  lost = phones;
  is("off the team, and the phones are still to remove", await press(owner, { action: "remove", email: mia.email }), [503, "devices"]);
  is("they are off the team; the phone is still listed", [await onTeam(mia.email), await mia.listed()], [false, true]);
  is("pressed again with the answer lost again: still said", await press(owner, { action: "remove", email: mia.email }), [503, "devices"]);
  lost = () => false;
  is("pressed again: done", await press(owner, { action: "remove", email: mia.email }), [200, true]);
  is("the phone is off the list", await mia.listed(), false);

  part("Leaving, with the phones' answer lost: the one who left is told, and the owner's Remove finishes it");
  const leo = await mate("leo");
  lost = phones;
  is("off the team, told whom to ask", await press(leo.cookie, { action: "leave" }), [503, "devices_self"]);
  is("they are off the team; the phone is still listed", [await onTeam(leo.email), await leo.listed()], [false, true]);
  lost = () => false;
  is("the owner's Remove for that address finishes it", [await press(owner, { action: "remove", email: leo.email }), await leo.listed()], [[200, true], false]);

  part("Remove, with their API keys not all paused: the phones are tried too, and the answer says which are left");
  for (const [name, both] of [["ana", true], ["bea", false]] as const) {
    const one = await mate(name);
    const made = await makeKey(store.sid!, `${name} key`, Date.now(), false, "none", { owner: false, by: makerPrint(store.sid!, one.email), step: false });
    if (!made.ok) throw new Error(`setup: ${made.reason}`);
    // The sweep after the team is written is the one that fails (lib/team.ts KeysNotSwept): the one before it went well.
    const off = () => !String(redis.run(["GET", `nl:team:${store.sid}`])).includes(one.email);
    lost = (c) => (String(c[1]).startsWith("nl:api:keys:") && off()) || (both && phones(c));
    is(`${both ? "keys and phones" : "keys alone"} still to finish`, await press(owner, { action: "remove", email: one.email }), [503, both ? "repeat_devices" : "repeat"]);
    is(both ? "the phone is still listed" : "the phone is off the list", await one.listed(), both);
    lost = () => false;
    is("pressed again: done", [await press(owner, { action: "remove", email: one.email }), await one.listed()], [[200, true], false]);
  }

  part("Phone records that are not what they should be: nothing is written, and it is never said done");
  const odd = await mate("odd");
  const states = `nl:phone:st:${store.statsId}`;
  redis.run(["DEL", states]);
  redis.run(["SET", states, "not a hash"]);
  const threw = await forgetPerson(store, odd.email).then(() => false, () => true);
  is("it says so, and the phone is still listed", [threw, await odd.listed()], [true, true]);
  redis.run(["DEL", states]);

  part("A lost answer, with the list changed by somebody else meanwhile: unknown, never done");
  const other = await mate("other");
  let once = true;
  redis.pipeline = (async (commands: Commands) => {
    if (!once || !commands.some(phones)) return real(commands);
    once = false;
    const now = JSON.parse(String(redis.run(["GET", `nl:phone:cfg:${store.statsId}`]))) as { devices: { label: string }[] };
    now.devices[0].label = "Renamed meanwhile";
    redis.run(["SET", `nl:phone:cfg:${store.statsId}`, JSON.stringify(now)]);
    return [];
  }) as typeof redis.pipeline;
  const unsure = await forgetPerson(store, other.email).then(() => false, () => true);
  is("it says so, and the phone is still listed", [unsure, await other.listed()], [true, true]);
  redis.pipeline = real;
  console.error = quiet;
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
