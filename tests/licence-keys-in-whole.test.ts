/**
 * A key a creator uploads is written in two places: the set of every key the product ever had, and the pool it is given
 * out of. They were two steps. A key that reached only the first was in no pool, and the same list sent again skipped
 * it as "already added or given before": nobody ever got it, and nobody was told (#6264).
 *
 * The real upload, on the in-memory Redis, with each of its database calls failing in turn. Synthetic keys.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { addProduct, claimHandle, ensureStatsId, setProductKeys, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readProduct } from "@/lib/catalog";
import { addKeys, clearPool, MAX_POOL_KEYS } from "@/lib/licence-keys";
import { dataUsed } from "@/lib/store-data";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";

const OWNER = "owner@keysin.example";
process.env.STRIPE_SECRET_KEY = "sk_test_keys_in_only_a_stand_in";
const real = redis.pipeline.bind(redis);

async function setUp() {
  redis.clear();
  await claimHandle(OWNER, "keysin", "Keys In", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestKeysIn0001", true);
  await setSubscription(OWNER, { customerId: "cus_KeysIn000001", subscriptionId: "sub_KeysIn000001", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "Plugin", "", "25", null);
  if (!made.ok) throw new Error("no product");
  await setProductLink(OWNER, made.product.id, "https://example.com/plugin");
  assert.ok((await setProductKeys(OWNER, made.product.id, { source: "pool", prefix: "", groups: 4, groupLength: 4, lowAt: 0 })).ok);
  const store = (await storeForEmail(OWNER))!;
  const product = (await readProduct(store, made.product.id))!;
  const at = `nl:keys:${store.statsId}:${product.id}`;
  return { store, product, pool: `${at}:pool`, all: `${at}:all` };
}
const keys = (tab: string, n: number) => Array.from({ length: n }, (_, i) => `${tab}${String(i).padStart(3, "0")}-ABCD-EFGH-JKLM`);
const list = (key: string) => redis.run(["LRANGE", key, 0, -1]) as string[];
/** The upload with its `n`th database call failing, before or after it is done. Whether there was such a call. */
async function failing(n: number, done: boolean, upload: () => Promise<unknown>): Promise<boolean> {
  let call = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    call += 1;
    if (call !== n) return real(commands);
    if (done) await real(commands);
    throw new Error("synthetic");
  }) as typeof redis.pipeline;
  await upload().catch(() => undefined);
  redis.pipeline = real;
  return call >= n;
}

test("whichever call fails, the same list sent again leaves every key in the pool, once", async () => {
  for (const done of [false, true]) {
    for (let n = 1; n < 40; n += 1) {
      const { store, product, pool, all } = await setUp();
      const sent = keys("AAA", 3);
      const there = await failing(n, done, () => addKeys(store, product, sent));
      const again = await addKeys(store, product, sent);
      assert.deepEqual(list(pool), sent, `call ${n} failing ${done ? "after" : "before"} it was done`);
      assert.equal(redis.run(["SCARD", all]), 3);
      assert.deepEqual([again.added + again.known, again.overflow], [3, 0]);
      if (!there) break;
      assert.notEqual(n, 39, "the upload has fewer calls than this test tries");
    }
  }
});

test("an answer that is not one of the three for each key is never read as an upload", async () => {
  for (const odd of [3, null, "OK", [1, 1], [1, 1, 1, 1], [1, 1, 2], [1, 1, "1"], [1, 1, null], [1, 1, -2]]) {
    const { store, product } = await setUp();
    redis.pipeline = (async (commands: (string | number)[][]) => (await real(commands)).map((reply, i) => (String(commands[i][1]).includes("license-pool-push") ? odd : reply))) as typeof redis.pipeline;
    await assert.rejects(addKeys(store, product, keys("AAA", 3)), /room/, JSON.stringify(odd));
    redis.pipeline = real;
  }
});

test("new, had before and over the room, each told apart, and what had no room is not kept as had", async () => {
  const { store, product, pool, all } = await setUp();
  redis.run(["RPUSH", pool, ...keys("SEED", MAX_POOL_KEYS - 2)]);
  const [a, b, c, d] = keys("BBB", 4);
  assert.deepEqual(await addKeys(store, product, [a]).then((r) => [r.added, r.known, r.overflow]), [1, 0, 0]);
  assert.deepEqual(await addKeys(store, product, [b, a, c, d]).then((r) => [r.added, r.known, r.overflow]), [1, 1, 2]);
  assert.deepEqual(list(pool).slice(-2), [a, b]);
  const used = (await dataUsed(store))!.used;
  assert.deepEqual(await addKeys(store, product, [a, c]).then((r) => [r.added, r.known, r.overflow]), [0, 1, 1], "with no room at all");
  assert.equal((await dataUsed(store))!.used, used, "and what was not taken in gives its room in the store's data back");
  await clearPool(store, product);
  assert.deepEqual(await addKeys(store, product, [a, c, d]).then((r) => [r.added, r.known, r.overflow]), [2, 1, 0], "the ones left out come in; the one cleared does not come back");
  assert.deepEqual([list(pool), redis.run(["SCARD", all])], [[c, d], 4]);
});
