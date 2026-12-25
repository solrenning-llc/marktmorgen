/**
 * #4666 (Codex L, HIGH, erasure): a member turned notifications on, was deleted from the store while the request was on
 * its way, and the request then wrote their device back, with their browser's address and keys and no end. The device is
 * now written only while its member was not deleted that recently, in one step with the write (lib/community-push.ts
 * DEVICE_KEEP_UNLESS_ERASED), from the switch and from the browser's own renewal, and the room taken for it goes back.
 *
 * The real route and the real deletion over the in-memory Redis; the pause at the device's write stands for the request
 * being in flight. Synthetic records only.
 */
import { createECDH, randomBytes } from "node:crypto";
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/community/push/route";
import { type Member, freshConfig, memberKey, readConfig, saveConfig } from "@/lib/community";
import { deviceCount, rememberDevice } from "@/lib/community-push";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { mintPass, passCookieName } from "@/lib/learn";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, ownerKey, setCommunity, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { suppressionPrint } from "@/lib/suppression";
import { paidPeriod } from "./billing-period-fixture";
import { utcDay } from "@/lib/today-rules";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

type Command = (string | number)[];
const pipeline = redis.pipeline.bind(redis);
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

let made = 0;
const phone = () => {
  const key = createECDH("prime256v1");
  key.generateKeys();
  made += 1;
  return { endpoint: `https://fcm.googleapis.com/fcm/send/synthetic-${made}`, keys: { p256dh: key.getPublicKey("base64url"), auth: randomBytes(16).toString("base64url") } };
};

async function main(): Promise<void> {
  redis.clear();
  process.env.UPSTASH_REDIS_REST_URL ??= "http://stub";
  process.env.NIMBUS_DATA_KEY = "push-erased-key-for-tests-only-0123456789abcdef";
  const CLUB = "club@erased-push.example";
  if (!(await claimHandle(CLUB, "erasedpushclub", "Erased Push Club", "")).ok) throw new Error("no store");
  await ensureStatsId(CLUB);
  await ensureStoreId(CLUB);
  await ensureListId(CLUB);
  await setSubscription(CLUB, { customerId: "cus_ErasedPush01", subscriptionId: "sub_ErasedPush01", active: true, tier: "creator", period: paidPeriod() });
  const ticket = await addProduct(CLUB, "Club pass", "", "0", null);
  if (!ticket.ok) throw new Error("no product");
  await setCommunity(CLUB, true);
  const club: Store = (await storeForEmail(CLUB))!;
  const id = club.community!.id;
  await saveConfig(id, { ...freshConfig(club.name), access: [ticket.product.id] });
  const version = (await readConfig(id))!.v;

  /** A member who holds the ticket and is let in, and the cookie their browser sends. */
  const join = async (email: string, n: string) => {
    const k = memberKey(email);
    const member = { k, e: email, n, h: n.toLowerCase(), dir: true, mail: false, at: 1, seen: 1, muted: false, removed: false, t: "", q: [], qa: 0, qq: [], s: [] } satisfies Member;
    await redis.pipeline([
      ["SET", `nl:cm:${id}:ok:${k}`, JSON.stringify({ v: 1, ok: true })],
      ["SET", `nl:cm:${id}:h:${k}`, JSON.stringify({ v: version, ids: [ticket.product.id], held: [ticket.product.id] })],
      ["HSET", `nl:cm:${id}:m`, k, JSON.stringify(member)],
    ]);
    return { email, key: k, cookie: `${passCookieName(club)}=${await mintPass(club, email, "all")}` };
  };
  type Joined = Awaited<ReturnType<typeof join>>;
  const press = async (cookie: string, fields: Record<string, unknown>) => {
    const response = await POST(new NextRequest("https://marktmorgen.com/api/store/community/push", {
      method: "POST",
      headers: { cookie, host: "marktmorgen.com", "content-type": "application/json" },
      body: JSON.stringify({ handle: club.handle, ...fields }),
    }));
    return [response.status, ((await response.json()) as { error?: string }).error ?? "kept"];
  };
  /** Runs a request, and deletes `gone` from the store right before the command that writes their device reaches Redis. */
  const erasedMeanwhile = async <T>(gone: Joined, endpoint: string, run: () => Promise<T>): Promise<T> => {
    let erased = false;
    const writes = (command: Command) => (command[0] === "HSET" || command[0] === "EVAL") && command.some((value) => String(value).includes(`"endpoint":"${endpoint}"`));
    redis.pipeline = (async (commands: Command[]) => {
      if (!erased && commands.some(writes)) {
        erased = true;
        is("control: the deletion completes meanwhile", (await erasePerson(club, gone.email, { kind: "person" })).ok, true);
      }
      return pipeline(commands);
    }) as typeof redis.pipeline;
    try {
      const answer = await run();
      is("control: the device had reached its write", erased, true);
      return answer;
    } finally {
      redis.pipeline = pipeline;
    }
  };
  /** The bytes of the store's data room taken by members' devices. */
  const roomTaken = async () => Number((await pipeline([["HGET", `nl:data:${club.sid}`, "cm:ps"]]))[0] ?? 0);

  part("Control: with nobody deleted");
  const bo = await join("bo@erased-push.example", "Bo");
  is("a device is kept", [await press(bo.cookie, { action: "on", subscription: phone() }), await deviceCount(id, bo.key)], [[200, "kept"], 1]);
  const owner = `${SESSION_COOKIE}=${await openSession(CLUB)}`;
  // Even with their address deleted just now as a buyer: the creator is not one of the members.
  await pipeline([["HSET", `nl:erased:${club.listId}`, suppressionPrint(club.listId as string, CLUB), Math.floor(Date.now() / 1000)]]);
  is("so is the creator's own", await press(owner, { action: "on", subscription: phone() }), [200, "kept"]);
  const taken = await roomTaken();
  is("and their room is counted", taken > 0, true);

  part("Was RED: a member deleted while notifications are being turned on");
  const ana = await join("ana@erased-push.example", "Ana");
  const first = phone();
  is("answered as to anyone who is not in the community", await erasedMeanwhile(ana, first.endpoint, () => press(ana.cookie, { action: "on", subscription: first })), [403, "out"]);
  is("no device of theirs is left", await deviceCount(id, ana.key), 0);
  is("and no room stays counted for it", await roomTaken(), taken);

  part("Was RED: a member deleted while their browser renews its address");
  const dee = await join("dee@erased-push.example", "Dee");
  const old = phone();
  is("control: a first device", await press(dee.cookie, { action: "on", subscription: old }), [200, "kept"]);
  const fresh = phone();
  is("answered the same", await erasedMeanwhile(dee, fresh.endpoint, () => press(dee.cookie, { action: "renew", old: old.endpoint, subscription: fresh })), [403, "out"]);
  is("no device of theirs is left", await deviceCount(id, dee.key), 0);
  is("and no room stays counted for them", await roomTaken(), taken);

  part("Control: a member deleted long ago, who joined again");
  const print = suppressionPrint(club.listId as string, ana.email);
  await pipeline([["HSET", `nl:erased:${club.listId}`, print, Math.floor(Date.now() / 1000) - 2 * 86_400]]);
  const back = await join(ana.email, "Ana");
  const second = phone();
  is("their device is kept", [await press(back.cookie, { action: "on", subscription: second }), await deviceCount(id, ana.key)], [[200, "kept"], 1]);
  const renewed = phone();
  is("and renewed in its place", [await press(back.cookie, { action: "renew", old: second.endpoint, subscription: renewed }), await deviceCount(id, ana.key)], [[200, "kept"], 1]);

  part("How recent a deletion refuses");
  const deleted = (secondsAgo: number) => pipeline([["HSET", `nl:erased:${club.listId}`, print, Math.floor(Date.now() / 1000) - secondsAgo]]);
  const keep = (ranSeconds: number) => rememberDevice(id, ana.key, phone(), club, { listId: club.listId as string, emails: [ana.email], ranSeconds });
  const held = await roomTaken();
  await deleted(14 * 60);
  is("fourteen minutes ago is refused: that deletion may still be running", await keep(0), "erased");
  await deleted(16 * 60);
  is("sixteen is too, for a request that has run two", await keep(120), "erased");
  is("nothing written, nothing counted", [await deviceCount(id, ana.key), await roomTaken()], [1, held]);
  is("sixteen, for a request that just began, is kept", [await keep(0), await deviceCount(id, ana.key)], ["added", 2]);

  part("An answer nobody knows from the write is never taken as kept");
  redis.pipeline = (async (commands: Command[]) => (commands[0][0] === "EVAL" && String(commands[0][1]).startsWith("-- marktmorgen:community-device-unless-erased:") ? [7] : pipeline(commands))) as typeof redis.pipeline;
  try {
    is("it fails, and says nothing was kept", await keep(0).then(() => "kept", () => "failed"), "failed");
  } finally {
    redis.pipeline = pipeline;
  }

  part("A print that is not a time: unknown, so nothing is written and its room goes back");
  await pipeline([["HSET", `nl:erased:${club.listId}`, print, "soon"]]);
  const before = await roomTaken();
  is("refused as a failure, not as kept", await press(back.cookie, { action: "on", subscription: phone() }).then(() => "answered", () => "failed"), "failed");
  is("nothing written, nothing counted", [await deviceCount(id, ana.key), await roomTaken()], [2, before]);

  part("The list of deleted people cannot be read: said, with nothing written");
  const cut = { ...JSON.parse(String((await pipeline([["GET", await ownerKey(CLUB)]]))[0])) };
  await pipeline([["SET", await ownerKey(CLUB), JSON.stringify({ ...cut, listId: null })], ["SET", `nl:list:try:${club.statsId}:${utcDay(Date.now())}`, "1"]]);
  for (const action of ["on", "renew"]) {
    is(`${action}: try again`, await press(back.cookie, { action, old: renewed.endpoint, subscription: phone() }), [503, "unread"]);
  }
  is("nothing written, nothing counted here either", [await deviceCount(id, ana.key), await roomTaken()], [2, before]);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
