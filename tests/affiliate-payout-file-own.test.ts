/**
 * A downloaded payout file has an id of its own and thirty days of its own (#4479; lib/affiliate-payouts.ts
 * keepPayFile). A payout is written once for each file and affiliate, so a file for the same amounts earned again
 * must never take the id of one already written down: the creator would pay it and the book would go on owing it.
 * And a later download never gives an earlier file more time.
 * The real routes and payout writer over the Redis stub; Stripe answered by a synthetic fetch.
 */
import { NextRequest } from "next/server";
import { PAY_FILE_SECONDS, heldPayFiles, payoutIdForFileLine } from "@/lib/affiliate-payouts";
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
    return { status: response.status, body: await response.text(), file: response.headers.get("x-payout-file") ?? "" };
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

  part("The same amount earned again is written down as a new payout");
  // Its line went in the book, the files could not be let go after it, and Ana then earned the same amount again.
  const id = payoutIdForFileLine(before.file, ANA);
  await redis.pipeline([
    ["HSET", payoutsKey, id, JSON.stringify({ id, aff: ANA, cents: 3_000, currency: "usd", date, reference: "x", at: Date.now() })],
    ["HSET", sales, "cs_2", sale("cs_2", ANA, 10_000)],
  ]);
  await new Promise((resolve) => setTimeout(resolve, 5));
  const same = await download();
  is("the same amount, another id", [same.body.includes(",30.00,USD,"), same.file !== before.file], [true, true]);
  const written = await confirm({ date, reference: "x", file: same.file });
  is("written now, $60 in all, nothing owed", [written.data.written, await paidTo(), written.data.left], [1, { [ANA]: 6_000 }, 0]);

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
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
