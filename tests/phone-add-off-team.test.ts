/**
 * A person taken off a store's team while their phone was being registered (lib/phone-alerts.ts, addDevice). Their
 * devices are forgotten when they leave (forgetPerson); a registration that landed just after that left the phone's
 * push address, its keys and the person's own address on the store's list, with nobody to take them off. The team is
 * read again once the device is written. Synthetic store and devices; no push is ever sent.
 */
import { createECDH } from "node:crypto";
import * as nextServer from "next/server";
import { NextRequest } from "next/server";
import { POST as phoneRoute } from "@/app/api/store/phone/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { PHONE_ADD_TRIES, addDevice, forgetPerson } from "@/lib/phone-alerts";
import { claimHandle, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { STORE_COOKIE } from "@/lib/studio-route";
import { putMember, removeMember } from "@/lib/team";
import { paidPeriod } from "./billing-period-fixture";
import { LOCKED_UNTIL_STAR_COMMANDS } from "./plan-cost-registry";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
type Batch = (string | number)[][];
const OWNER = "phone-left-owner@example.test";
const MATE = "phone-left-mate@example.test";
const OTHER = "phone-left-other@example.test";
const curve = createECDH("prime256v1");
curve.generateKeys();
const sub = (n: number) => ({
  endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-left-team-${n}`,
  keys: { p256dh: curve.getPublicKey().toString("base64url"), auth: Buffer.alloc(16, n).toString("base64url") },
});

async function main(): Promise<void> {
  console.error = () => {};
  redis.clear();
  const real = redis.pipeline.bind(redis);
  await claimHandle(OWNER, "phoneleft", "Synthetic Phone Store", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_phoneleft1", subscriptionId: "sub_phoneleft1", active: true, tier: "pro", period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const cfg = `nl:phone:cfg:${store.statsId}`;
  const people = () => ((JSON.parse(String(redis.run(["GET", cfg]) ?? '{"devices":[]}')) as { devices: { who: string }[] }).devices.map((d) => d.who).sort());
  const writes = (batch: Batch) => batch.length === 1 && String(batch[0][1]).startsWith("-- marktmorgen:phone-add-live:");
  await putMember(store, MATE, "admin");
  await putMember(store, OTHER, "admin");
  is("(the owner's and another person's phones are there)", [(await addDevice(store, OWNER, "owner", sub(1), ["report"], "One")).ok, (await addDevice(store, OTHER, "admin", sub(2), ["report"], "Two")).ok, people()], [true, true, ["", OTHER]]);

  part("Taken off the team while the phone is being registered");
  let left = false;
  redis.pipeline = (async (batch: Batch) => {
    if (!left && writes(batch)) {
      left = true;
      await removeMember(store, MATE);
      await forgetPerson(store, MATE);
    }
    return real(batch);
  }) as typeof redis.pipeline;
  const late = await addDevice(store, MATE, "admin", sub(3), ["report"], "Three");
  redis.pipeline = real;
  is("not said as added, and nothing of theirs is kept", [left, late, people()], [true, { ok: false, reason: "gone" }, ["", OTHER]]);

  part("(control) On the team");
  await putMember(store, MATE, "admin");
  const kept = await addDevice(store, MATE, "admin", sub(4), ["report"], "Four");
  is("added and kept", [kept.ok, people()], [true, ["", MATE, OTHER].sort()]);
  await forgetPerson(store, MATE);

  part("The team does not read after the write");
  const team = `nl:team:${store.sid}`;
  let written = false;
  redis.pipeline = (async (batch: Batch) => {
    if (written && batch.some((c) => c[1] === team)) throw new Error("no answer (test)");
    if (writes(batch)) written = true;
    return real(batch);
  }) as typeof redis.pipeline;
  const unread = await addDevice(store, MATE, "admin", sub(5), ["report"], "Five");
  redis.pipeline = real;
  is("they are not taken as gone: the phone stays", [unread.ok, people().includes(MATE)], [true, true]);
  await forgetPerson(store, MATE);

  part("The owner's own phone reads no team");
  const asked: string[] = [];
  redis.pipeline = (async (batch: Batch) => (asked.push(...batch.map((c) => String(c[1]))), real(batch))) as typeof redis.pipeline;
  await addDevice(store, OWNER, "owner", sub(6), ["report"], "Six");
  redis.pipeline = real;
  is("no read of it", asked.includes(team), false);

  part("The whole request of a person on the team fits what one is priced at");
  const token = await openSession(MATE);
  const held = (nextServer as unknown as { afterTasks: unknown[] }).afterTasks;
  const sent: Batch = [];
  let lost = 0;
  redis.pipeline = (async (batch: Batch) => {
    sent.push(...batch);
    if (lost < PHONE_ADD_TRIES - 1 && writes(batch)) {
      lost += 1;
      await real([["SET", cfg, JSON.stringify({ handle: store.handle, devices: [], n: lost })]]);
    }
    return real(batch);
  }) as typeof redis.pipeline;
  const response = await phoneRoute(new NextRequest("https://marktmorgen.com/api/store/phone", {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "Synthetic phone", cookie: `${SESSION_COOKIE}=${token}; ${STORE_COOKIE}=${store.sid}` },
    body: JSON.stringify({ action: "add", subscription: sub(7), events: ["report"] }),
  }));
  redis.pipeline = real;
  held.length = 0;
  const billed = sent.reduce((sum, c) => sum + (c[0] === "EVAL" ? 1 + (String(c[1]).match(/redis\.call\(/g) ?? []).length : 1), 0);
  // Such a request is one of the day's essential ones, priced at 40 commands (tests/plan-cost-registry.ts, line "studio").
  is(`its commands, ${billed} and the locked session's most, are inside the 40 it is priced at`, billed + LOCKED_UNTIL_STAR_COMMANDS <= 40, true);
  is("added, at its most tries", [response.status, people().includes(MATE), lost], [200, true, PHONE_ADD_TRIES - 1]);
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
