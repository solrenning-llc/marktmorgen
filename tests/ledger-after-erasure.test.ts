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
import { ERASING_KEY, erasingField, storeIdCommand, storeRef } from "@/lib/store";
import { markLive } from "./live-store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const LIST = "list0009";
const SID = "5".repeat(32);
const STATS = "e".repeat(32);
const COPY = `nl:stats:${STATS}:ledger`;
const [ANA, BEN] = ["ana.gone@example.com", "ben.stays@example.com"];
type Batch = (string | number)[][];

let buyers: string[] = [ANA, BEN];
let asked = 0;
/** Purchases besides one a day ago for each of `buyers`: [who, seconds ago, cents]. */
let more: [string, number, number][] = [];
/** Renewals paid now: who. */
let renewed: string[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  asked += 1;
  const data = url.pathname === "/v1/checkout/sessions"
    ? [...buyers.map((email, n): [string, number, number] => [email, 86_400 + n, 1_000]), ...more].map(([email, ago, cents], n) => ({
        id: `cs_test_${String(n).padStart(12, "0")}`, status: "complete", payment_status: "paid", created: Math.floor(Date.now() / 1000) - ago,
        amount_total: cents, currency: "usd", customer_details: { email }, payment_intent: `pi_${String(n).padStart(14, "0")}`, metadata: { store: "gone-shop", product: "p1" },
      }))
    : url.pathname === "/v1/invoices"
      ? renewed.map((email, n) => ({
          id: `in_${String(n).padStart(14, "0")}`, status: "paid", billing_reason: "subscription_cycle", created: Math.floor(Date.now() / 1000), amount_paid: 700, currency: "usd", customer_email: email,
          parent: { subscription_details: { subscription: `sub_${String(n).padStart(14, "0")}`, metadata: { store: "gone-shop", product: "p1" } } }, lines: { data: [] },
        }))
      : [];
  return new Response(JSON.stringify({ data, has_more: false }));
}) as typeof fetch;

const shop = (listId: string | null = LIST) =>
  ({
    sid: SID, email: "owner@example.test", handle: "gone-shop", previousHandles: [], releasedHandles: [], statsId: STATS, listId, currency: "usd", stripeAccountId: "acct_TestLedgerGone1",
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
/** What the copy holds the moment the step that writes it ends, whatever is asked after it. */
const atOnce: string[] = [];
const watched = async (run: () => Promise<unknown>) => {
  atOnce.length = 0;
  redis.pipeline = (async (commands: Batch) => {
    const replies = await real(commands);
    if (commands.some(writesCopy)) atOnce.push(copy());
    return replies;
  }) as typeof redis.pipeline;
  try {
    return await run();
  } finally {
    redis.pipeline = real as typeof redis.pipeline;
  }
};
/** An empty Redis with the store in it. */
const fresh = async () => {
  redis.clear();
  await markLive(shop());
};
const names = async (listId: string | null = LIST) => [...(await buyerLedger(shop(listId))).buyers.keys()];
const copy = () => String(redis.run(["GET", COPY]) ?? "none");
const writesCopy = (command: (string | number)[]) => command[0] === "EVAL" && command.includes(COPY);

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_ledger_gone_only_a_stand_in";

  part("Deleted before the reading");
  await fresh();
  is("control: both are buyers", await names(), [ANA, BEN]);
  const before1 = asked;
  is("control: read again within the hour, Stripe is not asked", [await names(), asked], [[ANA, BEN], before1]);
  await erase(ANA);
  is("the next reading leaves them out, and the other stays", await names(), [BEN]);
  is("and so does the copy it keeps", [copy().includes(ANA), copy().includes(BEN)], [false, true]);
  const before2 = asked;
  is("which is what the next one is answered from", [await names(), asked], [[BEN], before2]);

  await fresh();
  await real([["HSET", `nl:imp:who:${STATS}`, "cy.brought@example.com", 1, "dee.brought@example.com", 1], suppressCommand(LIST, "cy.brought@example.com")]);
  is("nor somebody brought over from another platform, where their entry is still kept", await names(), [ANA, BEN, "dee.brought@example.com"]);

  part("Deleted while the reading runs");
  await fresh();
  is("between who was deleted and the copy: not among the buyers", await before(writesCopy, () => erase(ANA), names), [BEN]);
  is("and no copy is kept with them in it", copy(), "none");
  is("the next reading keeps one without them", [await names(), copy().includes(ANA), copy() === "none"], [[BEN], false, false]);

  part("What is not known is not said");
  await fresh();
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
  await fresh();
  is("in a store with its list too", [await names(), copy() === "none"], [[], false]);

  part("Somebody who came back");
  await fresh();
  await real([suppressCommand(LIST, ANA, Math.floor(Date.now() / 1000) - 3_600)]);
  [buyers, renewed] = [[ANA, BEN], [ANA]];
  is("a membership still paid after the deletion does not bring them back", await names(), [BEN]);
  redis.run(["DEL", COPY]);
  more = [[ANA, 600, 300]];
  const returned = await buyerLedger(shop());
  is("a purchase made since does, with what was paid since and nothing from before", [returned.buyers.get(ANA)?.cents, returned.buyers.get(ANA)?.orders, returned.buyers.size], [1_000, 2, 2]);
  const before3 = asked;
  is("the hour's copy holds them, and Stripe is not asked again", [await names(), asked], [[ANA, BEN], before3]);
  redis.run(["DEL", COPY]);
  is("deleted once more while it is read: gone, with the copy", [await before(writesCopy, () => erase(ANA), names), copy()], [[BEN], "none"]);
  // Deleted once more between the reading and the copy: another request that asks meanwhile must not be answered with them.
  await real([suppressCommand(LIST, ANA, Math.floor(Date.now() / 1000) - 3_600)]);
  redis.run(["DEL", COPY]);
  let looks = 0;
  const lateRead = redis.run.bind(redis);
  redis.run = ((command: (string | number)[]) => {
    const reply = lateRead(command);
    if (command[0] === "HMGET" && command[1] === `nl:erased:${LIST}` && (looks += 1) === 1) lateRead(suppressCommand(LIST, ANA) as (string | number)[]);
    return reply;
  }) as typeof redis.run;
  await watched(names).finally(() => { redis.run = lateRead as typeof redis.run; });
  is("and there is no moment when the copy names them", atOnce, ["none"]);
  await fresh();
  await real([suppressCommand(LIST, ANA, Math.floor(Date.now() / 1000) - 3_600)]);
  buyers = [];
  is("the only buyer there is", [await names(), copy().includes(ANA)], [[ANA], true]);
  redis.run(["DEL", COPY]);
  is("deleted once more while it is read, alone: gone, with the copy", [await before(writesCopy, () => erase(ANA), names), copy()], [[], "none"]);
  await fresh();
  await real([["HSET", `nl:erased:${LIST}`, String(suppressCommand(LIST, ANA)[4]), "not a time"]]);
  is("a deletion whose time does not read: no purchase is after it", await names(), []);
  [buyers, more, renewed] = [[ANA, BEN], [], []];

  part("The store erased while the reading runs");
  await fresh();
  const erased = await before(writesCopy, async () => { redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(shop())), "1"]); redis.run(["DEL", COPY]); }, names);
  is("its buyers' copy does not come back, and nobody is answered", [copy(), erased], ["none", []]);
  await fresh();
  buyers = [];
  await before(writesCopy, async () => { redis.run(["DEL", storeIdCommand(SID)[1]]); }, names);
  is("nor an empty one", copy(), "none");
  buyers = [ANA, BEN];

  part("The step that keeps the copy does not say");
  await fresh();
  const lost = async (during: () => Promise<unknown>) => {
    let marks = 0;
    redis.pipeline = (async (commands: Batch) => {
      if (commands.some(writesCopy)) {
        await during();
        throw new Error("no answer");
      }
      if (commands.some((c) => c[0] === "HMGET" && c[1] === `nl:erased:${LIST}`)) marks += 1;
      return real(commands);
    }) as typeof redis.pipeline;
    try {
      return [await names(), marks];
    } finally {
      redis.pipeline = real as typeof redis.pipeline;
    }
  };
  is("control: nobody deleted meanwhile, everybody is answered", await lost(async () => {}), [[ANA, BEN], 2]);
  is("somebody deleted meanwhile is not among the buyers", [(await lost(() => erase(ANA)))[0], copy()], [[BEN], "none"]);
  // The step ran and its answer was lost; the deletion has written its print and not yet let the copy go.
  let step: Batch = [];
  const ran = async () => { await real(step); };
  const lostAfter = (during: () => Promise<unknown>) => {
    const inner = lost(async () => { await ran(); await during(); });
    const throws = redis.pipeline;
    redis.pipeline = (async (commands: Batch) => {
      if (commands.some(writesCopy)) step = commands;
      return throws(commands);
    }) as typeof redis.pipeline;
    return inner;
  };
  await fresh();
  is("control: a copy the step did keep stays when nobody was deleted", [(await lostAfter(async () => {}))[0], copy().includes(ANA)], [[ANA, BEN], true]);
  redis.run(["DEL", COPY]);
  is("a copy the step did keep goes with somebody deleted since", [(await lostAfter(() => real([suppressCommand(LIST, ANA)])))[0], copy()], [[BEN], "none"]);
  await fresh();
  await real([suppressCommand(LIST, ANA, Math.floor(Date.now() / 1000) - 3_600)]);
  [buyers, more] = [[BEN], [[ANA, 600, 300]]];
  is("somebody who came back, and was not deleted again, is still a buyer", [...((await lost(async () => {}))[0] as string[])].sort(), [ANA, BEN]);
  [buyers, more] = [[ANA, BEN], []];

  part("More buyers than one call of a script can name");
  await fresh();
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
