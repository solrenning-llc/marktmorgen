/**
 * Some readings of a store are kept for a while: what its emails sold and the visits they brought (lib/mail-revenue.ts,
 * #5227), the currencies its Stripe account takes (lib/payment-methods.ts, #5240) and today's sales (lib/stats.ts,
 * #5262). Three more come from every sale the store has made: the totals, what buyers bought next
 * (lib/next-bought.ts) and how many times each product was bought (lib/sold-count.ts). Each asks Stripe, or reads the store's counts, and then writes its copy. A store erased in between got the
 * copy back, after its erasure had already looked for it. Here the erasure begins, or has ended, while the reading
 * waits: nothing is written, and no figure is handed on. A live store keeps every copy, and a copy that could not be
 * kept loses nothing. Every service and identifier here is a local synthetic stand-in.
 */
import { mailRevenueColdWork } from "@/lib/api-read-rules";
import { STORE_KEEP_LIVE_COMMANDS } from "@/lib/live-fence";
import { readMailRevenue, readMailVisits } from "@/lib/mail-revenue";
import { chargeableCurrencies } from "@/lib/payment-methods";
import { ERASING_KEY, claimHandle, ensureStatsId, erasingField, ownerKey, setStripeAccount, storeForEmail, storeIdCommand, storeRef, type Store } from "@/lib/store";
import { refreshSoldCounts } from "@/lib/sold-count";
import { readAllTimeSales, readToday } from "@/lib/stats";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_readings_after_erasure";
const OWNER = "readings@example.com";
const EMAIL = "b_readings01";

/** What happens while the reading waits on its source, once. */
let during: (() => Promise<void>) | null = null;
const meanwhile = async () => {
  const now = during;
  during = null;
  await now?.();
};

globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.origin !== "https://api.stripe.com") throw new Error(`unexpected synthetic request to ${url.origin}`);
  await meanwhile();
  if (url.pathname === "/v1/account") return Response.json({ id: "acct_1TestReadings1", country: "US" });
  if (url.pathname === "/v1/country_specs/US") return Response.json({ id: "US", supported_payment_currencies: ["usd", "eur"] });
  return Response.json({ object: "list", data: [], has_more: false });
}) as typeof fetch;

const real = redis.pipeline.bind(redis);
/** The visits are read from the store's own daily counts: the erasure lands with them. */
let onCounts = false;
/** The fence answers neither yes nor no, or its request is lost. */
let unknownFence: "" | "no answer" | "lost" = "";
redis.pipeline = (async (batch: (string | number)[][]) => {
  if (unknownFence && String(batch[0]?.[1]).includes("marktmorgen:store-cache-live")) {
    if (unknownFence === "lost") throw new Error("Synthetic: Redis timed out");
    return [-1];
  }
  const replies = await real(batch);
  if (onCounts && !["GET", "EVAL"].includes(String(batch[0]?.[0]))) await meanwhile();
  return replies;
}) as typeof redis.pipeline;

const erasures: [string, (store: Store) => Promise<void>][] = [
  ["begins", async (store) => void (await real([["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]]))],
  ["has ended", async (store) => void (await real([["DEL", storeIdCommand(store.sid)[1]], ["DEL", await ownerKey(storeRef(store))]]))],
];

async function shop(): Promise<Store> {
  redis.clear();
  await claimHandle(OWNER, "readings", "Readings House", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestReadings1", true);
  return (await storeForEmail(OWNER))!;
}

async function main(): Promise<void> {
  const readings: [string, string, (store: Store) => Promise<unknown>, unknown][] = [
    ["what the emails sold", ":mailsales", (store) => readMailRevenue(store), { by: {}, partial: false }],
    ["the visits the emails brought", ":mailvisits", (store) => readMailVisits(store, [EMAIL]), { [EMAIL]: 0 }],
    ["the currencies of the account", "nl:pay:currencies:", (store) => chargeableCurrencies(store), ["usd", "eur"]],
    ["every sale so far", ":allsales", async (store) => (await readAllTimeSales(store))?.totals ?? null, { sales: 0, cents: 0 }],
    ["what buyers bought next", "nl:next:", async (store) => (await readAllTimeSales(store))?.totals ?? null, { sales: 0, cents: 0 }],
    // Read again at once: its own five-minute lock is taken off first.
    ["how many times each product was bought", "nl:sold:", async (store) => {
      redis.run(["DEL", `nl:sold:lock:${store.statsId}`]);
      const counts = await refreshSoldCounts({ ...store, look: { ...store.look, sold: true } }, async () => {
        await meanwhile();
        return { byProduct: { cake01: { sales: 12 } } };
      });
      return counts?.byProduct ?? null;
    }, { cake01: 12 }],
    ["today's sales", ":today:", async (store) => (await readToday(store)).sales, { sales: 0, cents: 0 }],
  ];
  for (const [what, key, read, figure] of readings) {
    part(what);
    onCounts = key === ":mailvisits";
    const kept = () => redis.keys().filter((name) => name.includes(key) && !name.includes(":lock:")).length;
    for (const [when, erase] of erasures) {
      const store = await shop();
      during = () => erase(store);
      const got = await read(store);
      is(`the store's erasure ${when} meanwhile: nothing kept, no figure`, [during, kept(), got], [null, 0, null]);
    }
    const store = await shop();
    for (const how of ["no answer", "lost"] as const) {
      unknownFence = how;
      is(`whether it is live is not known (${how}): nothing kept, the figure read is shown`, [await read(store), kept()], [figure, 0]);
    }
    unknownFence = "";
    is("a live store: read, and kept", [await read(store), kept()], [figure, 1]);
    onCounts = false;
  }
  part("What a cold reading of the emails' sales counts for the API");
  is("the two PayPal reads and the fenced write", mailRevenueColdWork(0).commands, 2 + STORE_KEEP_LIVE_COMMANDS);
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
