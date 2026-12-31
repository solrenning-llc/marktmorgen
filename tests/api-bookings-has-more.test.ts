/**
 * Issue #4049 (Codex C2): GET /api/v1/bookings reads at most MAX_PAGES pages of the creator's completed Stripe
 * checkouts (lib/calls.ts, readCallSessions), which says `partial` when the last page read still had more behind it.
 * The API read through paidCalls, which drops that, and answered 200 with the bookings it reached as the whole list:
 * an integration synchronising bookings could miss paid ones without any sign. Now the answer says `has_more`, as
 * GET /api/v1/codes does for its newest page: true when Stripe holds older checkouts of the last 120 days that this
 * read did not reach.
 *
 * Synthetic store, key and Stripe answers only.
 */
import { readFileSync } from "node:fs";
import { type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import DevelopersPage from "@/app/developers/page";
import { GET as bookingsRead } from "@/app/api/v1/bookings/route";
import { makeKey } from "@/lib/api-keys";
import { BOOKINGS_READ } from "@/lib/api-read-rules";
import { DISPUTE_READS_PER_READING } from "@/lib/calls";
import { claimHandle, clearStripeAccount, ensureStatsId, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_api_bookings_has_more_only";

// Each page holds a real booking, so a cut reading with non-empty data must keep has_more.
const clock = Date.now();
Date.now = () => clock;
const callsSource = readFileSync("lib/calls.ts", "utf8");
const pageBound = Number(callsSource.match(/const MAX_PAGES = (\d+)/)?.[1]);
let seenSince = "";
let olderOnly = false;
let refundedCents = 0;
// How the dispute of a booking's payment ended, "none" for a payment nobody disputes and "down" when Stripe does not answer.
let dispute: "none" | "lost" | "won" | "down" = "none";
let rowsEach = 1;
let disputeReads = 0;
let alwaysMore = true;
let pages = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.pathname.endsWith("/checkout/sessions")) {
    pages += 1;
    seenSince = url.searchParams.get("created[gte]") ?? "";
    const rowAt = (at: string) => ({ id: `cs_test_HasMore${at}`, object: "checkout.session", created: Math.floor(clock / 1000) - (olderOnly ? 150 * 86400 : 1), status: "complete", payment_status: "paid", amount_total: 12000, currency: "usd", payment_intent: { id: `pi_HasMore${at}`, object: "payment_intent", latest_charge: { id: `ch_HasMore${at}`, object: "charge", amount: 12000, amount_refunded: refundedCents, refunded: refundedCents === 12000, disputed: dispute !== "none" } }, customer_details: { email: "buyer@example.com", name: "Test buyer" }, metadata: { kind: "call", store: "bookingsmore", start: String(clock + 86400000), end: String(clock + 90000000), product: "synthetic", title: "Synthetic call", tz: "UTC" } });
    const rows = Array.from({ length: rowsEach }, (_, at) => rowAt(`${pages}${"abcdefghi"[at]}`));
    return new Response(JSON.stringify({ object: "list", data: rows.filter((row) => row.created >= Number(seenSince)), has_more: alwaysMore }), { status: 200 });
  }
  if (url.pathname.endsWith("/disputes")) {
    disputeReads += 1;
    if (dispute === "down") return new Response(JSON.stringify({ error: { type: "api_error" } }), { status: 500 });
    const charge = url.searchParams.get("charge");
    return new Response(JSON.stringify({ object: "list", data: [{ id: "dp_HasMore01", object: "dispute", charge, status: dispute, amount: 12000 }], has_more: false }), { status: 200 });
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }), { status: 200 });
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  const owner = "api-bookings-more@example.com";
  await claimHandle(owner, "bookingsmore", "Bookings More", "");
  await ensureStatsId(owner);
  await setSubscription(owner, { customerId: "cus_BookingsMore01", subscriptionId: "sub_BookingsMore01", active: true, tier: "pro", cycle: "month", period: paidPeriod() });
  await setStripeAccount(owner, "acct_1BookingsMore01", true);
  const made = await makeKey((await storeForEmail(owner))!.sid, "Synthetic reader");
  if (!made.ok) throw new Error("no synthetic key");
  const get = (path: string) => bookingsRead(new Request(`https://marktmorgen.com${path}`, { headers: { Authorization: `Bearer ${made.key}` } }));

  part("Stripe still has more after the last page read: the answer says so");
  const cut = await get("/api/v1/bookings");
  const cutBody = (await cut.json()) as { data?: unknown[]; has_more?: unknown };
  is("200, with the bookings it reached", [cut.status, Array.isArray(cutBody.data)], [200, true]);
  is("has_more is true, never a complete-looking list", cutBody.has_more, true);
  is("a cut reading still has booking rows", (cutBody.data?.length ?? 0) > 0, true);
  is("it stopped at its exact page bound", pages, pageBound);
  is("the read requests only checkouts created in the last 120 days", seenSince, String(Math.floor(clock / 1000) - 120 * 86400));

  part("The developer page says what the list may leave out");
  const page = renderToStaticMarkup(DevelopersPage() as ReactElement).split("<").map((piece, at) => (at === 0 ? piece : piece.slice(piece.indexOf(">") + 1))).join("").replace(/\s+/g, " ");
  is("it counts checkouts, never promising that many bookings", page.includes(`it reads your newest ${BOOKINGS_READ.toLocaleString("en-US")} completed checkouts of the last 120 days, whatever they sold`), true);
  is("has_more: the list may not have every booking", page.includes("has_more is true when those days had more checkouts than that, so the list may not have every booking."), true);
  is("a booking made before those days is never in it", page.includes("A booking made more than 120 days ago is never in the list, whatever has_more says."), true);

  is("where to see it, and that its time there is the first one: a move is kept by Marktmorgen, not by Stripe", page.includes("You can see its checkout in your Stripe dashboard, with the time first booked."), true);
  is("the bookings whose payment went back are not in it", page.includes("The list also leaves out a booking refunded in full, and one whose payment went back to the buyer in a dispute."), true);
  is("and when such a disputed one can still be in it", page.includes(`Each read asks Stripe about ${DISPUTE_READS_PER_READING} disputes at most: past that, or if Stripe does not answer, the disputed booking stays in the list.`), true);
  is("with no Stripe connected, that nothing was read", page.includes("Without Stripe connected, it counts as one and reads no checkout: the list is empty, and has_more is not in the answer."), true);
  is("the sample answer has it too", page.includes("Pricing my first course&quot; }] } ], &quot;has_more&quot;: false }"), true);

  part("Kept with ?fields=, which shapes the rows, not the answer");
  pages = 0;
  const shaped = (await (await get("/api/v1/bookings?fields=id")).json()) as { has_more?: unknown };
  is("has_more still true", shaped.has_more, true);

  part("Control: Stripe's list ends inside the bound: has_more is false");
  alwaysMore = false;
  pages = 0;
  const whole = (await (await get("/api/v1/bookings")).json()) as { data?: unknown[]; has_more?: unknown };
  is("has_more is false, one page read", [whole.has_more, pages], [false, 1]);

  part("A booking refunded in full is left out, as the page says; one refunded in part is not");
  for (const [cents, rows] of [[12000, 0], [5000, 1]]) {
    refundedCents = cents;
    pages = 0;
    const read = (await (await get("/api/v1/bookings")).json()) as { data?: unknown[]; has_more?: unknown };
    is(`${cents} of 12000 cents refunded`, [read.data?.length, read.has_more], [rows, false]);
  }
  refundedCents = 0;

  part("A booking whose payment went back in a dispute is left out, as the page says; one Stripe does not say it of stays");
  const disputed = async (how: typeof dispute, each: number) => {
    [dispute, rowsEach, pages, disputeReads] = [how, each, 0, 0];
    const read = (await (await get("/api/v1/bookings")).json()) as { data?: unknown[] };
    return [read.data?.length, disputeReads];
  };
  is("lost: left out", await disputed("lost", 1), [0, 1]);
  is("won: in the list", await disputed("won", 1), [1, 1]);
  is("Stripe does not answer: in the list", await disputed("down", 1), [1, 1]);
  is("two more lost than a read asks about: those two are in the list", await disputed("lost", DISPUTE_READS_PER_READING + 2), [2, DISPUTE_READS_PER_READING]);
  [dispute, rowsEach] = ["none", 1];

  part("A future booking made 150 days ago is outside this window even when has_more is false");
  olderOnly = true;
  pages = 0;
  const older = (await (await get("/api/v1/bookings")).json()) as { data?: unknown[]; has_more?: unknown };
  is("false does not include bookings made before the window", [older.data?.length, older.has_more, pages], [0, false, 1]);

  part("Stripe not connected any more: nothing was read, so the empty list is never said to be whole");
  await clearStripeAccount(owner);
  pages = 0;
  const apart = await get("/api/v1/bookings");
  is("the answer of before, with no has_more", [apart.status, await apart.json(), pages], [200, { data: [] }, 0]);

  done();
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
