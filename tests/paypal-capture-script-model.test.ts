/**
 * Native Redis 7.2.4 parity for the scripts added by #5335: INCR refuses noncanonical integer text without writing,
 * and PAYPAL_LET_GO_DECLINED bills its INCR, GET and conditional EXPIREAT and ZREM beside its EVAL. Synthetic only, the real source
 * and the MemoryRedis model: no provider, account, payment or network. Native observations reproduced by Codex X4.
 */
import { readFileSync } from "node:fs";
import { MemoryRedis } from "@/lib/redis-memory";
import { done, is, part } from "./check";

const source = readFileSync("lib/paypal-sales.ts", "utf8");
const script = (name: string): string => {
  const match = new RegExp("const " + name + " = `([^`]+)`;").exec(source);
  if (!match) throw new Error(`missing ${name}`);
  return match[1];
};
const watch = script("PAYPAL_WATCH_FIRST");
const letGo = script("PAYPAL_LET_GO_DECLINED");
const until = Math.floor(Date.now() / 1000) + 30 * 86_400;
const order = "5O190127TN36473001";

async function main(): Promise<void> {
  part("A noncanonical counter is refused before any watch or record renewal, as native INCR does");
  for (const text of ["01", "00", "-0", "1.0", "nope"]) {
    const redis = new MemoryRedis();
    await redis.pipeline([["SET", "tries", text, "EX", 60], ["SET", "record", "opened", "EX", 60]]);
    const before = redis.scriptCalls;
    let refused = false;
    try {
      await redis.pipeline([["EVAL", watch, 3, "tries", "pending", "record", until, 3, 100, order]]);
    } catch (error) {
      refused = /integer|overflow/i.test(String(error));
    }
    const billed = 1 + redis.scriptCalls - before;
    is(`${text}: an integer error, no changed counter or pending entry`, [refused, ...(await redis.pipeline([["GET", "tries"], ["ZSCORE", "pending", order]]))], [true, text, null]);
    is(`${text}: EVAL and its failed INCR are counted`, billed, 2);
    is(`${text}: the order's record is not renewed`, Number((await redis.pipeline([["TTL", "record"]]))[0]) <= 60, true);
  }

  part("A declined try's actual branches, replies and billed commands match native Redis");
  for (const [count, already, removed, billed] of [[null, 0, 0, 4], ["1", 0, 1, 5], ["2", 0, 0, 4], ["2", 1, 1, 4], ["4", 1, 0, 3], ["4", 2, 1, 4]] as const) {
    const redis = new MemoryRedis();
    await redis.pipeline([["ZADD", "pending", 100, order], ...(count === null ? [] : [["SET", "tries", count]]), ...(already ? [["SET", "declined", already]] : [])]);
    const before = redis.scriptCalls;
    const reply = (await redis.pipeline([["EVAL", letGo, 3, "tries", "pending", "declined", order, 3, until]]))[0];
    const measured = 1 + redis.scriptCalls - before;
    is(`${count}/${already}: reply and pending state`, [reply, (await redis.pipeline([["ZSCORE", "pending", order]]))[0]], [removed, removed ? null : "100"]);
    is(`${count}/${already}: EVAL, INCR and GET, the EXPIREAT the first time, and ZREM only if reached`, measured, billed);
  }
  done();
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
