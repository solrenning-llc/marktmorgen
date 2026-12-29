/**
 * The five-minute checkout sweep (lib/checkout-sweep.ts) and the list of stores with open payment requests (#4729):
 * when that list did not read, it was taken for "no store", so a store that only takes requests was passed over and the
 * sweep's place moved on. Such a run now reads the count of open requests of each store that it would not ask anyway,
 * asks the ones that have any, and says that it failed.
 *
 * Checked against stand-ins for Stripe, the mail and Redis; nothing real is reached.
 */
import { sweepCheckouts } from "@/lib/checkout-sweep";
import { readDraft } from "@/lib/payment-request-rules";
import { createRequest, openCount, readRequest, storesWithOpenRequests, storesWithRequests } from "@/lib/payment-request-store";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

type Session = Record<string, unknown> & { id: string; created: number; status: string };
/** Each account's checkouts, newest first, listed as Stripe lists them. */
const sessions = new Map<string, Session[]>();
let lists: string[] = [];
/** The clock of a run stands still but for these: each call to Stripe and each trip to Redis takes this long. */
let [skew, stripeMs, redisMs] = [0, 0, 0];
const clock = Date.now;
const mail = installSesMailFixture({
  fallback: (input, init) => {
    const url = new URL(String(input));
    if (url.pathname !== "/v1/checkout/sessions") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
    const account = new Headers(init?.headers).get("Stripe-Account") ?? "";
    lists.push(`${account}${url.search}`);
    skew += stripeMs;
    const limit = Number(url.searchParams.get("limit") ?? 10);
    const after = url.searchParams.get("starting_after");
    const all = (sessions.get(account) ?? []).filter((row) => row.status === url.searchParams.get("status"));
    const rows = all.slice(after ? all.findIndex((row) => row.id === after) + 1 : 0);
    return new Response(JSON.stringify({ object: "list", data: rows.slice(0, limit), has_more: rows.length > limit }));
  },
});
const INDEX = "nl:payreq:stores";
const CURSOR = "nl:sweep:cursor";
const OPEN = "nl:payreq:o:";
const now = () => Math.floor(Date.now() / 1000);
const real = redis.pipeline.bind(redis);

async function newStore(handle: string, account: string): Promise<Store> {
  const owner = `${handle}@example.com`;
  await claimHandle(owner, handle, "Harbor Studio", "");
  await ensureStatsId(owner);
  await ensureStoreId(owner);
  await setStripeAccount(owner, account, true);
  await setSubscription(owner, { customerId: `cus_${handle}`, subscriptionId: `sub_${handle}`, active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(owner, { fromName: "Harbor Studio", address: "1 Main St, Portland, OR 97201" });
  return (await storeForEmail(owner))!;
}

async function fresh(): Promise<void> {
  redis.clear();
  mail.configure();
  await mail.setReady(true, { max24: 50_000, rate: 100 });
  sessions.clear();
  [skew, stripeMs, redisMs] = [0, 0, 0];
  mail.ses.length = 0;
}

type Reply = () => unknown;
/** One run, with the list of stores answered by `reply` and the stores' own counts by `count`, when given. */
async function run(reply?: Reply, count?: Reply, seconds = 20) {
  const sent: (string | number)[][] = [];
  const lines: string[] = [];
  const errors = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  lists = [];
  let trips = 0;
  const began = clock();
  Date.now = () => began + skew;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    sent.push(...commands);
    trips += 1;
    skew += redisMs;
    if (reply && commands[0]?.[0] === "SMEMBERS" && commands[0]?.[1] === INDEX) return [reply()];
    if (count && commands[0]?.[0] === "ZCARD" && String(commands[0][1]).startsWith(OPEN)) return count();
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    const said = await sweepCheckouts(Date.now() + seconds * 1000).catch(() => "stopped" as const);
    return { said, sent, trips, log: lines.join("\n"), asked: [...new Set(lists.map((q) => q.split("?")[0]))].sort() };
  } finally {
    redis.pipeline = real;
    console.error = errors;
    Date.now = clock;
  }
}
const counted = (said: Awaited<ReturnType<typeof run>>["said"]) => (said === "stopped" ? said : [said.stores, said.confirmed, said.failed]);
const letters = (to: string) => mail.ses.filter((m) => m.to.includes(to)).length;
const [IDLE, ONLY, ORDINARY] = ["acct_1Idle00000000", "acct_1RequestOnly1", "acct_1OrdinaryStr1"];
const SAID = "the list of stores with open payment requests did not read";

const UNREAD: [string, () => unknown][] = [
  ["a number", () => 12],
  ["nothing", () => null],
  ["text", () => "OK"],
  ["a list with a member that is not text", () => ["sid1", 7]],
  ["a list with an empty member", () => ["sid1", ""]],
  ["a timeout", () => { throw new Error("synthetic Redis timeout"); }],
];

/** A store that only takes requests, with one paid, and an ordinary one, with one order paid, behind `idle` stores that sell nothing. No buyer came back from Stripe. */
async function twoStores(idle = 0): Promise<{ only: Store; request: string }> {
  await fresh();
  for (let i = 0; i < idle; i += 1) await newStore(`idle${i}`, `acct_1Idle${String(i).padStart(8, "0")}`);
  const only = await newStore("requestonly", "acct_1RequestOnly1");
  const draft = readDraft({ email: "client@example.com", name: "Dana", lines: [{ text: "Coaching", quantity: 1, amount: "480" }], note: "", dueDate: "", autoReminders: 0, consent: true }, "usd", Date.now());
  if (!draft.ok) throw new Error("no draft");
  const made = await createRequest(only, draft.draft, Date.now());
  if (!made.ok) throw new Error("no request");
  const paid = { object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", created: now() - 600, currency: "usd" };
  sessions.set("acct_1RequestOnly1", [{ ...paid, id: "cs_test_requestpaid00001", amount_total: 48_000, payment_intent: "pi_RequestPaid0001", customer_details: { email: "client@example.com" }, metadata: { store: only.handle, kind: "request", request: made.request.id } }]);
  await newStore("ordinary", "acct_1OrdinaryStr1");
  const course = await addProduct("ordinary@example.com", "Weeknight Course", "Thirty dinners.", "49", null);
  if (!course.ok) throw new Error("no product");
  await setProductLink("ordinary@example.com", course.product.id, "https://example.com/course");
  sessions.set("acct_1OrdinaryStr1", [{ ...paid, id: "cs_test_ordinarypaid0001", amount_total: 4_900, customer_details: { email: "buyer@example.com" }, metadata: { store: "ordinary", product: course.product.id } }]);
  return { only, request: made.request.id };
}

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_sweep_index_only_a_stand_in";

  part("The list of stores with open payment requests not read: the stores' own counts say who is asked, and the run says it failed");
  for (const [label, reply] of UNREAD) {
    const { request } = await twoStores(1);
    const { said, log, asked } = await run(reply);
    is(`${label}: both payments confirmed, the store with nothing not asked, one failure said`, [counted(said), asked, log.includes(SAID)], [[2, 2, 1], [ORDINARY, ONLY], true]);
    is(`${label}: one receipt, one confirmation, the request written down as paid`, [letters("client@example.com"), letters("buyer@example.com"), (await readRequest(request))?.state], [1, 1, "paid"]);
    is(`${label}: the place moved on, and the store whose own count is none by then comes off the list`, await real([["GET", CURSOR], ["SMEMBERS", INDEX]]), ["0|0", []]);
  }

  part("The list read: its stores, or none");
  let { only } = await twoStores(1);
  is("the stores it holds", [...(await storesWithRequests())], [only.sid]);
  let ran = await run();
  is("both payments confirmed, no failure, and no count read but the one that takes the store off the list", [counted(ran.said), ran.log.includes(SAID), ran.sent.filter((c) => c[0] === "ZCARD").length], [[2, 2, 0], false, 1]);
  is("the store with no request open any more comes off the list", [...(await storesWithRequests())], []);
  ran = await run();
  is("an empty list is no store: only the ordinary one is read", [counted(ran.said), ran.sent.filter((c) => c[0] === "ZCARD").length], [[1, 0, 0], 0]);

  part("Neither the list nor a count read: that store may have one, so it is asked");
  for (const [label, one] of [["text", "0"], ["nothing", null], ["less than none", -1], ["a part", 0.5], ["an object", {}]] as [string, unknown][]) {
    ({ only } = await twoStores(1));
    ran = await run(() => 12, () => [0, one]);
    is(`${label} for one store: that one asked, and the one with none not`, [counted(ran.said), ran.asked], [[2, 2, 1], [ORDINARY, ONLY]]);
  }
  for (const [label, count] of [["a timeout", () => { throw new Error("synthetic Redis timeout"); }], ["a list cut short", () => [0]], ["nothing", () => null]] as [string, Reply][]) {
    await twoStores(1);
    ran = await run(() => 12, count);
    is(`${label} for all of them: every one asked`, [counted(ran.said), ran.asked], [[3, 2, 1], [IDLE, ORDINARY, ONLY]]);
  }

  part("A request whose link ended after it was paid");
  const ended = async () => {
    ({ only } = await twoStores());
    const [id] = (await real([["ZRANGEBYSCORE", `${OPEN}${only.sid}`, "-inf", "+inf"]]))[0] as string[];
    await real([["ZADD", `${OPEN}${only.sid}`, String(Date.now() - 1000), id]]);
  };
  await ended();
  is("still counted by the store, so asked and confirmed", [counted((await run(() => 12)).said), letters("client@example.com")], [[2, 2, 1], 1]);
  await ended();
  is("cleared from the store's count, as the studio's page of requests does: not asked in such a run", [await openCount(only.sid), counted((await run(() => 12)).said), letters("client@example.com")], [0, [1, 1, 1], 0]);
  is("the store stays on the list, so the next run that reads it confirms it", [[...(await storesWithRequests())], counted((await run()).said), letters("client@example.com")], [[only.sid], [2, 1, 0], 1]);

  part("Behind 400 stores that sell nothing, at 5 ms a trip to Redis and 150 ms a call to Stripe, in the job's 12 seconds");
  await twoStores(400);
  await claimHandle("unconnected@example.com", "unconnected", "Harbor Studio", "");
  await ensureStoreId("unconnected@example.com");
  [stripeMs, redisMs] = [150, 5];
  ran = await run(() => 12, undefined, 12);
  is("both payments confirmed in that one run, only their stores asked, and all the stores gone through", [counted(ran.said), ran.asked, (await real([["GET", CURSOR]]))[0]], [[2, 2, 1], [ORDINARY, ONLY], "0|0"]);
  const unread = [ran.sent.length, ran.trips];
  is("the count of each of the 401 connected stores that sell nothing, not of the one with no Stripe account, and the one that takes a store off the list", ran.sent.filter((c) => String(c[1]).startsWith(OPEN) && c[0] === "ZCARD").length, 402);
  await twoStores(400);
  await claimHandle("unconnected@example.com", "unconnected", "Harbor Studio", "");
  await ensureStoreId("unconnected@example.com");
  ran = await run();
  is("against a run that reads the list: those 401 commands more, in one trip more", [unread[0] - ran.sent.length, unread[1] - ran.trips], [401, 1]);

  part("A run that ends before all the stores: the next one goes on from there");
  ({ only } = await twoStores(60));
  redisMs = 250;
  const places: number[] = [];
  const read: number[] = [];
  let failed = 0;
  for (let i = 0; i < 20 && places.at(-1) !== 0; i += 1) {
    ran = await run(() => 12, undefined, 12);
    if (ran.said !== "stopped") failed += ran.said.failed;
    read.push(ran.sent.filter((c) => c[0] === "ZCARD" && c[1] !== `${OPEN}${only.sid}`).length);
    places.push(Number(String((await real([["GET", CURSOR]]))[0]).split("|")[1]));
  }
  is("more than one run, each further than the one before, to the end", [places.length > 1, places.every((place, i) => place === 0 ? i === places.length - 1 : place > (places[i - 1] ?? 0))], [true, true]);
  is("the counts of the stores gone through before are not read again", read, places.map((_, i) => 60 - Math.min(places[i - 1] ?? 0, 60)));
  is("both payments confirmed once, one failure said a run", [letters("client@example.com"), letters("buyer@example.com"), failed], [1, 1, places.length]);

  part("No store to count, no command");
  let trips = 0;
  redis.pipeline = (async () => { trips += 1; return []; }) as typeof redis.pipeline;
  is("none, or only stores without an id", [[...(await storesWithOpenRequests([]))], [...(await storesWithOpenRequests([""]))], trips], [[], [], 0]);
  redis.pipeline = real;
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
