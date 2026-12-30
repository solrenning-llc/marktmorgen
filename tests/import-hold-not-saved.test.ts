/**
 * A members' import saves the smaller hold of its emails before it sends them. When that save does not answer as it
 * should, nothing is sent and the day's emails and the list's portion go back: one of the two that cannot be given back
 * is logged, and never keeps the other. Synthetic only: the sender is a stand-in for fetch, Redis is lib/redis-memory.ts.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { addRows, finishUpload, runImport, startImport } from "@/lib/imports";
import { startRamp } from "@/lib/mail-health";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const OWNER = "hold-owner@example.com";
let emails = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname === "api.resend.com") {
    emails += 1;
    return Response.json({ id: "email_1", data: [{ id: "email_1" }] });
  }
  return Response.json({ object: "list", data: [], has_more: false });
}) as typeof fetch;

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_move_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_move_only_a_stand_in";
  // The day is counted only under a daily limit.
  process.env.MARKETING_DAILY_CAP = "1000";
  redis.clear();
  await claimHandle(OWNER, "holdshop", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setMailSettings(OWNER, { fromName: "Harbor Kitchen", address: "12 Harbor Lane, Portland, ME 04101, USA" });
  await setStripeAccount(OWNER, "acct_holdshop", true);
  await setSubscription(OWNER, { customerId: "cus_holdshop", subscriptionId: "sub_holdshop", active: true, period: paidPeriod() });
  const club = await addProduct(OWNER, "The Inner Circle", "", "29", { interval: "month", trialDays: 0, payments: 0 });
  if (!club.ok) throw new Error("no product");
  await setProductLink(OWNER, club.product.id, "https://example.com/club");
  const store = (await storeForEmail(OWNER))!;
  const begun = await startImport(store, OWNER, "members", { expected: 1, file: "patrons.csv", stopped: true });
  if (!begun.ok) throw new Error(`members not started: ${begun.reason}`);
  await addRows(store, begun.job.id, [["2", "fern@example.com", "The Inner Circle", new Date(Date.now() + 20 * 86_400_000).toISOString().slice(0, 10), ""]]);
  await finishUpload(store, begun.job.id);
  await startRamp(store.sid!, 1_000);

  part("The smaller hold is not saved, and the day's emails cannot be given back");
  const real = redis.pipeline.bind(redis);
  const ramp = `nl:mail:ramp:${store.sid}`;
  const portion = async () => (await real([["GET", ramp]]))[0];
  const before = await portion();
  let day = "";
  let unsaved = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const [first] = commands;
    if (first[0] === "INCRBY" && String(first[1]).startsWith("nl:mail:day:")) day = String(first[1]);
    if (day && !unsaved && commands.length === 1 && first[0] === "SET" && first[1] === `nl:import:${begun.job.id}`) {
      unsaved += 1;
      return ["not known"];
    }
    if (first[0] === "DECRBY" && first[1] === day) throw new Error("synthetic: connection reset");
    return real(commands);
  }) as typeof redis.pipeline;
  const said: string[] = [];
  const quiet = console.error;
  console.error = (...words: unknown[]) => { said.push(String(words[0])); };
  for (let i = 0; i < 10 && !unsaved; i += 1) await runImport(begun.job.id, Date.now() + 30_000).catch(() => null);
  console.error = quiet;
  redis.pipeline = real as typeof redis.pipeline;
  is("nothing is sent", [unsaved, emails], [1, 0]);
  is("what the day kept is logged", said.includes("giving back the emails an import did not send failed"), true);
  is("and the list's portion went back all the same", [typeof before, await portion()], ["string", before]);

  part("The same when that save, or the taking of the addresses, gets no answer at all");
  const queue = `nl:import:${begun.job.id}:mail`;
  const waiting = async () => (await real([["SMEMBERS", queue]]))[0];
  const queued = await waiting();
  is("(control) one address waits", [queued].flat().length, 1);
  for (const at of ["the taking", "the save"]) {
    let cut = 0;
    let counted = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const [first] = commands;
      if (first[0] === "INCRBY" && String(first[1]).startsWith("nl:mail:day:")) counted = true;
      const here = at === "the taking" ? first[0] === "SREM" && first[1] === queue : counted && commands.length === 1 && first[0] === "SET" && first[1] === `nl:import:${begun.job.id}`;
      if (!here || cut) return real(commands);
      cut += 1;
      await real(commands);
      throw new Error("synthetic: the answer lost");
    }) as typeof redis.pipeline;
    console.error = () => {};
    for (let i = 0; i < 10 && !cut; i += 1) await runImport(begun.job.id, Date.now() + 30_000).catch(() => null);
    console.error = quiet;
    redis.pipeline = real as typeof redis.pipeline;
    is(`${at}: nothing is sent, the address waits again, and the portion went back`, [cut, emails, await waiting(), await portion()], [1, 0, queued, before]);
  }
  done();
}

void main();
