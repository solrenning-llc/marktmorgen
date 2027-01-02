/**
 * "I have paid this batch" writes down the file that was paid, never what the book owes when it is pressed (#4479,
 * Codex X8, money): somebody who earned after the download was written down as paid for money nobody sent.
 * The real routes, over the in-memory Redis; Stripe is a stand-in with no refund; synthetic affiliates.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { GET, POST } from "@/app/api/store/affiliates/payout-batch/route";
import { NO_AFFILIATES } from "@/lib/affiliate-setting";
import { addPayout, readBook } from "@/lib/affiliates";
import { batchFile, owedLines, readPaidFile, recordBatch } from "@/lib/affiliate-payouts";
import { openSession, SESSION_COOKIE } from "@/lib/auth";
import { claimHandle, ensureStatsId, ensureStoreId, setAffiliateSetting, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { allowanceUsed, giveAllowance } from "@/lib/store-allowance";
import { DataRoomError, dataUsed, noteData } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_payout_file_paid_only";
globalThis.fetch = (async () => Response.json({ object: "list", data: [], has_more: false })) as typeof fetch;

const OWNER = "baker@example.com";
const NOW = Math.floor(Date.now() / 1000);
const ANA = "aaaaaaaaaaaa";
const BEN = "bbbbbbbbbbbb";
const URL_ = "https://marktmorgen.com/api/store/affiliates/payout-batch";

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "rye", "Rye, Bakery", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestPayFile", true);
  await setSubscription(OWNER, { customerId: "cus_payfile", subscriptionId: "sub_payfile", active: true, tier: "creator", period: paidPeriod() });
  await setAffiliateSetting(OWNER, { ...NO_AFFILIATES, enabled: true, percent: 30 });
  const store = (await storeForEmail(OWNER))!;
  const key = (of: string) => `nl:aff:${store.statsId}:${of}`;
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const person = async (id: string, code: string, email = `${code}@example.com`, paypal = "") => {
    await redis.pipeline([["HSET", key("people"), id, JSON.stringify({ id, email, code, status: "approved", appliedAt: (NOW - 90 * 86_400) * 1000, decidedAt: 1, note: "", paypal })]]);
  };
  await person(ANA, "ana");
  await person(BEN, "ben");
  let sales = 0;
  /** A sale that earns `aff` 30% of `base`. */
  const earns = async (aff: string, base: number) => {
    const ref = `cs_file${(sales += 1)}`;
    await redis.pipeline([["HSET", key("sales"), ref, JSON.stringify({ ref, pi: `pi_${ref}`, aff, at: NOW - 60 * 86_400, product: "prod01", title: "Bread course", base, total: base, currency: "usd", rate: 30, self: false, how: "click" })]]);
  };
  const download = async (provider: string) => (await GET(new NextRequest(`${URL_}?provider=${provider}`, { headers: { cookie } }))).text();
  /** The same file without the route, which gives a store only so many a day. */
  const made = async (provider: "paypal" | "worksheet") => batchFile(provider, owedLines(await readBook(store)), store, "2026-11-12").body;
  const confirm = async (file?: string) => {
    const body = JSON.stringify({ date: "2026-11-12", reference: "Batch 1", file });
    const response = await POST(new NextRequest(URL_, { method: "POST", headers: { "content-type": "application/json", "content-length": String(Buffer.byteLength(body)), cookie }, body }));
    const said = (await response.json()) as { ok?: boolean; error?: string; written?: number; cents?: number };
    return said.ok ? [said.written, said.cents] : said.error;
  };
  /** What each was paid, and is still owed. */
  const book = async () => {
    const { rows } = await readBook(store);
    return [ANA, BEN].map((id) => rows.find((r) => r.affiliate.id === id)!).map((r) => [r.paid, r.owed]);
  };
  /** A new book, and the studio's requests of the day given back. */
  const reset = async () => {
    await redis.pipeline([["DEL", key("sales")], ["DEL", key("payouts")]]);
    await giveAllowance(store, "studio", await allowanceUsed(store, "studio"));
  };

  for (const provider of ["paypal", "worksheet"]) {
    part(`The ${provider} file pays Ana $6; before it is written down Ana earns $3 more and Ben $9`);
    await reset();
    await earns(ANA, 2_000);
    const file = await download(provider);
    await earns(ANA, 1_000);
    await earns(BEN, 3_000);
    is("one payment written down", await confirm(file), [1, 600]);
    is("only the file's: the rest stays owed", await book(), [[600, 300], [0, 900]]);
    is("the same file again writes nothing", [await confirm(file), await book()], ["file_already", [[600, 300], [0, 900]]]);
    const next = await download(provider);
    is("the next file pays the rest", [await confirm(next), await book()], [[2, 1_200], [[900, 0], [900, 0]]]);
  }

  for (const [provider, email, paypal] of [["paypal", "ana@example.com", "+ana@example.com"], ["paypal", "ana@example.com", "ana.pays@example.com"], ["worksheet", "-ana@example.com", "ana.pays@example.com"]] as const) {
    part(`The ${provider} file, with an account at ${email} that is paid at ${paypal}`);
    await reset();
    await person(ANA, "ana", email, paypal);
    await earns(ANA, 2_000);
    await earns(BEN, 2_000);
    const file = await made(provider);
    is("(control) the address of the payment is in it", file.includes(`${provider === "paypal" ? paypal : email}"`), true);
    is("written down as it was downloaded", [await confirm(file), await book()], [[2, 1_200], [[600, 0], [600, 0]]]);
    is("and not again", await confirm(file), "file_already");
  }
  await person(ANA, "ana");

  part("A file that cannot be written down as it is: nothing is");
  await reset();
  await earns(ANA, 2_000);
  await earns(BEN, 2_000);
  const both = await made("paypal");
  const [ana, ben] = both.trim().split("\r\n");
  for (const [how, file] of [
    ["no file", undefined],
    ["an empty one", ""],
    ["another program's code", both.replace('"ben"', '"bea"')],
    ["an amount that does not read", both.replace("6.00", "six")],
    ["more decimals than the currency has", both.replace("6.00", "6.005")],
    ["an amount of zero", both.replace("6.00", "0.00")],
    ["another currency", both.replace("USD", "EUR")],
    ["another mark", both.replace(/(payment [0-9a-f]{8})[0-9a-f]{4}/, "$1ffff")],
    ["no mark, as a file from before this change", both.replace(/, payment [0-9a-f]{20}/g, "")],
    ["another address", both.replace("ben@example.com", "ben@example.net")],
    ["the codes of two lines changed over", both.replace('"ana"', '"x"').replace('"ben"', '"ana"').replace('"x"', '"ben"')],
    ["another store's, whose affiliates have the same codes", batchFile("paypal", owedLines(await readBook(store)), { ...store, statsId: "f".repeat(32) }, "2026-11-12").body],
    ["one longer than this program's would be", both.repeat(2_501)],
    ["one larger than is read at all", " ".repeat(2_000_000)],
    ["a worksheet with no line left", `${(await made("worksheet")).split("\r\n")[0]}\r\n`],
    ["another list", "email,name\r\na@example.com,A\r\n"],
  ] as const) is(how, [await confirm(file), await book()], ["file", [[0, 600], [0, 600]]]);

  part("More than is owed now, or a payment on its way: nothing is written, and it says so");
  await addPayout(store, { aff: ANA, cents: 200, currency: "usd", date: "2026-11-10", reference: "By hand" });
  is("$2 paid by hand since the download", [await confirm(both), await book()], ["file_differs", [[200, 400], [0, 600]]]);
  const sorted = await made("worksheet");
  const [head, ...rest] = sorted.trim().split("\r\n");
  is("a worksheet saved in another order is the same file", [await confirm([head, ...rest.reverse()].join("\n")), await book()], [[2, 1_000], [[600, 0], [600, 0]]]);

  part("Stopped after the first line: pressed again, it writes only the other");
  await reset();
  await earns(ANA, 2_000);
  await earns(BEN, 2_000);
  const half = await made("worksheet");
  const real = redis.pipeline.bind(redis);
  let writes = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0][0] === "HSETNX" && commands[0][1] === key("payouts") && (writes += 1) === 2) throw new Error("the database did not answer (synthetic)");
    return real(commands);
  }) as typeof redis.pipeline;
  const stopped = await confirm(half);
  redis.pipeline = real;
  is("it says that it did not finish", [stopped, (await book()).map(([paid]) => paid).sort()], ["server_error", [0, 600]]);
  is("then both are paid once", [await confirm(half), await book()], [[1, 600], [[600, 0], [600, 0]]]);

  part("The provider paid only some of the lines: the others are taken out, and written down if they are paid later");
  await reset();
  await earns(ANA, 2_000);
  await earns(BEN, 2_000);
  const [first, second] = (await made("paypal")).trim().split("\r\n");
  is("one line of two, and the same line twice is one payment", [await confirm(`${first}\r\n${first}\r\n`), (await book()).map(([paid]) => paid).sort()], [[1, 600], [0, 600]]);
  is("the other later, with both in the file", [await confirm(`${first}\r\n${second}\r\n`), await book()], [[1, 600], [[600, 0], [600, 0]]]);

  part("Two files made one after the other are two payments, and both together may not pass what is owed");
  await reset();
  await earns(ANA, 2_000);
  const [one, two] = [await made("paypal"), await made("paypal")];
  is("$12 for the $6 owed", [await confirm(one + two), await book()], ["file_differs", [[0, 600], [0, 0]]]);
  is("the first is written", await confirm(one), [1, 600]);
  await earns(ANA, 2_000);
  is("the second too, once as much is owed again", [await confirm(two), await book()], [[1, 600], [[1_200, 0], [0, 0]]]);

  part("Pressed twice at once, and the first payment fills the store's room: the second press says that it is written down");
  await reset();
  await earns(ANA, 2_000);
  const filled = await made("paypal");
  const before = await readBook(store);
  const reference = { date: "2026-11-12", reference: "Batch 1" };
  const paid = readPaidFile(filled, before, store)!;
  is("the first", await recordBatch(store, before, paid, reference), { written: 1, cents: 600 });
  await noteData(store, [{ slot: "test:full", bytes: contentRoomFor(store) - (await dataUsed(store))!.used }]);
  is("the second, on the book as it was before", await recordBatch(store, before, paid, reference), "already");
  is("and a payment that is not written down is refused for the room", await recordBatch(store, before, [{ ...paid[0], id: "cccccccccccc" }], reference).then(() => "written", (error) => error instanceof DataRoomError), true);
  await redis.pipeline([["DEL", `nl:data:${store.sid}`]]);

  part("Amounts as each file writes them");
  await reset();
  await earns(ANA, 2_005_000);
  const all = await readBook(store);
  is("one yen written as a thousand and one is not read as one", readPaidFile(batchFile("worksheet", [{ affiliate: all.rows.find((r) => r.affiliate.id === ANA)!.affiliate, cents: 1 }], { ...store, currency: "jpy" }, "2026-11-12").body.replace('"1"', '"1,001"'), all, { ...store, currency: "jpy" }), null);
  is("yen as a spreadsheet groups them are not read as one", readPaidFile(batchFile("worksheet", owedLines(all), { ...store, currency: "jpy" }, "2026-11-12").body.replace(/"601500"/, '"601,500"'), all, { ...store, currency: "jpy" }), null);
  is("nor is a file with somebody whom the book does not hold", readPaidFile(batchFile("worksheet", owedLines(all), store, "2026-11-12").body, { ...all, rows: [] }, store), null);
  is("a file from before the store changed its currency is not read in the new one", readPaidFile(batchFile("worksheet", owedLines(all), store, "2026-11-12").body, all, { ...store, currency: "eur" }), null);
  is("nor when its currency is written over too", readPaidFile(batchFile("worksheet", owedLines(all), store, "2026-11-12").body.replaceAll("USD", "EUR"), all, { ...store, currency: "eur" }), null);
  is("the note fits where it did", batchFile("worksheet", owedLines(all), { ...store, name: "N".repeat(200) }, "2026-11-12").body.split('","')[13]?.length, 120);
  for (const currency of ["usd", "eur", "jpy"] as const) {
    for (const provider of ["paypal", "worksheet"] as const) {
      const body = batchFile(provider, owedLines(all), { ...store, currency, name: "N".repeat(200) }, "2026-11-12").body;
      is(`${currency}, ${provider}`, readPaidFile(body, all, { ...store, currency })?.map((l) => [l.aff, l.cents]), [[ANA, 601_500]]);
    }
  }

  part("What one payment written down costs: the affiliate's record, the room and the write, as before; the book is not asked again");
  await reset();
  await earns(ANA, 2_000);
  const priced = await made("paypal");
  const seen: string[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    for (const c of commands) if (String(c[1]).startsWith(key("")) && ["HEXISTS", "HSET", "HSETNX"].includes(String(c[0]))) seen.push(String(c[0]));
    return real(commands);
  }) as typeof redis.pipeline;
  is("one write, and no look before it", [await confirm(priced), seen], [[1, 600], ["HSETNX"]]);
  redis.pipeline = real;

  part("The studio's form sends the file (components/affiliate-studio.tsx)");
  const studio = readFileSync("components/affiliate-studio.tsx", "utf8");
  is("its chooser is the field that is read", [/name="file" type="file"/.test(studio), studio.includes('new FormData(e.currentTarget).get("file")')], [true, true]);
  is("one that cannot be read any more is sent empty, and refused with words", studio.includes('file: chosen instanceof File ? await chosen.arrayBuffer().then((b) => decodeCsvBytes(new Uint8Array(b)), () => "") : ""'), true);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
