/**
 * A store that looks full only because of checkouts left unpaid (#3970). Every checkout opened holds a place in the
 * plan's figure of orders, and one nobody pays gave it back only when Stripe closed it, a day later: on the Store plan
 * 200 checkouts opened and left were enough to turn every buyer away for a day, and it could be done again each day.
 * Now the next buyer's admission closes, at Stripe, the ones opened over half an hour before, and takes a place back.
 *
 * The figure is a ceiling of cost, so what matters as much is what is never given back: a checkout Stripe did not close,
 * one that is not ours, one opened a moment ago. Synthetic; Stripe is a stand-in for fetch.
 */
import { ABANDONED_CLOSED_MOST, ABANDONED_EVERY_SECONDS, ABANDONED_PAGES, ABANDONED_SECONDS, ADMITTED_FIELD, admitOrders, holdCheckout, settleAdmitted } from "@/lib/order-admission";
import { ORDERS_INCLUDED } from "@/lib/order-rules";
import { dataKey } from "@/lib/store-data";
import { dataRoomFor, orderDataBytes } from "@/lib/store-data-rules";
import { allowanceWindow } from "@/lib/allowance-window";
import { readListing } from "@/lib/catalog";
import { packageCheckout } from "@/lib/call-packages";
import type { CallSetup } from "@/lib/call-setup";
import { addProduct, claimHandle, ensureStatsId, setCallPackage, setProductCall, setStripeAccount, setSubscription, storeForEmail, type Store } from "@/lib/store";
import { notePlace } from "@/lib/paypal-places";
import { store as redis } from "./redis-stub";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";

const LIMIT = ORDERS_INCLUDED.creator;
// Half past an hour, moved by hand.
let clock = Math.floor(Date.now() / 3_600_000) * 3_600_000 + 30 * 60_000;
Date.now = () => clock;
const minutes = (n: number) => {
  clock += n * 60_000;
};

type Session = { id: string; created: number; status: string; payment_status: string; metadata: Record<string, string> };
let sessions: Session[] = [];
/** What Stripe was asked: "list" or the id it was asked to close. */
let asked: string[] = [];
/** What Stripe answers a request to close: by default it closes it. */
let closing: (row: Session) => Response = close;
let listing: () => Response | null = () => null;
function close(row: Session): Response {
  row.status = "expired";
  return Response.json(row);
}
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.hostname !== "api.stripe.com") return new Response("{}", { status: 404 });
  const one = /^\/v1\/checkout\/sessions\/([^/]+)\/expire$/.exec(url.pathname);
  if (one && init?.method === "POST") {
    asked.push(one[1]);
    const row = sessions.find((s) => s.id === one[1]);
    if (!row || row.status !== "open") return Response.json({ error: { type: "invalid_request_error", message: "Only Checkout Sessions with a status in [\"open\"] can be expired." } }, { status: 400 });
    return closing(row);
  }
  if (url.pathname === "/v1/checkout/sessions" && init?.method === "POST") {
    const body = new URLSearchParams(String(init.body));
    const metadata = Object.fromEntries([...body].flatMap(([k, v]) => (/^metadata\[.+\]$/.test(k) ? [[k.slice(9, -1), v]] : [])));
    const row: Session = { id: `cs_test_pack${String((n += 1)).padStart(12, "0")}`, created: Math.floor(clock / 1000), status: "open", payment_status: "unpaid", metadata };
    sessions.push(row);
    return Response.json({ ...row, url: "https://checkout.stripe.com/c/pay/test" });
  }
  if (url.pathname === "/v1/checkout/sessions") {
    asked.push("list");
    const status = url.searchParams.get("status");
    const until = Number(url.searchParams.get("created[lte]"));
    const rows = sessions.filter((s) => s.status === status && s.created <= until).sort((a, b) => b.created - a.created);
    const from = rows.findIndex((s) => s.id === url.searchParams.get("starting_after")) + 1;
    const limit = Number(url.searchParams.get("limit"));
    return listing() ?? Response.json({ object: "list", data: rows.slice(from, from + limit), has_more: rows.length > from + limit });
  }
  return Response.json({ object: "list", data: [], has_more: false });
}) as typeof fetch;

let n = 0;
let store: Store;
async function freshStore(): Promise<void> {
  redis.clear();
  sessions = [];
  asked = [];
  closing = close;
  listing = () => null;
  await claimHandle("full@example.com", "fullstore", "Harbor Kitchen", "");
  await ensureStatsId("full@example.com");
  await setStripeAccount("full@example.com", "acct_1TestFullStor1", true);
  await setSubscription("full@example.com", { customerId: "cus_FullStore1", subscriptionId: "sub_FullStore1", active: true, tier: "creator", period: paidPeriod(clock) });
  store = (await storeForEmail("full@example.com"))!;
}
const buyer = async () => {
  const admitted = await admitOrders(store, 1, clock);
  return admitted.ok ? "admitted" : admitted.reason;
};
/** Opens a checkout as lib/store-checkout.ts does: admitted, opened at Stripe with its hour, and recorded as holding a place. */
async function open(orders = 1, items = 1): Promise<Session> {
  const admitted = await admitOrders(store, orders, clock, items);
  if (!admitted.ok || admitted.hour === null) throw new Error(`not opened: ${JSON.stringify(admitted)}`);
  const row: Session = { id: `cs_test_left${String((n += 1)).padStart(12, "0")}`, created: Math.floor(clock / 1000), status: "open", payment_status: "unpaid", metadata: { store: store.handle, [ADMITTED_FIELD]: String(admitted.hour) } };
  sessions.push(row);
  await holdCheckout(store, row.id, admitted, clock);
  return row;
}
async function fill(count = LIMIT): Promise<void> {
  for (let i = 0; i < count; i += 1) await open();
  asked = [];
}
/** Places held now, from the store's own hours. */
const held = () => redis.keys().filter((k) => k.startsWith("nl:orders:open:") && !k.endsWith(":b")).flatMap((k) => redis.run(["HVALS", k]) as string[]).reduce((sum, v) => sum + Number(v), 0);
const closed = () => sessions.filter((s) => s.status === "expired").length;

async function main(): Promise<void> {
  process.env.STRIPE_SECRET_KEY = "sk_test_full_store_stand_in";
  console.error = () => {};

  part("Was RED: every place held by checkouts left unpaid for over half an hour");
  {
    await freshStore();
    await fill();
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("the next buyer is admitted", await buyer(), "admitted");
    is("a few were closed at Stripe, and the others left alone", [closed(), asked.filter((a) => a !== "list").length], [ABANDONED_CLOSED_MOST, ABANDONED_CLOSED_MOST]);
    is("their places came back, and only theirs: the figure is never passed", held(), LIMIT - ABANDONED_CLOSED_MOST + 1);
    is("the next one needs nothing closed", [await buyer(), closed()], ["admitted", ABANDONED_CLOSED_MOST]);
    let more = 0;
    while ((await buyer()) === "admitted") more += 1;
    is("and the store stops at its figure again", [more, held()], [ABANDONED_CLOSED_MOST - 2, LIMIT]);
  }

  part("Tried once a minute a store, whoever asks");
  {
    asked = [];
    is("within the minute: paused, and Stripe is not asked", [await buyer(), asked], ["paused", []]);
    clock += ABANDONED_EVERY_SECONDS * 1000 + 1000;
    is("a minute later it closes more", [await buyer(), closed()], ["admitted", 2 * ABANDONED_CLOSED_MOST]);
  }

  part("Checkouts opened within the half hour are somebody's: never closed");
  {
    await freshStore();
    await fill();
    minutes(ABANDONED_SECONDS / 60 - 1);
    is("the buyer is told the store rests, and nothing closes", [await buyer(), closed(), held()], ["paused", 0, LIMIT]);
  }

  part("The oldest are closed first");
  {
    await freshStore();
    await fill(LIMIT - 30);
    minutes(5);
    await fill(30);
    minutes(ABANDONED_SECONDS / 60 + 1);
    // Stripe lists the newest first: the page holds all 30 of the newer ones and 70 of the older.
    is("the buyer is admitted", await buyer(), "admitted");
    is("none of the 30 newer ones was closed", sessions.slice(-30).filter((s) => s.status === "expired").length, 0);
  }

  part("A store with room closes nothing, however old its checkouts");
  {
    await freshStore();
    await fill(LIMIT - 1);
    minutes(600);
    is("admitted without asking Stripe", [await buyer(), asked], ["admitted", []]);
  }

  part("A figure reached by paid orders is reached: Stripe is not asked");
  {
    await freshStore();
    const window = redis.keys();
    await fill(1);
    const counted = redis.keys().find((k) => !window.includes(k) && k.startsWith("nl:orders:open:"))!.replace("nl:orders:open:", "nl:orders:n:").replace(/:b$/, "");
    await settleAdmitted(store, sessions[0].metadata[ADMITTED_FIELD]);
    redis.run(["SET", `${counted}:${(await import("@/lib/allowance-window")).allowanceWindow(store, clock)!.id}`, LIMIT]);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("paused, and Stripe is not asked", [await buyer(), held(), asked], ["paused", 0, []]);
  }

  part("Only what Stripe says it closed gives its place back");
  for (const [name, answer] of [
    ["paid at that moment", (row: Session) => ((row.status = "complete"), (row.payment_status = "paid"), Response.json({ error: { type: "invalid_request_error" } }, { status: 400 }))],
    ["answered with the checkout still open", (row: Session) => Response.json(row)],
    ["answered with another checkout", (row: Session) => Response.json({ ...row, id: "cs_test_another00000000000", status: "expired" })],
    ["no answer", () => { throw new Error("synthetic: no answer"); }],
  ] as const) {
    await freshStore();
    await fill();
    minutes(ABANDONED_SECONDS / 60 + 1);
    closing = answer as typeof closing;
    is(`${name}: paused, every place still held`, [await buyer(), held()], ["paused", LIMIT]);
    is(`${name}: it was asked`, asked.length > 1, true);
  }

  part("A list Stripe does not give closes nothing");
  for (const [name, answer] of [["an error", () => Response.json({ error: {} }, { status: 500 })], ["no list", () => Response.json({ object: "list" })]] as const) {
    await freshStore();
    await fill();
    minutes(ABANDONED_SECONDS / 60 + 1);
    listing = answer;
    is(`${name}: paused, nothing closed`, [await buyer(), closed(), held()], ["paused", 0, LIMIT]);
  }

  part("A list that names newer checkouts than were asked for closes none of them");
  {
    await freshStore();
    await fill();
    minutes(ABANDONED_SECONDS / 60 - 1);
    listing = () => Response.json({ object: "list", data: sessions.slice(0, 100), has_more: true });
    is("paused, nothing closed", [await buyer(), closed(), held()], ["paused", 0, LIMIT]);
  }

  part("Only a checkout recorded as holding a place in this store is closed");
  {
    await freshStore();
    await fill();
    const at = sessions[0].created;
    const hour = sessions[0].metadata[ADMITTED_FIELD];
    const real = sessions;
    const other = (id: string, metadata: Record<string, string>): Session => ({ id: `cs_test_${id.padEnd(16, "0")}`, created: at, status: "open", payment_status: "unpaid", metadata });
    // The creator's own checkouts on the same account, one with our words copied into it, and one whose hour is not the one recorded.
    sessions = [other("creatorsown", {}), other("copied", { store: store.handle, [ADMITTED_FIELD]: hour }), other("anotherstore", { store: "somebodyelse", [ADMITTED_FIELD]: hour })];
    const moved = { ...real[0], metadata: { ...real[0].metadata, [ADMITTED_FIELD]: String(Number(hour) - 1) } };
    // Ours, with the store's name on it changed: closing it would give nothing back.
    const renamed = { ...real[1], metadata: { ...real[1].metadata, store: "somebodyelse" } };
    // One whose record is another store's.
    const elsewhere = { ...real[2], metadata: { ...real[2].metadata } };
    redis.run(["SET", `nl:orders:held:${elsewhere.id}`, `${hour}|${"9".repeat(32)}|1|1`]);
    sessions.push(moved, renamed, elsewhere);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("paused, none closed, every place still held", [await buyer(), asked, held()], ["paused", ["list"], LIMIT]);
  }

  part("Checkouts that hold no place, opened later, do not hide the ones that do (read before review)");
  {
    const others = (many: number) => Array.from({ length: many }, (_, i): Session => ({ id: `cs_test_tip${String(i).padStart(13, "0")}`, created: Math.floor(clock / 1000), status: "open", payment_status: "unpaid", metadata: { store: store.handle, kind: "tip" } }));
    await freshStore();
    await fill();
    minutes(1);
    sessions.push(...others(250));
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("250 tips opened after them: read past, and the buyer is admitted", [await buyer(), closed(), asked.filter((a) => a === "list").length], ["admitted", ABANDONED_CLOSED_MOST, 3]);
    await freshStore();
    await fill();
    minutes(1);
    sessions.push(...others(100 * ABANDONED_PAGES + 1));
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("and no further than so many pages", [await buyer(), closed(), asked], ["paused", 0, Array(ABANDONED_PAGES).fill("list")]);
  }

  part("A checkout gives back all it held, and no more (read before review)");
  {
    const bytes = () => redis.keys().filter((k) => k.startsWith("nl:orders:open:") && k.endsWith(":b")).flatMap((k) => redis.run(["HVALS", k]) as string[]).reduce((sum, v) => sum + Number(v), 0);
    await freshStore();
    await open(LIMIT - 1, 2);
    await open();
    asked = [];
    is("control: full, one of them a purchase for many people", [await buyer(), held(), bytes()], ["paused", LIMIT, (LIMIT - 1) * orderDataBytes(2) + orderDataBytes(1)]);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("both closed: only the buyer's own place is held", [await buyer(), closed(), held(), bytes()], ["admitted", 2, 1, orderDataBytes(1)]);

    await freshStore();
    await fill();
    for (const row of sessions) redis.run(["SET", `nl:orders:held:${row.id}`, `${row.metadata[ADMITTED_FIELD]}|${store.sid}`]);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("a record from before it said how much gives one place", [await buyer(), closed(), held()], ["admitted", ABANDONED_CLOSED_MOST, LIMIT - ABANDONED_CLOSED_MOST + 1]);
  }

  part("The minute's turn is left to a buyer it can serve (read before review)");
  {
    await freshStore();
    await fill(5);
    const folder = (redis.keys().find((k) => k.startsWith("nl:orders:open:") && !k.endsWith(":b")) as string).slice("nl:orders:open:".length);
    redis.run(["SET", `nl:orders:n:${folder}:${allowanceWindow(store, clock)!.id}`, LIMIT - 1]);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("a purchase for more people than are left: paused, and Stripe is not asked", [(await admitOrders(store, 3, clock)).ok, asked], [false, []]);
    is("a buyer for the last place, the same minute: admitted", [await buyer(), closed()], ["admitted", 5]);
  }

  part("A checkout whose address an invitation keeps is not closed (read before review)");
  {
    await freshStore();
    await fill();
    sessions.forEach((row, i) => (row.metadata[i % 2 ? "moved" : "winback"] = "yes"));
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("paused, none closed", [await buyer(), closed(), held()], ["paused", 0, LIMIT]);
  }

  part("A reply from Redis that does not read frees nothing");
  {
    const real = redis.pipeline.bind(redis);
    for (const [name, command, prefix, reply] of [["whose turn it is", "SET", "nl:orders:closing:", undefined], ["what is held", "HVALS", "nl:orders:open:", "1"], ["how many orders were paid", "GET", "nl:orders:n:", "some"], ["what the store keeps", "HGET", "nl:data:", "1e3"], ["whose checkouts they are", "MGET", "nl:orders:held:", ["1"]]] as const) {
      await freshStore();
      await fill();
      minutes(ABANDONED_SECONDS / 60 + 1);
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const replies = (await real(commands)) as unknown[];
        return commands.map((c, i) => (c[0] === command && String(c[1]).startsWith(prefix) ? reply : replies[i]));
      }) as typeof redis.pipeline;
      is(`${name}: paused, nothing closed`, [await buyer(), closed(), held()], ["paused", 0, LIMIT]);
      redis.pipeline = real;
    }
  }

  part("A data room filled by what the open checkouts would leave is made room in the same way");
  {
    await freshStore();
    await fill(30);
    const bytes = Number((redis.keys().filter((k) => k.startsWith("nl:orders:open:") && k.endsWith(":b")).flatMap((k) => redis.run(["HVALS", k]) as string[]))[0]);
    redis.run(["HSET", dataKey(store)!, "#", dataRoomFor(store, clock / 1000) - bytes]);
    is("control: full at first", await buyer(), "paused");
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("the next buyer is admitted once the old ones are closed", [await buyer(), closed()], ["admitted", ABANDONED_CLOSED_MOST]);
  }

  part("A PayPal order let go of that leaves too little room for a bundle: the abandoned checkouts are closed too");
  {
    await freshStore();
    const paypal = await admitOrders(store, 1, clock);
    if (!paypal.ok || paypal.hour === null) throw new Error("not admitted");
    for (const command of notePlace(store.statsId!, "5O190127TN3640015", paypal.hour, Math.floor(clock / 1000))) redis.run(command);
    await fill(9);
    let items = 1;
    while (orderDataBytes(items) <= orderDataBytes(1)) items += 1;
    is("control: the bundle takes more room than one order, and less than all of them", orderDataBytes(items) <= 10 * orderDataBytes(1), true);
    redis.run(["HSET", dataKey(store)!, "#", dataRoomFor(store, clock / 1000) - 10 * orderDataBytes(1)]);
    const bundle = () => admitOrders(store, 1, clock, items).then((admitted) => admitted.ok);
    is("control: full at first", await bundle(), false);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("its buyer is admitted", [await bundle(), closed()], [true, 9]);
  }

  part("Where closing them could not make a place, none is closed (read before review)");
  {
    const month = () => redis.keys().find((k) => k.startsWith("nl:orders:n:")) as string;
    await freshStore();
    await fill(5);
    const countKey = `nl:orders:n:${(redis.keys().find((k) => k.startsWith("nl:orders:open:") && !k.endsWith(":b")) as string).slice("nl:orders:open:".length)}:${allowanceWindow(store, clock)!.id}`;
    redis.run(["SET", countKey, LIMIT]);
    is("control: it is the month's count", month(), countKey);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("the figure is all paid orders: paused, and Stripe is not asked", [await buyer(), asked], ["paused", []]);
    redis.run(["SET", countKey, "many"]);
    clock += ABANDONED_EVERY_SECONDS * 1000 + 1000;
    is("a count that does not read: nothing closed", [(await buyer()) === "admitted", asked], [false, []]);
    redis.run(["SET", countKey, LIMIT - 1]);
    clock += ABANDONED_EVERY_SECONDS * 1000 + 1000;
    is("one place left for a paid order: they are closed, and it is the buyer's", [await buyer(), closed()], ["admitted", 5]);

    await freshStore();
    await fill(5);
    const room = dataRoomFor(store, clock / 1000);
    redis.run(["HSET", dataKey(store)!, "#", room]);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("the data room is full of what the store keeps: paused, and Stripe is not asked", [await buyer(), asked], ["paused", []]);
    redis.run(["HSET", dataKey(store)!, "#", room - orderDataBytes(1)]);
    clock += ABANDONED_EVERY_SECONDS * 1000 + 1000;
    is("with room for one order: they are closed", [await buyer(), closed()], ["admitted", 5]);
  }

  part("Was RED: a call package's checkout, too, gives its place back");
  {
    await freshStore();
    const call = await addProduct("full@example.com", "Coaching Call", "", "120", null);
    if (!call.ok) throw new Error("no product");
    await setProductCall("full@example.com", call.product.id, {
      kind: "weekly", minutes: 60, tz: "America/New_York", weekly: [[], [[540, 1020]], [], [], [], [], []],
      noticeHours: 12, horizonDays: 30, bufferMinutes: 0, room: "https://example.com/room", video: false, meet: null, seats: 1, sessions: [],
    } as unknown as CallSetup);
    await setCallPackage("full@example.com", call.product.id, { sessions: 5, priceCents: 50000, days: 90 });
    store = (await storeForEmail("full@example.com"))!;
    const product = (await readListing(store, call.product.id))!;
    for (let i = 0; i < LIMIT; i += 1) await packageCheckout(store, product, product.callPackage!, "https://marktmorgen.com");
    is("control: the figure is full of them", [sessions.length, held()], [LIMIT, LIMIT]);
    minutes(ABANDONED_SECONDS / 60 + 1);
    is("the next buyer is admitted", [await buyer(), closed()], ["admitted", ABANDONED_CLOSED_MOST]);
  }

  part("A store with no Stripe account is refused as before");
  {
    await freshStore();
    await fill();
    minutes(ABANDONED_SECONDS / 60 + 1);
    store = { ...store, stripeAccountId: null };
    is("paused, and Stripe is not asked", [await buyer(), asked], ["paused", []]);
  }

  done();
}
main().catch((error) => {
  console.log(error);
  process.exit(1);
});
