/**
 * Units of a store's public requests given back after the count they were taken from is gone (#6106): the store was
 * erased in between, or its window ended. DECRBY makes the missing key again, below zero and with no expiry, so a count
 * of an erased store stayed for good. It is taken away again, on both ways back: a hold refused past the window
 * (countRequestsAt) and what a reading did not use (givePublicRequests). Synthetic only: the in-memory Redis.
 */
import { claimHandle, storeForHandle } from "@/lib/store";
import { forcePublicRequests, givePublicRequests, holdPublicRequests, takePublicRequest } from "@/lib/traffic";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const real = redis.pipeline.bind(redis);
/** The commands sent on the count, and its key. */
let asked: string[] = [], counted = "nl:traffic:r:none";
/** At the give-back: the count deleted just before, as an erased store's is, or the database not answering. */
let before: "" | "erased" | "down" = "";
redis.pipeline = (async (commands: (string | number)[][]) => {
  if (String(commands[0]?.[1]).startsWith("nl:traffic:r:")) {
    counted = String(commands[0][1]);
    asked.push(...commands.map((command) => String(command[0])));
    if (commands[0][0] === "DECRBY" && before === "down") throw new Error("the database did not answer");
    if (commands[0][0] === "DECRBY" && before === "erased") await real([["DEL", counted]]);
  }
  return real(commands);
}) as typeof redis.pipeline;

async function main(): Promise<void> {
  await claimHandle("gives-back@example.com", "givesback", "Gives Back", "Shop");
  const store = (await storeForHandle("givesback"))!;
  const now = Date.now(), TOO_MANY = 900_000_000;
  /** From nine units counted: what is left of the count, whether it ends by itself, and what was sent. */
  const after = async (how: typeof before, work: () => Promise<unknown>) => {
    before = "";
    await real([["DEL", counted]]);
    await takePublicRequest(store, "public", now, 9);
    asked = [];
    before = how;
    const said = await work();
    const [left, ttl] = await real([["GET", counted], ["TTL", counted]]);
    return [said, left, Number(ttl) > 0, asked.join(" ")];
  };
  const give = (units: number) => () => givePublicRequests(store, units, now);
  const hold = () => holdPublicRequests(store, TOO_MANY, now);

  part("What a reading did not use, given back");
  is("control: the count is lower, by one command", await after("", give(4)), [undefined, "5", true, "DECRBY"]);
  is("control: a count given back to none stays, with its expiry", await after("", give(9)), [undefined, "0", true, "DECRBY"]);
  is("the store erased in between: no count is left behind", await after("erased", give(4)), [undefined, null, false, "DECRBY DEL"]);
  is("the database not answering: the count as it was", await after("down", give(4)), [undefined, "9", true, "DECRBY"]);
  is("control: units added are not given back", await after("erased", () => forcePublicRequests(store, 4, now)), [undefined, "13", true, "INCRBY"]);

  part("A hold refused past the window, given back");
  is("control: refused, by the commands it always sent", await after("", hold), [false, "9", true, "INCRBY DECRBY"]);
  is("the store erased in between: refused, and no count is left behind", await after("erased", hold), [false, null, false, "INCRBY DECRBY DEL"]);
  is("the database not answering: refused all the same", (await after("down", hold))[0], false);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
