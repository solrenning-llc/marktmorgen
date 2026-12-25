/**
 * #4781 (Codex): a product update writes each buyer's stop link after noting it for an erasure. A deletion that finished
 * in between took the note, and the link, with the address in it, was then written for 400 days where no deletion would
 * find it. It is now written only while the address is not deleted. Nothing goes in that run, and the next one leaves
 * them out. Synthetic store, order and providers; the in-memory Redis.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { advanceUpdate, startUpdate } from "@/lib/product-updates";
import { erasePerson } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail, storeForHandle } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";

type Pipeline = typeof redis.pipeline;
type Commands = (string | number)[][];
const person = "v-update-person@example.test";
const original: Pipeline = redis.pipeline.bind(redis);
const grants = () => redis.keys().filter((k) => k.startsWith("nl:upd:stop:"));
const isGrantWrite = (commands: Commands) => commands.length === 1 && commands[0][0] === "EVAL" && commands[0].some((x) => String(x).startsWith("nl:upd:stop:"));

/** A store with an update started, to `buyers`; what was sent, by address. */
async function started(buyers: string[]) {
  redis.clear();
  redis.pipeline = original;
  const owner = "update-owner@example.test";
  let productId = "";
  const emails: string[] = [];
  process.env.STRIPE_SECRET_KEY = "sk_test_updates_only_a_stand_in";
  process.env.RESEND_API_KEY = "re_test_updates_only_a_stand_in";
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "api.resend.com" && url.pathname === "/emails/batch") {
      const batch = JSON.parse(String(init?.body));
      for (const message of batch) emails.push([message.to].flat()[0]);
      return Response.json({ data: batch.map((_: unknown, i: number) => ({ id: `synthetic_${i}` })) });
    }
    if (url.hostname !== "api.stripe.com") throw new Error("No real provider call allowed");
    const data = url.pathname === "/v1/checkout/sessions" ? buyers.map((email, i) => ({
      id: `cs_update_evidence${i}`, object: "checkout.session", status: "complete", payment_status: "paid",
      created: Math.floor(Date.now() / 1000) - 86400, amount_total: 2700, currency: "usd",
      customer_details: { email }, metadata: { store: "vupdaterace", product: productId },
    })) : [];
    return Response.json({ object: "list", data, has_more: false });
  }) as typeof fetch;
  await claimHandle(owner, "vupdaterace", "V Update Race", "");
  await ensureStatsId(owner); await ensureListId(owner);
  await setStripeAccount(owner, "acct_1TestHarbor0001", true);
  await setSubscription(owner, { customerId: "cus_UpdateProof", subscriptionId: "sub_UpdateProof", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(owner, { fromName: "V Update Race", address: "1 Example St, Example City" });
  const made = await addProduct(owner, "Update evidence", "", "27", null);
  assert.ok(made.ok);
  productId = made.product.id;
  await setProductLink(owner, productId, "https://example.com/update");
  const shop = (await storeForEmail(owner))!;
  const product = (await readListing(shop, productId))!;
  const update = await startUpdate(shop, product, "A verified update");
  assert.ok(update.ok, JSON.stringify(update));
  return { shop, emails, job: update.job.id };
}

/** The store as a run read it before it had a list: who was deleted is asked on the list it has by then (#5167). */
const beforeItsList = async (handle: string) => {
  const found = await storeForHandle(handle);
  return found && { ...found, listId: null };
};
for (const [name, load] of [["", storeForHandle], [", the store read before it had a list", beforeItsList]] as const) test(`a completed erasure falls between the confirmed note and the stop-grant write${name}`, async () => {
  const { shop, emails, job } = await started([person]);
  let reached!: () => void;
  const reachedP = new Promise<void>((r) => (reached = r));
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  let paused = false;
  redis.pipeline = (async (commands: Commands) => {
    if (!paused && isGrantWrite(commands)) { paused = true; reached(); await hold; }
    return original(commands);
  }) as Pipeline;
  const pending = advanceUpdate(job, load, Date.now() + 20000);
  await reachedP;
  let erased = false;
  try {
    erased = (await erasePerson(shop, person, { kind: "person" })).ok;
  } finally { release(); }
  await pending;
  redis.pipeline = original;
  assert.deepEqual(emails, [], "nothing went to the deleted address");
  assert.equal(erased, true, "the person's erasure completed in the gap");
  assert.deepEqual(grants(), [], "no stop grant naming the erased person survives");
  assert.deepEqual(redis.keys().filter((k) => k.startsWith("nl:erase:ix:")).length, 0);
  await advanceUpdate(job, storeForHandle, Date.now() + 20000);
  assert.deepEqual([emails, grants()], [[], []], "nor does the next run write or send");
});

for (const [name, load] of [["", storeForHandle], [", the store read before it had a list", beforeItsList]] as const) test(`somebody deleted while the other links of the batch are written: nothing goes in that run, and the next leaves them out${name}`, async () => {
  const other = "w-second-person@example.test";
  const { shop, emails, job } = await started([person, other]);
  let first = "";
  let erased = false;
  redis.pipeline = (async (commands: Commands) => {
    // The other person's link is about to be written: the first one's is there already.
    const [there] = grants();
    if (!first && there && isGrantWrite(commands) && !commands[0].includes(there)) {
      first = (JSON.parse(String(redis.run(["GET", there]))) as { e: string }).e;
      erased = (await erasePerson(shop, first, { kind: "person" })).ok;
    }
    return original(commands);
  }) as Pipeline;
  const run = await advanceUpdate(job, load, Date.now() + 20000);
  redis.pipeline = original;
  assert.deepEqual([[person, other].includes(first), erased, emails, run?.status], [true, true, [], "waiting"]);
  await advanceUpdate(job, storeForHandle, Date.now() + 20000);
  assert.deepEqual([emails.length, emails.includes(first)], [1, false]);
});

test("the last look at the deleted people not answered whole: nothing goes in that run, and the next sends once", async () => {
  const { emails, job } = await started([person]);
  const month = () => Math.max(0, ...redis.keys().filter((key) => key.startsWith("nl:mail:used:")).map((key) => Number(redis.run(["GET", key]))));
  let looked = 0;
  redis.pipeline = (async (commands: Commands) => {
    if (commands.length === 1 && commands[0][0] === "HMGET" && String(commands[0][1]).startsWith("nl:erased:")) {
      looked += 1;
      return [null];
    }
    return original(commands);
  }) as Pipeline;
  await advanceUpdate(job, storeForHandle, Date.now() + 20000);
  redis.pipeline = original;
  assert.deepEqual([looked, emails, month()], [1, [], 0], "and the month's email is given back");
  await advanceUpdate(job, storeForHandle, Date.now() + 20000);
  assert.deepEqual([emails, month()], [[person], 1]);
});
