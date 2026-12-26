/**
 * RUN_START_COMMANDS (lib/flow-limits.ts) prices a run's own start in WORST_COMMANDS_PER_RUN, on every plan's
 * workflows line. Since #4301 the first step is queued by one script, FLOW_QUEUED, that also turns the pending claim
 * into the 400-day mark; a script is billed as 1 plus the calls inside it. This counts a real one-person start, from
 * the reading of the store's workflows to its first step queued, with the scripts' inner calls, and holds the ceiling to it
 * (Claude 7's cost MEDIUM 6890509436 and Claude 5's measurement 6932308660 on #4301). Synthetic: the memory Redis.
 */
import { RUN_START_COMMANDS } from "@/lib/flow-limits";
import { takeDataCommands } from "@/lib/store-data";
import { upsertContact } from "@/lib/contacts";
import { enroll, saveFlow, setFlowActive } from "@/lib/flows";
import { claimHandle, ensureListId, ensureStatsId, setMailSettings, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";

type Command = (string | number)[];
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  const OWNER = "start-cost@example.test";
  await claimHandle(OWNER, "startcost", "Start Cost", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestStartCost", true);
  await setSubscription(OWNER, { customerId: "cus_StartCost01", subscriptionId: "sub_StartCost01", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Start Cost", address: "1 Main St, Portland, OR 97201" });
  let store = (await storeForEmail(OWNER))!;
  const made = await saveFlow(store, { name: "Welcome", trigger: "joined", steps: [{ delayHours: 0, subject: "Welcome", body: "Hello." }] });
  // Another workflow the same moment starts, which they are in already: who is in each is read first, in one command.
  const other = await saveFlow(store, { name: "Before", trigger: "joined", steps: [{ delayHours: 0, subject: "Welcome", body: "Hello." }] });
  const otherId = other.ok ? other.flows.find((f) => f.name === "Before")!.id : "";
  await setFlowActive(store, otherId, true);
  const flowId = made.ok ? made.flows.find((f) => f.name === "Welcome")!.id : "";
  store = (await storeForEmail(OWNER))!;
  await upsertContact(store.listId!, "one@example.com", { agreed: true, explicit: true, source: "free" }, ROOM);
  await enroll(store, "one@example.com", { joined: true });
  await setFlowActive(store, flowId, true);
  store = (await storeForEmail(OWNER))!;

  part("A one-person start, from its record to its first step queued");
  const original = redis.pipeline;
  const billed: { batch: Command[]; commands: number }[] = [];
  try {
    redis.pipeline = (async (batch: Command[]) => {
      const inner = redis.scriptCalls;
      const replies = await original.call(redis, batch);
      billed.push({ batch, commands: batch.length + (redis.scriptCalls - inner) });
      return replies;
    }) as typeof redis.pipeline;
    await enroll(store, "one@example.com", { joined: true });
  } finally {
    redis.pipeline = original;
  }
  const first = billed.findIndex(({ batch }) => batch.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:flow-run-open:v1\n")));
  const last = billed.findIndex(({ batch }) => batch.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:flow-queued:v1\n")));
  is("the run's record and its first step's queueing were both seen, in that order", first >= 0 && last > first, true);
  const start = billed.slice(first, last + 1).reduce((sum, { commands }) => sum + commands, 0);
  // openRuns: the EVAL of FLOW_RUN_OPEN, then GET of the claim, HGET of the deletion's mark, GET of the store's
  // workflows, DEL, HSET, EXPIRE of the run, RPUSH and EXPIRE of its log and ZADD of the index inside it, then
  // ZREMRANGEBYSCORE and EXPIRE of the index (12); FLOW_QUEUED: the EVAL, then GET, SET, ZADD and HINCRBY inside it (5).
  is("measured: 17 commands from the record on", start, 17);
  // Before the record (#3966): the store's workflows and the person read (2), which workflows they are in already (1), the claim that they start it once (1), the
  // day's runs counted (2), and the store's data room, a script at its own ceiling (takeDataCommands).
  const room = billed.findIndex(({ batch }) => batch.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:store-data:")));
  is("(control) the data room is taken before the record, by one script alone", [room >= 0 && room < first, billed[room]?.batch.length], [true, 1]);
  const before = billed.slice(0, first).reduce((sum, { batch, commands }, i) => sum + (i === room ? takeDataCommands(1) : Math.max(batch.length, commands)), 0);
  const whole = before + start + billed.slice(last + 1).reduce((sum, { commands }) => sum + commands, 0);
  is("the whole start costs exactly RUN_START_COMMANDS", whole, RUN_START_COMMANDS);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
