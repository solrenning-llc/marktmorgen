/**
 * More lost disputes in a job's window than one run may read (review of
 * #2129, inbox C4-15 (3)(c)). Stripe lists the closing events newest first:
 * without a place kept across runs, every run read the same newest pages,
 * `complete` stayed false and the jobs' place never moved. With the cursor
 * (lib/refunds.ts, lostCursorKey), the next run reads on from where the last
 * stopped, and the run that reaches the end hands back the newest closing of
 * the whole sweep, so the job's place moves past every page read.
 */
import { LOST_DISPUTE_PAGES, lostCursorKey, lostDisputesSince } from "@/lib/refunds";
import { markRefundedReviews } from "@/lib/review-proof";
import { syncMeetings } from "@/lib/call-meetings";
import { MEET_STORES } from "@/lib/meet-links";
import { StripeError } from "@/lib/stripe-account";
import { revokeRefunded } from "@/lib/licence-keys";
import { KIND } from "@/lib/catalog";
import type { Store } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

process.env.STRIPE_SECRET_KEY = "sk_test_lost_dispute_cursor_only";
const ACCOUNT = "acct_1TestCursor0001";
const NOW = Math.floor(Date.now() / 1000);
// The jobs read the clock: runs five minutes apart, as the schedule makes them.
const realNow = Date.now;
let shift = 0;
Date.now = () => realNow() + shift;
const TOTAL = 100 * LOST_DISPUTE_PAGES + 200;
// Newest first, as Stripe lists them.
const events = Array.from({ length: TOTAL }, (_, i) => ({
  id: `evt_Cursor${String(i).padStart(6, "0")}`,
  object: "event",
  type: "charge.dispute.closed",
  created: NOW - i * 60,
  data: { object: { id: `du_${i}`, object: "dispute", status: "lost", charge: `ch_Cursor${String(i).padStart(6, "0")}`, payment_intent: `pi_Cursor${String(i).padStart(6, "0")}` } },
}));
let reads = 0;
const lookedUp = new Set<string>();
let refundsList: Record<string, unknown>[] = [];
let eventsOn = true;
let eventsDown = false;
/** A page given as it is, in place of the events. */
let pageAs: { data: unknown[]; has_more: boolean } | null = null;
/** The same, only for the page after the first two hundred events. */
let pageAfter: { data: unknown[]; has_more: boolean } | null = null;
/** How Stripe refuses to go on from an event it no longer has. */
let refusedWith = 0;
let refusedAs = "resource_missing";
/** What its answer names: the parameter, or the event in its sentence. */
let names: (after: string) => { param?: string; message: string } = () => ({ param: "starting_after", message: "Synthetic refusal" });
/** A page after the first whose body is null. */
let nothing = false;
/** The same of the newest page, which begins at no event. */
let newestToo = false;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.pathname === "/v1/checkout/sessions" && url.searchParams.get("payment_intent")) lookedUp.add(String(url.searchParams.get("payment_intent")));
  if (url.pathname === "/v1/refunds") {
    // As Stripe lists them: only those created at or after the asked time.
    const gte = Number(url.searchParams.get("created[gte]") ?? 0);
    return new Response(JSON.stringify({ object: "list", data: refundsList.filter((r) => Number(r.created) >= gte), has_more: false }));
  }
  // A payment answers as Stripe gives one (an object with its id and metadata), never as a list: the license key job
  // reads a payment of another shape as unknown and leaves its refund unread (Claude 4's second review of #2868).
  const intent = /^\/v1\/payment_intents\/(pi_[A-Za-z0-9]+)$/.exec(url.pathname)?.[1];
  if (intent) return new Response(JSON.stringify({ id: intent, object: "payment_intent", metadata: {} }));
  if (url.pathname !== "/v1/events") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
  if (url.pathname === "/v1/events" && eventsDown) return new Response(JSON.stringify({ error: { message: "down" } }), { status: 500 });
  if (!eventsOn || url.searchParams.get("type") !== "charge.dispute.closed") return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
  reads += 1;
  if (pageAs) return new Response(JSON.stringify({ object: "list", ...pageAs }));
  const after = url.searchParams.get("starting_after");
  if (refusedWith && (after || newestToo)) return new Response(JSON.stringify({ error: { type: "invalid_request_error", ...(refusedAs ? { code: refusedAs } : {}), ...names(String(after)) } }), { status: refusedWith });
  if (nothing && after) return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
  if (pageAfter && after === events[199].id) return new Response(JSON.stringify({ object: "list", ...pageAfter }));
  const from = after ? events.findIndex((e) => e.id === after) + 1 : 0;
  const limit = Number(url.searchParams.get("limit") ?? 10);
  const data = events.slice(from, from + limit);
  return new Response(JSON.stringify({ object: "list", data, has_more: from + limit < events.length }));
}) as typeof fetch;

async function main(): Promise<void> {
  redis.clear();
  const since = NOW - 86_400;
  const key = lostCursorKey("keys", "s".repeat(32));
  const seen = new Set<string>();

  part("Without a place kept, the same newest pages every run");
  const first = await lostDisputesSince(ACCOUNT, since);
  const again = await lostDisputesSince(ACCOUNT, since);
  is("each run reads the newest pages and is never complete", [first.complete, again.complete, first.rows[0].id === again.rows[0].id], [false, false, true]);

  part("With the job's place kept");
  reads = 0;
  const one = await lostDisputesSince(ACCOUNT, since, Number.POSITIVE_INFINITY, LOST_DISPUTE_PAGES, key);
  is("reading keeps no place by itself: only the job's confirmation does (review of #2158)", (await redis.pipeline([["GET", key]]))[0], null);
  await one.commit();
  for (const row of one.rows) seen.add(String(row.id));
  is("the first run reads as many pages as it may, not complete, and keeps where it stopped", [one.complete, one.rows.length, reads, typeof (await redis.pipeline([["GET", key]]))[0]], [false, 100 * LOST_DISPUTE_PAGES, LOST_DISPUTE_PAGES, "string"]);
  const two = await lostDisputesSince(ACCOUNT, since, Number.POSITIVE_INFINITY, LOST_DISPUTE_PAGES, key);
  await two.commit();
  for (const row of two.rows) seen.add(String(row.id));
  is("the next run reads on from there and reaches the end", [two.complete, two.rows.length, two.rows.some((r) => one.rows.some((o) => o.id === r.id))], [true, 200, false]);
  is("every lost dispute read once, across the two runs", seen.size, TOTAL);
  is("the end hands back the newest closing of the whole sweep, so the job's place moves past every page", two.newest, NOW);
  is("and the place is let go", (await redis.pipeline([["GET", key]]))[0], null);

  part("A closing event dated ahead of the clock cannot complete a sweep or move the review job");
  const future = { ...events[0], id: "evt_CursorFuture01", created: NOW + 86_400 };
  const savedEvents = events.splice(0, events.length, future);
  try {
    const forward = await lostDisputesSince(ACCOUNT, since);
    is("an out-of-window page is incomplete and contains no trusted closing", [forward.complete, forward.rows.length], [false, 0]);
    const futureStats = "f".repeat(32);
    const futureShop = { statsId: futureStats, stripeAccountId: ACCOUNT, handle: "future-reviews" } as unknown as Store;
    const futurePlace = `nl:rev:refunds:since:${futureStats}`;
    await redis.pipeline([["SET", futurePlace, String(NOW - 200)]]);
    await markRefundedReviews(futureShop, Date.now() + 60_000);
    is("the job keeps its previous anchor", Number((await redis.pipeline([["GET", futurePlace]]))[0]), NOW - 200);
    events[0] = { ...future, created: NOW - 5 };
    await markRefundedReviews(futureShop, Date.now() + 60_000);
    is("a healthy closing advances it normally", Number((await redis.pipeline([["GET", futurePlace]]))[0]), NOW - 5);
  } finally {
    events.splice(0, events.length, ...savedEvents);
  }

  part("The review job keeps its place too (inbox C4-21)");
  const statsId = "r".repeat(32);
  const shop = { statsId, stripeAccountId: ACCOUNT, handle: "cursor-shop" } as unknown as Store;
  const placeKey = `nl:rev:refunds:since:${statsId}`;
  await markRefundedReviews(shop, Date.now() + 60_000);
  const started = Number((await redis.pipeline([["GET", placeKey]]))[0]);
  is("its first run is not complete, so it keeps only the window it started from (review of #2158)", started > 0 && started <= NOW - 29 * 86_400, true);
  shift += 5 * 60_000;
  await markRefundedReviews(shop, Date.now() + 60_000);
  is("its next run, five minutes later, reads on in that window, reaches the end and moves its place past the newest closing", Number((await redis.pipeline([["GET", placeKey]]))[0]), NOW);

  part("A dispute that closes while a sweep goes on over several runs (review of #2158, inbox C4-24)");
  // A run that went on from a kept place reads only older pages: its job may not move past the newest closing the
  // sweep read, or a dispute closed meanwhile, older than a refund read in that run, would never be read.
  const late = "q".repeat(32);
  const lateShop = { statsId: late, stripeAccountId: ACCOUNT, handle: "cursor-late" } as unknown as Store;
  const latePlace = `nl:rev:refunds:since:${late}`;
  await markRefundedReviews(lateShop, Date.now() + 60_000);
  const newer = { ...events[0], id: "evt_CursorNewer01", created: NOW + 120, data: { object: { ...events[0].data.object, id: "du_newer", charge: "ch_CursorNewer01", payment_intent: "pi_CursorNewer01" } } };
  events.unshift(newer);
  refundsList = [{ id: "re_CursorLater01", object: "refund", status: "succeeded", created: NOW + 3_600, payment_intent: "pi_CursorLater01", charge: { object: "charge", refunded: false, amount: 100, amount_refunded: 10 } }];
  await markRefundedReviews(lateShop, Date.now() + 60_000);
  is("the run that went on from the kept place moves the place no further than the newest closing it read", Number((await redis.pipeline([["GET", latePlace]]))[0]) <= NOW, true);
  reads = 0;
  const top = await lostDisputesSince(ACCOUNT, Number((await redis.pipeline([["GET", latePlace]]))[0]) - 300);
  is("so the next run reads from the top, where the dispute that closed meanwhile is", top.rows.some((r) => r.id === "evt_CursorNewer01"), true);
  events.shift();
  refundsList = [];

  part("Through a real job with a limit on its lookups (review of #2158, inbox C4-24)");
  // The call job asks Stripe about at most REFUND_LOOKUPS payments a run: a place kept on reading alone skipped every
  // row past them, and they were never read again. Kept only once every row read is handled, each is looked up.
  const callsId = "c".repeat(16);
  const callStore = { statsId: "m".repeat(32), callsId, stripeAccountId: ACCOUNT, handle: "cursor-calls", previousHandles: [] } as unknown as Store;
  await redis.pipeline([["ZADD", MEET_STORES, Date.now() + 86_400_000, `${callsId}|cursor-calls`]]);
  lookedUp.clear();
  await syncMeetings(async (handle) => (handle === "cursor-calls" ? callStore : null), Date.now() + 60_000, "https://marktmorgen.com");
  is("a run that could look up only some of the rows it read keeps no place past the others", [lookedUp.size < 100 * LOST_DISPUTE_PAGES, (await redis.pipeline([["GET", lostCursorKey("meet", callsId)]]))[0]], [true, null]);
  for (let run = 0; run < 2 * TOTAL && lookedUp.size < TOTAL; run += 1) {
    await syncMeetings(async (handle) => (handle === "cursor-calls" ? callStore : null), Date.now() + 60_000, "https://marktmorgen.com");
  }
  is("every lost dispute's payment is looked up, across as many runs as it takes", lookedUp.size, TOTAL);

  part("A lost dispute with no payment to look up (review of #2158)");
  // A charge made without a payment intent (the older Charges API, on the creator's own account) closes a dispute
  // Stripe lists like any other. Left unread, it failed every run's confirmation: the place was never kept, the
  // rows past the first pages never read, and the job's place never moved.
  events[7].data.object.payment_intent = null as unknown as string;
  const keysStore = { statsId: "k".repeat(32), stripeAccountId: ACCOUNT, handle: "cursor-keys", previousHandles: [], catalog: { items: [{ id: "keyproduct", kind: KIND.paid | KIND.keys }] } } as unknown as Store;
  const keysPlace = `nl:keys:${keysStore.statsId}:refunds:since`;
  lookedUp.clear();
  for (let run = 0; run < 4 * TOTAL && Number((await redis.pipeline([["GET", keysPlace]]))[0]) !== NOW; run += 1) {
    shift += 5 * 60_000;
    await revokeRefunded(keysStore, Date.now() + 60_000);
  }
  is("the license key job looks up every other lost dispute's payment", lookedUp.size, TOTAL - 1);
  is("and its place moves past the newest closing", Number((await redis.pipeline([["GET", keysPlace]]))[0]), NOW);
  // A run that ends unsure (here, out of time at once) leaves a place it cannot move as it is, and the refunds already
  // read always outlive it, so none is ever taken for new and revoked again (reviews of #2158).
  await redis.pipeline([["EXPIRE", keysPlace, 1_000]]);
  await revokeRefunded(keysStore, Date.now() - 1);
  const [kept, ttl, keysSeenTtl] = await redis.pipeline([["GET", keysPlace], ["TTL", keysPlace], ["TTL", `nl:keys:${keysStore.statsId}:refunds:seen`]]);
  is("an unsure run leaves the place as it is", [Number(kept), Number(ttl) <= 1_000], [NOW, true]);
  is("and the refunds already read live at least as long as the place", Number(keysSeenTtl) >= Number(ttl), true);
  const noPayCalls = "d".repeat(16);
  const noPayStore = { statsId: "n".repeat(32), callsId: noPayCalls, stripeAccountId: ACCOUNT, handle: "cursor-nopay", previousHandles: [] } as unknown as Store;
  await redis.pipeline([["ZADD", MEET_STORES, Date.now() + 86_400_000, `${noPayCalls}|cursor-nopay`]]);
  lookedUp.clear();
  for (let run = 0; run < 2 * TOTAL && lookedUp.size < TOTAL - 1; run += 1) {
    shift += 5 * 60_000;
    await syncMeetings(async (handle) => (handle === "cursor-nopay" ? noPayStore : null), Date.now() + 60_000, "https://marktmorgen.com");
  }
  is("the call job looks up every other one too", lookedUp.size, TOTAL - 1);
  // The run of the last lookup may stop mid-sweep; the next ones read on from the kept place to the end.
  const callsPlace = `nl:meet:rf:${noPayCalls}:since`;
  for (let run = 0; run < LOST_DISPUTE_PAGES && Number((await redis.pipeline([["GET", callsPlace]]))[0]) < NOW; run += 1) {
    shift += 5 * 60_000;
    await syncMeetings(async (handle) => (handle === "cursor-nopay" ? noPayStore : null), Date.now() + 60_000, "https://marktmorgen.com");
  }
  is("and its place moves past the newest closing", Number((await redis.pipeline([["GET", callsPlace]]))[0]) >= NOW, true);
  events[7].data.object.payment_intent = `pi_Cursor${String(7).padStart(6, "0")}`;

  part("The review and call jobs leave a place they cannot move, and the refunds they read outlive it (reviews of #2158)");
  for (const [label, key, seen, run] of [
    ["review", placeKey, `nl:rev:refunds:seen:${statsId}`, () => markRefundedReviews(shop, Date.now() + 60_000)],
    ["call", callsPlace, `nl:meet:rf:${noPayCalls}:seen`, () => syncMeetings(async (handle) => (handle === "cursor-nopay" ? noPayStore : null), Date.now() + 60_000, "https://marktmorgen.com")],
  ] as const) {
    // The closing events cannot be read, so the run ends unsure.
    const [before] = await redis.pipeline([["GET", key]]);
    await redis.pipeline([["SADD", seen, "re_KeptForTheTest"], ["EXPIRE", key, 1_000], ["EXPIRE", seen, 1_000]]);
    eventsDown = true;
    await run();
    eventsDown = false;
    const [after, placeTtl, seenTtl] = await redis.pipeline([["GET", key], ["TTL", key], ["TTL", seen]]);
    // Rule 23 (pre-review of claude5/call-refunds-confirmed): the call job now reads its refunds in a pass and writes
    // the place it cannot move again at the end of each pass, its time renewed, so a refund held for later (the owner's
    // decision 18) never lets it lapse; the review job still leaves it as it is.
    const renewed = label === "call";
    is(`the ${label} job, unsure: the same place, ${renewed ? "its time renewed" : "left as it is"}, and the read refunds at least as long`, [after, Number(placeTtl) <= 1_000, Number(seenTtl) >= Number(placeTtl)], [before, !renewed, true]);
  }

  part("A first run that could not look up every refund keeps its window (review of #2158)");
  // The call job asks about at most REFUND_LOOKUPS payments a run. A store with no place yet had its place moved past
  // every refund the first run listed, also those it never looked up: they were never read again.
  eventsOn = false;
  const firstCalls = "e".repeat(16);
  const firstStore = { statsId: "f".repeat(32), callsId: firstCalls, stripeAccountId: ACCOUNT, handle: "cursor-first", previousHandles: [] } as unknown as Store;
  await redis.pipeline([["ZADD", MEET_STORES, Date.now() + 86_400_000, `${firstCalls}|cursor-first`]]);
  const nowAt = Math.floor(Date.now() / 1000);
  refundsList = Array.from({ length: 15 }, (_, i) => ({
    id: `re_CursorFirst${String(i).padStart(3, "0")}`,
    object: "refund",
    status: "succeeded",
    created: nowAt - 3_600 * (i + 1),
    payment_intent: `pi_CursorFirst${String(i).padStart(3, "0")}`,
    charge: { object: "charge", refunded: true, amount: 100, amount_refunded: 100 },
  }));
  lookedUp.clear();
  for (let run = 0; run < 5; run += 1) {
    shift += 5 * 60_000;
    await syncMeetings(async (handle) => (handle === "cursor-first" ? firstStore : null), Date.now() + 60_000, "https://marktmorgen.com");
  }
  is("every refund's payment is looked up, across the runs", refundsList.every((r) => lookedUp.has(String(r.payment_intent))), true);
  refundsList = [];
  eventsOn = true;

  part("Was RED: a page that promises more and gives no place to go on from is not the end (#4740)");
  const odd = lostCursorKey("keys", "u".repeat(32));
  const readOdd = async () => {
    const read = await lostDisputesSince(ACCOUNT, since, Number.POSITIVE_INFINITY, 1, odd);
    await read.commit();
    return [read.complete, read.resumed, (await redis.pipeline([["GET", odd]]))[0]];
  };
  await redis.pipeline([["DEL", odd]]);
  pageAs = { data: [], has_more: true };
  is("an empty first page: not complete, no place kept", await readOdd(), [false, false, null]);
  pageAs = null;
  await readOdd();
  const [saved] = await redis.pipeline([["GET", odd]]);
  for (const [name, data] of [
    ["empty", []],
    ["that ends on the very event it began after", [events[99]]],
    ["whose last id is not an event's", [{ ...events[100], id: "du_NotAnEvent01" }]],
    ["whose last id is too short to go on from", [{ ...events[100], id: "evt_1" }]],
  ] as const) {
    pageAs = { data: [...data], has_more: true };
    is(`a page ${name}: not complete, and the place that led there is let go`, await readOdd(), [false, true, null]);
    pageAs = null;
    is("the next run starts from the newest, and keeps its place again", await readOdd(), [false, false, saved]);
  }
  for (const [name, as] of [
    ["with a row that does not read", { data: [{ ...events[100], data: null }], has_more: true }],
    ["that does not say whether more follow", { data: [events[100]], has_more: "yes" }],
    ["with no rows of its own", { data: null, has_more: false }],
  ] as const) {
    pageAs = as as unknown as typeof pageAs;
    is(`a page ${name}: the same (read before review)`, await readOdd(), [false, true, null]);
    pageAs = null;
    is("the next run starts from the newest, and keeps its place again", await readOdd(), [false, false, saved]);
  }
  for (const status of [400, 404]) {
    refusedWith = status;
    is(`Stripe refuses to go on from the place kept (${status}): the same (read before review)`, await readOdd(), [false, true, null]);
    refusedWith = 0;
    is("the next run starts from the newest, and keeps its place again", await readOdd(), [false, false, saved]);
  }
  nothing = true;
  is("a page whose body is null: the same (GPT-6.1 Terra)", await readOdd(), [false, true, null]);
  nothing = false;
  is("the next run starts from the newest, and keeps its place again", await readOdd(), [false, false, saved]);
  await redis.pipeline([["DEL", odd]]);
  refusedWith = 400;
  newestToo = true;
  is("control: refused with no place to blame, it is a failed read", await readOdd().then(() => "read", () => "thrown"), "thrown");
  refusedWith = 0;
  newestToo = false;
  await readOdd();
  for (const [status, code] of [[401, "resource_missing"], [403, "resource_missing"], [429, "resource_missing"], [500, "resource_missing"], [400, "parameter_unknown"], [404, "url_invalid"], [400, ""]] as const) {
    refusedWith = status;
    refusedAs = code;
    const thrown = await readOdd().then(() => "read", () => "thrown");
    is(`control: ${status} ${code || "with no code"} says nothing of the place, which is kept`, [thrown, (await redis.pipeline([["GET", odd]]))[0]], ["thrown", saved]);
    refusedWith = 0;
    refusedAs = "resource_missing";
  }
  const asked = names;
  const thrownFor = async () => readOdd().then(() => "read", (error: unknown) => (error instanceof StripeError ? `${error.status} ${error.code}` : "another error"));
  const elsewhere = { message: "No such account: 'acct_other'" };
  for (const status of [400, 404]) {
    for (const [what, answer] of [["another resource, named by its parameter", { param: "account", ...elsewhere }], ["another resource, with no parameter named", elsewhere], ["nothing", { message: "" }], ["nothing, in a sentence that is not text", { message: 7 as unknown as string }]] as const) {
      refusedWith = status;
      names = () => answer;
      is(`control: ${status} resource_missing that names ${what} says nothing of the place, which is kept, and Stripe's own error is thrown (GPT-6.1 Terra)`, [await thrownFor(), (await redis.pipeline([["GET", odd]]))[0]], [`${status} resource_missing`, saved]);
    }
    names = (after) => ({ message: `No such event: '${after}'` });
    is(`${status}, the event named in Stripe's sentence alone: the place is let go`, await readOdd(), [false, true, null]);
    refusedWith = 0;
    names = asked;
    await readOdd();
  }
  pageAfter = { data: null, has_more: true } as unknown as typeof pageAfter;
  const cut = await lostDisputesSince(ACCOUNT, since, Number.POSITIVE_INFINITY, LOST_DISPUTE_PAGES, odd);
  await cut.commit();
  pageAfter = null;
  is("one that does not read on a later page: the place this run came to is kept", [cut.complete, String((await redis.pipeline([["GET", odd]]))[0]).split("|")[1]], [false, events[199].id]);
  await redis.pipeline([["SET", odd, saved as string]]);
  pageAs = { data: [events[99]], has_more: true };
  reads = 0;
  await lostDisputesSince(ACCOUNT, since, Number.POSITIVE_INFINITY, LOST_DISPUTE_PAGES, odd);
  is("a page that ends where it began is asked for once, never again and again", reads, 1);
  pageAs = null;
  const onward = await lostDisputesSince(ACCOUNT, since, Number.POSITIVE_INFINITY, 1, odd);
  is("the next whole page goes on from where the sweep left off", onward.rows[0].id, events[100].id);
  pageAfter = { data: [], has_more: true };
  const further = await lostDisputesSince(ACCOUNT, since, Number.POSITIVE_INFINITY, LOST_DISPUTE_PAGES, odd);
  await further.commit();
  pageAfter = null;
  is("stopped on a later page: the place this run came to is kept", [further.complete, String((await redis.pipeline([["GET", odd]]))[0]).split("|")[1]], [false, events[199].id]);
  await redis.pipeline([["SET", odd, saved as string]]);
  pageAs = { data: [], has_more: false };
  is("an empty page with no more is the end: complete, and the place is let go", await readOdd(), [true, true, null]);
  pageAs = null;

  part("A place of another window is never followed");
  await (await lostDisputesSince(ACCOUNT, since, Number.POSITIVE_INFINITY, LOST_DISPUTE_PAGES, key)).commit();
  const other = await lostDisputesSince(ACCOUNT, since - 60, Number.POSITIVE_INFINITY, LOST_DISPUTE_PAGES, key);
  is("a run with another window starts from the newest", other.rows[0].id, events[0].id);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
