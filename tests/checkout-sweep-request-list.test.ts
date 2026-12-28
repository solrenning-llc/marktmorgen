/**
 * The five-minute checkout sweep (lib/checkout-sweep.ts) and the list of stores with open payment requests (#4729):
 * when that list did not read, it was taken for "no store", so a store that only takes requests was passed over and the
 * sweep's place moved on. The run now stops before its first store, its place kept, after the work that needs no list.
 *
 * Checked against stand-ins for Stripe, the mail and Redis; nothing real is reached.
 */
import { sweepCheckouts } from "@/lib/checkout-sweep";
import { storesWithRequests } from "@/lib/payment-request-store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { installSesMailFixture } from "./ses-mail-fixture";

let from: string[] = [];
const mail = installSesMailFixture({
  fallback: (input) => {
    from.push(String(input));
    return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
  },
});
const INDEX = "nl:payreq:stores";
const PENDING_DUE = "nl:aff:pend:due";
const CURSOR = "nl:sweep:cursor";

async function quietly<T>(run: () => Promise<T>): Promise<T | "stopped"> {
  const log = console.error;
  console.error = () => {};
  try {
    return await run();
  } catch {
    return "stopped";
  } finally {
    console.error = log;
  }
}

async function main(): Promise<void> {
  redis.clear();
  mail.configure();
  process.env.STRIPE_SECRET_KEY = "sk_test_sweep_index_only_a_stand_in";

  part("Was RED: the list of stores with open payment requests not read stops the run, its place kept");
  const real = redis.pipeline.bind(redis);
  const asked: string[] = [];
  for (const [label, reply] of [
    ["a number", () => 12],
    ["nothing", () => null],
    ["text", () => "OK"],
    ["a list with a member that is not text", () => ["sid1", 7]],
    ["a list with an empty member", () => ["sid1", ""]],
    ["a timeout", () => { throw new Error("synthetic Redis timeout"); }],
  ] as const) {
    await redis.pipeline([["SADD", INDEX, "request-store"], ["SET", CURSOR, "0|1"]]);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      asked.push(...commands.map((command) => String(command[1])));
      return commands[0]?.[0] === "SMEMBERS" && commands[0]?.[1] === INDEX ? [(reply as () => unknown)()] : real(commands);
    }) as typeof redis.pipeline;
    from = [];
    asked.length = 0;
    const outcome = await quietly(() => sweepCheckouts(Date.now() + 20_000));
    redis.pipeline = real;
    is(`${label}: stopped before any store, the place kept`, [outcome, from.length, (await redis.pipeline([["GET", CURSOR]]))[0]], ["stopped", 0, "0|1"]);
    is(`${label}: the affiliate links that wait, no store's to open, are read all the same`, asked.includes(PENDING_DUE), true);
  }
  part("The list read: its stores, or none");
  is("the stores it holds", [...(await storesWithRequests())], ["request-store"]);
  await redis.pipeline([["DEL", INDEX], ["DEL", CURSOR]]);
  is("an empty list is no store, and the sweep goes on", [(await storesWithRequests()).size, (await quietly(() => sweepCheckouts(Date.now() + 20_000))) !== "stopped"], [0, true]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
