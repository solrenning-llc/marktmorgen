/**
 * The five-minute checkout sweep (lib/checkout-sweep.ts) keeps its place when an answer it needs did not come (Codex X8):
 *
 *  - #4733: any failure of the first page after a saved place, a 500 or a 429 as well, deleted the place, so the walk
 *    started again from the newest checkouts, and an old paid order could leave the day unread. The place is let go
 *    only when Stripe says it has no session of that very id;
 *  - #4729: the list of stores with open payment requests, when it did not read, was taken for "no store": a store
 *    that only takes requests was passed over and the sweep's place moved on. The run now stops with its place kept,
 *    after the work that needs no such list.
 *
 * Checked against stand-ins for Stripe, the mail and Redis; nothing real is reached.
 */
import { sweepCheckouts } from "@/lib/checkout-sweep";
import { storesWithRequests } from "@/lib/payment-request-store";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { installSesMailFixture } from "./ses-mail-fixture";

type Failure = { status: number; body: unknown } | "unreachable";
let failWith: Failure | null = null;
let from: (string | null)[] = [];
/** The kinds of checkouts asked for, in order. */
let kinds: (string | null)[] = [];
const mail = installSesMailFixture({
  fallback: (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === "/v1/checkout/sessions") {
      const after = url.searchParams.get("starting_after");
      from.push(after);
      kinds.push(url.searchParams.get("status"));
      if (failWith && (after || everyPage)) {
        if (failWith === "unreachable") throw new TypeError("fetch failed");
        return new Response(JSON.stringify(failWith.body), { status: failWith.status });
      }
    }
    // Never answered: only the caller giving up ends it.
    if (url.pathname === "/v1/checkout/sessions" && newestHangs && !url.searchParams.get("starting_after") && url.searchParams.get("status") === "complete") {
      return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("given up", "AbortError"))));
    }
    if (url.pathname === "/v1/checkout/sessions" && newestFails && !url.searchParams.get("starting_after") && url.searchParams.get("status") === "complete") return new Response(JSON.stringify({ error: { type: "api_error", message: "synthetic outage" } }), { status: 500 });
    if (url.pathname === "/v1/checkout/sessions" && newest && url.searchParams.get("status") === "complete") return new Response(JSON.stringify({ object: "list", ...newest }));
    if (url.pathname === "/v1/checkout/sessions" && page && url.searchParams.get("status") === "complete") return new Response(JSON.stringify({ object: "list", ...page }));
    return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
  },
});
const OWNER = "sweep-place@example.com";
const PLACE_ID = "cs_test_sweepplace0000001";
/** What every page of checkouts answers instead of the empty end of the day. */
let page: { data: unknown[]; has_more: boolean } | null = null;
/** What the newest page of paid checkouts answers. */
let newest: { data: unknown[]; has_more: boolean } | null = null;
/** Whether the failure is of every page, not only the one after the place. */
let everyPage = false;
const INDEX = "nl:payreq:stores";
const PENDING_DUE = "nl:aff:pend:due";
const CURSOR = "nl:sweep:cursor";

/** Whether the newest page of paid checkouts fails, while the one after the place answers `page`. */
let newestFails = false;
/** Whether the newest page of paid checkouts is never answered. */
let newestHangs = false;
/** What the last quiet run said in the log. */
let logged: unknown[][] = [];

async function quietly<T>(run: () => Promise<T>): Promise<T | "stopped"> {
  const log = console.error;
  logged = [];
  console.error = (...said: unknown[]) => logged.push(said);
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
  const key = `nl:sweep:walk:complete:${store.stripeAccountId}:${store.sid || store.handle}`;
  const place = `${Math.floor(Date.now() / 1000) - 300}|${PLACE_ID}`;
  let failures: number | null = null;
  const walkFrom = async (failure: Failure | null, budget = 20_000) => {
    await redis.pipeline([["SET", key, place], ["DEL", CURSOR]]);
    failWith = failure;
    from = [];
    const counts = await quietly(() => sweepCheckouts(Date.now() + budget));
    failures = counts === "stopped" ? null : counts.failed;
    failWith = null;
    return (await redis.pipeline([["GET", key]]))[0];
  };
  const stripe = (status: number, message: string, type = "invalid_request_error"): Failure => ({ status, body: { error: { type, message } } });

  part("Was RED: a failure that says nothing about the place keeps it");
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
  ] as const) {
    is(`${label}: the walk asked from the place, and the place is kept`, [await walkFrom(failure), from.includes(PLACE_ID)], [place, true]);
  }
  part("A place Stripe says it does not have is let go, so the next run starts from the newest");
  for (const status of [400, 404]) is(`${status}`, await walkFrom(stripe(status, `No such checkout.session: '${PLACE_ID}'`)), null);
  is("said by its code, in other words", await walkFrom({ status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: `There is no checkout '${PLACE_ID}' here` } } }), null);
  is("a code about something else keeps it", await walkFrom({ status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: "There is no account" } } }), place);
  is("named without quotes", await walkFrom({ status: 404, body: { error: { type: "invalid_request_error", code: "resource_missing", message: `There is no checkout.session ${PLACE_ID}.` } } }), null);
  is("and more said after it", await walkFrom(stripe(404, `No such checkout.session: '${PLACE_ID}'; a similar object exists in live mode, but a test mode key was used to make this request.`)), null);
  part("Was RED (read before review): a page that says more follow, and not from where, is not the end of the day");
  for (const [label, data] of [["empty", []], ["its last with no id", [{}]], ["its last with an id of something else", [{ id: "pi_notasession00001" }]]] as const) {
    page = { data: [...data], has_more: true };
    kinds = [];
    const kept = await walkFrom(null);
    is(`${label}: the place is kept`, kept, place);
    is(`${label}: the store's expired checkouts are read all the same`, kinds, ["complete", "complete", "expired"]);
    is(`${label}: the newest page is read in this run, and only once`, from, [PLACE_ID, null, null]);
    is(`${label}: and the run says that it failed`, failures, 1);
    is(`Was RED (Gemini on #6039): ${label}: with why in the log`, logged.some((said) => said.includes("it says that more follow, and not from where")), true);
    newestFails = true;
    kinds = [];
    is(`Was RED (Terra on #6039): ${label}, and the newest page fails as well: the place is kept`, await walkFrom(null), place);
    is(`${label}: the store's expired checkouts are still read, and the run says that it failed`, [kinds, failures], [["complete", "complete", "expired"], 1]);
    newestFails = false;
  }
  page = null;
  part("Was RED (read before the conference): a page that keeps failing holds up neither today's orders nor the expired checkouts");
  const today = { id: "cs_test_sweeptoday0000001", object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", created: Math.floor(Date.now() / 1000) - 600,
    amount_total: 4900, currency: "usd", customer_details: { email: "today@example.com" }, metadata: { store: "sweepplace", product: course.product.id } };
  for (const [label, failure] of [["a 500 each run", stripe(500, "synthetic outage", "api_error")], ["Stripe not reached for that page", "unreachable"]] as const) {
    mail.clearCaptured();
    await redis.pipeline([["DEL", `nl:confirm:sent:${today.id}`]]);
    newest = { data: [{ ...today, id: `${today.id}${label.length}` }], has_more: false };
    kinds = [];
    is(`${label}: the place is kept`, await walkFrom(failure), place);
    is(`${label}: today's buyer gets the confirmation in this run`, mail.ses.filter((sent) => sent.to.includes("today@example.com")).length, 1);
    is(`${label}: the expired checkouts are read, and the run says that it failed`, [kinds.includes("expired"), failures], [true, 1]);
    is(`${label}: with the failure in the log`, logged.some((said) => said.some((text) => /^\w*Error: \S/.test(String(text)))), true);
  }
  newest = null;
  everyPage = true;
  is("Stripe answering nothing at all: the place is kept, and the store's pass stops as before", [await walkFrom(stripe(500, "synthetic outage", "api_error")), from], [place, [PLACE_ID, null]]);
  everyPage = false;
  part("Was RED (Terra on #6039): the newest page read in place of one that failed is given up at the run's deadline");
  newestHangs = true;
  for (const [label, failure, data] of [["the page after the place failed", stripe(500, "synthetic outage", "api_error"), null], ["it came, and says more follow, not from where", null, { data: [], has_more: true }]] as const) {
    page = data ? { ...data, data: [...data.data] } : null;
    const began = Date.now();
    const kept = await walkFrom(failure, 1_500);
    is(`${label}: the place is kept, and both pages were asked for`, [kept, from.slice(0, 2)], [place, [PLACE_ID, null]]);
    is(`${label}: the run ends near its 1.5 seconds, not at the 20 that a request may take`, Date.now() - began < 6_000, true);
  }
  newestHangs = false;
  page = null;
  part("The day's sessions read to the end: the place is let go, as before");
  is("no place left", await walkFrom(null), null);

  part("Was RED: the list of stores with open payment requests not read stops the run, its place kept");
  const real = redis.pipeline.bind(redis);
  const asked: string[] = [];
  for (const [label, reply] of [
    ["a number", () => 12],
    ["nothing", () => null],
    ["text", () => "OK"],
    ["a list with a member that is not text", () => ["sid1", 7]],
    ["a list with an empty member", () => ["sid1", ""]],
    ["a timeout", () => { throw new Error("synthetic Redis timeout"); }],
  ] as const) {
    await redis.pipeline([["SADD", INDEX, "request-store"], ["SET", CURSOR, "0|1"]]);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      asked.push(...commands.map((command) => String(command[1])));
      return commands[0]?.[0] === "SMEMBERS" && commands[0]?.[1] === INDEX ? [(reply as () => unknown)()] : real(commands);
    }) as typeof redis.pipeline;
    from = [];
    asked.length = 0;
    const outcome = await quietly(() => sweepCheckouts(Date.now() + 20_000));
    redis.pipeline = real;
    is(`${label}: stopped before any store, the place kept`, [outcome, from.length, (await redis.pipeline([["GET", CURSOR]]))[0]], ["stopped", 0, "0|1"]);
    is(`${label}: the affiliate links that wait, no store's to open, are read all the same`, asked.includes(PENDING_DUE), true);
  }
  part("The list read: its stores, or none");
  is("the stores it holds", [...(await storesWithRequests())], ["request-store"]);
  await redis.pipeline([["DEL", INDEX], ["DEL", CURSOR]]);
  is("an empty list is no store, and the sweep goes on", [(await storesWithRequests()).size, (await quietly(() => sweepCheckouts(Date.now() + 20_000))) !== "stopped"], [0, true]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
