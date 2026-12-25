/**
 * A booking's move is told to the creator's webhooks even when it could not be queued at once (issue #3937, the part
 * left by #4099).
 *
 * moveBooking (lib/calls.ts) gave `call.moved` to emitEvent and only logged its failure. The move is noticed there and
 * nowhere else, so one passing Redis timeout and the creator's own calendar or Zapier kept the old time for good. The
 * event is now kept (lib/webhook-outbox.ts) and the five-minute job gives it to emitEvent again until it is queued,
 * once. Its person is under `buyer`, so the outbox reads that address too before it sends anything again.
 *
 * The real moveBooking, a synthetic store and buyer, the in-memory Redis, stand-ins for Stripe and the email sender.
 */
import type { CallSetup } from "@/lib/call-setup";
import { type CallListing, holdAndCheckout, moveBooking } from "@/lib/calls";
import { readListing, readProduct } from "@/lib/catalog";
import { addProduct, claimHandle, ensureListId, ensureStatsId, type Product, setProductCall, setStripeAccount, setSubscription, type Store, storeForEmail } from "@/lib/store";
import { suppressCommand } from "@/lib/suppression";
import { OUTBOX_ADMIT, OUTBOX_ERASED_ROOM_SECONDS, OUTBOX_KEEP_COMMANDS, replayKept } from "@/lib/webhook-outbox";
import { ERASURE_SECONDS } from "@/lib/waitlist";
import { addEndpoint, QUEUE_KEY } from "@/lib/webhooks";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";
import { weekdayAt } from "./weekday";

const HOUR = 3_600_000;
const NY = "America/New_York";
const OWNER = "movedtold@example.com";
const BUYER = "buyer.moved@example.com";
type Cmd = (string | number)[];

let opened = 0;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  if (url.hostname === "api.resend.com") return new Response(JSON.stringify({ id: "e1" }));
  if (init?.method === "POST" && url.pathname === "/v1/checkout/sessions") {
    opened += 1;
    const id = `cs_test_movedtold${String(opened).padStart(10, "0")}`;
    return new Response(JSON.stringify({ id, url: `https://checkout.stripe.com/c/pay/${id}` }));
  }
  return new Response(JSON.stringify({ object: "list", data: [], has_more: false }));
}) as typeof fetch;

const original = redis.pipeline.bind(redis);
/** Fails the next write of a webhook delivery once, as a Redis timeout would. */
let failDeliveryWrites = 0;
redis.pipeline = (async (commands: Cmd[]) => {
  if (failDeliveryWrites > 0 && commands.some((c) => c[0] === "SET" && String(c[1]).startsWith("nl:hooks:d:"))) {
    failDeliveryWrites -= 1;
    throw new Error("synthetic: Redis request timed out");
  }
  return original(commands);
}) as typeof redis.pipeline;

const weekly = {
  kind: "weekly", minutes: 60, tz: NY, weekly: [[], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], [[540, 1020]], []],
  noticeHours: 1, horizonDays: 30, bufferMinutes: 0, room: "https://example.com/room", video: false, meet: null, seats: 1, sessions: [],
} as unknown as CallSetup;

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_moved_told_only";
  process.env.RESEND_API_KEY = "re_test_a_stand_in_key_for_tests_only";
  await claimHandle(OWNER, "movedtold", "Moved Told", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setStripeAccount(OWNER, "acct_1MovedTold", true);
  await setSubscription(OWNER, { customerId: "cus_MovedTold00001", subscriptionId: "sub_MovedTold00001", active: true, tier: "pro", period: paidPeriod() });
  const made = await addProduct(OWNER, "Strategy call", "", "120", null);
  if (!made.ok) throw new Error("no product");
  await setProductCall(OWNER, made.product.id, weekly);
  const store = (await storeForEmail(OWNER)) as Store;
  const call = (await readListing(store, made.product.id)) as CallListing;
  const full = (await readProduct(store, call.id)) as Product & { call: CallSetup };
  is("an endpoint listens for moved bookings", (await addEndpoint(store, "https://hooks.example.com/in", ["call.moved"])).ok, true);

  const later = (minutes: number) => Date.now() + minutes * 60_000;
  const queued = async () => Number((await original([["ZCARD", QUEUE_KEY]]))[0]);
  const kept = async () => Number((await original([["ZCARD", "nl:hookout:due"]]))[0]);
  const bodies = () => redis.keys().filter((k) => k.startsWith("nl:hooks:evt:") || k.startsWith("nl:hooks:d:")).map((k) => String(redis.run(["GET", k]) ?? "")).join("\n");
  /** One call sold and moved three hours on, with the writing of its webhook failing `failures` times. */
  const move = async (day: number, failures: number) => {
    const start = weekdayAt(day, 600);
    const held = await holdAndCheckout({ store, product: full, start, buyerTz: NY, origin: "https://marktmorgen.com" });
    if (!held.ok) throw new Error(`no checkout: ${held.reason}`);
    const log = console.error;
    console.error = () => {};
    failDeliveryWrites = failures;
    const moved = await moveBooking({ store, product: call, session: held.session, booked: { start, end: start + HOUR, email: BUYER, buyerTz: NY }, start: start + 3 * HOUR, origin: "https://marktmorgen.com" });
    console.error = log;
    return { ok: moved.ok, to: new Date(start + 3 * HOUR).toISOString(), session: held.session, start: start + 3 * HOUR };
  };
  /** The same booking moved once more, an hour on. */
  const again = async (from: { session: string; start: number }) =>
    (await moveBooking({ store, product: call, session: from.session, booked: { start: from.start, end: from.start + HOUR, email: BUYER, buyerTz: NY }, start: from.start + HOUR, origin: "https://marktmorgen.com" })).ok;

  part("Control: queued at once, nothing kept");
  is("the move is done", (await move(3, 0)).ok, true);
  is("one event is queued and none kept", [await queued(), await kept()], [1, 0]);
  await original([["DEL", QUEUE_KEY]]);

  part("Redis fails while it is queued: kept, and told by the job, once");
  const second = await move(5, 1);
  is("the move itself is done all the same", second.ok, true);
  is("the event is kept, not lost", [await queued(), await kept()], [0, 1]);
  is("not tried before its time", (await replayKept(later(1), Date.now())).tried, 0);
  const told = await replayKept(later(1), later(6));
  is("the job queues it", [told.sent, await queued(), await kept()], [1, 1, 0]);
  is("with the new time", bodies().includes(second.to), true);
  is("and never twice", [(await replayKept(later(1), later(60))).tried, await queued()], [0, 1]);
  await original([["DEL", QUEUE_KEY]]);

  part("Moved again before the retry: only the later time is told");
  const first = await move(1, 1);
  is("the first move is kept, the second queued at once", [first.ok, await again(first), await queued(), await kept()], [true, true, 1, 1]);
  const passed = await replayKept(later(1), later(6));
  is("the first is let go: the later time stays the last one told", [passed.dropped, passed.sent, await queued(), await kept()], [1, 0, 1, 0]);
  await original([["DEL", QUEUE_KEY]]);

  part("The booking's move not read: tried later, never told on a guess");
  const unread = await move(2, 1);
  const moveKey = `nl:call:moved:${unread.session}`;
  const wasMoved = String(redis.run(["GET", moveKey]));
  redis.run(["SET", moveKey, "not a move"]);
  const quiet = console.error;
  console.error = () => {};
  const waits = await replayKept(later(1), later(6));
  console.error = quiet;
  is("waits", [waits.later, await queued(), await kept()], [1, 0, 1]);
  redis.run(["SET", moveKey, wasMoved]);
  is("and is told once it reads", [(await replayKept(later(1), later(120))).sent, await queued(), await kept()], [1, 1, 0]);
  await original([["DEL", QUEUE_KEY]]);

  part("A buyer deleted long before, who bought again: told");
  const print = (secondsAgo: number) => original([suppressCommand(store.listId as string, BUYER, Math.floor(Date.now() / 1000) - secondsAgo)]);
  await print(OUTBOX_ERASED_ROOM_SECONDS + 120);
  await move(4, 1);
  is("their move is told", [(await replayKept(later(1), later(6))).sent, await queued(), await kept()], [1, 1, 0]);
  await original([["DEL", QUEUE_KEY]]);
  is("a deletion counts for as long as one may run", OUTBOX_ERASED_ROOM_SECONDS, ERASURE_SECONDS);
  is("moved", (await move(9, 1)).ok, true);
  await print(OUTBOX_ERASED_ROOM_SECONDS - 120);
  is("one that may still have been running lets it go", [(await replayKept(later(1), later(6))).dropped, await queued(), await kept()], [1, 0, 0]);
  is("moved", (await move(10, 1)).ok, true);
  redis.run(["HSET", ...(suppressCommand(store.listId as string, BUYER, 1).slice(1, 3) as [string, string]), "soon"]);
  console.error = () => {};
  is("a deletion with no time that reads waits", [(await replayKept(later(1), later(6))).later, await queued(), await kept()], [1, 0, 1]);
  console.error = quiet;
  await print(0);
  await replayKept(later(1), later(120));
  is("let go once it reads", [await queued(), await kept()], [0, 0]);
  await original([["HDEL", ...(suppressCommand(store.listId as string, BUYER, 1).slice(1, 3) as [string, string])]]);

  part("What keeping one costs");
  is("the script and its four calls", OUTBOX_KEEP_COMMANDS, 1 + (OUTBOX_ADMIT.match(/redis\.call\(/g) ?? []).length);

  part("The buyer deleted from the store before the retry: let go, nothing told");
  await move(7, 1);
  is("kept", await kept(), 1);
  await original([suppressCommand(store.listId as string, BUYER, Math.floor(Date.now() / 1000))]);
  const dropped = await replayKept(later(1), later(6));
  is("let go, nothing queued", [dropped.dropped, dropped.sent, await queued(), await kept()], [1, 0, 0, 0]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
