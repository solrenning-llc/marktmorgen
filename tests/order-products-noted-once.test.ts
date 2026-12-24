/**
 * What a paid order hands over is noted on the buyer's contact in one write, and its cost is the whole of it (#5984).
 * Each product was a read and a checked write of the same row, up to MAX_DELIVERED of them, priced without the calls
 * inside the order's own script nor the data room's count. Synthetic orders on the in-memory Redis, which counts what a
 * script runs; TAKE_DATA's own count is held on a real Redis (scripts/test_store_data_redis.py) and added here.
 */
import { listOrder } from "@/lib/buyer-list";
import { MAX_DELIVERED } from "@/lib/bundle-rules";
import { CONTACT_COMMANDS_MOST, leadsKey, noteProducts, orderRoom, parseContact, unsubKey, upsertContact } from "@/lib/contacts";
import { companyGoneKey } from "@/lib/crm-companies";
import { saveFlow } from "@/lib/flows";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setSubscription, storeForEmail } from "@/lib/store";
import { takeDataCommands } from "@/lib/store-data";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { paidPeriod } from "./billing-period-fixture";
import { ORDER_CONTACT_WRITE_COMMANDS } from "./plan-cost-registry";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

globalThis.fetch = (async () => Response.json({ data: [], has_more: false })) as typeof fetch;

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const OWNER = "owner@example.com";
const script = (c: Command, name: string) => c[0] === "EVAL" && String(c[1]).startsWith(`-- marktmorgen:${name}`);
/** What the scripts the stand-in does not count run inside: the room's, and a checked write (its read, and the row once written). */
const inside = (c: Command, reply: unknown) => (script(c, "store-data:v1") ? takeDataCommands(1) - 1 : script(c, "contact-cas-hset:v1") ? 1 + Number((reply as number[])[0]) : 0);

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_NotedOnce1", subscriptionId: "sub_NotedOnce1", active: true, tier: "scale", period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const list = store.listId as string;
  const row = (email: string) => parseContact(redis.run(["HGET", leadsKey(list), email]));
  /** What `work` sends, with the row changed by somebody else just before each of its first `losses` checked writes. */
  const cost = async (email: string, losses: number, work: () => Promise<unknown>) => {
    let sent = 0;
    let writes = 0;
    redis.pipeline = (async (commands: Command[]) => {
      if (commands.some((c) => script(c, "order-write-if-same:v1") || script(c, "contact-cas-hset:v1") || script(c, "contact-write-if:v3"))) {
        writes += 1;
        if (writes <= losses) {
          const held = redis.run(["HGET", leadsKey(list), email]);
          if (typeof held === "string") redis.run(["HSET", leadsKey(list), email, held.replace(/"lastAt":"[^"]*"/, `"lastAt":"2026-01-0${writes}T00:00:00.000Z"`)]);
          else redis.run(["HSET", suppressedKey(list), suppressionPrint(list, email), 1_000 + writes]);
        }
      }
      const before = redis.scriptCalls;
      const out = await real(commands);
      sent += commands.length + redis.scriptCalls - before + commands.reduce((sum, c, i) => sum + inside(c, out[i]), 0);
      return out;
    }) as typeof redis.pipeline;
    try {
      await work();
    } finally {
      redis.pipeline = real;
    }
    return { sent, writes };
  };
  const products = Array.from({ length: MAX_DELIVERED }, (_, i) => ({ id: `prod${String(i).padStart(6, "0")}`, title: i % 7 === 3 ? "The same title" : `Product ${i} ${"x".repeat(120)}` }));
  const yes = { agreed: true, explicit: true, source: "buyer" as const, sid: store.sid, productId: "first00001", title: "First" };

  part("Noted together, the row is what one after another leaves");
  await upsertContact(list, "one@example.com", yes, orderRoom(store));
  await upsertContact(list, "all@example.com", yes, orderRoom(store));
  // The last is the one the contact had, by then no longer among the twenty kept.
  const bought = [...products, { id: "first00001", title: "First" }];
  for (const product of bought) await noteProducts(list, "one@example.com", [product], store);
  is("they may be written to", await noteProducts(list, "all@example.com", bought, store), true);
  const [one, all] = [row("one@example.com")!, row("all@example.com")!];
  is("the same products and titles", [all.ids, all.titles], [one.ids, one.titles]);
  is("the last twenty", [all.ids.length, all.ids.at(-1)], [20, "first00001"]);
  const few = products.slice(0, 3);
  await upsertContact(list, "few@example.com", yes, orderRoom(store));
  await noteProducts(list, "few@example.com", few, store);
  const kept = redis.run(["HGET", leadsKey(list), "few@example.com"]);
  is("noted again: nothing is written", [(await cost("few@example.com", 0, () => noteProducts(list, "few@example.com", few, store))).writes, redis.run(["HGET", leadsKey(list), "few@example.com"])], [0, kept]);
  is("only what is missing is added", [await noteProducts(list, "few@example.com", [few[1], products[5]], store), row("few@example.com")!.ids], [true, ["first00001", ...few.map((p) => p.id), products[5].id]]);
  is("no products, or nobody on the list: nothing", [await noteProducts(list, "few@example.com", [], store), await noteProducts(list, "none@example.com", few, store), row("none@example.com")], [false, false, null]);

  part("A row an order wrote: two rounds lost and one written");
  const noted = await cost("all@example.com", 2, () => noteProducts(list, "all@example.com", [{ id: "last000001", title: "L".repeat(200) }], store));
  is("three rounds, inside the figure", [noted.writes, noted.sent, noted.sent <= CONTACT_COMMANDS_MOST.noteProducts], [3, 19, true]);

  part("A row counted in the contacts' slot: the same, with its count and its give-back");
  await upsertContact(list, "free@example.com", { ...yes, source: "free", productId: undefined, title: undefined }, store);
  is("(control) the row is the slot's", row("free@example.com")!.r, "c");
  const slot = await cost("free@example.com", 2, () => noteProducts(list, "free@example.com", products.slice(0, 9), store));
  is("three rounds, and only the read back of a lost answer is left of the figure", [slot.writes, slot.sent], [3, CONTACT_COMMANDS_MOST.noteProducts - 1]);

  part("An order's sign-up of somebody deleted before, who had left: every mark lifted and every count");
  const back = "back@example.com";
  redis.run(["HSET", suppressedKey(list), suppressionPrint(list, back), 1_000]);
  redis.run(["SET", companyGoneKey(store.statsId as string, back), "1"]);
  const signed = await cost(back, 2, () => upsertContact(list, back, yes, orderRoom(store)));
  is("inside the figure", [signed.writes, signed.sent <= CONTACT_COMMANDS_MOST.upsertOrder, row(back)!.ids], [3, true, ["first00001"]]);
  redis.run(["SET", unsubKey(list), "5"]);
  const slotAgain = await cost("free@example.com", 2, () => upsertContact(list, "free@example.com", { ...yes, title: "T".repeat(190) }, orderRoom(store)));
  is("and the slot's row", [slotAgain.writes, slotAgain.sent <= CONTACT_COMMANDS_MOST.upsertOrder], [3, true]);

  part("The sequence of each product still starts, the last one's too");
  await setMailSettings(OWNER, { fromName: "Harbor Kitchen", address: "1 Main St, Portland, OR 97201" });
  const made: string[] = [];
  for (const title of ["Oil Painting", "Glaze Guide"]) {
    const product = await addProduct(OWNER, title, "", "49", null);
    if (!product.ok) throw new Error("no product");
    const steps = [{ subject: "Welcome", body: "Here is how to begin.", delayHours: 0 }] as never;
    const saved = await saveFlow((await storeForEmail(OWNER))!, { name: title, trigger: "product", productId: product.product.id, active: true, steps }, { activate: true });
    if (!saved.ok) throw new Error(`no sequence: ${JSON.stringify(saved)}`);
    made.push(product.product.id);
  }
  const now = (await storeForEmail(OWNER))!;
  const started = () => redis.keys().filter((key) => key.startsWith("nl:mail:enr:")).length;
  const both = made.map((id, i) => ({ id, title: `Bought ${i}` }));
  is("(control) none started", started(), 0);
  for (const [news, email] of [[true, "ann@example.com"], [false, "all@example.com"]] as const) {
    const before = started();
    await listOrder(now, { sessionId: `cs_test_flow${String(news)}0000001`, email, news, created: 1_790_000_000, products: both });
    is(`${news ? "with" : "without"} the box checked: both`, started() - before, 2);
  }

  part("The fullest order, whole");
  for (const [news, email] of [[true, "full@example.com"], [false, "free@example.com"]] as const) {
    let contact = 0;
    const order = { sessionId: `cs_test_full${String(news)}0000001`, email, news, created: 1_790_000_000, products };
    let writes = 0;
    redis.pipeline = (async (commands: Command[]) => {
      const about = commands.some((c) => c.some((word) => word === leadsKey(list)));
      const before = redis.scriptCalls;
      const out = await real(commands);
      if (about || commands.some((c) => script(c, "store-data:v1"))) contact += commands.length + redis.scriptCalls - before + commands.reduce((sum, c, i) => sum + inside(c, out[i]), 0);
      if (commands.some((c) => c[0] === "EVAL" && c.includes(leadsKey(list)))) writes += 1;
      return out;
    }) as typeof redis.pipeline;
    const said = await listOrder(store, order);
    redis.pipeline = real;
    is(`${news ? "with" : "without"} the box checked: ${news ? "two writes" : "one write"} for ${MAX_DELIVERED} products, inside the line`, [said, writes, contact <= ORDER_CONTACT_WRITE_COMMANDS, row(email)!.ids.at(-1)], ["done", news ? 2 : 1, true, products.at(-1)!.id]);
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
