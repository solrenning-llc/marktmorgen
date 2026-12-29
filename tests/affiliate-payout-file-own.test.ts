/**
 * A downloaded payout file has an id of its own and thirty days of its own (#4479; lib/affiliate-payouts.ts
 * keepPayFile), with a day and a code that end its own name. The same balance downloaded again is one file waiting, and the same
 * amounts earned again are a new file: a retry of the one written down must never be taken for it.
 * And a later download never gives an earlier file more time.
 * The real routes and payout writer over the Redis stub; Stripe answered by a synthetic fetch.
 */
import crypto from "node:crypto";
import { NextRequest } from "next/server";
import { filePayouts } from "@/lib/affiliates";
import { MAX_BATCH_ROWS, heldPayFiles, keepPayFile, parsePayFile, PAY_FILE_SECONDS } from "@/lib/affiliate-payouts";
import { confirmPayFile, keepPayFileLocked } from "@/lib/paypal-payouts";
import { NO_AFFILIATES } from "@/lib/affiliate-setting";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, ensureStatsId, ensureStoreId, setAffiliateSetting, setCurrency, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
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

  part("No two files that wait have a name with the same code");
  const { randomBytes } = crypto;
  const asked: string[] = [];
  crypto.randomBytes = ((size: number) => {
    const made = size === 12 && !asked.length ? Buffer.from(fifth.file, "hex").fill(9, 3) : randomBytes(size);
    if (size === 12) asked.push(made.toString("hex"));
    return made;
  }) as typeof crypto.randomBytes;
  await redis.pipeline([["HSET", sales, "cs_8", sale("cs_8", ANA, 10_000)]]);
  const sixth = await download();
  crypto.randomBytes = randomBytes;
  is("the first id drawn would name it as one that waits: another is drawn", [asked[0].slice(0, 6) === fifth.file.slice(0, 6), asked[1] === sixth.file, sixth.name === fifth.name], [true, true, false]);

  part("A file keeps the currency it was paid in, whatever the store charges in since");
  await redis.pipeline([["DEL", files], ["DEL", payoutsKey]]);
  const thirty = [{ affiliate: { id: ANA }, cents: 3_000 }] as Parameters<typeof keepPayFileLocked>[1];
  const dollars = await keepPayFileLocked(store, thirty, Date.now(), []);
  is("the store now charges in euros", (await setCurrency(OWNER, "eur")).ok, true);
  const inEuros = (await storeForEmail(OWNER))!;
  const euros = await keepPayFileLocked(inEuros, thirty, Date.now(), []);
  is("30 euros is not the 30 dollars waiting: both wait", (await heldPayFiles(inEuros))?.map((one) => [one.id, one.currency]).sort(), [[dollars.id, "usd"], [euros.id, "eur"]].sort());
  await confirmPayFile(inEuros, dollars.id, { date, reference: "x" });
  is("the file in dollars is written down in dollars", ((await redis.pipeline([["HVALS", payoutsKey]]))[0] as string[]).map((raw) => (JSON.parse(raw) as { cents: number; currency: string }).currency), ["usd"]);

  part("A kept file in any other shape is no payout file");
  const whole = { at: NOW * 1000, readAt: NOW * 1000 - 5, currency: "usd", paid: 0, lines: [{ a: ANA, c: 3_000 }] };
  const many = (count: number) => Array.from({ length: count }, (_, i) => ({ a: i.toString(16).padStart(12, "0"), c: 1 }));
  const reads = (change: Record<string, unknown>) => parsePayFile(JSON.stringify({ ...whole, ...change }));
  is("(control) whole, it reads, with one line or as many as a file may have", [reads({}), reads({ lines: many(MAX_BATCH_ROWS) })?.lines.length], [whole, MAX_BATCH_ROWS]);
  for (const change of [
    { at: 0 }, { at: undefined }, { at: String(whole.at) }, { readAt: 0 }, { readAt: 1.5 }, { readAt: whole.at + 1 }, { paid: -1 }, { paid: "0" },
    { currency: undefined }, { currency: ["usd"] }, { currency: "USD" }, { currency: "us" }, { currency: "usd " },
    { lines: undefined }, { lines: [] }, { lines: { length: 1, 0: whole.lines[0] } }, { lines: [null] }, { lines: [{ a: [ANA], c: 1 }] }, { lines: [{ a: "ana", c: 1 }] },
    { lines: [{ a: ANA, c: 0 }] }, { lines: [{ a: ANA, c: "3000" }] },
  ]) is(JSON.stringify(change, (_, value: unknown) => (value === undefined ? "(none)" : value)), reads(change), null);
  is("more lines than a file may have", reads({ lines: many(MAX_BATCH_ROWS + 1) }), null);
  is("and a text that is not one", ["", "{", "null", "7"].map((raw) => parsePayFile(raw)), [null, null, null, null]);

  part("Files that cannot be read are never taken for none");
  const pipeline = redis.pipeline;
  const id = "c".repeat(24);
  for (const [what, reply, listed] of [
    ["(control) one file", [[id, JSON.stringify(whole)]], [id]],
    ["a field that is not a file's id", [["c".repeat(23), JSON.stringify(whole)]], []],
    ["no reply", [], null], ["a reply that is not a list", ["OK"], null], ["a field with no value", [[id]], null],
  ] as [string, unknown[], string[] | null][]) {
    redis.pipeline = (async (commands) => (commands[0][0] === "HGETALL" && commands[0][1] === files ? reply : pipeline.call(redis, commands))) as typeof redis.pipeline;
    const said = console.error;
    console.error = () => {};
    const got = await heldPayFiles(store);
    console.error = said;
    redis.pipeline = pipeline;
    is(what, got && got.map((one) => one.id), listed);
  }

  part("A file is never kept with a time that is not known, nor for a store with no book of its own");
  const refused = async (work: () => Promise<unknown>) => work().then(() => "kept", (error: unknown) => (error as Error).message);
  const held = { key: "nl:pp:test:lock", token: "token" } as never;
  for (const [readAt, now] of [[0, 5], [5, 0], [6, 5], [Number.NaN, 5], [5, Number.NaN]]) is(`read at ${readAt}, made at ${now}`, await refused(() => keepPayFile(store, held, [], readAt, 0, now)), "a payout file needs a known book read time");
  const nobody = { ...store, statsId: "" } as unknown as typeof store;
  is("not kept", await refused(() => keepPayFile(nobody, held, [], 1, 0, 2)), "a payout file needs a store that can be told from another");
  is("nor listed, nor written down", [await heldPayFiles(nobody), await refused(() => keepPayFileLocked(nobody, [], 1, [])), await refused(() => confirmPayFile(nobody, id, { date: "2026-11-12", reference: "" }))], [[], "Payout records are unavailable", "Payout records are unavailable"]);
  let threw = "";
  try {
    filePayouts(nobody, []);
  } catch (error) {
    threw = (error as Error).message;
  }
  is("nor given lines to write", threw, "a payout file needs a store that can be told from another");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
