/**
 * Issue #4092 (Codex U; rule 24): the affiliates' daily job (app/api/cron/affiliates) sweeps idle affiliates of every
 * store that asked for it (lib/affiliates.ts idleSweep). A store whose sweep threw was only logged, and the run still
 * said `idle.complete: true` and `ok: true` with HTTP 200, so the run's report and any monitor took a store that was
 * not swept for one that was. Now a store that failed is counted (`idle.failed`), the run is not complete, and the
 * job answers `ok: false, error: "failed"` with HTTP 500, as the weekly and monthly jobs do; the other stores are
 * still swept and counted.
 *
 * Each store has IDLE_STORE_MS of the run at the most, one left with somebody to look at again is counted in `waiting`
 * and the run is then not complete either, and a run goes on from where the last one stopped (nl:aff:idle:cursor), so
 * a store that uses the whole run is not the first of every run after it.
 *
 * Synthetic only: the in-memory Redis, two synthetic stores; idleSweep and the payday passes are stand-ins
 * (tests/aliases/affiliate-idle-failed.test.ts.json).
 */
import { NextRequest } from "next/server";
import { GET as runJob } from "@/app/api/cron/affiliates/route";
import { NO_AFFILIATES, parseAffiliateSetting } from "@/lib/affiliate-setting";
import { claimHandle, ensureStatsId, setAffiliateSetting } from "@/lib/store";
import { NO_TIME, swept, waits } from "./affiliate-idle-failed-world";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.RESEND_API_KEY = "re_test_affiliate_idle_failed";
process.env.CRON_SECRET = "cron-secret-idle-failed";

type Answer = { ok?: boolean; error?: string; idle?: { warned: number; removed: number; complete: boolean; failed?: number; waiting?: number } };

async function storeWithIdle(owner: string, handle: string): Promise<void> {
  if (!(await claimHandle(owner, handle, handle, "")).ok) throw new Error(`no store ${handle}`);
  await ensureStatsId(owner);
  await setAffiliateSetting(owner, parseAffiliateSetting({ ...NO_AFFILIATES, enabled: true, idle: 90, idleOn: Date.now() }));
}

async function run(): Promise<{ status: number; json: Answer }> {
  const response = await runJob(new NextRequest("https://marktmorgen.test/api/cron/affiliates", { headers: { authorization: "Bearer cron-secret-idle-failed" } }));
  return { status: response.status, json: (await response.json()) as Answer };
}

/** Where the sweep is kept to have stopped. */
const place = async () => (await redis.pipeline([["GET", "nl:aff:idle:cursor"]]))[0];
/** That place, as it is written: the page, and the stores of it already swept. */
const at = (cursor: string, swept: string[] = []) => JSON.stringify({ cursor, swept });
const storeOf = async (key: string) => JSON.parse(String((await redis.pipeline([["GET", key]]))[0])) as { statsId: string; handle: string };
/** The id a store is kept as swept by. */
async function idOf(handle: string): Promise<string> {
  const [[, keys]] = (await redis.pipeline([["SCAN", "0", "MATCH", "nl:store:owner:*", "COUNT", 200]])) as [string, string[]][];
  for (const key of keys) if ((await storeOf(key)).handle === handle) return (await storeOf(key)).statsId;
  throw new Error(`no store called ${handle}`);
}

async function main(): Promise<void> {
  redis.clear();
  await storeWithIdle("idle-ok@example.com", "idleok");

  part("Control: every store swept");
  const control = await run();
  is("HTTP 200", control.status, 200);
  is("ok", control.json.ok, true);
  is("complete, with the store's counts", control.json.idle, { warned: 2, removed: 1, complete: true, failed: 0, waiting: 0 });
  is("given its share of the run at the most", waits[0] > 14_000 && waits[0] <= 15_000, true);

  part("One store's sweep throws: the run is not complete, and says so");
  await storeWithIdle("idle-fail@example.com", "idlefail");
  swept.length = 0;
  const failed = await run();
  is("both stores were tried", [...swept].sort(), ["idlefail", "idleok"]);
  is("HTTP 500", failed.status, 500);
  is("not ok, failed", [failed.json.ok, failed.json.error], [false, "failed"]);
  is("one failure counted, not complete; the other store's counts kept", failed.json.idle, { warned: 2, removed: 1, complete: false, failed: 1, waiting: 0 });

  part("A store left with somebody to look at again: said, and not complete");
  redis.clear();
  await storeWithIdle("idle-wait@example.com", "idlewait");
  const waiting = await run();
  is("HTTP 200, one waiting, not complete", [waiting.status, waiting.json.idle], [200, { warned: 0, removed: 0, complete: false, failed: 0, waiting: 1 }]);

  part("A store that uses the whole run: the next run goes on after it");
  redis.clear();
  await storeWithIdle("idle-a@example.com", "idlea");
  await storeWithIdle("idle-b@example.com", "idleb");
  swept.length = 0;
  NO_TIME.after = 1;
  const real = Date.now;
  const cut = await run();
  Date.now = real;
  NO_TIME.after = 0;
  is("one store swept, not complete", [swept.length, cut.json.idle?.complete], [1, false]);
  const first = swept[0];
  is("the place kept: the page, and the store that was swept, by its id", await place(), at("0", [await idOf(first)]));
  swept.length = 0;
  const next = await run();
  is("the next run sweeps the other, and reaches the end", [swept.length, swept[0] === first, next.json.idle?.complete], [1, false, true]);
  is("so the one after starts again", await place(), at("0"));
  swept.length = 0;
  await run();
  is("both swept again", [...swept].sort(), ["idlea", "idleb"]);

  part("A store that the run's end left too little time: the next run's first, not passed over");
  await redis.pipeline([["SET", "nl:aff:idle:cursor", at("0")]]);
  swept.length = 0;
  Object.assign(NO_TIME, { after: 1, by: 40_000 });
  const late = await run();
  Date.now = real;
  is("two swept, the second waiting, not complete", [swept.length, late.json.idle], [2, { warned: 2, removed: 1, complete: false, failed: 0, waiting: 1 }]);
  is("only the first is kept as swept", await place(), at("0", [await idOf(swept[0])]));
  const [had, short] = swept;
  swept.length = 0;
  NO_TIME.after = 0;
  const after = await run();
  is("the next run sweeps the second, with its whole share", [swept, after.json.idle?.complete, had !== short], [[short], true, true]);

  part("The first store of a run with little time left: its turn is taken, so the runs after it go on");
  await redis.pipeline([["SET", "nl:aff:idle:cursor", at("0")]]);
  swept.length = 0;
  const whole = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "GET" && commands[0][1] === "nl:aff:idle:cursor") Date.now = () => real() + 40_000;
    return whole(commands);
  }) as typeof redis.pipeline;
  await run();
  redis.pipeline = whole;
  Date.now = real;
  is("one of the two is kept as swept, the other is the next run's first", [swept.length, await place()], [2, at("0", [await idOf(swept[0])])]);

  part("Two pages of stores: going on in the first one skips nobody of the second");
  const plain = redis.pipeline.bind(redis);
  const [[, keys]] = (await plain([["SCAN", "0", "MATCH", "nl:store:owner:*", "COUNT", 200]])) as [string, string[]][];
  is("one store a page", keys.length, 2);
  redis.pipeline = (async (commands: (string | number)[][]) =>
    commands[0]?.[0] === "SCAN" ? [commands[0][1] === "0" ? ["7", [keys[0]]] : ["0", [keys[1]]]] : plain(commands)) as typeof redis.pipeline;
  const pageOne = await storeOf(keys[0]);
  await plain([["SET", "nl:aff:idle:cursor", at("0", [pageOne.statsId])]]);
  swept.length = 0;
  const paged = await run();
  redis.pipeline = plain;
  is("the second page's store is swept, to the end", [swept.length, paged.json.idle?.complete, await place()], [1, true, at("0")]);

  part("A store of the page deleted between two runs: nobody after it is skipped");
  for (const gone of [0, 1]) {
    const [out, stays] = [keys[gone], keys[1 - gone]];
    const [was] = await plain([["GET", out]]);
    await plain([["SET", "nl:aff:idle:cursor", at("0", [(await storeOf(out)).statsId])], ["DEL", out]]);
    swept.length = 0;
    const rest = await run();
    is(`the one left is swept (${gone + 1} of 2 deleted)`, [swept, rest.json.idle?.complete, await place()], [[(await storeOf(stays)).handle], true, at("0")]);
    await plain([["SET", out, String(was)]]);
  }

  part("A kept place that does not read is not written over");
  for (const kept of ["", "0", "null", "[]", at("01"), at("x"), at("-1"), '{"cursor":0,"swept":[]}', '{"cursor":"0"}', '{"cursor":"0","swept":[1]}', at("0").slice(1)]) {
    await redis.pipeline([["SET", "nl:aff:idle:cursor", kept]]);
    swept.length = 0;
    const lost = await run();
    is(`"${kept}": the run fails, no store swept, the place as it was`, [lost.status, swept.length, await place()], [500, 0, kept]);
  }

  part("A place not known to be kept: the store is not swept, or a run that ends there would sweep it again");
  await redis.pipeline([["DEL", "nl:aff:idle:cursor"]]);
  const pipeline = redis.pipeline;
  for (const [said, answer] of [["another word", ["QUEUED"]], ["nothing", [null]], ["no reply at all", []]] as const) {
    swept.length = 0;
    redis.pipeline = async (commands) => {
      const out = await pipeline.call(redis, commands);
      return commands.some((c) => c[0] === "SET" && c[1] === "nl:aff:idle:cursor") ? [...answer] : out;
    };
    const unsaid = await run().finally(() => { redis.pipeline = pipeline; });
    is(`${said}: the run fails, no store swept`, [unsaid.status, swept.length], [500, 0]);
  }

  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
