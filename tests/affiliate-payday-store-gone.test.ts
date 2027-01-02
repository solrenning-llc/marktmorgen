/**
 * The month's payday claim was taken after the store's affiliate book was read, and kept after its email went, without
 * asking whether the store still existed: one erased meanwhile got that key back (#5168). Each store is erased while
 * the run is on its way, as closeStoreRecord leaves it (its id key and record gone) or with only its erasing mark set.
 *
 * Synthetic stores only; Resend, PayPal and Stripe are stand-ins; MemoryRedis.
 */
import { mock } from "node:test";
import { connectPayPal, setAutoPay } from "@/lib/paypal-payouts";
import { NO_AFFILIATES, parseAffiliateSetting } from "@/lib/affiliate-setting";
import { sendPaydayEmails } from "@/lib/affiliate-payday";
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
/** Every batch PayPal was asked to make. */
let presses = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api-m.paypal.com") {
    if (url.pathname === "/v1/oauth2/token") {
      return new Response(JSON.stringify({ access_token: "A21AAtoken", token_type: "Bearer", scope: "https://uri.paypal.com/payments/payouts openid", expires_in: 32400 }));
    }
    if (url.pathname === "/v1/payments/payouts" && init?.method === "POST") presses += 1;
    return new Response(JSON.stringify({ name: "INSUFFICIENT_FUNDS" }), { status: 422 });
  }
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
  presses = 0;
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

async function withSale(autoPay = false): Promise<Store & { statsId: string }> {
  const store = await shop();
  if (autoPay) {
    await connectPayPal(store, "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "EFGHijklMNOPqrstUVWXyz0123456789abcd");
    await setAutoPay(store, true);
  }
  const aff = "a1a1a1a1a1a1";
  await redis.pipeline([
    ["HSET", `nl:aff:${store.statsId}:people`, aff, JSON.stringify({ id: aff, email: `${aff}@example.com`, code: "a1a1a", status: "approved", appliedAt: T0 * 1000, decidedAt: T0 * 1000, note: "" })],
    ["HSET", `nl:aff:${store.statsId}:sales`, "cs_1", JSON.stringify({ ref: "cs_1", pi: "pi_cs_1", aff, at: T0 + 10 * DAY, product: "prod01", title: "Bread course", base: 1000, total: 1000, currency: "usd", rate: 20, self: false, how: "click" })],
  ]);
  return store;
}

const payday = () => sendPaydayEmails(Date.now() + 20_000, NOW);

async function main(): Promise<void> {
  for (const how of ["gone", "erasing"] as const) {
    const label = how === "gone" ? "its record gone" : "its erasure begun";

    part(`The payday claim, the store erased while its book was read (${label})`);
    for (const autoPay of [false, true]) {
      const store = await withSale(autoPay);
      const run = await erasedAfter(store, how, (c) => String(c[1]).startsWith(`nl:aff:${store.statsId}:sales`), payday);
      is(`${autoPay ? "paying by itself" : "only told"}: nothing sent, nobody paid, and no failure counted`, [run.sent, sent.length, presses, run.failed], [0, 0, 0, 0]);
      is("and no claim put back", under("nl:aff:payday:"), []);
    }

    part(`The month kept for good after its email, the store erased meanwhile and the hold run out (${label})`);
    for (const autoPay of [false, true]) {
      const late = await withSale(autoPay);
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
      // One that pays by itself stops before the payment and its email; one only told was written to before it.
      is("and nobody is paid", [presses, sent.length], [0, autoPay ? 0 : 1]);
    }
  }

  part("A live store keeps it");
  await withSale(true);
  await payday();
  is("one that pays by itself is pressed once", presses, 1);
  const live = await withSale();
  is("the payday email goes once", [(await payday()).sent, (await payday()).sent, sent.length], [1, 0, 1]);
  is("its month is claimed", under("nl:aff:payday:"), [`nl:aff:payday:${live.statsId}:2026-11`]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
