/**
 * Two copies of a store are written after slow reads: the index its page is searched by (lib/store-search-index.ts,
 * #5263) and the numbers it shares (lib/verified-numbers.ts, #5269). A store erased in between got its copy back,
 * after its erasure had already looked for it. Here the erasure begins, or has ended, while the reads go on: nothing
 * is written, the search is refused and the store is not counted as updated. A live store keeps both.
 * Every service and identifier here is a local synthetic stand-in.
 */
import { ERASING_KEY, addProduct, claimHandle, ensureStatsId, erasingField, ownerKey, setSubscription, storeForEmail, storeIdCommand, storeRef, type Store } from "@/lib/store";
import { STORE_PAGE_SIZE } from "@/lib/catalog";
import { listingsToRead } from "@/lib/catalog-read-count";
import { SEARCH_UNAVAILABLE, searchIndexKey, searchStorePaid } from "@/lib/store-search-index";
import { refreshVerified } from "@/lib/verified-numbers";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { listingKeysRead } from "./listing-reads";
import { store as redis } from "./redis-stub";

const OWNER = "copies@example.com";
globalThis.fetch = (async () => {
  throw new Error("no outside service in this test");
}) as typeof fetch;

/** What happens once, while the products are read or the numbers' days are. */
let during: (() => Promise<void>) | null = null;
let when: (command: (string | number)[]) => boolean = () => false;
/** The fence answers neither yes nor no. */
let unknownFence = false;
const real = redis.pipeline.bind(redis);
redis.pipeline = (async (batch: (string | number)[][]) => {
  if (unknownFence && String(batch[0]?.[1]).includes("marktmorgen:store-cache-live")) return [-1];
  const replies = await real(batch);
  if (during && batch.some(when)) {
    const now = during;
    during = null;
    await now();
  }
  return replies;
}) as typeof redis.pipeline;

const erasures: [string, (store: Store) => Promise<void>][] = [
  ["begins", async (store) => void (await real([["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]]))],
  ["has ended", async (store) => void (await real([["DEL", storeIdCommand(store.sid)[1]], ["DEL", await ownerKey(storeRef(store))]]))],
];

async function shop(products: number, title: (n: number) => string = (n) => `Lesson ${n}`, summary = "A synthetic lesson."): Promise<Store> {
  redis.clear();
  await claimHandle(OWNER, "copies", "Copies House", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Copies000001", subscriptionId: "sub_Copies000001", active: true, tier: "scale", cycle: "month", period: paidPeriod() });
  for (let n = 1; n <= products; n += 1) if (!(await addProduct(OWNER, title(n), summary, "9", null)).ok) throw new Error(`no product ${n}`);
  return (await storeForEmail(OWNER))!;
}

async function main(): Promise<void> {
  part("the index a store's page is searched by");
  when = (command) => listingKeysRead(command).length > 0;
  for (const [how, erase] of erasures) {
    const store = await shop(STORE_PAGE_SIZE + 5);
    is("(control) some products are read for it", listingsToRead(store) > 0, true);
    during = () => erase(store);
    is(`the store's erasure ${how} meanwhile: the search is refused, and no index kept`, [await searchStorePaid(store, "lesson"), during, redis.run(["GET", searchIndexKey(store)])], [null, null, null]);
  }
  const unsure = await shop(STORE_PAGE_SIZE + 5);
  unknownFence = true;
  const answered = await searchStorePaid(unsure, "lesson");
  unknownFence = false;
  is("whether it is live is not known: found all the same, and no index kept", [answered && answered !== SEARCH_UNAVAILABLE ? answered.total : answered, redis.run(["GET", searchIndexKey(unsure)])], [STORE_PAGE_SIZE + 5, null]);
  const live = await shop(STORE_PAGE_SIZE + 5);
  const found = await searchStorePaid(live, "lesson");
  is("a live store: found, and its index kept", [found && found !== SEARCH_UNAVAILABLE ? found.total : found, typeof redis.run(["GET", searchIndexKey(live)])], [STORE_PAGE_SIZE + 5, "string"]);

  part("the note that a store's index is too large");
  const large = await shop(1_100, (n) => `${"講".repeat(70)} ${n}`, "検".repeat(300));
  during = () => erasures[0][1](large);
  is("the store's erasure begins meanwhile: no note kept", [await searchStorePaid(large, "講"), during, redis.run(["GET", searchIndexKey(large)])], [SEARCH_UNAVAILABLE, null, null]);

  part("the numbers a store shares");
  when = (command) => command[0] === "HMGET" || command[0] === "HGETALL" || command[0] === "PFCOUNT";
  for (const [how, erase] of erasures) {
    const store = await shop(1);
    during = () => erase(store);
    is(`the store's erasure ${how} meanwhile: no record, and none kept`, [await refreshVerified(store), during, redis.run(["GET", `nl:verified:${store.statsId}`])], [null, null, null]);
  }
  const shared = await shop(1);
  const record = await refreshVerified(shared);
  is("a live store: read, and kept as read", redis.run(["GET", `nl:verified:${shared.statsId}`]), JSON.stringify(record));
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
