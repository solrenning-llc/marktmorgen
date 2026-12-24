/**
 * Three scripts that could write a store's own keys back after its erasure, each now asking first whether the store is
 * live (STORE_LIVE_LUA, lib/live-fence.ts):
 *   - a sale's receipt number (lib/receipt-number.ts, #5186);
 *   - a new payment request, its buyer's email, name, amount and note (lib/payment-request-store.ts, #5184);
 *   - the first calendar added, its private address (lib/calendar-sync.ts, #5201).
 * Each store is erased while the work is on its way, as closeStoreRecord leaves it (its id key and record gone) or
 * with only its erasing mark set: nothing is written, and the answer never says it was. A live store, with an id or
 * from before ids, keeps all three. The scripts themselves run on a real Redis in
 * scripts/test_store_late_scripts_redis.py.
 *
 * Synthetic stores only; the calendar comes from a local server behind a stand-in public address; MemoryRedis.
 */
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { addFeed, calendarView, forgetStoreCalendar, newFeedToken } from "@/lib/calendar-sync";
import { createRequest, readRequest } from "@/lib/payment-request-store";
import { assignReceiptNumber } from "@/lib/receipt-number";
import { UnknownReplyError } from "@/lib/redis-reply";
import { ERASING_KEY, type Store, claimHandle, ensureStatsId, erasingField, ownerKey, setStripeAccount, setSubscription, storeForEmail, storeIdCommand, storeRef } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

process.env.STRIPE_SECRET_KEY = "sk_test_late_scripts_only";
process.env.NIMBUS_DATA_KEY = "a-local-key-for-tests-only-0123456789abcdef";

const OWNER = "late-scripts@example.com";
const SALE = "cs_test_latescripts000001";
const DRAFT = { email: "buyer@example.com", name: "Sam", lines: [{ text: "Coaching", quantity: 1, cents: 12_000 }], note: "Private note", dueDate: "", autoReminders: 0, total: 12_000 };
type How = "gone" | "erasing";
type Commands = (string | number)[][];

const ics = http.createServer((_request, response) => {
  response.writeHead(200, { "Content-Type": "text/calendar" });
  response.end("BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//synthetic//EN\r\nEND:VCALENDAR\r\n");
});
/** Every request leaves on a plain socket to the local server, whatever address was checked. */
class LocalAgent extends https.Agent {
  constructor(private port: number) {
    super({ keepAlive: false });
  }
  createConnection(): net.Socket {
    return net.connect(this.port, "127.0.0.1");
  }
}

async function shop(): Promise<Store & { statsId: string }> {
  redis.clear();
  await claimHandle(OWNER, "latescripts", "Late Scripts", "");
  await ensureStatsId(OWNER);
  await setStripeAccount(OWNER, "acct_TestLateScript", true);
  await setSubscription(OWNER, { customerId: "cus_LateScripts1", subscriptionId: "sub_LateScripts1", active: true, period: paidPeriod() });
  const store = (await storeForEmail(OWNER))!;
  return { ...store, statsId: store.statsId! };
}

/** The store's erasure, as closeStoreRecord leaves it: its id key and record gone, or only its erasing mark set. */
async function erase(store: Store, how: How): Promise<void> {
  if (how === "erasing") redis.run(["HSET", ERASING_KEY, await erasingField(storeRef(store)), String(Date.now())]);
  else for (const key of [storeIdCommand(store.sid)[1], await ownerKey(storeRef(store))]) redis.run(["DEL", key]);
}

/** Runs `work` with the store erased right before the first script named `script` reaches Redis. */
async function erasedBefore<T>(store: Store, how: How, script: string, work: () => Promise<T>): Promise<T> {
  const real = redis.pipeline;
  let waiting = true;
  redis.pipeline = (async (commands: Commands) => {
    if (waiting && commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith(`-- marktmorgen:${script}:`))) {
      waiting = false;
      await erase(store, how);
    }
    return real.call(redis, commands);
  }) as typeof redis.pipeline;
  try {
    return await work();
  } finally {
    redis.pipeline = real;
    is("the store was erased while the work was on its way", waiting, false);
  }
}

const under = (prefix: string) => redis.keys().filter((key) => key.startsWith(prefix));
const said = <T>(work: Promise<T>) => work.then((value): T | string => value, (error: unknown) => (error instanceof UnknownReplyError ? "refused" : `threw: ${String(error)}`));

async function main(): Promise<void> {
  await new Promise<void>((resolve) => ics.listen(0, "127.0.0.1", resolve));
  const agent = new LocalAgent((ics.address() as net.AddressInfo).port);
  const hooks = { agent, resolve: async () => [{ address: "93.184.216.34", family: 4 as const }] };
  const add = (store: Store, name = "private") => said(addFeed(store, `https://calendar.example.com/${name}.ics`, Date.now(), hooks));

  for (const how of ["gone", "erasing"] as const) {
    const label = how === "gone" ? "its record gone" : "its erasure begun";

    part(`A receipt number, its store erased while the receipt was drawn (${label})`);
    let store = await shop();
    const room = under("nl:data:");
    is("no number", await erasedBefore(store, how, "receipt-number", () => assignReceiptNumber(store, SALE)), { ok: false, reason: "unknown" });
    is("no numbering key and no room put back", [under("nl:rcpt:"), under("nl:data:")], [[], room]);

    part(`A new payment request, its store erased while it was saved (${label})`);
    store = await shop();
    const made = await erasedBefore(store, how, "payreq-save", () => createRequest(store, DRAFT));
    is("never said saved", made.ok ? "saved" : made.reason, "unavailable");
    is("no request, list or person kept", under("nl:payreq:"), []);

    part(`The first calendar, its store erased while it was added (${label})`);
    store = await shop();
    is("refused, never said added", await erasedBefore(store, how, "calendar-config-swap", () => add(store)), "refused");
    is("no private address, token or reading put back", under("nl:cal:"), []);

    part(`The first subscription address, its store erased meanwhile (${label})`);
    store = await shop();
    is("refused", await erasedBefore(store, how, "calendar-config-swap", () => said(newFeedToken(store))), "refused");
    is("no settings and no address put back", under("nl:cal:"), []);

    part(`A new address in place of the one before, its store erased meanwhile (${label})`);
    store = await shop();
    await newFeedToken(store);
    const before = under("nl:cal:tok:");
    is("refused", await erasedBefore(store, how, "calendar-config-swap", () => said(newFeedToken(store))), "refused");
    is("no address but the one its settings name, which its erasure deletes", [before.length, under("nl:cal:tok:")], [1, before]);
    await forgetStoreCalendar(store.statsId);
    is("and nothing is left after it", under("nl:cal:"), []);
  }

  part("A new address whose write was never answered");
  {
    const store = await shop();
    const real = redis.pipeline;
    redis.pipeline = (async (commands: Commands) => {
      const replies = await real.call(redis, commands);
      if (commands.some((c) => c[0] === "EVAL" && String(c[1]).startsWith("-- marktmorgen:calendar-config-swap:"))) throw new Error("synthetic: the answer was lost");
      return replies;
    }) as typeof redis.pipeline;
    for (let i = 0; i < 2; i += 1) await said(newFeedToken(store));
    redis.pipeline = real;
    is("one address, the one the settings name", under("nl:cal:tok:").length, 1);
    await forgetStoreCalendar(store.statsId);
    is("so the store's erasure leaves none", under("nl:cal:"), []);
  }

  part("A live store keeps all three");
  const live = await shop();
  is("numbers in order, the same sale the same one", [await assignReceiptNumber(live, SALE), await assignReceiptNumber(live, SALE), await assignReceiptNumber(live, "cs_test_latescripts000002")].map((n) => (n.ok ? n.number : n.reason)), ["R-000001", "R-000001", "R-000002"]);
  const request = await createRequest(live, DRAFT);
  is("the request is saved and read back", request.ok && (await readRequest(request.request.id))?.note, "Private note");
  const added = await add(live);
  is("the first calendar is added", typeof added === "object" && added.ok, true);
  const second = await add(live, "second");
  is("and a second, over the settings there", [typeof second === "object" && second.ok, (await calendarView(live)).feeds.length], [true, 2]);

  part("A sale numbered before is still read while its store is being erased, and nothing is written");
  await erase(live, "erasing");
  is("its own number", await assignReceiptNumber(live, SALE), { ok: true, number: "R-000001" });
  is("a sale with none gets none", await assignReceiptNumber(live, "cs_test_latescripts000003"), { ok: false, reason: "unknown" });

  part("A store whose id now leads to another record gets nothing under the old one");
  const moved = await shop();
  redis.run(["SET", storeIdCommand(moved.sid)[1], "another-owner@example.com"]);
  is("no number", await assignReceiptNumber(moved, SALE), { ok: false, reason: "unknown" });
  is("no first calendar", await add(moved), "refused");
  const asked = await createRequest(moved, DRAFT);
  is("no payment request", [asked.ok, under("nl:payreq:")], [false, []]);

  part("A store from before ids is told by its record's own stats id");
  const legacy: Store & { statsId: string } = { ...(await shop()), sid: "", extra: false };
  const first = await add(legacy);
  is("its first calendar is added", typeof first === "object" && first.ok, true);
  is("another store's record under its owner's address refuses it", await add({ ...legacy, statsId: "s".repeat(24) }), "refused");
  redis.run(["SET", await ownerKey(storeRef(legacy)), "{not json"]);
  is("a record that does not parse refuses it", await add({ ...legacy, statsId: "t".repeat(24) }), "refused");
  is("neither has settings", under("nl:cal:cfg:"), [`nl:cal:cfg:${legacy.statsId}`]);

  agent.destroy();
  ics.close();
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
