/**
 * The affiliate directory keeps its rows for ten minutes (lib/directory-index.ts). A store that could no longer sell
 * stayed on them until they ran out: an affiliate or a buyer sent to it found a store that takes no payment, and a store
 * switched off after notices about its content was still shown (#5010 row 154). Whatever ends its sales now drops the
 * kept rows, as taking the program out does. Any other save, and any other store, drops nothing.
 * Synthetic stores; in-memory Redis; Stripe answers an empty list.
 */
import { addProduct, claimHandle, clearStripeAccount, ensureStatsId, noteStripeCharges, noteTakedown, recordPlanDispute, setAffiliateSetting, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { parseAffiliateSetting } from "@/lib/affiliate-setting";
import { readDirectory } from "@/lib/affiliate-directory";
import { DIRECTORY_CACHE, DIRECTORY_SAVES } from "@/lib/directory-index";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

globalThis.fetch = (async () => new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 })) as typeof fetch;
process.env.STRIPE_SECRET_KEY = "sk_test_directory_sale_stops_stand_in";

const OWNER = "sale-stops@example.test";
const ACCOUNT = "acct_1TestSaleStop1";
const terms = { enabled: true, percent: 30, days: 30, rule: "last", payday: 15, hold: 30, buyers: true, directory: true, lifetime: true, rates: {} };
const plan = { customerId: "cus_SaleStops01", subscriptionId: "sub_SaleStops01" };

async function listedStore(directory = true): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "salestops", "Sale Stops Shop", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  await setSubscription(OWNER, { ...plan, active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "Field Guide", "", "20", null);
  if (!made.ok) throw new Error("no product");
  await setAffiliateSetting(OWNER, parseAffiliateSetting({ ...terms, directory }));
}
const now = Math.floor(Date.now() / 1000);
const kept = () => redis.run(["GET", DIRECTORY_CACHE]);
const count = () => Number(redis.run(["GET", DIRECTORY_SAVES])) || 0;

const stops: [string, () => Promise<unknown>][] = [
  ["the plan ends", () => setSubscription(OWNER, { ...plan, active: false })],
  ["a renewal is not paid", () => setSubscription(OWNER, { ...plan, active: true, period: paidPeriod(), renewalUnpaid: true })],
  ["a payment of the plan is disputed", () => recordPlanDispute(OWNER, { id: "du_SaleStops01", status: "open", at: now, coversUntil: now + 86_400 })],
  ["Stripe stops taking its cards", async () => noteStripeCharges(OWNER, ACCOUNT, false)],
  ["its Stripe account is let go", () => clearStripeAccount(OWNER)],
  ["it is switched off after notices about its content", () => noteTakedown(OWNER, null, true)],
];

async function main(): Promise<void> {
  part("Control: a listed store that sells is in the directory, and the rows are kept");
  await listedStore();
  is("the program is listed", (await readDirectory()).length, 1);
  is("the rows are kept for the next visit", typeof kept(), "string");

  for (const [what, stop] of stops) {
    part(`When ${what}, the next visit no longer lists the store`);
    await listedStore();
    is("listed before", (await readDirectory()).length, 1);
    const before = count();
    await stop();
    is("the kept rows are dropped", kept(), null);
    is("and rows being built meanwhile are never shown", count(), before + 1);
    is("the next visit lists no program", (await readDirectory()).length, 0);
    await stop();
    is("saying it again drops nothing", count(), before + 1);
  }

  part("The write lands and its answer is lost: the rows go all the same");
  {
    await listedStore();
    is("listed before", (await readDirectory()).length, 1);
    const real = redis.pipeline.bind(redis);
    let lost = 0;
    redis.pipeline = (async (batch: (string | number)[][]) => {
      const answered = await real(batch);
      if (lost === 0 && batch.some(([op, script]) => op === "EVAL" && String(script).includes("SET")) && (await storeForEmail(OWNER))?.suspended) {
        lost += 1;
        throw new Error("the answer was lost (synthetic)");
      }
      return answered;
    }) as typeof redis.pipeline;
    const said = await noteTakedown(OWNER, null, true).then(() => "saved", () => "failed").finally(() => { redis.pipeline = real; });
    is("the save is said as failed, and it landed", [said, lost, Boolean((await storeForEmail(OWNER))?.suspended)], ["failed", 1, true]);
    is("the next visit lists no program", [kept(), (await readDirectory()).length], [null, 0]);
  }

  part("Saves that stop no sale drop nothing");
  await listedStore();
  await readDirectory();
  const before = count();
  await setSubscription(OWNER, { ...plan, active: true, period: paidPeriod() });
  await noteStripeCharges(OWNER, ACCOUNT, true);
  is("the kept rows stay", [typeof kept(), count()], ["string", before]);

  part("A store that is not in the directory drops nothing");
  await listedStore(false);
  redis.run(["SET", DIRECTORY_CACHE, "[]", "EX", 600]);
  const others = count();
  await setSubscription(OWNER, { ...plan, active: false });
  is("another store's rows stay", [kept(), count()], ["[]", others]);

  part("A database that refuses the drop does not lose the change");
  await listedStore();
  await readDirectory();
  const plain = redis.pipeline;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    if (batch.some((command) => command[1] === DIRECTORY_CACHE)) throw new Error("the database did not answer (synthetic)");
    return plain(batch);
  }) as typeof redis.pipeline;
  try {
    await noteTakedown(OWNER, null, true);
  } finally {
    redis.pipeline = plain;
  }
  is("the store is switched off all the same", Boolean((await storeForEmail(OWNER))?.suspended), true);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
