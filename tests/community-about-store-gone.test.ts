/**
 * The counts a community's About page shows were kept after its posts were read, without asking whether the store still
 * existed: one erased meanwhile got that key back (#5211, #5169). Each store is erased while the page is read, as
 * closeStoreRecord leaves it (its id key and record gone) or with only its erasing mark set.
 *
 * Synthetic stores only; Resend and Stripe are stand-ins; MemoryRedis.
 */
import { mock } from "node:test";
import { ABOUT_REFRESH_COMMANDS, aboutCounts } from "@/lib/community-about";
import type { CommunityConfig } from "@/lib/community";
import { NO_ABOUT_PAGE } from "@/lib/community-about-setting";
import { ERASING_KEY, type Store, claimHandle, ensureStatsId, erasingField, ownerKey, setStripeAccount, setSubscription, storeForEmail, storeIdCommand, storeRef } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const NOW = new Date(Date.UTC(2026, 10, 15, 14));
mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
process.env.STRIPE_SECRET_KEY = "sk_test_late_writes_only";
process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";

const sent: string[] = [];
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  if (new URL(String(input)).hostname === "api.resend.com") {
    sent.push(String((JSON.parse(String(init?.body ?? "{}")) as { subject?: string }).subject));
    return new Response(JSON.stringify({ id: `email_${sent.length}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

const OWNER = "late-writes@example.com";
type How = "gone" | "erasing";

async function shop(): Promise<Store & { statsId: string }> {
  redis.clear();
  sent.length = 0;
  await claimHandle(OWNER, "latewrites", "Late Writes", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_TestLateWrites1", true);
  await setSubscription(OWNER, { customerId: "cus_LateWrites01", subscriptionId: "sub_LateWrites01", active: true, period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  return { ...store, statsId: store.statsId! };
}

/** The store's erasure, as closeStoreRecord leaves it: its id key and record gone, or only its erasing mark set. */
async function erase(store: Store, how: How): Promise<void> {
  if (how === "erasing") redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]);
  else for (const key of [storeIdCommand(store.sid)[1], await ownerKey(storeRef(store))]) redis.run(["DEL", key]);
}

/** Runs `work` with the store erased right after the first command `when` names was answered. */
async function erasedAfter<T>(store: Store, how: How, when: (command: (string | number)[]) => boolean, work: () => Promise<T>): Promise<T> {
  const real = redis.pipeline;
  let waiting = true;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await real.call(redis, commands);
    if (waiting && commands.some(when)) {
      waiting = false;
      await erase(store, how);
    }
    return replies;
  }) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = real;
    is("the store was erased while the work was on its way", waiting, false);
  }
}

const under = (prefix: string) => redis.keys().filter((key) => key.startsWith(prefix));

const COMMUNITY = "c0ffee".padEnd(32, "0");
const config = { page: { ...NO_ABOUT_PAGE, on: true, counts: true } } as unknown as CommunityConfig;

async function main(): Promise<void> {
  for (const how of ["gone", "erasing"] as const) {
    const label = how === "gone" ? "its record gone" : "its erasure begun";

    part(`The About page's counts, the store erased while its posts were read (${label})`);
    const open = await shop();
    const counts = await erasedAfter(open, how, (c) => c[0] === "ZREVRANGE", () => aboutCounts(open, COMMUNITY, config));
    is("this visit still shows what it read", counts, { joined: 0, posts: { n: 0, atLeast: false } });
    is("and nothing of the community is put back", under(`nl:cm:${COMMUNITY}`), []);

  }

  part("A live store keeps them");
  const live = await shop();
  await redis.pipeline([
    ["ZADD", `nl:cm:${COMMUNITY}:feed`, NOW.getTime(), "p1"],
    ["SET", `nl:cm:${COMMUNITY}:p:p1`, JSON.stringify({ id: "p1", at: Math.floor(NOW.getTime() / 1000) - 60 })],
  ]);
  const real = redis.pipeline;
  let billed = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    // The community's own commands; a script is billed as its EVAL and what it calls: HGET, GET and SET.
    for (const c of commands) if (c.slice(1).some((part) => String(part).startsWith(`nl:cm:${COMMUNITY}`))) billed += c[0] === "EVAL" ? 4 : 1;
    return real.call(redis, commands);
  }) as typeof redis.pipeline;
  is("the counts are read", (await aboutCounts(live, COMMUNITY, config))?.posts, { n: 1, atLeast: false });
  redis.pipeline = real;
  is("working them out is counted at what it sends", billed, ABOUT_REFRESH_COMMANDS);
  is("the counts are kept", under(`nl:cm:${COMMUNITY}:about`), [`nl:cm:${COMMUNITY}:about`]);
  redis.run(["DEL", `nl:cm:${COMMUNITY}:about`]);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "EVAL") throw new Error("the answer to the write was lost");
    return real.call(redis, commands);
  }) as typeof redis.pipeline;
  is("a write that is not answered still shows what was read", (await aboutCounts(live, COMMUNITY, config))?.posts, { n: 1, atLeast: false });
  redis.pipeline = real;
  await aboutCounts(live, COMMUNITY, config);
  is("the next visit keeps them for six hours", redis.run(["TTL", `nl:cm:${COMMUNITY}:about`]), 6 * 3600);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
