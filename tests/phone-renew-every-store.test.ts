/**
 * Issue #4490 (Codex X4, studio): a browser's push subscription belongs to the one service worker of /studio, so the
 * same endpoint can sit in the phone settings of several stores of one person. When the browser replaces it (it
 * expired, or the keys were rotated), the service worker sends one renewal, and it reached only the store the cookie
 * or the page named: the person's other stores kept the dead endpoint and stopped telling them, silently.
 *
 * A renewal now reaches every store this person can open (their own and the teams they are on) whose settings hold
 * the old endpoint as one of their devices, each keeping its own events; a store whose write is not known makes the
 * renewal unknown (the route answers 503), never "renewed". Synthetic only: the Redis stub and the test VAPID keys.
 */
import { createECDH } from "node:crypto";
import { claimHandle, ensureStatsId, ensureStoreId } from "@/lib/store";
import { putMember } from "@/lib/team";
import { addDevice, renewDeviceEverywhere } from "@/lib/phone-alerts";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const real = redis.pipeline.bind(redis);
const curve = createECDH("prime256v1");
curve.generateKeys();
const keys = { p256dh: curve.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, 7).toString("base64url") };
const sub = (name: string) => ({ endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-${name}`, keys });

async function main(): Promise<void> {
  console.error = () => {};
  const person = "renewer@example.com";
  const other = "teamowner@example.com";
  await claimHandle(person, "renewown", "Renew Own", "");
  await claimHandle(other, "renewteam", "Renew Team", "");
  const own = (await ensureStatsId(person))!;
  await ensureStoreId(other);
  const team = (await ensureStatsId(other))!;
  is("(setup) the person is on the other store's team", await putMember(team, person, "admin"), true);
  const a = await addDevice(own, person, "owner", sub("old"), ["sale"], "Phone");
  const b = await addDevice(team, person, "admin", sub("old"), ["message"], "Phone");
  is("(setup) the same subscription on both stores", [a.ok, b.ok], [true, true]);
  const endpoints = async (statsId: string) =>
    (JSON.parse(String((await real([["GET", `nl:phone:cfg:${statsId}`]]))[0])) as { devices: { endpoint: string; events: string[] }[] }).devices;

  part("One renewal reaches every store of the person that held the old endpoint");
  const renewed = await renewDeviceEverywhere([own, team], person, sub("old").endpoint, sub("new"));
  is("renewed on both", renewed, { result: "renewed", renewed: 2, passed: 0 });
  is("RED: the store the cookie did not name has the new endpoint too", (await endpoints(team.statsId!)).map((d) => d.endpoint), [sub("new").endpoint]);
  is("each keeps its own events", [(await endpoints(own.statsId!))[0].events, (await endpoints(team.statsId!))[0].events], [["sale"], ["message"]]);

  part("A store whose write is not known makes the renewal unknown, never renewed");
  const teamCfg = `nl:phone:cfg:${team.statsId}`;
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands[0][0] === "EVAL" && commands[0][3] === teamCfg ? [{ odd: true }] : real(commands)) as typeof redis.pipeline;
  let unknown: unknown;
  try {
    unknown = await renewDeviceEverywhere([own, team], person, sub("new").endpoint, sub("newer"));
  } finally {
    redis.pipeline = real;
  }
  is("said as unknown, so the route answers 503 and the browser asks again", (unknown as { result: string }).result, "unknown");
  is("the store it could write is still renewed", (await endpoints(own.statsId!)).map((d) => d.endpoint), [sub("newer").endpoint]);

  part("A store that never held it is left alone");
  const missing = await renewDeviceEverywhere([own, team], person, sub("not-here").endpoint, sub("x"));
  is("missing everywhere", missing, { result: "missing", renewed: 0, passed: 0 });
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
