/**
 * Past buyers are emailed a portion at a time (lib/imports.ts): the addresses are taken off the queue, then the day's
 * emails and the month's, and only then is anything sent. An answer lost on the way sends nothing: the addresses wait
 * again, the day's go back, and a putting back that fails keeps nothing else from going back.
 * Synthetic only: the sender is a stand-in for fetch, Redis is lib/redis-memory.ts.
 */
import { addRows, finishUpload, runImport, startImport } from "@/lib/imports";
import { poolPlace } from "@/lib/free-pool";
import { takeFromMonthExact } from "@/lib/mail";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const OWNER = "past-owner@example.com";
const real = redis.pipeline.bind(redis);
let asked = 0;
let down = false;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname !== "api.resend.com") return Response.json({ object: "list", data: [], has_more: false });
  asked += 1;
  if (down) return Response.json({ message: "synthetic: down" }, { status: 503 });
  const batch = JSON.parse(String(init?.body ?? "[]")) as unknown;
  return Response.json({ id: "email_1", data: (Array.isArray(batch) ? batch : [batch]).map((_, i) => ({ id: `email_${i}` })) });
}) as typeof fetch;

type Commands = (string | number)[][];

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_move_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_move_only_a_stand_in";
  // The day is counted only under a daily limit.
  process.env.MARKETING_DAILY_CAP = "1000";
  const month = (c: Commands) => c[0][0] === "INCRBY" && /^nl:(?:imports:moved|mail:used):/.test(String(c[0][1]));
  for (const [what, cut, sends, tier, reply] of [
    ["the day's emails", (c: Commands) => c[0][0] === "INCRBY" && String(c[0][1]).startsWith("nl:mail:day:"), 0, "creator", null],
    ["the month's emails", month, 0, "creator", null],
    ["the month's emails that can be read", month, 0, "creator", ["odd"]],
    ["the month's emails, on a plan with emails of its own", month, 0, "pro", null],
    ["the month's emails that can be read, on such a plan", month, 0, "pro", ["odd"]],
    ["the trial's place this month", (c: Commands) => c[0][0] === "GET" && String(c[0][1]).startsWith("nl:free:in:"), 0, "trial", null],
    ["the putting back after a send the service turned down", (c: Commands) => asked > 0 && c[0][0] === "SADD" && String(c[0][1]).endsWith(":mail"), 1, "creator", null],
  ] as const) {
    part(`No answer to ${what}`);
    redis.clear();
    asked = 0;
    down = sends > 0;
    await claimHandle(OWNER, "pastshop", "Harbor Kitchen", "");
    await ensureStatsId(OWNER);
    await ensureListId(OWNER);
    await setStripeAccount(OWNER, "acct_pastshop", true);
    await setSubscription(OWNER, { customerId: "cus_pastshop", subscriptionId: "sub_pastshop", active: true, tier: tier === "creator" ? tier : "pro", trialEnds: tier === "trial" ? Math.floor(Date.now() / 1000) + 5 * 86_400 : 0, period: paidPeriod() });
    const guide = await addProduct(OWNER, "The Guide", "", "12", null);
    if (!guide.ok) throw new Error("no product");
    await setProductLink(OWNER, guide.product.id, "https://example.com/guide");
    const store = (await storeForEmail(OWNER))!;
    const begun = await startImport(store, OWNER, "purchases", { expected: 2, file: "orders.csv", email: true });
    if (!begun.ok) throw new Error(`not started: ${begun.reason}`);
    await addRows(store, begun.job.id, [["2", "ann@example.com", "The Guide", "Paid"], ["3", "ben@example.com", "The Guide", "Paid"]]);
    await finishUpload(store, begun.job.id);
    const waiting = async () => Number((await real([["SCARD", `nl:import:${begun.job.id}:mail`]]))[0]);
    const counted = () => redis.keys().filter((key) => key.startsWith("nl:mail:day:") || key.startsWith("nl:imports:moved:") || key.startsWith("nl:mail:used:")).map((key) => Number(redis.run(["GET", key]) ?? 0)).reduce((sum, n) => sum + n, 0);
    let lost = 0;
    const said: string[] = [];
    const loud = console.error;
    console.error = (...words: unknown[]) => { said.push(String(words[0])); };
    redis.pipeline = (async (commands: Commands) => {
      if (lost || !cut(commands)) return real(commands);
      lost += 1;
      if (reply) return [...reply];
      throw new Error("synthetic: no answer");
    }) as typeof redis.pipeline;
    for (let i = 0; i < 5 && !lost; i += 1) await runImport(begun.job.id, Date.now() + 30_000).catch(() => null);
    redis.pipeline = real as typeof redis.pipeline;
    console.error = loud;
    is("reached once, with nothing sent", [lost, asked], [1, sends]);
    if (sends) is("the addresses could not wait again, which the log says", [await waiting(), said.includes("putting back the addresses an import did not email failed")], [0, true]);
    else is("both addresses wait again", await waiting(), 2);
    is("and what was taken of the day and the month went back", counted(), 0);
    if (tier !== "trial") continue;
    const now = (await storeForEmail(OWNER))!;
    is("this trial has a place when the pool is read again", await poolPlace(now), "in");
    redis.run(["SET", redis.keys().find((key) => key.startsWith("nl:free:in:"))!, "0"]);
    is("a month with no place left is none left, and nothing is counted", [await takeFromMonthExact(now, 2), counted()], [0, 0]);
  }
  done();
}

void main();
