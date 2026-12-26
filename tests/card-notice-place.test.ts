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
/** What reading one page of running memberships takes. */
let pageTakes = 0;
let readTakes: Record<string, number> = {};
let refused = new Set<string>();
/** The cards Stripe has by id, for members paying with their customer's own, and how many memberships a page holds. */
const cards = new Map<string, unknown>();
let pageSize = 2;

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
    ahead += pageTakes;
    // Two on a page unless a part says otherwise, whatever is asked for: a large store in a small one.
    const all = lists[account] ?? [];
    const from = all.findIndex((sub) => sub.id === url.searchParams.get("starting_after")) + 1;
    return answer({ object: "list", data: all.slice(from, from + pageSize), has_more: from + pageSize < all.length });
  }
  const card = cards.get(url.pathname.replace("/v1/payment_methods/", ""));
  if (card) return answer(card);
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
  // Each run is another day, with the store's figure for emails not used up.
  for (const key of [...redis.keys()].filter((name) => name.startsWith("nl:allow:"))) redis.run(["DEL", key]);
  await recoverFailedPayments(Date.now() + seconds * 1000);
  return told.slice();
};
const place = (account: string) => redis.run(["GET", `nl:dun:cards:${account}`]);
const fresh = () => {
  redis.clear();
  mailTakes = 0;
  pageTakes = 0;
  readTakes = {};
  refused = new Set();
  pageSize = 2;
};

async function main() {
  part("The time ends with members left to tell");
  fresh();
  let account = await shop("harbor", 7);
  mailTakes = 8_000;
  is("the first run tells those it has time for", await run(20), ["harbor0", "harbor1", "harbor2"]);
  is("and keeps the place right after them", place(account), "sub_harborMember2");
  is("the next run goes on from there, telling nobody twice", await run(20), ["harbor3", "harbor4", "harbor5"]);
  is("and the one after ends the list", [await run(20), place(account)], [["harbor6"], null]);

  part("The first page is the one left");
  fresh();
  account = await shop("quay", 12);
  mailTakes = 30_000;
  is("the reading goes on inside it", [await run(20), place(account)], [["quay0"], "sub_quayMember0"]);
  is("and nobody is passed", [await run(20), await run(20)], [["quay1"], ["quay2"]]);

  part("The reading takes all the time");
  fresh();
  account = await shop("inlet", 6);
  pageTakes = 12_000;
  is("nobody was told, so it starts from the same place", [await run(20), place(account)], [[], null]);
  redis.run(["SET", `nl:dun:cards:${account}`, "sub_inletMember1"]);
  is("wherever that is", [await run(20), place(account)], [[], "sub_inletMember1"]);

  part("An email that is refused");
  fresh();
  account = await shop("jetty", 5);
  refused = new Set(["jetty1@example.com"]);
  is("holds nobody else back", [await run(20), place(account)], [["jetty0", "jetty2", "jetty3", "jetty4"], null]);
  refused = new Set();
  is("and is tried again on the next reading", await run(20), ["jetty1"]);

  fresh();
  account = await shop("wharf", 9);
  mailTakes = 8_000;
  refused = new Set(["wharf0@example.com", "wharf1@example.com", "wharf2@example.com"]);
  is("three refused take a whole run, and only that one", [await run(20), await run(20), await run(20)], [[], ["wharf3", "wharf4", "wharf5"], ["wharf6", "wharf7", "wharf8"]]);
  is("and the list is read again from its top", place(account), null);

  part("Members paying with their customer's own card");
  fresh();
  account = await shop("marina", 48);
  // The first 45 have no card on the membership; the three last do.
  for (const sub of lists[account].slice(0, 45)) {
    const customer = sub.customer as { invoice_settings: { default_payment_method: string | null } };
    const { id } = sub.default_payment_method as { id: string };
    cards.set(id, sub.default_payment_method);
    customer.invoice_settings.default_payment_method = id;
    sub.default_payment_method = null;
  }
  pageSize = 48;
  const names = (from: number, to: number) => Array.from({ length: to - from }, (_, i) => `marina${from + i}`);
  is("twenty are looked up in a run, and those with their own card are told at once", [await run(20), place(account)], [[...names(0, 20), ...names(45, 48)], "sub_marinaMember19"]);
  is("the next run looks up the next ones", [await run(20), place(account)], [names(20, 40), "sub_marinaMember39"]);
  is("until nobody is left", [await run(20), place(account)], [names(40, 45), null]);
  redis.run(["DEL", ...[...redis.keys()].filter((key) => key.startsWith("nl:dun:"))]);
  mailTakes = 950;
  is("the lookups over before the time, the lookups say where", [(await run(20)).length, place(account)], [22, "sub_marinaMember19"]);
  mailTakes = 8_000;
  redis.run(["DEL", ...[...redis.keys()].filter((key) => key.startsWith("nl:dun:"))]);
  is("with the time over before the lookups, the time says where", [await run(20), place(account)], [names(0, 3), "sub_marinaMember2"]);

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
