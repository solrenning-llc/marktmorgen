/**
 * #6079: PayPal completes, keeps pending or never confirms a payment while its store is being deleted. The record of
 * the payment, with the buyer's address, the lists it goes in, the order kept for the next look and the canceled
 * order's mark were all written after PayPal's answer was waited for, by plain writes, so the families the deletion had
 * just taken were made again, and nothing deleted them after that. Each is now one step behind the store's fence
 * (its id key still there, the store not being deleted). Synthetic PayPal, clock and Redis only.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { claimHandle, ensureStatsId, addProduct, setProductLink, setSubscription, setPayPalSeller, storeForEmail, storeIdCommand, storeRef, ensureStoreId, ownerKey, ERASING_KEY, erasingField } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { PENDING_GIVE_UP_SECONDS, captureOrder, openOrder, watchPayPal } from "@/lib/paypal-sales";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { COMMAND, ORDER_COMPUTE, PAYPAL_CAPTURE_WATCH, PAYPAL_LIVE_FENCES } from "./plan-cost-registry";
import { readFileSync } from "node:fs";

const SELLER = "7KNGBPH2U58GQ";
const BUYER = "buyer@example.com";
let clock = Math.floor(Date.now() / 1000);
const realNow = Date.now.bind(Date);
Date.now = () => clock * 1000;

let status = "PENDING";
/** Run once while PayPal is answering about an order. */
let whileAnswering: (() => Promise<void>) | null = null;
let made = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, code = 200) => new Response(JSON.stringify(v), { status: code });
  if (url.hostname !== "api-m.paypal.com") return json({ error: "unexpected" }, 404);
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname.startsWith("/v1/customer/partners/")) return json({ merchant_id: SELLER, tracking_id: url.searchParams.get("tracking_id") });
  if (url.pathname === "/v2/checkout/orders" && init?.method === "POST") {
    made += 1;
    const id = `5O190127TN36472${String(made).padStart(2, "0")}`;
    return json({ id, status: "PAYER_ACTION_REQUIRED", links: [{ href: `https://www.paypal.com/checkoutnow?token=${id}`, rel: "payer-action", method: "GET" }] });
  }
  const order = /^\/v2\/checkout\/orders\/([A-Z0-9]+)(\/capture)?$/.exec(url.pathname)?.[1];
  if (!order) return json({ name: "RESOURCE_NOT_FOUND" }, 404);
  const step = whileAnswering;
  whileAnswering = null;
  await step?.();
  return json({
    id: order,
    status: "COMPLETED",
    payer: { email_address: BUYER, payer_id: "QYR5Z8XDVJNXQ" },
    purchase_units: [{ reference_id: "x", payee: { merchant_id: SELLER }, payments: { captures: [{ id: `3C679366HH9088${order.slice(-2)}`, status, amount: { currency_code: "USD", value: "49.00" } }] } }],
  });
}) as typeof fetch;

async function seller(name: string) {
  const owner = `owner-${name}@example.com`;
  await claimHandle(owner, `harbor${name}`, "Harbor", "");
  await ensureStatsId(owner);
  await setSubscription(owner, { customerId: `cus_${name.padEnd(12, "0")}`, subscriptionId: `sub_${name.padEnd(12, "0")}`, active: true, period: paidPeriod() });
  const added = await addProduct(owner, "Sourdough Guide", "", "49", null);
  if (!added.ok) throw new Error("no product");
  await setProductLink(owner, added.product.id, "https://example.com/guide");
  await setPayPalSeller(owner, SELLER);
  const store = (await storeForEmail(owner))!;
  const sale = await openOrder(store, (await readListing(store, added.product.id))!, "https://marktmorgen.com", { digitalConsent: TEST_CONSENT });
  if (!sale.ok) throw new Error("no order");
  return { store, order: sale.order };
}
type Seller = Awaited<ReturnType<typeof seller>>;

/** What a deletion takes of the store's PayPal sales, and the notice queue. */
const ours = ({ store, order }: Seller) => redis.keys().filter((key) => key.startsWith("nl:ppsell:") && (key.includes(store.statsId as string) || key.endsWith(order))).filter((key) => key !== `nl:ppsell:try:${order}`);
const queued = async (order: string) => ((await redis.pipeline([["ZSCORE", "nl:ppsell:tell", order]]))[0] ?? null) !== null;
/** The deletion, whole or just begun, while PayPal answers: its mark, its families gone and, whole, its id key and record. */
const erased = (one: Seller, whole: boolean) => async () => {
  const families = ours(one);
  await redis.pipeline([["HSET", ERASING_KEY, await erasingField(storeRef(one.store)), String(clock)], ...(whole ? [["DEL", storeIdCommand(one.store.sid)[1]], ["DEL", await ownerKey(storeRef(one.store))]] : []), ...families.map((key) => ["DEL", key])]);
};

let handed = 0;
let told = 0;
const on = {
  handOver: async () => { handed += 1; },
  dropStart: async () => {},
  canceled: async () => { told += 1; return { buyer: "sent", creator: "sent" } as const; },
};
const sweep = (one: Seller) => watchPayPal(one.store, Date.now() + 10_000, on);

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  delete process.env.PAYPAL_ENV;
  process.env.PAYPAL_PARTNER_CLIENT_ID = "AZpartnerClientId0123456789";
  process.env.PAYPAL_PARTNER_SECRET = "EPpartnerSecret0123456789";
  process.env.PAYPAL_PARTNER_MERCHANT_ID = "PARTNERMERCH01";
  process.env.PAYPAL_BN_CODE = "NimbusLabs_SP";

  for (const whole of [true, false]) {
    const when = whole ? "deleted" : "being deleted, its id still there";
    const tag = whole ? "gone" : "going";

    part(`The job asks about a pending payment, and PayPal says it completed: the store ${when} meanwhile`);
    {
      const one = await seller(`job${tag}`);
      status = "PENDING";
      is("control: the payment is pending", (await captureOrder(one.store, one.order)), { ok: false, reason: "pending" });
      status = "COMPLETED";
      whileAnswering = erased(one, whole);
      await sweep(one);
      is("nothing of it is made again, and nothing handed over", [whileAnswering, ours(one), handed], [null, [], 0]);
    }

    part(`The buyer comes back and PayPal takes the payment: the store ${when} meanwhile`);
    for (const said of ["COMPLETED", "PENDING"]) {
      const one = await seller(`back${tag}${said.slice(0, 1).toLowerCase()}`);
      status = said;
      whileAnswering = erased(one, whole);
      const result = await captureOrder(one.store, one.order);
      is(`${said}: nothing of it is made again`, [whileAnswering, result.ok, ours(one)], [null, false, []]);
    }

    part(`A payment never confirmed is canceled: the store ${when} meanwhile`);
    {
      const one = await seller(`late${tag}`);
      status = "PENDING";
      await captureOrder(one.store, one.order);
      const was = clock;
      clock += PENDING_GIVE_UP_SECONDS + 60;
      whileAnswering = erased(one, whole);
      await sweep(one);
      is("no mark with the buyer's address, no notice waiting, nobody told", [whileAnswering, ours(one), await queued(one.order), told], [null, [], false, 0]);
      clock = was;
    }
  }

  part("Controls: a live store");
  {
    const one = await seller("live");
    status = "PENDING";
    await captureOrder(one.store, one.order);
    is("a pending payment is kept for the job", (await redis.pipeline([["ZCARD", `nl:ppsell:pending:${one.store.statsId}`]]))[0], 1);
    status = "COMPLETED";
    await sweep(one);
    const kept = (await redis.pipeline([["GET", `nl:ppsell:paid:${one.order}`], ["ZCARD", `nl:ppsell:pending:${one.store.statsId}`], ["ZCARD", `nl:ppsell:sales:${one.store.statsId}`]]));
    is("completed, it is written down once and handed over", [String(kept[0]).includes(BUYER), kept[1], kept[2], handed], [true, 0, 1, 1]);
    const two = await seller("livelate");
    status = "PENDING";
    await captureOrder(two.store, two.order);
    clock += PENDING_GIVE_UP_SECONDS + 60;
    await sweep(two);
    is("never confirmed, it is canceled and told", [(await redis.pipeline([["EXISTS", `nl:ppsell:canceled:${two.order}`]]))[0], told], [1, 1]);
    // The mark's answer in a shape that is not its own tells nobody in this run, and the order is asked about again. The
    // step did write the mark and the two notices in line, so the next run only lets the order go: the notices' own job
    // tells them (retryCancelNotices).
    const three = await seller("livetwice");
    await captureOrder(three.store, three.order);
    clock += PENDING_GIVE_UP_SECONDS + 60;
    const real = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await real.call(redis, commands);
      return String(commands[0]?.[1]).startsWith("-- marktmorgen:paypal-cancel-if-live:") ? [[7, 2]] : replies;
    }) as typeof redis.pipeline;
    await sweep(three);
    redis.pipeline = real;
    const waits = async () => ((await redis.pipeline([["ZSCORE", `nl:ppsell:pending:${three.store.statsId}`, three.order]]))[0] ?? null) !== null;
    is("an answer that does not read: nobody told in this run, the notice in line, and the order waits", [told, await queued(three.order), await waits()], [1, true, true]);
    clock += 3_600;
    await sweep(three);
    is("its mark is there already: the order is let go, and the notice stays in line for its own job", [told, await queued(three.order), await waits()], [1, true, false]);
  }

  part("Controls: a live store with no id key, from before ids or with its key lost, is not a deleted one");
  for (const lost of [true, false]) {
    const kind = lost ? "its id key lost" : "from before ids";
    const [one, two, three] = [await seller(lost ? "lostone" : "oldone"), await seller(lost ? "losttwo" : "oldtwo"), await seller(lost ? "lostthree" : "oldthree")];
    for (const each of [one, two, three]) {
      await redis.pipeline([["DEL", storeIdCommand(each.store.sid)[1]]]);
      if (lost) continue;
      const record = await ownerKey(storeRef(each.store));
      const { sid: _sid, ...kept } = JSON.parse((await redis.pipeline([["GET", record]]))[0] as string) as Record<string, unknown>;
      await redis.pipeline([["SET", record, JSON.stringify(kept)]]);
      each.store = { ...each.store, sid: "" };
    }
    const before = told;
    // Read before the review: one from before ids may be given its id while PayPal answers, and is the same store.
    if (!lost) whileAnswering = async () => { await ensureStoreId(storeRef(one.store)); };
    status = "COMPLETED";
    const bought = await captureOrder(one.store, one.order);
    is(`${kind}: a completed payment is written down${lost ? "" : ", though it is given an id meanwhile"}`, [bought.ok, (await redis.pipeline([["EXISTS", `nl:ppsell:paid:${one.order}`]]))[0]], [true, 1]);
    status = "PENDING";
    // The step's own last answer: the order was in line already before PayPal was asked, so only that says it was kept again.
    const answers: unknown[] = [];
    const plain = redis.pipeline;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = (await plain.call(redis, commands)) as unknown[];
      if (String(commands[0]?.[1]).startsWith("-- marktmorgen:paypal-later-if-live:")) answers.push(replies[0]);
      return replies;
    }) as typeof redis.pipeline;
    is(`${kind}: a pending one is kept for the job`, [await captureOrder(two.store, two.order), (await redis.pipeline([["ZCARD", `nl:ppsell:pending:${two.store.statsId}`], ["EXISTS", `nl:ppsell:o:${two.order}`]]))], [{ ok: false, reason: "pending" }, [1, 1]]);
    redis.pipeline = plain;
    is(`${kind}: refused by the id key, and kept behind the record`, answers, [-1, 1]);
    await captureOrder(three.store, three.order);
    clock += PENDING_GIVE_UP_SECONDS + 60;
    await sweep(three);
    is(`${kind}: one never confirmed is canceled and told`, [(await redis.pipeline([["EXISTS", `nl:ppsell:canceled:${three.order}`]]))[0], told - before], [1, 1]);
  }

  part("What the fence costs, as tests/plan-cost-registry.ts prices it");
  {
    const source = readFileSync("lib/paypal-sales.ts", "utf8");
    // The EVAL and each redis.call in the script, against the plain commands there were.
    const billed = (name: string) => 1 + (source.match(new RegExp(`const ${name} = \`([^\`]+)\``))?.[1].match(/redis\.call\(/g)?.length ?? 0);
    is("each script, against the ten, the two and the two before", [billed("PAYPAL_SETTLE") - 10, billed("PAYPAL_LATER_IF_LIVE") - 2, billed("PAYPAL_CANCEL_IF_LIVE") - 2], [PAYPAL_LIVE_FENCES.settleCommands, PAYPAL_LIVE_FENCES.laterCommands, PAYPAL_LIVE_FENCES.cancelCommands]);
    const most = PAYPAL_LIVE_FENCES.settleCommands + PAYPAL_LIVE_FENCES.cancelCommands + PAYPAL_CAPTURE_WATCH.capturesAskedPerOrderAtMost * PAYPAL_LIVE_FENCES.laterCommands;
    is("together under a tenth of the order's own work", most * COMMAND < ORDER_COMPUTE / 10, true);
  }

  Date.now = realNow;
  done();
}

void main().catch((error) => { console.error(error); process.exit(1); });
