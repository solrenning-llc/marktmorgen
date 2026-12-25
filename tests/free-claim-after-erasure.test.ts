/**
 * A free copy asked for right before its person's deletion leaves nothing of them behind (#4683). The request passed its
 * checks, the deletion ran whole, and the request then wrote its link with the address in it, for seven days. The link
 * is now kept, with its note, only while the person was not deleted during the request, read in the same step. The real
 * request and the real deletion, on the in-memory Redis.
 */
import { requestCopy } from "@/lib/free";
import { erasePerson } from "@/lib/person-erasure";
import { notesKey } from "@/lib/erasure-index";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { readListing } from "@/lib/catalog";
import { ERASING_KEY, addProduct, claimHandle, erasingField, storeIdCommand, ensureListId, ensureStatsId, ensureStoreId, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

let mails = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  if (new URL(String(input)).hostname !== "api.resend.com") return Response.json({ data: [], has_more: false });
  mails += 1;
  return Response.json({ id: `email_free_claim_${mails}` });
}) as typeof fetch;

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const OWNER = "owner@example.com";
const claims = () => (redis.run(["SCAN", "0", "MATCH", "nl:free:claim:*", "COUNT", 100_000]) as [string, string[]])[1];
/** Whether these commands keep a link: the script, or the write it replaced. */
const keeps = (commands: Command[]) => commands.some((c) => (c[0] === "EVAL" || c[0] === "SET") && c.some((x) => String(x).startsWith("nl:free:claim:")));
/** The orders admitted and not settled yet, over every hour. */
const open = () => (redis.run(["SCAN", "0", "MATCH", "nl:orders:open:*", "COUNT", 100_000]) as [string, string[]])[1]
  .filter((key) => redis.run(["TYPE", key]) === "hash")
  .flatMap((key) => (redis.run(["HGETALL", key]) as string[]).filter((_, i) => i % 2 === 1))
  .reduce((sum, value) => sum + Number(value), 0);

async function main(): Promise<void> {
  redis.clear();
  process.env.RESEND_API_KEY = "re_test_welcome_only_a_stand_in";
  process.env.STRIPE_SECRET_KEY = "sk_test_free_claim_stand_in";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_FreeClaim01", subscriptionId: "sub_FreeClaim01", active: true, period: paidPeriod() });
  const made = await addProduct(OWNER, "Pantry Guide", "", "0", null);
  if (!made.ok) throw new Error("Synthetic free product was refused");
  await setProductLink(OWNER, made.product.id, "https://example.com/pantry-guide.pdf");
  const store = (await storeForEmail(OWNER))!;
  const statsId = store.statsId as string;
  const listId = store.listId as string;
  const product = (await readListing(store, made.product.id))!;
  let n = 0;
  const ask = (email: string) => {
    n += 1;
    return requestCopy({ store, product, email, consent: true, ip: `192.0.2.${n}`, origin: "https://example.com" });
  };
  const erase = async (email: string) => {
    const answer = await erasePerson((await storeForEmail(OWNER))!, email, { kind: "person" });
    if (!answer.ok) throw new Error(`Synthetic deletion was not finished: ${JSON.stringify(answer)}`);
  };
  /** Asks for a copy, with `then` run right before its link is kept. */
  const crossing = async (email: string, then: () => Promise<unknown>) => {
    let crossed = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (!crossed && keeps(commands)) {
        crossed = true;
        redis.pipeline = real;
        await then();
      }
      return real(commands);
    }) as typeof redis.pipeline;
    const result = await ask(email).then((answer) => answer as string, (error: Error) => error.name);
    redis.pipeline = real;
    return { crossed, result };
  };
  const print = (email: string) => suppressionPrint(listId, email);

  part("Nobody deleted: the link is kept, with its note, and emailed");
  is("the copy is sent", await ask("ann@example.com"), "sent");
  const [kept] = claims();
  is("one link, for seven days", [claims().length, redis.run(["TTL", kept])], [1, 7 * 86_400]);
  is("noted for the person's deletion", redis.run(["ZRANGE", notesKey(statsId, "ann@example.com"), 0, -1]), [kept]);
  is("the note lasts as long as the notes do", redis.run(["TTL", notesKey(statsId, "ann@example.com")]), 401 * 86_400);
  is("and their deletion takes both", [await erase("ann@example.com"), claims(), redis.run(["EXISTS", notesKey(statsId, "ann@example.com")])], [undefined, [], 0]);

  part("The person's deletion runs whole while the request is on its way");
  const [mailsBefore, openBefore] = [mails, open()];
  const late = await crossing("bea@example.com", () => erase("bea@example.com"));
  is("the request is refused", late, { crossed: true, result: "error" });
  is("no link and no note come back", [claims(), redis.run(["EXISTS", notesKey(statsId, "bea@example.com")])], [[], 0]);
  is("nothing is emailed, and the order's place is given back", [mails - mailsBefore, open() - openBefore], [0, 0]);

  part("Deleted long before: the person may ask again");
  const now = Math.floor(Date.now() / 1000);
  redis.run(["HSET", suppressedKey(listId), print("dora@example.com"), String(now - 16 * 60)]);
  is("kept and sent", [await ask("dora@example.com"), claims().length], ["sent", 1]);
  redis.run(["HSET", suppressedKey(listId), print("dora@example.com"), String(now - 14 * 60)]);
  is("a deletion that may still be running refuses", [await ask("dora@example.com"), claims().length], ["error", 1]);

  part("A slow request counts its own time too");
  const realNow = Date.now;
  redis.run(["HSET", suppressedKey(listId), print("ella@example.com"), String(now - 15 * 60 - 30)]);
  const slow = await crossing("ella@example.com", async () => undefined);
  is("(control) a quick one is kept", slow.result, "sent");
  let calls = 0;
  redis.run(["HSET", suppressedKey(listId), print("faye@example.com"), String(Math.floor(realNow() / 1000) + 60 - 15 * 60 - 30)]);
  redis.pipeline = (async (commands: Command[]) => {
    if (commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:order-admission:"))) {
      calls += 1;
      Date.now = () => realNow() + 60_000;
    }
    return real(commands);
  }) as typeof redis.pipeline;
  is("one that took a minute is not", [await ask("faye@example.com"), calls], ["error", 1]);
  Date.now = realNow;
  redis.pipeline = real;

  part("What cannot be told is never taken for a yes");
  const before = claims().length;
  redis.run(["HSET", suppressedKey(listId), print("gail@example.com"), "yesterday"]);
  is("a print that is not a time", await ask("gail@example.com").catch((error: Error) => error.name), "UnknownReplyError");
  redis.pipeline = (async (commands: Command[]) => (keeps(commands) ? [null] : real(commands))) as typeof redis.pipeline;
  is("an answer that says nothing", await ask("hana@example.com").catch((error: Error) => error.name), "UnknownReplyError");
  redis.pipeline = real;
  is("nothing is kept by either", claims().length, before);

  part("The store is deleted, or goes to another address, while the request is on its way");
  const beforeStore = claims().length;
  const field = await erasingField(OWNER);
  is("its deletion began: refused, nothing kept", [await crossing("jill@example.com", async () => redis.run(["HSET", ERASING_KEY, field, "1"])), claims().length], [{ crossed: true, result: "error" }, beforeStore]);
  redis.run(["HDEL", ERASING_KEY, field]);
  const idKey = storeIdCommand(store.sid)[1];
  is("its id names another address by now: the same", [await crossing("kim@example.com", async () => redis.run(["SET", idKey, "moved@example.com"])), claims().length], [{ crossed: true, result: "error" }, beforeStore]);
  redis.run(["SET", idKey, OWNER]);

  part("What it costs");
  let cost = 0;
  redis.pipeline = (async (commands: Command[]) => {
    const at = redis.scriptCalls;
    const out = await real(commands);
    if (keeps(commands)) cost = commands.length + redis.scriptCalls - at;
    return out;
  }) as typeof redis.pipeline;
  redis.run(["HSET", suppressedKey(listId), print("ines@example.com"), "1"]);
  is("the dearest one is kept", await ask("ines@example.com"), "sent");
  redis.pipeline = real;
  is("nine commands", cost, 9);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
