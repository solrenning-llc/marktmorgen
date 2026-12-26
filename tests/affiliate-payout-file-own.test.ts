/**
 * A downloaded payout file has an id of its own and thirty days of its own (#4479; lib/affiliate-payouts.ts
 * keepPayFile), with a day and a code that end its own name. The same balance downloaded again is one file waiting, and the same
 * amounts earned again are a new file: a retry of the one written down must never be taken for it.
 * And a later download never gives an earlier file more time.
 * The real routes and payout writer over the Redis stub; Stripe answered by a synthetic fetch.
 */
import { NextRequest } from "next/server";
import { heldPayFiles, parsePayFile, PAY_FILE_SECONDS } from "@/lib/affiliate-payouts";
import { NO_AFFILIATES } from "@/lib/affiliate-setting";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, ensureStatsId, ensureStoreId, setAffiliateSetting, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { GET, POST } from "@/app/api/store/affiliates/payout-batch/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_payout_file_confirm_only";

const OWNER = "baker@example.com";
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const ANA = "aaaaaaaaaaaa";

globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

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
  const session = await openSession(OWNER);
  const cookie = `${SESSION_COOKIE}=${session}`;
  const sales = `nl:aff:${statsId}:sales`;
  const payoutsKey = `nl:aff:${statsId}:payouts`;

  const download = async () => {
    const response = await GET(new NextRequest("https://marktmorgen.com/api/store/affiliates/payout-batch?provider=paypal", { headers: { cookie } }));
    return { status: response.status, body: await response.text(), file: response.headers.get("x-payout-file") ?? "", name: /filename="([^"]+)"/.exec(response.headers.get("content-disposition") ?? "")?.[1] ?? "" };
  };
  const confirm = async (payload: Record<string, unknown>) => {
    const body = JSON.stringify(payload);
    const response = await POST(
      new NextRequest("https://marktmorgen.com/api/store/affiliates/payout-batch", {
        method: "POST",
        headers: { cookie, "content-type": "application/json", "content-length": String(body.length) },
        body,
      }),
    );
    return { status: response.status, data: (await response.json()) as Record<string, unknown> };
  };
  const paidTo = async () => {
    const flat = (await redis.pipeline([["HGETALL", payoutsKey]]))[0] as string[] | null;
    const paid: Record<string, number> = {};
    for (let i = 1; i < (flat ?? []).length; i += 2) {
      const payout = JSON.parse(flat![i]) as { aff: string; cents: number };
      paid[payout.aff] = (paid[payout.aff] ?? 0) + payout.cents;
    }
    return paid;
  };
  const files = `nl:affpay:${statsId}`;
  const waiting = async () => (await heldPayFiles(store))?.map((one) => one.id);
  /** Moves a kept file's download back in time, as if that long had gone by. */
  const age = async (id: string, ms: number) => {
    const kept = JSON.parse(String((await redis.pipeline([["HGET", files, id]]))[0])) as { at: number; readAt: number };
    await redis.pipeline([["HSET", files, id, JSON.stringify({ ...kept, at: kept.at - ms, readAt: kept.readAt - ms })]]);
  };
  const date = "2026-11-12";
  await redis.pipeline([
    ["HSET", `nl:aff:${statsId}:people`, ANA, person(ANA, "ana")],
    ["HSET", sales, "cs_1", sale("cs_1", ANA, 10_000)],
  ]);

  part("The same balance downloaded twice is one file waiting, the last");
  const first = await download();
  const before = await download();
  is("both pay Ana $30, each under an id of its own", [first.body.includes(",30.00,USD,"), before.body.includes(",30.00,USD,"), before.file !== first.file], [true, true, true]);
  is("one waits, the last", await waiting(), [before.file]);

  const listed = (await heldPayFiles(store))?.[0];
  is("it is listed as the name of the file downloaded ends: its day and a code of its own", [/^\d{4}-\d\d-\d\d-[0-9A-F]{6}$/.test(listed?.name ?? ""), before.name === `paypal-payouts-rye-${listed?.name}.csv`, first.name === before.name], [true, true, false]);

  const line = { a: ANA, c: 3_000 };
  const text = (lines: object[]) => JSON.stringify({ at: 2, readAt: 1, currency: "usd", paid: 0, lines });
  is("a text that names an affiliate twice is no payout file; once, it is", [parsePayFile(text([line, line])), parsePayFile(text([line]))?.lines], [null, [line]]);

  part("The same amount earned again is a new file, and the old one is never taken for it");
  is("written down", (await confirm({ date, reference: "x", file: before.file })).data.written, 1);
  await redis.pipeline([["HSET", sales, "cs_2", sale("cs_2", ANA, 10_000)]]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const same = await download();
  is("the same amount, another id", [same.body.includes(",30.00,USD,"), same.file !== before.file], [true, true]);
  const retried = await confirm({ date, reference: "x", file: before.file });
  is("the first file again: refused, nothing written", [retried.status, retried.data.error, await paidTo()], [409, "file", { [ANA]: 3_000 }]);
  const written = await confirm({ date, reference: "x", file: same.file });
  is("the new one: written, $60 in all", [written.data.written, await paidTo()], [1, { [ANA]: 6_000 }]);

  part("A file runs out thirty days after its own download, whatever was downloaded since");
  const month = PAY_FILE_SECONDS * 1000;
  await redis.pipeline([["HSET", sales, "cs_3", sale("cs_3", ANA, 10_000)]]);
  const old = await download();
  await age(old.file, month - 60_000);
  await redis.pipeline([["HSET", sales, "cs_4", sale("cs_4", ANA, 10_000)]]);
  const second = await download();
  is("a minute before, both wait", await waiting(), [second.file, old.file]);
  await age(old.file, 60_000);
  is("then only the second", await waiting(), [second.file]);
  const late = await confirm({ date, reference: "x", file: old.file });
  is("the first is refused, nothing written", [late.status, late.data.error, await paidTo()], [409, "file", { [ANA]: 6_000 }]);
  await redis.pipeline([["HSET", sales, "cs_5", sale("cs_5", ANA, 10_000)]]);
  const third = await download();
  is("the next download lets it go", ((await redis.pipeline([["HKEYS", files]]))[0] as string[]).sort(), [second.file, third.file].sort());

  part("At most three wait, and the oldest is let go first");
  await age(second.file, 2_000);
  await age(third.file, 1_000);
  await redis.pipeline([["HSET", sales, "cs_6", sale("cs_6", ANA, 10_000)]]);
  const fourth = await download();
  is("three wait", await waiting(), [fourth.file, third.file, second.file]);
  await age(fourth.file, 500);
  await redis.pipeline([["HSET", sales, "cs_7", sale("cs_7", ANA, 10_000)]]);
  const fifth = await download();
  is("a fourth takes the place of the oldest", await waiting(), [fifth.file, fourth.file, third.file]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
