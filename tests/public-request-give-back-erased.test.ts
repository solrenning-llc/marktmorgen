/**
 * Units of a store's public requests given back after the count they were taken from is gone (issue #6106): the store
 * was erased in between, or its window ended. DECRBY makes the missing key again, below zero and with no expiry, so a
 * count of an erased store stayed for good. It is taken away at once now, on both ways back: a hold refused past the
 * window (countRequestsAt) and what a reading did not use (givePublicRequests).
 *
 * Synthetic only: the in-memory Redis, with the count deleted at the moment of the give-back.
 */
import { claimHandle, storeForHandle } from "@/lib/store";
import { forcePublicRequests, givePublicRequests, holdPublicRequests, takePublicRequest } from "@/lib/traffic";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const pipeline = redis.pipeline.bind(redis);
let asked: string[] = [];
/** The count's key, as the code named it. */
let counted = "nl:traffic:r:none";
/** What happens just before the give-back: the count's key deleted, as an erasing store's is, or Redis not answering. */
let before: "" | "erased" | "down" = "";
redis.pipeline = (async (commands: (string | number)[][]) => {
  const key = String(commands[0]?.[1] ?? "");
  if (key.startsWith("nl:traffic:r:")) {
    counted = key;
    asked.push(...commands.map((command) => String(command[0])));
    if (commands[0]?.[0] === "DECRBY") {
      if (before === "down") throw new Error("the database did not answer");
      if (before === "erased") await pipeline([["DEL", key]]);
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
  is("control: the count is lower by the units, in one command", [await count(), asked], ["5", ["DECRBY"]]);
  await givePublicRequests(store, 5, now);
  is("control: down to none, the count stays, with its expiry", [await count(), asked], ["0", ["DECRBY", "DECRBY"]]);
  await start(9);
  before = "erased";
  await givePublicRequests(store, 4, now);
  is("Was RED: the store erased in between: no count is left behind", [await count(), asked], [null, ["DECRBY", "DEL"]]);
  await start(9);
  before = "down";
  is("Redis not answering: nothing thrown, the count as it was", [await givePublicRequests(store, 4, now), await count(), asked], [undefined, "9", ["DECRBY"]]);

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
  before = "down";
  is("Redis not answering: refused all the same", await holdPublicRequests(store, TOO_MANY, now), false);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
