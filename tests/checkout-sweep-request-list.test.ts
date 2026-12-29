/**
 * The five-minute checkout sweep (lib/checkout-sweep.ts) and the list of stores with open payment requests (#4729):
 * when that list did not read, it was taken for "no store", so a store that only takes requests was passed over and the
 * sweep's place moved on. Such a run now asks every store, as if it had a request open, and says it failed: a paid
 * request and an ordinary store's paid order are both confirmed in that same run.
 *
 * What such a run costs is held here too, against the figures of tests/plan-cost-registry.ts for a store the sweep reads
 * (NOT_A_COST.MAX_PAGES_PER_STORE).
 *
 * Checked against stand-ins for Stripe, the mail and Redis; nothing real is reached.
 */
import { MAX_PAGES_PER_STORE, sweepCheckouts } from "@/lib/checkout-sweep";
import { readDraft } from "@/lib/payment-request-rules";
import { createRequest, readRequest, storesWithRequests } from "@/lib/payment-request-store";
import { addProduct, claimHandle, ensureListId, ensureStatsId, ensureStoreId, setMailSettings, setProductLink, setRecovery, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { installSesMailFixture } from "./ses-mail-fixture";

type Session = Record<string, unknown> & { id: string; created: number; status: string };
/** Each account's checkouts, newest first, listed as Stripe lists them. */
const sessions = new Map<string, Session[]>();
let lists: string[] = [];
const mail = installSesMailFixture({
  fallback: (input, init) => {
    const url = new URL(String(input));
    if (url.pathname !== "/v1/checkout/sessions") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
    const account = new Headers(init?.headers).get("Stripe-Account") ?? "";
    lists.push(`${account}${url.search}`);
    const limit = Number(url.searchParams.get("limit") ?? 10);
    const after = url.searchParams.get("starting_after");
    const all = (sessions.get(account) ?? []).filter((row) => row.status === url.searchParams.get("status"));
    const rows = all.slice(after ? all.findIndex((row) => row.id === after) + 1 : 0);
    return new Response(JSON.stringify({ object: "list", data: rows.slice(0, limit), has_more: rows.length > limit }));
  },
});
const INDEX = "nl:payreq:stores";
const CURSOR = "nl:sweep:cursor";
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

/** One run, with the list of stores answered by `reply` when given; the commands it sent and the failures it logged. */
async function run(reply?: () => unknown): Promise<{ said: Awaited<ReturnType<typeof sweepCheckouts>> | "stopped"; sent: (string | number)[][]; log: string }> {
  const sent: (string | number)[][] = [];
  const lines: string[] = [];
  const errors = console.error;
  console.error = (...args: unknown[]) => void lines.push(args.map(String).join(" "));
  lists = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    sent.push(...commands);
    return reply && commands[0]?.[0] === "SMEMBERS" && commands[0]?.[1] === INDEX ? [reply()] : real(commands);
  }) as typeof redis.pipeline;
  try {
    const said = await sweepCheckouts(Date.now() + 20_000).catch(() => "stopped" as const);
    return { said, sent, log: lines.join("\n") };
  } finally {
    redis.pipeline = real;
    console.error = errors;
  }
}
const counted = (said: Awaited<ReturnType<typeof run>>["said"]) => (said === "stopped" ? said : [said.stores, said.confirmed, said.failed]);
const letters = (to: string) => mail.ses.filter((m) => m.to.includes(to)).length;
const SAID = "the list of stores with open payment requests did not read";

const UNREAD: [string, () => unknown][] = [
  ["a number", () => 12],
  ["nothing", () => null],
  ["text", () => "OK"],
  ["a list with a member that is not text", () => ["sid1", 7]],
  ["a list with an empty member", () => ["sid1", ""]],
  ["a timeout", () => { throw new Error("synthetic Redis timeout"); }],
];

/** A store that only takes requests, with one paid, and an ordinary one, with one order paid. Nobody came back from Stripe. */
async function twoStores(): Promise<{ only: Store; request: string }> {
  await fresh();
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

  part("The list of stores with open payment requests not read: every store is asked in that run, and it says it failed");
  for (const [label, reply] of UNREAD) {
    const { only, request } = await twoStores();
    const { said, log } = await run(reply);
    is(`${label}: both stores read, both payments confirmed, one failure said`, [counted(said), log.includes(SAID)], [[2, 2, 1], true]);
    is(`${label}: one receipt, one confirmation, the request written down as paid`, [letters("client@example.com"), letters("buyer@example.com"), (await readRequest(request))?.state], [1, 1, "paid"]);
    is(`${label}: the place moved on, and the list left as it was`, await real([["GET", CURSOR], ["SMEMBERS", INDEX]]), ["0|0", [only.sid]]);
  }

  part("The list read: its stores, or none");
  const { only } = await twoStores();
  is("the stores it holds", [...(await storesWithRequests())], [only.sid]);
  let ran = await run();
  is("both payments confirmed, no failure", [counted(ran.said), ran.log.includes(SAID)], [[2, 2, 0], false]);
  is("the store with no request open any more comes off the list", await storesWithRequests(), new Set());
  ran = await run();
  is("an empty list is no store: only the ordinary one is read", counted(ran.said), [1, 0, 0]);

  part("What it costs, at the largest: a store that sells nothing and has no request, asked only in such a run");
  /** That store: orders counted, a list, reminders, and more checkouts of each kind than one run reads. */
  const crowded = async (): Promise<Store> => {
    await fresh();
    const store = await newStore("crowded", "acct_1CrowdedStre1");
    await ensureListId("crowded@example.com");
    await setRecovery("crowded@example.com", { enabled: true, address: "1 Main St, Portland, OR 97201", asks: true });
    const row = (kind: string, i: number, over: Record<string, unknown>): Session => ({
      id: `cs_test_${kind}${String(i).padStart(12, "0")}`, object: "checkout.session", status: kind, payment_status: "paid", mode: "payment", created: now() - 60 - i, currency: "usd",
      amount_total: 4_900, metadata: { store: "crowded", product: "gone1234", mm_admit: String(Math.floor(now() / 3600)) }, ...over,
    });
    sessions.set("acct_1CrowdedStre1", [
      ...Array.from({ length: 700 }, (_, i) => row("complete", i, { customer_details: { email: `c${i}@example.com` } })),
      ...Array.from({ length: 700 }, (_, i) => row("expired", i, { payment_status: "unpaid", expires_at: now() - 30 })),
    ]);
    // Confirmed and listed before, as a day's orders are in any run but the one that first sees them.
    await real(sessions.get("acct_1CrowdedStre1")!.flatMap((s) => [["SET", `nl:confirm:${s.id}`, "1"], ["SET", `nl:listed:${s.id}`, "1"]]));
    return store;
  };
  const cost = (sent: (string | number)[][]) => ({
    all: sent.length,
    walk: sent.filter((c) => String(c[1]).startsWith("nl:sweep:walk:")).length,
    holds: sent.filter((c) => c[0] === "MGET" && String(c[1]).startsWith("nl:orders:held:")).length,
    lists: lists.filter((q) => q.includes("?limit=100&status=") && q.includes("created[gte]=")).length,
  });
  await crowded();
  ran = await run();
  const usual = cost(ran.sent);
  is("the list read: that store is not asked", [counted(ran.said), usual.walk, usual.lists], [[0, 0, 0], 0, 0]);
  await crowded();
  ran = await run(() => 12);
  const asked = cost(ran.sent);
  is("not read: at most the registry's figures for a store in a run, 2 walks of MAX_PAGES_PER_STORE pages, 4 commands on their places, a read of held orders a page",
    [counted(ran.said), asked.lists, asked.walk, asked.holds], [[1, 0, 1], 2 * MAX_PAGES_PER_STORE, 4, MAX_PAGES_PER_STORE]);
  const listed = await crowded();
  await real([["SADD", INDEX, listed.sid]]);
  ran = await run();
  const settles = ran.sent.filter((c) => (c[0] === "SREM" && c[1] === INDEX) || String(c[1]).startsWith("nl:payreq:o:")).length;
  is("the same as a run with that store on the list, less the count that takes it off", [settles, asked.all], [3, cost(ran.sent).all - 3]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
