/**
 * A gift's checkout waits on Stripe (POST /checkout/sessions), then writes its mark and hands the payment page out. A
 * store whose erasure began while Stripe was answering still gave the buyer a payment page, and its mark came back for
 * two days (#5155, Codex L-20261119-1636). The store is now asked for once the mark is written.
 *
 * The real createTipCheckout on the in-memory Redis; a stand-in for Stripe changes the store inside the checkout's POST.
 * Synthetic store and replies only; nothing real is called.
 */
import { createHash } from "node:crypto";
import { ERASING_KEY, claimHandle, ensureStatsId, erasingField, ownerKey, setStripeAccount, setSubscription, setTips, storeForEmail, storeRef, type Store } from "@/lib/store";
import { createTipCheckout } from "@/lib/store-tip-checkout";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const OWNER = "tip-erasure@example.com";
process.env.STRIPE_SECRET_KEY = "sk_test_tip_erasure_only";
const OPENED = `cs_test_${"e".repeat(24)}`;

/** What happens while Stripe answers. */
let meanwhile: () => Promise<unknown> = async () => {};
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const path = new URL(String(input instanceof Request ? input.url : input)).pathname.replace(/^\/v1/, "");
  if (path !== "/checkout/sessions" || init?.method !== "POST") throw new Error(`no stand-in for ${path}`);
  await meanwhile();
  return Response.json({ id: OPENED, url: "https://checkout.stripe.com/c/pay/test" });
}) as typeof fetch;

async function main() {
  await claimHandle(OWNER, "tiperasure", "Tip Erasure", "Pots.");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_tiperasure01", subscriptionId: "sub_tiperasure01", active: true, tier: "creator", period: paidPeriod() });
  await setStripeAccount(OWNER, "acct_tiperasure0001", true);
  await setTips(OWNER, { on: true, heading: "", line: "", amounts: [] });
  const store = (await storeForEmail(OWNER))!;
  const record = await ownerKey(storeRef(store)), idKey = `nl:store:id:${store.sid}`, field = await erasingField(storeRef(store));
  const kept = String(redis.run(["GET", record]));
  const mark = `nl:tip:co:${createHash("sha256").update(`${storeRef(store)}|${OPENED}`).digest("hex")}`;
  /** Puts the store back as it was, opens one gift, and answers what the visitor gets and whether a mark is left. */
  const gift = async (then: () => Promise<unknown>, of: Store = store) => {
    redis.run(["SET", record, kept]);
    redis.run(["SET", idKey, storeRef(store)]);
    redis.run(["HDEL", ERASING_KEY, field]);
    redis.run(["DEL", mark]);
    meanwhile = then;
    const page = await createTipCheckout(of, "https://marktmorgen.com", 500).then((opened) => opened.url, () => "refused");
    return [page, redis.run(["EXISTS", mark])];
  };
  const PAGE = ["https://checkout.stripe.com/c/pay/test", 1], REFUSED = ["refused", 0];
  const run = (...commands: (string | number)[][]) => async () => { for (const command of commands) redis.run(command); };
  const begun = ["HSET", ERASING_KEY, field, String(Date.now())];

  part("What happens to the store while Stripe answers");
  is("control: nothing, and the page is handed out with its mark", await gift(run()), PAGE);
  is("its erasure begins: no payment page, and no mark", await gift(run(begun)), REFUSED);
  is("its erasure ends, taking its own mark with the record", await gift(run(["DEL", record, idKey])), REFUSED);
  const other = kept.replaceAll(store.sid, "f".repeat(32));
  is("and its owner opens another store", await gift(run(["DEL", idKey], ["SET", record, other])), REFUSED);
  is("control: the id's own key was never written, and the record says it is there", await gift(run(["DEL", idKey])), PAGE);

  part("A store from before ids");
  const old = { ...store, sid: "" };
  const before = JSON.stringify({ ...JSON.parse(kept), sid: "" });
  is("control: it is there", await gift(run(["SET", record, before]), old), PAGE);
  is("its erasure begins", await gift(run(["SET", record, before], begun), old), REFUSED);
  is("its erasure ends", await gift(run(["DEL", record]), old), REFUSED);
  const renamed = JSON.stringify({ ...JSON.parse(before), handle: "tiprenamed", previousHandles: ["tiperasure"] });
  is("control: its address changes", await gift(run(["SET", record, renamed]), old), PAGE);
  is("another store in its place", await gift(run(["SET", record, before.replaceAll("tiperasure\"", "another\"")]), old), REFUSED);

  part("What cannot be read is refused, and may be tried again");
  const real = redis.pipeline.bind(redis);
  for (const [what, hit] of [["whether its erasure began", ERASING_KEY], ["its record", record]]) {
    const answers = async () => {
      redis.run(["DEL", idKey]);
      redis.pipeline = (async (list: (string | number)[][]) => (list.some((command) => command[1] === hit) ? [7] : real(list))) as typeof redis.pipeline;
    };
    const got = await gift(answers);
    redis.pipeline = real;
    is(what, got, REFUSED);
  }

  part("What it costs");
  const sent: (string | number)[][] = [];
  redis.pipeline = (async (list: (string | number)[][]) => { sent.push(...list); return real(list); }) as typeof redis.pipeline;
  await gift(run());
  redis.pipeline = real;
  is("the mark and the two questions, inside the 18 commands of the one public request", sent.map((command) => command[0]), ["SET", "HGET", "EXISTS"]);
  done();
}

main().catch((error) => { console.error(error); process.exit(1); });
