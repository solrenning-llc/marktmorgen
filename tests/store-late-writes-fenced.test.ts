/**
 * Three writes of a store's own keys that could land after its erasure and put an erased family back:
 *   - the month's payday claim, taken after the store's book was read (#5168);
 *   - the community's About page counts, kept after its posts were read (#5211);
 *   - a server-side ad token or test code, saved from the studio (#5195).
 * Each store is erased while the work is on its way, as closeStoreRecord leaves it (its id key and record gone) or
 * with only its erasing mark set, and nothing may be written, sent or paid for it. A live store keeps all three.
 *
 * Synthetic stores only; Resend and Stripe are stand-ins; MemoryRedis.
 */
import { mock } from "node:test";
import { serverSetup, setServerToken, setTestCode } from "@/lib/ad-events";
import { NO_AFFILIATES, parseAffiliateSetting } from "@/lib/affiliate-setting";
import { sendPaydayEmails } from "@/lib/affiliate-payday";
import { ABOUT_REFRESH_COMMANDS, aboutCounts } from "@/lib/community-about";
import type { CommunityConfig } from "@/lib/community";
import { NO_ABOUT_PAGE } from "@/lib/community-about-setting";
import { UnknownReplyError } from "@/lib/redis-reply";
import { ERASING_KEY, type Store, claimHandle, ensureStatsId, erasingField, ownerKey, setAffiliateSetting, setStripeAccount, setSubscription, storeForEmail, storeIdCommand, storeRef } from "@/lib/store";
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
const DAY = 86_400;
const T0 = Math.floor(NOW.getTime() / 1000) - 400 * DAY;
type How = "gone" | "erasing";

async function shop(): Promise<Store & { statsId: string }> {
  redis.clear();
  sent.length = 0;
  await claimHandle(OWNER, "latewrites", "Late Writes", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_TestLateWrites1", true);
  await setSubscription(OWNER, { customerId: "cus_LateWrites01", subscriptionId: "sub_LateWrites01", active: true, period: paidPeriod() });
  await setAffiliateSetting(OWNER, parseAffiliateSetting({ ...NO_AFFILIATES, enabled: true, payday: 15 }));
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
const threw = (work: Promise<unknown>) => work.then(() => "answered", (error: unknown) => (error instanceof UnknownReplyError ? "refused" : `threw: ${String(error)}`));

async function withSale(): Promise<Store & { statsId: string }> {
  const store = await shop();
  const aff = "a1a1a1a1a1a1";
  await redis.pipeline([
    ["HSET", `nl:aff:${store.statsId}:people`, aff, JSON.stringify({ id: aff, email: `${aff}@example.com`, code: "a1a1a", status: "approved", appliedAt: T0 * 1000, decidedAt: T0 * 1000, note: "" })],
    ["HSET", `nl:aff:${store.statsId}:sales`, "cs_1", JSON.stringify({ ref: "cs_1", pi: "pi_cs_1", aff, at: T0 + 10 * DAY, product: "prod01", title: "Bread course", base: 1000, total: 1000, currency: "usd", rate: 20, self: false, how: "click" })],
  ]);
  return store;
}

const COMMUNITY = "c0ffee".padEnd(32, "0");
const config = { page: { ...NO_ABOUT_PAGE, on: true, counts: true } } as unknown as CommunityConfig;
const TOKEN = "EAAB" + "k".repeat(60);
const payday = () => sendPaydayEmails(Date.now() + 20_000, NOW);

async function main(): Promise<void> {
  for (const how of ["gone", "erasing"] as const) {
    const label = how === "gone" ? "its record gone" : "its erasure begun";

    part(`The payday claim, the store erased while its book was read (${label})`);
    const paid = await withSale();
    const run = await erasedAfter(paid, how, (c) => String(c[1]).startsWith(`nl:aff:${paid.statsId}:sales`), payday);
    is("nothing sent", [run.sent, sent.length], [0, 0]);
    is("and no claim put back", under("nl:aff:payday:"), []);

    part(`The month kept for good after its email, the store erased meanwhile and the hold run out (${label})`);
    const late = await withSale();
    const claim = `nl:aff:payday:${late.statsId}:2026-11`;
    await erasedAfter(late, how, (c) => c[0] === "EVAL" && c[5] === claim, async () => {
      const real = redis.pipeline;
      // The hold ran out before it could be made the month's: its EXPIRE finds nothing, and it is written again.
      redis.pipeline = (async (commands: (string | number)[][]) => {
        if (commands[0]?.[0] === "EXPIRE" && commands[0][1] === claim) redis.run(["DEL", claim]);
        return real.call(redis, commands);
      }) as typeof redis.pipeline;
      try {
        await payday();
      } finally {
        redis.pipeline = real;
      }
    });
    is("no claim put back", under("nl:aff:payday:"), []);

    part(`The About page's counts, the store erased while its posts were read (${label})`);
    const open = await shop();
    const counts = await erasedAfter(open, how, (c) => c[0] === "ZREVRANGE", () => aboutCounts(open, COMMUNITY, config));
    is("this visit still shows what it read", counts, { joined: 0, posts: { n: 0, atLeast: false } });
    is("and nothing of the community is put back", under(`nl:cm:${COMMUNITY}`), []);

    part(`A server-side ad token, the store erased while it was saved (${label})`);
    for (const [what, save] of [
      ["a token saved", (s: Store) => setServerToken(s, "meta", TOKEN)],
      ["a token removed", (s: Store) => setServerToken(s, "meta", "")],
      ["a test code", (s: Store) => setTestCode(s, "TEST777")],
    ] as const) {
      const ads = await shop();
      is(`${what}: refused, never said saved`, await erasedAfter(ads, how, (c) => c[0] === "GET" && c[1] === `nl:adsrv:${ads.statsId}`, () => threw(save(ads))), "refused");
      is(`${what}: no setup put back`, under("nl:adsrv:"), []);
    }
  }

  part("A live store keeps all three");
  const live = await withSale();
  is("the payday email goes once", [(await payday()).sent, (await payday()).sent, sent.length], [1, 0, 1]);
  is("its month is claimed", under("nl:aff:payday:"), [`nl:aff:payday:${live.statsId}:2026-11`]);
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
  is("for six hours", redis.run(["TTL", `nl:cm:${COMMUNITY}:about`]), 6 * 3600);
  is("a token and a test code are saved", [await setServerToken(live, "meta", TOKEN), await setTestCode(live, "TEST777")], ["saved", true]);
  const setup = await serverSetup(live.statsId);
  is("and read back", [setup.on.meta, setup.testCode], [true, "TEST777"]);
  is("a token removed is removed, the test code left", [await setServerToken(live, "meta", ""), (await serverSetup(live.statsId)).on.meta, (await serverSetup(live.statsId)).testCode], ["removed", false, "TEST777"]);

  part("A store with no stats id has no setup to change");
  is("a token is refused", await threw(setServerToken({ ...live, statsId: null }, "meta", TOKEN)), "refused");

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
