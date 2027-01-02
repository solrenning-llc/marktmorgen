/**
 * The five-minute checkout sweep (lib/checkout-sweep.ts) and the list of stores with open payment requests (#4729):
 * when that list did not read, it was taken for "no store", so a store that only takes requests was passed over, and
 * nothing said so. A run that cannot read it now says that it failed and sweeps the other stores, and a request's page
 * at Stripe closes two hours before the day of checkouts that the sweep reads ends, so a later run still reads it.
 *
 * Checked against stand-ins for Stripe, the mail and Redis; nothing real is reached.
 */
import { sweepCheckouts } from "@/lib/checkout-sweep";
import { readDraft } from "@/lib/payment-request-rules";
import { openRequestCheckout } from "@/lib/payment-requests";
import { createRequest, openCount, readRequest, storesWithRequests } from "@/lib/payment-request-store";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setMailSettings, setProductLink, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

type Session = Record<string, unknown> & { id: string; created: number; status: string };
/** Each account's checkouts, newest first, listed as Stripe lists them. */
const sessions = new Map<string, Session[]>();
let lists: string[] = [];
/** What Stripe was asked for each checkout that a request opened. */
const opens: string[] = [];
let late = 0;
const clock = Date.now;
Date.now = () => clock() + late;
const mail = installSesMailFixture({
  fallback: (input, init) => {
    const url = new URL(String(input));
    if (url.pathname !== "/v1/checkout/sessions") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
    if (init?.method === "POST") {
      opens.push(String(init.body));
      return new Response(JSON.stringify({ id: "cs_test_requestpaid00001", object: "checkout.session", status: "open", url: "https://checkout.stripe.com/c/pay/cs_test_requestpaid00001" }));
    }
    const account = new Headers(init?.headers).get("Stripe-Account") ?? "";
    lists.push(`${account}${url.search}`);
    const limit = Number(url.searchParams.get("limit") ?? 10);
    const after = url.searchParams.get("starting_after");
    const all = (sessions.get(account) ?? []).filter((row) => row.status === url.searchParams.get("status") && row.created >= Number(url.searchParams.get("created[gte]")));
    const rows = all.slice(after ? all.findIndex((row) => row.id === after) + 1 : 0);
    return new Response(JSON.stringify({ object: "list", data: rows.slice(0, limit), has_more: rows.length > limit }));
  },
});
const INDEX = "nl:payreq:stores";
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
  mail.ses.length = 0;
}

/** One run, with the list of stores answered by `reply`, when given. */
async function run(reply?: () => unknown) {
  let read = 0;
  const errors = console.error;
  console.error = () => {};
  lists = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands[0]?.[0] === "SMEMBERS" && commands[0]?.[1] === INDEX && (read += 1) && reply) return [reply()];
    return real(commands);
  }) as typeof redis.pipeline;
  try {
    const said = await sweepCheckouts(Date.now() + 20_000).catch(() => "stopped" as const);
    return { said, read, asked: [...new Set(lists.map((q) => q.split("?")[0]))].sort() };
  } finally {
    redis.pipeline = real;
    console.error = errors;
  }
}
const counted = (said: Awaited<ReturnType<typeof run>>["said"]) => (said === "stopped" ? said : [said.stores, said.confirmed, said.failed]);
const letters = (to: string) => mail.ses.filter((m) => m.to.includes(to)).length;
const [ONLY, ORDINARY] = ["acct_1RequestOnly1", "acct_1OrdinaryStr1"];
/** Which open request the store counts, by its own list. */
const openOf = async (store: Store) => (await real([["ZRANGE", `${OPEN}${store.sid}`, 0, -1]]))[0] as string[];
const UNREAD: [string, () => unknown][] = [
  ["a number", () => 12],
  ["nothing", () => null],
  ["text", () => "OK"],
  ["a list with a member that is not text", () => ["sid1", 7]],
  ["a timeout", () => { throw new Error("synthetic Redis timeout"); }],
];

/** A store that only takes requests, with one paid, and an ordinary one, with one order paid. No buyer came back from Stripe. */
async function twoStores(): Promise<{ only: Store; request: string }> {
  await fresh();
  await newStore("ordinary", "acct_1OrdinaryStr1");
  const only = await newStore("requestonly", "acct_1RequestOnly1");
  const draft = readDraft({ email: "client@example.com", name: "Dana", lines: [{ text: "Coaching", quantity: 1, amount: "480" }], note: "", dueDate: "", autoReminders: 0, consent: true }, "usd", Date.now());
  if (!draft.ok) throw new Error("no draft");
  const made = await createRequest(only, draft.draft, Date.now());
  if (!made.ok) throw new Error("no request");
  const paid = { object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", created: now() - 600, currency: "usd" };
  sessions.set("acct_1RequestOnly1", [{ ...paid, id: "cs_test_requestpaid00001", amount_total: 48_000, payment_intent: "pi_RequestPaid0001", customer_details: { email: "client@example.com" }, metadata: { store: only.handle, kind: "request", request: made.request.id } }]);
  const course = await addProduct("ordinary@example.com", "Weeknight Course", "Thirty dinners.", "49", null);
  if (!course.ok) throw new Error("no product");
  await setProductLink("ordinary@example.com", course.product.id, "https://example.com/course");
  sessions.set("acct_1OrdinaryStr1", [{ ...paid, id: "cs_test_ordinarypaid0001", amount_total: 4_900, customer_details: { email: "buyer@example.com" }, metadata: { store: "ordinary", product: course.product.id } }]);
  return { only, request: made.request.id };
}

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_sweep_index_only_a_stand_in";

  part("The list of stores with open payment requests not read: said as failed, and the store that only takes requests waits for the next run");
  for (const [label, reply] of UNREAD) {
    const { only, request } = await twoStores();
    const { said, read, asked } = await run(reply);
    is(`${label}: the ordinary store's payment confirmed, one failure said, and the list as it was`, [counted(said), read, asked, letters("buyer@example.com"), [...(await storesWithRequests())]], [[1, 1, 1], 1, [ORDINARY], 1, [only.sid]]);
    const next = await run();
    is(`${label}: the next run confirms the request`, [counted(next.said)[1], letters("client@example.com"), letters("buyer@example.com"), (await readRequest(request))?.state], [1, 1, 1, "paid"]);
  }

  part("The last moment that a request can be paid, and the runs after it");
  {
    const { only, request } = await twoStores();
    const row = sessions.get(ONLY)![0];
    sessions.delete(ONLY);
    const opened = now();
    await openRequestCheckout(only, request, "https://marktmorgen.com");
    const closes = Number(new URLSearchParams(opens.at(-1)).get("expires_at"));
    is("Stripe is asked to close its page 22 hours after it opens", Math.abs(closes - opened - 22 * 3_600) <= 5, true);
    late = (closes - now()) * 1000;
    sessions.set(ONLY, [{ ...row, created: opened }]);
    await run(() => 12);
    late += 115 * 60_000;
    is("paid then, in a run that cannot read the list, and read almost two hours later", [counted((await run()).said)[1], letters("client@example.com"), (await readRequest(request))?.state], [1, 1, "paid"]);
    late = 0;
  }

  part("A request paid just before its link ended, in a run that cannot read the list (GPT-6.1 Terra on #6111)");
  const { only } = await twoStores();
  const [id] = await openOf(only);
  await real([["ZADD", `${OPEN}${only.sid}`, String(Date.now() - 1000), id]]);
  await run(() => 12);
  is("the store stays on the list, and its request in its count", [[...(await storesWithRequests())], await openOf(only)], [[only.sid], [id]]);
  is("the next run confirms it", [counted((await run()).said)[1], letters("client@example.com")], [1, 1]);
  await twoStores();
  await real([["SADD", INDEX, ""]]);
  is("a store with no id in the list stops nobody: the others are asked", [counted((await run()).said), letters("client@example.com")], [[2, 2, 0], 1]);

  part("The list read: its stores, or none");
  const { only: listed } = await twoStores();
  is("the stores it holds", [...(await storesWithRequests())], [listed.sid]);
  is("both payments confirmed, the list read once", [counted((await run()).said), await openCount(listed.sid)], [[2, 2, 0], 0]);
  is("the store with no request open any more comes off the list, and is not asked", [[...(await storesWithRequests())], (await run()).asked], [[], [ORDINARY]]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
