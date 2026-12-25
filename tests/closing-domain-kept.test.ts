/**
 * A store that closes lets go of its own domain only (#4109). Its record keeps the domain it once connected, even when
 * its claim lapsed or another store proved the domain since: the closing deleted the domain's key whoever held it, and
 * the other store's domain stopped serving it. Now the key goes only while it is still under one of the closing store's
 * addresses, read in the same step as the walk's lock. The real closing walk, on the in-memory Redis.
 */
import { WALK_KEY, eraseClosed, markDue } from "@/lib/closed-store-data";
import { domainKey, dropClosingDomain, handleForDomain } from "@/lib/domains";
import { claimHandle, ensureStatsId, ensureStoreId, releaseHandle, renameHandle, setDomain, storeForEmail, storeRef } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { closeForErasure } from "./closed-for-erasure";
import { done, is, part } from "./check";

globalThis.fetch = (async () => new Response("{}", { status: 500 })) as typeof fetch;

type Command = (string | number)[];
const original = redis.pipeline.bind(redis);
const NAME = "shop.example.com";
const KEY = domainKey(NAME);
const OWNER = "closing-domain@example.test";
const drops = (c: Command) => (c[0] === "EVAL" || c[0] === "DEL") && c.some((x) => String(x) === KEY);

/** A store on the domain, renamed once, whose plan ended and whose data is due to be deleted. */
async function closing(letGo = false): Promise<void> {
  redis.pipeline = original;
  redis.clear();
  redis.run(["HSET", WALK_KEY, "phase", "idle", "cursor", "0", "started", 1, "finished", 1]);
  await claimHandle(OWNER, "firstname", "A store that closes", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await setDomain(OWNER, { name: NAME, addedAt: "2026-10-30T12:00:00.000Z", liveAt: "" });
  await renameHandle(OWNER, "secondname");
  if (letGo && !(await releaseHandle(OWNER, "firstname")).ok) throw new Error("the first address was not let go");
  const store = (await storeForEmail(OWNER))!;
  await closeForErasure(OWNER);
  await markDue(storeRef(store), Date.now() - 1000);
}
const walk = () => eraseClosed(Date.now() + 60_000, async () => {}, Date.now());
const gone = async () => (await storeForEmail(OWNER)) === null;

async function main(): Promise<void> {
  part("Another store's domain stays, proved or only claimed");
  for (const held of ["otherstore", "?otherstore", "firstname2", "released"]) {
    await closing();
    redis.run(["SET", KEY, held]);
    await walk();
    is(`the store is gone and the domain still says ${held}`, [await gone(), redis.run(["GET", KEY])], [true, held]);
  }

  part("Its own goes, under each address it has, proved or not");
  for (const held of ["secondname", "?secondname", "firstname", "?firstname"]) {
    await closing();
    redis.run(["SET", KEY, held]);
    await walk();
    is(`the store is gone and so is ${held}`, [await gone(), redis.run(["GET", KEY])], [true, null]);
  }
  await closing();
  await walk();
  is("a domain nobody holds: nothing is written", [await gone(), redis.run(["EXISTS", KEY])], [true, 0]);

  part("Under an address the store let go of");
  const NEXT = "next-at-address@example.test";
  /** Another store at the address the closing one let go of, on `domain`. */
  const next = async (domain: string | null) => {
    redis.run(["DEL", "nl:store:handle:firstname"]);
    if (!(await claimHandle(NEXT, "firstname", "The next store there", "")).ok) throw new Error("the address was not taken");
    if (domain) await setDomain(NEXT, { name: domain, addedAt: "2026-11-30T12:00:00.000Z", liveAt: "" });
  };
  for (const held of ["firstname", "?firstname"]) {
    await closing(true);
    redis.run(["SET", KEY, held]);
    await walk();
    is(`${held}, nobody there since: it goes`, [await gone(), redis.run(["GET", KEY])], [true, null]);
    for (const domain of [null, "elsewhere.example.com"]) {
      await closing(true);
      redis.run(["SET", KEY, held]);
      await next(domain);
      await walk();
      is(`${held}, a store there since, on ${domain ?? "no domain"}: it goes, never left opening that store`, [await gone(), redis.run(["GET", KEY])], [true, null]);
    }
    await closing(true);
    redis.run(["SET", KEY, held]);
    await next(NAME);
    await walk();
    is(`${held}, a store there since that connected this domain: it stays that store's`, [await gone(), redis.run(["GET", KEY])], [true, held]);
  }
  for (const held of ["otherstore", "?otherstore"]) {
    await closing(true);
    redis.run(["SET", KEY, held]);
    await walk();
    is(`${held}, never an address of this store: it stays`, [await gone(), redis.run(["GET", KEY])], [true, held]);
  }
  await closing(true);
  redis.run(["SET", KEY, "firstname"]);
  await next(null);
  redis.pipeline = (async (commands: Command[]) => (commands.length === 1 && commands[0][0] === "GET" && commands[0][1] === "nl:store:handle:firstname" ? [7] : original(commands))) as typeof redis.pipeline;
  await walk();
  redis.pipeline = original;
  is("who is there does not read: the store waits, with the domain as it was", [await gone(), redis.run(["GET", KEY])], [false, "firstname"]);

  part("Another store proves it while this one closes");
  await closing();
  redis.run(["SET", KEY, "?secondname"]);
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some(drops)) redis.run(["SET", KEY, "otherstore"]);
    return original(commands);
  }) as typeof redis.pipeline;
  await walk();
  is("it stays the other store's", [await gone(), redis.run(["GET", KEY])], [true, "otherstore"]);

  part("An answer that says nothing: the store waits, and the next run finishes it");
  await closing();
  redis.run(["SET", KEY, "secondname"]);
  let lost = 1;
  redis.pipeline = (async (commands: Command[]) => {
    if (lost && commands.some(drops)) {
      lost -= 1;
      return [null];
    }
    return original(commands);
  }) as typeof redis.pipeline;
  await walk();
  is("the store's record is still there", [lost, await gone(), redis.run(["GET", KEY])], [0, false, "secondname"]);
  const realNow = Date.now;
  Date.now = () => realNow() + 21 * 60 * 60 * 1000;
  for (let i = 0; i < 4 && !(await gone()); i += 1) await walk();
  Date.now = realNow;
  is("then both are gone", [await gone(), redis.run(["GET", KEY])], [true, null]);

  part("The step on its own: the lock lost, and an answer that is neither");
  redis.pipeline = original;
  redis.clear();
  const held = { key: "nl:store:lock:synthetic", token: "walk", ttlSeconds: 60 };
  redis.run(["SET", held.key, "somebody else"]);
  redis.run(["SET", KEY, "secondname"]);
  is("a lock that is another's lets nothing go", [await dropClosingDomain(held, NAME, ["secondname"]), redis.run(["GET", KEY])], [false, "secondname"]);
  redis.pipeline = (async () => ["1"]) as typeof redis.pipeline;
  is("an answer that is not one of the two is thrown", await dropClosingDomain(held, NAME, ["secondname"]).then(() => "answered", (error: Error) => error.name), "UnknownReplyError");

  part("The domain stops leading here at once on the server that closed it");
  await closing();
  redis.run(["SET", KEY, "secondname"]);
  is("(control) it led to the store", await handleForDomain(NAME), "secondname");
  await walk();
  is("and leads nowhere", await handleForDomain(NAME), null);
}

main().then(done);
