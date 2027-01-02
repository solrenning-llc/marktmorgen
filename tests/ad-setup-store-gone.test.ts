/**
 * A token for an ad platform, or its test code, was saved from the studio without asking whether the store still
 * existed: one erased meanwhile got its sealed tokens back (#5195). Each store is erased while the change is on its way,
 * as closeStoreRecord leaves it (its id key and record gone) or with only its erasing mark set.
 *
 * Synthetic stores only; Resend and Stripe are stand-ins; MemoryRedis.
 */
import { mock } from "node:test";
import { serverSetup, setServerToken, setTestCode } from "@/lib/ad-events";
import { UnknownReplyError } from "@/lib/redis-reply";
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
const threw = (work: Promise<unknown>) => work.then(() => "answered", (error: unknown) => (error instanceof UnknownReplyError ? "refused" : `threw: ${String(error)}`));

const TOKEN = "EAAB" + "k".repeat(60);

async function main(): Promise<void> {
  for (const how of ["gone", "erasing"] as const) {
    const label = how === "gone" ? "its record gone" : "its erasure begun";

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

  part("A live store keeps its changes");
  const live = await shop();
  is("a token and a test code are saved", [await setServerToken(live, "meta", TOKEN), await setTestCode(live, "TEST777")], ["saved", true]);
  const setup = await serverSetup(live.statsId);
  is("and read back", [setup.on.meta, setup.testCode], [true, "TEST777"]);
  is("a token removed is removed, the test code left", [await setServerToken(live, "meta", ""), (await serverSetup(live.statsId)).on.meta, (await serverSetup(live.statsId)).testCode], ["removed", false, "TEST777"]);

  part("The write is not answered, or its answer does not read");
  const real = redis.pipeline;
  const answering = async (written: boolean, reply: unknown[] | null) => {
    await setTestCode(live, "");
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] !== "EVAL") return real.call(redis, commands);
      if (written) await real.call(redis, commands);
      if (!reply) throw new Error("synthetic");
      return reply;
    }) as typeof redis.pipeline;
    const said = await threw(setTestCode(live, "TEST888"));
    redis.pipeline = real;
    return [said, (await serverSetup(live.statsId)).testCode];
  };
  for (const reply of [null, [{}], []]) {
    is(`${JSON.stringify(reply)}, and it was written: said saved`, await answering(true, reply), ["answered", "TEST888"]);
    is(`${JSON.stringify(reply)}, and it was not: refused`, await answering(false, reply), ["refused", ""]);
  }

  part("A change that changes nothing, in a store being erased");
  await setTestCode(live, "TEST888");
  await erase(live, "erasing");
  is("is refused too", await threw(setTestCode(live, "TEST888")), "refused");

  part("A store with no stats id has no setup to change");
  is("a token is refused", await threw(setServerToken({ ...live, statsId: null }, "meta", TOKEN)), "refused");

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
