/**
 * "Email me when it's back" (lib/stock-alert-send.ts askBackInStock) while the person is deleted from the store: the
 * deletion takes their places and the links it finds, and a place or a link written after that stayed for as long as a
 * year, with their address on it. Now the request looks for the deletion's note once it has written: it takes back
 * what it wrote and sends nothing. Synthetic store and people; in-memory Redis; the email service is a stand-in.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setProductExtras, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { erasePerson } from "@/lib/person-erasure";
import { askBackInStock } from "@/lib/stock-alert-send";
import { dataKey } from "@/lib/store-data";
import { suppressCommand, suppressedKey } from "@/lib/suppression";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

type Command = (string | number)[];
let emails = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") {
    emails += 1;
    return Response.json({ id: "email_1" });
  }
  return Response.json({ object: "list", data: [], has_more: false });
}) as typeof fetch;

const OWNER = "owner@example.com";
const EMAIL = "Fan@Example.test";

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  await claimHandle(OWNER, "harbor", "Harbor Prints", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_harbor", subscriptionId: "sub_harbor", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Harbor Prints", address: "12 Harbor Road, Portland, ME 04101" });
  const made = await addProduct(OWNER, "Signed Print", "", "40", null);
  if (!made.ok) throw new Error("no product");
  const pid = made.product.id;
  await setProductExtras(OWNER, pid, { stock: 1 });
  const store = (await storeForEmail(OWNER)) as Store;
  const product = (await readListing(store, pid))!;
  const listKey = `nl:sa:${store.statsId}:${pid}`;
  const pipe = redis.pipeline.bind(redis);
  /** The room the list takes; a confirm link's own is counted apart, and ends with its day. */
  const room = () => redis.run(["HGET", dataKey(store)!, `sa:${pid}`]);
  const ask = () => askBackInStock({ store, product, email: EMAIL, left: 0, origin: "https://marktmorgen.com" });
  /** What is written with the address on it: places on the list, and links to confirm or leave. */
  const links = new Set<string>();
  const kept = () => [redis.run(["HLEN", listKey]), [...links].filter((key) => redis.run(["EXISTS", key]) === 1).length];
  /** Runs `work` once, just before the first batch that `at` picks. */
  const between = (at: (batch: Command[]) => boolean, work: () => Promise<unknown>) => {
    let once = false;
    links.clear();
    redis.pipeline = (async (batch: Command[]) => {
      if (!once && at(batch)) {
        once = true;
        await work();
      }
      for (const [name, key, value] of batch) if (name === "SET" && String(value).includes(EMAIL.toLowerCase()) && String(value).includes(pid)) links.add(String(key));
      return pipe(batch);
    }) as typeof redis.pipeline;
  };
  const placing = (batch: Command[]) => String(batch[0][1]).startsWith("-- marktmorgen:stock-alert-add:");
  const linking = (batch: Command[]) => batch.some(([name, , value]) => name === "SET" && String(value).includes(pid) && String(value).includes('"k":"leave"'));
  const erase = async () => {
    const mine = redis.pipeline;
    redis.pipeline = pipe as typeof redis.pipeline;
    is("the deletion itself is whole", (await erasePerson(store, EMAIL, { kind: "person" })).ok, true);
    redis.pipeline = mine;
  };
  const fresh = () => {
    redis.run(["DEL", suppressedKey(store.listId!)]);
    emails = 0;
  };

  part("the person is deleted while they ask: nothing of theirs stays, and nothing is sent");
  for (const [name, at] of [["just before their place is written", placing], ["between their place and its links", linking]] as const) {
    fresh();
    const before = room();
    between(at, erase);
    is(name, [await ask(), emails, links.size, kept()], ["error", 0, 2, [0, 0]]);
    redis.pipeline = pipe as typeof redis.pipeline;
    // A place the deletion itself took keeps its room until the store is counted again, as for any deleted person.
    if (at === placing) is("and its room comes back", room(), before);
  }

  part("how long a deletion may still run");
  fresh();
  redis.run(suppressCommand(store.listId!, EMAIL, Math.floor(Date.now() / 1000) - 600));
  between(() => false, async () => {});
  is("begun ten minutes ago: the same", [await ask(), emails, kept()], ["error", 0, [0, 0]]);
  fresh();
  redis.run(suppressCommand(store.listId!, EMAIL, Math.floor(Date.now() / 1000) - 3_600));
  is("an hour ago, and they ask again: kept, and written to", [await ask(), emails, kept()], ["sent", 1, [1, 2]]);

  part("whether they were deleted cannot be read: nothing is sent");
  for (const reply of [null, -1, "0", 1]) {
    fresh();
    redis.run(["DEL", listKey]);
    links.clear();
    redis.pipeline = (async (batch: Command[]) => (await pipe(batch)).map((said, i) => (String(batch[i][1]).startsWith("-- marktmorgen:erased-within:") ? reply : said))) as typeof redis.pipeline;
    is(`read as ${JSON.stringify(reply)}`, [await ask(), emails, redis.run(["HLEN", listKey])], ["error", 0, 0]);
    redis.pipeline = pipe as typeof redis.pipeline;
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
