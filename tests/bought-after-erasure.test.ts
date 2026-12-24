/**
 * Somebody deleted from a store who came back and bought again is named on what they bought since (issue #6018).
 *
 * A deletion leaves a one-way print of the address in the store's list for good. The creator's booking calendar
 * (lib/calendar-sync.ts, withoutErasedBookers and KEEP_COPY) and the benefits owed (lib/tier-benefits.ts, benefitsDue
 * and BENEFIT_MARK) left out anybody with a print, whenever it was: a call booked and paid after the deletion said "A
 * buyer whose details were deleted", so the creator did not know who they were meeting, and a paying member's benefits
 * were never listed. The print's second is now read against the purchase's, and where a copy or a mark is written, the
 * print must still be the one that was read.
 *
 * The real feed route and the real benefit doors, a synthetic store and people, the stand-in Redis.
 */
import { GET as feedRoute } from "@/app/api/store/calendar/[token]/route";
import { newFeedToken } from "@/lib/calendar-sync";
import { personKey } from "@/lib/person-key";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { cameBackSince, deletedAt, suppressCommand, suppressedKey, suppressionPrint } from "@/lib/suppression";
import { addBenefit, benefitsDue, giveBenefit } from "@/lib/tier-benefits";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_bought_after_erasure_only";
const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const DELETED = NOW - 10 * DAY;
const owner = "cameback@example.com";
const ANN = "ann.again@example.com";
const BO = "bo.booker@example.com";

let sessions: unknown[] = [];
let subscriptions: unknown[] = [];
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input);
  const data = url.includes("/checkout/sessions?") ? sessions : url.includes("/subscriptions?") ? subscriptions : [];
  return new Response(JSON.stringify({ object: "list", data, has_more: false }), { status: 200 });
}) as typeof fetch;

const call = (email: string, name: string, i: number, created: unknown, charged?: unknown) => ({
  id: `cs_test_backcall${String(i).padStart(6, "0")}`, object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment",
  created, amount_total: 5000, currency: "usd", customer_details: { email, name },
  metadata: { store: "camebackstore", kind: "call", product: "nolisting", start: String((NOW + (i + 1) * DAY) * 1000), end: String((NOW + (i + 1) * DAY + 1800) * 1000) },
  payment_intent: { id: `pi_backcall${i}`, status: "succeeded", latest_charge: { refunded: false, amount_refunded: 0, ...(charged === undefined ? {} : { created: charged }) } },
});
const membership = (id: string, email: string, start: number, product: string) => ({
  id, status: "active", start_date: start, billing_cycle_anchor: start, trial_end: null, metadata: { store: "camebackstore", product },
  customer: { id: `cus_${id.slice(4)}`, email },
  items: { data: [{ price: { unit_amount: 1000, currency: "usd", metadata: {}, recurring: { interval: "month", interval_count: 1 } }, current_period_end: NOW + 10 * DAY }] },
});

async function shop(): Promise<Store> {
  redis.clear();
  await claimHandle(owner, "camebackstore", "Came Back Store", "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  await setStripeAccount(owner, "acct_1CameBackxxxxxx", true);
  await setSubscription(owner, { customerId: "cus_CameBack00001", subscriptionId: "sub_CameBack00001", active: true, period: { ...paidPeriod() } });
  return (await storeForEmail(owner))!;
}

/** Runs `then` once, right after the look among the store's deleted people and before anything else is sent. */
async function rightAfterTheLook<T>(store: Store, then: () => Promise<unknown>, work: () => Promise<T>): Promise<T> {
  const real = redis.pipeline;
  let ran = false;
  redis.pipeline = (async (batch: (string | number)[][]) => {
    const answer = await real(batch);
    if (!ran && batch.some((c) => c[0] === "HMGET" && c[1] === suppressedKey(store.listId as string))) {
      ran = true;
      await then();
    }
    return answer;
  }) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = real;
    is("the deletion ran between the look and the write", ran, true);
  }
}

async function main(): Promise<void> {
  part("The print read against a purchase's second");
  is("bought before, in the same second or the next: still left out", [NOW - 1, NOW, NOW + 1].map((s) => cameBackSince(String(NOW), s)), [false, false, false]);
  is("bought two seconds after: a new purchase", cameBackSince(String(NOW), NOW + 2), true);
  is("a purchase or a print that does not read: left out", [cameBackSince(String(NOW), null), cameBackSince(String(NOW), undefined), cameBackSince(String(NOW), Number.POSITIVE_INFINITY), cameBackSince("yes", NOW), cameBackSince("", NOW), cameBackSince("-5", NOW)], Array(6).fill(false));

  part("The booking calendar's real address");
  {
    const store = await shop();
    const url = (await newFeedToken(store)).subscribeUrl ?? "";
    const token = url.slice(url.lastIndexOf("/") + 1);
    const copyKey = `nl:cal:out:${store.statsId}`;
    const again = () => redis.run(["DEL", copyKey, ...redis.keys().filter((k) => k.startsWith("nl:cal:pace:") || k.startsWith("nl:cal:builds:"))]);
    const ask = async () => {
      const response = await feedRoute(new Request(url), { params: Promise.resolve({ token }) });
      return { status: response.status, text: await response.text(), copy: String(redis.run(["GET", copyKey]) ?? "") };
    };
    const names = (text: string) => ["Ann Before", "Ann After", "Bo Booker"].filter((name) => text.includes(name));
    await redis.pipeline([suppressCommand(store.listId as string, ANN, DELETED)]);
    sessions = [call(ANN, "Ann Before", 1, DELETED - DAY), call(ANN, "Ann After", 2, DELETED + DAY), call(BO, "Bo Booker", 3, NOW - DAY)];
    const first = await ask();
    is("the call bought since the deletion is named, the one before it is not", [first.status, names(first.text)], [200, ["Ann After", "Bo Booker"]]);
    is("the one before says why", first.text.includes("A buyer whose details were deleted"), true);
    is("and the file is kept so", names(first.copy), ["Ann After", "Bo Booker"]);

    for (const [label, created] of [["no second on the checkout", undefined], ["a second that does not read", "soon"]] as const) {
      again();
      sessions = [call(ANN, "Ann After", 2, created)];
      is(`${label}: not named`, names((await ask()).text), []);
    }

    // The checkout page was open when they deleted their details, and they paid on it afterward.
    for (const [label, created, charged, named] of [
      ["opened before the deletion and paid after it", DELETED - 600, DELETED + 600, true],
      ["opened and paid before it", DELETED - 600, DELETED - 300, false],
      ["paid at a second that does not read, opened before it", DELETED - 600, "soon", false],
      ["paid at a second that does not read, opened after it", DELETED + 600, "soon", true],
    ] as const) {
      again();
      sessions = [call(ANN, "Ann After", 2, created, charged)];
      is(`${label}: ${named ? "named" : "not named"}`, names((await ask()).text), named ? ["Ann After"] : []);
    }

    sessions = [call(ANN, "Ann After", 2, DELETED + DAY), call(BO, "Bo Booker", 3, NOW - DAY)];
    for (const [label, who] of [["the one who came back, deleted again", ANN], ["somebody never deleted before", BO]] as const) {
      again();
      const raced = await rightAfterTheLook(store, () => redis.pipeline([suppressCommand(store.listId as string, who, NOW)]), ask);
      is(`${label} while the file is made: nothing answered or kept`, [raced.status, names(raced.text), raced.copy], [503, [], ""]);
      redis.run(["HDEL", suppressedKey(store.listId as string), suppressionPrint(store.listId as string, who)]);
      await redis.pipeline([suppressCommand(store.listId as string, ANN, DELETED)]);
    }
  }

  part("What a member who came back is owed");
  {
    await shop();
    const basic = await addProduct(owner, "Basic", "", "10", { interval: "month", trialDays: 0, payments: 0 });
    if (!basic.ok) throw new Error("no product");
    const fresh = (await storeForEmail(owner))!;
    const made = await addBenefit(fresh, { product: basic.product.id, text: "A signed print", cadence: "once" }, (DELETED - 30 * DAY) * 1000);
    if (!made.ok) throw new Error("no benefit");
    await redis.pipeline([suppressCommand(fresh.listId as string, ANN, DELETED)]);
    subscriptions = [membership("sub_annbefore001", ANN, DELETED - DAY, basic.product.id), membership("sub_annafter0001", ANN, DELETED + DAY, basic.product.id), membership("sub_bobooker0001", BO, DELETED - DAY, basic.product.id)];
    const owed = async () => {
      const due = await benefitsDue(fresh);
      return due.state === "ok" ? due.rows.map((r) => `${r.sub}${r.given ? " given" : ""}`).sort() : due.state;
    };
    is("the membership started since is listed, the one before is not", await owed(), ["sub_annafter0001", "sub_bobooker0001"]);
    const give = (sub: string) => giveBenefit(fresh, "team@example.com", made.benefit.id, [{ sub, period: "once" }]);
    const marks = () => Number(redis.run(["HLEN", `nl:tben:given:${fresh.statsId}:${personKey(fresh.statsId as string, ANN)}`]) ?? 0);
    const refused = await rightAfterTheLook(fresh, () => redis.pipeline([suppressCommand(fresh.listId as string, ANN, NOW)]), () => give("sub_annafter0001"));
    is("deleted again while it is being marked: not owed, nothing written", [refused, marks()], [{ ok: true, given: 0, already: 0, notOwed: 1, unknown: 0 }, 0]);
    await redis.pipeline([suppressCommand(fresh.listId as string, ANN, DELETED)]);
    is("marked, once they are still the member who came back", [await give("sub_annafter0001"), marks()], [{ ok: true, given: 1, already: 0, notOwed: 0, unknown: 0 }, 1]);
    is("and it shows", await owed(), ["sub_annafter0001 given", "sub_bobooker0001"]);
    is("the membership from before the deletion cannot be marked", await give("sub_annbefore001"), { ok: true, given: 0, already: 0, notOwed: 1, unknown: 0 });
  }

  part("When each was deleted, read whole or not at all");
  {
    const store = await shop();
    await redis.pipeline([suppressCommand(store.listId as string, ANN, DELETED)]);
    is("only who was deleted, with their second", [...(await deletedAt(store.listId, [BO, ANN]))], [[ANN, String(DELETED)]]);
    is("a store with no list has deleted nobody", (await deletedAt(null, [ANN])).size, 0);
    const real = redis.pipeline;
    for (const reply of [[], ["x"], [[null]], ["1", "2"]]) {
      redis.pipeline = (async () => reply) as typeof redis.pipeline;
      is(`answered ${JSON.stringify(reply)}: unknown, never "nobody"`, await deletedAt(store.listId, [ANN, BO]).then(() => "read", () => "unknown"), "unknown");
    }
    redis.pipeline = real;
  }
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
