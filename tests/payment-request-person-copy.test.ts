/**
 * The copy of a person's data holds every payment request the store keeps for them (lib/person-copy.ts). It was read
 * from the store's newest requests, as many as the plan now keeps, twenty once it ended: an older one, still kept and
 * still deleted with the person, was missing from their copy. Synthetic data only.
 */
import { NON_PAYING_REQUEST_LIMITS, readDraft } from "@/lib/payment-request-rules";
import { createRequest, forgetRequestsPerson } from "@/lib/payment-request-store";
import { COPIERS } from "@/lib/person-copy";
import { type Store, claimHandle, ensureStatsId, ensureStoreId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const OWNER = "requests-copy@example.test";
const ANA = "ana-client@example.test";
globalThis.fetch = (async () => { throw new Error("no provider in this test"); }) as typeof fetch;

async function ask(store: Store, email: string, words: string, at: number): Promise<void> {
  const read = readDraft({ email, name: "Ana", lines: [{ text: words, quantity: 1, amount: "20" }], note: "", dueDate: "", autoReminders: 0, consent: true }, "usd", at);
  if (!read.ok) throw new Error("fixture: draft");
  const made = await createRequest(store, read.draft, at);
  if (!made.ok) throw new Error(`fixture: ${made.message}`);
}

async function main() {
  await claimHandle(OWNER, "requests-copy", "Synthetic store", "");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestReqCopy", true);
  await setSubscription(OWNER, { customerId: "cus_requestscopy1", subscriptionId: "sub_requestscopy1", active: true, tier: "pro", period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  const now = Date.now();
  await ask(store, ANA, "Hers, the oldest", now - 60_000);
  const kept = Math.max(20, NON_PAYING_REQUEST_LIMITS.ended.kept);
  for (let i = 0; i < kept; i += 1) await ask(store, `someone${i}@example.test`, `Another ${i}`, now - 50_000 + i);
  await setSubscription(OWNER, { customerId: "cus_requestscopy1", subscriptionId: "sub_requestscopy1", active: false, tier: "pro", period: paidPeriod() });
  const ended = (await storeForEmail(OWNER))!;
  const copy = async (of: Store, email: string) => {
    const rows = (await COPIERS["lib/payment-request-store.ts"]!({ store: of, statsId: of.statsId, sid: of.sid, email } as never)) as { lines: { text: string }[] }[];
    return rows.map((row) => row.lines[0].text);
  };

  part("A store that keeps fewer requests now");
  is("a paying store's copy holds her request", await copy(store, ANA), ["Hers, the oldest"]);
  is("so does one whose plan ended, with twenty newer ones", await copy(ended, ANA), ["Hers, the oldest"]);
  is("written another way, it is the same address", await copy(ended, " Ana-Client@Example.test "), ["Hers, the oldest"]);
  is("and nobody else's is in it", (await copy(ended, "someone3@example.test")), ["Another 3"]);
  is("somebody who was asked for nothing has nothing", await copy(ended, "nobody@example.test"), []);

  part("What does not read");
  const plain = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => commands[0]?.[0] === "SMEMBERS" ? ["OK"] : plain(commands as never)) as never;
  const said = console.error;
  console.error = () => {};
  is("stops the copy, never an empty one", await copy(store, ANA).then(() => "answered", () => "threw"), "threw");
  console.error = said;
  redis.pipeline = plain;

  part("The deletion takes the same ones");
  is("one", await forgetRequestsPerson(store.sid!, ANA), 1);
  is("and the copy is empty after it", await copy(store, ANA), []);
  done();
}
void main();
