/**
 * A PayPal sale refunded in part (lib/paypal-sales.ts, watchPayPal; lib/affiliates.ts, readBook). The payment's own
 * answer says that some of it went back and not how much, so the book went on paying the affiliate, and each partner,
 * their share of the whole price. The order's answer lists its refunds: what they gave back comes off. While PayPal
 * does not say it exactly, only that sale's lines wait; the rest of the book stays payable. PayPal is a stand-in.
 * Synthetic data only.
 */
import { creditPayPalSale, readBook } from "@/lib/affiliates";
import { NO_AFFILIATES } from "@/lib/affiliate-setting";
import { payableLines } from "@/lib/paypal-payouts";
import * as sales from "@/lib/paypal-sales";
import { type Paid, backKey, watchPayPal } from "@/lib/paypal-sales";
import { type Store, storeIdCommand } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const NOW = Math.floor(Date.now() / 1000);
const SID = "synthetic-part-refunded";
const AFF = "aaaaaaaaaaaa";
const PARTNER = "bbbbbbbbbbbb";
const ORDER = "5O190127TN3647102";
const CAPTURE = "3C679366HH908702";
const OTHER_ORDER = "6O190127TN3647106";
const OTHER_CAPTURE = "4C679366HH908706";
const FIELD = `part:paypal:${CAPTURE}`;

Object.assign(process.env, { PAYPAL_PARTNER_CLIENT_ID: "AZpartnerClientId0123456789", PAYPAL_PARTNER_SECRET: "EPpartnerSecret0123456789", PAYPAL_PARTNER_MERCHANT_ID: "PARTNERMERCH01", PAYPAL_BN_CODE: "NimbusLabs_SP" });
delete process.env.PAYPAL_ENV;

let status = "PARTIALLY_REFUNDED";
/** What PayPal answers about the order, or null when it does not. */
let order: Record<string, unknown> | null = null;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  const json = (v: unknown, code = 200) => new Response(JSON.stringify(v), { status: code });
  if (url.hostname !== "api-m.paypal.com") return json({ error: "unexpected" }, 404);
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname === `/v2/payments/captures/${CAPTURE}`) return json({ id: CAPTURE, status });
  if (url.pathname === `/v2/checkout/orders/${ORDER}` && order) return json(order);
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;

const refund = (id: string, value: string, state = "COMPLETED", currency_code = "USD") => ({ id, status: state, amount: { value, currency_code } });
const answer = (refunds: unknown, over: Record<string, unknown> = {}) => ({ id: ORDER, status: "COMPLETED", purchase_units: [{ payments: { captures: [{ id: CAPTURE, status: "PARTIALLY_REFUNDED", amount: { value: "49.00", currency_code: "USD" } }], refunds } }], ...over });

const store = {
  sid: "synthetic-part-store", statsId: SID, handle: "synthetic-part-shop", name: "Synthetic shop", email: "owner@example.com", currency: "usd",
  previousHandles: [], releasedHandles: [], paypalSeller: { merchant: "7KNGBPH2U58GQ", at: 1 },
  affiliates: { ...NO_AFFILIATES, enabled: true, percent: 30, hold: 0 },
} as unknown as Store;
const paid = { store: SID, order: ORDER, capture: CAPTURE, email: "buyer@example.com", product: "course", cents: 4900, currency: "usd", at: NOW - 40 * 86_400, via: { aff: AFF, rate: 30 } } as Paid;
const other = { ...paid, order: OTHER_ORDER, capture: OTHER_CAPTURE, email: "other@example.com" } as Paid;
const person = (id: string, email: string, share?: unknown) => JSON.stringify({ id, email, code: `code${id.slice(0, 4)}`, status: "approved", appliedAt: 1, decidedAt: 1, note: "", ...(share ? { share } : {}) });

async function watch(): Promise<void> {
  redis.run(["ZADD", `nl:ppsell:watch:${SID}`, "0", ORDER]);
  await watchPayPal(store, Date.now() + 10_000, { handOver: async () => undefined, dropStart: async () => undefined, refunded: async () => undefined } as unknown as Parameters<typeof watchPayPal>[2]);
}

/** Two sales of $49 brought by the affiliate, at 30%, with a partner who has 20% of each. */
async function fresh(): Promise<void> {
  redis.clear();
  status = "PARTIALLY_REFUNDED";
  redis.run(["HSET", `nl:aff:${SID}:people`, AFF, person(AFF, "affiliate@example.com")]);
  redis.run(["HSET", `nl:aff:${SID}:people`, PARTNER, person(PARTNER, "partner@example.com", { percent: 20, products: ["course"] })]);
  await creditPayPalSale(store, paid, "Synthetic course");
  await creditPayPalSale(store, other, "Synthetic course");
  redis.run(["SET", `nl:ppsell:paid:${ORDER}`, JSON.stringify(paid)]);
  redis.run(["SET", storeIdCommand(store.sid)[1], store.email]);
}

/** Whether the book is checked, what it would pay the affiliate and the partner, and the sale's own line. */
async function book(): Promise<{ checked: boolean; affiliate: number; partner: number; line: unknown[] }> {
  const read = await readBook(store);
  const to = (id: string) => payableLines(read, new Set()).filter((l) => l.affiliate.id === id).reduce((sum, l) => sum + l.cents, 0);
  const line = read.lines.find((l) => l.ref === `paypal:${ORDER}`)!;
  return { checked: read.refundsChecked, affiliate: to(AFF), partner: to(PARTNER), line: [line.refunded, line.commission, line.unchecked ?? false] };
}
const keptOf = () => redis.run(["HGET", backKey(SID), FIELD]);
const queued = () => Number(redis.run(["ZSCORE", `nl:ppsell:watch:${SID}`, ORDER]));

async function main(): Promise<void> {
  console.error = () => {};

  part("PayPal says how much");
  await fresh();
  is("before: the whole of both", await book(), { checked: true, affiliate: 2940, partner: 1960, line: [0, 1470, false] });
  order = answer([refund("R1", "20.00"), refund("R2", "9.00", "PENDING"), refund("R3", "5.00", "FAILED"), refund("R4", "5.00", "CANCELLED")]);
  await watch();
  is("$29 of $49 went back: each earns on the $20 kept, and on the other sale whole", await book(), { checked: true, affiliate: 1470 + 600, partner: 980 + 400, line: [2900, 600, false] });
  order = answer([refund("R1", "20.00"), refund("R2", "9.00"), refund("R5", "10.00")]);
  await watch();
  is("more went back later: the new amount, not both", (await book()).line, [3900, 300, false]);
  order = null;
  await watch();
  is("a look PayPal does not answer keeps the amount known", [keptOf(), (await book()).line], ["3900", [3900, 300, false]]);
  order = answer([]);
  await watch();
  is("nor does one that lists no refund", [keptOf(), (await book()).line], ["3900", [3900, 300, false]]);
  status = "REFUNDED";
  await watch();
  is("then all of it: once, never with the part", await book(), { checked: true, affiliate: 1470, partner: 980, line: [4900, 0, false] });

  part("PayPal does not say how much");
  const unsaid: [string, Record<string, unknown> | null][] = [
    ["no answer", null],
    ["no list of refunds", answer(undefined)],
    ["none made", answer([refund("R1", "20.00", "FAILED")])],
    ["another order's answer", answer([refund("R1", "20.00")], { id: OTHER_ORDER })],
    ["another payment", answer([refund("R1", "20.00")], { purchase_units: [{ payments: { captures: [{ id: OTHER_CAPTURE }], refunds: [refund("R1", "20.00")] } }] })],
    ["another currency", answer([refund("R1", "20.00", "COMPLETED", "EUR")])],
    ["a state not known here", answer([refund("R1", "20.00", "REVERSED")])],
    ["one listed twice", answer([refund("R1", "20.00"), refund("R1", "20.00")])],
    ["the whole price", answer([refund("R1", "49.00")])],
    ["an amount in another shape", answer([refund("R1", "20.001")])],
  ];
  for (const [what, says] of unsaid) {
    await fresh();
    order = says;
    await watch();
    is(`${what}: that sale waits, for both, and the other is paid`, [await book(), keptOf()], [{ checked: true, affiliate: 1470, partner: 980, line: [0, 1470, true] }, "0"]);
  }
  is("it is asked again on the watch's own schedule", queued() > NOW + 3600, true);
  order = answer([refund("R1", "20.00")]);
  await watch();
  is("and paid on what was kept once PayPal says it", await book(), { checked: true, affiliate: 1470 + 870, partner: 980 + 580, line: [2000, 870, false] });

  part("What else that sale earns while its amount is not known");
  await fresh();
  const INVITER = "cccccccccccc";
  redis.run(["HSET", `nl:aff:${SID}:people`, INVITER, person(INVITER, "inviter@example.com")]);
  redis.run(["HSET", `nl:aff:${SID}:people`, AFF, JSON.stringify({ ...JSON.parse(person(AFF, "affiliate@example.com")), by: { id: INVITER, percent: 10 } })]);
  Object.assign(store.affiliates, { bonuses: [{ sales: 1, cents: 10_000 }] });
  const held = async () => (await readBook(store)).lines.filter((l) => l.unchecked).map((l) => (l.how === "bonus" ? "bonus" : `${l.how}:${l.aff[0]}`)).sort();
  const all = (await readBook(store)).lines.map((l) => l.how).sort();
  is("(control) two sales, a share and a second tier of each, and the month's bonus", all, ["bonus", "click", "click", "partner", "partner", "tier2", "tier2"]);
  order = null;
  await watch();
  is("its commission, its share and its second tier wait; the month's bonus does not, since the sale still counts", await held(), ["click:a", "partner:b", "tier2:c"]);
  is("so the affiliate is paid the bonus and the other sale", (await book()).affiliate, 1470 + 10_000);
  Object.assign(store.affiliates, { bonuses: [] });

  await fresh();
  order = null;
  await watch();
  status = "REFUNDED";
  await watch();
  is("nor does it wait any longer once all of it went back", (await book()).line, [4900, 0, false]);
  order = answer([refund("R1", "20.00")]);

  part("A refund that fails after all");
  const mark = () => redis.run(["ZSCORE", `nl:ppsell:refunded:${SID}`, `part:${ORDER}`]);
  const whole = { checked: true, affiliate: 2940, partner: 1960, line: [0, 1470, false] };
  await fresh();
  order = answer([refund("R1", "29.00", "PENDING")]);
  await watch();
  is("while it is on its way it comes off", (await book()).line, [2900, 600, false]);
  status = "COMPLETED";
  await watch();
  is("PayPal says the payment is whole again: so is what each earns, and no mark stays", [await book(), keptOf(), mark()], [whole, null, null]);
  await fresh();
  order = null;
  await watch();
  status = "COMPLETED";
  await watch();
  is("nor does a sale wait for an amount there is not", [await book(), keptOf(), mark()], [whole, null, null]);
  await fresh();
  order = answer([refund("R1", "29.00", "PENDING")]);
  await watch();
  order = answer([refund("R1", "29.00", "FAILED"), refund("R2", "5.00", "CANCELLED")]);
  await watch();
  is("every refund failed and the payment still says part: the sale waits, never paid on an amount known to be wrong", [(await book()).line, keptOf()], [[0, 1470, true], "0"]);

  await fresh();
  order = answer([refund("R1", "20.00")]);
  await watch();
  is("(control) a part went back", [(await book()).line, keptOf()], [[2000, 870, false], "2000"]);
  order = answer([refund("R1", "20.00"), refund("R2", "28.00", "PENDING")]);
  await watch();
  is("almost all the rest on its way comes off at once", [(await book()).line, keptOf()], [[4800, 30, false], "4800"]);
  order = answer([refund("R1", "20.00"), refund("R2", "29.00", "PENDING")]);
  await watch();
  is("all the rest on its way: the sale waits, never paid on what the first part left", [await book(), keptOf()], [{ checked: true, affiliate: 1470, partner: 980, line: [0, 1470, true] }, "0"]);
  order = answer([refund("R1", "20.00"), refund("R2", "29.00", "FAILED")]);
  await watch();
  is("that one failed: the first part again", [(await book()).line, keptOf()], [[2000, 870, false], "2000"]);

  const failing = async (which: (c: (string | number)[]) => boolean, reply: unknown, again = watch) => {
    await fresh();
    order = answer([refund("R1", "29.00", "PENDING")]);
    await watch();
    status = "COMPLETED";
    const plain = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (reply === "throws" && commands.some(which)) throw new Error("no answer");
      const hit = commands.map(which);
      const replies = hit.includes(true) ? commands.map(() => reply) : await plain(commands);
      return replies;
    }) as typeof redis.pipeline;
    await watch();
    redis.pipeline = plain as typeof redis.pipeline;
    const soon = queued() - Math.floor(Date.now() / 1000);
    const left = [keptOf(), mark() !== null];
    await again();
    return [soon > 0 && soon <= 3600, left, (await book()).line, mark()];
  };
  const reads = (c: (string | number)[]) => c[0] === "ZMSCORE" && String(c[2]).startsWith("part:");
  for (const [what, reply] of [["does not answer", "throws"], ["answers short", []], ["answers in another shape", [true]]] as const)
    is(`the read of the marks ${what}: asked again in an hour, then put right`, await failing(reads, reply), [true, ["2900", true], [0, 1470, false], null]);
  is("the amount could not be taken off: its mark stays, so it is asked again", await failing((c) => c[0] === "HDEL" && c[2] === FIELD, null), [true, ["2900", true], [0, 1470, false], null]);
  is("nor could the mark", await failing((c) => c[0] === "ZREM" && String(c[2]).startsWith("part:"), null), [true, [null, true], [0, 1470, false], null]);

  part("The last days of the watch");
  const late = async (days: number, says: Record<string, unknown> | null, state = "PARTIALLY_REFUNDED") => {
    await fresh();
    redis.run(["SET", `nl:ppsell:paid:${ORDER}`, JSON.stringify({ ...paid, at: Math.floor(Date.now() / 1000) - days * 86_400 })]);
    order = says;
    status = state;
    await watch();
    return Math.round((queued() - Math.floor(Date.now() / 1000)) / 86_400);
  };
  is("the amount not read: asked again a month later, never let go", await late(181, null), 30);
  is("a refund still on its way: the same", await late(181, answer([refund("R1", "20.00"), refund("R2", "5.00", "PENDING")])), 30);
  is("every refund failed: the same", await late(181, answer([refund("R1", "20.00", "FAILED")])), 30);
  is("the amount known: let go", [await late(181, answer([refund("R1", "20.00")])), redis.run(["ZSCORE", `nl:ppsell:watch:${SID}`, ORDER])], [Math.round(-Date.now() / 86_400_000), null]);
  is("a payment never refunded: let go", [await late(181, null, "COMPLETED"), redis.run(["ZSCORE", `nl:ppsell:watch:${SID}`, ORDER])], [Math.round(-Date.now() / 86_400_000), null]);
  is("and not before: every day until then", await late(100, null), 1);

  part("What could not be written down");
  await fresh();
  const real = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await real(commands);
    return commands.map((c, i) => (String(c[1]).includes("order-write-if-store-live") ? null : replies[i]));
  }) as typeof redis.pipeline;
  await watch();
  redis.pipeline = real as typeof redis.pipeline;
  is("is looked at again in an hour", queued() - Math.floor(Date.now() / 1000) <= 3600, true);

  part("A currency with no cents");
  is("yen are read as they are", sales.partRefunded?.(answer([refund("R1", "2000", "COMPLETED", "JPY")]), { ...paid, currency: "jpy" }), 2000);
  is("and never with decimals", sales.partRefunded?.(answer([refund("R1", "20.00", "COMPLETED", "JPY")]), { ...paid, currency: "jpy" }), null);
  done();
}

main().catch((error: unknown) => {
  console.warn(error);
  process.exit(1);
});
