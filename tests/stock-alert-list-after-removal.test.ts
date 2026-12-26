/**
 * A product is removed while people wait to hear that it is back. The restock job deletes only a list somebody
 * confirmed; one nobody did was kept for up to a year, with the addresses in plain text, and a person's deletion
 * never looked under a product the store no longer lists. Now the job is always told, and deletes the places with
 * their links to leave, which hold the addresses too. Synthetic data only.
 */
import { NextRequest } from "next/server";
import { POST } from "@/app/api/store/product/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import { COPIERS } from "@/lib/person-copy";
import { erasePerson, erasureScope } from "@/lib/person-erasure";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setProductExtras, setSubscription, storeForEmail } from "@/lib/store";
import { runRestocks } from "@/lib/stock-alert-send";
import { STOCK_ALERT_DUE, askStockAlert, clearStockAlerts, confirmStockAlert, dueMember } from "@/lib/stock-alerts";
import { dataKey } from "@/lib/store-data";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const OWNER = "removed-list@example.test";
const [ANN, BEA] = ["ann-waits@example.test", "bea-waits@example.test"];
globalThis.fetch = (async () => { throw new Error("no provider in this test"); }) as typeof fetch;

async function world(confirmed: boolean) {
  redis.clear();
  await claimHandle(OWNER, "removed-list", "Synthetic store", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_removed_list", subscriptionId: "sub_removed_list", active: true, tier: "pro", period: paidPeriod() });
  const made = await addProduct(OWNER, "Print", "", "27", null);
  const kept = await addProduct(OWNER, "Another", "", "27", null);
  if (!made.ok || !kept.ok) throw new Error("fixture");
  for (const id of [made.product.id, kept.product.id]) await setProductExtras(OWNER, id, { stock: 1 });
  const shop = (await storeForEmail(OWNER))!;
  const ids = { gone: made.product.id, kept: kept.product.id };
  for (const id of [ids.gone, ids.kept]) for (const email of [ANN, BEA]) {
    const asked = await askStockAlert({ store: shop, productId: id, email, left: 0 });
    if (!asked.ok) throw new Error(`fixture: ${asked.reason}`);
    if (confirmed && !(await confirmStockAlert(asked.confirm, shop)).ok) throw new Error("fixture: confirm");
  }
  return { shop, ids };
}
type World = Awaited<ReturnType<typeof world>>;
const list = ({ shop }: World, id: string) => redis.run(["HKEYS", `nl:sa:${shop.statsId}:${id}`]) as string[];
const due = ({ shop }: World, id: string) => redis.run(["ZSCORE", STOCK_ALERT_DUE, dueMember(shop.sid, id)]) !== null;
const room = ({ shop }: World, id: string) => redis.run(["HGET", dataKey(shop)!, `sa:${id}`]) !== null;

/** The addresses still held by the links to leave of one product's places. */
const leaves = (id: string) => redis.keys().filter((key) => key.startsWith("nl:sa:t:")).map((key) => JSON.parse(redis.run(["GET", key]) as string) as { p: string; e: string; k: string })
  .filter((grant) => grant.p === id && grant.k === "leave").map((grant) => grant.e).sort();
const noted = ({ shop }: World, id: string) => redis.run(["SISMEMBER", `nl:wl:${shop.statsId}:soon:dropping`, id]) === 1;
const batch = ({ shop }: World, id: string) => `nl:sa:${shop.statsId}:${id}:job`;
const job = () => runRestocks(Date.now() + 40_000);

async function remove(id: string) {
  const answer = await POST(new NextRequest("https://marktmorgen.com/api/store/product", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://marktmorgen.com", host: "marktmorgen.com", cookie: `${SESSION_COOKIE}=${await openSession(OWNER)}` },
    body: JSON.stringify({ action: "remove", id }),
  }));
  return { status: answer.status, body: (await answer.json()) as { ok?: boolean; cleanupPending?: boolean } };
}

/** The database answers the look for this product's list, or the job being told, as given, or not at all. */
function dropAnswers(w: World, id: string, answer: unknown[] | null, which: "EXISTS" | "ZADD"): () => void {
  const plain = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === which && (commands[0][1] === `nl:sa:${w.shop.statsId}:${id}` || commands[0][3] === dueMember(w.shop.sid, id))) {
      if (!answer) throw new Error("no answer");
      return answer;
    }
    return plain(commands as never);
  }) as never;
  return () => { redis.pipeline = plain; };
}

async function main() {
  const said = console.error;
  console.error = () => {};
  for (const confirmed of [false, true]) {
    part(confirmed ? "People who confirmed" : "People who never confirmed");
    const w = await world(confirmed);
    is("both wait on the product, and its list takes room", [list(w, w.ids.gone).length, room(w, w.ids.gone), due(w, w.ids.gone)], [2, true, confirmed]);
    redis.run(["SET", batch(w, w.ids.gone), JSON.stringify({ at: Date.now(), emails: [ANN, BEA] })]);
    const answer = await remove(w.ids.gone);
    is("it is removed, with nothing left for the creator to finish", [answer.body.ok, answer.body.cleanupPending ?? false], [true, false]);
    is("its list is due at the job, and a person's deletion still finds it", [list(w, w.ids.gone).length, due(w, w.ids.gone), noted(w, w.ids.gone)], [2, true, true]);
    is("the job writes to nobody", await job(), 0);
    is("and its list, its room, its batch and its place on the job are gone", [list(w, w.ids.gone), room(w, w.ids.gone), redis.run(["EXISTS", batch(w, w.ids.gone)]), due(w, w.ids.gone), noted(w, w.ids.gone)], [[], false, 0, false, false]);
    is("with every link that held an address for a year", leaves(w.ids.gone), []);
    is("another product's stay", [list(w, w.ids.kept).length, room(w, w.ids.kept), due(w, w.ids.kept), leaves(w.ids.kept)], [2, true, confirmed, [ANN, BEA]]);
  }

  part("Nobody waits on it");
  {
    const w = await world(false);
    await clearStockAlerts(w.shop, w.ids.gone, [ANN, BEA]);
    await remove(w.ids.gone);
    is("the job is not told, and nothing is noted", [due(w, w.ids.gone), noted(w, w.ids.gone), room(w, w.ids.gone)], [false, false, false]);
  }

  part("Somebody asks while the job clears");
  {
    const w = await world(false);
    await remove(w.ids.gone);
    const plain = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await plain(commands as never);
      if (commands[0]?.[0] === "DEL" && commands[0][1] === batch(w, w.ids.gone)) await askStockAlert({ store: w.shop, productId: w.ids.gone, email: "late@example.test", left: 0 });
      return replies;
    }) as never;
    await job();
    redis.pipeline = plain;
    is("the job keeps it, still noted", [list(w, w.ids.gone), due(w, w.ids.gone), noted(w, w.ids.gone)], [["late@example.test"], true, true]);
    redis.run(["ZADD", STOCK_ALERT_DUE, 0, dueMember(w.shop.sid, w.ids.gone)]);
    await job();
    is("and takes it at its next look", [list(w, w.ids.gone), leaves(w.ids.gone), due(w, w.ids.gone), noted(w, w.ids.gone)], [[], [], false, false]);
  }

  part("The batch's own delete does not answer");
  {
    const w = await world(false);
    await remove(w.ids.gone);
    const plain = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => commands[0]?.[0] === "DEL" && commands[0][1] === batch(w, w.ids.gone) ? [null] : plain(commands as never)) as never;
    await job();
    redis.pipeline = plain;
    is("so the job looks again", [due(w, w.ids.gone), noted(w, w.ids.gone)], [true, true]);
  }

  for (const which of ["EXISTS", "ZADD"] as const) for (const [what, answer] of [["no answer", null], ["an answer that does not read", ["OK"]], ["no reply", []]] as const) {
    part(`${which === "EXISTS" ? "The look for the list" : "Telling the job"} gets ${what}`);
    const w = await world(false);
    const heal = dropAnswers(w, w.ids.gone, answer as unknown[] | null, which);
    const first = await remove(w.ids.gone);
    is("the product goes, and what is left is said", [first.body.ok, first.body.cleanupPending], [true, true]);
    is("the list is still there", list(w, w.ids.gone).length, 2);
    heal();
    const scope = (await erasureScope((await storeForEmail(OWNER))!, ANN))!;
    is("the copy of a person's data still shows their place", (await COPIERS["lib/stock-alerts.ts"]?.(scope) as { product: string }[] | undefined)?.map((a) => a.product).sort(), [w.ids.gone, w.ids.kept].sort());
    const erased = await erasePerson((await storeForEmail(OWNER))!, ANN, { kind: "person" });
    is("and their deletion reaches it", [erased.ok, list(w, w.ids.gone), list(w, w.ids.kept)], [true, [BEA], [BEA]]);
    const again = await remove(w.ids.gone);
    is("the same removal asked again tells the job", [again.body.ok, due(w, w.ids.gone)], [true, true]);
    await job();
    is("which finishes it", [list(w, w.ids.gone), room(w, w.ids.gone), leaves(w.ids.gone)], [[], false, []]);
    is("and only once: nothing is left to finish", (await remove(w.ids.gone)).body.ok ?? false, false);
  }
  console.error = said;
  done();
}
void main();
