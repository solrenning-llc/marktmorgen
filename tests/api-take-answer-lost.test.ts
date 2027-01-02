/**
 * A creator's tool takes back, through the API, a product it gave. When the database took it back and its answer was
 * lost, the request failed; made again, it answered that the API had never given that product, so the tool never
 * learned that the access was gone (#4078).
 *
 * The real route, with a real key and the in-memory Redis. Synthetic.
 */
import { DELETE as deleteAccess, POST as postAccess } from "@/app/api/v1/access/route";
import { makeKey } from "@/lib/api-keys";
import { importedKey } from "@/lib/imported-purchases";
import { HASH_DEL_IF } from "@/lib/redis-take";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const OWNER = "owner@takelost.example";

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "takelost", "Take Lost", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_TakeLost0001", subscriptionId: "sub_TakeLost0001", active: true, period: paidPeriod() });
  const guide = await addProduct(OWNER, "The Guide", "", "12", null);
  if (!guide.ok) throw new Error("no product");
  await setProductLink(OWNER, guide.product.id, "https://example.com/guide");
  const store = (await storeForEmail(OWNER))!;
  const writer = await makeKey(store.sid!, "Zapier", Date.now(), true);
  if (!writer.ok) throw new Error("no key");
  const call = async (route: typeof postAccess, method: string, email: string) => {
    const response = await route(new Request("https://marktmorgen.com/api/v1/access", {
      method,
      headers: { Authorization: `Bearer ${writer.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email, product: guide.product.id }),
    }));
    const json = (await response.json()) as { error?: string; data?: { status: string } };
    return [response.status, json.error ?? json.data?.status];
  };
  const take = (email: string) => call(deleteAccess, "DELETE", email);
  const key = (email: string) => importedKey(store.statsId!, email);
  const held = (email: string) => redis.run(["HGET", key(email), guide.product.id]) !== null;
  const real = redis.pipeline.bind(redis);
  /** The take's own write answers `answer` (null: no answer at all), once it is done or before; the reading after it is answered unless `blind`. */
  const losing = async (email: string, written: boolean, answer: unknown, blind?: "silent" | "empty") => {
    await call(postAccess, "POST", email);
    let over = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (over && blind && commands[0]?.[1] === key(email)) {
        if (blind === "silent") throw new Error("synthetic");
        return [];
      }
      if (commands[0]?.[1] !== HASH_DEL_IF || commands[0][3] !== key(email)) return real(commands);
      over = true;
      if (written) await real(commands);
      if (answer === null) throw new Error("synthetic");
      return answer;
    }) as typeof redis.pipeline;
    const said = await take(email);
    redis.pipeline = real;
    return [...said, held(email)];
  };

  const counted = () => redis.keys().filter((k) => k.startsWith("nl:data:")).sort().map((k) => redis.run(["HGETALL", k]));

  part("Taken back, and its answer lost");
  is("no answer: it is said as taken back", await losing("ada@example.com", true, null), [200, "taken_back", false]);
  is("an answer that is not one: the same", await losing("bea@example.com", true, ["1"]), [200, "taken_back", false]);
  // Its room is given back only by a take that was answered: one beside it may have done so.
  await call(postAccess, "POST", "gil@example.com");
  const full = counted();
  const answered = await take("gil@example.com");
  const freed = counted();
  await losing("gil@example.com", true, null);
  is("the room it took is left counted, unlike when it is answered", [answered, JSON.stringify(freed) === JSON.stringify(full), counted()], [[200, "taken_back"], false, full]);

  part("Not taken back");
  is("the request fails, and the access stays", await losing("cal@example.com", false, null), [502, "unavailable", true]);
  is("asked again: taken back", [...(await take("cal@example.com")), held("cal@example.com")], [200, "taken_back", false]);

  part("Whether it is still there cannot be read either");
  is("no answer: the request fails, as before", await losing("dee@example.com", true, null, "silent"), [502, "unavailable", false]);
  is("an answer that is not one: the same", await losing("fay@example.com", true, null, "empty"), [502, "unavailable", false]);

  part("What the API never gave");
  is("is not its to take", await take("eve@example.com"), [404, "not_given_here"]);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
