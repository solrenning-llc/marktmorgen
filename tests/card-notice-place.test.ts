/**
 * Where the daily reading of cards that are about to stop working goes on from. The place moved past every member
 * read before anybody was written to: those there was no time for waited until the whole list came round again, which
 * in a large store can be after the payment failed.
 */
import { recoverFailedPayments } from "@/lib/payment-recovery";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setDunning, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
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
const lists: Record<string, Record<string, unknown>[]> = {};
/** What one email takes, and one reading of a store's failed payments. */
let mailTakes = 0;
/** What reading one page of running memberships takes. */
let pageTakes = 0;
let refused = new Set<string>();
/** How many memberships a page holds. */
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
    return answer({ object: "list", data: [], has_more: false });
  }
  if (url.pathname === "/v1/subscriptions") {
    ahead += pageTakes;
    // Two on a page unless a part says otherwise, whatever is asked for: a large store in a small one.
    const all = lists[account] ?? [];
    const from = all.findIndex((sub) => sub.id === url.searchParams.get("starting_after")) + 1;
    return answer({ object: "list", data: all.slice(from, from + pageSize), has_more: from + pageSize < all.length });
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
  // Each run is another day, with the store's figure for emails not used up.
  for (const key of [...redis.keys()].filter((name) => name.startsWith("nl:allow:"))) redis.run(["DEL", key]);
  await recoverFailedPayments(Date.now() + seconds * 1000);
  return told.slice();
};
/** The key a store's place is kept under. */
const placeKey = async (name: string) => { const store = (await storeForEmail(`${name}@example.com`))!; return `nl:dun:cards:${store.stripeAccountId}:${store.statsId}`; };
const place = async (name: string) => redis.run(["GET", await placeKey(name)]);
const fresh = () => {
  redis.clear();
  mailTakes = 0;
  pageTakes = 0;
  refused = new Set();
  pageSize = 2;
};

async function main() {
  part("The time ends with members left to tell");
  fresh();
  let account = await shop("harbor", 7);
  mailTakes = 8_000;
  is("the first run tells those it has time for", await run(20), ["harbor0", "harbor1", "harbor2"]);
  is("and keeps the place right after them", await place("harbor"), "sub_harborMember2");
  is("the next run goes on from there, telling nobody twice", await run(20), ["harbor3", "harbor4", "harbor5"]);
  is("and the one after ends the list", [await run(20), await place("harbor")], [["harbor6"], null]);

  part("The first page is the one left");
  fresh();
  account = await shop("quay", 12);
  mailTakes = 30_000;
  is("the reading goes on inside it", [await run(20), await place("quay")], [["quay0"], "sub_quayMember0"]);
  is("and nobody is passed", [await run(20), await run(20)], [["quay1"], ["quay2"]]);

  part("The reading takes all the time");
  fresh();
  account = await shop("inlet", 14);
  pageTakes = 4_000;
  is("nobody is told, and the next run goes on after those read, so it never stays at the same ones", [await run(20), await place("inlet")], [[], "sub_inletMember9"]);
  pageTakes = 0;
  is("those after them are told", await run(20), ["inlet10", "inlet11", "inlet12", "inlet13"]);

  part("Members told on an earlier day");
  fresh();
  account = await shop("ferry", 9);
  await run(20);
  redis.run(["DEL", ...[...redis.keys()].filter((key) => key.startsWith("nl:dun:card:") && key.includes("ferryMember8"))]);
  pageTakes = 3_000;
  is("they do not stop the reading short of the one who is left", await run(20), ["ferry8"]);

  part("The place cannot be put back");
  fresh();
  account = await shop("pier", 7);
  mailTakes = 8_000;
  {
    const pipe = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (told.length && String(commands[0][1]).startsWith("nl:dun:cards:")) throw new Error("a stand-in for a database that fails");
      return pipe(commands);
    }) as typeof redis.pipeline;
    redis.run(["DEL", "nl:dun:cursor"]);
    told.length = 0;
    const counts = await recoverFailedPayments(Date.now() + 20_000);
    redis.pipeline = pipe as typeof redis.pipeline;
    is("the emails that went are counted all the same", [counts.sent, told.slice()], [3, ["pier0", "pier1", "pier2"]]);
  }

  part("An email that is refused");
  fresh();
  account = await shop("jetty", 5);
  refused = new Set(["jetty1@example.com"]);
  is("holds nobody else back", [await run(20), await place("jetty")], [["jetty0", "jetty2", "jetty3", "jetty4"], null]);
  refused = new Set();
  is("and is tried again on the next reading", await run(20), ["jetty1"]);

  fresh();
  account = await shop("wharf", 9);
  mailTakes = 8_000;
  refused = new Set(["wharf0@example.com", "wharf1@example.com", "wharf2@example.com"]);
  is("three refused take a whole run, and only that one", [await run(20), await run(20), await run(20)], [[], ["wharf3", "wharf4", "wharf5"], ["wharf6", "wharf7", "wharf8"]]);
  is("and the list is read again from its top", await place("wharf"), null);

  part("A list longer than one run reads");
  fresh();
  account = await shop("fjord", 7);
  pageSize = 1;
  const read = await run(20);
  is("it stops after its pages, and keeps the place", [read.length < 7, await place("fjord")], [true, `sub_fjordMember${read.length - 1}`]);
  is("and the next run goes on from there", (await run(20))[0], `fjord${read.length}`);

  part("Two stores on one Stripe account");
  fresh();
  const shared = await shop("alpha", 3);
  const other = lists[await shop("bravo", 3)];
  await setStripeAccount("bravo@example.com", shared, true);
  mailTakes = 8_000;
  // Each with the other's members before its own, and after: wherever one is left, members of the other are behind it.
  const own = lists[shared];
  lists[shared] = [other[0], own[0], other[1], own[1], other[2], own[2]];
  lists[shared].push(...[...other, ...own].map((sub, i) => ({ ...sub, id: `sub_lateMember${i}`, customer: { ...(sub.customer as object), id: `cus_lateMember${i}`, email: `late${i}-${(sub.customer as { email: string }).email}` } })));
  pageSize = 12;
  const begun = await run(20);
  const whose = (name: string) => (name.includes("alpha") ? "alpha" : "bravo");
  const next = begun[0].startsWith("alpha") ? "bravo" : "alpha";
  is("one runs out of time, and the other, read the next day, begins with its own first member", [new Set(begun.map(whose)).size, begun.length, (await run(20))[0]], [1, 3, `${next}0`]);

  part("The run is cut while it tells somebody");
  fresh();
  account = await shop("dune", 20);
  const pipe = redis.pipeline.bind(redis);
  let kept: unknown = "";
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0][1] && String(commands[0][1]).startsWith("nl:dun:card:")) {
      kept = await place("dune");
      throw new Error("a stand-in for a run that is over");
    }
    return pipe(commands);
  }) as typeof redis.pipeline;
  await run(20);
  redis.pipeline = pipe as typeof redis.pipeline;
  is("the place was kept before, so the next run does not begin with the same one", [kept, (await run(20))[0]], ["sub_duneMember9", "dune10"]);
  done();
}
void main();
