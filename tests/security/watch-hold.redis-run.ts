/**
 * Playback held for a lesson's player token, against a real Redis (tests/watch-hold-journey.ts): the three scripts of
 * lib/watch.ts as they are, where the stand-in of npm test answers in their place.
 */
import { redisPipeline } from "@/lib/redis";
import { measure, measureDue } from "@/lib/watch";
import { type Command, DUE, FOLDER, HOUR, LIMIT, START, VIDEO, fresh, hold, runWatchHold, service, serviceAnswer, setKeys } from "../watch-hold-journey";
import { check, finish } from "./check";

setKeys();
const redis = String(process.env.UPSTASH_REDIS_REST_URL);
const real = globalThis.fetch;
let waiting: { picks: (command: Command) => boolean; work: () => Promise<void> } | null = null;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (String(input instanceof Request ? input.url : input).startsWith(redis)) {
    if (waiting?.picks((JSON.parse(String(init?.body)) as Command[])[0])) {
      const { work } = waiting;
      waiting = null;
      await work();
    }
    return real(input as string, init);
  }
  const answer = serviceAnswer(input);
  if (!answer) throw new Error("no network in this check");
  return answer;
}) as typeof fetch;

async function main(): Promise<void> {
  await runWatchHold({
    is: check,
    part: (name) => console.log(name),
    run: redisPipeline,
    before: (picks, work) => void (waiting = { picks, work }),
  });

  // Every command the database ran, a script's own among them, as a database service bills them: what
  // tests/plan-cost-registry.ts (videoReadingCommands) prices for Store, whose previews fit in one call.
  const calls = async () => [...String((await redisPipeline([["INFO", "commandstats"]]))[0]).matchAll(/cmdstat_(?!info)[^:]+:calls=([0-9]+)/g)].reduce((sum, [, n]) => sum + Number(n), 0);
  const counted = async (work: () => Promise<unknown>) => {
    const was = await calls();
    await work();
    return (await calls()) - was;
  };
  await fresh({ run: redisPipeline }, LIMIT);
  await hold(300, VIDEO);
  service.videos[VIDEO] = 100;
  // What a reading sent before the scripts, and what they send past it: 8, and WATCH_READ's 10 of videoReadingCommands;
  // 2 when there is nothing new, and its EVAL and ZREMRANGEBYSCORE. A store that leaves: 5, those 2, WATCH_LEAVE's 3.
  const whole = await counted(() => measure(FOLDER, START + 1000));
  const nothing = await counted(() => measure(FOLDER, START + 2000));
  check("a reading that adds and counts a preview, and one with nothing new", [whole, nothing], [8 + 10, 2 + 2]);
  await redisPipeline([["DEL", `nl:watch:opened:${FOLDER}`, `nl:watch:hold:${FOLDER}`], ["ZADD", DUE, 0, FOLDER]]);
  check("a store that leaves the line", await counted(() => measureDue(Date.now() + 60_000, START + HOUR * 1000)), 5 + 2 + 3);
  finish();
}

main().catch((error: unknown) => {
  console.error(error);
  process.exit(1);
});
