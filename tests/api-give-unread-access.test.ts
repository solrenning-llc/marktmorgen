/**
 * A creator's tool gives a product through the API. When the access kept for that person and product did not read and
 * another of theirs did, the answer was "already", while the person had no access to it, however many times it was
 * asked (#4206).
 *
 * The real route, with a real key and the in-memory Redis. Synthetic.
 */
import { POST as postAccess } from "@/app/api/v1/access/route";
import { makeKey } from "@/lib/api-keys";
import { GRANT_UNLESS_ERASED, importedKey } from "@/lib/imported-purchases";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const OWNER = "owner@giveunread.example";

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "giveunread", "Give Unread", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_GiveUnread001", subscriptionId: "sub_GiveUnread001", active: true, period: paidPeriod() });
  const ids: string[] = [];
  for (const title of ["The Guide", "The Workbook"]) {
    const made = await addProduct(OWNER, title, "", "12", null);
    if (!made.ok) throw new Error("no product");
    await setProductLink(OWNER, made.product.id, "https://example.com/file");
    ids.push(made.product.id);
  }
  const [guide, workbook] = ids;
  const store = (await storeForEmail(OWNER))!;
  const writer = await makeKey(store.sid!, "Zapier", Date.now(), true);
  if (!writer.ok) throw new Error("no key");
  const give = async (email: string, product: string) => {
    const response = await postAccess(new Request("https://marktmorgen.com/api/v1/access", {
      method: "POST",
      headers: { Authorization: `Bearer ${writer.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email, product }),
    }));
    const json = (await response.json()) as { error?: string; data?: { status: string } };
    return [response.status, json.error ?? json.data?.status];
  };
  const kept = (email: string, product: string) => redis.run(["HGET", importedKey(store.statsId!, email), product]);
  const damage = (email: string, product: string) => void redis.run(["HSET", importedKey(store.statsId!, email), product, '{"at":17'] as string[]);

  /** The store's gifts of today and the room its data takes: what a gift counts. */
  const counted = () => redis.keys().filter((key) => key.includes("api-give") || key.startsWith("nl:data:")).sort().map((key) => [key, String(redis.run(["TYPE", key])) === "hash" ? redis.run(["HGETALL", key]) : redis.run(["GET", key])]);

  part("The access kept for that product does not read");
  for (const [email, beside] of [["ada@example.com", false], ["bea@example.com", true]] as const) {
    if (beside) await give(email, workbook);
    damage(email, guide);
    const what = beside ? "with another product beside it" : "on its own";
    const before = counted();
    is(`${what}: not said to be given`, await give(email, guide), [503, "unavailable"]);
    is(`${what}: nothing counted for a gift that was not made`, counted(), before);
    is(`${what}: and left as it was`, kept(email, guide), '{"at":17');
  }

  part("The access of another product does not read");
  damage("cal@example.com", workbook);
  is("this one is given", await give("cal@example.com", guide), [200, "given"]);
  is("and asked again, it is there already", await give("cal@example.com", guide), [200, "already"]);

  part("Whether this product's access is there gives no answer");
  damage("fay@example.com", workbook);
  const answers = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0]?.[0] === "HEXISTS" && commands[0][1] === importedKey(store.statsId!, "fay@example.com") ? [] : answers(commands))) as typeof redis.pipeline;
  is("the request fails", await give("fay@example.com", guide), [503, "unavailable"]);
  redis.pipeline = answers;
  is("asked again: given", await give("fay@example.com", guide), [200, "given"]);

  part("Everything reads");
  let asked = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    asked += commands.filter((c) => c[0] === "HEXISTS" && c[1] === importedKey(store.statsId!, "dee@example.com")).length;
    return answers(commands);
  }) as typeof redis.pipeline;
  is("given, then already", [await give("dee@example.com", guide), await give("dee@example.com", guide)], [[200, "given"], [200, "already"]]);
  is("the other product too", await give("dee@example.com", workbook), [200, "given"]);
  redis.pipeline = answers;
  is("and whether the row is there is not asked", asked, 0);

  part("Given by another request between the reading and the writing");
  const real = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[1] === GRANT_UNLESS_ERASED) redis.run(["HSET", importedKey(store.statsId!, "eve@example.com"), guide, JSON.stringify({ at: 1_700_000_000, job: "api:another", items: null })]);
    return real(commands);
  }) as typeof redis.pipeline;
  is("it is there already", await give("eve@example.com", guide), [200, "already"]);
  redis.pipeline = real;
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
