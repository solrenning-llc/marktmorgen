/**
 * Rule 24 (CX-123): lib/host-claims.ts reads every Redis reply in its exact shape.
 *
 * - confirmClaim (a paid team booking): the claim and the list's lifetime are one step. Any answer but its exact 1 is
 *   unknown: the same step is sent once more, and then the lifetime and the claim are read back; only what is still not
 *   confirmed throws, so lib/calls.ts logs it. A paid booking's claim is never left a hold that lapses (and lets another
 *   store book the same host at the same hour) on a lost reply alone. And it never cuts short how long the list lasts,
 *   whichever of two bookings confirmed at once writes last (#5974), nor is it taken for kept on a list that ended.
 * - claimHosts: only the script's exact {1, 0} takes the time; any other shape is a refusal ("invalid").
 * - readClaims: a list that is not exactly a list of strings throws, so no time is shown as free.
 * - releaseClaim: an HDEL reply that is not a count throws.
 * The healthy and confirmed-empty paths are unchanged.
 */
import { CLAIM_HOST_COMMANDS, CLAIM_HOST_TIMES, CONFIRM_HOST_CLAIM, CONFIRM_HOST_COMMANDS, CONFIRM_HOST_COMMANDS_MOST, claimHosts, claimsKey, confirmClaim, newClaimId, readClaims, releaseClaim } from "@/lib/host-claims";
import { MAX_MOVES } from "@/lib/call-setup";
import { CALL_ORDER_UNITS } from "@/lib/order-rules";
import { UnknownReplyError } from "@/lib/redis-reply";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { BOOK_CATCH_UP_COMMANDS, ORDER_COMPUTE } from "./plan-cost-registry";
import { COMMAND } from "./traffic-cost";
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";

const HOST = "0123456789abcdef01234567";
const HOST2 = "fedcba9876543210fedcba98";
const now = Date.UTC(2026, 10, 10, 12, 0, 0);
const start = now + 3 * 86_400_000;
const end = start + 3_600_000;
const host = { id: HOST, gapMs: 0, day: [start - 3_600_000, start + 8 * 3_600_000] as [number, number], cap: 10 };
const real = redis.pipeline.bind(redis);

/** What a command is called here: the step that keeps a paid claim is KEEP, any other its verb. */
const named = (command: (string | number)[]): string => (command[0] === "EVAL" && command[1] === CONFIRM_HOST_CLAIM ? "KEEP" : String(command[0]));

/** Answers `verb`'s pipelines with `shape` without running them. */
function instead(verb: string, shape: unknown): void {
  redis.pipeline = (async (commands: (string | number)[][]) => (named(commands[0]) === verb ? shape : real(commands))) as typeof redis.pipeline;
}
async function rejects(run: () => Promise<unknown>): Promise<boolean> {
  try {
    await run();
    return false;
  } catch {
    return true;
  } finally {
    redis.pipeline = real;
  }
}
type Plan = (commands: (string | number)[][], run: () => Promise<unknown[]>, sent: Record<string, number>) => Promise<unknown>;
/** Hands every pipeline to `plan` (which may run it for real), and lists each command's name as it was sent. */
function scripted(plan: Plan): string[] {
  const names: string[] = [];
  const counts: Record<string, number> = {};
  redis.pipeline = (async (commands: (string | number)[][]) => {
    for (const c of commands) names.push(named(c));
    const first = named(commands[0]);
    counts[first] = (counts[first] ?? 0) + 1;
    return plan(commands, () => real(commands), counts);
  }) as typeof redis.pipeline;
  return names;
}
/** Runs `run` with console.error captured, then puts the real pipeline back. */
async function logged(run: () => Promise<unknown>): Promise<{ threw: boolean; error: unknown; lines: string[] }> {
  const lines: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  try {
    await run();
    return { threw: false, error: null, lines };
  } catch (error) {
    return { threw: true, error, lines };
  } finally {
    console.error = original;
    redis.pipeline = real;
  }
}
const storeB = (at: number) => claimHosts({ hosts: [host], start, end, claim: newClaimId(), until: 0, ref: "callsB:p9", now: at });
const storeB2 = (at: number) => claimHosts({ hosts: [{ ...host, id: HOST2 }], start, end, claim: newClaimId(), until: 0, ref: "callsB:p9", now: at });

async function main(): Promise<void> {
  part("confirmClaim: a step never answered as asked, that never ran, throws");
  for (const shape of [[], [undefined], [null], ["QUEUED"], ["1"], [0], [2], [true], [1.5], [[1]], [1, 1], "1", null] as unknown[]) {
    redis.clear();
    const claim = newClaimId();
    await claimHosts({ hosts: [host], start, end, claim, until: now + 40 * 60_000, ref: "callsA:p1", now });
    const sent = scripted(async (commands, run) => (named(commands[0]) === "KEEP" ? shape : run()));
    const logs = await logged(() => confirmClaim([HOST], claim, start, end, "callsA:p1"));
    is(`answered ${JSON.stringify(shape)}: confirmClaim throws UnknownReplyError`, logs.error instanceof UnknownReplyError, true);
    is(`answered ${JSON.stringify(shape)}: sent twice, never a third time, and read back, the lifetime first`, sent.join(" "), "KEEP KEEP PTTL HGET");
    is(`answered ${JSON.stringify(shape)}: it is logged`, logs.lines.some((l) => l.includes("host claim")), true);
  }

  part("confirmClaim: answers lost, or steps that never ran");
  for (const before of ["hold", "absent"] as const) {
    for (const [name, plan, sentAs, threw] of [
      ["the 1st landed and its answer was lost", ["lost", "runs"], "KEEP KEEP", false],
      ["the 1st never ran", ["never", "runs"], "KEEP KEEP", false],
      ["both landed and both answers were lost", ["lost", "lost"], "KEEP KEEP PTTL HGET", false],
      ["the 1st never ran, and the 2nd landed with its answer lost", ["never", "lost"], "KEEP KEEP PTTL HGET", false],
      ["the 1st landed, its answer lost, and the 2nd never ran", ["lost", "never"], "KEEP KEEP PTTL HGET", false],
      ["neither ran", ["never", "never"], "KEEP KEEP PTTL HGET", true],
    ] as [string, string[], string, boolean][]) {
      redis.clear();
      const claim = newClaimId();
      if (before === "hold") await claimHosts({ hosts: [host], start, end, claim, until: now + 40 * 60_000, ref: "callsA:p1", now });
      const sent = scripted(async (commands, run, n) => {
        if (named(commands[0]) !== "KEEP") return run();
        const fate = plan[n.KEEP - 1];
        if (fate === "never") throw new Error("no answer");
        const replies = await run();
        return fate === "lost" ? [] : replies;
      });
      const logs = await logged(() => confirmClaim([HOST], claim, start, end, "callsA:p1"));
      is(`${before}, ${name}: ${threw ? "it throws" : "confirmed"}`, [logs.threw, sent.join(" ")], [threw, sentAs]);
      const mine = ((await readClaims([HOST], now + 41 * 60_000)).get(HOST) ?? []).filter((c) => c.claim === claim).map((c) => c.until);
      is(`${before}, ${name}: the claim, after the hold's time`, mine, threw ? [] : [0]);
      if (threw) continue;
      is(`${before}, ${name}: store B is refused after the hold's time`, (await storeB(now + 41 * 60_000)).ok, false);
      is(`${before}, ${name}: the list has a lifetime`, Number((await real([["PTTL", claimsKey(HOST)]]))[0]) > 0, true);
    }
  }

  part("confirmClaim: read back, only a lifetime long enough and the paid value confirm it");
  for (const [name, reads, threw] of [
    ["as it is", (r: unknown[]) => r, false],
    ["no answer", () => [], true],
    ["one answer", (r: unknown[]) => r.slice(0, 1), true],
    ["the lifetime as text", (r: unknown[]) => [String(r[0]), r[1]], true],
    ["a lifetime that is not whole", (r: unknown[]) => [Number(r[0]) + 0.5, r[1]], true],
    ["no lifetime", (r: unknown[]) => [-1, r[1]], true],
    ["no list", (r: unknown[]) => [-2, r[1]], true],
    ["a lifetime two minutes short", (r: unknown[]) => [Number(r[0]) - 120_000, r[1]], true],
    ["a lifetime half a minute short", (r: unknown[]) => [Number(r[0]) - 30_000, r[1]], false],
    ["no claim", (r: unknown[]) => [r[0], null], true],
    ["the claim as a hold", (r: unknown[]) => [r[0], String(r[1]).replace("|0|", "|5|")], true],
    ["the claim paid for at another start", (r: unknown[]) => [r[0], `${start + 7_200_000}|${end + 7_200_000}|0|callsA:p1`], true],
    ["the claim at the same start and another end", (r: unknown[]) => [r[0], `${start}|${end + 1}|0|callsA:p1`], true],
  ] as [string, (r: unknown[]) => unknown[], boolean][]) {
    redis.clear();
    scripted(async (commands, run) => {
      const replies = await run();
      return named(commands[0]) === "KEEP" ? [] : reads(replies);
    });
    is(`${name}: ${threw ? "it throws" : "confirmed"}`, (await logged(() => confirmClaim([HOST], newClaimId(), start, end, "callsA:p1"))).threw, threw);
  }

  part("confirmClaim: one step for each host, and each host's answer is its own");
  {
    redis.clear();
    const healthy = scripted(async (_, run) => run());
    await confirmClaim([HOST, HOST2], newClaimId(), start, end, "callsA:p1");
    is("two hosts, both answered", healthy.join(" "), "KEEP KEEP");
    const asked: string[] = [];
    let first = true;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!first) asked.push(...commands.map((c) => `${named(c)} ${c[3]}`));
      const replies = await real(commands);
      if (first) replies[1] = undefined;
      first = false;
      return replies;
    }) as typeof redis.pipeline;
    await logged(() => confirmClaim([HOST, HOST2], newClaimId(), start, end, "callsA:p1"));
    is("the 2nd host's is not answered: only its own is sent again", asked.join(), `KEEP ${claimsKey(HOST2)}`);
  }

  const day = 86_400_000;
  const book = (days: number) => confirmClaim([HOST], newClaimId(), Date.now() + days * day, Date.now() + days * day + 3_600_000, "callsA:p1");

  part("what they cost, in commands: the script and every command inside it");
  {
    const sent = async (run: () => Promise<unknown>) => {
      let commands = 0;
      redis.scriptCalls = 0;
      redis.pipeline = (async (list: (string | number)[][]) => ((commands += list.length), real(list))) as typeof redis.pipeline;
      await run();
      redis.pipeline = real;
      return commands + redis.scriptCalls;
    };
    const inside = (script: string) => script.split("redis.call(").length - 1;
    redis.clear();
    is("a claim that begins its list", await sent(() => book(30)), CONFIRM_HOST_COMMANDS);
    // For a nearer call: with the same lifetime, the second would write it again whenever a millisecond passed between them.
    is("one on a list that lasts", await sent(() => book(1)), CONFIRM_HOST_COMMANDS - 1);
    is("the most that each script calls for a host, which is every call written in it", [1 + inside(CLAIM_HOST_TIMES), 1 + inside(CONFIRM_HOST_CLAIM)], [CLAIM_HOST_COMMANDS, CONFIRM_HOST_COMMANDS]);
    is("with every answer lost: the step twice, and the two reads", CONFIRM_HOST_COMMANDS_MOST, 2 * CONFIRM_HOST_COMMANDS + 2);
    // The registry's own-call-host-claims: the hold, the confirmation and its diary entry, and every move, answers lost.
    const hold = 1 + CLAIM_HOST_COMMANDS, confirmed = 1 + CONFIRM_HOST_COMMANDS_MOST, move = hold + CONFIRM_HOST_COMMANDS_MOST + 1;
    is("a whole booking of the owner's time, with the moves it may make, is under a quarter of what its order is priced at", (hold + confirmed + MAX_MOVES * move) * COMMAND < (CALL_ORDER_UNITS * ORDER_COMPUTE) / 4, true);
    // A move that is refused is not counted among those it may make, so it may be tried again: each try pays for a whole
    // reading of the times first (app/api/store/book/move), whose catch-up of other bookings a move does not make.
    is("a move tried and refused sends no more than the catch-up it paid for and does not make", move <= BOOK_CATCH_UP_COMMANDS, true);
    const calls = readFileSync("lib/calls.ts", "utf8");
    const moving = calls.slice(calls.indexOf("export async function moveBooking("), calls.indexOf("\n}\n", calls.indexOf("export async function moveBooking(")));
    is("which it does not", [moving.includes("await readBusy("), moving.includes("catchUpBookings")], [true, false]);
  }

  const old = ["HSET", claimsKey(HOST), "old", "1|2|0|callsB:p9"];
  const holdFor = (days: number) => {
    const at = Date.now() + days * day;
    return claimHosts({ hosts: [{ ...host, day: [at - 1, at + day] }], start: at, end: at + 3_600_000, claim: newClaimId(), until: 0, ref: "callsA:p1" });
  };
  const left = async () => Math.round(Number((await real([["PTTL", claimsKey(HOST)]]))[0]) / day);
  const kept = async () => (await readClaims([HOST])).get(HOST)?.filter((c) => c.ref === "callsA:p1").length;

  part("confirmClaim: the list lasts as long as its latest booking needs, whichever of the two at once goes first (#5974)");
  {
    // What was there before: nothing, a list about to end, one that never ends, and one that lasts longer than both need.
    const before: [string, (string | number)[][], number][] = [
      ["no list", [], 32],
      ["a list about to end", [old, ["PEXPIRE", claimsKey(HOST), 60_000]], 32],
      ["a list with no lifetime", [old], 32],
      ["a list that lasts longer", [old, ["PEXPIRE", claimsKey(HOST), 60 * day]], 60],
    ];
    const caller = new AsyncLocalStorage<number>();
    /** Runs the two at once with their commands one by one, `order` saying whose is next while both have one (a bit each). */
    async function together(runs: (() => Promise<unknown>)[], order: number): Promise<void> {
      const waiting: ((() => void) | undefined)[] = [];
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const replies: unknown[] = [];
        for (const command of commands) {
          await new Promise<void>((go) => (waiting[caller.getStore()!] = go));
          replies.push(...(await real([command])));
        }
        return replies;
      }) as typeof redis.pipeline;
      let going = runs.length;
      const all = Promise.all(runs.map((run, i) => caller.run(i, () => run().finally(() => (going -= 1)))));
      for (let turn = 0; going > 0; ) {
        await new Promise((next) => setImmediate(next));
        const one = waiting[0] && waiting[1] ? (order >> turn++) & 1 : waiting[0] ? 0 : 1;
        const go = waiting[one];
        waiting[one] = undefined;
        go?.();
      }
      await all;
      redis.pipeline = real;
    }
    for (const [name, make, days] of before) {
      const beside: [string, () => Promise<unknown>, () => Promise<unknown>][] = [
        ["two confirmed, for calls in 30 days and in 1", () => book(30), () => book(1)],
        ["one confirmed for a call in 1 day while another store takes the host for one in 30", () => holdFor(30), () => book(1)],
      ];
      for (const [what, far, near] of beside) {
        const ends = new Set<string>();
        for (let order = 0; order < 64; order += 1) {
          redis.clear();
          if (make.length) await real(make);
          await together([far, near], order);
          ends.add(`${await left()} days, ${await kept()} kept`);
        }
        is(`${name}, ${what}, in every order`, [...ends], [`${days} days, 2 kept`]);
      }
    }
  }

  part("confirmClaim: a list that ends while the claim is being confirmed never takes the paid claim with it, answers lost or not");
  for (const again of [false, true]) {
    // Each of the steps runs, runs and loses its answer, or never runs; the reads are the two after them.
    for (const plan of ["runs", "lost runs", "never runs", "lost lost", "never lost", "lost never"]) {
      const wrong: string[] = [];
      for (const at of [0, 1, 2, 3]) {
        redis.clear();
        let ends = 0;
        await real([old, ["PEXPIRE", claimsKey(HOST), 1_000]]);
        let done = 0, steps = 0;
        redis.pipeline = (async (commands: (string | number)[][]) => {
          const replies: unknown[] = [];
          let answered = true;
          for (const command of commands) {
            // Its time comes just before the command numbered `at`, unless something has made it last by then.
            if (done++ === at && Number((await real([["PTTL", claimsKey(HOST)]]))[0]) <= 1_000) {
              await real([["DEL", claimsKey(HOST)]]);
              ends += 1;
              if (again && !(await claimHosts({ hosts: [{ ...host, day: [0, 1] }], start: Date.now() + day, end: Date.now() + day + 3_600_000, claim: newClaimId(), until: 0, ref: "callsB:p9" })).ok) wrong.push("the other store is refused");
            }
            const fate = named(command) === "KEEP" ? plan.split(" ")[steps++] : "runs";
            if (fate !== "runs") answered = false;
            if (fate !== "never") replies.push(...(await real([command])));
          }
          return answered ? replies : [];
        }) as typeof redis.pipeline;
        const ended = await logged(() => book(5));
        const listed = (await readClaims([HOST])).get(HOST) ?? [];
        const there = listed.some((c) => c.start > Date.now() + 4 * day && c.until === 0);
        // Where the list ended, the other store's claim is on the one after it.
        if (at === 0 && ends !== 1) wrong.push("the list never ended");
        if (listed.filter((c) => c.ref === "callsB:p9" && c.start > Date.now()).length !== (again ? ends : 0)) wrong.push(`before command ${at + 1}: the other store's claim`);
        if (ended.threw || !there || (await left()) !== 7) wrong.push(`before command ${at + 1}: ${ended.threw ? "it throws" : "confirmed"}, ${there ? "there" : "gone"}, ${await left()} days`);
      }
      is(`${plan}${again ? ", and another store begins the list again" : ""}: confirmed, there, and for 7 days, whenever it ends`, wrong, []);
    }
  }

  part("confirmClaim: read back, a claim on a list that ended since is not taken for kept because another store began one that lasts");
  {
    redis.clear();
    const claim = newClaimId();
    let steps = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies: unknown[] = [];
      for (const command of commands) {
        if (named(command) === "KEEP") {
          // A write of the claim alone, with no lifetime of its own, as one kept by hand would be; the answers are lost.
          if (steps++ === 1) await real([["HSET", claimsKey(HOST), claim, `${start}|${end}|0|callsA:p1`], ["PEXPIRE", claimsKey(HOST), 1_000]]);
          return [];
        }
        replies.push(...(await real([command])));
        // The list ends right after the first of the two reads.
        if (replies.length === 1) await real([["DEL", claimsKey(HOST)], ["HSET", claimsKey(HOST), "k9", `${start}|${end}|0|callsB:p9`], ["PEXPIRE", claimsKey(HOST), 90 * day]]);
      }
      return replies;
    }) as typeof redis.pipeline;
    is("it throws", (await logged(() => confirmClaim([HOST], claim, start, end, "callsA:p1"))).threw, true);
  }

  part("a group booking: the 1st host's step and its retry fail; the 2nd host is still confirmed, then the call throws");
  {
    redis.clear();
    const claim = newClaimId();
    const both = [host, { ...host, id: HOST2 }];
    await claimHosts({ hosts: both, start, end, claim, until: now + 40 * 60_000, ref: "callsA:p1", now });
    // The first pipeline (both hosts) is lost and does not land; every step for host 1 alone fails too.
    const sent = scripted(async (commands, run) =>
      named(commands[0]) === "KEEP" && (commands.length > 1 || commands[0][3] === claimsKey(HOST)) ? [] : run(),
    );
    const logs = await logged(() => confirmClaim([HOST, HOST2], claim, start, end, "callsA:p1"));
    is("confirmClaim throws UnknownReplyError", logs.error instanceof UnknownReplyError, true);
    is("the 1st host is read back, and the 2nd sent once more", sent.slice(2).join(" "), "KEEP PTTL HGET KEEP");
    is("the 2nd host's paid claim is kept with until 0", ((await readClaims([HOST2], now + 41 * 60_000)).get(HOST2) ?? []).filter((c) => c.claim === claim).map((c) => c.until).join(), "0");
    is("store B is refused on the 2nd host after the hold's time", (await storeB2(now + 41 * 60_000)).ok, false);
    const [ttl] = await real([["PTTL", claimsKey(HOST2)]]);
    is("the 2nd host's list has a lifetime", typeof ttl === "number" && ttl > 0, true);
    is("the 1st host is still a hold, not taken for paid", ((await readClaims([HOST], now)).get(HOST) ?? []).filter((c) => c.claim === claim).map((c) => c.until).join(), String(now + 40 * 60_000));

    // The caller's retry, on healthy replies: idempotent for the host already confirmed, and it confirms the rest.
    const again = scripted(async (_, run) => run());
    const retry = await logged(() => confirmClaim([HOST, HOST2], claim, start, end, "callsA:p1"));
    is("retry: confirmClaim resolves, one step a host", [retry.threw, again.join(" ")], [false, "KEEP KEEP"]);
    const after = await readClaims([HOST, HOST2], now + 41 * 60_000);
    is("retry: both hosts' paid claims kept with until 0, once each", [HOST, HOST2].map((id) => (after.get(id) ?? []).filter((c) => c.claim === claim).map((c) => c.until).join()).join(";"), "0;0");
    is("retry: store B is refused on the 1st host after the hold's time", (await storeB(now + 41 * 60_000)).ok, false);
  }

  part("control: confirmClaim on healthy replies keeps the host taken, with a lifetime");
  redis.clear();
  const paid = newClaimId();
  await claimHosts({ hosts: [host], start, end, claim: paid, until: now + 40 * 60_000, ref: "callsA:p1", now });
  await confirmClaim([HOST], paid, start, end, "callsA:p1");
  is("store B is refused after the hold's time", (await storeB(now + 41 * 60_000)).ok, false);
  is("the paid claim is kept with until 0", ((await readClaims([HOST], now + 41 * 60_000)).get(HOST) ?? []).map((c) => c.until).join(), "0");
  redis.clear();
  const fresh = newClaimId();
  await confirmClaim([HOST], fresh, start, end, "callsA:p1");
  const [ttl] = await real([["PTTL", claimsKey(HOST)]]);
  is("a list written anew by confirmClaim gets a lifetime", typeof ttl === "number" && ttl > 0, true);

  part("claimHosts: only the script's exact {1, 0} takes the time");
  for (const shape of [[1], ["1", "0"], [true, 0], [1, 0, 9], [1, "x"], [1.0000001, 0]] as unknown[]) {
    redis.clear();
    instead("EVAL", [shape]);
    const result = await claimHosts({ hosts: [host], start, end, claim: newClaimId(), until: 0, ref: "callsA:p1", now });
    redis.pipeline = real;
    is(`EVAL answered ${JSON.stringify(shape)}: refused as invalid`, JSON.stringify(result), JSON.stringify({ ok: false, reason: "invalid", host: 0 }));
  }
  part("control: claimHosts on the real script");
  redis.clear();
  is("a free host is taken", (await claimHosts({ hosts: [host], start, end, claim: newClaimId(), until: 0, ref: "callsA:p1", now })).ok, true);
  is("the same hour is refused as taken", JSON.stringify(await storeB(now)), JSON.stringify({ ok: false, reason: "taken", host: 0 }));
  redis.clear();
  is(
    "a full day is refused as cap",
    JSON.stringify(await claimHosts({ hosts: [{ ...host, cap: 0 }], start, end, claim: newClaimId(), until: 0, ref: "callsA:p1", now })),
    JSON.stringify({ ok: false, reason: "cap", host: 0 }),
  );

  part("readClaims: a reply not exactly a list of strings throws (no time is shown as free)");
  redis.clear();
  await claimHosts({ hosts: [host], start, end, claim: newClaimId(), until: 0, ref: "callsA:p1", now });
  for (const shape of [[], [null], ["x"], [{}], [[1, 2]], [["k"]], [[], []]] as unknown[][]) {
    instead("HGETALL", shape);
    is(`HGETALL answered ${JSON.stringify(shape)}: readClaims throws`, await rejects(() => readClaims([HOST], now)), true);
  }
  is("control: the booked claim is read", ((await readClaims([HOST], now)).get(HOST) ?? []).length, 1);
  redis.clear();
  is("control: a host with no list (confirmed empty) has no claims", JSON.stringify([...(await readClaims([HOST], now)).entries()]), JSON.stringify([[HOST, []]]));

  part("releaseClaim: an HDEL reply not exactly a count throws");
  for (const shape of [[], [null], ["QUEUED"], [1, 1]] as unknown[][]) {
    instead("HDEL", shape);
    is(`HDEL answered ${JSON.stringify(shape)}: releaseClaim throws`, await rejects(() => releaseClaim([HOST], newClaimId())), true);
  }
  part("control: releaseClaim on a healthy reply lets the time go");
  redis.clear();
  const held = newClaimId();
  await claimHosts({ hosts: [host], start, end, claim: held, until: now + 40 * 60_000, ref: "callsA:p1", now });
  await releaseClaim([HOST], held);
  is("store B takes the released hour", (await storeB(now)).ok, true);
  const two = [newClaimId(), newClaimId()];
  for (const claim of two) await redis.pipeline([["HSET", claimsKey(HOST), claim, `${Date.now()}|${Date.now() + 1}|0|r:p`]]);
  await releaseClaim([HOST], two[0], "not a claim's id");
  is("claims of which one has no id of a claim are not asked for, any of them", await redis.pipeline([["HEXISTS", claimsKey(HOST), two[0]], ["HEXISTS", claimsKey(HOST), two[1]]]), [1, 1]);
  await releaseClaim([HOST], ...two);
  is("several are let go together", await redis.pipeline([["HEXISTS", claimsKey(HOST), two[0]], ["HEXISTS", claimsKey(HOST), two[1]]]), [0, 0]);

  part("a booking's own claims at its other times never refuse its new one, nor count for the day");
  redis.clear();
  const [mine, moved, other] = [newClaimId(), newClaimId(), newClaimId()];
  const take = (claim: string, from: number, cap: number, own?: string[]) =>
    claimHosts({ hosts: [{ ...host, cap }], start: from, end: from + 3_600_000, claim, until: 0, ref: "callsA:p1", own, now });
  is("control: the booking's first time", (await take(mine, start, 1)).ok, true);
  is("control: half into it, under another id, is refused", await take(moved, start + 1_800_000, 9), { ok: false, reason: "taken", host: 0 });
  is("naming a claim that is not in the way changes nothing", await take(moved, start + 1_800_000, 9, [other]), { ok: false, reason: "taken", host: 0 });
  is("control: later the same day, the day is full", await take(moved, start + 7_200_000, 1), { ok: false, reason: "cap", host: 0 });
  is("named as its own, neither refuses it", (await take(moved, start + 1_800_000, 1, [other, mine])).ok, true);
  is("and both times stay taken", (await readClaims([HOST], now)).get(HOST)?.map((c) => c.claim).sort(), [mine, moved].sort());
  for (const odd of ["", `${mine},${other}`]) {
    redis.clear();
    await redis.pipeline([["HSET", claimsKey(HOST), odd, `${start}|${end}|0|callsA:p1`]]);
    is(`an entry named "${odd ? "two ids" : ""}" is nobody's own: its time stays taken`, [await take(moved, start, 9), await take(moved, start, 9, [mine, other])], [{ ok: false, reason: "taken", host: 0 }, { ok: false, reason: "taken", host: 0 }]);
  }
  redis.clear();
  await take(mine, start, 9);
  for (const odd of ["", "legacy", `${mine},${other}`]) {
    const asked: unknown[] = [];
    const real = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      asked.push(...commands);
      return real.call(redis, commands);
    }) as typeof redis.pipeline;
    const answer = await take(moved, start, 9, [mine, odd]).finally(() => { redis.pipeline = real; });
    is(`its own claims named as "${odd ? odd.replace(mine, "one").replace(other, "two") : ""}", which is no claim's id: refused before anything is asked`, [answer, asked], [{ ok: false, reason: "invalid", host: 0 }, []]);
  }
  is("and nothing was taken", (await readClaims([HOST], now)).get(HOST)?.map((c) => c.claim), [mine]);
  await take(moved, start + 1_800_000, 9, [mine]);
  is("somebody else's booking is refused all the same", await take(other, start + 1_800_000, 9, [mine]), { ok: false, reason: "taken", host: 0 });

  part("the step itself refuses what is not whole, and writes nothing (scripts/test_host_claims_redis.py asks a real Redis the same)");
  const whole: (string | number)[] = [now, start, end, newClaimId(), 0, "callsA:p1", "", 0, start, end, 1];
  const step = async (argv: (string | number)[], keys = [claimsKey(HOST2)]) => (await real([["EVAL", CLAIM_HOST_TIMES, keys.length, ...keys, ...argv]]))[0];
  const without = (at: number, value: string | number) => whole.map((arg, i) => (i === at ? value : arg));
  const wrong: [string, unknown][] = [];
  for (const at of [0, 1, 2, 4]) wrong.push([`no number at ${at}`, await step(without(at, "soon"))]);
  wrong.push(["an end that is the start", await step(without(2, start))], ["no claim", await step(without(3, ""))]);
  wrong.push(["the figures of a host left out", await step(whole.slice(0, -1))], ["with no word for the booking's own", await step(whole.filter((_, i) => i !== 6))], ["no host", await step(whole.slice(0, 7), [])]);
  is("each is refused", wrong.filter(([, reply]) => JSON.stringify(reply) !== "[-3,0]"), []);
  is("and nothing was written", await real([["EXISTS", claimsKey(HOST2)]]), [0]);
  is("control: whole, it takes the time", await step(whole), [1, 0]);

  is("releasing a claim already gone resolves", await rejects(() => releaseClaim([HOST], newClaimId())), false);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
