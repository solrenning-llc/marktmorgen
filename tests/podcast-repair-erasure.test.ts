/**
 * A feed's index found without its grant is repaired by writing the grant again (withGrant, lib/podcast-access.ts).
 * That repair reads the index first: when the person's deletion (forgetPodcastPerson takes the index and the grant in
 * one script) lands between the read and the write, the write must not put back a grant holding their address that no
 * index leads to any more, which a later deletion could never find (#3968, Codex L). The grant is written again only
 * while its index still names its token (ORDER_WRITE_IF_HELD, lib/order-data.ts). Control: a live repair still works.
 *
 * Synthetic only: an in-memory Redis, no provider.
 */
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { ORDER_WRITE_IF_HELD, orderWriteIfHeld } from "@/lib/order-data";
import { feedToken, forgetPodcastPerson, tokenKey } from "@/lib/podcast-access";
import { ORDERS_FEED_COMMANDS, ORDERS_FEED_MADE_COMMANDS } from "@/lib/buyer-orders-rules";
import { type OrdersMeter, OrdersBusy, type Purchase } from "@/lib/buyer-orders";
import { extrasFor } from "@/lib/purchase-cards";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";

type Pipeline = typeof redis.pipeline;
type Commands = (string | number)[][];
const OWNER = "podcast-repair-erasure@example.test";
const EMAIL = "listener@example.test";
const original: Pipeline = redis.pipeline.bind(redis);

async function world() {
  redis.clear();
  redis.pipeline = original;
  await claimHandle(OWNER, "podrepair", "Podcast Repair", "");
  await ensureStoreId(OWNER); await ensureStatsId(OWNER); await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_PodRepair", subscriptionId: "sub_PodRepair", active: true, tier: "pro", period: paidPeriod() });
  const made = await addProduct(OWNER, "Synthetic Radio", "", "19", null);
  assert.ok(made.ok);
  const store = (await storeForEmail(OWNER))!;
  // An index left without its grant, as the two separate writes before #4471 could leave it.
  const address = createHash("sha256").update(`nimbus-podcast:${EMAIL}`).digest("hex").slice(0, 32);
  await original([["SET", `nl:pod:by:${store.statsId}:${made.product.id}:${address}`, randomBytes(24).toString("hex")]]);
  return { id: made.product.id, store };
}

const grants = () => redis.keys().filter((k) => k.startsWith("nl:pod:t:"));
const indexes = () => redis.keys().filter((k) => k.startsWith("nl:pod:by:"));
const isGrantWrite = (commands: Commands) => commands.some((c) => c[0] === "EVAL" && c.some((x) => String(x).startsWith("nl:pod:t:")));

test("a deletion between the repair's read and its write leaves no grant behind", async () => {
  const { id, store } = await world();
  let fired = false;
  redis.pipeline = (async (commands: Commands) => {
    if (!fired && isGrantWrite(commands)) {
      fired = true;
      await forgetPodcastPerson(store, [id], EMAIL);
    }
    return original(commands);
  }) as Pipeline;
  let link: string | null;
  try {
    link = await feedToken(store, id, EMAIL);
  } finally {
    redis.pipeline = original;
  }
  assert.ok(fired, "the repair reached its write");
  assert.equal(link, null, "no link is handed out to a feed that was deleted");
  assert.deepEqual(indexes(), [], "the index stays deleted");
  assert.deepEqual(grants(), [], "no grant holding the address is written back");
  assert.equal(await forgetPodcastPerson(store, [id], EMAIL), 0, "a later deletion finds nothing left");
});

test("a deletion and a new purchase in between: only the grant the new index names is left", async () => {
  const { id, store } = await world();
  let fired = false;
  let bought: string | null = null;
  redis.pipeline = (async (commands: Commands) => {
    if (!fired && isGrantWrite(commands)) {
      fired = true;
      await forgetPodcastPerson(store, [id], EMAIL);
      bought = await feedToken(store, id, EMAIL);
    }
    return original(commands);
  }) as Pipeline;
  let link: string | null;
  try {
    link = await feedToken(store, id, EMAIL);
  } finally {
    redis.pipeline = original;
  }
  assert.ok(bought, "the new purchase has its feed");
  assert.equal(link, null, "the old token is not handed out");
  assert.equal(grants().length, 1, "one grant, the new purchase's");
  assert.equal(await feedToken(store, id, EMAIL), bought, "which the index leads to");
  await forgetPodcastPerson(store, [id], EMAIL);
  assert.deepEqual([...indexes(), ...grants()], [], "a later deletion takes all of it");
});

/** What `work` asks of Redis: every command sent, and every one inside its scripts. */
async function asked(work: () => Promise<unknown>): Promise<number> {
  const sending = redis.pipeline;
  const inside = redis.scriptCalls;
  let commands = 0;
  redis.pipeline = (async (batch: Commands) => {
    commands += batch.length;
    return sending(batch);
  }) as Pipeline;
  try { await work(); } finally { redis.pipeline = sending; }
  return commands + redis.scriptCalls - inside;
}

test("one feed, new, handed out again or repaired, asks no more than the buyer's page takes for it", async () => {
  const first = await world();
  const said: Record<string, number> = {};
  said.repaired = await asked(async () => assert.ok(await feedToken(first.store, first.id, EMAIL)));
  said.again = await asked(async () => assert.ok(await feedToken(first.store, first.id, EMAIL)));
  said.fresh = await asked(async () => assert.ok(await feedToken(first.store, first.id, "another@example.test")));
  const second = await addProduct(OWNER, "A second show", "", "19", null);
  assert.ok(second.ok);
  const shop = (await storeForEmail(OWNER))!;
  said.first = await asked(async () => assert.ok(await feedToken(shop, second.product.id, EMAIL)));
  // The repair that another call's write of the same grant comes just before: read once more to compare them.
  const raced = await world();
  redis.pipeline = (async (commands: Commands) => {
    if (isGrantWrite(commands)) {
      const token = String(redis.run(["GET", indexes()[0]]));
      redis.run(["SET", tokenKey(token), JSON.stringify({ s: raced.store.statsId, h: raced.store.handle, p: raced.id, e: EMAIL })]);
    }
    return original(commands);
  }) as Pipeline;
  try { said.raced = await asked(async () => assert.ok(await feedToken(raced.store, raced.id, EMAIL))); } finally { redis.pipeline = original; }
  assert.equal(Math.max(...Object.values(said)), ORDERS_FEED_COMMANDS + ORDERS_FEED_MADE_COMMANDS, JSON.stringify(said));
  assert.ok(said.again <= ORDERS_FEED_COMMANDS, JSON.stringify(said));
});

test("what making a feed takes is asked for before it is written, and only when one is made or repaired", async () => {
  const { id, store } = await world();
  let asks = 0;
  const making = async () => { asks += 1; };
  const refused = async () => { throw new Error("no room"); };
  await assert.rejects(feedToken(store, id, EMAIL, refused), /no room/);
  assert.equal(grants().length, 0, "refused: the missing grant is not written");
  assert.ok(await feedToken(store, id, EMAIL, making));
  assert.equal(asks, 1, "repaired");
  assert.ok(await feedToken(store, id, EMAIL, making));
  assert.equal(asks, 1, "handed out again");
  await assert.rejects(feedToken(store, id, "another@example.test", refused), /no room/);
  assert.deepEqual([indexes().length, grants().length], [1, 1], "refused: no new one is written");
  assert.ok(await feedToken(store, id, "another@example.test", making));
  assert.equal(asks, 2, "a new one");
});

test("the page of purchases takes that only for a feed it makes, and ends as for any read when the store has no room", async () => {
  const { id, store } = await world();
  const listed = [{ reference: "cs_test_A", productId: id, title: "Synthetic Radio", kind: "payment", paidAt: 1, courseProduct: null, podcastProduct: id, added: [], items: null, main: null, ended: false, option: null }] as unknown as Purchase[];
  const opening = async (refuse = -1, why = new OrdersBusy()) => {
    const takes: number[] = [];
    const meter = {
      take: async (commands: number) => { takes.push(commands); if (commands === refuse) throw why; },
    } as unknown as OrdersMeter;
    const read = await extrasFor(store, EMAIL, listed, meter).catch((error: unknown) => error);
    return { takes: takes.slice(0, 2), feed: read instanceof Error ? read.constructor : read && Boolean((read as { feeds: Map<string, string> }).feeds.get(id)) };
  };
  assert.deepEqual(await opening(ORDERS_FEED_MADE_COMMANDS), { takes: [ORDERS_FEED_COMMANDS, ORDERS_FEED_MADE_COMMANDS], feed: OrdersBusy });
  assert.equal((await opening(ORDERS_FEED_MADE_COMMANDS, new TypeError("no answer"))).feed, TypeError, "nor when the store does not answer: never a page without the feed that says nothing");
  assert.equal(grants().length, 0);
  assert.deepEqual(await opening(), { takes: [ORDERS_FEED_COMMANDS, ORDERS_FEED_MADE_COMMANDS], feed: true });
  const again = await opening();
  assert.equal(again.feed, true);
  assert.deepEqual(again.takes.filter((n) => n === ORDERS_FEED_MADE_COMMANDS), []);
});

test("a held write needs its key and the value, and an answer nobody knows is never a write", async () => {
  const { store } = await world();
  const write = (key: string, value: string) => orderWriteIfHeld(store, [["SET", "nl:pod:t:x", "y", "NX"]], key, value);
  await assert.rejects(write("", "v"), /needs its key/);
  await assert.rejects(write("k", ""), /needs its key/);
  await assert.rejects(write("k".repeat(513), "v"), /needs its key/);
  try {
    for (const unknown of [[-1], [-3, 1], []]) {
      redis.pipeline = (async () => [unknown]) as Pipeline;
      await assert.rejects(write("k", "v"), JSON.stringify(unknown));
    }
    redis.pipeline = (async () => [[-3]]) as Pipeline;
    assert.equal(await write("k", "v"), null, "the key no longer holds it");
  } finally {
    redis.pipeline = original;
  }
});

test("the in-memory Redis refuses the held write without its key, and counts each as one script", async () => {
  await world();
  const before = redis.scriptCalls;
  for (const count of [1, "x"]) assert.deepEqual(await original([["EVAL", ORDER_WRITE_IF_HELD, count, "k", "v"]]), [[-1]]);
  assert.equal(redis.scriptCalls, before);
  assert.deepEqual(await original([["EVAL", ORDER_WRITE_IF_HELD, 2, "nl:data:x", "k", "v"]]), [[-3]]);
  assert.equal(redis.scriptCalls, before + 1);
});

test("control: with no deletion, the repair writes the grant and hands out the indexed token", async () => {
  const { id, store } = await world();
  const indexed = (await original([["GET", indexes()[0]]]))[0];
  const link = await feedToken(store, id, EMAIL);
  assert.equal(link, indexed);
  assert.equal(grants().length, 1);
});
