/**
 * An offer after paying whose bank payment is still "processing" after two days (lib/upsell.ts,
 * settlePendingOffers): a follow-up to DISC-B-4.
 *
 * The five-minute job let a pending offer go after two days. A bank debit Stripe still answers "processing"
 * can clear later; once it succeeded, nothing settled it unless the buyer came back to the thanks page, so the
 * creator's confirmation email, count and affiliate commission (afterPaid) never ran for a buyer who paid.
 *
 *   - still "processing" after two days: kept on the job's list, looked at again a day later;
 *   - a success on the fifth day: settled by the job, paid once with no second charge, confirmation sent;
 *   - an offer whose payment is not processing (waiting on the buyer's bank page) is still let go after two days;
 *   - nothing is watched for more than seven days, inside the offer record's own eight;
 *   - one Stripe read that fails (an error status) past the second day is unknown, not "not processing" (rule 24):
 *     the offer stays on the list, looked at a day later, and a later success is still settled by the job; a
 *     read that keeps failing stays inside the same looks and the same seven days; an answer that was read and
 *     is about another offer is still let go.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { createHash } from "node:crypto";
import { addProduct, storeForHandle, claimHandle, ensureListId, ensureStatsId, setProductFunnel, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { readUpsell, settlePendingOffers, settleUpsells, takeUpsell, newUpsellKey } from "@/lib/upsell";
import { shownRef } from "./upsell-ref-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { COMMAND, OFFER_WATCH_LOOK_COMMANDS_MOST, OFFER_WATCH_LOOKS_MOST, OFFER_WATCH_SHARE_OF_ORDER_COMPUTE, ORDER_COMPUTE } from "./plan-cost-registry";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_upsell_settle_late_only";
process.env.RESEND_API_KEY = "re_test_upsell_journey_only";

const OWNER = "baker@example.com";
const BUYER = "buyer@example.com";
const ACCOUNT = "acct_1TestUpsell0001";
const NOW = Math.floor(Date.now() / 1000);

type Charge = { body: URLSearchParams; key: string };
const charges: Charge[] = [];
/** What the next POST /payment_intents answers. */
let nextCharge: "succeeded" | "requires_action" | "declined" | "lost" | "unsent" | "processing" | "requires_payment_method" = "succeeded";
const made: Record<string, unknown>[] = [];
const sessions: Record<string, Record<string, unknown>> = {};
const emails: string[] = [];
const stripeReads: string[] = [];
/** Payments whose GET Stripe answers with an error, as a 500 or a timeout would. */
const unreadable = new Set<string>();
/** What happens while the next read of a payment is under way, which then ends in an error. */
let during: (() => Promise<unknown>) | null = null;
/** The clock the job reads: moved forward to stand for days passing. */
const realNow = Date.now.bind(Date);
let ahead = 0;
Date.now = () => realNow() + ahead;
const DAY = 24 * 60 * 60 * 1000;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") {
    emails.push(String(init?.body ?? ""));
    return answer({ id: "email_1" });
  }
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const session = /^\/checkout\/sessions\/(cs_test_[A-Za-z0-9]+)$/.exec(path);
  if (session && method === "GET") return sessions[session[1]] ? answer(sessions[session[1]]) : answer({ error: { message: "no such checkout" } }, 404);
  if (path === "/payment_intents" && method === "POST") {
    const body = new URLSearchParams(String(init?.body));
    const key = String((init?.headers as Record<string, string>)["Idempotency-Key"] ?? "");
    charges.push({ body, key });
    if (nextCharge === "unsent") throw new TypeError("fetch failed");
    if (nextCharge === "declined") return answer({ error: { code: "card_declined", message: "Your card was declined." } }, 402);
    const pi = {
      id: `pi_Test${String(charges.length).padStart(10, "0")}`,
      object: "payment_intent",
      amount: Number(body.get("amount")),
      currency: body.get("currency"),
      status: nextCharge === "requires_action" || nextCharge === "processing" || nextCharge === "requires_payment_method" ? nextCharge : "succeeded",
      receipt_email: body.get("receipt_email"),
      created: NOW,
      metadata: Object.fromEntries([...body].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v])),
      ...(nextCharge === "requires_action" ? { next_action: { redirect_to_url: { url: "https://hooks.stripe.com/3ds/confirm" } } } : {}),
    };
    made.push(pi);
    // Charged, and the answer never reached us.
    if (nextCharge === "lost") throw new TypeError("fetch failed");
    return answer(pi);
  }
  if (path === "/payment_intents" && method === "GET") {
    return answer({ object: "list", data: url.searchParams.get("customer") === "cus_TestBuyer01" ? made : [], has_more: false });
  }
  const one = /^\/payment_intents\/(pi_[A-Za-z0-9_]+)$/.exec(path);
  if (one) {
    stripeReads.push(path);
    const first = during;
    during = null;
    if (first) {
      await first();
      return answer({ error: { message: "stand-in for a Stripe error" } }, 500);
    }
    if (unreadable.has(one[1])) return answer({ error: { message: "stand-in for a Stripe error" } }, 500);
    const found = made.find((pi) => pi.id === one[1]);
    return found ? answer(found) : answer({ error: { message: "no such payment" } }, 404);
  }
  return answer({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

/** A paid checkout of the front product, as Stripe reports it, with the browser key it carried. */
function paidCheckout(id: string, product: string, fingerprint: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    status: "complete",
    payment_status: "paid",
    created: NOW - 60,
    customer: "cus_TestBuyer01",
    currency: "usd",
    metadata: { store: "harbor", product, upsell_key: fingerprint },
    customer_details: { email: BUYER, address: { country: "US" } },
    payment_intent: { id: "pi_test_front00001", payment_method: { id: "pm_test_card0001", type: "card", customer: "cus_TestBuyer01", card: { country: "US" } } },
    ...over,
  };
}

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, ACCOUNT, true);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, tier: "creator", period: paidPeriod() });
  const add = async (title: string, price: string) => {
    const result = await addProduct(OWNER, title, "", price, null);
    if (!result.ok) throw new Error(`no product ${title}`);
    await setProductLink(OWNER, result.product.id, `https://example.com/${result.product.id}`);
    return result.product.id;
  };
  const front = await add("Sourdough Course", "49");
  const upsell = await add("Starter Kit Guide", "29");
  const downsell = await add("Starter Checklist", "15");
  const saved = await setProductFunnel(OWNER, front, {
    steps: [
      { id: "kit001", productId: upsell, priceCents: 1900, headline: "", text: "", imageFrom: null, yes: "list01", no: null },
      { id: "list01", productId: downsell, priceCents: 900, headline: "", text: "", imageFrom: null, yes: null, no: null },
    ],
  });
  is("the funnel is accepted", saved.ok, true);
  const store = (await storeForEmail(OWNER))!;
  const origin = "https://marktmorgen.com";
  const browser = newUpsellKey();
  const take = async (session: string, step: string, answer: "yes" | "no") =>
    takeUpsell({ headers: new Headers(), store, session, secret: browser.secret, origin, step: await shownRef(store, step), answer, consent: TEST_CONSENT });

  const job = () => settlePendingOffers(async (handle) => (handle === "harbor" ? store : null), Date.now() + 60_000);
  const listed = async (session: string) => (await redis.pipeline([["ZSCORE", "nl:upsell:pending", `harbor|${session}|`]]))[0];

  part("RED: a bank payment still processing after two days stays on the job's list");
  nextCharge = "processing";
  sessions.cs_test_settlelate000001 = paidCheckout("cs_test_settlelate000001", front, browser.fingerprint);
  is("checking for the buyer", (await take("cs_test_settlelate000001", "kit001", "yes")).kind, "checking");
  ahead = 2 * DAY + 60_000;
  await job();
  is("RED: still listed after the second day", (await listed("cs_test_settlelate000001")) !== null, true);
  is("looked at again a day later, not on every pass", Number(await listed("cs_test_settlelate000001")) - Date.now() > 23 * 60 * 60 * 1000, true);
  is("still pending, nothing more charged", [(await readUpsell("cs_test_settlelate000001"))?.state, charges.length], ["pending", 1]);

  part("RED: it clears on the fifth day: the job hands it over in full");
  made[0].status = "succeeded";
  const before = emails.length;
  ahead = 5 * DAY;
  const counts = await job();
  is("RED: settled by the job: paid, with no second charge", [(await readUpsell("cs_test_settlelate000001"))?.state, charges.length, counts.settled], ["paid", 1, 1]);
  is("RED: the confirmation is sent (afterPaid ran)", emails.length > before, true);
  is("and off the job's list", await listed("cs_test_settlelate000001"), null);

  part("Was RED (#4658): the thanks page's write of how it went fails on its way: the offer stays on the job's list, and the next look finishes it");
  {
    const plain = redis.pipeline.bind(redis);
    /** Runs `body` while a command that `met` names fails on its way, or is not done and answered in a way that does not say so. */
    const failing = async (met: (command: (string | number)[]) => boolean, body: () => Promise<unknown>, quietly = false) => {
      redis.pipeline = async (list: (string | number)[][]) => {
        if (list[0] && met(list[0])) {
          if (quietly) return [{ unclear: true }] as never;
          throw new Error("synthetic: the database does not answer");
        }
        return plain(list);
      };
      await body();
      redis.pipeline = plain;
    };
    /** The offers counted as orders so far, each by its own mark. */
    const counted = () => made.filter((one) => redis.run(["EXISTS", `nl:orders:seen:${createHash("sha256").update(`offer:${one.id}`).digest("hex").slice(0, 32)}`]) === 1).length;
    const standing = async (session: string) => [(await readUpsell(session))?.state, (await listed(session)) !== null];
    let n = 20;
    for (const [who, look] of [["the thanks page", (session: string) => settleUpsells(store, session)], ["the job", job]] as const) {
      for (const [ends, state] of [["succeeded", "paid"], ["canceled", "failed"], ["requires_payment_method", "failed"]] as const) {
        const waits = async () => {
          const session = `cs_test_settlelate0000${(n += 1)}`;
          ahead = 0;
          nextCharge = "processing";
          sessions[session] = paidCheckout(session, front, browser.fingerprint);
          await take(session, "kit001", "yes");
          made[made.length - 1].status = ends;
          ahead = 5 * 60_000;
          return session;
        };
        if (who === "the thanks page") {
          const plainly = await waits();
          await look(plainly);
          is(`${who}, ${ends}, written: off the list with the same look`, await standing(plainly), [state, false]);
        }
        const sent0 = state === "paid" ? 1 : 0;
        for (const quietly of [false, true]) {
          const first = await waits();
          const from = emails.length;
          const sent = sent0;
          await failing(([op, , row]) => op === "SET" && String(row).startsWith(`{"state":"${state}"`), () => look(first), quietly);
          is(`${who}, ${ends}, not written${quietly ? ", and the answer does not say so" : ""}: nothing is handed over yet, and the offer still waits on the list`, [...(await standing(first)), emails.length - from], ["pending", true, 0]);
          ahead = 3 * 60 * 60_000;
          await job();
          is("the job's next look writes it down, and hands it over", [...(await standing(first)), emails.length - from], [state, false, sent]);
        }
        const landed = await waits();
        const until = emails.length;
        redis.pipeline = async (list: (string | number)[][]) => {
          const replies = await plain(list);
          if (list[0]?.[0] === "SET" && String(list[0][2]).startsWith(`{"state":"${state}"`)) throw new Error("synthetic: the answer is lost");
          return replies;
        };
        await look(landed);
        redis.pipeline = plain;
        is(`${who}, ${ends}, written and the answer lost: it is known as such`, [(await standing(landed))[0], emails.length - until], [state, 0]);
        ahead = 3 * 60 * 60_000;
        await job();
        is("the job's next look hands it over", [...(await standing(landed)), emails.length - until], [state, false, sent0]);
        const second = await waits();
        const from = emails.length;
        await failing(([op, key]) => op === "ZREM" && key === "nl:upsell:pending", () => look(second).catch(() => undefined));
        is(`${who}, ${ends}, written, and taking it off the list fails: handed over all the same`, [...(await standing(second)), emails.length - from], [state, true, state === "paid" ? 1 : 0]);
        ahead = 3 * 60 * 60_000;
        await job();
        is("and the job's next look does nothing twice, and takes it off", [...(await standing(second)), emails.length - from], [state, false, state === "paid" ? 1 : 0]);
      }
    }
    for (const quietly of [false, true]) {
      const unsent = `cs_test_settlelate0000${(n += 1)}`;
      ahead = 0;
      nextCharge = "unsent";
      sessions[unsent] = paidCheckout(unsent, front, browser.fingerprint);
      await take(unsent, "kit001", "yes");
      ahead = 20 * 60_000;
      await failing(([op, , row]) => op === "SET" && String(row).startsWith('{"state":"failed"'), job, quietly);
      is(`a charge that never reached Stripe, let go and not written${quietly ? ", and the answer does not say so" : ""}: it still waits on the list`, await standing(unsent), ["pending", true]);
      ahead = 3 * 60 * 60_000;
      await job();
      is("the job's next look writes it down", await standing(unsent), ["failed", false]);
    }
    const bare = `cs_test_settlelate0000${(n += 1)}`;
    redis.run(["SET", `nl:upsell:${bare}`, JSON.stringify({ state: "paid", product: upsell, priceCents: 1900, customer: "cus_TestNobody1", at: Date.now() - DAY })]);
    redis.run(["ZADD", "nl:upsell:pending", Date.now() - DAY, `harbor|${bare}|`]);
    await job();
    is("paid, with no payment named, on the list: taken off it, and never turned into a failed one", await standing(bare), ["paid", false]);
    const list = (await ensureListId(OWNER))?.listId as string;
    const fresh = (await storeForEmail(OWNER))!;
    for (const [what, when, sent] of [["deleted from the store since", 60_000, 0], ["deleted in the second that they took it", 0, 0], ["deleted before, and back since", -DAY, 1]] as const) {
      const person = `cs_test_settlelate0000${(n += 1)}`;
      ahead = 0;
      nextCharge = "processing";
      sessions[person] = paidCheckout(person, front, browser.fingerprint);
      await take(person, "kit001", "yes");
      made[made.length - 1].status = "succeeded";
      redis.run(["HSET", suppressedKey(list), suppressionPrint(list, BUYER), Math.floor((Date.now() + when) / 1000)]);
      ahead = 5 * 60_000;
      const from = emails.length;
      const orders = counted();
      await settleUpsells(fresh, person);
      is("one of the month's orders all the same", counted() - orders, 1);
      is(`Was RED (#4762): the buyer was ${what}: paid, and ${sent ? "emailed" : "not emailed"}`, [...(await standing(person)), emails.length - from], ["paid", false, sent]);
    }
    {
      const person = `cs_test_settlelate0000${(n += 1)}`;
      ahead = 0;
      sessions[person] = paidCheckout(person, front, browser.fingerprint);
      await take(person, "kit001", "yes");
      made[made.length - 1].status = "succeeded";
      redis.run(["DEL", suppressedKey(list)]);
      ahead = 5 * 60_000;
      const from = emails.length;
      const orders = counted();
      redis.pipeline = async (commands: (string | number)[][]) => (commands[0]?.[1] === suppressedKey(list) ? ([{ unclear: true }] as never) : plain(commands));
      await settleUpsells(fresh, person);
      redis.pipeline = plain;
      is("whether they were deleted does not read: paid, not emailed yet, and still on the list", [...(await standing(person)), emails.length - from], ["paid", true, 0]);
      is("and one of the month's orders already", counted() - orders, 1);
      ahead = 3 * 60 * 60_000;
      await settlePendingOffers(async () => fresh, Date.now() + 60_000);
      is("the job's next look, which reads it, emails them", [...(await standing(person)), emails.length - from], ["paid", false, 1]);
      is("and counts nothing twice", counted() - orders, 1);
      for (const [when, look] of [["off the list by then, at the buyer's own visit on the third day", (one: string) => settleUpsells(fresh, one)], ["the job's last look, past the seventh day", () => settlePendingOffers(async () => fresh, Date.now() + 60_000)]] as const) {
        const late = `cs_test_settlelate0000${(n += 1)}`;
        ahead = 0;
        nextCharge = "processing";
        sessions[late] = paidCheckout(late, front, browser.fingerprint);
        await take(late, "kit001", "yes");
        made[made.length - 1].status = "succeeded";
        const visit = when.startsWith("off");
        ahead = visit ? 3 * DAY : 7 * DAY + 60 * 60_000;
        if (visit) redis.run(["ZREM", "nl:upsell:pending", `harbor|${late}|`]);
        const [before, had] = [emails.length, counted()];
        redis.pipeline = async (commands: (string | number)[][]) => (commands[0]?.[1] === suppressedKey(list) ? ([{ unclear: true }] as never) : plain(commands));
        await look(late);
        redis.pipeline = plain;
        is(`the same, ${when}: paid and counted, not emailed`, [...(await standing(late)), emails.length - before, counted() - had], ["paid", visit, 0, 1]);
        if (!visit) continue;
        ahead += 5 * 60_000;
        await settlePendingOffers(async () => fresh, Date.now() + 60_000);
        is("back on the list for the email, which the job's next look sends", [...(await standing(late)), emails.length - before, counted() - had], ["paid", false, 1, 1]);
      }
      const back = `cs_test_settlelate0000${(n += 1)}`;
      ahead = 0;
      nextCharge = "succeeded";
      sessions[back] = paidCheckout(back, front, browser.fingerprint);
      redis.run(["HSET", suppressedKey(list), suppressionPrint(list, BUYER), Math.floor((Date.now() - DAY) / 1000)]);
      const then = emails.length;
      await takeUpsell({ headers: new Headers(), store: fresh, session: back, secret: browser.secret, origin, step: await shownRef(fresh, "kit001"), answer: "yes", consent: TEST_CONSENT });
      is("(control) paid at the press, by a buyer deleted before and back since: emailed", [...(await standing(back)), emails.length - then], ["paid", false, 1]);
    }
    redis.run(["DEL", suppressedKey(list)]);
    {
      const over = `cs_test_settlelate0000${(n += 1)}`;
      ahead = 0;
      nextCharge = "requires_action";
      sessions[over] = paidCheckout(over, front, browser.fingerprint);
      await take(over, "kit001", "yes");
      const intent = made[made.length - 1];
      intent.status = "processing";
      ahead = 5 * 60_000;
      const from = emails.length;
      let met = false;
      redis.pipeline = async (commands: (string | number)[][]) => {
        if (!met && commands[0]?.[0] === "SET" && String(commands[0][2]).includes('"waiting":"processing"')) {
          met = true;
          intent.status = "succeeded";
          await settleUpsells(store, over);
        }
        return plain(commands);
      };
      await job();
      redis.pipeline = plain;
      is("the thanks page finishes it while the job writes that the bank is still at it: that is what stays, and it is back on the list", [met, ...(await standing(over)), emails.length - from], [true, "pending", true, 1]);
      ahead = 3 * 60 * 60_000;
      await job();
      is("and the job's next look has it paid again, emailed once", [...(await standing(over)), emails.length - from], ["paid", false, 1]);
    }
    for (const later of [5 * 60_000, 3 * DAY]) {
      const both = `cs_test_settlelate0000${(n += 1)}`;
      ahead = 0;
      nextCharge = "processing";
      sessions[both] = paidCheckout(both, front, browser.fingerprint);
      await take(both, "kit001", "yes");
      made[made.length - 1].status = "succeeded";
      ahead = later;
      const from = emails.length;
      during = () => settleUpsells(store, both);
      await job();
      is(`${later / 60_000} minutes on, the thanks page finishes it while the job waits on Stripe, which then fails: it is not put back on the list`, [...(await standing(both)), emails.length - from], ["paid", false, 1]);
    }
    redis.run(["DEL", "nl:upsell:pending"]);
    ahead = 0;
    nextCharge = "processing";
  }

  part("What one late look costs");
  ahead = 0;
  nextCharge = "processing";
  sessions.cs_test_settlelate000004 = paidCheckout("cs_test_settlelate000004", front, browser.fingerprint);
  await take("cs_test_settlelate000004", "kit001", "yes");
  ahead = 3 * DAY;
  const plain = redis.pipeline.bind(redis);
  let commands = 0;
  redis.pipeline = async (list: (string | number)[][]) => {
    commands += list.length;
    return plain(list);
  };
  await settlePendingOffers(storeForHandle, Date.now() + 60_000);
  redis.pipeline = plain;
  is("one late look, with the store's record read and the run's read of the list, is within its declared commands", commands <= OFFER_WATCH_LOOK_COMMANDS_MOST, true);
  const id = String(made[made.length - 1].id);
  const looksBefore = stripeReads.filter((path) => path.endsWith(id)).length;
  for (ahead = 3 * DAY; ahead <= 8 * DAY; ahead += 60 * 60 * 1000) await job();
  const looks = stripeReads.filter((path) => path.endsWith(id)).length - looksBefore + 1;
  is("still processing all week: looked at no more than its declared number of times after the second day", looks <= OFFER_WATCH_LOOKS_MOST, true);
  is("and let go by the eighth day", await listed("cs_test_settlelate000004"), null);
  // A result written down costs what it did before (#4658), in another order, and one read more for one paid (#4762). One never written is looked at as a payment
  // still waiting is, at every look of its watch: nothing that follows a payment is done for it. So is one paid, after its
  // first look, while whether its buyer was deleted does not read.
  const contacts = (await ensureListId(OWNER))?.listId as string;
  for (const [n, ends, how, most] of [["91", "canceled", "written", [8, 1]], ["92", "canceled", "never written", [7]], ["93", "succeeded", "written", [18, 1]], ["94", "succeeded", "never written", [7]], ["95", "succeeded", "the deletion never read", [14, ...Array<number>(19).fill(7)]]] as const) {
    const looked = `cs_test_settlelate0000${n}`;
    ahead = 0;
    sessions[looked] = paidCheckout(looked, front, browser.fingerprint);
    await take(looked, "kit001", "yes");
    made[made.length - 1].status = ends;
    ahead = 5 * 60_000;
    const bills: number[] = [];
    for (let i = 0; i < 20 && (i < 2 || (await listed(looked)) !== null); i += 1) {
      bills.push(0);
      redis.pipeline = async (list: (string | number)[][]) => {
        bills[i] += list.length;
        if (how === "never written" && list[0]?.[0] === "SET" && /^\{"state":"(failed|paid)"/.test(String(list[0][2]))) throw new Error("synthetic: the database does not answer");
        if (how === "the deletion never read" && list[0]?.[1] === suppressedKey(contacts)) throw new Error("synthetic: the database does not answer");
        return plain(list);
      };
      await settlePendingOffers(storeForHandle, Date.now() + 60_000);
      redis.pipeline = plain;
      if (how !== "written") ahead = Number(await listed(looked)) - realNow() + 61_000;
      else ahead += 3 * 60 * 60_000;
    }
    is(`${ends}, ${how}: ${bills.join(", ")} commands`, [bills.every((bill, i) => bill <= (most[i] ?? most[0])), how === "written" || (bills.length > 5 && bills.length <= OFFER_WATCH_LOOKS_MOST)], [true, true]);
    redis.run(["DEL", "nl:upsell:pending"]);
  }

  part("RED: every look at one waiting offer, from its first minute to its last day, inside a declared cost");
  ahead = 0;
  nextCharge = "processing";
  sessions.cs_test_settlelate000005 = paidCheckout("cs_test_settlelate000005", front, browser.fingerprint);
  const plainTake = redis.pipeline.bind(redis);
  let taking = 0;
  redis.pipeline = async (list: (string | number)[][]) => {
    taking += list.length;
    return plainTake(list);
  };
  is("taken: checking", (await take("cs_test_settlelate000005", "kit001", "yes")).kind, "checking");
  redis.pipeline = plainTake;
  const watched = String(made[made.length - 1].id);
  const lookedAt = () => stripeReads.filter((path) => path.endsWith(watched)).length;
  let watchCommands = 0;
  for (ahead = 60_000; ahead <= 8 * DAY; ahead += 5 * 60_000) {
    const seen = lookedAt();
    let run = 0;
    redis.pipeline = async (list: (string | number)[][]) => {
      run += list.length;
      return plainTake(list);
    };
    await job();
    redis.pipeline = plainTake;
    if (lookedAt() > seen) watchCommands += run;
  }
  const watchLooks = lookedAt();
  is("let go by the eighth day", await listed("cs_test_settlelate000005"), null);
  is("RED: looked at no more than its declared number of times in all", [watchLooks, watchLooks <= OFFER_WATCH_LOOKS_MOST], [watchLooks, true]);
  is("RED: its looks' commands within the declared figure", watchCommands <= OFFER_WATCH_LOOKS_MOST * OFFER_WATCH_LOOK_COMMANDS_MOST, true);
  is(
    "every look of one offer inside its declared share of an order's compute",
    OFFER_WATCH_LOOKS_MOST * OFFER_WATCH_LOOK_COMMANDS_MOST * COMMAND <= OFFER_WATCH_SHARE_OF_ORDER_COMPUTE * ORDER_COMPUTE,
    true,
  );
  is(
    "and the offer's own answer fits in what is left of an order's compute",
    taking * COMMAND <= (1 - OFFER_WATCH_SHARE_OF_ORDER_COMPUTE) * ORDER_COMPUTE,
    true,
  );

  part("Not processing: an offer waiting on the buyer's bank page is still let go after two days");
  ahead = 0;
  nextCharge = "requires_action";
  sessions.cs_test_settlelate000002 = paidCheckout("cs_test_settlelate000002", front, browser.fingerprint);
  is("sent to confirm", (await take("cs_test_settlelate000002", "kit001", "yes")).kind, "confirm");
  ahead = 2 * DAY + 60_000;
  await job();
  is("off the list after two days", await listed("cs_test_settlelate000002"), null);

  part("Nothing is watched for more than seven days");
  ahead = 0;
  nextCharge = "processing";
  sessions.cs_test_settlelate000003 = paidCheckout("cs_test_settlelate000003", front, browser.fingerprint);
  is("checking", (await take("cs_test_settlelate000003", "kit001", "yes")).kind, "checking");
  ahead = 7 * DAY + 60_000;
  await job();
  is("still processing after the seventh day: let go", await listed("cs_test_settlelate000003"), null);

  part("RED: one Stripe read that fails past the second day does not end the watch of a payment still processing");
  ahead = 0;
  nextCharge = "processing";
  sessions.cs_test_settlelate000006 = paidCheckout("cs_test_settlelate000006", front, browser.fingerprint);
  is("checking for the buyer", (await take("cs_test_settlelate000006", "kit001", "yes")).kind, "checking");
  const late = made[made.length - 1];
  for (ahead = 60_000; ahead <= 2 * DAY; ahead += 30 * 60_000) await job();
  is("still listed, still processing, through the second day", [(await listed("cs_test_settlelate000006")) !== null, late.status], [true, "processing"]);
  unreadable.add(String(late.id));
  ahead = 2 * DAY + 2 * 60_000;
  const readsBefore = stripeReads.filter((path) => path.endsWith(String(late.id))).length;
  await job();
  is("the job did ask Stripe, and was not answered", stripeReads.filter((path) => path.endsWith(String(late.id))).length, readsBefore + 1);
  is("RED: still listed after an unread Stripe answer", (await listed("cs_test_settlelate000006")) !== null, true);
  is("looked at again a day later, not on every pass", Number(await listed("cs_test_settlelate000006")) - Date.now() > 23 * 60 * 60 * 1000, true);
  is("still pending, still checking, nothing more charged", [(await readUpsell("cs_test_settlelate000006"))?.state, (await readUpsell("cs_test_settlelate000006"))?.waiting, charges.length], ["pending", "processing", charges.length]);
  unreadable.delete(String(late.id));
  late.status = "succeeded";
  const mailed = emails.length;
  const charged = charges.length;
  ahead = 4 * DAY;
  const settledLate = await job();
  is("RED: the late success is settled by the job: paid, with no second charge", [(await readUpsell("cs_test_settlelate000006"))?.state, charges.length, settledLate.settled], ["paid", charged, 1]);
  is("RED: the confirmation is sent (afterPaid ran)", emails.length > mailed, true);
  is("and off the job's list", await listed("cs_test_settlelate000006"), null);

  part("A Stripe read that keeps failing: the same daily looks, still let go by the eighth day");
  ahead = 0;
  nextCharge = "processing";
  sessions.cs_test_settlelate000007 = paidCheckout("cs_test_settlelate000007", front, browser.fingerprint);
  await take("cs_test_settlelate000007", "kit001", "yes");
  const down = String(made[made.length - 1].id);
  unreadable.add(down);
  for (ahead = 60_000; ahead <= 6 * DAY + 12 * 60 * 60 * 1000; ahead += 30 * 60_000) await job();
  is("still listed on its sixth day, left pending: never marked paid or failed on an unknown", [(await listed("cs_test_settlelate000007")) !== null, (await readUpsell("cs_test_settlelate000007"))?.state], [true, "pending"]);
  for (; ahead <= 9 * DAY; ahead += 30 * 60_000) await job();
  const downLooks = stripeReads.filter((path) => path.endsWith(down)).length;
  is("looked at no more than its declared number of times in all", [downLooks, downLooks <= OFFER_WATCH_LOOKS_MOST], [downLooks, true]);
  is("let go once its seven days are over", await listed("cs_test_settlelate000007"), null);
  unreadable.delete(down);

  part("RED: an offer waiting on the buyer's bank page whose read fails on the second day is not let go on the unknown");
  ahead = 0;
  nextCharge = "requires_action";
  sessions.cs_test_settlelate000008 = paidCheckout("cs_test_settlelate000008", front, browser.fingerprint);
  is("sent to confirm", (await take("cs_test_settlelate000008", "kit001", "yes")).kind, "confirm");
  const asked = String(made[made.length - 1].id);
  unreadable.add(asked);
  ahead = 2 * DAY + 2 * 60_000;
  await job();
  is("RED: still listed after an unread Stripe answer", (await listed("cs_test_settlelate000008")) !== null, true);
  unreadable.delete(asked);
  ahead = 3 * DAY + 5 * 60_000;
  await job();
  is("read again, still waiting on the buyer: let go", await listed("cs_test_settlelate000008"), null);

  part("An answer that was read and is about another offer is still let go after two days");
  ahead = 0;
  nextCharge = "processing";
  sessions.cs_test_settlelate000009 = paidCheckout("cs_test_settlelate000009", front, browser.fingerprint);
  await take("cs_test_settlelate000009", "kit001", "yes");
  const other = made[made.length - 1];
  other.metadata = { ...(other.metadata as Record<string, string>), step: "other1" };
  ahead = 2 * DAY + 2 * 60_000;
  await job();
  is("off the list: read, and not about this offer", await listed("cs_test_settlelate000009"), null);

  done();
}

void main();
