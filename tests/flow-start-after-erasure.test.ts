/**
 * A workflow's start that is already under way never writes a deleted person back (issue #4773): their contact was
 * read before the deletion, and the deletion takes their runs, their claim and their queued step away while the start
 * is between two of its own writes. The real enroll, forgetWorkflowPerson and forgetContactPerson run on the memory
 * Redis; the deletion lands right before each write of the start in turn.
 */
import { forgetContactPerson, upsertContact } from "@/lib/contacts";
import { listRuns, openRuns, personOf, readRun, runsToday } from "@/lib/flow-runs";
import { enroll, forgetStoreWorkflows, forgetWorkflowPerson, removeFlow, saveFlow, setFlowActive } from "@/lib/flows";
import { claimHandle, ensureListId, ensureStatsId, setMailSettings, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { suppressCommand } from "@/lib/suppression";
import { ERASURE_SECONDS } from "@/lib/waitlist";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";

type Command = (string | number)[];
const OWNER = "flow-start-erasure@example.test";
const realNow = Date.now;
const original = redis.pipeline;
globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 })) as typeof fetch;

const script = (name: string) => (c: Command) => c[0] === "EVAL" && String(c[1]).startsWith(`-- marktmorgen:${name}\n`);
/** The start's own writes, in their order: the claim, the run and its first step's place in the queue. */
const WRITES: [string, (c: Command) => boolean][] = [
  ["the claim", (c) => c[0] === "SET" && String(c[1]).startsWith("nl:mail:enr:")],
  ["the run", (c) => script("flow-run-open:v1")(c) || (c[0] === "HSET" && String(c[1]).startsWith("nl:wf:run:"))],
  ["the queue", script("flow-queued:v1")],
];

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  await claimHandle(OWNER, "flowstarterase", "Flow Start", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestFlowStart", true);
  await setSubscription(OWNER, { customerId: "cus_FlowStart01", subscriptionId: "sub_FlowStart01", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Flow Start", address: "1 Main St, Portland, OR 97201" });
  const made = await saveFlow((await storeForEmail(OWNER))!, { name: "Welcome", trigger: "joined", steps: [{ delayHours: 0, subject: "Welcome", body: "Hello." }] });
  const flowId = made.ok ? made.flows[0].id : "";
  await setFlowActive((await storeForEmail(OWNER))!, flowId, true);
  const store: Store = (await storeForEmail(OWNER))!;
  const list = store.listId!;
  const join = (email: string) => upsertContact(list, email, { agreed: true, explicit: true, source: "free" }, ROOM);
  const queued = async (email: string) => ((await original.call(redis, [["ZRANGE", "nl:mail:flowq", 0, -1]]))[0] as string[]).filter((m) => m.endsWith(`|${email}`)).length;
  const started = async () => (await runsToday(list))?.started ?? 0;
  /** Every key whose name or text holds the address, or the person's key in a workflow. */
  const traces = (email: string) =>
    redis.keys().filter((key) => {
      const type = redis.run(["TYPE", key]);
      const held =
        type === "string" ? redis.run(["GET", key]) : type === "hash" ? redis.run(["HGETALL", key]) : type === "set" ? redis.run(["SMEMBERS", key])
        : type === "zset" ? redis.run(["ZRANGE", key, 0, -1]) : redis.run(["LRANGE", key, 0, -1]);
      const text = `${key} ${JSON.stringify(held)}`;
      return text.includes(email) || text.includes(personOf(email));
    });
  /** Runs `start` with `land` awaited right before the first write `at` matches. */
  const crossing = async (at: (c: Command) => boolean, land: () => Promise<void>, start: () => Promise<unknown>): Promise<boolean> => {
    let landed = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (!landed && commands.some(at)) {
        landed = true;
        await land();
      }
      return original.call(redis, commands);
    }) as typeof redis.pipeline;
    try {
      await start();
    } finally {
      redis.pipeline = original;
    }
    return landed;
  };

  part("Nobody deleted: the run opens and its first step is queued");
  await join("kept@example.com");
  is("started", await enroll(store, "kept@example.com", { joined: true }), true);
  is("one run, one step", [(await readRun(flowId, personOf("kept@example.com")))?.run.status, await queued("kept@example.com"), await started()], ["running", 1, 1]);

  for (const [what, at] of WRITES) {
    part(`The person is deleted right before ${what}`);
    const email = `before-${what.replace("the ", "")}@example.com`;
    await join(email);
    const today = await started();
    const erase = async () => {
      await original.call(redis, [suppressCommand(list, email)]);
      await forgetWorkflowPerson(store, email);
      await forgetContactPerson(list, email);
    };
    let answer: boolean | null = null;
    is("the deletion landed", await crossing(at, erase, async () => { answer = await enroll(store, email, { joined: true }); }), true);
    // Nothing failed: a caller has no start to try again.
    is("the start says so", answer, true);
    is("they have no run", await readRun(flowId, personOf(email)), null);
    is("nor a step in the queue", await queued(email), 0);
    is("nothing of theirs is left", traces(email), []);
    // The queue's own refusal, as before, does not give the day's place back.
    is("the day's count", (await started()) - today, what === "the queue" ? 1 : 0);
  }

  part("The first step is queued between two of the deletion's own commands");
  {
    // The deletion's commands go in one request, and Redis may run another request's between any two of them.
    const between = async (email: string, after: number): Promise<number> => {
      let sent = 0, open = false;
      redis.pipeline = (async (commands: Command[]) => {
        if (open || !commands.some(WRITES.find(([what]) => what === "the queue")![1])) return original.call(redis, commands);
        open = true;
        let queue: unknown[] | null = null;
        redis.pipeline = (async (own: Command[]) => {
          const replies: unknown[] = [];
          for (const one of own) {
            if (one[0] === "DEL" || one[0] === "ZREM") {
              if (sent === after) queue = await original.call(redis, commands);
              sent += 1;
            }
            replies.push(...(await original.call(redis, [one])));
          }
          return replies;
        }) as typeof redis.pipeline;
        await original.call(redis, [suppressCommand(list, email)]);
        await forgetWorkflowPerson(store, email);
        redis.pipeline = original;
        await forgetContactPerson(list, email);
        return queue ?? original.call(redis, commands);
      }) as typeof redis.pipeline;
      try {
        await enroll(store, email, { joined: true });
      } finally {
        redis.pipeline = original;
      }
      return sent;
    };
    await join("count@example.com");
    const steps = await between("count@example.com", -1);
    is("(control) the deletion has several commands", steps > 4, true);
    const left: string[][] = [];
    for (let after = 0; after < steps; after += 1) {
      const email = `between-${after}@example.com`;
      await join(email);
      await between(email, after);
      left.push(traces(email));
    }
    is("nothing of theirs is left, wherever it lands", left.flat(), []);
  }

  part("The creator takes them out of the workflows only, with no deletion's mark");
  {
    const email = "taken-out@example.com";
    await join(email);
    const landed = await crossing(WRITES[1][1], async () => { await forgetWorkflowPerson(store, email); }, () => enroll(store, email, { joined: true }));
    is("they are not put back in", [landed, await readRun(flowId, personOf(email)), await queued(email)], [true, null, 0]);
  }

  part("A deletion long over does not stop a start");
  for (const [ago, status] of [[ERASURE_SECONDS + 60, "running"], [ERASURE_SECONDS - 60, null]] as const) {
    const email = `ago-${ago}@example.com`;
    await join(email);
    await original.call(redis, [suppressCommand(list, email, Math.floor(realNow() / 1000) - ago)]);
    await enroll(store, email, { joined: true });
    is(`${ago} seconds ago`, (await readRun(flowId, personOf(email)))?.run.status ?? null, status);
  }

  part("A start that ran long looks back that much further");
  {
    const email = "slow@example.com";
    await join(email);
    const at = Math.floor(realNow() / 1000);
    // The deletion's mark, then the start stays an hour before its run is opened: longer than ERASURE_SECONDS alone.
    const landed = await crossing(WRITES[0][1], async () => {
      await original.call(redis, [suppressCommand(list, email, at)]);
      redis.advance(3_000_000);
      Date.now = () => realNow() + 3_000_000;
    }, () => enroll(store, email, { joined: true }));
    Date.now = realNow;
    is("refused", [landed, await readRun(flowId, personOf(email))], [true, null]);
  }

  part("A mark that is not a second refuses, and an answer that is not known throws");
  {
    const email = "odd@example.com";
    await join(email);
    await original.call(redis, [suppressCommand(list, email, "soon" as unknown as number)]);
    await enroll(store, email, { joined: true });
    is("refused", await readRun(flowId, personOf(email)), null);
    for (const reply of [[], [1], ["1", 0, 1], [null, 0, 1]]) {
      redis.pipeline = (async () => reply) as unknown as typeof redis.pipeline;
      const outcome = await openRuns(flowId, list, [{ email, claimKey: "k" }], { claim: "pending", erasedWithin: 900 }).catch((error) => error);
      redis.pipeline = original;
      is(`${JSON.stringify(reply)} throws`, outcome instanceof Error, true);
    }
    is("nobody else was touched", (await listRuns(flowId, 50)).length, 2);
  }

  part("The store's list of workflows: one that does not read is not known, half an emoji in a name still reads");
  {
    const key = `nl:mail:flows:${list}`;
    const kept = String(redis.run(["GET", key]));
    is("(control) the list is there", kept.includes(flowId), true);
    const open = async (email: string, held: string) => {
      redis.run(["SET", key, held]);
      redis.run(["SET", "a-claim", "pending"]);
      const answer = await openRuns(flowId, list, [{ email, claimKey: "a-claim" }], { claim: "pending", erasedWithin: 900 }).catch((error) => (error as Error).name);
      redis.run(["SET", key, kept]);
      return [answer, (await readRun(flowId, personOf(email)))?.run.status ?? null, redis.run(["GET", "a-claim"])];
    };
    // The start is not said to be refused: its claim stays, and the caller hears that it is not known.
    is("cut short", await open("cut@example.com", kept.slice(0, -2)), ["UnknownReplyError", null, "pending"]);
    is("not a list", await open("null@example.com", "null"), ["UnknownReplyError", null, "pending"]);
    // A name kept to 80 characters can end in half an emoji, which Redis's cjson refuses unless it is replaced first
    // (scripts/test_flow_run_open_redis.py, on a real Redis).
    const half = kept.replace('"name":"Welcome"', `"name":"${"x".repeat(79)}\\ud83c"`);
    is("(control) half an emoji is in the list", half !== kept, true);
    is("half an emoji", await open("half@example.com", half), [[true], "running", "pending"]);
  }

  // Issue #6031: the start is on no list between its claim and its run, so a deletion that looks for runs misses it.
  for (const [who, take] of [["workflow is removed", (id: string) => removeFlow(store, id)], ["store's workflows are deleted", () => forgetStoreWorkflows(store)]] as const) {
    for (const [what, at] of WRITES) {
      part(`The ${who} right before ${what}`);
      const again = await saveFlow(store, { name: "Once more", trigger: "joined", steps: [{ delayHours: 0, subject: "Welcome", body: "Hello." }] });
      const id = again.ok ? again.flows.find((flow) => flow.name === "Once more")!.id : "";
      for (const flow of again.ok ? again.flows : []) await setFlowActive(store, flow.id, flow.id === id);
      const email = `${who.slice(0, 5).trim()}-${what.replace("the ", "")}@example.com`;
      await join(email);
      const landed = await crossing(at, async () => { await take(id); }, () => enroll(store, email, { joined: true }));
      const kept = traces(email).filter((key) => /^nl:(wf:|mail:(enr:|flow))/.test(key));
      is("it landed, and nothing of the person stays in any workflow", [landed, kept], [true, []]);
    }
    // And the other way around: the start, held right before its run, goes on between each two commands of the deletion.
    part(`A start goes on in the middle, when the ${who}`);
    const left: [number, string[]][] = [];
    let steps = 0;
    for (let nth = 0; nth <= steps; nth += 1) {
      const again = await saveFlow(store, { name: "Once more", trigger: "joined", steps: [{ delayHours: 0, subject: "Welcome", body: "Hello." }] });
      const id = again.ok ? again.flows.find((flow) => flow.name === "Once more")!.id : "";
      for (const flow of again.ok ? again.flows : []) await setFlowActive(store, flow.id, flow.id === id);
      const email = `${who.slice(0, 5).trim()}-middle-${nth}@example.com`;
      await join(email);
      let go = () => {};
      const gate = new Promise<void>((resolve) => { go = resolve; });
      let reached = () => {};
      const held = new Promise<void>((resolve) => { reached = resolve; });
      let going = false;
      let seen = 0;
      let start: Promise<unknown> = Promise.resolve();
      redis.pipeline = (async (commands: Command[]) => {
        if (commands.some(WRITES[0][1])) {
          reached();
          await gate;
        } else if (going && seen++ === nth) {
          going = false;
          go();
          await start;
        }
        return original.call(redis, commands);
      }) as typeof redis.pipeline;
      try {
        start = enroll(store, email, { joined: true });
        await held;
        going = true;
        await take(id);
      } finally {
        redis.pipeline = original;
      }
      // Still to go: this deletion had no more commands than `nth`, so the ones before were all of them.
      if (going) {
        go();
        await start;
        break;
      }
      steps = nth + 1;
      const kept = traces(email).filter((key) => /^nl:(wf:|mail:(enr:|flow))/.test(key));
      if (kept.length) left.push([nth, kept]);
    }
    is("nothing of the person stays, wherever it goes on", [steps > 3, left], [true, []]);
  }
}

main().then(done, (error) => { console.log(error); process.exit(1); });
