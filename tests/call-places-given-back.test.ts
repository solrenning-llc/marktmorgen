/**
 * The places a booked call holds in a store's orders come back (#3970; lib/calls.ts, holdAndCheckout and
 * confirmBooking; lib/order-admission.ts).
 *
 * Booking a call holds CALL_ORDER_UNITS of the plan's monthly orders before anything is opened. Those places were
 * never given back: a booking refused because the time was just taken opened no checkout and still held two of them
 * for 25 hours, so about a hundred refused presses paused every sale of a small plan; a checkout closed unpaid after
 * half an hour held them for the rest of the day; and a paid call was counted and held at once.
 *
 * Here: the real hold, confirmation and sweep step, with an in-memory Redis and a stand-in for Stripe. Synthetic only.
 */
import { addProduct, claimHandle, ensureStatsId, saleHandles, setProductCall, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import type { Product, Store } from "@/lib/store";
import { readListing, readProduct } from "@/lib/catalog";
import { type CallListing, confirmBooking, holdAndCheckout } from "@/lib/calls";
import { type CallSetup, zonedToUtc } from "@/lib/call-setup";
import { ADMITTED_FIELD, admitOrders, releaseExpiredHolds, settleHeldCheckout } from "@/lib/order-admission";
import { CALL_ORDER_UNITS, ORDERS_INCLUDED } from "@/lib/order-rules";
import { storeOrdersThisMonth } from "@/lib/orders";
import { runCallLockWaitsAtOnce } from "./calls-lock-wait";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const NY = "America/New_York";
const OWNER = "quay@example.com";
const ORIGIN = "https://marktmorgen.com";

type Row = { id: string; status: string; payment_status: string; metadata: Record<string, string> };
const rows: Row[] = [];
/** What Stripe answers: opening a checkout, and closing one. */
let opens: "opens" | "refuses" = "opens";
let closes: "closes" | "fails" = "closes";
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const path = url.pathname.replace(/^\/v1/, "");
  if (url.hostname === "api.resend.com") return Response.json({ id: "email_1" });
  if (init?.method === "POST" && path === "/checkout/sessions") {
    if (opens === "refuses") return Response.json({ error: { type: "invalid_request_error", message: "synthetic" } }, { status: 400 });
    const id = `cs_test_callplaces${String(rows.length + 1).padStart(8, "0")}`;
    const metadata = Object.fromEntries([...new URLSearchParams(String(init.body))].filter(([k]) => k.startsWith("metadata[")).map(([k, v]) => [k.slice(9, -1), v]));
    rows.push({ id, status: "open", payment_status: "unpaid", metadata });
    return Response.json({ id, url: `https://checkout.stripe.com/c/pay/${id}` });
  }
  if (init?.method === "POST" && path.endsWith("/expire")) {
    const row = rows.find((r) => path.includes(r.id));
    if (closes === "fails" || !row) return Response.json({ error: { type: "api_error", message: "synthetic" } }, { status: 500 });
    row.status = "expired";
    return Response.json(row);
  }
  return Response.json({ object: "list", data: [], has_more: false });
}) as typeof fetch;

/** The hold's own write, answered as not done, and an order's count, answered in no known shape, while set. */
let losing: "hold" | "count" | "" = "";
const run = redis.pipeline.bind(redis);
redis.pipeline = (async (commands: (string | number)[][]) => {
  const replies = await run(commands);
  return commands.map((c, i) => {
    if (losing === "hold" && c[0] === "EVAL" && String(c[3]).startsWith("nl:call:lock:") && String(c[4]).startsWith("nl:call:busy:")) return 0;
    if (losing === "count" && c[0] === "EVAL" && String(c[3]).startsWith("nl:orders:seen:")) return "odd";
    return replies[i];
  });
}) as typeof redis.pipeline;
runCallLockWaitsAtOnce();

const weekly = {
  kind: "weekly", minutes: 60, tz: NY, weekly: [[], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], []],
  noticeHours: 1, horizonDays: 30, bufferMinutes: 0, room: "https://example.com/room", video: false, meet: null, seats: 1, sessions: [],
} as unknown as CallSetup;

/** Distinct free hours on weekdays from two days on. */
function slots(now: number): number[] {
  const out: number[] = [];
  for (let d = 2; d < 20; d += 1) {
    const p = new Intl.DateTimeFormat("en-US", { timeZone: NY, year: "numeric", month: "2-digit", day: "2-digit", weekday: "short" }).formatToParts(new Date(now + d * DAY));
    const get = (t: string) => p.find((x) => x.type === t)?.value ?? "";
    if (get("weekday") === "Sat" || get("weekday") === "Sun") continue;
    for (let h = 0; h < 8; h += 1) out.push(zonedToUtc(Number(get("year")), Number(get("month")), Number(get("day")), 540 + h * 60, NY) as number);
  }
  return out;
}

/** Places and room held now, from the store's own hours. */
const sum = (keys: string[]) => keys.flatMap((k) => redis.run(["HVALS", k]) as string[]).reduce((total, v) => total + Number(v), 0);
const held = () => sum(redis.keys().filter((k) => k.startsWith("nl:orders:open:") && !k.endsWith(":b")));
const bytes = () => sum(redis.keys().filter((k) => k.startsWith("nl:orders:open:") && k.endsWith(":b")));

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_call_places_only";
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  const quiet = console.error;
  console.error = () => {};
  await claimHandle(OWNER, "quay", "Quay Studio", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestQuay00001", true);
  await setSubscription(OWNER, { customerId: "cus_quay00001", subscriptionId: "sub_quay00001", active: true, tier: "creator", period: paidPeriod() });
  const made = await addProduct(OWNER, "Strategy call", "", "120", null);
  if (!made.ok) throw new Error("no product");
  await setProductCall(OWNER, made.product.id, weekly);
  const store = (await storeForEmail(OWNER)) as Store;
  const call = (await readListing(store, made.product.id)) as CallListing;
  const free = slots(Date.now());
  const press = async (start: number) => {
    const product = (await readProduct(store, call.id)) as Product & { call: CallSetup };
    const result = await holdAndCheckout({ store, product, start, buyerTz: NY, origin: ORIGIN });
    return result.ok ? result.session : result.reason;
  };
  const sweep = () => releaseExpiredHolds(store, rows, saleHandles(store));
  const orders = async () => (await storeOrdersThisMonth(store)) ?? 0;
  const confirm = (session: string, start: number) => confirmBooking({ store, product: call, session, start, end: start + HOUR, buyerEmail: "ana@example.com", buyerTz: NY, amountCents: 12000, currency: "usd", origin: ORIGIN });

  part("Was RED: a time that is taken");
  const first = await press(free[0]);
  const one = bytes();
  is("(control) the first buyer's checkout is opened, and holds the call's places", [first.startsWith("cs_test_"), held(), one > 0], [true, CALL_ORDER_UNITS, true]);
  const refusals = new Set<string>();
  for (let i = 0; i < ORDERS_INCLUDED.creator / CALL_ORDER_UNITS; i += 1) refusals.add(await press(free[0]));
  is("every later press is refused, and holds nothing", [[...refusals], held(), bytes()], [["taken"], CALL_ORDER_UNITS, one]);
  is("so the store still sells", (await admitOrders(store, 1)).ok, true);
  redis.run(["DEL", ...redis.keys().filter((k) => k.startsWith("nl:orders:open:"))]);

  part("Nothing opened for another reason");
  redis.run(["SET", `nl:call:lock:${store.callsId}`, String(Date.now()), "EX", 600]);
  is("the store's diary is busy: nothing stays held", [await press(free[1]), held(), bytes()], ["taken", 0, 0]);
  redis.run(["SET", `nl:call:lock:${store.callsId}`, "in no known shape", "EX", 600]);
  is("its lock does not read: nothing stays held", [await press(free[1]), held(), bytes()], ["error", 0, 0]);
  redis.run(["DEL", `nl:call:lock:${store.callsId}`]);
  opens = "refuses";
  is("Stripe opens no checkout: nothing stays held", [await press(free[1]), held(), bytes()], ["error", 0, 0]);
  opens = "opens";

  part("A checkout nobody pays");
  const left = await press(free[1]);
  const row = rows.find((r) => r.id === left)!;
  is("it holds the places, under the hour it says", [held(), redis.run(["HGET", redis.keys().find((k) => k.startsWith("nl:orders:open:") && !k.endsWith(":b"))!, row.metadata[ADMITTED_FIELD]])], [CALL_ORDER_UNITS, String(CALL_ORDER_UNITS)]);
  is("still open, it keeps them", [await sweep(), held()], [0, CALL_ORDER_UNITS]);
  row.status = "expired";
  is("closed by Stripe: the sweep gives them all back", [await sweep(), held(), bytes()], [1, 0, 0]);

  part("A checkout whose hold was not written");
  losing = "hold";
  is("closed at Stripe for certain: its places go back", [await press(free[2]), held(), bytes()], ["error", 0, 0]);
  losing = "";
  const other = await press(free[3]);
  is("and only once: the sweep takes nothing from another buyer", [await sweep(), held()], [0, CALL_ORDER_UNITS]);
  losing = "hold";
  closes = "fails";
  is("not known to be closed: its places stay", [await press(free[4]), held()], ["error", 2 * CALL_ORDER_UNITS]);
  losing = "";
  closes = "closes";
  rows.at(-1)!.status = "expired";
  is("until the sweep reads it closed", [await sweep(), held()], [1, CALL_ORDER_UNITS]);

  part("A call paid for");
  const paid = await press(free[5]);
  const before = await orders();
  is("(control) two buyers' places", held(), 2 * CALL_ORDER_UNITS);
  losing = "count";
  await confirm(paid, free[5]).catch(() => undefined);
  losing = "";
  is("a count that is not confirmed keeps them", held(), 2 * CALL_ORDER_UNITS);
  const counted = await press(free[6]);
  const then = await orders();
  await confirm(counted, free[6]);
  is("counted: its places go back, and the others' stay", [(await orders()) - then, held(), bytes()], [CALL_ORDER_UNITS, 2 * CALL_ORDER_UNITS, 2 * one]);
  await confirm(counted, free[6]);
  is("confirmed again, or read by the sweep: nothing more", [await sweep(), held(), (await orders()) - then], [0, 2 * CALL_ORDER_UNITS, CALL_ORDER_UNITS]);
  await settleHeldCheckout(store, counted);
  is("nor when a try that stopped halfway is taken up again: they go back once", [held(), bytes()], [2 * CALL_ORDER_UNITS, 2 * one]);
  is("(control) the other checkouts are the ones still held", [other.startsWith("cs_test_"), before <= then], [true, true]);
  console.error = quiet;
  done();
}

void main();
