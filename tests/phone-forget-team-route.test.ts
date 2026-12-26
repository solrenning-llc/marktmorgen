/**
 * #4811: what the team route answers when a removed teammate's phone alerts could not be confirmed gone
 * (app/api/store/team/route.ts). The person is off the team either way; the answer is never "done" while a phone is
 * still listed, and pressing Remove again finishes it. The real route, a synthetic store, no request leaves.
 */
import { createECDH } from "node:crypto";
import { NextRequest } from "next/server";
import StudioTeamPage from "@/app/studio/team/page";
import { POST as teamRoute } from "@/app/api/store/team/route";
import { SESSION_COOKIE, endMoving, isMoving, markMoving, openSession } from "@/lib/auth";
import { answering } from "./security/next-headers";
import { makeKey, makerPrint } from "@/lib/api-keys";
import { addDevice, forgetFormerTeam, forgetPerson } from "@/lib/phone-alerts";
import { type Store, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { moveMemberships, putMember, readLog, readTeam, removeMember } from "@/lib/team";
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

  part("Remove, with the phones' answer and the activity line both lost: pressing again still finishes it");
  const ida = await mate("ida");
  lost = (c) => phones(c) || String(c[1]).startsWith("nl:team:log:") || c.some((v) => String(v).includes(`Took ${ida.email} off`));
  is("off the team, and the phones are still to remove", await press(owner, { action: "remove", email: ida.email }), [503, "devices"]);
  lost = () => false;
  const lines = (await readLog(store.sid!)) as { what: string }[] | { lines: { what: string }[] };
  is("control: no line says they were taken off", JSON.stringify(lines).includes(ida.email), false);
  is("pressed again: done", [await press(owner, { action: "remove", email: ida.email }), await ida.listed()], [[200, true], false]);
  is("control: an address that was never here is not found", await press(owner, { action: "remove", email: "forget-route-nobody@example.com" }), [404, "not_found"]);
  lost = (c) => c[0] === "GET" && c[1] === `nl:phone:cfg:${store.statsId}`;
  is("with the phones not read, it is not said to be a mistyped address", await press(owner, { action: "remove", email: "forget-route-nobody@example.com" }), [503, "unsure"]);
  lost = () => false;

  part("Leaving, with the phones' answer lost: the one who left is told, and the owner's Team page finishes it");
  const leo = await mate("leo");
  lost = phones;
  is("off the team, told when it is done", await press(leo.cookie, { action: "leave" }), [503, "devices_self"]);
  is("they are off the team; the phone is still listed", [await onTeam(leo.email), await leo.listed()], [false, true]);
  lost = () => false;
  const kay = await mate("kay");
  const max = await mate("max");
  const open = async () => {
    answering(new NextRequest(`${ORIGIN}/studio/team`, { headers: { cookie: `${SESSION_COOKIE}=${owner}` } }));
    try {
      await StudioTeamPage({ searchParams: Promise.resolve({}) } as never);
    } finally {
      answering(null);
    }
  };
  // Max's address is being moved: the team has the new one, and the phones have not followed yet.
  const token = (await markMoving(max.email, "forget-route-max-new@example.com"))!;
  await removeMember(store, max.email);
  lost = phones;
  await open();
  is("an opening that cannot finish keeps the phone listed, and the page opens", await leo.listed(), true);
  lost = () => false;
  await open();
  is("the owner opens the page: the phone is off the list", await leo.listed(), false);
  is("a teammate's phone stays, and so does one whose address is being moved", [await kay.listed(), await max.listed()], [true, true]);
  await endMoving(max.email, "forget-route-max-new@example.com", token);
  await open();
  is("control: once nothing is moving, it goes too", [await kay.listed(), await max.listed()], [true, false]);

  part("Remove on the old address of a teammate who only moved their sign-in: nobody is removed, no key is paused");
  for (const during of [true, false]) {
    const name = during ? "nia" : "noa";
    const old = await mate(name);
    const now = `forget-route-${name}-new@example.com`;
    // A key from before keys kept who made them: the owner's own, and what a repeated removal pauses.
    const old1 = await makeKey(store.sid!, `Old key ${name}`);
    if (!old1.ok) throw new Error("setup: no key");
    const held = () => JSON.stringify(redis.run(["HGETALL", `nl:api:hold:${store.sid}`]));
    const mark = (await markMoving(old.email, now))!;
    await moveMemberships(old.email, now);
    // The phones follow later, or, when carrying them failed, stay under the old address after the move.
    if (!during) await endMoving(old.email, now, mark);
    // While it runs, the line that says so may still be to write.
    if (during) redis.run(["DEL", `nl:team:log:${store.sid}`]);
    const before = held();
    is(`${during ? "while the move runs" : "after it, with the phones left behind"}: not found, as an address not on the team`, await press(owner, { action: "remove", email: old.email }), [404, "not_found"]);
    is("they are on the team at the new address, with their phone still listed", [await onTeam(now), await old.listed()], [true, true]);
    is("and no key is paused", held(), before);
    if (during) await endMoving(old.email, now, mark);
    await removeMember(store, now);
    await forgetPerson(store, old.email);
  }
  {
    const old = await mate("ned");
    await removeMember(store, old.email);
    let reads = 0;
    lost = (c) => c[0] === "LRANGE" && String(c[1]).startsWith("nl:team:log:") && ++reads === 2;
    is("with the log not read the second time, it cannot be told: unsure", [await press(owner, { action: "remove", email: old.email }), await old.listed()], [[503, "unsure"], true]);
    lost = () => false;
    is("control: read, it is a removal to finish", [await press(owner, { action: "remove", email: old.email }), await old.listed()], [[200, true], false]);
  }

  part("Remove on somebody who moved their sign-in and came back, with the phones' answer and the activity line both lost");
  {
    const nel = await mate("nel");
    const away = "forget-route-nel-away@example.com";
    for (const [from, to] of [[nel.email, away], [away, nel.email]]) {
      const mark = (await markMoving(from, to))!;
      await moveMemberships(from, to);
      await endMoving(from, to, mark);
    }
    is("(control) back on the team, and the log still has the first move", [await onTeam(nel.email), JSON.stringify(await readLog(store.sid!)).includes(`Moved their sign-in from ${nel.email}`)], [true, true]);
    lost = (c) => phones(c) || c.some((v) => String(v).includes(`Took ${nel.email} off`));
    is("off the team, and the phones are still to remove", await press(owner, { action: "remove", email: nel.email }), [503, "devices"]);
    lost = () => false;
    is("pressed again: done", [await press(owner, { action: "remove", email: nel.email }), await nel.listed()], [[200, true], false]);
  }

  part("Two changes to the list while it is read: the third try lands, and it is said done");
  {
    const pat = await mate("pat");
    let changes = 0;
    redis.pipeline = (async (commands: Commands) => {
      if (commands.some(phones) && changes < 2) {
        changes += 1;
        const config = JSON.parse(String(redis.run(["GET", `nl:phone:cfg:${store.statsId}`]))) as { devices: { label: string }[] };
        config.devices[0].label = `Changed ${changes}`;
        redis.run(["SET", `nl:phone:cfg:${store.statsId}`, JSON.stringify(config)]);
      }
      return real(commands);
    }) as typeof redis.pipeline;
    const said = await press(owner, { action: "remove", email: pat.email });
    redis.pipeline = (async (commands: Commands) => (commands.some((c) => lost(c)) ? [] : real(commands))) as typeof redis.pipeline;
    is("said done, and it is", [changes, said, await pat.listed()], [2, [200, true], false]);
  }

  part("Somebody who joins again while the Team page takes off the phone they had left behind");
  {
    const quin = await mate("quin");
    await removeMember(store, quin.email);
    let again = false;
    redis.pipeline = (async (commands: Commands) => {
      const replies = await real(commands);
      // The page has read the list and the team; before it takes the phone off, they are back with another phone.
      if (!again && commands.length === 2 && commands.every((c) => c[0] === "EXISTS")) {
        again = true;
        await mate("quin");
      }
      return replies;
    }) as typeof redis.pipeline;
    await forgetFormerTeam(store, async () => (await readTeam(store.sid!)).members.map((m) => m.email), isMoving);
    redis.pipeline = (async (commands: Commands) => (commands.some((c) => lost(c)) ? [] : real(commands))) as typeof redis.pipeline;
    const left = (JSON.parse(String(redis.run(["GET", `nl:phone:cfg:${store.statsId}`]))) as { devices: { who: string; endpoint: string }[] }).devices.filter((d) => d.who === quin.email);
    is("the old phone goes and the new one stays", [again, left.map((d) => d.endpoint)], [true, [`https://fcm.googleapis.com/fcm/send/synthetic-route-${n}`]]);
    is("control: taken off again, it goes", [await press(owner, { action: "remove", email: quin.email }), await quin.listed()], [[200, true], false]);
  }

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

  part("A request that fails after the phones left the list: done, and the store's sales are no longer looked for");
  {
    const uma = await mate("uma");
    // The only phones left that want sales are hers and Kay's; Kay's goes first.
    is("control: Kay is taken off", await press(owner, { action: "remove", email: "forget-route-kay@example.com" }), [200, true]);
    is("control: the store looks for sales", (await storeForEmail(OWNER))!.phoneSales, true);
    redis.pipeline = (async (commands: Commands) => {
      const replies = await real(commands);
      if (commands.some(phones)) throw new Error("the answer was lost (synthetic)");
      return replies;
    }) as typeof redis.pipeline;
    const said = await press(owner, { action: "remove", email: uma.email });
    redis.pipeline = (async (commands: Commands) => (commands.some((c) => lost(c)) ? [] : real(commands))) as typeof redis.pipeline;
    is("said done, and it is", [said, await uma.listed()], [[200, true], false]);
    is("and the five-minute job no longer looks for this store's sales", (await storeForEmail(OWNER))!.phoneSales, false);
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
