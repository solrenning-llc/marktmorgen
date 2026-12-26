/**
 * #5285 row #3246, the LEVE of 6726835986: confirmClaim (a paid group booking) recovered each host whose step was not
 * answered as asked one after another, its retry and its read-back each in a pipeline of its own: 1 + 2 × hosts
 * pipelines in a row (13 for six hosts), over a minute with Redis slow, while the mail job that confirms has 60 s and the booking's
 * once-only mark is already set. Every recovery step is now one pipeline for all the hosts that need it, so the number
 * of trips to Redis does not grow with the number of hosts. Shared trips fail for every host at once, so those that the
 * read-back does not find are sent one last time.
 *
 * Synthetic host ids; Redis is lib/redis-memory.ts.
 */
import { claimsKey, confirmClaim, newClaimId } from "@/lib/host-claims";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

/** Six host ids in the 24-hex shape, the most a team booking has (readTeamSetup). */
const HOSTS = Array.from({ length: 6 }, (_, i) => "abcdef"[i].repeat(24));
const now = Date.now();
const start = now + 3 * 86_400_000;
const end = start + 3_600_000;
const real = redis.pipeline.bind(redis);

type Plan = (commands: (string | number)[][]) => Promise<unknown[]>;
/** Counts every pipeline sent while `plan` answers it. */
async function trips(run: () => Promise<unknown>, plan: Plan): Promise<{ pipelines: number; threw: boolean }> {
  let pipelines = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    pipelines += 1;
    return plan(commands);
  }) as typeof redis.pipeline;
  const quiet = console.error;
  console.error = () => {};
  try {
    await run();
    return { pipelines, threw: false };
  } catch {
    return { pipelines, threw: true };
  } finally {
    console.error = quiet;
    redis.pipeline = real;
  }
}

const failing: Plan = async () => {
  throw new Error("synthetic Redis timeout");
};
/** The first `lost` pipelines of steps land, and their answers are in a shape that is not one; everything after runs for real. */
function unanswered(lost: number): Plan {
  let steps = 0;
  return async (commands) => {
    const replies = await real(commands);
    if (commands[0][0] !== "EVAL" || (steps += 1) > lost) return replies;
    return replies.map(() => "OK?");
  };
}

async function main(): Promise<void> {
  part("Every pipeline fails: the trips do not grow with the hosts");
  {
    redis.clear();
    const one = await trips(() => confirmClaim(HOSTS.slice(0, 1), newClaimId(), start, end, "callsA:p1"), failing);
    redis.clear();
    const six = await trips(() => confirmClaim(HOSTS, newClaimId(), start, end, "callsA:p1"), failing);
    is("control: both throw, nothing confirmed", [one.threw, six.threw], [true, true]);
    is("six hosts send no more pipelines than one host", six.pipelines, one.pipelines);
    is("four pipelines: the step, the same step once more, one read-back for all, and the step for those not there", six.pipelines, 4);
  }

  part("The steps land and are not answered: the hosts are confirmed in a few trips");
  for (const [lost, pipelines] of [[1, 2], [2, 3]]) {
    redis.clear();
    const claim = newClaimId();
    const six = await trips(() => confirmClaim(HOSTS, claim, start, end, "callsA:p1"), unanswered(lost));
    is(`${lost} unanswered: it resolves in ${pipelines} pipelines`, [six.threw, six.pipelines], [false, pipelines]);
    is(`${lost} unanswered: every host holds the paid claim`, HOSTS.every((id) => redis.run(["HGET", claimsKey(id), claim]) === `${start}|${end}|0|callsA:p1`), true);
  }

  part("The first trips fail and the database comes back: every host is confirmed");
  for (const lost of [1, 2, 3]) {
    redis.clear();
    const claim = newClaimId();
    let sent = 0;
    const six = await trips(() => confirmClaim(HOSTS, claim, start, end, "callsA:p1"), async (commands) => {
      if ((sent += 1) <= lost) throw new Error("synthetic Redis timeout");
      return real(commands);
    });
    is(`the first ${lost} fail: no throw, and all six are kept`, [six.threw, HOSTS.filter((id) => redis.run(["HGET", claimsKey(id), claim]) === `${start}|${end}|0|callsA:p1`).length], [false, 6]);
  }

  part("Read back, each host is its own: one whose claim is not the paid one, or whose list ends too soon, is sent once more, alone");
  for (const [missing, how] of [[0, "claim"], [5, "claim"], [0, "lifetime"], [5, "lifetime"]] as const) {
    redis.clear();
    const claim = newClaimId();
    const lose = unanswered(2);
    let last = "";
    const six = await trips(
      () => confirmClaim(HOSTS, claim, start, end, "callsA:p1"),
      async (commands) => {
        const key = claimsKey(HOSTS[missing]);
        if (commands[0][0] === "PTTL") redis.run(how === "claim" ? ["HSET", key, claim, `${start}|${end}|5|callsA:p1`] : ["PEXPIRE", key, 60_000]);
        last = commands.map((c) => `${c[0]} ${c[3]}`).join();
        return lose(commands);
      },
    );
    is(`host ${missing + 1}'s ${how} is not as written`, [six.threw, six.pipelines, last], [false, 4, `EVAL ${claimsKey(HOSTS[missing])}`]);
  }

  part("Healthy: one pipeline, as before");
  {
    redis.clear();
    const healthy = await trips(() => confirmClaim(HOSTS, newClaimId(), start, end, "callsA:p1"), (commands) => real(commands));
    is("one pipeline for six hosts", [healthy.threw, healthy.pipelines], [false, 1]);
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
