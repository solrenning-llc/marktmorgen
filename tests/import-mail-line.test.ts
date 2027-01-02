/**
 * #6339: somebody an import took off its line of people to email is always counted. The real import, of past buyers and
 * of members, with the one command between that could be forgotten failing once: refused, or done with its answer lost.
 * Synthetic: Stripe and the sender are stand-ins for fetch.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { addRows, finishUpload, runImport, startImport } from "@/lib/imports";
import { startRamp } from "@/lib/mail-health";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_line_only_a_stand_in";
process.env.RESEND_API_KEY = "re_test_move_only_a_stand_in";
type Batch = (string | number)[][];
const real = redis.pipeline.bind(redis);
const OWNER = "line-owner@example.com";
const PEOPLE = ["ann@example.com", "ben@example.com", "cal@example.com"];
let asked: string[] = [];

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname !== "api.resend.com") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
  const body = [JSON.parse(String(init?.body))].flat() as { to: string | string[] }[];
  // A notice to the site's own inbox is not one of the import's.
  asked.push(...body.map((email) => [email.to].flat()[0]).filter((to) => PEOPLE.includes(to)));
  return new Response(JSON.stringify({ data: body.map((_, i) => ({ id: `email_${i}` })) }));
}) as typeof fetch;

/** A fresh store, with an import of the three people uploaded and ready to run. */
async function uploaded(kind: "purchases" | "members", tier?: "pro"): Promise<string> {
  redis.clear();
  asked = [];
  await claimHandle(OWNER, "lineshop", "Line Shop", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestLine000001", true);
  await setSubscription(OWNER, { customerId: "cus_LineOwner1", subscriptionId: "sub_LineOwner1", active: true, ...(tier ? { tier } : {}), period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Line Shop", address: "12 Harbor Lane, Portland, ME 04101, USA" });
  const sold = await addProduct(OWNER, "The Thing", "", "12", kind === "members" ? { interval: "month", trialDays: 0, payments: 0 } : null);
  if (!sold.ok) throw new Error("setup: no product");
  await setProductLink(OWNER, sold.product.id, "https://example.com/thing");
  const store = (await storeForEmail(OWNER))!;
  // As after a large file: its emails go out in portions.
  await startRamp(store.sid, 1_000);
  const renews = new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10);
  const job = await startImport(store, OWNER, kind, { expected: PEOPLE.length, file: "people.csv", ...(kind === "members" ? { stopped: true } : { email: true }) });
  if (!job.ok) throw new Error(`setup: ${job.reason}`);
  await addRows(store, job.job.id, PEOPLE.map((email, i) => (kind === "members" ? [String(i + 2), email, "The Thing", renews, ""] : [String(i + 2), email, "The Thing", "Paid"])));
  await finishUpload(store, job.job.id);
  return job.job.id;
}

/** Runs it to its end. */
async function finish(id: string) {
  for (let i = 0; i < 8; i += 1) {
    const job = await runImport(id, Date.now() + 30_000);
    if (job?.state === "done") return job;
  }
  return null;
}

const takes = (id: string) => (batch: Batch) => batch[0][0] === "SREM" && batch[0][1] === `nl:import:${id}:mail`;

/** One run whose first such command, once the people are off the line, fails, and maybe a second one, so many after it; whether there was one. */
async function failing(id: string, which: (id: string) => (batch: Batch) => boolean, landed: boolean, second = 0): Promise<boolean> {
  let off = false;
  let failed = false;
  redis.pipeline = (async (batch: Batch) => {
    off ||= takes(id)(batch);
    if (failed && --second === 0) throw new Error("no answer");
    if (failed || !off || !which(id)(batch)) return real(batch);
    failed = true;
    if (landed) await real(batch);
    throw new Error("no answer");
  }) as typeof redis.pipeline;
  await runImport(id, Date.now() + 30_000);
  redis.pipeline = real;
  return failed;
}

async function main(): Promise<void> {
  const error = console.error;
  console.error = () => undefined;
  const month = (batch: Batch) => batch.some((command) => String(command[1]).startsWith("nl:imports:moved:"));
  const hold = (id: string) => (batch: Batch) => batch.length === 1 && batch[0][0] === "SET" && batch[0][1] === `nl:import:${id}`;
  for (const landed of [false, true]) {
    const how = landed ? "done, its answer lost" : "refused";
    part(`Past buyers: the month's count ${how}`);
    let id = await uploaded("purchases");
    is("(setup: it was asked)", await failing(id, () => month, landed), true);
    let job = await finish(id);
    is("nobody is emailed, and each is counted as not emailed", [asked, job?.counts.mailed, job?.counts.unmailed], [[], 0, 3]);

    part(`Members: what the import holds, saved ${how}`);
    id = await uploaded("members");
    is("(setup: it was asked)", await failing(id, hold, landed), true);
    is("nobody is emailed yet, and they wait in line", [asked, (await real([["SCARD", `nl:import:${id}:mail`]]))[0]], [[], 3]);
    job = await finish(id);
    is("then each is emailed once, and counted once", [asked.slice().sort(), job?.counts.mailed, job?.counts.unmailed], [PEOPLE, 3, 0]);
  }
  part("Members: that save done, its answer lost, and then the day's count not given back");
  const id = await uploaded("members");
  is("(setup: it was asked)", await failing(id, hold, true, 3), true);
  const job = await finish(id);
  is("the people wait and the hold is whole by then: each is emailed once", [asked.slice().sort(), job?.counts.mailed, job?.counts.unmailed], [PEOPLE, 3, 0]);

  part("Members: the same, and another writer changes the import before what it holds is put back");
  const other = await uploaded("members");
  const key = `nl:import:${other}`;
  let stage = 0;
  redis.pipeline = (async (batch: Batch) => {
    if (stage === 0 && takes(other)(batch)) stage = 1;
    else if (stage === 1 && hold(other)(batch)) {
      stage = 2;
      await real(batch);
      const now = JSON.parse(String((await real([["GET", key]]))[0]));
      await real([["SET", key, JSON.stringify({ ...now, state: "canceled" })]]);
      throw new Error("no answer");
    }
    return real(batch);
  }) as typeof redis.pipeline;
  await runImport(other, Date.now() + 30_000);
  redis.pipeline = real;
  is("what the other one wrote stays", [stage, JSON.parse(String((await real([["GET", key]]))[0])).state], [2, "canceled"]);

  part("Members: that save done, its answer lost, and what it holds not put back either");
  const both = await uploaded("members");
  const ramp = async () => JSON.stringify(redis.keys().filter((one) => /ramp|:day:/.test(one)).map((one) => [one, redis.run([redis.run(["TYPE", one]) === "hash" ? "HGETALL" : "GET", one])]));
  const before = await ramp();
  is("(setup: it was asked)", await failing(both, hold, true, 2), true);
  is("the day's share of these emails is given back all the same", await ramp(), before);
  console.error = error;
  done();
}

void main();
