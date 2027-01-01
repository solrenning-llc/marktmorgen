/**
 * A payout sent while the settling of the same store is finishing stays in the daily job (#4395, Codex G). The settling
 * reads the store's open batches, finds none left and takes the store out of the set the daily job goes through
 * (nl:pp:stores); a payout written between the two had just put its batch and the store there, and the store was taken
 * out again, so its batch was never read by the job. Both removals now happen only while no batch is open, in one step.
 *
 * Synthetic only: a stand-in for PayPal, which answers a batch read as PayPal does (its id, each item's id, receiver
 * and amount). Nothing real is reached.
 */
import { MARK_MANUAL_IF_LIVE, UNWATCH_IF_NONE_OPEN, connectPayPal, payWithPayPal, settleAllPayPal, settlePayPal } from "@/lib/paypal-payouts";
import { type Store, claimHandle, ensureStatsId, ensureStoreId, setStripeAccount, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "watch@example.com";
let store: Store;
let STATS = "";
let SID = "";
let OPEN = "";
const STORES = "nl:pp:stores";
type Item = { sender_item_id: string; receiver: string; amount: unknown };
const batches = new Map<string, Item[]>();
let reads: string[] = [];
/** Run once, while PayPal answers the next batch read; and the state its items then have. */
let whileRead: (() => Promise<unknown>) | null = null;
let itemsAre = "SUCCESS";

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.hostname === "api.stripe.com") return json({ object: "list", data: [], has_more: false });
  if (url.hostname !== "api-m.paypal.com") return json({ error: "unexpected" }, 404);
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AAtoken", token_type: "Bearer", scope: "https://uri.paypal.com/payments/payouts", expires_in: 32400 });
  if (url.pathname === "/v1/payments/payouts" && init?.method === "POST") {
    const body = JSON.parse(String(init.body)) as { sender_batch_header: unknown; items: Item[] };
    const id = `BATCH${batches.size + 1}WATCH`;
    batches.set(id, body.items);
    return json({ batch_header: { payout_batch_id: id, batch_status: "PENDING", sender_batch_header: body.sender_batch_header } }, 201);
  }
  const batch = /^\/v1\/payments\/payouts\/(BATCH\d+WATCH)$/.exec(url.pathname)?.[1];
  if (!batch) return json({ name: "RESOURCE_NOT_FOUND" }, 404);
  reads.push(batch);
  const status = itemsAre;
  const other = whileRead;
  whileRead = null;
  if (other) await other();
  return json({
    batch_header: { payout_batch_id: batch, batch_status: "SUCCESS" },
    total_pages: 1,
    items: (batches.get(batch) ?? []).map((item, i) => ({ payout_item_id: `ITEM${batch}${i}`, payout_batch_id: batch, transaction_status: status, payout_item: item })),
  });
}) as typeof fetch;

const at = Math.floor(Date.now() / 1000) - 86_400;
const sale = (ref: string, aff: string) => redis.pipeline([["HSET", `nl:aff:${STATS}:sales`, ref, JSON.stringify({ ref, pi: `pi_${ref}`, aff, at, product: "p1", title: "Guide", base: 10_000, total: 10_000, currency: "usd", rate: 30, self: false })]]);
const open = async () => (await redis.pipeline([["HKEYS", OPEN]]))[0];
const watched = async () => (await redis.pipeline([["SISMEMBER", STORES, SID]]))[0];

async function seed(): Promise<void> {
  redis.clear();
  batches.clear();
  reads = [];
  await claimHandle(OWNER, "watch", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestWatch00001", true);
  const kept = (await storeForEmail(OWNER))!;
  STATS = kept.statsId as string;
  SID = kept.sid;
  OPEN = `nl:pp:open:${STATS}`;
  store = { ...kept, affiliates: { ...kept.affiliates, enabled: true, percent: 30, days: 30, hold: 0 } };
  for (const [id, code] of [["aaaaaaaaaaaa", "sara"], ["bbbbbbbbbbbb", "tom"]]) {
    await redis.pipeline([["HSET", `nl:aff:${STATS}:people`, id, JSON.stringify({ id, email: `${code}@example.com`, code, status: "approved", appliedAt: 1, decidedAt: 2, note: "" })]]);
  }
  await sale("cs_1", "aaaaaaaaaaaa");
  const linked = await connectPayPal(store, "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789", "EFGHijklMNOPqrstUVWXyz0123456789abcd");
  if (!linked.ok) throw new Error(`not linked: ${JSON.stringify(linked)}`);
}

/** Runs `settle`, and `meanwhile` in the moment between its last look at the open batches and the store's removal. */
async function raced(meanwhile: () => Promise<unknown>): Promise<boolean> {
  const real = redis.pipeline.bind(redis);
  let happened = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!happened && commands.some((c) => (c[0] === "SREM" || c[0] === "EVAL") && c.includes(STORES) && c.at(-1) === SID)) {
      happened = true;
      await meanwhile();
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    await settlePayPal(store);
  } finally {
    redis.pipeline = real;
  }
  return happened;
}

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_paypal_watch_only";
  console.error = () => {};

  part("Was RED: a payout sent while a settling with nothing open takes the store out");
  await seed();
  is("the payout happened in between", await raced(() => payWithPayPal(store)), true);
  is("its batch is open, and the store is still in the daily job", [await open(), await watched()], [["BATCH1WATCH"], 1]);
  await settleAllPayPal(Date.now() + 60_000);
  is("the job reads the batch, settles it, and only then lets the store go", [reads, await open(), await watched()], [["BATCH1WATCH"], [], 0]);

  part("Was RED: a second payout sent while the first one's settling takes the store out");
  await seed();
  await payWithPayPal(store);
  await sale("cs_2", "bbbbbbbbbbbb");
  is("the second payout happened in between", await raced(() => payWithPayPal(store)), true);
  is("the first batch is settled, the second is open, and the store is still in the daily job", [await open(), await watched()], [["BATCH2WATCH"], 1]);
  await settleAllPayPal(Date.now() + 60_000);
  is("the job reads it the next day", [reads, await open(), await watched()], [["BATCH1WATCH", "BATCH2WATCH"], [], 0]);

  part("Nothing sent meanwhile: the store leaves the daily job, as before");
  await seed();
  await redis.pipeline([["SADD", STORES, SID]]);
  await settlePayPal(store);
  is("with nothing open", await watched(), 0);
  await payWithPayPal(store);
  await settlePayPal(store);
  is("and once its one batch is settled", [await open(), await watched()], [[], 0]);

  part("Was RED (read before review): two readings of one batch, the later answer known first");
  await seed();
  await payWithPayPal(store);
  itemsAre = "UNCLAIMED";
  whileRead = async () => {
    itemsAre = "SUCCESS";
    await settlePayPal(store);
    is("control: the second reading settled it and let the store go", [await open(), await watched()], [[], 0]);
  };
  await settlePayPal(store);
  is("the first writes its line back as still on its way, and the store with it", [await open(), await watched()], [["BATCH1WATCH"], 1]);
  await settleAllPayPal(Date.now() + 60_000);
  is("so the daily job settles it, once in the book", [await open(), await watched(), (await redis.pipeline([["HLEN", `nl:aff:${STATS}:payouts`]]))[0]], [[], 0, 1]);

  part("The script's own answers");
  const run = (key: string, member: string) => redis.run(["EVAL", UNWATCH_IF_NONE_OPEN, 2, key, STORES, member]);
  redis.clear();
  await redis.pipeline([["SADD", STORES, "s1", "s2"], ["HSET", "open", "B1", "{}"]]);
  is("a batch open: 0, and the store stays", [await run("open", "s1"), await redis.run(["SMEMBERS", STORES])], [0, ["s1", "s2"]]);
  is("none open: 1, and that store alone goes", [await run("none", "s1"), await redis.run(["SMEMBERS", STORES])], [1, ["s2"]]);
  is("a store not in the set: 0", await run("none", "s1"), 0);
  const inside = async (key: string) => { const before = redis.scriptCalls; await run(key, "s2"); return redis.scriptCalls - before; };
  is("the calls it bills inside: one with a batch open, two without", [await inside("open"), await inside("none")], [1, 2]);

  part("The manual mark's own answers, as scripts/test_paypal_manual_redis.py reads them on a real Redis");
  for (const [what, live, erasing, kept, statsId, said, counted, calls] of [
    ["marked over its entry, and counted", "ref", false, '{"at":5}', "", [0, 1], "1", 6],
    ["already marked", "ref", false, '{"at":5,"m":1}', "", [0, 0], null, 3],
    ["there no more", "ref", false, null, "", [0, 0], null, 3],
    ["an entry that does not read", "ref", false, "{not json", "", [0, 1], "1", 6],
    ["an entry that is a list", "ref", false, '[{"m":1}]', "", [0, 1], "1", 6],
    ["somebody else's store", "other", false, '{"at":5}', "", -1, null, 2],
    ["a store gone", null, false, '{"at":5}', "", -1, null, 2],
    ["a store being deleted", "ref", true, '{"at":5}', "", -1, null, 1],
    ["from before ids, its own record", '{"statsId":"mine"}', false, '{"at":5}', "mine", [0, 1], "1", 6],
    ["from before ids, another's record", '{"statsId":"next"}', false, '{"at":5}', "mine", -1, null, 2],
    ["from before ids, no record", null, false, '{"at":5}', "mine", -1, null, 2],
    ["from before ids, a record that does not read", "{not json", false, '{"at":5}', "mine", -1, null, 2],
    ["from before ids, a record that is nothing", "null", false, '{"at":5}', "mine", -1, null, 2],
  ] as const) {
    redis.clear();
    if (live !== null) redis.run(["SET", "live", live]);
    if (erasing) redis.run(["HSET", "erasing", "field", "1"]);
    if (kept !== null) redis.run(["HSET", "open", "B1", kept]);
    const before = redis.scriptCalls;
    const answer = redis.run(["EVAL", MARK_MANUAL_IF_LIVE, 4, "live", "erasing", "open", "month", "field", "B1", '{"at":5,"m":1,"new":1}', statsId, "ref", 1000]);
    const billed = redis.scriptCalls - before;
    const wrote = counted !== null;
    is(`${what}: the calls it bills inside`, billed, calls);
    is(what, [answer, redis.run(["HGET", "open", "B1"]), redis.run(["HGET", "month", "manual"]), Number(redis.run(["TTL", "month"])) > 990], [said, wrote ? '{"at":5,"m":1,"new":1}' : kept, counted, wrote]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
