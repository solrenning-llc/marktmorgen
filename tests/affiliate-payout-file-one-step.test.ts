/**
 * A payout file is written down in one step, whole or not at all (#4479; the complete reviews of #6012).
 *
 *   - What changes between the check and the writing stops it, with nothing written: a payout written by hand (which
 *     takes no lock), the payout lock run out, the store's erasure begun, the store gone.
 *   - An answer that is not known is never said as written or as not written.
 *   - A store gone keeps no file: none is handed out, and its files' key is not made again.
 *   - The files let go with it are those that pay some of the same people; one that pays nobody in it stays.
 *   - An affiliate's record that is gone or does not read stops nothing: the money was sent.
 *   - No payout is written without room for all of them in the store's data.
 *   - A file for as many affiliates as a program may have takes the same few commands as a small one.
 *
 * The real routes, book and payout writer over the Redis stub; Stripe answered by a synthetic fetch. The scripts
 * themselves run on a real Redis in scripts/test_pay_file_redis.py.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { KEEP_PAY_FILE, WRITE_PAY_FILE, heldPayFiles, payFilesKey } from "@/lib/affiliate-payouts";
import { MAX_AFFILIATES, NO_AFFILIATES } from "@/lib/affiliate-setting";
import { STUDIO_UNIT_COMMANDS } from "@/lib/affiliates";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { ERASING_KEY, claimHandle, ensureStatsId, ensureStoreId, erasingField, setAffiliateSetting, setStripeAccount, setSubscription, storeForEmail, storeIdCommand, storeRef } from "@/lib/store";
import { confirmPayFile } from "@/lib/paypal-payouts";
import { dataUsed, giveData, needDataBytes, takeDataCommands } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { GET, POST } from "@/app/api/store/affiliates/payout-batch/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_payout_file_one_step_only";

const OWNER = "baker@example.com";
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const ANA = "aaaaaaaaaaaa";
const BEA = "bbbbbbbbbbbb";

let stripeAsked = 0;
globalThis.fetch = (async () => {
  stripeAsked += 1;
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

type Command = (string | number)[];
const person = (id: string, name: string) =>
  JSON.stringify({ id, email: `${name}@example.com`, code: name, status: "approved", appliedAt: (NOW - 90 * DAY) * 1000, decidedAt: 1, note: "" });
// 30% of base: a base of 10,000 earns 3,000 ($30).
const sale = (ref: string, aff: string, base: number) =>
  JSON.stringify({ ref, pi: `pi_${ref}`, aff, at: NOW - 60 * DAY, product: "prod01", title: "Bread course", base, total: base, currency: "usd", rate: 30, self: false, how: "click" });

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "rye", "Rye Bakery", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestPayFile01", true);
  await setSubscription(OWNER, { customerId: "cus_PayFile0001", subscriptionId: "sub_PayFile0001", active: true, tier: "creator", period: paidPeriod() });
  await setAffiliateSetting(OWNER, { ...NO_AFFILIATES, enabled: true, percent: 30 });
  const store = (await storeForEmail(OWNER))!;
  const statsId = store.statsId!;
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const [people, sales, payoutsKey, files, lock] = [`nl:aff:${statsId}:people`, `nl:aff:${statsId}:sales`, `nl:aff:${statsId}:payouts`, payFilesKey(statsId), `nl:pp:${statsId}:lock`];
  const erasing = [ERASING_KEY, await erasingField(storeRef(store))] as const;
  const real = redis.pipeline.bind(redis);

  const download = async () => {
    const response = await GET(new NextRequest("https://marktmorgen.com/api/store/affiliates/payout-batch?provider=paypal", { headers: { cookie } }));
    return { status: response.status, body: await response.text(), file: response.headers.get("x-payout-file") ?? "" };
  };
  const confirm = async (file: string) => {
    const body = JSON.stringify({ date: "2026-11-12", reference: "PayPal batch", file });
    const response = await POST(
      new NextRequest("https://marktmorgen.com/api/store/affiliates/payout-batch", { method: "POST", headers: { cookie, "content-type": "application/json", "content-length": String(body.length) }, body }),
    );
    const data = (await response.json()) as Record<string, unknown>;
    return [response.status, data.ok === true ? data.written : data.error];
  };
  const paid = async () => ((await real([["HVALS", payoutsKey]]))[0] as string[]).map((raw) => (JSON.parse(raw) as { cents: number }).cents);
  const kept = async () => ((await real([["HKEYS", files]]))[0] as string[]).length;
  /** Runs `first` just before the script goes to Redis; `answer`, when given, is what Redis then says, with nothing run. */
  const before = (script: string, first: () => Promise<unknown>, answer?: unknown) => {
    let landed = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (commands[0]?.[0] !== "EVAL" || commands[0][1] !== script) return real(commands);
      redis.pipeline = real;
      landed = true;
      await first();
      return answer === undefined ? real(commands) : [answer];
    }) as typeof redis.pipeline;
    return () => landed;
  };
  const none = async () => {};
  await real([["HSET", people, ANA, person(ANA, "ana"), BEA, person(BEA, "bea")], ["HSET", sales, "cs_1", sale("cs_1", ANA, 10_000)]]);

  part("What lands between the check and the writing: nothing is written, and the file waits");
  const file = (await download()).file;
  const byHand = JSON.stringify({ id: "abcdefabcdef", aff: ANA, cents: 3_000, currency: "usd", date: "2026-11-12", reference: "cash", at: Date.now() });
  let landed = before(WRITE_PAY_FILE, () => real([["HSET", payoutsKey, "abcdefabcdef", byHand]]));
  is("the same commission written down by hand: busy", [await confirm(file), landed()], [[409, "busy"], true]);
  is("only the one by hand is in the book, the file is kept", [await paid(), await kept()], [[3_000], 1]);
  is("asked again: out of date, never on top of it", [await confirm(file), await paid()], [[409, "stale"], [3_000]]);
  await real([["HDEL", payoutsKey, "abcdefabcdef"]]);
  landed = before(WRITE_PAY_FILE, () => real([["SET", lock, "another request"]]));
  is("the lock run out and taken by another: busy, nothing written", [await confirm(file), landed(), await paid(), await kept()], [[409, "busy"], true, [], 1]);
  await real([["DEL", lock]]);
  const roomKey = `nl:data:${store.sid}`;
  landed = before(WRITE_PAY_FILE, () => real([["HSET", erasing[0], erasing[1], String(Date.now())], ["DEL", roomKey]]));
  is("Was RED (Gemini 4 Neon on #6012): the store's erasure begun, its data room gone: refused, and neither made again", [(await confirm(file))[0] === 200, landed(), await paid(), (await real([["EXISTS", roomKey]]))[0]], [false, true, [], 0]);
  await real([["HDEL", ...erasing]]);

  part("An answer that is not known is said as such");
  for (const [what, answer] of [["none", null], ["a number", 1], ["a list that is not one of ours", [2, 9]], ["-1", -1], ["the room not read", [-1, 0]]] as [string, unknown][]) {
    landed = before(WRITE_PAY_FILE, none, answer);
    is(`${what}: an error, never written nor busy`, [await confirm(file), landed()], [[500, "server_error"], true]);
  }
  const slots = async () => JSON.stringify(await real([["HGETALL", `nl:data:${store.sid}`]]));
  const room = await slots();
  landed = before(WRITE_PAY_FILE, none, 3);
  is("changed as it was read: busy, and no room is taken for it", [await confirm(file), landed(), (await slots()) === room], [[409, "busy"], true, true]);
  const [raw] = await real([["HGET", files, file]]);
  // The money was sent, whatever the affiliate's record holds by now. "\\ud83d" is half an emoji, where a note was cut: Redis's cjson does not read it.
  const half = person(ANA, "ana").replace('"note":""', '"note":"\\ud83d"');
  for (const [what, record] of [["with half an emoji in its note", half], ["gone", null], ["not text of ours", "{"], ["with no address", JSON.stringify({ id: ANA, code: "ana" })], ["somebody else's", person(BEA, "bea")]] as [string, string | null][]) {
    await real([record === null ? ["HDEL", people, ANA] : ["HSET", people, ANA, record]]);
    is(`Was RED: an affiliate's record ${what}: the file is written down all the same, and used up`, [await confirm(file), await paid(), await kept()], [[200, 1], [3_000], 0]);
    await real([["DEL", payoutsKey], ["HSET", files, file, String(raw)]]);
  }
  await real([["HSET", people, ANA, person(ANA, "ana")]]);
  const again = (await download()).file;
  const { used } = (await dataUsed(store))!;
  const filler = contentRoomFor(store) - used - 64 - 60; // 64 for the slot itself; the 60 left are less than a payout takes
  await needDataBytes(store, "filler", filler);
  is("no room left in the store: said as full, nothing written, the file kept", [await confirm(again), await paid(), await kept()], [[409, "store_full"], [], 1]);
  await giveData(store, [{ slot: "filler", bytes: filler }]);
  is("control: nothing in the way, written", [await confirm(again), await paid(), await kept()], [[200, 1], [3_000], 0]);

  part("Files let go with the one written down: only those that pay some of the same people");
  await real([["HSET", sales, "cs_2", sale("cs_2", ANA, 10_000)]]);
  const ana = (await download()).file;
  await real([["HSET", people, ANA, person(ANA, "ana").replace("approved", "removed")], ["HSET", sales, "cs_3", sale("cs_3", BEA, 10_000)]]);
  const bea = (await download()).file;
  await real([["HSET", people, ANA, person(ANA, "ana")]]);
  const both = (await download()).file;
  is("three wait: Ana's, Bea's and both's", (await heldPayFiles(store))?.map((one) => [one.id, one.people]).sort(), [[ana, 1], [bea, 1], [both, 2]].sort());
  is("Ana's is written down: both's goes with it, Bea's stays", [await confirmPayFile(store, ana, { date: "2026-11-12", reference: "x" }), (await heldPayFiles(store))?.map((one) => one.id)], [{ ok: true, written: 1, others: 1 }, [bea]]);
  is("and Bea's can still be written down", await confirm(bea), [200, 1]);

  part("A file is kept only for the request that holds the lock, and only for a store that is live");
  await real([["HSET", sales, "cs_4", sale("cs_4", ANA, 10_000)]]);
  landed = before(KEEP_PAY_FILE, () => real([["SET", lock, "another request"]]));
  let got = await download();
  is("the lock lost: no file handed out, none kept", [got.status, got.file, landed(), await kept()], [409, "", true, 0]);
  await real([["DEL", lock]]);
  landed = before(KEEP_PAY_FILE, () => real([["HSET", erasing[0], erasing[1], String(Date.now())]]));
  got = await download();
  is("the erasure begun: no file handed out, and the files' key is not made again", [got.status, got.file, landed(), (await real([["EXISTS", files]]))[0]], [500, "", true, 0]);
  await real([["HDEL", ...erasing]]);
  const idKey = storeIdCommand(store.sid)[1];
  const [ref] = await real([["GET", idKey]]);
  landed = before(KEEP_PAY_FILE, () => real([["DEL", idKey]]));
  got = await download();
  is("the store gone: the same", [got.status, landed(), (await real([["EXISTS", files]]))[0]], [500, true, 0]);
  await real([["SET", idKey, String(ref)]]);
  is("control: handed out and kept", [(await download()).status, await kept()], [200, 1]);
  // A store from before ids is told by its record, which the in-memory store reads as Redis's cjson does.
  const early = (name: string) => redis.run(["EVAL", KEEP_PAY_FILE, 4, "early", ...erasing.slice(0, 1), files, lock, "field", (redis.run(["SET", "early", JSON.stringify({ name, statsId: "s1" })]), redis.run(["SET", lock, "mine"]), "s1"), "", "mine", "e".repeat(24), "text", 60]);
  is("its record with half an emoji in the name is not read, as on Redis; with a whole one, or those characters typed out, it is", [early("Rye \ud83d"), early("Rye \ud83c\udf5e"), early("Rye \\ud83d")], [-1, 1, 1]);
  await real([["DEL", lock, "early"], ["HDEL", files, "e".repeat(24)]]);

  part("As many affiliates as a program may have");
  const ids = Array.from({ length: MAX_AFFILIATES }, (_, i) => (i + 1).toString(16).padStart(12, "0"));
  await real([["DEL", people], ["DEL", sales], ["DEL", payoutsKey], ["DEL", files]]);
  for (let from = 0; from < ids.length; from += 100) {
    const some = ids.slice(from, from + 100);
    await real([["HSET", people, ...some.flatMap((id) => [id, person(id, `p${id}`)])], ["HSET", sales, ...some.flatMap((id) => [`cs_${id}`, sale(`cs_${id}`, id, 10_000)])]]);
  }
  const all = (await download()).file;
  // Every command sent and every one a script runs, the lock's own included.
  let sent = 0;
  const inside = redis.scriptCalls;
  redis.pipeline = (async (commands: Command[]) => {
    sent += commands.length;
    return real(commands);
  }) as typeof redis.pipeline;
  stripeAsked = 0;
  const whole = await confirmPayFile(store, all, { date: "2026-11-12", reference: "PayPal batch" });
  redis.pipeline = real;
  is("written down, every one", [whole, (await paid()).length], [{ ok: true, written: MAX_AFFILIATES, others: 0 }, MAX_AFFILIATES]);
  // What the in-memory store does not count: the room's own steps at their most, and the two of the lock let go.
  const commands = sent + redis.scriptCalls - inside + (takeDataCommands(1) - 1) + 2;
  const units = Number(/const PAY_FILE_UNITS = (\d+);/.exec(readFileSync("app/api/store/affiliates/payout-batch/route.ts", "utf8"))?.[1]);
  is(`in ${commands} commands, no more than the ${units} studio requests it takes cover, and nothing asked of Stripe`, [commands <= units * STUDIO_UNIT_COMMANDS, commands > STUDIO_UNIT_COMMANDS, stripeAsked], [true, true, 0]);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
