/**
 * A buyer in line for a license key, refunded while the store's only keys product had them switched off. The
 * five-minute job reads a store's refunds only while some product hands out keys (storeHasKeys), so nothing marked the
 * sale; with the keys on again, the next upload gave the refunded buyer a working key and wrote to them. An upload now
 * reads the refunds before it serves anybody. Synthetic store, Stripe account and email only.
 */
import { addProduct, claimHandle, ensureStatsId, setProductKeys, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { WaitingKeysUnreadableError, addKeys, keyForSale, keyOfSale, revokeRefunded, storeHasKeys } from "@/lib/licence-keys";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "licence-restock@example.test";
const NOW = Math.floor(Date.now() / 1000);
type Command = (string | number)[];

let refunds: Record<string, unknown>[] = [];
let stripeDown = false;
let asked = 0;
let letters: string[] = [];
const sessions: Record<string, Record<string, unknown>[]> = {};
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.pathname === "/emails") {
    letters.push(String(init?.body));
    return answer({ id: "email_stand_in" });
  }
  asked += 1;
  if (stripeDown) return answer({ error: { message: "synthetic" } }, 500);
  const list = (data: unknown[]) => answer({ object: "list", data, has_more: false });
  if (url.pathname.endsWith("/checkout/sessions")) return list(sessions[url.searchParams.get("payment_intent") ?? ""] ?? []);
  const payment = /\/payment_intents\/(\w+)$/.exec(url.pathname);
  if (payment) return answer({ id: payment[1], object: "payment_intent", metadata: {} });
  // As Stripe does: only what was made since the time asked for.
  return list(url.pathname.endsWith("/refunds") ? refunds.filter((row) => Number(row.created) >= Number(url.searchParams.get("created[gte]"))) : []);
}) as typeof fetch;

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
  const refund = (n: string, status = "succeeded") => ({ id: `re_LicRestock00${n}`, object: "refund", amount: 4_000, created: NOW - 5_000, status, payment_intent: `pi_LicRestock00${n}`, charge: { object: "charge", id: `ch_LicRestock00${n}`, amount: 4_000, amount_refunded: 4_000, refunded: true } });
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
  is("only the buyer who was not refunded is given a key", [up.served, up.left, (await keyOfSale(store, product, first)) ?? null, (await keyOfSale(store, product, second))?.state], [1, 1, null, "issued"]);
  is("and written to", [letterTo("buyer1@example.test"), letterTo("buyer2@example.test")], [0, 1]);

  part("Refunds that could not be read serve nobody, and the same list goes on");
  await addKeys(store, product, ["STOCK-AAAA-0003"]);
  await real([["DEL", `nl:keys:${store.statsId}:${id}:pool`]]);
  const third = await waits("3");
  refunds = [refund("1"), refund("3")];
  console.error = () => {};
  stripeDown = true;
  const refused = await addKeys(store, product, ["STOCK-BBBB-0001"]).then(() => "kept", (error: unknown) => (error instanceof WaitingKeysUnreadableError ? "asked again" : String(error)));
  stripeDown = false;
  refunds = [refund("1"), { ...refund("3"), status: 7 }];
  const odd = await addKeys(store, product, ["STOCK-BBBB-0001"]).then(() => "kept", (error: unknown) => (error instanceof WaitingKeysUnreadableError ? "asked again" : String(error)));
  console.error = quiet;
  is("Stripe down, or a refund that does not read", [refused, odd, letterTo("buyer3@example.test")], ["asked again", "asked again", 0]);
  refunds = [refund("1"), refund("3")];
  is("the same list again: the refunded buyer is out of the line", [(await addKeys(store, product, ["STOCK-BBBB-0001"])).served, await keyOfSale(store, product, third), letterTo("buyer3@example.test")], [0, null, 0]);

  part("A refund still on its way holds its own buyer, and nobody else");
  await real([["DEL", `nl:keys:${store.statsId}:${id}:pool`]]);
  const fourth = await waits("4");
  const fifth = await waits("5");
  const later = { created: NOW - 4_000 };
  refunds = [{ ...refund("0"), created: NOW - 30 }, { ...refund("4", "pending"), ...later }, { ...refund("6", "requires_action"), charge: { object: "charge", id: "ch_LicRestock006", amount: 4_000, amount_refunded: 0, refunded: false } }];
  const partly = await addKeys(store, product, ["STOCK-CCCC-0001", "STOCK-CCCC-0002"]);
  is("the other is served", [partly.served, (await keyOfSale(store, product, fourth)) ?? null, (await keyOfSale(store, product, fifth))?.state], [1, null, "issued"]);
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
