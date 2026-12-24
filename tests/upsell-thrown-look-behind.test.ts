/**
 * An offer after paying whose look failed never holds back the paid offers behind it (#4624; lib/upsell.ts,
 * settlePendingOffers).
 *
 * The five-minute job looks at the fifty waiting offers that are due the longest. One whose look threw (its store's
 * record did not read, its own answer is not a record) kept its place, so fifty of them were all the job ever looked
 * at: a buyer who had paid for an offer behind them got the confirmation email, and the affiliate the credit, days
 * late. It now moves behind the others, on its own schedule, and is let go when its watch is over.
 *
 * Synthetic data only; nothing is charged.
 */
import { settlePendingOffers } from "@/lib/upsell";
import type { Store } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { OFFER_WATCH_LOOK_COMMANDS_MOST, OFFER_WATCH_LOOKS_MOST } from "./plan-cost-registry";
import { done, is, part } from "./check";

const PENDING = "nl:upsell:pending";
const MINUTE = 60_000;
const DAY = 86_400_000;
const realNow = Date.now.bind(Date);
const start = realNow();
let clock = start;
Date.now = () => clock;
globalThis.fetch = (async () => new Response("{}", { status: 404 })) as typeof fetch;
let logged = 0;
console.error = () => { logged += 1; };

const member = (session: string, handle = "broken") => `${handle}|${session}|`;
const scoreOf = (listed: string): number | null => {
  const score = redis.run(["ZSCORE", PENDING, listed]);
  return score === null || score === undefined ? null : Number(score);
};
const answer = (session: string, at: number) => redis.run(["SET", `nl:upsell:${session}`, JSON.stringify({ state: "pending", product: "p1", pi: `pi_${session}`, at }), "EX", 8 * 86_400]);
const wait = (session: string, score: number, handle?: string) => redis.run(["ZADD", PENDING, score, member(session, handle)]);
/** The store of "broken" does not read; any other handle has no store. */
const storeFor = async (handle: string): Promise<Store | null> => {
  if (handle === "broken") throw new Error("synthetic store read failure");
  return null;
};
const run = (store = storeFor) => settlePendingOffers(store, clock + 10_000);
const real = redis.pipeline.bind(redis);
/** Answers the pipeline with `fail` first: true makes it throw, as a timeout does. */
function failing(fail: (commands: (string | number)[][]) => boolean) {
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (fail(commands)) throw new Error("synthetic database failure");
    return real(commands);
  }) as typeof redis.pipeline;
}
const healed = () => { redis.pipeline = real; };

async function main(): Promise<void> {
  part("Fifty offers whose look throws: the next run reaches the one behind them");
  redis.clear();
  const broken = Array.from({ length: 50 }, (_, i) => `cs_test_brokenoffer${String(i).padStart(3, "0")}`);
  for (const [i, session] of broken.entries()) {
    answer(session, clock - 10 * MINUTE);
    wait(session, i);
  }
  answer("cs_test_behindoffer001", clock - 5 * MINUTE);
  wait("cs_test_behindoffer001", clock - 5 * MINUTE, "quiet");
  is("the first run looks at the fifty", (await run()).checked, 50);
  is("each is still waiting, due eleven minutes after it began", broken.map((session) => scoreOf(member(session))).filter((score) => score !== clock + MINUTE), []);
  is("each failure was written to the log", logged, 50);
  is("the second run looks at the one behind them, alone", (await run()).checked, 1);
  is("and gives it its own next look", scoreOf(member("cs_test_behindoffer001", "quiet")), clock + 6 * MINUTE);

  part("It keeps the schedule of an offer whose payment may still be clearing");
  for (const [name, age, next] of [
    ["half an hour after it began: at the hour", 30 * MINUTE, 30 * MINUTE],
    ["on its third day: a day later", 3 * DAY, DAY],
    ["on its seventh day: a day later", 7 * DAY - MINUTE, DAY],
    ["after its seventh day: let go", 7 * DAY + MINUTE, null],
  ] as const) {
    redis.clear();
    answer("cs_test_agedoffer00001", clock - age);
    wait("cs_test_agedoffer00001", 1);
    await run();
    is(name, scoreOf(member("cs_test_agedoffer00001")), next === null ? null : clock + next);
  }

  part("An answer that is not a record: once a day until it expires, never at every run");
  for (const [name, kept] of [["not JSON", "{not json"], ["no state", '{"at":1}']] as const) {
    redis.clear();
    const session = "cs_test_garbledoffer01";
    clock = start;
    redis.run(["SET", `nl:upsell:${session}`, kept, "EX", 8 * 86_400]);
    wait(session, clock);
    let looks = 0;
    let commands = 0;
    for (clock = start; clock <= start + 9 * DAY; clock += 5 * MINUTE) {
      let here = 0;
      failing((list) => { here += list.length; return false; });
      const { checked } = await run();
      healed();
      if (checked) { looks += checked; commands += here; }
      if (clock === start + 2 * 5 * MINUTE) is(`${name}: after its first look it waits a day`, scoreOf(member(session)), start + 5 * MINUTE + DAY);
    }
    is(`${name}: looked at ${looks} times`, looks >= 8 && looks <= OFFER_WATCH_LOOKS_MOST, true);
    is(`${name}: ${commands} commands, no more than the looks an offer is priced at`, commands <= OFFER_WATCH_LOOKS_MOST * OFFER_WATCH_LOOK_COMMANDS_MOST, true);
    is(`${name}: gone from the list once the answer expired`, scoreOf(member(session)), null);
  }
  clock = start;

  part("The database did not answer: the next run asks again, never a day later");
  redis.clear();
  answer("cs_test_passingfail001", clock - 2 * MINUTE);
  wait("cs_test_passingfail001", clock - 2 * MINUTE, "quiet");
  failing((list) => list.some((command) => command[0] === "GET"));
  await run();
  healed();
  is("behind the others, due at the next run", scoreOf(member("cs_test_passingfail001", "quiet")), clock);
  clock += 5 * MINUTE;
  is("which looks at it", (await run()).checked, 1);
  is("on its own schedule from there", scoreOf(member("cs_test_passingfail001", "quiet")), start + 9 * MINUTE);
  clock = start;

  part("An offer the buyer's own page took off the list during the look is never put back");
  for (const [name, handle] of [["a look that threw", "broken"], ["a look that did not", "quiet"]] as const) {
    redis.clear();
    answer("cs_test_takenoffoffer1", clock - 10 * MINUTE);
    wait("cs_test_takenoffoffer1", 1, handle);
    await run(async (of) => {
      redis.run(["ZREM", PENDING, member("cs_test_takenoffoffer1", handle)]);
      return storeFor(of);
    });
    is(name, scoreOf(member("cs_test_takenoffoffer1", handle)), null);
  }

  part("A next look that could not be written: the offer stays listed, and the run goes on");
  redis.clear();
  answer("cs_test_unwrittenoffer", clock - 10 * MINUTE);
  answer("cs_test_followingoffer", clock - 10 * MINUTE);
  wait("cs_test_unwrittenoffer", 1);
  wait("cs_test_followingoffer", 2);
  failing((list) => list.some((command) => command[0] === "ZADD" && command.at(-1) === member("cs_test_unwrittenoffer")));
  is("both were looked at", (await run()).checked, 2);
  healed();
  is("the first is due as before, the second on its schedule", [scoreOf(member("cs_test_unwrittenoffer")), scoreOf(member("cs_test_followingoffer"))], [1, clock + MINUTE]);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
