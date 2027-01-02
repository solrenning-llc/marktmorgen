/**
 * A paid checkout is read with its own date, or not at all (#4801, Codex X5). One whose creation time did not read
 * closed its download link at once, or left it with no end. Synthetic store, Redis and Stripe only.
 */
import { addProduct, claimHandle, ensureStatsId, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readOrder } from "@/lib/store-checkout";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_o6_readorder";
const OWNER = "maker@example.com";
const ACCOUNT = "acct_readorder01";
const NOW = Math.floor(Date.now() / 1000);
// The clock held half a second past NOW for the whole test, so a window's seconds left never depend on how long the
// test took to get there (a slow run read 172798 for 172799): readOrder reads Date.now().
const FROZEN_MS = NOW * 1000 + 500;
Date.now = () => FROZEN_MS;
const oneSession: Record<string, Record<string, unknown>> = {};
// A body sent as Stripe wrote it, for the values JSON.stringify cannot write (1e999 parses to Infinity).
const rawBody: Record<string, string> = {};

globalThis.fetch = (async (input: string | URL | Request) => {
  const path = new URL(String(input)).pathname.replace(/^\/v1/, "");
  const one = /^\/checkout\/sessions\/(cs_[A-Za-z0-9_]+)$/.exec(path);
  if (one && rawBody[one[1]]) return new Response(rawBody[one[1]], { status: 200 });
  if (one && oneSession[one[1]]) return new Response(JSON.stringify(oneSession[one[1]]), { status: 200 });
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

const paid = (id: string, product: string, over: Record<string, unknown> = {}) => ({
  id, object: "checkout.session", mode: "payment", status: "complete", payment_status: "paid",
  created: NOW - 86_400, customer: "cus_TestBuyer0001", customer_details: { email: "buyer@example.com" },
  amount_total: 4900, currency: "usd", metadata: { store: "nightpaint", product }, payment_intent: null, ...over,
});

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "nightpaint", "Night Paint", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  const guide = await addProduct(OWNER, "Brush Guide", "", "19", null);
  if (!guide.ok) throw new Error("no product");
  await setProductLink(OWNER, guide.product.id, "https://example.com/brush-guide");
  const store = (await storeForEmail(OWNER))!;
  const id = guide.product.id;
  const read = async (name: string, over: Record<string, unknown>) => {
    oneSession[name] = paid(name, id, over);
    const r = await readOrder(store, name);
    return r.state === "paid" ? { state: r.state, amount: r.amount, currency: r.currency, secondsLeft: r.secondsLeft } : { state: r.state };
  };

  part("control: a readable paid session is paid with its own money");
  is("49 dollars", await read("cs_test_o6control000001", {}), { state: "paid", amount: 4900, currency: "usd", secondsLeft: 172_799 });

  part("an unreadable creation time cannot open an unlimited download window (#4801)");
  {
    const name = "cs_test_o6createdinf01";
    rawBody[name] = JSON.stringify(paid(name, id)).replace(`"created":${NOW - 86_400}`, '"created":1e999');
    is("created 1e999 (Infinity) is an error", (await readOrder(store, name)).state, "error");
  }
  is("created five minutes and a second ahead is an error", await read("cs_test_o6createdfut01", { created: NOW + 301 }), { state: "error" });
  is("created as text is an error", await read("cs_test_o6createdtxt01", { created: String(NOW - 86_400) }), { state: "error" });
  is("created with a fraction of a second is an error", await read("cs_test_o6createdfra01", { created: NOW - 86_400.5 }), { state: "error" });
  is("created before 1970 is an error", await read("cs_test_o6createdneg01", { created: -1 }), { state: "error" });
  is("created missing is an error", await read("cs_test_o6creatednul01", { created: null }), { state: "error" });
  is("created five minutes ahead (the clocks' slack) is still a three-day window", await read("cs_test_o6createdskw01", { created: NOW + 300 }), { state: "paid", amount: 4900, currency: "usd", secondsLeft: 259_200 });

  part("the error is logged with the session, never the buyer");
  const logged: unknown[][] = [];
  const real = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  await read("cs_test_o6logcreated01", { created: null });
  console.error = real;
  is("one line, naming the session", logged, [["a paid checkout's creation time does not read", { session: "cs_test_o6logcreated01" }]]);
  done();
}
main().catch((error) => { console.error(error); process.exit(1); });
