/**
 * Where the daily reading of cards that are about to stop working goes on from. The place moved past every member
 * read before anybody was written to: those there was no time for waited until the whole list came round again, which
 * in a large store can be after the payment failed. And a store the run ended on was passed as if it had been done.
 */
import { recoverFailedPayments } from "@/lib/payment-recovery";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setDunning, setProductLink, setStripeAccount, setSubscription } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_recovery_only_a_stand_in";
process.env.RESEND_API_KEY = "re_test_recovery_only_a_stand_in";

const DAY = 86_400_000;
const real = Date.now.bind(Date);
let ahead = 0;
Date.now = () => real() + ahead;

const told: string[] = [];
/** The store accounts asked for their failed payments, in order. */
const asked: string[] = [];
const lists: Record<string, Record<string, unknown>[]> = {};
/** What one email takes, and one reading of a store's failed payments. */
let mailTakes = 0;
let readTakes: Record<string, number> = {};
let refused = new Set<string>();

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") {
    const to = [(JSON.parse(String(init?.body)) as { to: string | string[] }).to].flat()[0];
    ahead += mailTakes;
    if (refused.has(to)) return answer({ message: "refused" }, 422);
    told.push(to.split("@")[0]);
    return answer({ id: `email_${told.length}` });
  }
  const account = new Headers(init?.headers).get("stripe-account") ?? "";
  if (url.pathname === "/v1/subscriptions" && url.searchParams.get("status") === "past_due") {
    asked.push(account);
    ahead += readTakes[account] ?? 0;
    return answer({ object: "list", data: [], has_more: false });
  }
  if (url.pathname === "/v1/subscriptions") {
    // Two on a page, whatever is asked for: a large store in a small one.
    const all = lists[account] ?? [];
    const from = all.findIndex((sub) => sub.id === url.searchParams.get("starting_after")) + 1;
    return answer({ object: "list", data: all.slice(from, from + 2), has_more: from + 2 < all.length });
  }
  return answer({ error: { message: "no stand-in" } }, 404);
}) as typeof fetch;

async function shop(name: string, members: number): Promise<string> {
  const owner = `${name}@example.com`;
  const account = `acct_1Test${name}`;
  await claimHandle(owner, name, "Synthetic store", "");
  await ensureStatsId(owner);
  await ensureListId(owner);
  await setStripeAccount(owner, account, true);
  await setSubscription(owner, { customerId: `cus_${name}_place_test`, subscriptionId: `sub_${name}_place_test`, active: true, tier: "pro", period: paidPeriod(Date.now(), { behind: 1, ahead: 30 }) });
  const club = await addProduct(owner, "The club", "", "29", { interval: "month", trialDays: 0, payments: 0 });
  if (!club.ok) throw new Error("fixture");
  await setProductLink(owner, club.product.id, "https://example.com/club");
  await setDunning(owner, { reminders: 1, cardNotice: true });
  const payAt = Math.floor(Date.now() / 1000) + 5 * 86_400;
  const old = new Date(payAt * 1000 - 40 * DAY);
  lists[account] = Array.from({ length: members }, (_, i) => ({
    id: `sub_${name}Member${i}`, status: "active", metadata: { store: name, product: club.product.id },
    cancel_at_period_end: false, cancel_at: null, pause_collection: null,
    customer: { id: `cus_${name}Member${i}`, email: `${name}${i}@example.com`, invoice_settings: { default_payment_method: null } },
    items: { data: [{ current_period_end: payAt }] },
    default_payment_method: { id: `pm_${name}Member${i}`, type: "card", card: { brand: "visa", last4: "4242", exp_month: old.getUTCMonth() + 1, exp_year: old.getUTCFullYear() } },
  }));
  return account;
}

const run = async (seconds: number) => {
  told.length = 0;
  asked.length = 0;
  await recoverFailedPayments(Date.now() + seconds * 1000);
  return told.slice();
};
const place = (account: string) => redis.run(["GET", `nl:dun:cards:${account}`]);
const fresh = () => {
  redis.clear();
  mailTakes = 0;
  readTakes = {};
  refused = new Set();
};

async function main() {
  part("The time ends with members left to tell");
  fresh();
  let account = await shop("harbor", 7);
  mailTakes = 8_000;
  is("the first run tells those it has time for", await run(20), ["harbor0", "harbor1", "harbor2"]);
  is("and keeps the page of the first one left", place(account), "sub_harborMember1");
  is("the next run goes on from there, telling nobody twice", await run(20), ["harbor3", "harbor4", "harbor5"]);
  is("and the one after ends the list", [await run(20), place(account)], [["harbor6"], null]);

  part("The first page is the one left");
  fresh();
  account = await shop("quay", 12);
  mailTakes = 30_000;
  is("the reading starts again from the top", [await run(20), place(account)], [["quay0"], null]);
  is("and nobody is passed", [await run(20), await run(20)], [["quay1"], ["quay2"]]);

  part("An email that is refused");
  fresh();
  account = await shop("jetty", 5);
  refused = new Set(["jetty1@example.com"]);
  is("holds nobody else back", [await run(20), place(account)], [["jetty0", "jetty2", "jetty3", "jetty4"], null]);
  refused = new Set();
  is("and is tried again on the next reading", await run(20), ["jetty1"]);

  part("The run ends on a store");
  fresh();
  for (const name of ["alpha", "bravo", "delta"]) await shop(name, 1);
  // In the order the walk reads them: the second takes all the time that is left before its cards are read.
  await run(20);
  const [first, second, third] = asked.slice();
  is("every one is read when there is time", [asked.length, told.length], [3, 3]);
  redis.run(["DEL", ...[...redis.keys()].filter((key) => key.startsWith("nl:dun:"))]);
  readTakes = { [second]: 60_000 };
  const early = await run(20);
  is("the one it ended on was not told", [asked.slice(), early.length], [[first, second], 1]);
  readTakes = {};
  is("so the next run begins with it", [await run(20).then((names) => names.length), asked.slice()], [2, [second, third]]);
  readTakes = { [first]: 60_000, [second]: 60_000, [third]: 60_000 };
  redis.run(["DEL", "nl:dun:cursor"]);
  await run(20);
  const begun = asked.slice();
  await run(20);
  is("one that takes the whole run by itself does not keep the others waiting", [begun, asked.slice()], [[first], [second]]);
  done();
}
void main();
