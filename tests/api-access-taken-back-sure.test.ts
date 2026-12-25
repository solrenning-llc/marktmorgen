/**
 * Taking a product back through the API when the answer to its deletion is lost (#4078), and giving one whose kept
 * record cannot be read (#4206). The deletion had gone through, the API answered with an error, and the same request
 * sent again was told the product had never been given. And a record that cannot be read gives no access, while the
 * API said the product was "already" given.
 *
 * The real API routes on the stand-in Redis; stores and people are synthetic.
 */
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { makeKey } from "@/lib/api-keys";
import { importedKey } from "@/lib/imported-purchases";
import { dataUsed } from "@/lib/store-data";
import { DELETE as takeBack, POST as give } from "@/app/api/v1/access/route";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

type Commands = (string | number)[][];
const OWNER = "access.sure@example.com";
const BUYER = "ana@example.com";
const real = redis.pipeline.bind(redis);
/** How the next deletion of a grant is answered, whether it lands, and whether the read after it answers. */
let fault: { answer: () => unknown; lands: boolean; readAfter?: () => unknown } | null = null;
redis.pipeline = (async (commands: Commands) => {
  const [first] = commands;
  if (fault && first[0] === "EVAL" && first[2] === 1 && String(first[3]).startsWith("nl:imp:buy:")) {
    if (fault.lands) await real(commands);
    return fault.answer();
  }
  if (fault?.readAfter && first[0] === "HGET" && String(first[1]).startsWith("nl:imp:buy:")) {
    const reads = (fault as { reads?: number }).reads ?? 0;
    (fault as { reads?: number }).reads = reads + 1;
    if (reads > 0) return fault.readAfter();
  }
  return real(commands);
}) as typeof redis.pipeline;
const breaks = () => { throw new Error("connection reset (synthetic)"); };

async function main(): Promise<void> {
  console.error = () => {};
  await claimHandle(OWNER, "accesssure", "Access Sure", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_AccessSure1", subscriptionId: "sub_AccessSure1", active: true, tier: "pro", period: paidPeriod() });
  const product = async (title: string) => {
    const made = await addProduct(OWNER, title, "A guide.", "9");
    if (!made.ok) throw new Error(JSON.stringify(made));
    await setProductLink(OWNER, made.product.id, "https://files.example.com/guide");
    return made.product.id;
  };
  const guide = await product("Guide");
  const other = await product("Other");
  const store = (await storeForEmail(OWNER))!;
  const key = await makeKey(store.sid!, "Writer", Date.now(), true);
  if (!key.ok) throw new Error(JSON.stringify(key));
  const ask = async (route: typeof give, method: string, id: string) => {
    const response = await route(new Request("https://marktmorgen.com/api/v1/access", { method, headers: { Authorization: `Bearer ${key.key}`, "Content-Type": "application/json" }, body: JSON.stringify({ email: BUYER, product: id }) }));
    const json = (await response.json()) as { data?: { status?: string }; error?: { code?: string } | string };
    return [response.status, json.data?.status ?? (typeof json.error === "string" ? json.error : json.error?.code)];
  };
  const grant = importedKey(store.statsId!, BUYER);
  const held = () => redis.run(["HEXISTS", grant, guide]) === 1;
  const given = async () => {
    fault = null;
    if (!held()) await ask(give, "POST", guide);
    if (!held()) throw new Error("not given");
  };

  part("The deletion landed and its answer was lost");
  for (const [name, answer] of [["it broke", breaks], ["no reply", () => []], ["a reply of another kind", () => ["1"]], ["a count out of range", () => [2]]] as const) {
    await given();
    const room = (await dataUsed(store))!.used;
    fault = { answer, lands: true };
    is(`${name}: said to be taken back, which it is`, [await ask(takeBack, "DELETE", guide), held()], [[200, "taken_back"], false]);
    is("its room is left as it was, never below what is held", (await dataUsed(store))!.used, room);
  }

  part("It did not land");
  await given();
  fault = { answer: breaks, lands: false };
  is("an error, and the product is still there", [(await ask(takeBack, "DELETE", guide))[0], held()], [502, true]);
  fault = null;
  is("the same request sent again takes it back", [await ask(takeBack, "DELETE", guide), held()], [[200, "taken_back"], false]);
  is("control: one never given is said so", (await ask(takeBack, "DELETE", guide))[1], "not_given_here");

  part("Neither the deletion nor the read after it was answered");
  for (const [name, readAfter] of [["it broke", breaks], ["no reply", () => []]] as const) {
    await given();
    fault = { answer: breaks, lands: true, readAfter };
    is(`${name}: an error, never "taken back"`, (await ask(takeBack, "DELETE", guide))[0], 502);
  }

  part("A kept record that cannot be read (#4206)");
  await given();
  await ask(give, "POST", other);
  redis.run(["HSET", grant, guide, "{"]);
  is("is not said to be given, with another product that reads", (await ask(give, "POST", guide))[0] !== 200, true);
  is("and is left as it is", redis.run(["HGET", grant, guide]), "{");
  redis.run(["HDEL", grant, other]);
  is("nor with none", (await ask(give, "POST", guide))[0] !== 200, true);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
