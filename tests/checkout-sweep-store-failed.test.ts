/**
 * A store whose pass of the checkout sweep fails is counted (#6043): `sweepCheckouts` went on to the next store, which
 * is right, and answered as if every store had been read. Real sweep and real store functions; Stripe is a stand-in.
 */
import { sweepCheckouts } from "@/lib/checkout-sweep";
import { addProduct, claimHandle, ensureListId, ensureStatsId, disconnectPayPalSeller, setMailSettings, setPayPalSeller, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "@/tests/redis-stub";
import { paidPeriod } from "@/tests/billing-period-fixture";
import { installSesMailFixture } from "@/tests/ses-mail-fixture";
import { done, is, part } from "@/tests/check";

const REFUSED = "acct_1TestSwpFail1";
const READ = "acct_1TestSwpFail2";
const PAYPAL = { PAYPAL_PARTNER_CLIENT_ID: "AZpartnerClientId0123456789", PAYPAL_PARTNER_SECRET: "EPpartnerSecret0123456789", PAYPAL_PARTNER_MERCHANT_ID: "PARTNERMERCH01", PAYPAL_BN_CODE: "NimbusLabs_SP" };
let answer: "down" | "revoked" | "no list" | "well" = "down";
let sessions: unknown[] = [];
const asked = new Set<string>();
const PAID_ORDER = "5O1901SWEEPLIST01";
const LATER_ORDER = "5O1901SWEEPLIST02";
const LAST_ORDER = "5O1901SWEEPLIST03";
const CAPTURES: Record<string, string> = { [PAID_ORDER]: "8AB12345CD678901E", [LATER_ORDER]: "8AB12345CD678902E", [LAST_ORDER]: "8AB12345CD678903E" };
let refunded = false;

const mail = installSesMailFixture({
  fallback: (input, init) => {
    const account = new Headers(init?.headers).get("stripe-account") ?? "";
    if (new URL(String(input)).pathname === "/v1/checkout/sessions") {
      asked.add(account);
      if (account === REFUSED && answer === "down") return new Response(JSON.stringify({ error: { type: "api_error", message: "down" } }), { status: 500 });
      if (account === REFUSED && answer === "revoked") return new Response(JSON.stringify({ error: { type: "invalid_request_error", code: "account_invalid", message: "no access" } }), { status: 403 });
      if (account === REFUSED && answer === "no list") return new Response(JSON.stringify({ object: "list" }));
      return new Response(JSON.stringify({ object: "list", data: account === READ ? sessions : [], has_more: false }));
    }
    if (new URL(String(input)).pathname === "/v1/oauth2/token") return new Response(JSON.stringify({ access_token: "synthetic-token", expires_in: 3600 }));
    const order = Object.keys(CAPTURES).find((id) => new URL(String(input)).pathname === `/v2/checkout/orders/${id}`);
    const capture = Object.values(CAPTURES).find((id) => new URL(String(input)).pathname === `/v2/payments/captures/${id}`);
    if (capture) return new Response(JSON.stringify({ id: capture, status: refunded ? "REFUNDED" : "COMPLETED", amount: { value: "49.00", currency_code: "USD" } }));
    if (order) {
      return new Response(JSON.stringify({
        id: order, status: "COMPLETED", payer: { email_address: `${order.toLowerCase()}@example.com` },
        purchase_units: [{ payee: { merchant_id: "MERCHANTSWPF1" }, payments: { captures: [{ id: CAPTURES[order], status: "COMPLETED", amount: { value: "49.00", currency_code: "USD" } }] } }],
      }));
    }
    return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
  },
});

async function shop(email: string, handle: string, account: string, ids: string): Promise<string> {
  await claimHandle(email, handle, "Harbor Kitchen", "");
  await ensureStatsId(email);
  await ensureListId(email);
  await setStripeAccount(email, account, true);
  await setSubscription(email, { customerId: `cus_${ids}`, subscriptionId: `sub_${ids}`, active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(email, { fromName: "Harbor Kitchen", address: "1 Main St, Portland, OR 97201" });
  const added = await addProduct(email, "Weeknight Course", "Thirty dinners.", "49", null);
  if (!added.ok) throw new Error("no product");
  await setProductLink(email, added.product.id, "https://example.com/course");
  return added.product.id;
}

async function main() {
  redis.clear();
  mail.configure();
  await mail.setReady(true, { max24: 50_000, rate: 100 });
  process.env.STRIPE_SECRET_KEY = "sk_test_proof_only";
  await shop("first@example.com", "sweepfirst", REFUSED, "SwpFail0001");
  const product = await shop("second@example.com", "sweepsecond", READ, "SwpFail0002");
  const errors = console.error;
  const run = async () => {
    console.error = () => {};
    asked.clear();
    try {
      const counts = await sweepCheckouts(Date.now() + 20_000);
      return { asked: [...asked].sort(), stores: counts.stores, failed: counts.failed, confirmed: counts.confirmed, ...(counts.revoked ? { revoked: counts.revoked } : {}) };
    } finally {
      console.error = errors;
    }
  };

  part("Stripe does not answer for one store of two");
  sessions = [{
    id: "cs_test_sweepfailB0000001", object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment",
    created: Math.floor(Date.now() / 1000) - 60, amount_total: 4900, currency: "usd",
    customer_details: { email: "bob@example.com" }, metadata: { store: "sweepsecond", product },
  }];
  is("the store is counted once, and the other one's buyer is still confirmed", await run(), { asked: [REFUSED, READ], stores: 2, failed: 1, confirmed: 1 });
  is("counted again on the next run, while it lasts", await run(), { asked: [REFUSED, READ], stores: 2, failed: 1, confirmed: 0 });

  part("The other ways in which a store's pass fails");
  answer = "revoked";
  is("an account that gives no access", (await run()).failed, 1);
  answer = "no list";
  is("a page that is not a list", (await run()).failed, 1);

  part("Both stores read");
  answer = "well";
  is("nothing is counted as failed", await run(), { asked: [REFUSED, READ], stores: 2, failed: 0, confirmed: 0 });

  part("A store that sells with PayPal, whose waiting orders do not read");
  for (const [name, value] of Object.entries(PAYPAL)) process.env[name] = value;
  await setPayPalSeller("second@example.com", "MERCHANTSWPF1");
  is("both read: none", await run(), { asked: [REFUSED, READ], stores: 2, failed: 0, confirmed: 0 });
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((command) => String(command[1]).startsWith("nl:ppsell:pending:"))) throw new Error("synthetic: not read");
    return pipeline(commands);
  }) as typeof redis.pipeline;
  is("counted once, and its Stripe checkouts are still read", await run(), { asked: [REFUSED, READ], stores: 2, failed: 1, confirmed: 0 });
  /** The next runs, with one kind of reply out of shape. */
  const odd = async (picks: (command: (string | number)[]) => boolean, reply: unknown) => {
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await pipeline(commands);
      return commands.map((command, n) => (picks(command) ? reply : replies[n]));
    }) as typeof redis.pipeline;
    const counts = await run();
    redis.pipeline = pipeline;
    return [counts.stores, counts.failed];
  };
  const list = (kind: string) => (command: (string | number)[]) => command[0] === "ZRANGEBYSCORE" && String(command[1]).startsWith(`nl:ppsell:${kind}:`);
  is("a list of waiting orders in another shape is not an empty one", await odd(list("pending"), null), [2, 1]);
  is("nor one of orders watched for a refund", await odd(list("watch"), "odd"), [2, 1]);
  let after: string[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await pipeline(commands);
    return commands.map((command, n) => {
      if (command[0] === "ZRANGEBYSCORE" && String(command[1]).startsWith("nl:ppsell:")) after.push(String(command[1]).split(":")[2]);
      return list("pending")(command) ? null : replies[n];
    });
  }) as typeof redis.pipeline;
  await run();
  redis.pipeline = pipeline;
  is("and the store's other PayPal lists still have their turn", after.length > 2 && after.includes("watch"), true);
  after = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    for (const command of commands) if (command[0] === "ZRANGEBYSCORE" && String(command[1]).startsWith("nl:ppsell:")) after.push(String(command[1]).split(":")[2]);
    if (list("pending")(commands[0])) throw new Error("synthetic: no answer");
    return pipeline(commands);
  }) as typeof redis.pipeline;
  is("also when their list does not answer at all", [(await run()).failed, after.includes("watch")], [1, true]);
  redis.pipeline = pipeline;

  part("An order handed over in a run in which another list does not read");
  const second = (await storeForEmail("second@example.com"))!;
  const at = Math.floor(Date.now() / 1000);
  redis.run(["SET", `nl:ppsell:o:${PAID_ORDER}`, JSON.stringify({ s: second.statsId, h: second.handle, p: product, c: 4900, cur: "usd", m: "MERCHANTSWPF1", at })]);
  redis.run(["ZADD", `nl:ppsell:pending:${second.statsId}`, at, PAID_ORDER]);
  is("is counted, and so is the list", await (async () => {
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await pipeline(commands);
      return commands.map((command, n) => (list("watch")(command) ? "odd" : replies[n]));
    }) as typeof redis.pipeline;
    const counts = await run();
    redis.pipeline = pipeline;
    return [counts.confirmed, counts.failed];
  })(), [1, 1]);

  part("An order whose refund is seen in a run that stops before the next one");
  for (const order of [LATER_ORDER, LAST_ORDER]) {
    redis.run(["SET", `nl:ppsell:o:${order}`, JSON.stringify({ s: second.statsId, h: second.handle, p: product, c: 4900, cur: "usd", m: "MERCHANTSWPF1", at })]);
    redis.run(["ZADD", `nl:ppsell:pending:${second.statsId}`, at, order]);
  }
  is("(control) two more are handed over", (await run()).confirmed, 2);
  refunded = true;
  redis.run(["ZADD", `nl:ppsell:watch:${second.statsId}`, 1, PAID_ORDER, 2, LATER_ORDER, 3, LAST_ORDER]);
  const watching = () => redis.run(["ZRANGE", `nl:ppsell:watch:${second.statsId}`, 0, -1]);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((command) => command[0] === "GET" && command[1] === `nl:ppsell:paid:${LATER_ORDER}`)) throw new Error("synthetic: no answer");
    return pipeline(commands);
  }) as typeof redis.pipeline;
  is("the first is counted", await (async () => {
    const counts = await run();
    redis.pipeline = pipeline;
    return [counts.revoked, counts.failed, watching()];
  })(), [1, 1, [LATER_ORDER, LAST_ORDER]]);
  is("and the next run counts the other two", await (async () => {
    const counts = await run();
    return [counts.revoked, counts.failed, watching()];
  })(), [2, 0, []]);

  part("A store that disconnected PayPal, whose orders left cannot be counted");
  await disconnectPayPalSeller("second@example.com");
  is("(control) counted: nothing failed", (await run()).failed, 0);
  is("not counted: said", await odd((command) => command[0] === "ZCARD" && String(command[1]).startsWith("nl:ppsell:"), "odd"), [2, 1]);
  redis.pipeline = pipeline;
}

main().then(() => done(), (error) => { console.error(error); process.exit(1); });
