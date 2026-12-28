/**
 * Units of a store's public requests given back after the count they were taken from is gone (issue #6106): the store
 * was erased in between, or its window ended. DECRBY makes the missing key again, below zero and with no expiry, so a
 * count of an erased store stayed for good. One script takes them off now (GIVE_ALLOWANCE_BACK), which leaves a count
 * that is gone gone, on both ways back: a hold refused past the window (countRequestsAt) and what a reading did not use
 * (givePublicRequests).
 *
 * Synthetic only: the in-memory Redis, with the count deleted at the moment of the give-back.
 */
import { claimHandle, storeForHandle } from "@/lib/store";
import { forcePublicRequests, givePublicRequests, holdPublicRequests, takePublicRequest } from "@/lib/traffic";
import { store as redis } from "./redis-stub";
import { answering } from "./security/next-headers";
import { done, is, part } from "./check";

const pipeline = redis.pipeline.bind(redis);
let asked: string[] = [];
/** The count's key, as the code named it. */
let counted = "nl:traffic:r:none";
/** At the give-back: the count's key deleted just before, as an erasing store's is; Redis not answering; or the count gone and the answer lost. */
let before: "" | "erased" | "down" | "lost" = "";
redis.pipeline = (async (commands: (string | number)[][]) => {
  const back = String(commands[0]?.[1]).startsWith("-- marktmorgen:allowance-give-back:");
  const key = String(commands[0]?.[back ? 3 : 1] ?? "");
  if (key.startsWith("nl:traffic:r:")) {
    counted = key;
    asked.push(...commands.map((command) => String(command[0])));
    if (back || commands[0]?.[0] === "DECRBY") {
      if (before === "down") throw new Error("the database did not answer");
      if (before === "erased" || before === "lost") await pipeline([["DEL", key]]);
      if (before === "lost") {
        await pipeline(commands);
        throw new Error("the answer was lost");
      }
    }
  }
  return pipeline(commands);
}) as typeof redis.pipeline;

async function main(): Promise<void> {
  redis.clear();
  await claimHandle("gives-back@example.com", "givesback", "Gives Back", "Shop");
  const store = (await storeForHandle("givesback"))!;
  const now = Date.now();
  const count = async () => (await pipeline([["GET", counted]]))[0];
  const start = async (units: number) => {
    before = "";
    await pipeline([["DEL", counted]]);
    is(`${units} units taken`, [await takePublicRequest(store, "public", now, units), await count()], [true, String(units)]);
    asked = [];
  };

  part("What a reading did not use, given back");
  await start(9);
  await givePublicRequests(store, 4, now);
  is("control: the count is lower by the units, in one step", [await count(), asked], ["5", ["EVAL"]]);
  await givePublicRequests(store, 5, now);
  is("control: down to none, the count stays, with its expiry", [await count(), asked, Number((await pipeline([["TTL", counted]]))[0]) > 0], ["0", ["EVAL", "EVAL"], true]);
  await start(9);
  before = "erased";
  await givePublicRequests(store, 4, now);
  is("Was RED: the store erased in between: no count is left behind", [await count(), asked], [null, ["EVAL"]]);
  await start(9);
  before = "lost";
  await givePublicRequests(store, 4, now);
  is("Was RED: the same with the answer lost on its way back", [await count(), asked], [null, ["EVAL"]]);
  await start(9);
  before = "down";
  is("Redis not answering: nothing thrown, the count as it was", [await givePublicRequests(store, 4, now), await count(), asked], [undefined, "9", ["EVAL"]]);

  part("Units counted as already used, as before");
  await start(9);
  await forcePublicRequests(store, 4, now);
  is("added to a count that is there, whose expiry is not moved", [await count(), asked], ["13", ["INCRBY"]]);
  await pipeline([["DEL", counted]]);
  asked = [];
  await forcePublicRequests(store, 4, now);
  is("a count that begins with them ends with the window", [await count(), asked, Number((await pipeline([["TTL", counted]]))[0]) > 0], ["4", ["INCRBY", "EXPIRE"], true]);

  part("A hold refused past the window, given back");
  const TOO_MANY = 900_000_000;
  await start(9);
  is("control: refused, and the count is as before", [await holdPublicRequests(store, TOO_MANY, now), await count(), asked.includes("DEL")], [false, "9", false]);
  await start(9);
  before = "erased";
  is("Was RED: the store erased in between: refused, and no count is left behind", [await holdPublicRequests(store, TOO_MANY, now), await count()], [false, null]);
  await start(9);
  before = "lost";
  is("Was RED: the same with the answer lost on its way back", [await holdPublicRequests(store, TOO_MANY, now), await count()], [false, null]);
  await start(9);
  before = "down";
  is("Redis not answering: refused all the same", await holdPublicRequests(store, TOO_MANY, now), false);

  part("A shared hold, given back from its connection's share too");
  /** What the connection's share of copies holds: its own field, beside one for each hold's token. */
  const share = async () => {
    const kept = redis.keys().filter((key) => key.startsWith("nl:traffic:c:"));
    const all = await Promise.all(kept.map(async (key) => (await pipeline([["HGETALL", key]]))[0] as string[]));
    const fields = all.flat();
    return fields.flatMap((field, at) => (at % 2 === 0 && field.includes(":f:") ? [Number(fields[at + 1])] : []));
  };
  answering(new Request("https://store.example.test/", { headers: { "x-forwarded-for": "203.0.113.31" } }));
  await start(1);
  is("a hold of nine", [await holdPublicRequests(store, 9, now, "buyer", { shared: true }), await share()], [true, [9]]);
  await givePublicRequests(store, 4, now, { shared: true });
  is("control: four go back to both", [await count(), await share()], ["6", [5]]);
  for (const how of ["down", "lost"] as const) {
    before = how;
    await givePublicRequests(store, 1, now, { shared: true });
    is(`the first give-back not answered (${how}): the share stays`, await share(), [5]);
  }
  before = "";
  await pipeline(redis.keys().filter((key) => key.startsWith("nl:traffic:")).map((key) => ["DEL", key]));
  await givePublicRequests(store, 4, now, { shared: true });
  is("the store erased in between: neither the count nor the share is made again", redis.keys().filter((key) => key.startsWith("nl:traffic:")), []);
  answering(null);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
