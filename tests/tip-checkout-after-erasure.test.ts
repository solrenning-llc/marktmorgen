/**
 * Codex L-20261119-1636 (#5010 row 84, HIGH, money and erasure): createTipCheckout waited on Stripe's
 * POST /checkout/sessions and then wrote the tip mark with a plain SET EX and handed the checkout URL out. A store
 * whose erasure began while that call was in flight still gave the buyer a payment page, and its mark came back for
 * two days after the erasure had passed it.
 *
 * Checked with the real createTipCheckout against the in-memory Redis, Stripe stood in by a fetch stub that begins
 * the store's erasure (its erasing mark, lib/store.ts ERASING_KEY) inside the checkout's POST:
 * - the checkout is refused, no URL handed out;
 * - no tip mark is written back;
 * - the control, a live store, still opens its checkout and keeps its mark;
 * - so does a live store whose id key is missing, which gets the key back; one erased meanwhile does not;
 * - a store from before ids with no statsId yet (Claude 1's note in the triple audit 7091737647) is given one first,
 *   so the fence can tell it from its owner's next store, and its checkout opens with the mark kept; one whose handle
 *   now names another store is refused before Stripe is asked.
 *
 * Synthetic store and replies only; nothing real is called.
 */
import { createHash } from "node:crypto";
import { claimHandle, ensureStatsId, erasingField, ERASING_KEY, ownerKey, setStripeAccount, setSubscription, setTips, storeForEmail, storeRef, type Store } from "@/lib/store";
import { createTipCheckout } from "@/lib/store-tip-checkout";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const OWNER = "tip-erasure@example.com";
const HANDLE = "tiperasure";
process.env.STRIPE_SECRET_KEY = "sk_test_tip_erasure_only";
const OPENED = `cs_test_${"e".repeat(24)}`;

let erase: (() => Promise<void>) | null = null;
let posts = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const path = url.pathname.replace(/^\/v1/, "");
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (path === "/checkout/sessions" && (init?.method ?? "GET") === "POST") {
    posts += 1;
    // The store's erasure begins while Stripe is answering.
    if (erase) await erase();
    return answer({ id: OPENED, url: "https://checkout.stripe.com/c/pay/test" });
  }
  return answer({ object: "list", data: [], has_more: false });
}) as typeof fetch;

// lib/store-tip-checkout.ts tipMarkKey, for this store and the checkout the stub opens.
const tipMarks = (ref: string) => Number(redis.run(["EXISTS", `nl:tip:co:${createHash("sha256").update(`${ref}|${OPENED}`).digest("hex")}`]));

async function main() {
  await claimHandle(OWNER, HANDLE, "Tip Erasure", "Pots.");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_tiperasure01", subscriptionId: "sub_tiperasure01", active: true, tier: "creator", period: paidPeriod() });
  await setStripeAccount(OWNER, "acct_tiperasure0001", true);
  await setTips(OWNER, { on: true, heading: "", line: "", amounts: [] });
  const store = (await storeForEmail(OWNER))!;

  part("A store whose erasure begins during the checkout's POST");
  erase = async () => { redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]); };
  let refused = "";
  let opened: unknown = null;
  try {
    opened = await createTipCheckout(store, "https://marktmorgen.com", 500);
  } catch (error) {
    refused = (error as Error).message;
  }
  is("no checkout URL is handed out", opened, null);
  is("the checkout is refused", refused !== "", true);
  is("no tip mark is written back", tipMarks(storeRef(store)), 0);

  part("Control: a live store");
  erase = null;
  redis.run(["HDEL", ERASING_KEY, await erasingField(storeRef(store))]);
  is("the checkout opens", await createTipCheckout(store, "https://marktmorgen.com", 500), { url: "https://checkout.stripe.com/c/pay/test", id: OPENED });
  is("and its mark is kept", tipMarks(storeRef(store)), 1);

  part("A live store whose id key was never written");
  // ensureStoreId saves the record first; its second call, the id key's, failed.
  const idKey = `nl:store:id:${store.sid}`;
  const page = { url: "https://checkout.stripe.com/c/pay/test", id: OPENED };
  const markKey = `nl:tip:co:${createHash("sha256").update(`${storeRef(store)}|${OPENED}`).digest("hex")}`;
  const again = async () => { redis.run(["DEL", markKey]); return createTipCheckout(store, "https://marktmorgen.com", 500).catch((error: Error) => error.message); };
  redis.run(["DEL", idKey]);
  is("its checkout opens, its mark kept and its id key written back", [await again(), tipMarks(storeRef(store)), redis.run(["GET", idKey])], [page, 1, storeRef(store)]);
  redis.run(["DEL", idKey]);
  is("two at once both open", (await Promise.all([again(), again()])).map((one) => typeof one), ["object", "object"]);
  redis.run(["DEL", idKey]);
  const pipeline = redis.pipeline.bind(redis);
  let writes = 0;
  redis.pipeline = async (list) => {
    if (!String(list[0]?.[1]).startsWith("-- marktmorgen:store-cache-live:")) return pipeline(list);
    writes += 1;
    return [null];
  };
  const unknown = await again();
  redis.pipeline = pipeline;
  is("an answer that is not \"gone\" repairs nothing and is not asked again", [typeof unknown, writes, redis.run(["GET", idKey])], ["string", 1, null]);
  erase = async () => { redis.run(["DEL", idKey]); redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]); };
  is("one being erased is refused, with neither key written", [typeof (await again()), tipMarks(storeRef(store)), redis.run(["GET", idKey])], ["string", 0, null]);
  redis.run(["HDEL", ERASING_KEY, await erasingField(storeRef(store))]);
  const recordKey = await ownerKey(storeRef(store));
  const record = String(redis.run(["GET", recordKey]));
  erase = async () => { redis.run(["DEL", idKey]); redis.run(["DEL", recordKey]); };
  is("so is one erased whole", [typeof (await again()), tipMarks(storeRef(store)), redis.run(["GET", idKey])], ["string", 0, null]);
  erase = async () => { redis.run(["DEL", idKey]); redis.run(["SET", recordKey, JSON.stringify({ ...JSON.parse(record), sid: "f".repeat(store.sid.length) })]); };
  is("and one whose owner has made another store since", [typeof (await again()), tipMarks(storeRef(store)), redis.run(["GET", idKey])], ["string", 0, null]);
  redis.run(["SET", recordKey, record]);
  erase = async () => { redis.run(["SET", idKey, "moved@example.com"]); };
  is("an id key that names another address is left as it is, and the checkout refused", [typeof (await again()), tipMarks(storeRef(store)), redis.run(["GET", idKey])], ["string", 0, "moved@example.com"]);
  redis.run(["SET", idKey, storeRef(store)]);
  erase = null;

  part("A store from before ids, with no statsId yet");
  const LEGACY = "tip-legacy@example.com";
  await claimHandle(LEGACY, "tiplegacy", "Tip Legacy", "Pots.");
  await setSubscription(LEGACY, { customerId: "cus_tiplegacy0001", subscriptionId: "sub_tiplegacy0001", active: true, tier: "creator", period: paidPeriod() });
  await setStripeAccount(LEGACY, "acct_tiplegacy00001", true);
  await setTips(LEGACY, { on: true, heading: "", line: "", amounts: [] });
  const legacy: Store = { ...(await storeForEmail(LEGACY))!, sid: "" };
  delete (legacy as { statsId?: string }).statsId;
  is("(it has neither an id nor a statsId)", [legacy.sid, legacy.statsId ?? null], ["", null]);
  is("its checkout opens", await createTipCheckout(legacy, "https://marktmorgen.com", 500).catch((error: Error) => error.message), { url: "https://checkout.stripe.com/c/pay/test", id: OPENED });
  is("its mark is kept, and the store now has a statsId", [tipMarks(storeRef(legacy)), Boolean((await storeForEmail(LEGACY))?.statsId)], [1, true]);
  posts = 0;
  let other = "";
  await createTipCheckout({ ...legacy, handle: "notthisone" }, "https://marktmorgen.com", 500).catch((error: Error) => { other = error.message; });
  is("one whose handle now names another store is refused before Stripe is asked", [other !== "", posts], [true, 0]);
  const dated: Store = { ...(await storeForEmail(LEGACY))!, sid: "" };
  redis.run(["SET", await ownerKey(LEGACY), JSON.stringify(dated)]);
  const mark = [ERASING_KEY, await erasingField(LEGACY)];
  erase = async () => { redis.run(["HSET", ...mark, String(Date.now())]); };
  // The mark is there for the first write only, so the record reads as live right after it.
  redis.pipeline = async (list) => {
    const replies = await pipeline(list);
    if (String(list[0]?.[1]).startsWith("-- marktmorgen:store-cache-live:")) redis.run(["HDEL", ...mark]);
    return replies;
  };
  const gone = await createTipCheckout(dated, "https://marktmorgen.com", 500).catch((error: Error) => error.message);
  redis.pipeline = pipeline;
  erase = null;
  is("one with no id that reads as gone is refused, with no key written for an empty id", [gone, redis.run(["GET", "nl:store:id:"])], ["The gift's checkout could not be recorded", null]);
  posts = 0;
  await setTips(LEGACY, { on: false, heading: "", line: "", amounts: [] });
  other = "";
  await createTipCheckout(legacy, "https://marktmorgen.com", 500).catch((error: Error) => { other = error.message; });
  is("and so is one whose own record, read back, takes no support any more", [other, posts], ["This store takes no support", 0]);
  done();
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
