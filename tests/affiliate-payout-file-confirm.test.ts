/**
 * "Mark as paid" for a downloaded payout file (app/api/store/affiliates/payout-batch, POST) writes down exactly
 * what that file paid, never what the book says is owed at the moment of the confirmation (#4479).
 *
 * The scenario that lost money: the file paid Ana $30; before the creator confirmed, new sales came in for Ana and
 * Bea; the confirmation wrote $105 as paid, so the $75 nobody sent was never owed again. Checked on the real route,
 * the real readBook and the real payout writer over the Redis stub, Stripe answered by a synthetic fetch:
 *
 *   - the file's own lines are kept when it is handed out, under an id the answer names (X-Payout-File);
 *   - confirming that file writes $30 for Ana and nothing for Bea; the $75 stays owed;
 *   - confirming it twice, one after the other or at the same instant, writes it once;
 *   - an unknown, missing or expired file writes nothing and says so;
 *   - while the automatic PayPal payout holds the store's payout lock, nothing is written;
 *   - a file superseded by a later one already written down (every file is a snapshot of the whole balance) is
 *     refused, never written on top of it (review of #3906, Claude 1, MEDIUM 2);
 *   - a file that overlaps a PayPal payment on its way, or a payout written after it was downloaded, is refused.
 * What one step writes, and what stops it, is in tests/affiliate-payout-file-one-step.test.ts.
 */
import { NextRequest } from "next/server";
import { readBook } from "@/lib/affiliates";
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
const BEA = "bbbbbbbbbbbb";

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
  const owed = async () => Object.fromEntries((await readBook(store)).rows.map((row) => [row.affiliate.id, row.owed]));

  await redis.pipeline([
    ["HSET", `nl:aff:${statsId}:people`, ANA, person(ANA, "ana")],
    ["HSET", `nl:aff:${statsId}:people`, BEA, person(BEA, "bea")],
    ["HSET", sales, "cs_ana1", sale("cs_ana1", ANA, 10_000)],
  ]);

  part("The file is handed out with its own id");
  const file = await download();
  is("the file is handed out", file.status, 200);
  is("it pays Ana $30", file.body.includes(",30.00,USD,"), true);
  is("it names its own id", /^[0-9a-f]{24}$/.test(file.file), true);

  part("New sales before the confirmation stay owed");
  await redis.pipeline([
    ["HSET", sales, "cs_ana2", sale("cs_ana2", ANA, 15_000)],
    ["HSET", sales, "cs_bea1", sale("cs_bea1", BEA, 10_000)],
  ]);
  is("the book now owes $105 in all", await owed(), { [ANA]: 7_500, [BEA]: 3_000 });

  part("Refused without a file it can match");
  is("no file named: refused", (await confirm({ date: "2026-11-12", reference: "PayPal batch 1" })).status, 409);
  is("an unknown file: refused", (await confirm({ date: "2026-11-12", reference: "PayPal batch 1", file: "f".repeat(24) })).status, 409);
  is("nothing is written for either", await paidTo(), {});

  part("Refused while the automatic PayPal payout holds the lock");
  await redis.pipeline([["SET", `nl:pp:${statsId}:lock`, "someone-else", "EX", 120]]);
  const busy = await confirm({ date: "2026-11-12", reference: "PayPal batch 1", file: file.file });
  is("busy, nothing written", [busy.status, busy.data.error, await paidTo()], [409, "busy", {}]);
  await redis.pipeline([["DEL", `nl:pp:${statsId}:lock`]]);

  part("Exactly what the file paid");
  const [first, second] = await Promise.all([
    confirm({ date: "2026-11-12", reference: "PayPal batch 1", file: file.file }),
    confirm({ date: "2026-11-12", reference: "PayPal batch 1", file: file.file }),
  ]);
  is("one of two clicks at once writes it", [first.data.ok, second.data.ok].filter(Boolean).length, 1);
  is("$30 for Ana, nothing for Bea", await paidTo(), { [ANA]: 3_000 });
  is("the $75 nobody sent is still owed", await owed(), { [ANA]: 4_500, [BEA]: 3_000 });
  const winner = first.data.ok ? first.data : second.data;
  is("the answer says what was written, whole", [winner.written, winner.others], [1, 0]);

  part("Confirmed again later: written once");
  const again = await confirm({ date: "2026-11-12", reference: "PayPal batch 1", file: file.file });
  is("the file is used up", [again.status, again.data.error], [409, "file"]);
  is("still $30 for Ana", await paidTo(), { [ANA]: 3_000 });

  part("The next file pays what is owed now");
  const next = await download();
  is("Ana's $45 and Bea's $30", [next.body.includes(",45.00,USD,"), next.body.includes(",30.00,USD,")], [true, true]);
  is("a new id", next.file !== file.file && /^[0-9a-f]{24}$/.test(next.file), true);
  await redis.pipeline([["DEL", `nl:affpay:${statsId}`]]);
  is("an expired file: refused", [(await confirm({ date: "2026-11-12", reference: "x", file: next.file })).status, await paidTo()], [409, { [ANA]: 3_000 }]);

  part("A file superseded by a later one is never written down on top of it");
  const f1 = await download();
  is("f1 pays Ana $45 and Bea $30", [f1.body.includes(",45.00,USD,"), f1.body.includes(",30.00,USD,")], [true, true]);
  await redis.pipeline([["HSET", sales, "cs_ana3", sale("cs_ana3", ANA, 10_000)]]);
  const f2 = await download();
  is("f2 pays Ana $75, f1's $45 included", f2.body.includes(",75.00,USD,"), true);
  const paidF2 = await confirm({ date: "2026-11-12", reference: "PayPal batch 2", file: f2.file });
  is("f2 is written down, and f1 is let go with it", [paidF2.status, paidF2.data.written, paidF2.data.others], [200, 2, 1]);
  is("nobody is owed anything", await owed(), { [ANA]: 0, [BEA]: 0 });
  const paidF1 = await confirm({ date: "2026-11-12", reference: "PayPal batch 1b", file: f1.file });
  is("f1 is refused afterward", [paidF1.status, paidF1.data.ok], [409, false]);
  is("and Ana is never paid twice", [await paidTo(), await owed()], [{ [ANA]: 10_500, [BEA]: 3_000 }, { [ANA]: 0, [BEA]: 0 }]);

  part("A file overlapping a PayPal payment on its way is refused");
  await redis.pipeline([["HSET", sales, "cs_bea2", sale("cs_bea2", BEA, 10_000)]]);
  const f3 = await download();
  is("f3 pays Bea $30", f3.body.includes(",30.00,USD,"), true);
  await redis.pipeline([["HSET", `nl:pp:open:${statsId}`, "?nl-test-batch", JSON.stringify({ at: Date.now(), currency: "usd", lines: [{ a: BEA, c: 3_000 }] })]]);
  const overlap = await confirm({ date: "2026-11-12", reference: "x", file: f3.file });
  is("refused as out of date, nothing written", [overlap.status, overlap.data.error, (await paidTo())[BEA]], [409, "stale", 3_000]);
  await redis.pipeline([["DEL", `nl:pp:open:${statsId}`]]);

  part("A file overlapping a payout written by hand after it was downloaded is refused");
  const f4 = await download();
  await redis.pipeline([["HSET", payoutsKey, "abcdefabcdef", JSON.stringify({ id: "abcdefabcdef", aff: BEA, cents: 3_000, currency: "usd", date: "2026-11-12", reference: "cash", at: Date.now() + 1_000 })]]);
  const byHand = await confirm({ date: "2026-11-12", reference: "x", file: f4.file });
  is("refused as out of date, nothing written", [byHand.status, byHand.data.error, (await paidTo())[BEA]], [409, "stale", 6_000]);
  part("A payout row the book cannot read stops the confirmation");
  await redis.pipeline([["HSET", sales, "cs_ana4", sale("cs_ana4", ANA, 10_000)]]);
  const f5 = await download();
  is("the file pays Ana thirty dollars", [f5.status, f5.body.includes(",30.00,USD,")], [200, true]);
  const paidBefore = await paidTo();
  await redis.pipeline([["HSET", payoutsKey, "edededededed", JSON.stringify({
    id: "edededededed", aff: ANA, cents: "3000", currency: "usd", date: "2026-11-12", at: Date.now() + 1_000,
  })]]);
  const unread = await confirm({ date: "2026-11-12", reference: "x", file: f5.file });
  is("no payout is recorded on an unread book", [unread.status, unread.data.error], [500, "server_error"]);
  await redis.pipeline([["HDEL", payoutsKey, "edededededed"]]);
  is("the existing recorded amounts are unchanged", await paidTo(), paidBefore);
  is("the file remains available once the book can be checked", (await confirm({ date: "2026-11-12", reference: "x", file: f5.file })).status, 200);

  // Codex L on #3906 @7c02e69d1d (MEDIUM, money): another payout made at the exact millisecond the file's book was read
  // overlaps that balance, and strict ">" let the confirmation write the file's line on top of it.
  part("A file overlapping a payout made at the very millisecond its book was read is refused");
  // The payout written by hand above is dated a second ahead; it is moved to the past, its amount unchanged, so only the
  // payout at the same millisecond can make this file stale.
  await redis.pipeline([["HSET", payoutsKey, "abcdefabcdef", JSON.stringify({ id: "abcdefabcdef", aff: BEA, cents: 3_000, currency: "usd", date: "2026-11-12", reference: "cash", at: 1 })]]);
  await redis.pipeline([["HSET", sales, "cs_bea3", sale("cs_bea3", BEA, 10_000)]]);
  const f6 = await download();
  is("f6 pays Bea thirty dollars", [f6.status, f6.body.includes(",30.00,USD,")], [200, true]);
  const readAt = (JSON.parse(String((await redis.pipeline([["HGET", `nl:affpay:${statsId}`, f6.file]]))[0])) as { readAt: number }).readAt;
  await redis.pipeline([["HSET", payoutsKey, "fafafafafafa", JSON.stringify({ id: "fafafafafafa", aff: BEA, cents: 3_000, currency: "usd", date: "2026-11-12", reference: "cash", at: readAt })]]);
  const paidSame = await paidTo();
  const sameMs = await confirm({ date: "2026-11-12", reference: "x", file: f6.file });
  is("refused as out of date, nothing written", [sameMs.status, sameMs.data.error, await paidTo()], [409, "stale", paidSame]);
  // As many payouts as the book had, but one of them is new: an older one was undone meanwhile.
  const [older] = await redis.pipeline([["HGET", payoutsKey, "abcdefabcdef"]]);
  await redis.pipeline([["HDEL", payoutsKey, "abcdefabcdef"]]);
  is("the same with an older payout undone meanwhile", (await confirm({ date: "2026-11-12", reference: "x", file: f6.file })).data.error, "stale");
  await redis.pipeline([["HSET", payoutsKey, "abcdefabcdef", String(older)]]);
  is("the file is kept, not used up", (await redis.pipeline([["HEXISTS", `nl:affpay:${statsId}`, f6.file]]))[0], 1);
  await redis.pipeline([["HDEL", payoutsKey, "fafafafafafa"]]);
  is("control: without that payout the same file is written down", (await confirm({ date: "2026-11-12", reference: "x", file: f6.file })).status, 200);
  const paidBeforeReadRace = (await paidTo())[BEA] ?? 0;
  part("A payout between the book read and keeping its file: no file is handed out");
  await redis.pipeline([["HSET", sales, "cs_bea4", sale("cs_bea4", BEA, 10_000)]]);
  const kept = async () => (await redis.pipeline([["HKEYS", `nl:affpay:${statsId}`]]))[0];
  const keptBefore = await kept();
  const pipelineBeforeReadRace = redis.pipeline;
  const actualNow = Date.now;
  let clock = actualNow() + 100_000;
  let payoutLanded = false;
  Date.now = () => clock;
  try {
    redis.pipeline = async (commands) => {
      const reply = await pipelineBeforeReadRace(commands);
      if (!payoutLanded && commands.length === 7 && commands.some((c) => c[0] === "HGETALL" && c[1] === payoutsKey)) {
        payoutLanded = true;
        // The book's reply was read first; this payout lands before the file takes its lock and timestamp.
        clock += 10;
        await pipelineBeforeReadRace([["HSET", payoutsKey, "abababababab", JSON.stringify({
          id: "abababababab", aff: BEA, cents: 3_000, currency: "usd",
          date: "2026-11-12", reference: "cash between read and keep", at: clock,
        })]]);
        clock += 10;
      }
      return reply;
    };
    const racedFile = await download();
    redis.pipeline = pipelineBeforeReadRace;
    is("the payout landed after the book was read: refused, no address in the answer", [payoutLanded, racedFile.status, racedFile.body.includes("@")], [true, 409, false]);
    is("and nothing is kept nor recorded a second time", [racedFile.file, await kept(), (await paidTo())[BEA]], ["", keptBefore, paidBeforeReadRace + 3_000]);
    const now = await download();
    is("control: asked again, the file pays only what is owed after it", now.status, 409);
    const legacy: Record<string, unknown> = { at: Date.now(), currency: "usd", paid: 0, lines: [{ a: BEA, c: 3_000 }] };
    const legacyId = "edededededededededededed";
    await redis.pipeline([["HSET", `nl:affpay:${statsId}`, legacyId, JSON.stringify(legacy)]]);
    const paidBeforeLegacy = await paidTo();
    const oldFile = await confirm({ date: "2026-11-12", reference: "old file without read proof", file: legacyId });
    is("an old file without the book-read proof is refused without recording another payout",
      [oldFile.status, oldFile.data.error, await paidTo()], [409, "file", paidBeforeLegacy]);
    const badReadTimes: unknown[] = [null, "1", 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number(legacy.at) + 1];
    const unreadable: unknown[] = [];
    for (const readAt of badReadTimes) {
      await redis.pipeline([["HSET", `nl:affpay:${statsId}`, legacyId, JSON.stringify({ ...legacy, readAt })]]);
      const invalid = await confirm({ date: "2026-11-12", reference: "invalid read proof", file: legacyId });
      unreadable.push([invalid.status, invalid.data.error]);
    }
    is("malformed or reversed book-read times never authorize a payout",
      unreadable, badReadTimes.map(() => [409, "file"]));
    const badCounts: unknown[] = [undefined, null, "0", -1, 0.5];
    const uncounted: unknown[] = [];
    for (const paid of badCounts) {
      await redis.pipeline([["HSET", `nl:affpay:${statsId}`, legacyId, JSON.stringify({ ...legacy, readAt: 1, paid })]]);
      uncounted.push((await confirm({ date: "2026-11-12", reference: "invalid count", file: legacyId })).data.error);
    }
    is("nor does a file that does not say how many payouts its people had", uncounted, badCounts.map(() => "file"));
    await redis.pipeline([["HDEL", `nl:affpay:${statsId}`, legacyId]]);
  } finally {
    redis.pipeline = pipelineBeforeReadRace;
    Date.now = actualNow;
  }

  part("A payout by hand is dated before it is written: one that lands after the book was read is still seen");
  // Every payout so far is put in the past, and Bea is owed $30 more. This minute's requests are counted again.
  const past = async () => {
    for (const key of redis.keys()) if (key.startsWith("nl:rl:")) await redis.pipeline([["DEL", key]]);
    const flat = (await redis.pipeline([["HGETALL", payoutsKey]]))[0] as string[];
    for (let i = 0; i < flat.length; i += 2) await redis.pipeline([["HSET", payoutsKey, flat[i], JSON.stringify({ ...(JSON.parse(flat[i + 1]) as object), at: 1 })]]);
  };
  await past();
  await redis.pipeline([["DEL", `nl:affpay:${statsId}`], ["HSET", sales, "cs_bea5", sale("cs_bea5", BEA, 10_000)]]);
  const slow = (id: string) => redis.pipeline([["HSET", payoutsKey, id, JSON.stringify({ id, aff: BEA, cents: 3_000, currency: "usd", date: "2026-11-12", reference: "cash", at: Date.now() - 5_000 })]]);
  const plain = redis.pipeline;
  let landed = false;
  redis.pipeline = async (commands) => {
    const reply = await plain(commands);
    if (!landed && commands.length === 7 && commands.some((c) => c[0] === "HGETALL" && c[1] === payoutsKey)) {
      landed = true;
      redis.pipeline = plain;
      await slow("acacacacacac");
    }
    return reply;
  };
  const crossed = await download();
  redis.pipeline = plain;
  is("before the file is kept: none is handed out", [landed, crossed.status, await kept()], [true, 409, []]);
  await redis.pipeline([["HDEL", payoutsKey, "acacacacacac"]]);
  const f7 = await download();
  is("control: without it the file pays Bea $30", [f7.status, f7.body.includes(",30.00,USD,")], [200, true]);
  await slow("acacacacacac");
  const crossedPaid = await paidTo();
  const after = await confirm({ date: "2026-11-12", reference: "x", file: f7.file });
  is("after it was kept: refused as out of date, nothing written", [after.status, after.data.error, await paidTo()], [409, "stale", crossedPaid]);
  await redis.pipeline([["HDEL", payoutsKey, "acacacacacac"]]);

  part("A file downloaded after the list was made: the creator is asked which one they paid");
  await redis.pipeline([["HSET", sales, "cs_bea6", sale("cs_bea6", BEA, 10_000)]]);
  const f8 = await download();
  is("f8 pays Bea both", f8.body.includes(",60.00,USD,"), true);
  const unseen = await confirm({ date: "2026-11-12", reference: "x", file: f7.file, shown: [f7.file] });
  is("f7, from a list without f8: nothing written, both stay", [unseen.status, unseen.data.error, await paidTo(), ((await kept()) as string[]).length], [409, "newer", { ...crossedPaid, [BEA]: crossedPaid[BEA] - 3_000 }, 2]);
  is("the same with no list said", (await confirm({ date: "2026-11-12", reference: "x", file: f7.file })).data.error, "newer");
  const seen = await confirm({ date: "2026-11-12", reference: "x", file: f7.file, shown: [f8.file, f7.file] });
  is("from a list with both: written down, and f8 let go", [seen.status, seen.data.written, seen.data.others], [200, 1, 1]);
  await past();
  const f9 = await download();
  await redis.pipeline([["HSET", sales, "cs_bea7", sale("cs_bea7", BEA, 10_000)]]);
  const f10 = await download();
  is("the newer one, from a list without the older: written down", [f9.status, (await confirm({ date: "2026-11-12", reference: "x", file: f10.file, shown: [f10.file] })).status], [200, 200]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
