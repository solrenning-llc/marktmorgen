/**
 * The store's buyers, as its emails' groups and its people pages read them (lib/segments.ts buyerLedger), never name
 * somebody the store has deleted (#4379, Codex L). Stripe keeps their purchase, so every reading finds them again; the
 * reading leaves them out, and the hour's copy is written in one step with the same check, so a deletion that lands
 * while the reading runs is not undone by it.
 *
 * The real reading and the real script over a stand-in Stripe and Redis. Every person here is synthetic.
 */
import { buyerLedger, forgetLedgerCopy } from "@/lib/segments";
import { suppressCommand } from "@/lib/suppression";
import type { Store } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const LIST = "list0009";
const STATS = "e".repeat(32);
const COPY = `nl:stats:${STATS}:ledger`;
const [ANA, BEN] = ["ana.gone@example.com", "ben.stays@example.com"];
type Batch = (string | number)[][];

let buyers: string[] = [ANA, BEN];
let asked = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  asked += 1;
  const data = url.pathname === "/v1/checkout/sessions"
    ? buyers.map((email, n) => ({
        id: `cs_test_${String(n).padStart(12, "0")}`, status: "complete", payment_status: "paid", created: Math.floor(Date.now() / 1000) - 86_400 - n,
        amount_total: 1_000, currency: "usd", customer_details: { email }, payment_intent: `pi_${String(n).padStart(14, "0")}`, metadata: { store: "gone-shop", product: "p1" },
      }))
    : [];
  return new Response(JSON.stringify({ data, has_more: false }));
}) as typeof fetch;

const shop = (listId: string | null = LIST) =>
  ({
    sid: "sidgone00001", handle: "gone-shop", previousHandles: [], releasedHandles: [], statsId: STATS, listId, currency: "usd", stripeAccountId: "acct_TestLedgerGone1",
    catalog: { id: null, head: [], items: [{ id: "p1", kind: 0, options: [] }], inline: [{ id: "p1", title: "Guide", options: [] }] },
  }) as unknown as Store;

const real = redis.pipeline.bind(redis);
/** As lib/person-erasure.ts deletes a person: their print first, then the buyers' copy goes. */
const erase = async (email: string) => {
  await real([suppressCommand(LIST, email)]);
  await forgetLedgerCopy(STATS);
};
/** Runs `during` once, just before the first command that matches reaches Redis. */
async function before<T>(matches: (command: (string | number)[]) => boolean, during: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  let ran = false;
  redis.pipeline = (async (commands: Batch) => {
    if (!ran && commands.some(matches)) {
      ran = true;
      redis.pipeline = real as typeof redis.pipeline;
      await during();
    }
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    const value = await run();
    if (!ran) throw new Error("the moment never came, so nothing was tested");
    return value;
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
}
const names = async (listId: string | null = LIST) => [...(await buyerLedger(shop(listId))).buyers.keys()];
const copy = () => String(redis.run(["GET", COPY]) ?? "none");
const writesCopy = (command: (string | number)[]) => (command[0] === "SET" && command[1] === COPY) || (command[0] === "EVAL" && command[3] === COPY);

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_ledger_gone_only_a_stand_in";

  part("Deleted before the reading");
  redis.clear();
  is("control: both are buyers", await names(), [ANA, BEN]);
  const before1 = asked;
  is("control: read again within the hour, Stripe is not asked", [await names(), asked], [[ANA, BEN], before1]);
  await erase(ANA);
  is("the next reading leaves them out, and the other stays", await names(), [BEN]);
  is("and so does the copy it keeps", [copy().includes(ANA), copy().includes(BEN)], [false, true]);
  const before2 = asked;
  is("which is what the next one is answered from", [await names(), asked], [[BEN], before2]);

  part("Deleted while the reading runs");
  redis.clear();
  is("between who was deleted and the copy: not among the buyers", await before(writesCopy, () => erase(ANA), names), [BEN]);
  is("and no copy is kept with them in it", copy(), "none");
  is("the next reading keeps one without them", [await names(), copy().includes(ANA), copy() === "none"], [[BEN], false, false]);

  part("What is not known is not said");
  redis.clear();
  redis.pipeline = (async (commands: Batch) => {
    const replies = (await real(commands)) as unknown[];
    return commands.map((command, i) => (command[0] === "HMGET" && command[1] === `nl:erased:${LIST}` ? null : replies[i]));
  }) as typeof redis.pipeline;
  const unread = await names().then(() => "answered", () => "refused");
  redis.pipeline = real as typeof redis.pipeline;
  is("who was deleted could not be read: no buyers are answered and no copy is kept", [unread, copy()], ["refused", "none"]);
  is("a store with no list of deleted people yet: its buyers are read, and no copy names them", [await names(null), copy()], [[ANA, BEN], "none"]);
  buyers = [];
  is("with no buyers there is nobody to look up, and the empty reading is kept", [await names(null), copy() === "none"], [[], false]);
  redis.clear();
  is("in a store with its list too", [await names(), copy() === "none"], [[], false]);

  part("More buyers than one call of a script can name");
  redis.clear();
  buyers = Array.from({ length: 2_500 }, (_, n) => `many${n}@example.com`);
  await real([suppressCommand(LIST, "many0@example.com")]);
  const many = await before(writesCopy, () => erase("many2499@example.com"), names);
  is("the first and the last deleted are both left out", [many.length, many.includes("many0@example.com"), many.includes("many2499@example.com"), copy()], [2_498, false, false, "none"]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
