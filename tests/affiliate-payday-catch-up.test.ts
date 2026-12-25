/**
 * A payday the daily run did not reach is still kept on the next days of the month (#4620, part 1).
 *
 * sendPaydayEmails handled a store only when its payday was today's date. The run stops at its deadline, and a page
 * of stores that does not read threw out of the loop, so a store the run did not reach on its payday got no payday
 * email and, with auto-pay, no pay, and the next day its payday was no longer today: it waited a whole month. A store
 * is now due on its payday and the PAYDAY_CATCH_UP_DAYS days after it, while the claim of that payday's month
 * (claimMonth) is not taken, so nothing is ever sent twice; and a page that does not read ends the run as not
 * complete instead of throwing.
 *
 * A store that pays by itself is pressed once a payday at most (Claude 6 on #4488): payday's auto-pay takes no
 * integration unit and is priced once a payday, two in a month at the most (PAYPAL_PRESSES_UNTAKEN). In the worst month the store's email figure is
 * used up, so the payday email is refused; the month must still be kept, or the next day's run claims it again and
 * presses again. Whoever was not paid stays owed, for the next payday or the studio's press.
 *
 * Synthetic store, affiliate and sale; Resend and PayPal are stand-ins that keep what was asked; MemoryRedis.
 */
import { mock } from "node:test";
import { NextRequest } from "next/server";
import { NO_AFFILIATES, parseAffiliateSetting } from "@/lib/affiliate-setting";
import { POST as affiliatesRoute } from "@/app/api/store/affiliates/route";
import { SESSION_COOKIE, openSession } from "@/lib/auth";
import * as paydayJob from "@/lib/affiliate-payday";
import { claimHandle, ensureStatsId, ensureStoreId, setAffiliateSetting, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { connectPayPal, onTheirWay, payableLines, setAutoPay } from "@/lib/paypal-payouts";
import { readBook } from "@/lib/affiliates";
import { forceAllowance } from "@/lib/store-allowance";
import { PAYPAL_PRESSES_UNTAKEN } from "./plan-cost-registry";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const NOW = new Date(Date.UTC(2026, 10, 15, 14));
mock.timers.enable({ apis: ["Date"], now: NOW.getTime() });
process.env.STRIPE_SECRET_KEY = "sk_test_payday_catch_up_only";
process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";

const sent: string[] = [];
/** What each of them says. */
const texts: string[] = [];
const CLIENT = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789";
const SECRET = "EFGHijklMNOPqrstUVWXyz0123456789abcd";
/** Every batch PayPal was asked to make: each is a press that reached PayPal. */
let presses = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api-m.paypal.com") {
    if (url.pathname === "/v1/oauth2/token") {
      return new Response(JSON.stringify({ access_token: "A21AAtoken", token_type: "Bearer", scope: "https://uri.paypal.com/payments/payouts openid", expires_in: 32400 }));
    }
    if (url.pathname === "/v1/payments/payouts" && init?.method === "POST") {
      presses += 1;
      // Refused before anything was made: nobody is paid, so everyone stays owed and a second press would find them.
      return new Response(JSON.stringify({ name: "INSUFFICIENT_FUNDS", message: "Sender does not have sufficient funds." }), { status: 422 });
    }
    return new Response(JSON.stringify({ name: "RESOURCE_NOT_FOUND" }), { status: 404 });
  }
  if (url.hostname === "api.resend.com") {
    const mail = JSON.parse(String(init?.body ?? "{}")) as { subject?: string; text?: string };
    sent.push(String(mail.subject));
    texts.push(String(mail.text));
    return new Response(JSON.stringify({ id: `email_${sent.length}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

const OWNER = "payday-owner@example.com";
const DAY = 86_400;
const T0 = Math.floor(NOW.getTime() / 1000) - 400 * DAY;

async function storeWithPayday(day: number): Promise<void> {
  redis.clear();
  sent.length = 0;
  texts.length = 0;
  presses = 0;
  await claimHandle(OWNER, "paydaystore", "Payday Store", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestPayday01", true);
  await setAffiliateSetting(OWNER, parseAffiliateSetting({ ...NO_AFFILIATES, enabled: true, payday: day }));
  const statsId = (await storeForEmail(OWNER))!.statsId!;
  const aff = "a1a1a1a1a1a1";
  await redis.pipeline([
    ["HSET", `nl:aff:${statsId}:people`, aff, JSON.stringify({ id: aff, email: `${aff}@example.com`, code: "a1a1a", status: "approved", appliedAt: T0 * 1000, decidedAt: T0 * 1000, note: "" })],
    ["HSET", `nl:aff:${statsId}:sales`, "cs_1", JSON.stringify({ ref: "cs_1", pi: "pi_cs_1", aff, at: T0 + 10 * DAY, product: "prod01", title: "Bread course", base: 1000, total: 1000, currency: "usd", rate: 20, self: false, how: "click" })],
  ]);
}

const { sendPaydayEmails } = paydayJob;
const { PAYDAY_CATCH_UP_DAYS } = paydayJob;
const run = () => sendPaydayEmails(Date.now() + 20_000, NOW);

async function main(): Promise<void> {
  part("A payday two days ago that no run reached");
  await storeWithPayday(13);
  const late = await run();
  is("the payday email goes today", [late.sent, sent.length], [1, 1]);
  is("and a second run sends nothing more (the month's claim)", (await run()).sent, 0);

  part("Control: a payday today still goes, and one long past waits for next month");
  await storeWithPayday(15);
  is("today's payday", (await run()).sent, 1);
  await storeWithPayday(15 - PAYDAY_CATCH_UP_DAYS - 1);
  is("a payday past the catch-up days is not sent this late", (await run()).sent, 0);
  await storeWithPayday(16);
  is("a payday later this month is not sent early", (await run()).sent, 0);

  part("A payday at the end of a month, missed: the next month's first days still keep it (#6015)");
  const at = (iso: string) => {
    mock.timers.setTime(Date.parse(iso));
    return sendPaydayEmails(Date.now() + 20_000, new Date(Date.now()));
  };
  mock.timers.setTime(Date.parse("2027-02-28T14:00:00Z"));
  await storeWithPayday(28);
  is("March 1: the payday email of February 28 goes", [(await at("2027-03-01T14:00:00Z")).sent, sent.length], [1, 1]);
  is("and says the payday is past, never that today is the 28th", [texts[0].includes("Your last payday was the 28th, the day you told your affiliates you pay them."), texts[0].includes("Today is")], [true, false]);
  is("March 2: not again, under February's claim", [(await at("2027-03-02T14:00:00Z")).sent, sent.length], [0, 1]);
  is("March 28: that month's own payday goes, and says today", [(await at("2027-03-28T14:00:00Z")).sent, texts[1]?.includes("Today is the 28th")], [1, true]);
  await storeWithPayday(28);
  is("(control) March 3 is the last day of the three", (await at("2027-03-03T14:00:00Z")).sent, 1);
  await storeWithPayday(28);
  is("(control) March 4 waits for March 28", (await at("2027-03-04T14:00:00Z")).sent, 0);
  await storeWithPayday(28);
  is("sent on its day, February 28", (await at("2027-02-28T14:00:00Z")).sent, 1);
  is("never again on March 1", (await at("2027-03-01T14:00:00Z")).sent, 0);
  await storeWithPayday(28);
  is("from one year to the next: December 28 kept on December 31, not on January 1", [(await at("2027-01-01T14:00:00Z")).sent, (await at("2026-12-31T14:00:00Z")).sent], [0, 1]);
  mock.timers.setTime(Date.parse("2027-02-28T14:00:00Z"));
  await storeWithPayday(28);
  const late28 = (await storeForEmail(OWNER))!;
  await connectPayPal(late28, CLIENT, SECRET);
  await setAutoPay(late28, true);
  await at("2027-03-01T14:00:00Z");
  await at("2027-03-02T14:00:00Z");
  is("a store that pays by itself: one press, and its email says which payday it is about", [presses, texts.length, texts[0].includes("This is about your last affiliate payday")], [1, 1, true]);
  await at("2027-03-28T14:00:00Z");
  is("March's own payday is the second press of the month, the most there can be", [presses, texts[1].includes("It is your affiliate payday")], [PAYPAL_PRESSES_UNTAKEN, true]);
  mock.timers.setTime(NOW.getTime());

  part("A payday chosen after its day had passed is not a late one");
  /** The program saved on the studio's own page: the payday, and whether it is on. */
  const choose = async (iso: string, day: number, enabled = true, more: Record<string, unknown> = {}) => {
    mock.timers.setTime(Date.parse(iso));
    const session = await openSession(OWNER);
    const response = await affiliatesRoute(
      new NextRequest("https://marktmorgen.com/api/store/affiliates", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}`, host: "marktmorgen.com", origin: "https://marktmorgen.com" },
        body: JSON.stringify({ action: "settings", enabled, percent: 20, days: 30, rule: "last", payday: day, hold: 0, recurring: 0, secondTier: 0, bonuses: [], rates: {}, ...more }),
      }),
    );
    if (response.status !== 200) throw new Error(`not saved: ${response.status} ${await response.text()}`);
    return (await storeForEmail(OWNER))!.affiliates.paydayOn;
  };
  const pay = () => setSubscription(OWNER, { customerId: "cus_Payday001", subscriptionId: "sub_Payday001", active: true, tier: "creator", period: paidPeriod() });
  const begin = async (day: number) => {
    mock.timers.setTime(Date.parse("2027-02-20T10:00:00Z"));
    await storeWithPayday(day);
    await ensureStoreId(OWNER);
    await pay();
    await connectPayPal((await storeForEmail(OWNER))!, CLIENT, SECRET);
    await setAutoPay((await storeForEmail(OWNER))!, true);
  };
  for (const day of [26, 27, 28]) {
    await begin(10);
    is(`the ${day}th chosen on March 1: when is kept`, await choose("2027-03-01T10:00:00Z", day), Date.parse("2027-03-01T10:00:00Z") / 1000);
    const early = [await at("2027-03-01T14:00:00Z"), await at("2027-03-02T14:00:00Z")];
    is(`nothing is paid and nobody is written to before March ${day}`, [presses, sent.length], [0, 0]);
    is("and the run does not say that the store was due", early.map((run) => run.due), [0, 0]);
    mock.timers.setTime(Date.parse("2027-03-20T10:00:00Z"));
    await pay();
    await at(`2027-03-${day}T14:00:00Z`);
    is(`and March ${day} is kept`, presses, 1);
  }
  await begin(10);
  const moved = await choose("2027-02-28T20:00:00Z", 28);
  is("another field saved later, or a date sent with the request, does not move it", [await choose("2027-03-01T09:00:00Z", 28, true, { hold: 1, paydayOn: 5 }), moved], [moved, Date.parse("2027-02-28T20:00:00Z") / 1000]);
  await at("2027-03-01T14:00:00Z");
  is("chosen on its own day, after that day's run: the next day keeps it", presses, 1);
  await begin(28);
  is("(control) a day chosen before this was kept has no date", await choose("2027-03-01T09:00:00Z", 28), undefined);
  await choose("2027-03-01T09:10:00Z", 28, false);
  is("switched back on: counted from then", await choose("2027-03-01T09:20:00Z", 28), Date.parse("2027-03-01T09:20:00Z") / 1000);
  is("no payday, no date", await choose("2027-03-01T09:30:00Z", 0), undefined);
  mock.timers.setTime(NOW.getTime());

  part("A page of stores that does not read ends the run as not complete");
  await storeWithPayday(15);
  const pipeline = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((c) => c[0] === "SCAN")) return [["0", "not a list"]];
    return pipeline(commands);
  }) as typeof redis.pipeline;
  const odd = await run().catch(() => "threw" as const);
  redis.pipeline = pipeline;
  is("no throw out of the run", odd === "threw", false);
  is("said not complete", odd !== "threw" && odd.complete, false);

  part("Auto-pay in the worst month: the payday email refused, the month still kept, one press");
  for (const emailUsedUp of [true, false]) {
    mock.timers.setTime(NOW.getTime());
    await storeWithPayday(13);
    const store = (await storeForEmail(OWNER))!;
    is(`${emailUsedUp ? "used up" : "control"}: PayPal connected`, (await connectPayPal(store, CLIENT, SECRET)).ok, true);
    is(`${emailUsedUp ? "used up" : "control"}: paying by itself`, await setAutoPay(store, true), true);
    if (emailUsedUp) is("the store's email figure used up", await forceAllowance(store, "email", 1_000_000), true);
    const first = await run();
    is(`${emailUsedUp ? "used up" : "control"}: the 15th presses once`, [first.due, presses], [1, 1]);
    is(`${emailUsedUp ? "used up" : "control"}: the payday email ${emailUsedUp ? "refused" : "sent"}`, sent.length, emailUsedUp ? 0 : 1);
    mock.timers.setTime(NOW.getTime() + DAY * 1000);
    await sendPaydayEmails(Date.now() + 20_000, new Date(Date.now()));
    is(`${emailUsedUp ? "used up" : "control"}: a run one day later does not press again`, presses, 1);
    const book = await readBook(store);
    is(`${emailUsedUp ? "used up" : "control"}: nobody paid is still owed, never dropped`, payableLines(book, await onTheirWay(store)).length, 1);
  }
  mock.timers.setTime(NOW.getTime());

  part("Auto-pay: the month is kept before the press, and a month not kept is not pressed");
  const pipeline2 = redis.pipeline.bind(redis);
  async function autoPayStore(): Promise<Awaited<ReturnType<typeof storeForEmail>> & object> {
    mock.timers.setTime(NOW.getTime());
    await storeWithPayday(13);
    const store = (await storeForEmail(OWNER))!;
    await connectPayPal(store, CLIENT, SECRET);
    await setAutoPay(store, true);
    return store;
  }
  const nextDay = async () => {
    mock.timers.setTime(NOW.getTime() + DAY * 1000);
    await sendPaydayEmails(Date.now() + 20_000, new Date(Date.now()));
  };
  {
    // A run stopped as its press begins: the month was already kept, so no later run this month presses; the affiliate
    // stays owed. The press's link read fails here. Since #2844 the press catches it (an unknown link pays nothing and
    // answers "error", rule 24) instead of letting it throw out of the run, so the error injected here is an unknown
    // the press handled, not a stop; payday counts a press that answered "error" as FAILED, not as sent, so the owner's
    // report still sees a payday that paid nothing by an error (HOLD 6922548572 on #2844 and the author's decision
    // after it). Its "could not pay" email goes once, on the run, and never again that month.
    const store = await autoPayStore();
    const emailsBefore = sent.length;
    let linkReads = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => c[0] === "GET" && c[1] === `nl:pp:${store.statsId}`) && ++linkReads === 2) throw new Error("the run stopped here");
      return pipeline2(commands);
    }) as typeof redis.pipeline;
    const stopped = await run();
    redis.pipeline = pipeline2;
    is("stopped mid-press: counted failed, nothing pressed", [stopped.failed, presses], [1, 0]);
    is("and not counted as sent; its email went once", [stopped.sent, sent.length - emailsBefore], [0, 1]);
    await nextDay();
    is("and a run one day later does not press: one press a month at most", presses, 0);
    is("nor sends that email again", sent.length - emailsBefore, 1);
    is("the affiliate is still owed, for the next payday or the studio's press", payableLines(await readBook(store), await onTheirWay(store)).length, 1);
  }
  {
    // The month could not be confirmed kept: nothing is pressed, the hold runs out, and the next day's run pays.
    const store = await autoPayStore();
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands.some((c) => (c[0] === "EXPIRE" && String(c[1]).startsWith("nl:aff:payday:")) || (c[0] === "EVAL" && String(c[5]).startsWith("nl:aff:payday:") && c.includes("kept")))) throw new Error("no answer");
      return pipeline2(commands);
    }) as typeof redis.pipeline;
    const unkept = await run();
    redis.pipeline = pipeline2;
    is("not kept: counted failed, nothing pressed", [unkept.failed, presses], [1, 0]);
    await nextDay();
    is("the next day's run presses once", presses, 1);
    is("and keeps the month: a run after it does not press again", await (async () => {
      mock.timers.setTime(NOW.getTime() + 2 * DAY * 1000);
      await sendPaydayEmails(Date.now() + 20_000, new Date(Date.now()));
      return presses;
    })(), 1);
    is("its affiliate still owed after PayPal refused (never dropped)", payableLines(await readBook(store), await onTheirWay(store)).length, 1);
  }
  mock.timers.setTime(NOW.getTime());

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
