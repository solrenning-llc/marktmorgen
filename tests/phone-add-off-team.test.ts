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
import { POST as teamRoute } from "@/app/api/store/team/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { PHONE_ADD_TRIES, PHONE_ADD_TRY_COMMANDS, addDevice, forgetPerson } from "@/lib/phone-alerts";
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

  part("Taken off the team while the write's answer is lost: nothing of theirs is kept");
  await putMember(store, MATE, "admin");
  redis.pipeline = (async (batch: Batch) => {
    if (!writes(batch)) return real(batch);
    await real(batch);
    redis.pipeline = real;
    await removeMember(store, MATE);
    await forgetPerson(store, MATE);
    await real(batch.map((c) => c.map((part, i) => (i === 9 ? String(redis.run(["GET", cfg]) ?? "") : part))));
    throw new Error("no answer (test)");
  }) as typeof redis.pipeline;
  const said = await addDevice(store, MATE, "admin", sub(8), ["report"], "Eight").then(() => "added", () => "threw");
  redis.pipeline = real;
  is("said as not known, and taken off", [said, people().includes(MATE)], ["threw", false]);

  part("The only phone that hears sales, refused: the store is not left as one that hears them");
  await putMember(store, MATE, "admin");
  redis.pipeline = (async (batch: Batch) => {
    const reply = await real(batch);
    if (writes(batch)) {
      redis.pipeline = real;
      await removeMember(store, MATE);
    }
    return reply;
  }) as typeof redis.pipeline;
  const refused = await addDevice(store, MATE, "admin", sub(9), ["sale"], "Nine");
  redis.pipeline = real;
  is("refused, not kept, no sales listened for", [refused, people().includes(MATE), (await storeForEmail(OWNER))?.phoneSales ?? false], [{ ok: false, reason: "gone" }, false, false]);
  await putMember(store, MATE, "admin");
  const heard = await addDevice(store, MATE, "admin", sub(9), ["sale"], "Nine");
  is("(control) on the team: added, and sales listened for", [heard.ok, (await storeForEmail(OWNER))?.phoneSales], [true, true]);

  part("Taken off by the owner, with the team saved and a later step not done: their phone goes all the same");
  {
    const take = async () => {
      const response = await teamRoute(new NextRequest("https://marktmorgen.com/api/store/team", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${await openSession(OWNER)}` },
        body: JSON.stringify({ action: "remove", email: MATE }),
      }));
      return [response.status, ((await response.json()) as { error?: string; already?: boolean }).error ?? "done", people().includes(MATE)];
    };
    const phone = async () => {
      await putMember(store, MATE, "admin");
      await addDevice(store, MATE, "admin", sub(10), ["report"], "Ten");
      return people().includes(MATE);
    };
    is("(control) on the list, and off it with a removal that is whole", [await phone(), await take()], [true, [200, "done", false]]);
    is("(on the list again)", await phone(), true);
    const listed = String(redis.run(["GET", cfg]));
    redis.pipeline = (async (batch: Batch) => {
      if (batch.some((c) => c[0] === "SREM" && String(c[1]).startsWith("nl:team:of:"))) throw new Error("no answer (test)");
      return real(batch);
    }) as typeof redis.pipeline;
    const first = await take();
    redis.pipeline = real;
    is("asked to press again, and their phone is off already", first, [503, "repeat", false]);
    // One left by a press from before, or whose forgetting failed.
    redis.run(["SET", cfg, listed]);
    is("pressed again, one still there goes", [people().includes(MATE), await take()], [true, [200, "done", false]]);
  }

  part("The whole request of a person on the team fits what one is priced at");
  const held = (nextServer as unknown as { afterTasks: unknown[] }).afterTasks;
  // The most a script runs is every call in its text. The phone's own write is counted as it runs: its fence reads the
  // store by one of its two ways (PHONE_ADD_TRY_COMMANDS), and a try that loses writes nothing.
  const billedOf = (sent: Batch) => sent.reduce((sum, c) => sum + (c[0] !== "EVAL" ? 1 : writes([c]) ? PHONE_ADD_TRY_COMMANDS : 1 + (String(c[1]).match(/redis\.call\(/g) ?? []).length), 0);
  for (const events of [["report"], ["sale"]]) {
    for (const leaves of [false, true]) {
      await putMember(store, MATE, "admin");
      await forgetPerson((await storeForEmail(OWNER))!, MATE);
      const fresh = (await storeForEmail(OWNER))!;
      const token = await openSession(MATE);
      const sent: Batch = [];
      let lost = 0;
      redis.pipeline = (async (batch: Batch) => {
        sent.push(...batch);
        if (lost < PHONE_ADD_TRIES - 1 && writes(batch)) {
          lost += 1;
          await real([["SET", cfg, JSON.stringify({ handle: store.handle, devices: [], n: lost })]]);
        }
        const reply = await real(batch);
        if (leaves && writes(batch) && (reply as unknown[])[0] === 1) {
          const counting = redis.pipeline;
          redis.pipeline = real;
          await removeMember(store, MATE);
          redis.pipeline = counting;
        }
        return reply;
      }) as typeof redis.pipeline;
      const response = await phoneRoute(new NextRequest("https://marktmorgen.com/api/store/phone", {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": "Synthetic phone", cookie: `${SESSION_COOKIE}=${token}; ${STORE_COOKIE}=${store.sid}` },
        body: JSON.stringify({ action: "add", subscription: sub(7), events }),
      }));
      redis.pipeline = real;
      held.length = 0;
      const billed = billedOf(sent) - lost;
      const name = `${events[0]}, ${leaves ? "taken off meanwhile" : "staying"}`;
      is(`${name}: (control) sales were not listened for before`, fresh.phoneSales ?? false, false);
      // Such a request is one of the day's essential ones, priced at 40 commands (tests/plan-cost-registry.ts, line "studio").
      is(`${name}: its commands, ${billed} and the locked session's most, are inside the 40 it is priced at`, billed + LOCKED_UNTIL_STAR_COMMANDS <= 40, true);
      is(`${name}: at its most tries`, [response.status, people().includes(MATE), lost], [leaves ? 400 : 200, !leaves, PHONE_ADD_TRIES - 1]);
    }
  }
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
