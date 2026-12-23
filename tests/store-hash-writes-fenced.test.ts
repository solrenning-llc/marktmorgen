/**
 * Two writes to a hash of a store's own that could land after its erasure and put an erased family back:
 *   - a checkout Stripe refused, counted once its answer came (lib/checkout-trouble.ts, #5207), and the day's email
 *     to the creator with its mark;
 *   - an ad spend line typed in the studio (lib/ad-spend.ts, #5197), with an operation id and without one.
 * Each store is erased while the work is on its way, as closeStoreRecord leaves it (its id key and record gone) or
 * with only its erasing mark set: nothing is written, nobody is emailed and the add is said not saved. A live store,
 * with an id or from before ids, keeps both. The script itself runs on a real Redis in
 * scripts/test_store_hash_live_redis.py.
 *
 * Synthetic stores only; Resend is a stand-in; MemoryRedis.
 */
import { NextRequest } from "next/server";
import { addSpend, readSpendLines } from "@/lib/ad-spend";
import { POST as spendRoute } from "@/app/api/store/spend/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { noteCheckoutTrouble, readTrouble } from "@/lib/checkout-trouble";
import { type StoreLiveFence, hashIfStoreLive } from "@/lib/live-fence";
import { ERASING_KEY, type Store, claimHandle, ensureStatsId, erasingField, ownerKey, setStripeAccount, setSubscription, storeForEmail, storeIdCommand, storeRef } from "@/lib/store";
import { StripeError } from "@/lib/stripe-account";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_hash_writes_only";
process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";

let emails = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  if (new URL(String(input)).hostname === "api.resend.com") {
    emails += 1;
    return new Response(JSON.stringify({ id: `email_${emails}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

const OWNER = "hash-writes@example.com";
const OP = "0123456789abcdef0123456789abcdef";
const today = new Date().toISOString().slice(0, 10);
const LINE = { channel: "instagram", campaign: "", cents: 1200, from: today, to: today };
const refused = new StripeError(400, "account_invalid", "Your account cannot currently make live charges.");
type How = "gone" | "erasing";
type Commands = (string | number)[][];

async function shop(): Promise<Store & { statsId: string }> {
  redis.clear();
  emails = 0;
  await claimHandle(OWNER, "hashwrites", "Hash Writes", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_TestHashWrites1", true);
  await setSubscription(OWNER, { customerId: "cus_HashWrites01", subscriptionId: "sub_HashWrites01", active: true, period: paidPeriod() });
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
  redis.pipeline = (async (commands: Commands) => {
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

/** What `work` answers, and how many round trips it made. */
async function trips<T>(work: () => Promise<T>): Promise<[T, number]> {
  const real = redis.pipeline;
  let n = 0;
  redis.pipeline = (async (commands: Commands) => {
    n += 1;
    return real.call(redis, commands);
  }) as typeof redis.pipeline;
  try {
    return [await work(), n];
  } finally {
    redis.pipeline = real;
  }
}

const under = (prefix: string) => redis.keys().filter((key) => key.startsWith(prefix));
const readsSpend = (store: Store) => (c: (string | number)[]) => c[0] === "HGETALL" && c[1] === `nl:stats:${store.statsId}:spend`;

async function main(): Promise<void> {
  for (const how of ["gone", "erasing"] as const) {
    const label = how === "gone" ? "its record gone" : "its erasure begun";

    part(`A checkout Stripe refused, its store erased while Stripe was answering (${label})`);
    let store = await shop();
    await erase(store, how);
    is("skipped, never counted", await noteCheckoutTrouble(store, refused), "skipped");
    is("nothing is put back, and nobody is emailed", [under("nl:cotrouble:"), emails], [[], 0]);

    part(`Its store erased between the count and the day's email (${label})`);
    store = await shop();
    is("counted, not emailed", await erasedAfter(store, how, (c) => c[0] === "EVAL" && c[5] === `nl:cotrouble:${store.statsId}`, () => noteCheckoutTrouble(store, refused)), "counted");
    is("no mark of the email, and no email", [under("nl:cotrouble:mail:"), emails], [[], 0]);

    for (const [what, op] of [["with an operation id", OP], ["with none", undefined]] as const) {
      part(`An ad spend line ${what}, its store erased while it was added (${label})`);
      store = await shop();
      is("said not saved", await erasedAfter(store, how, readsSpend(store), () => addSpend(store, { ...LINE, op })), { ok: false, reason: "unavailable" });
      is("no line is put back", under(`nl:stats:${store.statsId}:spend`), []);
    }

    part(`The same add through the studio's route (${label})`);
    store = await shop();
    const cookie = `${SESSION_COOKIE}=${await openSession(OWNER)}`;
    const post = () => spendRoute(new NextRequest("https://marktmorgen.com/api/store/spend", { method: "POST", headers: { host: "marktmorgen.com", origin: "https://marktmorgen.com", cookie, "content-type": "application/json" }, body: JSON.stringify({ action: "add", ...LINE, op: OP }) }));
    const answer = await erasedAfter(store, how, readsSpend(store), post);
    is("answered 503 unavailable, never ok", [answer.status, await answer.json()], [503, { ok: false, error: "unavailable" }]);
    is("no line is put back", under(`nl:stats:${store.statsId}:spend`), []);
  }

  part("A live store keeps both");
  const live = await shop();
  is("the refusal is counted and the creator told, once a day", [await noteCheckoutTrouble(live, refused), await noteCheckoutTrouble(live, refused), emails], ["emailed", "counted", 1]);
  const trouble = await readTrouble(live.statsId);
  is("both refusals are read back, with Stripe's words", [trouble.week, trouble.last?.code, trouble.last?.message], [2, "account_invalid", "Your account cannot currently make live charges."]);
  is("kept 35 days", redis.run(["TTL", `nl:cotrouble:${live.statsId}`]), 35 * 86_400);
  is("a line with an operation id, sent twice, and one with none", [(await addSpend(live, { ...LINE, op: OP })).ok, (await addSpend(live, { ...LINE, op: OP })).ok, (await addSpend(live, { ...LINE, cents: 700 })).ok], [true, true, true]);
  is("are two lines", (await readSpendLines(live.statsId)).spends.map((s) => s.cents).sort((a, b) => a - b), [700, 1200]);
  is("kept 400 days", redis.run(["TTL", `nl:stats:${live.statsId}:spend`]), 400 * 86_400);

  part("A store from before ids is told by its record's own stats id");
  const legacy: Store = { ...live, sid: "", extra: false };
  is("its line is kept", (await addSpend(legacy, { ...LINE, cents: 300 })).ok, true);
  is("another store's record under its owner's address refuses it", (await addSpend({ ...legacy, statsId: "s".repeat(24) }, LINE)), { ok: false, reason: "unavailable" });
  is("and a store with no stats id has nowhere to keep it: nothing read or written", await trips(() => addSpend({ ...legacy, statsId: null }, LINE)), [{ ok: false, reason: "unavailable" }, 0]);

  part("hashIfStoreLive: only an exact reply is a write done");
  const fence: StoreLiveFence = { live: "k:live", erasing: "k:erasing", field: "f", statsId: "", ref: "ref" };
  redis.run(["SET", "k:live", "ref"]);
  is("each command's reply, the expiry's last", await hashIfStoreLive(fence, "k:hash", [["HINCRBY", "n", 2], ["HSET", "a", "x"], ["HSETNX", "a", "y"]], 60), [2, 1, 0, 1]);
  is("nothing to write is unknown, and nothing is sent", await trips(() => hashIfStoreLive(fence, "k:none", [], 60)), ["unknown", 0]);
  is("a store from before ids with no stats id is unknown, and nothing is sent", await trips(() => hashIfStoreLive({ ...fence, statsId: null }, "k:none", [["HSET", "a", "x"]], 60)), ["unknown", 0]);
  const real = redis.pipeline;
  for (const [what, reply] of [["short", [[1]]], ["long", [[1, 1, 1]]], ["a count as text", [["1", 1]]], ["a fraction", [[0.5, 1]]], ["refused by the script", [-1]], ["no reply", []], ["queued", ["QUEUED"]]] as [string, unknown][]) {
    redis.pipeline = (async () => reply) as typeof redis.pipeline;
    is(`a reply ${what} is unknown`, await hashIfStoreLive(fence, "k:hash", [["HSET", "a", "x"]], 60), "unknown");
    redis.pipeline = real;
  }

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
