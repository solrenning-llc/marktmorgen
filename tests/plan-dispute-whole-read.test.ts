/**
 * What is read of a dispute of a plan payment is read whole (lib/plan-disputes.ts):
 *
 *   - The period a lost one keeps paused ends with the last line of its
 *     invoice. An invoice inside a dispute may carry only its first lines, and
 *     the plan's own may be among the rest: they are asked for, and the pause
 *     never ends on a line that only happened to come first (#4684).
 *   - Disputes still open that left Stripe's recent list are asked by id, at
 *     most MAX_REREADS a run. With more than that, each day asks the next ones,
 *     so none waits for ever (#4465).
 *
 * Synthetic stores; Stripe is answered here.
 */
import { MAX_REREADS, SEEN_KEY, syncPlanDisputes } from "@/lib/plan-disputes";
import { coveredUntil, planDisputed } from "@/lib/plan-dispute-rules";
import { claimHandle, ensureStatsId, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_plan_dispute_whole_read";
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const owner = "dispute-whole@example.com";
const handle = "dispute-whole-shop";
const SUB = "sub_DisputeWhole01";
let listed: Record<string, unknown>[] = [];
const status = new Map<string, string>();
let lines: unknown = null;
const asked: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  asked.push(`${url.pathname}${url.pathname.endsWith("/lines") ? url.search : ""}`);
  if (url.pathname === "/v1/disputes") return Response.json({ object: "list", data: listed, has_more: false });
  const id = url.pathname.split("/").pop() ?? "";
  if (url.pathname.startsWith("/v1/disputes/")) return Response.json({ id, object: "dispute", status: status.get(id) ?? "needs_response", created: NOW - 200 * DAY });
  if (url.pathname === `/v1/subscriptions/${SUB}`) return Response.json({ id: SUB, metadata: { store: handle }, customer: "cus_DisputeWhole01" });
  if (url.pathname.endsWith("/lines")) return lines === "down" ? Response.json({ error: { message: "down" } }, { status: 503 }) : Response.json(lines);
  return Response.json({}, { status: 404 });
}) as typeof fetch;
const line = (end: unknown) => ({ id: "il_1", object: "line_item", period: { start: NOW - 60 * DAY, end } });
const page = (ends: unknown[], more: unknown = false) => ({ object: "list", data: ends.map(line), has_more: more });
let decision = "lost";
const lost = (own: unknown, invoice = "in_DisputeWhole01") => ({ id: "du_Whole1", object: "dispute", status: decision, created: NOW - DAY, charge: { id: "ch_Whole1", invoice: { id: invoice, subscription: SUB, lines: own } } });
async function read(own: unknown, rest: unknown, invoice?: string) {
  redis.clear();
  asked.length = 0;
  lines = rest;
  listed = [lost(own, invoice)];
  await claimHandle(owner, handle, "Dispute whole shop", "");
  await ensureStatsId(owner);
  await setSubscription(owner, { customerId: "cus_DisputeWhole01", subscriptionId: SUB, active: true, tier: "pro", cycle: "year", period: paidPeriod() });
  const quiet = console.error;
  console.error = () => {};
  const counts = await syncPlanDisputes(Date.now() + 60_000, NOW);
  console.error = quiet;
  const store = (await storeForEmail(owner))!;
  // How many whole days from now the lost payment keeps the store paused.
  let days = 0;
  while (days < 500 && planDisputed(store, NOW + days * DAY + 1)) days += 1;
  return { days, asked: asked.filter((path) => path.endsWith("limit=100")), recorded: counts.recorded, failed: counts.failed };
}
const YEAR = 366;
const LINES = ["/v1/invoices/in_DisputeWhole01/lines?limit=100"];

async function main(): Promise<void> {
  part("The end of what an invoice covered");
  is("the latest of its lines", coveredUntil({ lines: page([5, 9, 7]) }), 9);
  is("not known when Stripe says there are more", coveredUntil({ lines: page([5, 9], true) }), 0);
  is("nor when it does not say", coveredUntil({ lines: { data: [line(9)] } }), 0);
  is("nor when one line's end does not read", [coveredUntil({ lines: page([9, null]) }), coveredUntil({ lines: page([9, "10"]) })], [0, 0]);
  is("nor with no lines", [coveredUntil({ lines: page([]) }), coveredUntil({ lines: null }), coveredUntil(null)], [0, 0, 0]);

  part("A lost dispute whose invoice came with all its lines");
  is("paused to the last one's end, with nothing more asked", await read(page([NOW + DAY, NOW + 30 * DAY]), null), { days: 30, asked: [], recorded: 1, failed: 0 });

  part("A lost dispute whose invoice came with only its first lines");
  is("the rest is asked for once, and the pause goes on to the plan's own end", await read(page([NOW + DAY], true), page([NOW + DAY, NOW + 300 * DAY])), { days: 300, asked: LINES, recorded: 1, failed: 0 });
  const year = await read(page([NOW + DAY], true), page([NOW + DAY], true));
  is("still not all of them: a year, as when nothing reads", [year.days > 300 && year.days <= YEAR, year.asked], [true, LINES]);
  const none = await read(page([NOW + DAY], true), page([NOW + 300 * DAY]), "not-an-invoice");
  is("no invoice to ask about: a year, and nothing asked", [none.days > 300 && none.days <= YEAR, none.asked], [true, []]);
  is("no answer: nothing written, counted as failed", await read(page([NOW + DAY], true), "down"), { days: 0, asked: LINES, recorded: 0, failed: 1 });
  lines = page([NOW + 300 * DAY]);
  await syncPlanDisputes(Date.now() + 60_000, NOW);
  is("and read whole on the next run", planDisputed((await storeForEmail(owner))!, NOW + 299 * DAY), true);

  part("The same, while the bank still looks at it");
  decision = "needs_response";
  is("paused at once, whatever the lines say, and counted as failed", await read(page([NOW + DAY], true), "down"), { days: 500, asked: LINES, recorded: 0, failed: 1 });
  lines = page([NOW + 40 * DAY]);
  await syncPlanDisputes(Date.now() + 60_000, NOW);
  decision = "lost";
  listed = [lost(page([NOW + DAY], true))];
  await syncPlanDisputes(Date.now() + 60_000, NOW);
  const later = (await storeForEmail(owner))!;
  is("read whole on the next run: lost, it pauses to the plan's own end", [planDisputed(later, NOW + 39 * DAY), planDisputed(later, NOW + 41 * DAY)], [true, false]);

  part("Once its period is known, its lines are not asked for again");
  decision = "needs_response";
  await read(page([NOW + DAY], true), page([NOW + 40 * DAY]));
  const look = async (what: string) => {
    decision = what;
    asked.length = 0;
    listed = [lost(page([NOW + DAY], true))];
    const { recorded, failed } = await syncPlanDisputes(Date.now() + 60_000, NOW);
    return [recorded, failed, asked.length];
  };
  is("still open: the list, and nothing else", await look("needs_response"), [0, 0, 1]);
  is("lost: the same, and paused to the end already known", [await look("lost"), planDisputed((await storeForEmail(owner))!, NOW + 39 * DAY), planDisputed((await storeForEmail(owner))!, NOW + 41 * DAY)], [[1, 0, 1], true, false]);

  part("Decided for us while its lines still give no answer");
  const paused = async () => planDisputed((await storeForEmail(owner))!, NOW + 1);
  const next = async (what: string, list = true) => {
    decision = what;
    asked.length = 0;
    listed = list ? [lost(page([NOW + DAY], true))] : [];
    const quiet = console.error;
    console.error = () => {};
    const counts = await syncPlanDisputes(Date.now() + 60_000, NOW);
    console.error = quiet;
    return [counts.recorded, counts.failed, await paused(), asked.filter((path) => path.endsWith("limit=100")).length];
  };
  decision = "needs_response";
  await read(page([NOW + DAY], true), "down");
  is("control: paused", await paused(), true);
  is("still open: asked again, and still paused", await next("needs_response"), [0, 1, true, 1]);
  is("won: the store goes on at once, and no line is asked for", await next("won"), [1, 0, false, 0]);
  decision = "needs_response";
  await read(page([NOW + DAY], true), "down");
  status.set("du_Whole1", "won");
  is("won once the list no longer reaches it: asked by its id, and the store goes on", await next("won", false), [1, 0, false, 0]);
  decision = "won";
  is("one first seen already won holds nothing back, whatever its lines", await read(page([NOW + DAY], true), "down"), { days: 0, asked: [], recorded: 1, failed: 0 });
  decision = "needs_response";
  await read(page([NOW + DAY], true), "down");
  lines = page([NOW + 40 * DAY]);
  is("lost, with its lines answering: paused to the plan's own end", [await next("lost"), planDisputed((await storeForEmail(owner))!, NOW + 41 * DAY)], [[1, 0, true, 1], false]);

  part("More old disputes still open than one run may ask");
  const run = async (count: number, days: number) => {
    redis.clear();
    listed = [];
    const ids = Array.from({ length: count }, (_, i) => `du_Old${String(i).padStart(3, "0")}`);
    // Kept in an order of its own, as a hash gives them.
    for (const id of [...ids].reverse()) redis.run(["HSET", SEEN_KEY, id, "open:0123456789abcdef0123456789abcdef"]);
    const quiet = console.error;
    console.error = () => {};
    const seen: string[][] = [];
    const complete: boolean[] = [];
    for (let day = 0; day < days; day += 1) {
      for (const id of ids) redis.run(["HSET", SEEN_KEY, id, "open:0123456789abcdef0123456789abcdef"]);
      asked.length = 0;
      complete.push((await syncPlanDisputes(Date.now() + 60_000, NOW + day * DAY)).complete);
      seen.push(asked.filter((path) => path.startsWith("/v1/disputes/")).map((path) => path.split("/").pop()!));
    }
    console.error = quiet;
    return { most: Math.max(...seen.map((day) => day.length)), missed: ids.filter((id) => !seen.flat().includes(id)), twice: seen.some((day) => new Set(day).size !== day.length), complete };
  };
  is("51: two days ask them all, 50 a day, none twice in a day", await run(MAX_REREADS + 1, 2), { most: MAX_REREADS, missed: [], twice: false, complete: [false, false] });
  is("170: four days", await run(170, 4), { most: MAX_REREADS, missed: [], twice: false, complete: [false, false, false, false] });
  const slow = async (count: number, days: number) => {
    redis.clear();
    listed = [];
    const ids = Array.from({ length: count }, (_, i) => `du_Old${String(i).padStart(3, "0")}`);
    for (const id of ids) redis.run(["HSET", SEEN_KEY, id, "open:0123456789abcdef0123456789abcdef"]);
    const clock = Date.now;
    const quiet = console.error;
    console.error = () => {};
    const all = new Set<string>();
    const complete: boolean[] = [];
    try {
      for (let day = 0; day < days; day += 1) {
        for (const id of ids) redis.run(["HSET", SEEN_KEY, id, "open:0123456789abcdef0123456789abcdef"]);
        asked.length = 0;
        const began = clock();
        // Each request to Stripe takes 300 ms, and the run has eight seconds.
        Date.now = () => began + asked.length * 300;
        complete.push((await syncPlanDisputes(began + 8_000, NOW + day * DAY)).complete);
        for (const path of asked) if (path.startsWith("/v1/disputes/")) all.add(path);
      }
    } finally {
      Date.now = clock;
      console.error = quiet;
    }
    return { missed: count - all.size, complete };
  };
  is("40 with Stripe slow, stopped by the time: two days ask them all, and no run says it is complete", await slow(40, 2), { missed: 0, complete: [false, false] });
  is("100 the same way: four days", (await slow(100, 4)).missed, 0);
  is("50: every day, and the run says it is complete", await run(MAX_REREADS, 1), { most: MAX_REREADS, missed: [], twice: false, complete: [true] });
  is("3: the same", await run(3, 1), { most: 3, missed: [], twice: false, complete: [true] });
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
