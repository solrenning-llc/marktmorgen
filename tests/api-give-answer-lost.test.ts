/**
 * A creator's tool gives a product through the API and asks for the email that says so. When the database wrote the
 * gift and its answer was lost, the request failed; made again, it found the product given and sent no email, however
 * many times (#4035).
 *
 * The real route, with a real key and the in-memory Redis. Synthetic: no email leaves the test.
 */
import { POST as postAccess } from "@/app/api/v1/access/route";
import { makeKey } from "@/lib/api-keys";
import { GRANT_UNLESS_ERASED, importedFor, importedKey } from "@/lib/imported-purchases";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

const OWNER = "owner@giveread.example";
const mail = installSesMailFixture();

async function main(): Promise<void> {
  redis.clear();
  mail.configure();
  await claimHandle(OWNER, "giveread", "Give Read", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_GiveRead0001", subscriptionId: "sub_GiveRead0001", active: true, period: paidPeriod() });
  const guide = await addProduct(OWNER, "The Guide", "", "12", null);
  if (!guide.ok) throw new Error("no product");
  await setProductLink(OWNER, guide.product.id, "https://example.com/guide");
  const store = (await storeForEmail(OWNER))!;
  const writer = await makeKey(store.sid!, "Zapier", Date.now(), true);
  if (!writer.ok) throw new Error("no key");
  const give = async (email: string) => {
    const response = await postAccess(new Request("https://marktmorgen.com/api/v1/access", {
      method: "POST",
      headers: { Authorization: `Bearer ${writer.key}`, "Content-Type": "application/json" },
      body: JSON.stringify({ email, product: guide.product.id, notify: true }),
    }));
    const json = (await response.json()) as { error?: string; data?: { status: string; emailed: boolean } };
    return [response.status, json.error ?? json.data?.status, json.data?.emailed ?? null, mail.sent.filter((one) => one.to.includes(email)).length];
  };
  const given = async (email: string) => (await importedFor((await storeForEmail(OWNER))!, email)).length;
  const real = redis.pipeline.bind(redis);
  /** The gift's own write fails, once it is done or before; `then` runs after it, for what happens meanwhile. */
  const losing = async (email: string, written: boolean, then: () => void = () => {}) => {
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[1] !== GRANT_UNLESS_ERASED) return real(commands);
      if (written) await real(commands);
      redis.pipeline = real;
      then();
      throw new Error("synthetic");
    }) as typeof redis.pipeline;
    const answer = await give(email);
    redis.pipeline = real;
    return answer;
  };

  const unread = (email: string) => () => {
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[1] === importedKey(store.statsId!, email)) throw new Error("synthetic");
      return real(commands);
    }) as typeof redis.pipeline;
  };

  part("the store's first gift is written, and neither its answer nor a reading comes");
  is("the request fails, and the buyer's page does not look for it yet", [await losing("first@example.com", true, unread("first@example.com")), await given("first@example.com")], [[503, "unavailable", null, 0], 0]);
  is("asked again: already given, and the buyer has it", [await give("first@example.com"), await given("first@example.com")], [[200, "already", false, 0], 1]);

  part("the gift is written and its answer lost");
  is("it is said as given, and the email goes", [await losing("ada@example.com", true), await given("ada@example.com")], [[200, "given", true, 1], 1]);
  is("asked again: already given, no second email", await give("ada@example.com"), [200, "already", false, 1]);

  part("the gift is not written");
  is("the request fails, with no email", [await losing("bea@example.com", false), await given("bea@example.com")], [[503, "unavailable", null, 0], 0]);
  is("asked again: given, with its email", await give("bea@example.com"), [200, "given", true, 1]);

  part("what is there now is not this gift");
  const row = (job: string, at: number, product = guide.product.id) => () => void redis.run(["HSET", importedKey(store.statsId!, "cal@example.com"), product, JSON.stringify({ at, job, items: null })]);
  const clock = Date.now;
  const now = Math.floor(clock() / 1000);
  Date.now = () => now * 1000;
  const mine = `api:${writer.made.id}`;
  for (const [name, job, at, product] of [["another key's", "api:another", now, guide.product.id], ["an older one of this key", mine, now - 60, guide.product.id], ["another product's", mine, now, "abcdefghij"]] as const) {
    redis.run(["DEL", importedKey(store.statsId!, "cal@example.com")]);
    is(`${name}: the request fails, with no email`, await losing("cal@example.com", false, row(job, at, product)), [503, "unavailable", null, 0]);
  }

  // Each look at the clock is a second later than the one before.
  let looks = 0;
  Date.now = () => (now + looks++) * 1000;
  is("the second turns while it is written: it is still this gift", await losing("eve@example.com", true), [200, "given", true, 1]);
  Date.now = clock;

  part("whether it is there cannot be read either");
  is("the request fails, as before", await losing("dee@example.com", true, unread("dee@example.com")), [503, "unavailable", null, 0]);
  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
