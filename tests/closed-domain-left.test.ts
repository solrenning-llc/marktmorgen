/**
 * #6059: a store that closed left its own domain on the project at Vercel, with no store and nothing that would take it
 * off. The closing now lists it in the step that lets its key go, and the hourly job takes each one off, only while no
 * store holds it and only said as off when Vercel says so. The real closing walk and the real scheduled route, on the
 * in-memory Redis; Vercel is a stand-in fetch.
 */
import { WALK_KEY, eraseClosed, markDue } from "@/lib/closed-store-data";
import { DOMAINS_LEFT_PER_RUN, DOMAIN_LEFT_TRY_COMMANDS, connectDomain, domainKey, domainProved, handleForDomain, takeLeftDomainsOff } from "@/lib/domains";
import { GET as closedData } from "@/app/api/cron/closed-data/route";
import { claimHandle, ensureStatsId, ensureStoreId, setDomain, storeForEmail, storeRef, type Store } from "@/lib/store";
import { storeHoldsDomain } from "@/lib/store-exact";
import { proveDomain } from "@/lib/domain-proof";
import type { NextRequest } from "next/server";
import { store as redis } from "./redis-stub";
import { closeForErasure } from "./closed-for-erasure";
import { done, is, part } from "./check";

process.env.VERCEL_API_TOKEN = "test-token";
process.env.VERCEL_PROJECT_ID = "prj_left";
process.env.CRON_SECRET = "cron-secret-only-a-stand-in-0123456789";

type Command = (string | number)[];
const original = redis.pipeline.bind(redis);
const LEFT = "nl:domain:left";
const NAME = "shop.example.com";
const KEY = domainKey(NAME);
const OWNER = "left-domain@example.test";
const HOUR = 3_600_000;
const far = () => Date.now() + 120_000;
const takeOff = (until: number, now?: number) => takeLeftDomainsOff(until, storeHoldsDomain, now);

let asked: string[] = [];
let drop: () => number | Promise<number> = () => 200;
let project = 200;
let add = 200;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? "GET";
  if (url.hostname !== "api.vercel.com") return new Response("{}", { status: 500 });
  asked.push(`${method} ${url.pathname}`);
  const status = method === "DELETE" ? await drop() : method === "POST" ? add : method === "GET" && url.pathname === "/v9/projects/prj_left" ? project : 200;
  return new Response("{}", { status });
}) as typeof fetch;

const left = () => redis.run(["ZRANGE", LEFT, 0, -1, "WITHSCORES"]) as string[];
const reset = (names: string[] = []) => {
  redis.pipeline = original;
  redis.clear();
  asked = [];
  drop = () => 200;
  project = 200;
  add = 200;
  for (const name of names) redis.run(["ZADD", LEFT, 0, name]);
};
const off = (name: string) => `DELETE /v9/projects/prj_left/domains/${name}`;
const outcome = <T>(run: Promise<T>) => run.catch((error: Error) => error.name);

/** A store on the domain whose plan ended and whose data is due to be deleted, its key holding `held`. */
async function closing(held: string | null): Promise<void> {
  reset();
  redis.run(["HSET", WALK_KEY, "phase", "idle", "cursor", "0", "started", 1, "finished", 1]);
  await claimHandle(OWNER, "leftstore", "A store that closes", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await setDomain(OWNER, { name: NAME, addedAt: "2026-10-30T12:00:00.000Z", liveAt: "" });
  if (held) redis.run(["SET", KEY, held]);
  const store = (await storeForEmail(OWNER))!;
  await closeForErasure(OWNER);
  await markDue(storeRef(store), Date.now() - 1000);
}

async function main(): Promise<void> {
  console.error = () => {};

  part("The closing lists the domain it lets go of, and only that");
  for (const [held, listed] of [["leftstore", true], ["?leftstore", true], [null, true], ["otherstore", false], ["?otherstore", false]] as const) {
    await closing(held);
    await eraseClosed(far(), async () => {}, Date.now());
    is(`the key holding ${held ?? "nothing"}`, [await storeForEmail(OWNER), left()], [null, listed ? [NAME, "0"] : []]);
  }

  part("The hourly job, end to end: the store closes and its domain is taken off Vercel");
  await closing("leftstore");
  const run = async () => {
    const answer = await closedData(new Request("https://marktmorgen.com/api/cron/closed-data", { headers: { authorization: `Bearer ${process.env.CRON_SECRET}` } }) as unknown as NextRequest);
    const body = (await answer.json()) as { ok: boolean; error?: string; domains?: unknown };
    return [answer.status, body.ok, body.error ?? null, body.domains ?? null];
  };
  is("the run says so", await run(), [200, true, null, { off: 1, failed: 0 }]);
  is("asked once, off the list, and its key free", [asked, left(), redis.run(["EXISTS", KEY])], [[off(NAME)], [], 0]);
  reset();
  redis.pipeline = (async (commands: Command[]) => (commands[0]?.[1] === LEFT ? [7] : original(commands))) as typeof redis.pipeline;
  is("a list that does not read is a failed run, never none left", await run(), [500, false, "domains_unread", null]);

  part("Off only when Vercel says so");
  for (const [name, status, there, gone] of [["200", 200, 200, true], ["404, the project there", 404, 200, true], ["404, the project not found either", 404, 404, false], ["403", 403, 200, false], ["429", 429, 200, false], ["500", 500, 200, false]] as const) {
    reset([NAME]);
    drop = () => status;
    project = there;
    const now = Date.now();
    is(name, await takeOff(far(), now), gone ? { off: 1, failed: 0 } : { off: 0, failed: 1 });
    is(`${name}: ${gone ? "out of the list" : "in the list, with when it was tried"}`, left(), gone ? [] : [NAME, String(Math.floor(now / 1000))]);
    is(`${name}: its key ${status === 500 ? "left to lapse, the ask may still land" : "free"}`, [redis.run(["EXISTS", KEY]), Number(redis.run(["TTL", KEY])) > 0], status === 500 ? [1, true] : [0, false]);
    if (gone) continue;
    redis.run(["DEL", KEY]);
    asked = [];
    drop = () => 200;
    is(`${name}: not again within the day`, [await takeOff(far(), now + 19 * HOUR), asked], [{ off: 0, failed: 0 }, []]);
    is(`${name}: and again after it`, [await takeOff(far(), now + 21 * HOUR), left()], [{ off: 1, failed: 0 }, []]);
  }
  reset([NAME]);
  drop = () => Promise.reject(new Error("fetch failed (synthetic)"));
  is("no answer: tried again, the key left to lapse", [await takeOff(far()), redis.run(["EXISTS", KEY])], [{ off: 0, failed: 1 }, 1]);

  part("A domain that a store holds by now is that store's");
  for (const held of ["newstore", "?newstore"]) {
    reset([NAME]);
    await claimHandle(OWNER, "newstore", "The new one", "");
    await setDomain(OWNER, { name: NAME, addedAt: "2026-12-01T12:00:00.000Z", liveAt: "" });
    redis.run(["SET", KEY, held]);
    is(`${held}: Vercel is not asked, and it leaves the list`, [await takeOff(far()), asked, left(), redis.run(["GET", KEY])], [{ off: 0, failed: 0 }, [], [], held]);
  }
  reset([NAME]);
  redis.run(["SET", KEY, ".another-run"]);
  is("another run on it: left to that one, still in the list", [await takeOff(far()), asked, left().length], [{ off: 0, failed: 1 }, [], 2]);

  // A claim not proved yet whose store does not have the domain: a press that did not end left it.
  for (const [name, set] of [["on no domain", async () => {}], ["on another domain", () => setDomain(OWNER, { name: "other.example.com", addedAt: "2026-12-01T12:00:00.000Z", liveAt: "" })]] as const) {
    reset([NAME]);
    await claimHandle(OWNER, "newstore", "The new one", "");
    await set();
    redis.run(["SET", KEY, "?newstore"]);
    is(`a claim of a store ${name}: Vercel is not asked, and it stays in the list`, [await takeOff(far()), asked, left().length], [{ off: 0, failed: 1 }, [], 2]);
    redis.run(["DEL", KEY]);
    is("and it goes once the claim has ended", [await takeOff(far(), Date.now() + 21 * HOUR), left()], [{ off: 1, failed: 0 }, []]);
  }
  reset([NAME]);
  await claimHandle(OWNER, "newstore", "The new one", "");
  await setDomain(OWNER, { name: NAME, addedAt: "2026-12-01T12:00:00.000Z", liveAt: "" });
  redis.run(["SET", KEY, "?newstore"]);
  redis.pipeline = (async (commands: Command[]) => (commands[0]?.[0] === "GET" && String(commands[0][1]).startsWith("nl:store:handle:") ? [undefined] : original(commands))) as typeof redis.pipeline;
  is("whether its store has it does not read: it stays in the list", [await takeOff(far()), asked], [{ off: 0, failed: 1 }, []]);
  redis.pipeline = original;

  part("A store whose connection Vercel refuses lets go of its claim, and the domain a closed store left is not forgotten");
  for (const [status, again] of [[429, true], [403, true], [400, false], [409, false]] as const) {
    reset([NAME]);
    await claimHandle("next@example.test", "nextstore", "The next one", "");
    await ensureStoreId("next@example.test");
    await setDomain("next@example.test", { name: NAME, addedAt: "2026-12-01T12:00:00.000Z", liveAt: "" });
    const refused = { ...(await storeForEmail("next@example.test"))!, domain: null, subscriptionActive: true, tier: "scale" } as Store;
    add = status;
    drop = () => 200;
    let on = true;
    const real = globalThis.fetch;
    // The hourly job runs while Vercel is asked: the store has the domain on its record just then.
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (init?.method === "POST") await takeOff(far());
      if (init?.method !== "POST" && init?.method !== "DELETE" && String(input).includes(NAME)) return new Response("{}", { status: 404 });
      return real(input, init);
    }) as typeof fetch;
    const said = await connectDomain(refused, NAME, { keep: async () => true as const, clear: async () => { on = false; return true; }, held: async () => on });
    globalThis.fetch = real;
    is(`refused with ${status}: ${again ? "listed again" : "not listed: it is not there"}`, [said.ok, redis.run(["GET", KEY]), left()], [false, null, again ? [NAME, "0"] : []]);
  }
  // One this store connected beside another's claim: the domain may be that store's by now, and is not listed for the job.
  reset();
  await claimHandle("next@example.test", "nextstore", "The next one", "");
  redis.run(["SET", KEY, "?otherstore"]);
  add = 429;
  is("beside another store's claim: not listed", [(await connectDomain({ ...(await storeForEmail("next@example.test"))!, subscriptionActive: true, tier: "scale" } as Store, NAME, { keep: async () => true as const, clear: async () => true, held: async () => false })).ok, redis.run(["GET", KEY]), left()], [false, "?otherstore", []]);

  part("While Vercel is asked, the domain is nobody's and nobody can take it");
  reset([NAME]);
  await claimHandle("next@example.test", "nextstore", "The next one", "");
  await ensureStoreId("next@example.test");
  const next = { ...(await storeForEmail("next@example.test"))!, subscriptionActive: true, tier: "scale" } as Store;
  const pending = { keep: async () => true as const, clear: async () => true, held: async () => true };
  const during: unknown[] = [];
  drop = async () => {
    during.push(await connectDomain(next, NAME, pending), await domainProved(NAME), await handleForDomain(NAME), await proveDomain(next, NAME));
    return 200;
  };
  await takeOff(far());
  is("a store that connects it then is told it is taken, and it opens no store; one that has it already is told to wait", during, [{ ok: false, reason: "taken" }, false, null, "waiting"]);
  is("a moment later it connects", (await connectDomain(next, NAME, pending)).ok, true);

  part("One that fails never holds the others, and a run keeps to its count and its time");
  const many = Array.from({ length: DOMAINS_LEFT_PER_RUN + 2 }, (_, i) => `shop${String(i).padStart(2, "0")}.example.com`);
  reset(many);
  let n = 0;
  drop = () => ((n += 1) === 1 ? 403 : 200);
  is("the first fails, the rest go", [await takeOff(far()), left().length / 2], [{ off: DOMAINS_LEFT_PER_RUN - 1, failed: 1 }, 3]);
  is("the next run takes the ones not reached", [await takeOff(far()), left().filter((_, i) => i % 2 === 0)], [{ off: 2, failed: 0 }, [many[0]]]);
  reset([NAME]);
  is("no time for another: nothing is asked", [await takeOff(Date.now() + 20_000), asked, left().length], [{ off: 0, failed: 0 }, [], 2]);

  part("An answer of the database that says nothing");
  for (const [what, op] of [["its key taken", "SET"], ["out of the list", "ZREM"]] as const) {
    reset([NAME]);
    redis.pipeline = (async (commands: Command[]) => (commands[0]?.[0] === op ? [undefined] : original(commands))) as typeof redis.pipeline;
    const said = await takeOff(far());
    redis.pipeline = original;
    is(`${what}: said as not finished, and still in the list`, [said.failed, asked, left().length], [op === "SET" ? 1 : 0, op === "SET" ? [] : [off(NAME)], 2]);
  }

  part("What one domain sends");
  reset([NAME]);
  let commands = 0;
  redis.pipeline = (async (list: Command[]) => ((commands += list.length + list.filter((c) => c[0] === "EVAL").length * 2), original(list))) as typeof redis.pipeline;
  await takeOff(far());
  redis.pipeline = original;
  is("within the counted most, beside the read of the list", commands - 1 <= DOMAIN_LEFT_TRY_COMMANDS, true);
  for (const domain of [NAME, "other.example.com"]) {
    reset([NAME]);
    await claimHandle(OWNER, "newstore", "The new one", "");
    await setDomain(OWNER, { name: domain, addedAt: "2026-12-01T12:00:00.000Z", liveAt: "" });
    redis.run(["SET", KEY, "?newstore"]);
    commands = 0;
    redis.pipeline = (async (list: Command[]) => ((commands += list.length + list.filter((c) => c[0] === "EVAL").length * 2), original(list))) as typeof redis.pipeline;
    await takeOff(far());
    redis.pipeline = original;
    is(`and so is the look at the store of a claim (${commands - 1})`, commands - 1 <= DOMAIN_LEFT_TRY_COMMANDS, true);
  }
  reset([NAME]);
  delete process.env.VERCEL_API_TOKEN;
  is("domains not set up: nothing is asked and nothing is lost", [await outcome(takeOff(far())), left().length], [{ off: 0, failed: 0 }, 2]);
}

main().then(done);
