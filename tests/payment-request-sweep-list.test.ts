/**
 * A payment request made while the sweep takes its store off the list stays covered by the sweep (#4728, Codex X8).
 *
 * The five-minute job counts a store's open requests and, with none, takes the store off its list. A request made
 * between the two had just put the store there: the removal took it off again, and nothing confirmed that request's
 * payment, or sent its receipt, unless the buyer came back to the page. Now the removal looks again, in one step.
 */
import { PAGE_OUTLIVES_MS, SETTLE_IF_NONE_OPEN, openCount, settleStoreList, storesWithRequests } from "@/lib/payment-request-store";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const [SID, OTHER] = ["a".repeat(32), "b".repeat(32)];
const STORES = "nl:payreq:stores";
const open = (sid: string) => `nl:payreq:o:${sid}`;
const NOW = 1_800_000_000_000;
/** Ended long enough ago that no page opened for it can still be paid. */
const LONG_AGO = NOW - PAGE_OUTLIVES_MS;

async function main(): Promise<void> {
  const real = redis.pipeline;
  const listed = async () => [...(await storesWithRequests())].sort();
  /** Settles SID, with `meanwhile` run after its count and before whatever comes next. */
  const settle = async (meanwhile?: () => Promise<unknown>): Promise<(string | number)[][]> => {
    const sent: (string | number)[][] = [];
    let counted = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      sent.push(...commands);
      if (counted && meanwhile) {
        const now = meanwhile;
        meanwhile = undefined;
        await now();
      }
      if (commands.some((command) => command[0] === "ZCOUNT")) counted = true;
      return real(commands);
    }) as typeof redis.pipeline;
    try {
      await settleStoreList(SID, NOW);
    } finally {
      redis.pipeline = real;
    }
    return sent;
  };
  const start = async (...requests: [string, number][]) => {
    redis.clear();
    await real([["SADD", STORES, SID, OTHER], ...requests.map(([id, until]) => ["ZADD", open(SID), until, id])]);
  };

  part("A request made after the count, before the removal");
  await start(["expired", LONG_AGO]);
  let made = 0;
  await settle(async () => {
    made += 1;
    await real([["ZADD", open(SID), NOW + 100, "new"], ["SADD", STORES, SID]]);
  });
  is("it was made in between, and is open", [made, await openCount(SID, NOW)], [1, 1]);
  is("its store is still on the sweep's list", await listed(), [SID, OTHER]);

  part("A request that ended with its payment page still open (#6027)");
  for (const [when, until] of [["now", NOW], ["31 minutes ago", NOW - 31 * 60_000]] as const) {
    await start(["ended", until]);
    is(`ended ${when}: not open any more`, await openCount(SID, NOW), 0);
    await settle();
    is(`ended ${when}: the store stays, as the page can still be paid`, await listed(), [SID, OTHER]);
  }
  await start(["ended", NOW + 1]);
  is("a request not ended yet is open", await openCount(SID, NOW), 1);

  part("Controls");
  await start(["expired", LONG_AGO]);
  const last = (await settle()).at(-1);
  is("with no open request the store leaves, and no other does", await listed(), [OTHER]);
  is("by the one step that looks again", last, ["EVAL", SETTLE_IF_NONE_OPEN, 2, open(SID), STORES, SID]);
  await start(["waiting", NOW + 100]);
  is("with one it stays, and nothing more is asked", [(await settle()).length, await listed()], [2, [SID, OTHER]]);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0][0] === "EVAL") throw new Error("down");
    return real(commands);
  }) as typeof redis.pipeline;
  await start();
  await settleStoreList(SID, NOW);
  redis.pipeline = real;
  is("a removal that fails leaves it for the next run", await listed(), [SID, OTHER]);
  done();
}
main().catch((error) => { console.log(error); process.exit(1); });
