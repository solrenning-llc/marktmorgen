/**
 * A payout file whose affiliate's record is gone or does not read in Redis, and what the studio says and offers for the
 * files kept (#4479; Codex N1 on #3906 @fcfbff44c4, MEDIUM, money).
 *
 *   - A file pays Ana and Bea, and Bea's affiliate record is gone before it is written down: both are written, for both
 *     were paid, and the studio lists Bea's as a removed affiliate's. With her record back, she is not owed it again.
 *   - The note of an application, cut inside an emoji, leaves half of it in the record: the file is written down too.
 *   - An answer that did not arrive never reads as nothing written: the creator would pay the file again.
 *   - Files kept can be written down when nobody is owed anything, and while the book is not settled.
 *   - With more than one file waiting, none is picked for the creator, and while they are read again none can be sent.
 *
 * The real route, the real readBook and the real payout writer over the Redis stub; Stripe answered by a synthetic fetch.
 */
import { NextRequest } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AppRouterContext } from "next/dist/shared/lib/app-router-context.shared-runtime";
import { NO_AFFILIATES, parseAffiliateSetting } from "@/lib/affiliate-setting";
import { MAX_NOTE_LENGTH } from "@/lib/affiliates";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { claimHandle, ensureStatsId, ensureStoreId, setAffiliateSetting, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { GET, POST } from "@/app/api/store/affiliates/payout-batch/route";
import { AffiliateStudio, postBatch, writtenNote } from "@/components/affiliate-studio";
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

  await redis.pipeline([
    ["HSET", `nl:aff:${statsId}:people`, ANA, person(ANA, "ana")],
    ["HSET", `nl:aff:${statsId}:people`, BEA, person(BEA, "bea")],
    ["HSET", sales, "cs_ana1", sale("cs_ana1", ANA, 10_000)],
    ["HSET", sales, "cs_bea1", sale("cs_bea1", BEA, 10_000)],
  ]);
  const kept = async (id: string) => (await redis.pipeline([["HEXISTS", `nl:affpay:${statsId}`, id]]))[0];

  part("A file is written down whole, whatever the affiliates' records hold by then");
  const file = await download();
  is("the file pays Ana and Bea $30 each", [file.status, file.body.split(",30.00,USD,").length - 1], [200, 2]);
  await redis.pipeline([["HDEL", `nl:aff:${statsId}:people`, BEA]]);
  const whole = await confirm({ date: "2026-11-20", reference: "PayPal batch 7", file: file.file });
  is("Was RED: Bea's record gone: both written, and the file is used up", [whole.status, whole.data, await paidTo(), await kept(file.file)], [200, { ok: true, written: 2, others: 0 }, { [ANA]: 3_000, [BEA]: 3_000 }, 0]);
  const retry = await confirm({ date: "2026-11-20", reference: "PayPal batch 7", file: file.file });
  is("a retry writes nothing", [retry.status, retry.data.error, Object.keys(await paidTo()).length], [409, "file", 2]);
  // An application's note is cut at MAX_NOTE_LENGTH, which can fall inside an emoji (lib/affiliates.ts).
  const cut = JSON.stringify({ ...JSON.parse(person(BEA, "bea")), note: `${"x".repeat(MAX_NOTE_LENGTH - 1)}\u{1f600}`.slice(0, MAX_NOTE_LENGTH) });
  await redis.pipeline([["HSET", `nl:aff:${statsId}:people`, BEA, cut]]);
  is("her record back: neither is owed it again", [(await download()).status, cut.includes("\\ud83d")], [409, true]);
  await redis.pipeline([["HSET", sales, "cs_ana2", sale("cs_ana2", ANA, 10_000)], ["HSET", sales, "cs_bea2", sale("cs_bea2", BEA, 10_000)]]);
  const next = await download();
  is("half an emoji in her note: she is in the next file", [next.status, next.body.split(",30.00,USD,").length - 1], [200, 2]);
  const written = await confirm({ date: "2026-12-20", reference: "PayPal batch 8", file: next.file });
  is("Was RED: and it is written down whole", [written.status, written.data, await paidTo(), await kept(next.file)], [200, { ok: true, written: 2, others: 0 }, { [ANA]: 6_000, [BEA]: 6_000 }, 0]);

  part("What the studio says after a file is written down");
  is("whole: nothing more to say", writtenNote({ written: 2, others: 0 }), "");
  is("other files let go: not to be paid, and what to do with one already paid", writtenNote({ written: 1, others: 2 }), "2 other downloaded files paid some of the same people and were taken off the list. If you have not paid them, do not pay them: download a new file for what is still owed. If you also paid them, use Mark as paid to record everything they paid. If you picked the wrong file, undo the payouts just written down first.");

  part("An answer that did not arrive never reads as nothing written");
  const realFetch = globalThis.fetch;
  const sent: unknown[] = [];
  const answers = async (reply: () => Response) => {
    globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)));
      return reply();
    }) as typeof fetch;
    const got = await postBatch({ date: "2026-11-20", reference: "PayPal batch 9" }, { id: "f-usd" }, [{ id: "f-usd" }, { id: "f-eur" }]);
    return "error" in got ? got.error : got;
  };
  const json = (body: unknown, status: number) => () => new Response(JSON.stringify(body), { status });
  try {
    is("written", await answers(json({ ok: true, written: 2, others: 1 }, 200)), { ok: true, written: 2, others: 1 });
    is("the request names the chosen file, with the date and reference typed", sent[0], { date: "2026-11-20", reference: "PayPal batch 9", file: "f-usd", shown: ["f-usd", "f-eur"] });
    for (const [what, reply] of [
      ["no connection", () => { throw new TypeError("offline"); }],
      ["our error", json({ ok: false, error: "server_error" }, 500)],
      ["a page that is not an answer", () => new Response("<html>", { status: 502 })],
    ] as [string, () => Response][]) {
      const words = String(await answers(reply));
      is(`Was RED (GPT-6.1 Terra on #6012): ${what}: a file gone from the list is never said to be in the records`, [/are in your records/.test(words), /check each affiliate’s recorded payments/.test(words), /may not have been written down/.test(words)], [false, true, true]);
      is(`${what}: not confirmed, and not to be paid again`, [words.startsWith("We could not confirm that this file was written down. Do not pay it again."), /nothing was saved/.test(words)], [true, false]);
    }
    is("busy: nothing was saved", /nothing was saved/.test(String(await answers(json({ ok: false, error: "busy" }, 409)))), true);
    is("a full store has its own words", /store is full/.test(String(await answers(json({ ok: false, error: "store_full" }, 409)))), true);
  } finally {
    globalThis.fetch = realFetch;
  }

  part("Files kept can be written down whatever the book says now");
  const row = {
    affiliate: { id: ANA, email: "ana@example.com", code: "ana", status: "approved", appliedAt: 1, decidedAt: 2, note: "" },
    clicks: 1, sales: 1, earned: 3000, paid: 0, owed: 3000, waiting: 0, payable: 3000, held: 0, flags: [], paidClicks: 0, link: "https://example.com/?via=ana",
  };
  const held = { id: "a1".repeat(12), name: "2026-11-20-A1A1A1", currency: "usd", people: 1, cents: 3_000 };
  const studioWith = (props: Record<string, unknown>) =>
    renderToStaticMarkup(createElement(AppRouterContext.Provider, { value: {} as never }, createElement(AffiliateStudio, {
      handle: "rye", setting: parseAffiliateSetting({ enabled: true }), products: [], rows: [row] as never, lines: [], payouts: [],
      refundsChecked: true, invoicesChecked: true, today: "2026-11-20", pendingPayoutsChecked: true, payFiles: [held], ...props,
    } as never)));
  const gone = { id: "abcdefabcdef", aff: BEA, cents: 3_000, currency: "usd", date: "2026-11-20", reference: "PayPal batch 7", at: 1 };
  is("a payout whose affiliate is gone is listed", />A removed affiliate<.*PayPal batch 7.*\$30/.test(studioWith({ payouts: [gone] })), true);
  const offers = (html: string) => [html.includes("PayPal Payouts file"), html.includes("I have paid a file")];
  is("somebody owed: a file to download and one to write down", offers(studioWith({})), [true, true]);
  is("nobody owed now, a file waiting: it can still be written down", offers(studioWith({ rows: [{ ...row, owed: 0, payable: 0 }] })), [false, true]);
  is("Stripe not read whole, a file waiting: the same", offers(studioWith({ refundsChecked: false })), [false, true]);
  is("the files could not be read: the place to write one down stays", offers(studioWith({ rows: [{ ...row, owed: 0, payable: 0 }], payFiles: null })), [false, true]);
  is("nobody owed and no file: neither", offers(studioWith({ rows: [{ ...row, owed: 0, payable: 0 }], payFiles: [] })), [false, false]);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
