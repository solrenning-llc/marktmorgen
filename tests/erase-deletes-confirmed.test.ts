/**
 * A deletion goes on only when what it leans on is known written or gone. The mark that keeps a deleted person from
 * being put back is confirmed before anything of them is deleted (#3946), and a deleted store's webhooks are said gone
 * only when each delete answered, with the log, the only way to the messages about buyers, deleted last (#4679).
 * Synthetic store and person, on the in-memory Redis.
 */
import { erasePerson } from "@/lib/person-erasure";
import { forgetStoreWebhooks } from "@/lib/webhooks";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { importContacts } from "@/lib/contacts";
import { claimHandle, ensureListId, ensureStatsId, ensureStoreId, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

globalThis.fetch = (async () => Response.json({ data: [], has_more: false })) as typeof fetch;

type Command = (string | number)[];
const real = redis.pipeline.bind(redis);
const OWNER = "owner@example.com";
const STATS = "st_erase_deletes";
const down = () => {
  throw new Error("the database did not answer (synthetic)");
};

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStoreId(OWNER);
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_EraseReads1", subscriptionId: "sub_EraseReads1", active: true, period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const listId = store.listId as string;
  const listed = (email: string) => redis.run(["HEXISTS", `nl:store:leads:${listId}`, email]);
  const marked = (email: string) => redis.run(["HEXISTS", suppressedKey(listId), suppressionPrint(listId, email)]);

  part("The mark that keeps a deleted person out, not known written: nothing is deleted");
  const answers: [string, () => unknown][] = [["no answer in it", () => []], ["nothing", () => [null]], ["a word", () => ["OK"]], ["the count as text", () => ["1"]], ["two", () => [2]], ["one more", () => [1, 1]], ["a failure", down]];
  let n = 0;
  for (const [name, answer] of answers) {
    n += 1;
    const email = `person${n}@example.com`;
    await importContacts(listId, [email], store);
    let after = 0;
    let asked = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:erased-print:v1"))) {
        asked = true;
        return answer();
      }
      if (asked) after += 1;
      return real(commands);
    }) as typeof redis.pipeline;
    const said = await erasePerson(store, email, { kind: "person" });
    redis.pipeline = real;
    is(`${name}: it says it could not, and touches nothing`, [said, asked, after, listed(email), marked(email)], [{ ok: false, reason: "unavailable" }, true, 0, 1, 0]);
    is("asked again, it deletes them", [(await erasePerson(store, email, { kind: "person" })).ok, listed(email), marked(email)], [true, 0, 1]);
  }
  is("somebody marked before is deleted too", (await erasePerson(store, "person1@example.com", { kind: "person" })).ok, true);

  part("The mark written again as the row goes, not known written: the row stays, and the deletion is not done");
  for (const [name, answer] of [["nothing", null], ["a word", "OK"], ["two", 2]] as [string, unknown][]) {
    n += 1;
    const email = `person${n}@example.com`;
    await importContacts(listId, [email], store);
    let marks = 0;
    redis.pipeline = (async (commands: Command[]) => {
      const mark = commands.findIndex((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:erased-print:v1"));
      if (mark < 0 || (marks += 1) === 1) return real(commands);
      const replies = await real(commands.filter((_, i) => i !== mark));
      return [...replies.slice(0, mark), answer, ...replies.slice(mark)];
    }) as typeof redis.pipeline;
    const said = await erasePerson(store, email, { kind: "person" }).then((r) => r.ok, () => false);
    redis.pipeline = real;
    is(`${name}: not done, the row still there`, [said, marks > 1, listed(email)], [false, true, 1]);
    is("asked again, it deletes them", [(await erasePerson(store, email, { kind: "person" })).ok, listed(email), marked(email)], [true, 0, 1]);
  }

  part("A yes given meanwhile took the first mark away: it is written anew as the row goes, and the deletion is done");
  {
    const email = "again@example.com";
    await importContacts(listId, [email], store);
    let marks = 0;
    redis.pipeline = (async (commands: Command[]) => {
      if (commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:erased-print:v1")) && (marks += 1) === 2) redis.run(["HDEL", suppressedKey(listId), suppressionPrint(listId, email)]);
      return real(commands);
    }) as typeof redis.pipeline;
    const said = await erasePerson(store, email, { kind: "person" });
    redis.pipeline = real;
    is("done, with no row and with the mark", [said.ok, marks, listed(email), marked(email)], [true, 2, 0, 1]);
  }

  part("A deleted store's webhooks: said gone only when every delete answered");
  const ids = ["a", "b"].map((letter) => `dlv_${letter.repeat(24)}`);
  const keys = [...ids.map((id) => `nl:hooks:d:${id}`), `nl:hooks:cfg:${STATS}`, `nl:hooks:log:${STATS}`];
  const seed = () => {
    redis.pipeline = real;
    for (const id of ids) {
      redis.run(["SET", `nl:hooks:d:${id}`, JSON.stringify({ id, statsId: STATS, body: '{"email":"buyer@example.com"}' })]);
      redis.run(["ZADD", "nl:hooks:q", 1, `${STATS}|${id}`]);
    }
    redis.run(["DEL", `nl:hooks:log:${STATS}`]);
    redis.run(["LPUSH", `nl:hooks:log:${STATS}`, ...ids]);
    redis.run(["SET", `nl:hooks:cfg:${STATS}`, JSON.stringify({ endpoints: [] })]);
  };
  const left = () => keys.filter((key) => redis.run(["EXISTS", key]) === 1).length + ids.filter((id) => redis.run(["ZSCORE", "nl:hooks:q", `${STATS}|${id}`]) !== null).length;
  const forget = () => forgetStoreWebhooks(STATS).then(() => "gone", (error: Error) => error.name);
  const deletes = (commands: Command[]) => commands.some((c) => c[0] === "DEL");
  for (const [name, answer] of [["no answers", () => []], ["one answer short", (c: Command[]) => c.slice(1).map(() => 1)], ["a delete answered with a word", (c: Command[]) => c.map((_, i) => (i ? 1 : "OK"))], ["a delete of two for one key", (c: Command[]) => c.map((_, i) => (i ? 1 : 2))]] as [string, (c: Command[]) => unknown[]][]) {
    seed();
    redis.pipeline = (async (commands: Command[]) => (deletes(commands) ? answer(commands) : real(commands))) as typeof redis.pipeline;
    is(`${name}: not said gone`, [await forget(), left()], ["UnknownReplyError", 6]);
    redis.pipeline = real;
    is("and the next try takes it all", [await forget(), left()], ["gone", 0]);
  }

  part("Stopped after any number of its deletes: the next try finds what is left");
  for (let at = 0; ; at += 1) {
    seed();
    let made = 0;
    let stopped = false;
    redis.pipeline = (async (commands: Command[]) => {
      if (!deletes(commands)) return real(commands);
      const out: unknown[] = [];
      for (const command of commands) {
        if (made === at) {
          stopped = true;
          return down();
        }
        made += 1;
        out.push(...(await real([command])));
      }
      return out;
    }) as typeof redis.pipeline;
    const first = await forget();
    redis.pipeline = real;
    if (!stopped) {
      is(`(control) ${at} deletes in all`, [first, left(), at > 6], ["gone", 0, true]);
      break;
    }
    const second = await forget();
    if (first !== "Error" || second !== "gone" || left() !== 0) is(`stopped after ${at}`, [first, second, left()], ["Error", "gone", 0]);
  }

  part("The closing walk's own way is given every delete at once, the log last");
  seed();
  const given: Command[][] = [];
  await forgetStoreWebhooks(STATS, async (commands) => {
    given.push(commands);
    return [];
  });
  is("one request, ending with the log", [given.length, given[0].at(-1)], [1, ["DEL", `nl:hooks:log:${STATS}`]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
