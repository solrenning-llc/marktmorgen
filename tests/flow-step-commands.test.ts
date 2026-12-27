/**
 * What one step of a workflow costs in database commands, for every kind of step a creator can choose but the email,
 * whose sending is priced with the email (#3966).
 * Each is run as the scheduled job runs it, for one person (the dearest case), and counted as Upstash bills it: every
 * command once and, for a script, its EVAL and the commands inside it (tests/flow-wait-inside.ts). None may cost more
 * than HISTORY + QUEUE + ACTION_COMMANDS_PER_STEP (lib/flow-limits.ts), and the dearest costs exactly that, so the price
 * never falls behind a step that changes. Synthetic only: the memory Redis and a stand-in for the mail services.
 */
import { emptyCourse, saveCourse } from "@/lib/course";
import { readStages, writeDeal, writeFields } from "@/lib/crm";
import { MAX_DEAL_BYTES, parseDeal } from "@/lib/crm-rules";
import { upsertContact } from "@/lib/contacts";
import { ACTIVE_FLOWS_BY_TIER, DAILY_RUNS_BY_TIER, ACTION_COMMANDS_PER_STEP, HISTORY_COMMANDS_PER_STEP, QUEUE_COMMANDS_PER_STEP, RUN_START_COMMANDS } from "@/lib/flow-limits";
import { runsToday } from "@/lib/flow-runs";
import { type FlowStep, enroll, removeFlow, runBytes, saveFlow, sendDueSteps } from "@/lib/flows";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductCourse, setStripeAccount, setSubscription, storeForEmail, storeForHandle } from "@/lib/store";
import { leadsKey } from "@/lib/contact-rules";
import { dataKey } from "@/lib/store-data";
import { contentRoomFor } from "@/lib/store-data-rules";
import { putMember } from "@/lib/team";
import { MAX_ENDPOINTS } from "@/lib/webhook-limits";
import { addEndpoint } from "@/lib/webhooks";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { ROOM } from "./data-room";
import { commandsOf } from "./flow-wait-inside";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

const mail = installSesMailFixture({ fallback: () => new Response(JSON.stringify({ object: "list", data: [], has_more: false })) });
const OWNER = "hazel@example.com";
const COURSE = "c".repeat(32);
const PRICE = HISTORY_COMMANDS_PER_STEP + QUEUE_COMMANDS_PER_STEP + ACTION_COMMANDS_PER_STEP;
const seen: (string | number)[][] = [];
/** The commands of the last step run. */
let tried: (string | number)[][] = [];
const pipeline = redis.pipeline.bind(redis);
redis.pipeline = (async (list: (string | number)[][]) => {
  seen.push(...list);
  return pipeline(list);
}) as typeof redis.pipeline;
const fresh = async () => (await storeForEmail(OWNER))!;

async function main(): Promise<void> {
  redis.clear();
  mail.configure();
  await mail.setReady(true, { max24: 50_000, rate: 100 });
  process.env.STRIPE_SECRET_KEY = "sk_test_workflows_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_workflows_only_a_stand_in";
  await claimHandle(OWNER, "hazelwood", "Hazelwood Studio", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestHazel00001", true);
  await setSubscription(OWNER, { customerId: "cus_Hazel0001", subscriptionId: "sub_Hazel0001", active: true, tier: "scale", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Hazelwood Studio", address: "1 Main St, Portland, OR 97201" });
  await putMember(await fresh(), "maya@example.com", "support");
  const { statsId, listId } = await fresh();
  const open = (await readStages(statsId!)).filter((stage) => stage.kind === "open");
  await writeFields(statsId!, [{ id: "level1", name: "Level", type: "text", options: [] }]);
  const added = await addProduct(OWNER, "A course", "", "20", null, null);
  const course = (added as { product: { id: string } }).product.id;
  await setProductCourse(OWNER, course, { id: COURSE, lessons: 1 });
  await saveCourse({ ...emptyCourse(), id: COURSE } as never, ROOM);
  const target = await saveFlow(await fresh(), { name: "Another", trigger: "tagged", tag: "another", active: true, steps: Array.from({ length: 20 }, () => ({ delayHours: 9, action: { do: "wait" } })) } as never, { activate: true });
  const another = target.ok ? target.flows.find((flow) => flow.name === "Another")!.id : "";

  /** One person at the first of two steps of this kind, their only step due, `more` on it: what the job's run cost. */
  const cost = async (name: string, step: Partial<FlowStep>, more: { moved?: boolean; start?: string; before?: (who: string) => void | Promise<void> } = {}): Promise<number> => {
    const store = await fresh();
    const [one, two] = ["a", "b"].map((id) => ({ id: `${id}${Buffer.from(name).toString("hex").slice(0, 15).padEnd(15, "0")}`, delayHours: 0, subject: "", body: "", ...step }));
    const made = await saveFlow(store, { name, trigger: "tagged", tag: `t ${name}`, active: true, steps: [one, { ...two, delayHours: 5 }] } as never, { activate: true });
    if (!made.ok) throw new Error(`${name}: ${made.reason}`);
    const flow = made.flows.find((each) => each.name === name)!;
    // Its two steps change places, so every later step reads when its run last moved.
    if (more.moved) await saveFlow(store, { ...flow, steps: [{ ...flow.steps[1], delayHours: 0 }, { ...flow.steps[0], delayHours: 5 }] } as never, { activate: true });
    const who = `${name.replace(/\W/g, "")}@example.com`;
    await upsertContact(listId!, who, { agreed: true, explicit: true, source: "free" }, ROOM);
    const row = redis.run(["HGET", leadsKey(listId!), who]);
    redis.run(["HSET", leadsKey(listId!), who, JSON.stringify({ ...(JSON.parse(String(row)) as object), tags: ["seen"] })]);
    await writeDeal(statsId!, { id: Buffer.from(name).toString("hex").slice(0, 10).padEnd(10, "0"), title: "A deal", email: who, cents: 0, stage: open[0].id, note: "", createdAt: 1, updatedAt: 1 }, ROOM);
    if (more.start) await enroll(await fresh(), who, { joined: false, tag: more.start });
    await enroll(await fresh(), who, { joined: false, tag: `t ${name}` });
    await more.before?.(who);
    seen.length = 0;
    await sendDueSteps((handle) => storeForHandle(handle), Date.now() + 20_000);
    const spent = commandsOf(seen);
    tried = [...seen];
    const tally = redis.run(["HGETALL", `nl:mail:flowstats:${flow.id}`]) as string[];
    if (name !== "wait") is(`(control) ${name}: the step was done`, tally.includes("acted") || tally.includes("sent"), true);
    await removeFlow(await fresh(), flow.id);
    return spent;
  };

  part("Every kind of step, once");
  const costs: Record<string, number> = {
    wait: await cost("wait", { action: { do: "wait" } }),
    tag: await cost("tag", { action: { do: "tag", tag: "vip" } }),
    untag: await cost("untag", { action: { do: "untag", tag: "seen" } }),
    field: await cost("field", { action: { do: "field", field: "level1", value: "Two" } }),
    note: await cost("note", { action: { do: "note", text: "Said" } }),
    notify: await cost("notify", { action: { do: "notify" } }),
    deal: await cost("deal", { action: { do: "deal", stage: open[1].id, title: "" } }),
    assign: await cost("assign", { action: { do: "assign", assignee: "maya@example.com" } }),
    next: await cost("next", { action: { do: "next", text: "Call", days: 2 } }),
    stop: await cost("stop", { action: { do: "stop", flowId: another } }, { start: "another" }),
    // The workflow it starts is a run of its own, priced with its start.
    start: (await cost("start", { action: { do: "start", flowId: another } })) - RUN_START_COMMANDS,
    rotate: await cost("rotate", { action: { do: "rotate" } }),
  };
  for (const [kind, spent] of Object.entries(costs)) is(`${kind}: ${spent}, within the ${PRICE} a step is priced at`, spent > 0 && spent <= PRICE, true);

  part("A step that tells other tools");
  for (let i = 0; i < MAX_ENDPOINTS; i += 1) {
    const heard = await addEndpoint(await fresh(), `https://tools.example.com/${i}`, ["sequence.step"]);
    if (!heard.ok) throw new Error(heard.message);
  }
  const all = await cost("webhook", { action: { do: "webhook" } });
  // Each delivery is taken from its queue to be tried, inside that try's own allowance (UNIT_COST.webhook).
  const tries = tried.filter((command) => command[0] === "EVAL" && command[3] === "nl:hooks:q");
  is("(control) each endpoint's delivery was tried", tries.length, MAX_ENDPOINTS);
  const told = all - commandsOf(tries);
  is(`with ${MAX_ENDPOINTS} endpoints: ${told}, within the ${PRICE}`, told <= PRICE, true);

  part("A label that starts as many workflows as the plan has");
  const others = ACTIVE_FLOWS_BY_TIER.scale - 2;
  const vips: string[] = [];
  for (let i = 0; i < others; i += 1) {
    const made = await saveFlow(await fresh(), { name: `VIP ${i}`, trigger: "tagged", tag: "vip2", active: true, steps: [{ delayHours: 9, action: { do: "wait" } }] } as never, { activate: true });
    if (!made.ok) throw new Error(made.reason);
    vips.push(made.flows.find((flow) => flow.name === `VIP ${i}`)!.id);
  }
  const label: Partial<FlowStep> = { action: { do: "tag", tag: "vip2" } };
  const day = `nl:wf:day:${listId}:${new Date().toISOString().slice(0, 10)}`;
  const startedToday = (n: number) => { redis.run(["DEL", day]); redis.run(["HSET", day, "started", n]); };
  startedToday(0);
  const inside = await cost("in them", label, { before: async (who) => { await enroll(await fresh(), who, { joined: false, tag: "vip2" }); } });
  is(`they are in all ${others} already: ${inside}`, [inside <= PRICE, (await runsToday(listId!))?.started], [true, others + 1]);
  startedToday(0);
  const full = await cost("day used", label, { before: () => startedToday(DAILY_RUNS_BY_TIER.scale) });
  is(`the day's runs are used: ${full}`, [full <= PRICE, await runsToday(listId!)], [true, { started: DAILY_RUNS_BY_TIER.scale, refused: others }]);
  startedToday(0);
  await cost("two left", label, { before: () => startedToday(DAILY_RUNS_BY_TIER.scale - 2) });
  is("with two left, two start and the rest are counted", await runsToday(listId!), { started: DAILY_RUNS_BY_TIER.scale, refused: others - 2 });
  startedToday(0);
  const room = dataKey(await fresh())!;
  const had = Number(redis.run(["HGET", room, "#"]));
  const stuffed = await cost("no room", label, { before: () => { startedToday(0); redis.run(["HSET", room, "#", 1e13]); } });
  is(`the store's data room is full: ${stuffed}`, [stuffed <= PRICE, await runsToday(listId!)], [true, { started: 0, refused: others }]);
  redis.run(["HSET", room, "#", had]);

  part("A label that starts a long workflow, two short ones and the longest again, with room for one short one");
  for (const id of vips) await removeFlow(await fresh(), id);
  const steps = (n: number) => Array.from({ length: n }, () => ({ delayHours: 9, action: { do: "wait" } }));
  for (const [name, n] of [["Long", 20], ["Short", 1], ["Longer", 20], ["Shorter", 1]] as const) {
    const made = await saveFlow(await fresh(), { name, trigger: "tagged", tag: "vip3", active: true, steps: steps(n) } as never, { activate: true });
    if (!made.ok) throw new Error(made.reason);
  }
  const short = runBytes({ steps: steps(1) } as never);
  const free = async (bytes: number) => { redis.run(["HSET", room, "#", contentRoomFor(await fresh()) - bytes]); };
  const third: Partial<FlowStep> = { action: { do: "tag", tag: "vip3" } };
  // Each start the room refused, and, when asked, somebody else's write that takes what was left right after the first.
  const before = redis.pipeline;
  const most = contentRoomFor(await fresh());
  let refusals = 0;
  let taken = false;
  redis.pipeline = (async (list: (string | number)[][]) => {
    const replies = await before(list);
    const asked = list.length === 1 && String(list[0][1]).startsWith("-- marktmorgen:store-data:v1") && list[0][4] === most && list[0][5] === "0";
    const answer = asked ? (replies as { result?: unknown }[])[0]?.result ?? (replies as unknown[])[0] : null;
    if (Array.isArray(answer) && answer[0] === 0) {
      refusals += 1;
      if (taken) redis.run(["HSET", room, "#", most]);
    }
    return replies;
  }) as typeof redis.pipeline;
  const labeled = async (name: string, bytes: number) => {
    redis.run(["HSET", room, "#", had]);
    refusals = 0;
    const spent = await cost(name, third, { before: async () => { startedToday(0); refusals = 0; await free(bytes); } });
    return [spent, refusals, await runsToday(listId!)] as const;
  };
  const [fits, ...one] = await labeled("room for one", short + 64);
  is(`the short one starts, the others are counted, one refusal: ${fits}`, [fits <= PRICE + RUN_START_COMMANDS, ...one], [true, 1, { started: 1, refused: 3 }]);
  const [none, ...less] = await labeled("one byte less", short + 63);
  is(`one byte less, and none starts: ${none}`, [none <= PRICE, ...less], [true, 1, { started: 0, refused: 4 }]);
  taken = true;
  is("the room taken meanwhile: the second refusal is the last, and all are counted", (await labeled("taken meanwhile", short + 64)).slice(1), [2, { started: 0, refused: 4 }]);
  redis.pipeline = before;
  redis.run(["HSET", room, "#", had]);

  part("The dearest");
  const dearest = await cost("rotate late", { action: { do: "rotate" }, when: { if: "unstarted", productId: course }, otherwise: "end" }, { moved: true });
  is("a deal shared on the team, on a condition on a course, its steps moved since (one more when the product is kept outside the store's own record)", dearest + 1, PRICE);

  part("A deal at its largest, as every one of them is read");
  const wide = "\ud800".repeat(600);
  const address = `${wide.slice(0, 64)}@${wide.slice(0, 185)}.com`;
  const largest = JSON.stringify(parseDeal({ id: "a".repeat(10), title: wide, email: address, cents: 9_999_999_999, stage: open[0].id, note: wide, nextAction: wide.slice(0, 200), dueDate: "2026-12-26", assignee: address, formResponseRef: "f".repeat(64), createdAt: 1_798_000_000, updatedAt: 1_798_000_000 }, open));
  is("(control) it kept every field", Object.keys(JSON.parse(largest) as object).length >= 11, true);
  is(`${Buffer.byteLength(largest)} bytes, within the ${MAX_DEAL_BYTES} it is priced at`, Buffer.byteLength(largest) <= MAX_DEAL_BYTES, true);
  mail.restore();
  done();
}

main().catch((error: unknown) => {
  process.stderr.write(String((error as Error)?.stack ?? error));
  process.exit(1);
});
