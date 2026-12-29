/**
 * The five-minute checkout sweep (lib/checkout-sweep.ts, walkDay) keeps its place in a store's checkouts of the day when
 * the page after it could not be read (#4733). Any failure, a 500 or a 429 as well, deleted the place, so the walk
 * started again from the newest and an old paid order could leave the day unread. The place is let go only when Stripe
 * says it has no session of that very id. Meanwhile the runs take turns: one from the place, one from the newest, so
 * neither today's orders nor the ones behind the place wait on a page that keeps failing.
 *
 * Checked against stand-ins for Stripe, the mail and Redis; nothing real is reached.
 */
import { sweepCheckouts } from "@/lib/checkout-sweep";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { installSesMailFixture } from "./ses-mail-fixture";

type Failure = { status: number; body: unknown } | "unreachable";
/** What the page after the place answers instead of its rows; with `everyPage`, what every page does. */
let failWith: Failure | null = null;
let everyPage = false;
/** The paid checkouts of the day, newest first, and how many Stripe hands back a page. */
let paid: Record<string, unknown>[] = [];
let size = 100;
/** Whether the time of the run ends while the newest page of a day's paid checkouts is on its way. */
let endsMidPage = false;
/** Every page asked for: its kind, and the session it starts after. */
let asked: string[] = [];
const mail = installSesMailFixture({
  fallback: (input) => {
    const url = new URL(String(input));
    if (url.pathname !== "/v1/checkout/sessions") return Response.json({ object: "list", data: [], has_more: false });
    const after = url.searchParams.get("starting_after");
    const kind = url.searchParams.get("status");
    // The walks' own pages: a buyer's other purchases are asked for elsewhere, without the settlement.
    if (url.searchParams.get("expand[]")?.endsWith("balance_transaction")) asked.push(`${kind} ${after ?? "newest"}`);
    if (endsMidPage && kind === "complete" && !after) Date.now = () => clock() + 3_600_000;
    if (failWith && (everyPage || after === PLACE_ID)) {
      if (failWith === "unreachable") throw new TypeError("fetch failed");
      return Response.json(failWith.body, { status: failWith.status });
    }
    if (kind !== "complete") return Response.json({ object: "list", data: [], has_more: false });
    const start = after ? paid.findIndex((row) => row.id === after) + 1 : 0;
    return Response.json({ object: "list", data: paid.slice(start, start + size), has_more: start + size < paid.length });
  },
});
const clock = Date.now.bind(Date);
const OWNER = "sweep-place@example.com";
const PLACE_ID = "cs_test_sweepplace0000001";
const CURSOR = "nl:sweep:cursor";
const DAY = 86_400;

async function quietly<T>(run: () => Promise<T>): Promise<T | "stopped"> {
  const log = console.error;
  console.error = () => {};
  try {
    return await run();
  } catch {
    return "stopped";
  } finally {
    console.error = log;
  }
}

async function main(): Promise<void> {
  redis.clear();
  mail.configure();
  await mail.setReady(true, { max24: 50_000, rate: 100 });
  process.env.STRIPE_SECRET_KEY = "sk_test_sweep_place_only_a_stand_in";
  await claimHandle(OWNER, "sweepplace", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestSwpPlace", true);
  await setSubscription(OWNER, { customerId: "cus_SweepPlace1", subscriptionId: "sub_SweepPlace1", active: true, tier: "pro", period: paidPeriod() });
  await setMailSettings(OWNER, { fromName: "Harbor Kitchen", address: "1 Main St, Portland, OR 97201" });
  const course = await addProduct(OWNER, "Weeknight Course", "Thirty dinners.", "49", null);
  if (!course.ok) throw new Error("no product");
  await setProductLink(OWNER, course.product.id, "https://example.com/course");
  const store = (await storeForEmail(OWNER))!;
  const now = Math.floor(Date.now() / 1000);
  const began = now - 300;
  const keys = ["complete", "expired"].map((kind) => `nl:sweep:walk:${kind}:${store.stripeAccountId}:${store.sid || store.handle}`);
  const FROM_PLACE = `${began}|${PLACE_ID}`;
  /** The place kept, and the next run's turn given to the newest. */
  const NEWEST_FIRST = `${began}!${PLACE_ID}`;
  /** One run of the job: the place left, the pages asked for, and how many failures it says; "stopped" when it threw. */
  let left: unknown = null;
  let failures: number | string = 0;
  const run = async (budget = 20_000) => {
    await redis.pipeline([["DEL", CURSOR]]);
    asked = [];
    const counts = await quietly(() => sweepCheckouts(Date.now() + budget));
    failures = counts === "stopped" ? counts : counts.failed;
    left = (await redis.pipeline([["GET", keys[0]]]))[0];
    return left;
  };
  const walkFrom = async (failure: Failure | null) => {
    await redis.pipeline([["SET", keys[0], FROM_PLACE]]);
    failWith = failure;
    try {
      return await run();
    } finally {
      failWith = null;
    }
  };
  const stripe = (status: number, message: string, type = "invalid_request_error"): Failure => ({ status, body: { error: { type, message } } });

  part("Was RED: a failure that says nothing about the place keeps it, and the next run is the newest's");
  for (const [label, failure] of [
    ["500", stripe(500, "synthetic outage", "api_error")],
    ["429", stripe(429, "synthetic limit", "rate_limit_error")],
    ["403", stripe(403, `The key has no access to '${PLACE_ID}'`)],
    ["Stripe not reached", "unreachable"],
    ["a 404 for another session", stripe(404, "No such checkout.session: 'cs_test_someotherone0001'")],
    ["a 404 for a session whose id starts with the place's", stripe(404, `No such checkout.session: '${PLACE_ID}9'`)],
    ["a 404 for a session whose id is the place's and more, after a hyphen", stripe(404, `No such checkout.session: '${PLACE_ID}-other'`)],
    ["the same, without quotes", stripe(404, `No such checkout.session: ${PLACE_ID}-other`)],
    ["the same, said by its code in other words", { status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: `There is no checkout '${PLACE_ID}-other' here` } } }],
    ["a 404 for another session, that names the place after it", stripe(404, `No such checkout.session: 'cs_test_someotherone0001'; the list was asked from '${PLACE_ID}'`)],
    ["a 400 about something else in the call", stripe(400, `Received unknown parameter beside '${PLACE_ID}'`)],
    ["a 500 that names the place", stripe(500, `No such checkout.session: '${PLACE_ID}'`, "api_error")],
    ["an answer that is no page", { status: 200, body: { object: "list" } }],
  ] as const) {
    is(label, [await walkFrom(failure), asked[0]], [NEWEST_FIRST, `complete ${PLACE_ID}`]);
  }
  part("The newest's turn is used only by a run that read them");
  await redis.pipeline([["SET", keys[0], NEWEST_FIRST]]);
  endsMidPage = true;
  is("a run whose time ends with the page on its way leaves the next one to the newest too", [await run(), asked.filter((page) => page.startsWith("complete"))], [NEWEST_FIRST, ["complete newest"]]);
  endsMidPage = false;
  Date.now = clock;
  is("(control) one that read them gives the turn back", [await run(), asked[0]], [null, "complete newest"]);

  part("A place Stripe says it does not have is let go, so the next run starts from the newest");
  for (const status of [400, 404]) is(`${status}`, await walkFrom(stripe(status, `No such checkout.session: '${PLACE_ID}'`)), null);
  is("said by its code, in other words", await walkFrom({ status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: `There is no checkout '${PLACE_ID}' here` } } }), null);
  is("a code about something else keeps it", await walkFrom({ status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: "There is no account" } } }), NEWEST_FIRST);
  is("named without quotes", await walkFrom({ status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: `There is no checkout.session ${PLACE_ID}.` } } }), null);
  is("named between brackets", await walkFrom(stripe(404, `No such checkout.session: [${PLACE_ID}]`)), null);
  is("and more said after it", await walkFrom(stripe(404, `No such checkout.session: '${PLACE_ID}'; a similar object exists in live mode, but a test mode key was used to make this request.`)), null);

  const order = (n: number) => ({ id: `cs_test_sweeporder${String(n).padStart(8, "0")}`, object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", created: now - 600 - n,
    amount_total: 4900, currency: "usd", customer_details: { email: `buyer${n}@example.com` }, metadata: { store: "sweepplace", product: course.product.id } });
  const confirmed = (n: number) => mail.ses.filter((sent) => sent.to.includes(`buyer${n}@example.com`)).length;
  /** The place's own checkout, long read: unpaid, so nothing is sent about it. */
  const anchor = { ...order(0), id: PLACE_ID, payment_status: "unpaid" };

  part("Was RED: the runs take turns while the page after the place fails, and nobody waits on it");
  // One checkout a page, so three a run (MAX_PAGES_PER_STORE): 1 to 3 are newer than the place by more than a run reads.
  size = 1;
  paid = [order(1), order(2), order(3), order(4), anchor, order(5), order(6)];
  mail.clearCaptured();
  await redis.pipeline([["SET", keys[0], FROM_PLACE]]);
  failWith = stripe(500, "synthetic outage", "api_error");
  is("run 1 asks from the place, fails, and keeps it", [await run(), asked], [NEWEST_FIRST, [`complete ${PLACE_ID}`]]);
  is("run 2 reads the newest, and the place stays where it was", [await run(), asked], [FROM_PLACE, ["complete newest", `complete ${order(1).id}`, `complete ${order(2).id}`, "expired newest"]]);
  is("today's buyers get their confirmation, and nobody behind the place yet", [1, 2, 3, 5, 6].map(confirmed), [1, 1, 1, 0, 0]);
  is("run 3 asks from the place again, and it still fails", [await run(), asked], [NEWEST_FIRST, [`complete ${PLACE_ID}`]]);
  await run();
  failWith = null;
  is("run 5, Stripe well again, reads on from the place to the end of the day, and lets it go", [await run(), asked[0]], [null, `complete ${PLACE_ID}`]);
  is("the buyers behind the place are confirmed, once, and nobody twice", [1, 2, 3, 5, 6].map(confirmed), [1, 1, 1, 1, 1]);

  part("The newest's turn");
  await redis.pipeline([["SET", keys[0], NEWEST_FIRST]]);
  failWith = stripe(500, "synthetic outage", "api_error");
  everyPage = true;
  is("Stripe down for every page: the place is kept, and the next run is its own", [await run(), asked], [FROM_PLACE, ["complete newest"]]);
  is("which fails as well: the newest's turn again", await run(), NEWEST_FIRST);
  everyPage = false;
  failWith = null;
  size = 100;
  is("the end of the day reached from the newest: every checkout was read, so the place is let go", [await run(), asked[0]], [null, "complete newest"]);
  await redis.pipeline([["SET", keys[0], `${now - 2 * 3_600}!${PLACE_ID}`]]);
  size = 1;
  const errors = console.error;
  const said: unknown[][] = [];
  await redis.pipeline([["DEL", CURSOR]]);
  console.error = (...words: unknown[]) => said.push(words);
  try {
    await sweepCheckouts(Date.now() + 20_000);
  } finally {
    console.error = errors;
  }
  is("a walk over an hour old is said in the log on this turn too", said.some((words) => String(words[0]).includes("for over an hour")), true);
  is("and the walk keeps the time it began", (await redis.pipeline([["GET", keys[0]]]))[0], `${now - 2 * 3_600}|${PLACE_ID}`);
  const life = (await redis.pipeline([["TTL", keys[0]]]))[0] as number;
  is("kept a day, as every place", life > DAY - 60 && life <= DAY, true);

  part("Was RED: a page that says more follow, and not from where, is not the end of the day");
  for (const [label, data] of [["empty", []], ["its last with no id", [{}]], ["its last with an id of something else", [{ id: "pi_notasession00001" }]]] as const) {
    is(`${label}: the place is kept, the expired checkouts are read all the same, and the run says that it failed`,
      [await walkFrom({ status: 200, body: { object: "list", data: [...data], has_more: true } }), asked, failures], [NEWEST_FIRST, [`complete ${PLACE_ID}`, "expired newest"], 1]);
  }
  await redis.pipeline([["SET", keys[0], NEWEST_FIRST]]);
  failWith = { status: 200, body: { object: "list", data: [], has_more: true } };
  everyPage = true;
  is("the same of the newest page, on its turn: the next run is the place's", await run(), FROM_PLACE);
  everyPage = false;
  failWith = null;

  part("As before");
  await redis.pipeline([["DEL", keys[0]]]);
  size = 1;
  await run();
  is("a walk with no place starts from the newest and keeps where it stopped", String(left).replace(/^\d+/, "T"), `T|${order(3).id}`);
  await run();
  is("and the next run goes on from there", asked[0], `complete ${order(3).id}`);
  paid = [order(7), anchor, order(8)];
  await redis.pipeline([["SET", keys[0], `${began}|${order(7).id}`]]);
  failWith = stripe(500, "synthetic outage", "api_error");
  is("a later page of the same run that fails: the place moved up to it, and the next run asks from there", await run(), FROM_PLACE);
  failWith = null;
  await redis.pipeline([["SET", keys[0], `soon|${PLACE_ID}`]]);
  await run();
  is("a place in another shape is no place", asked[0], "complete newest");
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
