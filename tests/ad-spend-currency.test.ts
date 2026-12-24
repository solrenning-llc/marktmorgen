/**
 * Ad spend is never taken off money in another currency (#4704).
 *
 * An ad spend line was kept as a bare number of cents. A store that typed $75 of ads and then moved to euros had 7500
 * taken off its euros as €75.00: its numbers, the weekly email and the answers about its numbers all said so. A Meta
 * line was the same once the store or its ad account changed currency. Now each line keeps the currency it is in, and
 * the figures after ads are left out, with the reason said, while a line inside the days shown is in another currency
 * or was kept before the currency was. Synthetic store and figures; real MemoryRedis, no provider call.
 */
import { strict as assert } from "node:assert";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { AdSpendEditor } from "@/components/ad-spend-editor";
import { StatsPanel } from "@/components/stats-panel";
import { POST as spendRoute } from "@/app/api/store/spend/route";
import { addSpend, readSpends } from "@/lib/ad-spend";
import * as rules from "@/lib/ad-spend-rules";
import type { AdSpend } from "@/lib/ad-spend-rules";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { linesFrom, mergeLines, parseLines } from "@/lib/meta-ads-rules";
import { askNumbers } from "@/lib/numbers-ask";
import { readStats, studioStats, type StatsData } from "@/lib/stats";
import { weeklyMessage } from "@/lib/stats-report";
import { claimHandle, ensureStatsId, setCurrency, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";

process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";
process.env.ANTHROPIC_API_KEY = "sk-ant-test-only-a-stand-in-0123456789";
const prompts: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (new URL(String(input)).hostname !== "api.anthropic.com") throw new Error("No other provider in this test");
  prompts.push((JSON.parse(String(init?.body)) as { messages: { content: string }[] }).messages[0].content);
  return new Response(JSON.stringify({ content: [{ type: "text", text: JSON.stringify({ answer: "Fine.", used: [], window: "d30", section: "" }) }] }));
}) as typeof fetch;

const DAY = 86_400_000;
const dayAgo = (n: number) => new Date(Date.now() - n * DAY).toISOString().slice(0, 10);
const today = dayAgo(0);
const OWNER = "ad-spend-currency@example.com";
const DIFFERS = "saved in another currency, or before we kept its currency";
const AFTER_ADS = ["What remains after refunds and ads", "Ad spend recorded", "Daily result after refunds and ads"];

const line = (currency: string | undefined, over: Partial<AdSpend> = {}): AdSpend => ({ id: "abcdef01", channel: "instagram", campaign: "", cents: 7500, from: today, to: today, ...(currency ? { currency } : {}), ...over });

/** One store in dollars that typed $75 of ads through its own studio and then moved to euros. */
const fixture = (async () => {
  redis.clear();
  await claimHandle(OWNER, "ad-spend-currency", "Spend Currency Shop", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_SpendCurrency01", subscriptionId: "sub_SpendCurrency01", active: true, tier: "pro", period: paidPeriod() });
  const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
  const typed = await post(cookie, { action: "add", channel: "instagram", campaign: "", cents: 7500, currency: "usd", from: today, to: today });
  assert.equal(typed.status, 200);
  const moved = await setCurrency(OWNER, "eur");
  assert.equal(moved.ok, true);
  const store = (await storeForEmail(OWNER))!;
  assert.equal(store.currency, "eur");
  const stats = await readStats(store, Date.now());
  if (!stats) throw new Error("Missing test stats");
  const data = { ...studioStats(store, stats, null, "none", []), currency: "eur", sales: "ok" } as StatsData;
  return { store, cookie, data, statsId: store.statsId! };
})();

async function post(cookie: string, body: Record<string, unknown>): Promise<{ status: number; answer: { ok?: boolean; error?: string; spends?: AdSpend[] } }> {
  const response = await spendRoute(new NextRequest("https://marktmorgen.com/api/store/spend", { method: "POST", headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", cookie, "content-type": "application/json" }, body: JSON.stringify(body) }));
  return { status: response.status, answer: (await response.json()) as { ok?: boolean; error?: string; spends?: AdSpend[] } };
}
const panel = (data: StatsData, spends: AdSpend[]) => renderToStaticMarkup(createElement(StatsPanel, { data, canExport: false, askHeard: false, spends } as never));
const editor = (spends: AdSpend[]) =>
  renderToStaticMarkup(createElement(AdSpendEditor, { spends, spendsUnread: false, onChange: () => {}, channels: [], meta: null, canConnectMeta: false, pin: "", currency: "eur", today } as never));

test("a store that typed $75 of ads and moved to euros is never shown €75 of ads", async () => {
  const { data, statsId } = await fixture;
  const spends = await readSpends(statsId);
  assert.deepEqual(spends.map((s) => [s.cents, s.currency]), [[7500, "usd"]], "the line keeps the currency it was typed in");
  const html = panel(data, spends);
  for (const figure of AFTER_ADS) assert.equal(html.includes(figure), false, figure);
  assert.equal(html.includes(DIFFERS), true, "the page says why");
  assert.equal(html.includes("€75"), false, "no euro figure is made of the dollars");
  assert.equal(html.includes("$75 · "), true, "the line is written in its own currency");
});

test("the weekly email and the answers about the numbers leave it out too, and say it is not known", async () => {
  const { store, data, statsId } = await fixture;
  const spends = await readSpends(statsId);
  // Visitors, so that the week has an email at all.
  const seen = { ...data, totals: { ...data.totals, d7: { visitors: 50, views: 100, checkouts: 10, sales: 2, cents: 10_000 } } } as StatsData;
  assert.equal(weeklyMessage(store, seen, "https://marktmorgen.com/stop", spends)?.text.includes(DIFFERS), true);
  assert.equal(weeklyMessage(store, seen, "https://marktmorgen.com/stop", [line("eur")])?.text.includes(DIFFERS), false, "control: spend in euros");
  assert.equal(weeklyMessage(store, seen, "https://marktmorgen.com/stop", [line("usd", { from: dayAgo(20), to: dayAgo(20) })])?.text.includes(DIFFERS), false, "control: outside the week");
  await askNumbers(store, "What did ads cost?", data);
  assert.equal(prompts.at(-1)?.includes('"untagged_ad_spend":null'), true, "unknown, never an amount");
});

test("control: spend in the store's currency is counted as before, and one outside the days shown hides nothing", async () => {
  const { data } = await fixture;
  for (const spends of [[line("eur")], [line("eur"), line("usd", { id: "abcdef02", from: dayAgo(60), to: dayAgo(60) })]]) {
    const html = panel(data, spends);
    for (const figure of AFTER_ADS) assert.equal(html.includes(figure), true, figure);
    assert.equal(html.includes(DIFFERS), false);
  }
});

test("a line kept before currencies were is never guessed to be in the store's", async () => {
  const { data } = await fixture;
  const html = panel(data, [line(undefined)]);
  for (const figure of AFTER_ADS) assert.equal(html.includes(figure), false, figure);
  assert.equal(html.includes(DIFFERS), true);
  assert.equal(html.includes("75, or 7,500 in a currency without cents (currency not saved)"), true, "its number is shown with no currency on it, and what it was typed as is not guessed");
  assert.equal(html.includes("€75"), false);
});

test("spendsIn: whole or not at all, by the days the entry fell on", () => {
  const spendsIn = (rules as { spendsIn?: (entries: AdSpend[], currency: string, from: string, to: string) => AdSpend[] | null }).spendsIn;
  assert.equal(typeof spendsIn, "function");
  const euros = line("eur");
  assert.deepEqual(spendsIn!([euros], "EUR", today, today), [euros], "a code in capitals is the same currency");
  assert.equal(spendsIn!([euros, line("usd")], "eur", today, today), null);
  assert.equal(spendsIn!([euros, line(undefined)], "eur", today, today), null);
  const partly = line("usd", { from: dayAgo(9), to: dayAgo(5) });
  assert.equal(spendsIn!([partly], "eur", dayAgo(6), today), null, "an entry partly inside counts");
  assert.deepEqual(spendsIn!([partly], "eur", dayAgo(4), today), [partly]);
  assert.deepEqual(spendsIn!([], "eur", today, today), []);
});

test("the editor marks the lines that are not counted, and only those", () => {
  const mixed = editor([line("eur"), line("usd", { id: "abcdef02" }), line("usd", { id: "meta-0123456789ab", source: "meta" })]);
  assert.equal(mixed.match(/data-spend-uncounted/g)?.length, 1);
  assert.equal(mixed.includes("Remove $75 on instagram"), true, "its remove button says the same amount");
  assert.equal(mixed.includes("Some of what Meta reported is in USD, so it is not counted with your EUR sales."), true);
  const same = editor([line("eur"), line("eur", { id: "meta-0123456789ab", source: "meta" })]);
  assert.equal(/data-spend-uncounted|data-meta-uncounted/.test(same), false);
});

test("the Meta section says what was read in the ad account's currency, and that only its lines in the store's are counted", () => {
  const meta = (currency: string, problem?: string) => ({
    connected: true, currency, accounts: [], account: { id: "act_1", name: "Harbor Ads", currency: "usd" }, broken: "", expires: 0, by: "",
    read: { at: 1_798_000_000, day: today, cents: 7500, campaigns: 1, ...(problem ? { problem } : {}) },
  });
  const section = (currency: string, lines: AdSpend[], problem?: string) =>
    renderToStaticMarkup(createElement(AdSpendEditor, { spends: lines, spendsUnread: false, onChange: () => {}, channels: [], meta: meta(currency, problem), canConnectMeta: false, pin: "", currency, today } as never));
  const COUNTED = "Its lines are counted with what you type";
  const read = line("usd", { id: "meta-0123456789ab", source: "meta" });
  const same = section("usd", [read]);
  assert.deepEqual([same.includes("$75 over the last 30 days"), same.includes(COUNTED)], [true, true], "control: a store in the account's currency");
  const moved = section("eur", [read]);
  assert.deepEqual([moved.includes("$75 over the last 30 days"), moved.includes("€75"), moved.includes(COUNTED)], [true, false, false], "a store that moved to euros");
  assert.equal(section("jpy", [read]).includes("¥7,500"), false, "nor to yen");
  assert.equal(section("eur", [read], "currency").includes(COUNTED), false, "once the reading said why it stopped");
  const mixed = section("eur", [read, line("eur", { id: "meta-0123456789ac", source: "meta", channel: "google" })]);
  assert.deepEqual([mixed.includes(COUNTED), mixed.includes(`${COUNTED}, on Google`)], [true, true], "only the channels of the lines that are counted are named");
});

test("a page open since before the currency changed cannot add dollars as euros", async () => {
  const { cookie, statsId } = await fixture;
  const before = await readSpends(statsId);
  for (const currency of ["usd", undefined]) {
    const refused = await post(cookie, { action: "add", channel: "instagram", campaign: "", cents: 100, currency, from: today, to: today });
    assert.deepEqual([refused.status, refused.answer.error], [409, "currency"]);
  }
  assert.deepEqual(await readSpends(statsId), before, "nothing was kept");
  const added = await post(cookie, { action: "add", channel: "podcast", campaign: "", cents: 100, currency: "eur", from: today, to: today });
  assert.equal(added.status, 200);
  const kept = (await readSpends(statsId)).find((s) => s.channel === "podcast");
  assert.equal(kept?.currency, "eur");
  assert.equal(added.answer.spends?.find((s) => s.channel === "podcast")?.currency, "eur", "and the answer says so before the next read");
  assert.equal((await post(cookie, { action: "remove", id: kept!.id })).status, 200);
});

test("an add whose list cannot be read back answers the line with its currency", async () => {
  const { statsId } = await fixture;
  const real = redis.pipeline.bind(redis);
  let saved = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (saved && commands[0][0] === "HGETALL") throw new Error("synthetic: no answer");
    const out = await real(commands);
    saved ||= commands.some((c) => c[0] !== "HGETALL" && c.some((part) => String(part).includes('"cents":450')));
    return out;
  }) as typeof redis.pipeline;
  try {
    const added = await addSpend(statsId, { channel: "youtube", campaign: "", cents: 450, currency: "eur", from: today, to: today });
    assert.equal(saved, true);
    assert.equal(added.ok && added.spends.find((s) => s.channel === "youtube")?.currency, "eur");
  } finally {
    redis.pipeline = real;
  }
});

test("a try answered late and tried again keeps the same line, currency included", async () => {
  const { statsId } = await fixture;
  const add = { channel: "tiktok", campaign: "", cents: 300, currency: "eur", from: today, to: today, op: "c".repeat(32) };
  for (let i = 0; i < 2; i += 1) assert.equal((await addSpend(statsId, add)).ok, true);
  assert.deepEqual((await readSpends(statsId)).filter((s) => s.channel === "tiktok").map((s) => [s.cents, s.currency]), [[300, "eur"]]);
});

test("Meta's lines keep the ad account's currency, and two currencies are never summed into one week", () => {
  const row = (day: string, spend: string) => ({ date_start: day, spend, publisher_platform: "facebook", campaign_name: "" });
  const dollars = linesFrom([row(today, "75.00")] as never, "USD");
  assert.deepEqual(dollars.map((l) => [l.cents, l.currency]), [[7500, "usd"]]);
  assert.deepEqual(parseLines(JSON.stringify(dollars)), dollars, "and it is read back");
  for (const currency of ["US dollars", "USD", 7]) assert.equal(parseLines(JSON.stringify([{ ...dollars[0], currency }]))?.[0].currency, undefined, "what is not a code as this code writes one is no currency");

  // One old week, read in dollars on its Monday, in euros on its Tuesday and before currencies were on its Wednesday.
  const monday = (() => { const d = new Date(Date.now() - 50 * DAY); d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); return d.getTime(); })();
  const on = (n: number) => new Date(monday + n * DAY).toISOString().slice(0, 10);
  const old = [
    ...linesFrom([row(on(0), "10.00"), row(on(3), "5.00")] as never, "usd"),
    ...linesFrom([row(on(1), "20.00")] as never, "eur"),
    ...linesFrom([row(on(2), "40.00")] as never, "usd").map((l) => ({ ...l, currency: undefined })),
  ];
  const weeks = mergeLines(old, [], dayAgo(29), today);
  assert.deepEqual(weeks.map((l) => [l.currency ?? "", l.cents]).sort(), [["", 4000], ["eur", 2000], ["usd", 1500]]);
  assert.equal(new Set(weeks.map((l) => l.id)).size, 3, "each with an id of its own");
});
