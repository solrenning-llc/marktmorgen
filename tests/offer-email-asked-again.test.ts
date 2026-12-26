/**
 * The email of an offer taken after paying, refused the first time (#6030; lib/upsell.ts, mailAgain).
 *
 * confirmOffer let its mark go "for the next pass", and no pass ever asked again: the buyer was charged and heard
 * nothing. The job now asks for that email again, on the offer's own schedule, and:
 *
 *   - only for the email: nothing is charged, counted or credited a second time;
 *   - never after an answer that is not known, which may have been a yes;
 *   - never for an offer refunded since, a product removed, or a buyer deleted from the store since;
 *   - for no longer, and no more often, than an offer waiting on Stripe is looked at.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { addProduct, removeProduct, storeForHandle, claimHandle, ensureStatsId, setProductFunnel, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { settlePendingOffers, takeUpsell, newUpsellKey } from "@/lib/upsell";
import { shownRef } from "./upsell-ref-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { OFFER_WATCH_LOOK_COMMANDS_MOST, OFFER_WATCH_LOOKS_MOST } from "./plan-cost-registry";
import { suppressCommand } from "@/lib/suppression";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_offer_email_again_only";
process.env.RESEND_API_KEY = "re_test_upsell_journey_only";

const OWNER = "baker@example.com";
const BUYER = "buyer@example.com";
const ACCOUNT = "acct_1TestUpsell0001";
const NOW = Math.floor(Date.now() / 1000);

type Charge = { body: URLSearchParams; key: string };
const charges: Charge[] = [];
/** What the next POST /payment_intents answers. */
let nextCharge: "succeeded" | "requires_action" | "declined" | "lost" | "processing" | "requires_payment_method" = "succeeded";
const made: Record<string, unknown>[] = [];
const sessions: Record<string, Record<string, unknown>> = {};
/** Every email asked of the provider, by its subject; how many it took; and what it answers next. */
const asked: string[] = [];
let emails = 0;
let mailAnswer: number | "lost" = 200;
const stripeReads: string[] = [];
/** Payments whose GET Stripe answers with an error, as a 500 or a timeout would. */
const unreadable = new Set<string>();
/** The clock the job reads: moved forward to stand for days passing. */
const realNow = Date.now.bind(Date);
let ahead = 0;
Date.now = () => realNow() + ahead;
const DAY = 24 * 60 * 60 * 1000;

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") {
    asked.push(String((JSON.parse(String(init?.body ?? "{}")) as { subject?: unknown }).subject ?? ""));
    if (mailAnswer === "lost") throw new TypeError("fetch failed");
    if (mailAnswer !== 200) return answer({ name: "stand-in", message: "stand-in" }, mailAnswer);
    emails += 1;
    return answer({ id: `email_${emails}` });
  }
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const session = /^\/checkout\/sessions\/(cs_test_[A-Za-z0-9]+)$/.exec(path);
  if (session && method === "GET") return sessions[session[1]] ? answer(sessions[session[1]]) : answer({ error: { message: "no such checkout" } }, 404);
  if (path === "/payment_intents" && method === "POST") {
    const body = new URLSearchParams(String(init?.body));
    const key = String((init?.headers as Record<string, string>)["Idempotency-Key"] ?? "");
    charges.push({ body, key });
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

  const passing = async (upTo: number, step = 5 * 60_000) => {
    for (; ahead <= upTo; ahead += step) await settlePendingOffers(storeForHandle, Date.now() + 60_000);
  };
  const waiting = () => redis.pipeline([["ZRANGE", "nl:upsell:pending", 0, -1]]).then(([list]) => list as string[]);
  let n = 0;
  /** A new order whose buyer takes the offer, while the provider answers `answer`. */
  const taken = async (answer: number | "lost") => {
    n += 1;
    ahead = 0;
    asked.length = 0;
    emails = 0;
    redis.run(["DEL", "nl:upsell:pending"]);
    mailAnswer = answer;
    const session = `cs_test_offermail${String(n).padStart(8, "0")}`;
    sessions[session] = paidCheckout(session, front, browser.fingerprint, { customer_details: { email: `buyer${n}@example.com`, address: { country: "US" } } });
    nextCharge = "succeeded";
    is("the offer is paid", (await take(session, "kit001", "yes")).kind, "done");
    return session;
  };
  const ordersCounted = () => redis.keys().filter((key) => key.startsWith("nl:orders:n:")).map((key) => [key, redis.run(["GET", key])]);

  part("Refused at first, then taken: the email goes, once");
  await taken(422);
  is("asked once, and not taken", [asked.length, emails], [1, 0]);
  const charged = charges.length;
  const counted = ordersCounted();
  is("(control) the offer is one of the month's orders", counted.length > 0, true);
  mailAnswer = 200;
  await passing(10 * 60_000);
  is("not asked before its next look, eleven minutes in", asked.length, 1);
  await passing(20 * 60_000);
  is("then asked again, and taken", [asked.length, emails, asked[1]], [2, 1, asked[0]]);
  is("nothing is left waiting", await waiting(), []);
  await passing(3 * DAY, 60 * 60_000);
  is("and it never goes twice", [asked.length, emails], [2, 1]);
  is("nothing more is charged, and no order counted", [charges.length, ordersCounted()], [charged, counted]);

  part("Refused every time: asked as often as an offer waiting on Stripe is looked at, then let go");
  await taken(422);
  let commands = 0;
  let most = 0;
  const plain = redis.pipeline.bind(redis);
  for (ahead = 5 * 60_000; ahead <= 9 * DAY; ahead += 5 * 60_000) {
    const before = asked.length;
    let run = 0;
    redis.pipeline = async (list: (string | number)[][]) => {
      const inside = redis.scriptCalls;
      const reply = await plain(list);
      run += list.length + redis.scriptCalls - inside;
      return reply;
    };
    await settlePendingOffers(storeForHandle, Date.now() + 60_000);
    redis.pipeline = plain;
    if (asked.length > before) {
      commands += run;
      most = Math.max(most, run);
    }
  }
  is(`asked ${asked.length} times in all, the first one with the offer`, asked.length >= 8 && asked.length <= OFFER_WATCH_LOOKS_MOST, true);
  is(`${commands} commands, ${most} the most in one look: inside what an offer's looks are priced at`, commands <= OFFER_WATCH_LOOKS_MOST * OFFER_WATCH_LOOK_COMMANDS_MOST, true);
  is("let go after its seventh day", await waiting(), []);

  part("An answer that is not known may have been a yes: never asked again");
  for (const answer of [500, "lost"] as const) {
    await taken(answer);
    is(`${answer}: nothing is left waiting, and its mark is kept`, [await waiting(), redis.run(["GET", `nl:confirm:${String(made[made.length - 1].id)}`])], [[], "unknown"]);
    mailAnswer = 200;
    await passing(3 * DAY, 30 * 60_000);
    is(`${answer}: asked once`, [asked.length, await waiting()], [1, []]);
  }

  part("Nothing is sent for what is no longer theirs to hear");
  const refunded = await taken(422);
  Object.assign(made[made.length - 1], { latest_charge: { id: "ch_1", amount: 1900, amount_captured: 1900, amount_refunded: 1900, refunded: true, captured: true, paid: true, disputed: false } });
  mailAnswer = 200;
  await passing(DAY, 30 * 60_000);
  is("refunded since: not asked again", [asked.length, await waiting(), refunded.length > 0], [1, [], true]);

  await taken(422);
  redis.run(suppressCommand((await storeForEmail(OWNER))!.listId!, `buyer${n}@example.com`, Math.floor(Date.now() / 1000)));
  mailAnswer = 200;
  await passing(DAY, 30 * 60_000);
  is("deleted from the store since: not asked again", [asked.length, await waiting()], [1, []]);

  await taken(422);
  redis.run(suppressCommand((await storeForEmail(OWNER))!.listId!, `buyer${n}@example.com`, Math.floor(Date.now() / 1000) - DAY / 1000));
  mailAnswer = 200;
  await passing(DAY, 30 * 60_000);
  is("(control) deleted a day before they bought: asked, and sent", [asked.length, emails], [2, 1]);

  part("What could not be read is asked again, not given up");
  await taken(422);
  mailAnswer = 200;
  const payment = String(made[made.length - 1].id);
  unreadable.add(payment);
  await passing(2 * 60 * 60_000, 5 * 60_000);
  is("Stripe down for two hours: still waiting", [asked.length, (await waiting()).length], [1, 1]);
  unreadable.delete(payment);
  await passing(7 * 60 * 60_000, 5 * 60_000);
  is("then sent", [asked.length, emails, await waiting()], [2, 1, []]);

  part("The email's mark is left at \"sending\": asked again once that mark has ended, never let go on it");
  const mark = () => `nl:confirm:${String(made[made.length - 1].id)}`;
  /** The mark, without the moment it was taken. */
  const held = () => String(redis.run(["GET", mark()]) ?? "none").replace(/^sending:\d{13}$/, "sending");
  /** Runs `work` with every write of the email's mark that `which` picks not answered: before it lands, or after. */
  const losing = async (which: string, landed: boolean, times: number, work: () => Promise<unknown>) => {
    const whole = redis.pipeline.bind(redis);
    let lost = 0;
    redis.pipeline = async (list: (string | number)[][]) => {
      const hit = lost < times && list.length === 1 && list[0][0] === which && String(list[0][1]).startsWith("nl:confirm:pi_") && (which !== "SET" || list[0].includes(landed ? "NX" : "sent"));
      if (!hit) return whole(list);
      lost += 1;
      if (landed) await whole(list);
      throw new Error("the database did not answer (synthetic)");
    };
    await work();
    redis.pipeline = whole;
    return lost;
  };
  for (const [name, which, landed, times, answer, first] of [
    ["refused, and the mark was not let go", "DEL", false, 2, 422, 1],
    ["the mark was taken and its answer lost, nothing sent", "SET", true, 1, 200, 0],
  ] as const) {
    is(`${name}: (control)`, [await losing(which, landed, times, () => taken(answer)), asked.length, emails, held()], [times, first, 0, "sending"]);
    mailAnswer = 200;
    await passing(12 * 60_000, 60_000);
    is(`${name}: at its first look, still waiting`, [emails, (await waiting()).length], [0, 1]);
    await passing(3 * 60 * 60_000);
    is(`${name}: then it goes, once`, [emails, await waiting()], [1, []]);
  }
  is("a mark let go at the second try", [await losing("DEL", false, 1, () => taken(422)), redis.run(["GET", mark()])], [1, null]);
  is("taken, and its mark not written: (control)", [await losing("SET", false, 2, () => taken(200)), emails, held()], [2, 1, "sending"]);
  is("nothing is left waiting, so it cannot go twice", await waiting(), []);

  part("An ask that stopped half way is never a second email");
  {
    // Refused until its sixth hour; the ask at a day is taken, and the run stops there: its mark says it was being sent,
    // and the offer is still listed.
    await taken(422);
    await passing(23 * 60 * 60_000, 30 * 60_000);
    const [entry] = await waiting();
    mailAnswer = 200;
    await losing("SET", false, 2, () => passing(DAY + 10 * 60_000));
    is("(control) the ask at a day was taken, and its mark was left half way", [emails, held()], [1, "sending"]);
    redis.run(["ZADD", "nl:upsell:pending", Date.now() + 5 * 60_000, entry]);
    // Past the day the senders know a key for, a second ask would be a second email.
    ahead = 2 * DAY + 2 * 60_000;
    await passing(4 * DAY, 30 * 60_000);
    is("days later: not asked again, and marked as not known", [emails, held(), await waiting()], [1, "unknown", []]);
  }
  {
    // The first ask stopped half way, and the second is refused: that says nothing of the first.
    await losing("SET", true, 1, () => taken(200));
    mailAnswer = 422;
    await passing(2 * 60 * 60_000);
    is("a second ask refused keeps the first one's mark", [asked.length > 0, emails, held(), (await waiting()).length], [true, 0, "sending", 1]);
    mailAnswer = 200;
    await passing(8 * 60 * 60_000);
    is("then it goes, once", [emails, held(), await waiting()], [1, "sent", []]);
  }

  part("An answer that stopped before its email was asked for is finished by the job");
  {
    let listed: string[] = [];
    const whole = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (String(input).includes("api.resend.com")) listed = await waiting();
      return whole(input, init);
    }) as typeof fetch;
    const session = await taken(200);
    globalThis.fetch = whole;
    is("the offer is still on the job's list while its email is asked for, and off it after", [listed, await waiting()], [[`harbor|${session}|`], []]);
    // The state such a stop leaves: paid, listed, and no mark.
    const orders = ordersCounted();
    redis.run(["DEL", mark()]);
    redis.run(["ZADD", "nl:upsell:pending", Date.now(), `harbor|${session}|`]);
    await passing(20 * 60_000);
    // The sender took this one before, under the same key: it answers so, and no second email goes.
    is("the job asks for the email, and it is not a second one", [emails, held(), await waiting()], [1, "sent", []]);
    is("and counts nothing again", ordersCounted(), orders);
  }

  part("What an offer needs is read before it is written as paid");
  {
    const pendingOffer = async () => {
      n += 1;
      ahead = 0;
      emails = 0;
      asked.length = 0;
      mailAnswer = 200;
      redis.run(["DEL", "nl:upsell:pending"]);
      const session = `cs_test_offermail${String(n).padStart(8, "0")}`;
      sessions[session] = paidCheckout(session, front, browser.fingerprint, { customer_details: { email: `buyer${n}@example.com`, address: { country: "US" } } });
      nextCharge = "processing";
      is("(control) the offer waits on the bank", (await take(session, "kit001", "yes")).kind, "checking");
      made[made.length - 1].status = "succeeded";
      return session;
    };
    const state = (session: string) => (JSON.parse(String(redis.run(["GET", `nl:upsell:${session}`]))) as { state: string }).state;
    const blind = async (handle: string) => {
      const read = (await storeForHandle(handle))!;
      return { ...read, catalog: { ...read.catalog, inline: undefined, head: [], id: "unreadable0001" } } as unknown as typeof read;
    };
    const whole = redis.pipeline.bind(redis);
    const first = await pendingOffer();
    redis.pipeline = async (list: (string | number)[][]) => {
      if (list.some((command) => String(command[1]).includes("unreadable0001"))) throw new Error("the database did not answer (synthetic)");
      return whole(list);
    };
    ahead = 2 * 60_000;
    await settlePendingOffers(blind, Date.now() + 60_000);
    redis.pipeline = whole;
    is("its product not read: still waiting", [state(first), emails, (await waiting()).length], ["pending", 0, 1]);
    await passing(20 * 60_000);
    is("then paid, with its email", [state(first), emails, await waiting()], ["paid", 1, []]);

    const second = await pendingOffer();
    for (ahead = 2 * 60_000; ahead < 3 * DAY; ahead += 30 * 60_000) await settlePendingOffers(async () => null, Date.now() + 60_000);
    is("its store not read for three days: still waiting", [state(second), (await waiting()).length], ["pending", 1]);
    await passing(4 * DAY, 30 * 60_000);
    is("then paid, with its email, too", [state(second), emails, await waiting()], ["paid", 1, []]);

    // Paid on its third day and its email refused from then on: its seventh day is still counted from when it began.
    const third = await pendingOffer();
    mailAnswer = 422;
    for (ahead = 2 * 60_000; ahead < 3 * DAY; ahead += 30 * 60_000) await settlePendingOffers(async () => null, Date.now() + 60_000);
    await passing(4 * DAY, 30 * 60_000);
    is("paid late and its email refused: still asked for", [state(third), asked.length > 0, (await waiting()).length], ["paid", true, 1]);
    await passing(8 * DAY, 30 * 60_000);
    is("and let go after the offer's own seventh day", [emails, await waiting()], [0, []]);
  }

  part("The product is gone");
  await taken(422);
  mailAnswer = 200;
  await removeProduct(OWNER, upsell);
  await passing(DAY, 30 * 60_000);
  is("the product removed since: there is nothing to say", [asked.length, await waiting()], [1, []]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
