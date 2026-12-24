/**
 * Letting go of an old address that the store's own domain still points at, through the real route. A rename moves the
 * domain to the new address, but when that move is not known to be done the rename stands and the domain stays behind.
 * Letting the old address go then left the domain on a name that somebody else could take: the creator's visitors would
 * open a stranger's store, and the domain could not be taken off or connected again.
 *
 * Synthetic only: Redis is the in-memory stand-in.
 */
import { readFileSync } from "node:fs";
import { NextRequest } from "next/server";
import { POST as releaseRoute } from "@/app/api/store/release/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { domainKey } from "@/lib/domains";
import { claimHandle, ensureStoreId, renameHandle, setDomain, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const OWNER = "letgo@example.com";
const NAME = "shop.example.com";
const KEY = domainKey(NAME);
const HANDLE_KEY = "nl:store:handle:firstname";
type Command = (string | number)[];
/** One command answered otherwise, once, and not run. */
let next: { which: (c: Command) => boolean; reply: () => unknown[] } | null = null;
const real = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: Command[]) => {
  if (next && commands[0] && next.which(commands[0])) {
    const { reply } = next;
    next = null;
    return reply();
  }
  // The swap of pointDomain (lib/domains.ts), which the stand-in does not run: only while the key holds what was read,
  // its time to live kept.
  const [name, script, , key, from, to] = commands[0] ?? [];
  if (commands.length === 1 && name === "EVAL" && String(script).includes('"KEEPTTL"') && key === KEY) {
    if (redis.run(["GET", KEY]) !== from) return [0];
    const left = Number(redis.run(["TTL", KEY]));
    redis.run(left > 0 ? ["SET", KEY, to, "EX", left] : ["SET", KEY, to]);
    return [1];
  }
  return real(commands);
}) as typeof redis.pipeline;
const names = (c: Command) => c.some((x) => String(x) === KEY);
const moves = (c: Command) => c[0] === "EVAL" && names(c);
const holder = () => redis.run(["GET", KEY]);

async function main(): Promise<void> {
  /** A store renamed from "firstname" to "secondname"; its domain's key holds `at`. */
  const setUp = async (at: string | null, domain = true) => {
    redis.clear();
    next = null;
    await claimHandle(OWNER, "firstname", "My Store", "");
    await ensureStoreId(OWNER);
    await setSubscription(OWNER, { customerId: "cus_letgo", subscriptionId: "sub_letgo", active: true, tier: "scale", period: paidPeriod() });
    if (domain) await setDomain(OWNER, { name: NAME, addedAt: "2026-10-30T12:00:00.000Z", liveAt: "2026-11-01T12:00:00.000Z" });
    is("the store was renamed", (await renameHandle(OWNER, "secondname")).ok, true);
    if (at !== null) redis.run(["SET", KEY, at, "EX", 5_000]);
    return { session: await openSession(OWNER) };
  };
  const letGo = async (session: string) => {
    const response = await releaseRoute(new NextRequest("https://marktmorgen.com/api/store/release", { method: "POST", headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify({ handle: "firstname" }) }));
    const store = await storeForEmail(OWNER);
    return [response.status, ((await response.json()) as { error?: string }).error ?? "", store?.previousHandles.length, store?.releasedHandles.length, String(redis.run(["GET", HANDLE_KEY])).startsWith("released:")];
  };
  const LET_GO = [200, "", 0, 1, true];
  const KEPT = [503, "domain", 1, 0, false];

  part("A domain left behind by a rename goes to the store's present address first");
  let { session } = await setUp("firstname");
  is("the address is let go", await letGo(session), LET_GO);
  is("the domain opens this store", holder(), "secondname");

  ({ session } = await setUp("?firstname"));
  is("a claim not proved yet: let go", await letGo(session), LET_GO);
  is("it follows, still not proved, and still lapses", [holder(), Number(redis.run(["TTL", KEY])) > 0], ["?secondname", true]);

  part("What the domain's move could not tell: nothing is let go");
  for (const [said, which, reply] of [["who holds it reads strange", names, () => ["?", 7]], ["the move's reply is lost", moves, () => []], ["the domain changed meanwhile", moves, () => [0]]] as const) {
    ({ session } = await setUp("firstname"));
    next = { which, reply: reply as () => unknown[] };
    is(said, await letGo(session), KEPT);
    is(`${said}: the next press lets it go, and the domain follows`, [await letGo(session), holder()], [LET_GO, "secondname"]);
  }

  part("Nothing of the domain is touched otherwise");
  for (const at of ["secondname", "somebodyelse", "?somebodyelse", null]) {
    ({ session } = await setUp(at));
    is(`the domain's key at ${at}`, [await letGo(session), holder()], [LET_GO, at]);
  }
  ({ session } = await setUp("firstname", false));
  is("a store with no domain of its own asks nothing about one", [await letGo(session), holder()], [LET_GO, "firstname"]);

  part("What the creator reads");
  const said = readFileSync("components/old-addresses.tsx", "utf8").match(/\n {2}domain: "([^"]*)"/)?.[1] ?? "";
  is("that nothing changed, and what to do", [/nothing changed/.test(said), /Try again/.test(said)], [true, true]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
