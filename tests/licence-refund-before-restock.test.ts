/**
 * A buyer in line for a license key, refunded while the store's only keys product had them switched off. The
 * five-minute job reads a store's refunds only while some product hands out keys (storeHasKeys), so nothing marked the
 * sale; with the keys on again, the next upload gave the refunded buyer a working key and wrote to them. An upload now
 * asks Stripe about each sale before it gives it a key. Synthetic store, Stripe account and email only.
 */
import { addProduct, claimHandle, clearStripeAccount, ensureStatsId, setProductKeys, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { PENDING_REFUND_SALE, REFUNDED_SALE, WaitingKeysUnreadableError, addKeys, keyForSale, keyOfSale, revokeRefunded, storeHasKeys } from "@/lib/licence-keys";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "licence-restock@example.test";
const NOW = Math.floor(Date.now() / 1000);
type Command = (string | number)[];

let refunds: Record<string, unknown>[] = [];
let stripeDown = false;
/** Stripe refuses the account: the creator took our access away there. */
let revoked = false;
let slowMs = 0;
let asked = 0;
/** The charge behind each checkout, as Stripe has it now, and the disputes and refunds listed for it. */
const charges: Record<string, Record<string, unknown>> = {};
const disputes: Record<string, unknown[]> = {};
/** Answers given in place of the ones below, by path. */
const instead: Record<string, unknown> = {};
/** What this account answers 404 for, by path, and the code it gives. */
const missing: Record<string, string> = {};
const letters: string[] = [];
const sessions: Record<string, Record<string, unknown>[]> = {};
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.pathname === "/emails") {
    letters.push(String(init?.body));
    return answer({ id: "email_stand_in" });
  }
  asked += 1;
  if (slowMs) await new Promise((after) => setTimeout(after, slowMs));
  if (revoked) return answer({ error: { type: "invalid_request_error", code: "account_invalid", message: "synthetic" } }, 403);
  if (stripeDown) return answer({ error: { message: "synthetic" } }, 500);
  const list = (data: unknown[]) => answer({ object: "list", data, has_more: false });
  const path = url.pathname.replace("/v1", "");
  if (path in missing) return answer({ error: { type: "invalid_request_error", code: missing[path], message: "No such object" } }, 404);
  if (path in instead) return answer(instead[path]);
  if (path === "/checkout/sessions") return list(sessions[url.searchParams.get("payment_intent") ?? ""] ?? []);
  const one = /^\/checkout\/sessions\/(\w+)$/.exec(path)?.[1];
  const intent = (n: string) => ({ id: `pi_LicRestock00${n}`, object: "payment_intent", metadata: {}, latest_charge: charges[n] ?? charge(n) });
  if (one) return answer({ id: one, object: "checkout.session", mode: "payment", metadata: {}, payment_intent: intent(one.slice("cs_test_restock00000".length)) });
  const payment = /^\/payment_intents\/pi_LicRestock00(\w+)$/.exec(path)?.[1];
  if (payment) return answer(intent(payment));
  if (path === "/disputes") return list(disputes[url.searchParams.get("charge") ?? ""] ?? []);
  if (path !== "/refunds") return list([]);
  const of = url.searchParams.get("charge");
  // As Stripe does: one charge's own, named by its id, or only what was made since the time asked for.
  return list(of ? refunds.filter((row) => (row.charge as { id?: string }).id === of).map((row) => ({ ...row, charge: of })) : refunds.filter((row) => Number(row.created) >= Number(url.searchParams.get("created[gte]"))));
}) as typeof fetch;

const charge = (n: string, over: Record<string, unknown> = {}) => ({ object: "charge", id: `ch_LicRestock00${n}`, amount: 4_000, amount_refunded: 0, refunded: false, disputed: false, ...over });
const BACK = { amount_refunded: 4_000, refunded: true };
const real = redis.pipeline.bind(redis);
const quiet = console.error;

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_licence_sale_mark";
  process.env.RESEND_API_KEY = "re_test_only";
  redis.clear();
  await claimHandle(OWNER, "licencerestock", "Licence Restock", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_LicRestock001", subscriptionId: "sub_LicRestock001", active: true, tier: "scale", cycle: "month", period: paidPeriod() });
  await setStripeAccount(OWNER, "acct_1LicRestock001", true);
  const made = await addProduct(OWNER, "Only app", "A synthetic app.", "40", null);
  if (!made.ok) throw new Error("product fixture");
  const id = made.product.id;
  await setProductLink(OWNER, id, "https://example.test/app");
  const keys = (on: boolean) => setProductKeys(OWNER, id, on ? { source: "pool", prefix: "", groups: 4, groupLength: 4, lowAt: 0 } : null);
  const read = async () => {
    const store = (await storeForEmail(OWNER))!;
    return { store, product: (await readListing(store, id))! };
  };
  const letterTo = (email: string) => letters.filter((letter) => (JSON.parse(letter).to as string[]).includes(email)).length;
  /** Somebody who paid while there was no key left, and the payment behind their checkout. */
  const waits = async (n: string) => {
    const { store, product } = await read();
    const reference = `cs_test_restock00000${n}`;
    sessions[`pi_LicRestock00${n}`] = [{ id: reference, object: "checkout.session", metadata: { store: "licencerestock", product: id } }];
    is(`buyer ${n} waits`, await keyForSale(store, product, reference, `buyer${n}@example.test`), { state: "waiting" });
    return reference;
  };
  /** A refund of that payment, and what it makes of its charge: Stripe counts one on its way already. */
  const refund = (n: string, status = "succeeded") => {
    charges[n] = charge(n, status === "failed" || status === "canceled" ? {} : BACK);
    return { id: `re_LicRestock00${n}`, object: "refund", amount: 4_000, created: NOW - 5_000, status, payment_intent: `pi_LicRestock00${n}`, charge: charges[n] };
  };
  await keys(true);

  part("Refunded while the only product with keys had them off");
  const first = await waits("1");
  const second = await waits("2");
  await keys(false);
  refunds = [refund("1")];
  is("control: the job does not read this store's refunds now", [storeHasKeys((await read()).store), await revokeRefunded((await read()).store, Date.now() + 5_000)], [false, 0]);
  await keys(true);
  let { store, product } = await read();
  const up = await addKeys(store, product, ["STOCK-AAAA-0001", "STOCK-AAAA-0002"]);
  is("only the buyer who was not refunded is given a key, and the other is counted", [up.served, up.leaving, up.left, (await keyOfSale(store, product, first)) ?? null, (await keyOfSale(store, product, second))?.state], [1, 1, 1, null, "issued"]);
  is("and written to", [letterTo("buyer1@example.test"), letterTo("buyer2@example.test")], [0, 1]);

  const session = (n: string, over: Record<string, unknown>) => ({ id: `cs_test_restock00000${n}`, object: "checkout.session", mode: "payment", metadata: {}, payment_intent: null, ...over });
  const empty = () => real([["DEL", `nl:keys:${store.statsId}:${id}:pool`]]);
  const saleOf = async (reference: string) => (await real([["HGET", `nl:keys:${store.statsId}:${id}:sale`, reference]]))[0];
  const inLine = async (reference: string) => (await real([["HEXISTS", `nl:keys:${store.statsId}:${id}:waiting`, reference]]))[0];
  const asks = (list: string[]) => addKeys(store, product, list).then((done) => [done.served, done.unread], (error: unknown) => (error instanceof WaitingKeysUnreadableError ? "asked again" : String(error)));
  const quietly = async <T>(run: () => Promise<T>): Promise<T> => {
    console.error = () => {};
    return run().finally(() => (console.error = quiet));
  };
  is("and the refunded one is out of the line, with the mark of a refund", [await inLine(first), await saleOf(first)], [0, REFUNDED_SALE]);

  part("Stripe does not say: that buyer is given nothing, and the same list goes on");
  await addKeys(store, product, ["STOCK-AAAA-0003"]);
  await empty();
  const third = await waits("3");
  refund("3");
  const intent = "pi_LicRestock003";
  const answers: [string, unknown][] = [
    ["another checkout", session("4", { payment_intent: { id: intent, latest_charge: charge("3") } })],
    ["a payment not read with it", session("3", { payment_intent: intent })],
    ["a payment with no charge", session("3", { payment_intent: { id: intent, latest_charge: null } })],
    ["a charge without what was given back", session("3", { payment_intent: { id: intent, latest_charge: { ...charge("3"), amount_refunded: undefined } } })],
    ["a disputed charge with no id", session("3", { payment_intent: { id: intent, latest_charge: { ...charge("3", { disputed: true, amount_refunded: 0, refunded: false }), id: undefined } } })],
    ["no payment named", session("3", { payment_intent: undefined })],
    ["a dispute that does not read", session("3", { payment_intent: { id: intent, latest_charge: charge("3", { disputed: true }) } })],
    ["a payment plan with no invoice", session("3", { mode: "subscription", metadata: { kind: "plan" }, invoice: null })],
    ["a payment plan whose invoice does not read", session("3", { mode: "subscription", metadata: { kind: "plan" }, invoice: "in_LicRestock0003" })],
  ];
  disputes.ch_LicRestock003 = [{ id: "du_1", object: "dispute", charge: "ch_LicRestock003", status: "odd" }];
  for (const [what, reply] of answers) {
    instead[`/checkout/sessions/${third}`] = reply;
    is(what, [await quietly(() => asks(["STOCK-BBBB-0001"])), await inLine(third), await saleOf(third)], ["asked again", 1, null]);
  }
  instead[`/checkout/sessions/${third}`] = session("3", { mode: "subscription", metadata: { kind: "plan" }, invoice: "in_LicRestock0003" });
  instead["/invoices/in_LicRestock0003"] = { id: "in_LicRestock0003", payment_intent: intent };
  for (const [what, latest] of [["no charge", null], ["a charge by its id alone", "ch_LicRestock003"], ["a charge without what was given back", { ...charge("3"), amount_refunded: undefined }], ["a charge with no id", { ...charge("3"), id: undefined }]] as const) {
    instead[`/payment_intents/${intent}`] = { id: intent, object: "payment_intent", latest_charge: latest };
    is(`a payment plan whose first payment has ${what}`, [await quietly(() => asks(["STOCK-BBBB-0001"])), await inLine(third), await saleOf(third)], ["asked again", 1, null]);
  }
  delete instead[`/payment_intents/${intent}`];
  delete instead[`/checkout/sessions/${third}`];
  stripeDown = true;
  is("Stripe down", [await quietly(() => asks(["STOCK-BBBB-0001"])), await inLine(third)], ["asked again", 1]);
  stripeDown = false;
  refunds = [];
  is("a charge given back whose refunds do not add up", [await quietly(() => asks(["STOCK-BBBB-0001"])), await inLine(third)], ["asked again", 1]);
  refunds = [refund("3")];
  is("the same list again: the refunded buyer is out of the line", [(await addKeys(store, product, ["STOCK-BBBB-0001"])).served, await keyOfSale(store, product, third), await inLine(third), letterTo("buyer3@example.test")], [0, null, 0, 0]);

  part("Kept, or taken back by the bank");
  await empty();
  const lostOne = await waits("51");
  const wonOne = await waits("52");
  const partOne = await waits("53");
  charges["51"] = charge("51", { disputed: true });
  charges["52"] = charge("52", { disputed: true });
  charges["53"] = charge("53", { amount_refunded: 1_000 });
  disputes.ch_LicRestock0051 = [{ id: "du_51", object: "dispute", charge: "ch_LicRestock0051", status: "lost" }];
  disputes.ch_LicRestock0052 = [{ id: "du_52", object: "dispute", charge: "ch_LicRestock0052", status: "won" }];
  const plan = await waits("54");
  instead[`/checkout/sessions/${plan}`] = session("54", { mode: "subscription", metadata: { kind: "plan" }, invoice: "in_LicRestock0054" });
  instead["/invoices/in_LicRestock0054"] = { id: "in_LicRestock0054", payment_intent: "pi_LicRestock0054" };
  charges["54"] = charge("54", BACK);
  const offer = "pi_LicRestock0055";
  await keyForSale(store, product, offer, "buyer55@example.test");
  refunds = [refund("55")];
  const nothingPaid = await waits("56");
  instead[`/checkout/sessions/${nothingPaid}`] = session("56", {});
  const three = await addKeys(store, product, ["STOCK-JJJJ-0001", "STOCK-JJJJ-0002", "STOCK-JJJJ-0003", "STOCK-JJJJ-0004"]);
  is("three are served, and the lost dispute's, the refunded offer's and the payment plan's are counted as given back or being so", [three.served, three.unread, three.leaving, three.elsewhere], [3, 0, 3, 0]);
  is("a dispute won, a part given back, and an order that cost nothing", [letterTo("buyer52@example.test"), letterTo("buyer53@example.test"), letterTo("buyer56@example.test")], [1, 1, 1]);
  is("a dispute lost is out of the line", [await inLine(lostOne), await saleOf(lostOne)], [0, REFUNDED_SALE]);
  is("so is an offer refunded", [await inLine(offer), await saleOf(offer)], [0, REFUNDED_SALE]);
  is("a payment plan whose first payment was given back keeps its place, with no key and no mark", [await inLine(plan), await saleOf(plan)], [1, null]);
  void wonOne;
  void partOne;
  charges["54"] = charge("54");
  is("(its first payment kept: served)", await asks([]), [1, 0]);

  part("A sale marked while its refund was on its way, and one that got a key in the meantime");
  await empty();
  const marked = await waits("57");
  const keyed = await waits("58");
  await real([["HSET", `nl:keys:${store.statsId}:${id}:sale`, marked, PENDING_REFUND_SALE], ["HSET", `nl:keys:${store.statsId}:${id}:sale`, keyed, "STOCK-ZZZZ-0001"]]);
  refunds = [refund("57"), refund("58")];
  is("nobody is served", await asks(["STOCK-KKKK-0001"]), [0, 0]);
  is("the mark turns final and the place goes; a key is the refund job's to take back", [await saleOf(marked), await inLine(marked), await saleOf(keyed), await inLine(keyed), letterTo("buyer58@example.test")], [REFUNDED_SALE, 0, "STOCK-ZZZZ-0001", 0, 0]);

  part("A sale marked while its refund was on its way, and the refund failed before the job took the mark off");
  await empty();
  const back = await waits("59");
  await real([["HSET", `nl:keys:${store.statsId}:${id}:sale`, back, PENDING_REFUND_SALE]]);
  refunds = [{ ...refund("59", "failed") }];
  is("they are given a key and written to", [await asks(["STOCK-YYYY-0009"]), (await keyOfSale(store, product, back))?.state, letterTo("buyer59@example.test")], [[1, 0], "issued", 1]);

  part("The line is longer than one upload has time for");
  await empty();
  await waits("61");
  await waits("62");
  slowMs = 60;
  const clock = Date.now;
  Date.now = () => clock() + (letterTo("buyer61@example.test") ? 41_000 : 0);
  const cut = await asks(["STOCK-LLLL-0001", "STOCK-LLLL-0002"]);
  Date.now = clock;
  slowMs = 0;
  is("the first is served, and the same list again serves the next", [cut, await asks(["STOCK-LLLL-0001", "STOCK-LLLL-0002"]), letterTo("buyer62@example.test")], ["asked again", [1, 0], 1]);

  part("A refund still on its way holds its own buyer, and nobody else");
  await real([["DEL", `nl:keys:${store.statsId}:${id}:pool`]]);
  const fourth = await waits("4");
  const fifth = await waits("5");
  const later = { created: NOW - 4_000 };
  refunds = [{ ...refund("0"), created: NOW - 30 }, { ...refund("4", "pending"), ...later }, { ...refund("6", "requires_action"), charge: { object: "charge", id: "ch_LicRestock006", amount: 4_000, amount_refunded: 0, refunded: false } }];
  const partly = await addKeys(store, product, ["STOCK-CCCC-0001", "STOCK-CCCC-0002"]);
  is("the one being refunded is counted", partly.leaving, 1);
  is("the other is served", [partly.served, (await keyOfSale(store, product, fourth))?.state, (await keyOfSale(store, product, fifth))?.state], [1, "waiting", "issued"]);
  refunds = [{ ...refund("4", "failed"), ...later }];
  is("it failed, long after newer ones were read: they are served at the next upload", [(await addKeys(store, product, ["STOCK-CCCC-0003"])).served, letterTo("buyer4@example.test")], [1, 1]);

  part("One buyer who cannot be read holds nobody up, and a lost answer still writes to the buyer");
  await real([["DEL", `nl:keys:${store.statsId}:${id}:pool`]]);
  refunds = [];
  const sixth = await waits("7");
  const seventh = await waits("8");
  const settles = (command: Command, reference: string) => String(command[0]) === "EVAL" && command.some((arg) => String(arg).endsWith(":info")) && command.includes(reference);
  redis.pipeline = (async (batch: Command[]) => {
    if (batch.some((command) => settles(command, sixth))) {
      await real(batch);
      throw new Error("synthetic: the answer was lost");
    }
    if (batch.some((command) => command[0] === "HGET" && command[2] === seventh)) throw new Error("synthetic: not read");
    return real(batch);
  }) as typeof redis.pipeline;
  const eighth = await waits("9");
  console.error = () => {};
  const mixed = await addKeys(store, product, ["STOCK-DDDD-0001", "STOCK-DDDD-0002", "STOCK-DDDD-0003"]);
  console.error = quiet;
  redis.pipeline = real;
  is("two served, one said to be unread", [mixed.served, mixed.unread, (await keyOfSale(store, product, eighth))?.state], [2, 1, "issued"]);
  is("the one whose answer was lost got their email", [letterTo("buyer7@example.test"), letterTo("buyer8@example.test"), letterTo("buyer9@example.test")], [1, 0, 1]);

  part("A key that left the pool and could not be tied to its sale: nobody else in line takes one");
  await addKeys(store, product, []);
  await real([["DEL", `nl:keys:${store.statsId}:${id}:pool`]]);
  const line = [await waits("11"), await waits("12"), await waits("13"), await waits("14")];
  const FOUR = ["STOCK-FFFF-0001", "STOCK-FFFF-0002", "STOCK-FFFF-0003", "STOCK-FFFF-0004", "STOCK-FFFF-0005"];
  redis.pipeline = (async (batch: Command[]) => {
    if (line.some((reference) => batch.some((command) => settles(command, reference)))) throw new Error("synthetic: refused");
    return real(batch);
  }) as typeof redis.pipeline;
  console.error = () => {};
  const failed = await asks(FOUR);
  console.error = quiet;
  redis.pipeline = real;
  is("the creator is asked again, and four of the five keys are still there", [failed, await real([["LLEN", `nl:keys:${store.statsId}:${id}:pool`]])], ["asked again", [4]]);
  is("the same list again serves all four", await asks(FOUR), [4, 0]);

  part("Refunded forty days ago: asked about the sale, however long ago it was");
  const places = [`nl:keys:${store.statsId}:refunds:since`, `nl:keys:${store.statsId}:refunds:seen`];
  await real([["DEL", ...places]]);
  const long = await waits("15");
  const day = 86_400;
  refunds = [{ ...refund("15"), created: NOW - 40 * day }];
  is("they are given nothing", [await asks(["STOCK-GGGG-0001"]), await saleOf(long), letterTo("buyer15@example.test")], [[0, 0], REFUNDED_SALE, 0]);

  part("Stripe disconnected: who paid there keeps their place, and who did not is served");
  await real([["DEL", ...places, `nl:keys:${store.statsId}:${id}:pool`]]);
  refunds = [refund("17")];
  const gone = await waits("17");
  is("a free order waits too", await keyForSale(store, product, "free-order-0001", "free@example.test"), { state: "waiting" });
  await clearStripeAccount(OWNER);
  ({ store, product } = await read());
  const apart = await addKeys(store, product, ["STOCK-IIII-0001", "STOCK-IIII-0002"]);
  is("one said to be of a store not connected, one served", [[apart.served, apart.unread, apart.disconnected], await keyOfSale(store, product, gone), letterTo("buyer17@example.test"), letterTo("free@example.test")], [[1, 0, 1], { state: "waiting" }, 0, 1]);
  await setStripeAccount(OWNER, "acct_1LicRestock001", true);
  ({ store, product } = await read());
  is("connected again, the refund is read and they are given nothing", [await asks([]), await keyOfSale(store, product, gone)], [[0, 0], null]);

  part("Our access taken away from inside Stripe, with the account still written on the store: as not connected");
  await empty();
  const shut = await waits("18");
  const also = await waits("19");
  revoked = true;
  asked = 0;
  const away = await addKeys(store, product, ["STOCK-IIII-0003"]);
  revoked = false;
  is("both keep their place, are said, and Stripe is asked once", [away.served, away.disconnected, asked, await inLine(shut), await inLine(also)], [0, 2, 1, 1, 1]);
  await real([["HDEL", `nl:keys:${store.statsId}:${id}:waiting`, shut, also]]);

  part("Another Stripe account connected since: it does not have the sale, so nobody could ever ask");
  await empty();
  const before = await waits("71");
  await keyForSale(store, product, "pi_LicRestock0072", "buyer72@example.test");
  await waits("73");
  const nobodys = ["/checkout/sessions/cs_test_restock0000071", "/payment_intents/pi_LicRestock0072"];
  for (const path of nobodys) missing[path] = "resource_missing";
  const moved = await addKeys(store, product, ["STOCK-MMMM-0001", "STOCK-MMMM-0002", "STOCK-MMMM-0003"]);
  is("they paid, so they are served, and counted apart", [moved.served, moved.elsewhere, letterTo("buyer71@example.test"), letterTo("buyer72@example.test"), await inLine(before)], [3, 2, 1, 1, 0]);
  await empty();
  // The refund job had marked one of them, and nobody can ask that account any more.
  const marking = await waits("86");
  await waits("87");
  for (const n of ["86", "87"]) missing[`/checkout/sessions/cs_test_restock00000${n}`] = "resource_missing";
  await real([["HSET", `nl:keys:${store.statsId}:${id}:sale`, marking, PENDING_REFUND_SALE]]);
  const beside = await addKeys(store, product, ["STOCK-MMMN-0001", "STOCK-MMMN-0002"]);
  is("said to be being refunded, with no key; the other is served", [beside.leaving, beside.unread, beside.served, beside.elsewhere, letterTo("buyer86@example.test")], [1, 0, 1, 1, 0]);
  await real([["HDEL", `nl:keys:${store.statsId}:${id}:sale`, marking], ["HDEL", `nl:keys:${store.statsId}:${id}:waiting`, marking]]);
  await empty();
  await waits("74");
  await waits("75");
  missing["/checkout/sessions/cs_test_restock0000074"] = "resource_missing";
  missing["/checkout/sessions/cs_test_restock0000075"] = "";
  const told = await quietly(() => addKeys(store, product, ["STOCK-NNNN-0001", "STOCK-NNNN-0002"]).catch((error: unknown) => error));
  is("one of them served before a question that failed is still said", [told instanceof WaitingKeysUnreadableError && told.elsewhere, letterTo("buyer74@example.test"), letterTo("buyer75@example.test")], [1, 1, 0]);
  delete missing["/checkout/sessions/cs_test_restock0000075"];
  is("(asked again: served)", await asks([]), [1, 0]);

  part("The answer to taking a key is lost: it may have left the list, so nobody else takes one");
  await empty();
  await waits("76");
  await waits("77");
  redis.pipeline = (async (batch: Command[]) => {
    const answers = await real(batch);
    if (batch[0][0] === "LPOP") throw new Error("synthetic: the answer was lost");
    return answers;
  }) as typeof redis.pipeline;
  const lost = await quietly(() => asks(["STOCK-OOOO-0001", "STOCK-OOOO-0002", "STOCK-OOOO-0003"]));
  redis.pipeline = real;
  is("one key gone at the most", [lost, await real([["LLEN", `nl:keys:${store.statsId}:${id}:pool`]])], ["asked again", [2]]);
  is("and the same list again serves both", await asks([]), [2, 0]);

  part("Nobody waiting: Stripe is not asked");
  await addKeys(store, product, []);
  is("the line is empty again", await real([["HLEN", `nl:keys:${store.statsId}:${id}:waiting`]]), [0]);
  asked = 0;
  await addKeys(store, product, ["STOCK-EEEE-0001"]);
  is("no question", asked, 0);
}

main().then(() => done(), (error) => {
  console.error(error);
  process.exit(1);
});
