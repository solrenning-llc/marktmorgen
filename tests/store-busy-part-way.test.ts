/**
 * A store busy after a studio change did its first step is never answered "this one was not saved" (#5954): that
 * sentence is only for a write that waited for the store's lock and did nothing (lib/store.ts StoreLockedError).
 *
 *   - a bundle made in two writes: the product added first is taken off again, and only then is it "busy";
 *   - a discount code Stripe already made or stopped is said as done;
 *   - an email platform connected, changed or removed before the store noted it, a photo already replaced or deleted,
 *     and a write whose answer was lost, are a fault, in the log.
 *
 * Another write holds the lock for real, from one of the route's own tries on. Synthetic store and Stripe.
 */
import { NextRequest } from "next/server";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const BASE = "http://127.0.0.1:4998";
process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";
process.env.STRIPE_SECRET_KEY = "sk_test_local_store_busy_part_way";
process.env.STRIPE_CONNECT_API_BASE = BASE;
const logged: string[] = [];
console.error = (...args: unknown[]) => void logged.push(args.map(String).join(" "));

const made: string[] = [];
const row = (active: boolean) => ({ id: "promo_BusyPart00001", object: "promotion_code", code: "SAVE10", active, times_redeemed: 0, max_redemptions: null, expires_at: null, promotion: { coupon: { percent_off: 10 } } });
let live = false;
const json = (value: unknown) => Response.json(value);
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  if (url.origin !== BASE) throw new Error(`Unexpected request: ${url}`);
  const form = new URLSearchParams(init?.body ? String(init.body) : "");
  const post = init?.method === "POST";
  if (post && url.pathname.endsWith("/coupons")) return json({ id: "coupon_BusyPart1", object: "coupon", duration: "once", percent_off: Number(form.get("percent_off")) });
  if (post && url.pathname.endsWith("/promotion_codes")) {
    made.push("made");
    live = true;
    return json({ ...row(true), code: form.get("code") });
  }
  if (post && form.get("active") === "false") {
    made.push("stopped");
    live = false;
    return json(row(false));
  }
  if (url.pathname.endsWith("/promotion_codes")) return json({ object: "list", data: made.length ? [row(live)] : [], has_more: false });
  return json(row(live));
}) as typeof fetch;

const OWNER = "busy-part@example.com";
const ACCOUNT = "acct_1BusyPartWay1";
const original = redis.pipeline.bind(redis);
type Commands = (string | number)[][];

async function main(): Promise<void> {
  const { addProduct, removeProduct, claimHandle, ensureStatsId, ensureStoreId, ownerKey, setEmailSyncRef, setHasDiscounts, setProductLink, setStripeAccount, setSubscription, storeForEmail } = await import("@/lib/store");
  const { SESSION_COOKIE, openSession } = await import("@/lib/auth");
  const { readListings } = await import("@/lib/catalog");
  const { STORE_BUSY_MESSAGE } = await import("@/lib/store-busy-words");
  const routes = {
    bundle: (await import("@/app/api/store/bundle/route")).POST,
    discount: (await import("@/app/api/store/discount/route")).POST,
    photo: (await import("@/app/api/store/photo/route")).POST,
    "host-calendar": (await import("@/app/api/store/host-calendar/route")).POST,
    rename: (await import("@/app/api/store/rename/route")).POST,
    "email-sync": (await import("@/app/api/store/email-sync/route")).POST,
  };
  let session = "";
  const press = async (route: keyof typeof routes, body: Record<string, unknown>) => {
    const response = await routes[route](
      new NextRequest(`https://marktmorgen.com/api/store/${route}`, { method: "POST", headers: { "content-type": "application/json", cookie: `${SESSION_COOKIE}=${session}` }, body: JSON.stringify(body) }),
    );
    return { status: response.status, body: (await response.json()) as Record<string, unknown> };
  };
  const answer = (got: { status: number; body: Record<string, unknown> }) => [got.status, got.body.error ?? got.body.ok, got.body.message ?? null];
  const lockKey = async () => (await ownerKey(OWNER)).replace("nl:store:owner:", "nl:store:lock:");
  /**
   * Runs `task` with the store's lock held by another write from the route's own `from`th time of taking it, for `ms`;
   * `first`, when given, happens right before the time before that one.
   */
  async function busy<T>(from: number, ms: number, task: () => Promise<T>, first?: () => Promise<unknown>): Promise<T> {
    const key = await lockKey();
    let had = 0;
    let until = 0;
    redis.pipeline = (async (commands: Commands) => {
      const takes = commands.some((c) => c[0] === "SET" && c[1] === key && c.includes("NX"));
      if (takes && first && had === from - 2) {
        const run = first;
        first = undefined;
        const mine = redis.pipeline;
        redis.pipeline = original;
        await run();
        redis.pipeline = mine;
      }
      if (takes && !until && had === from - 1) {
        until = Date.now() + ms;
        redis.run(["SET", key, "another-write", "EX", 60]);
      }
      if (takes && until && Date.now() > until && redis.run(["GET", key]) === "another-write") redis.run(["DEL", key]);
      const replies = await original(commands);
      if (takes && Array.isArray(replies) && replies[0] === "OK") had += 1;
      return replies;
    }) as typeof redis.pipeline;
    try {
      return await task();
    } finally {
      redis.pipeline = original;
      if (redis.run(["GET", key]) === "another-write") redis.run(["DEL", key]);
    }
  }
  const shop = async (stats = true) => {
    redis.clear();
    logged.length = 0;
    made.length = 0;
    live = false;
    await claimHandle(OWNER, "busypart", "Busy Part", "Synthetic.");
    if (!stats) return;
    await ensureStatsId(OWNER);
    await ensureStoreId(OWNER);
    await setStripeAccount(OWNER, ACCOUNT, true);
    await setSubscription(OWNER, { customerId: "cus_busypart0001", subscriptionId: "sub_busypart0001", active: true, tier: "creator", period: paidPeriod() });
  };
  const BUSY = [409, "busy", STORE_BUSY_MESSAGE];
  const FAULT = [500, "server_error", null];
  const LONG = 20_000;

  part("A bundle");
  await shop();
  session = await openSession(OWNER);
  const items: string[] = [];
  for (const title of ["One", "Two"]) {
    const added = await addProduct(OWNER, title, "", "20", null);
    if (!added.ok) continue;
    items.push(added.product.id);
    await setProductLink(OWNER, added.product.id, "https://files.example.com/one.pdf");
  }
  const titles = async () => (await readListings((await storeForEmail(OWNER))!)).map((product) => product.title).sort();
  is("one saved while another write is being saved: busy", answer(await busy(1, LONG, () => press("bundle", { action: "save", id: items[0], items: [items[1]] }))), BUSY);
  const both = { action: "create", title: "Both", price: "30", summary: "", items };
  is("made, busy between its two writes, then free: busy", answer(await busy(2, 1_200, () => press("bundle", both))), BUSY);
  is("and nothing of it is left on the store", await titles(), ["One", "Two"]);
  is("busy to the end: a fault, never \"it was not saved\"", answer(await busy(2, LONG, () => press("bundle", both))), FAULT);
  is("as the product is still there", await titles(), ["Both", "One", "Two"]);
  is("control: with the store free it is made", (await press("bundle", { ...both, title: "Pair" })).status, 200);
  const changed = await busy(3, LONG, () => press("bundle", { ...both, title: "Late" }), () => removeProduct(OWNER, items[0]));
  is("refused as an item went meanwhile, and not taken off either: a fault, not only the refusal", [answer(changed), (await titles()).includes("Late")], [FAULT, true]);

  part("A discount code");
  await shop();
  session = await openSession(OWNER);
  const add = { action: "add", code: "SAVE10", kind: "percent", percent: "10" };
  const flag = async () => (await storeForEmail(OWNER))?.hasDiscounts === true;
  const added = await busy(1, LONG, () => press("discount", add));
  is("made on Stripe, the store busy: said as done, its list not confirmed", [added.status, added.body, made], [200, { ok: true, done: "add", listed: false }, ["made"]]);
  const listed = await busy(1, LONG, () => press("discount", { action: "list" }));
  is("only listed: the codes are shown", [listed.status, (listed.body.codes as unknown[])?.length, await flag()], [200, 1, false]);
  await press("discount", { action: "list" });
  is("and the next list notes it", await flag(), true);
  const stopped = await busy(1, LONG, () => press("discount", { action: "stop", id: "promo_BusyPart00001" }));
  is("stopped on Stripe, the store busy: said as done", [stopped.status, stopped.body, made], [200, { ok: true, done: "stop", listed: false }, ["made", "stopped"]]);

  part("A discount code made or stopped through the API");
  const { makeKey } = await import("@/lib/api-keys");
  const { DELETE: apiStop, POST: apiMake } = await import("@/app/api/v1/codes/route");
  await shop();
  const writer = await makeKey((await storeForEmail(OWNER))!.sid!, "Sync", Date.now(), true);
  if (!writer.ok) throw new Error("no key");
  const headers = { Authorization: `Bearer ${writer.key}`, "Content-Type": "application/json" };
  const apiMade = await busy(1, LONG, () => apiMake(new Request("https://marktmorgen.com/api/v1/codes", { method: "POST", headers, body: JSON.stringify(add) })));
  const said = (await apiMade.json()) as { data?: { code?: string }; message?: string };
  is("made on Stripe, the store busy: said as made, with what is left to do", [apiMade.status, said.data?.code, /Load discount codes/.test(said.message ?? ""), made], [200, "SAVE10", true, ["made"]]);
  await setHasDiscounts(OWNER, true);
  const apiOff = await busy(1, LONG, () => apiStop(new Request("https://marktmorgen.com/api/v1/codes?id=promo_BusyPart00001", { method: "DELETE", headers })));
  is("stopped on Stripe, the store busy: said as stopped", [apiOff.status, made], [200, ["made", "stopped"]]);

  part("An email platform");
  await shop();
  session = await openSession(OWNER);
  const statsId = (await storeForEmail(OWNER))!.statsId!;
  const config = `nl:esync:cfg:${statsId}`;
  const platform = { handle: "busypart", provider: "kit", key: "sealed", last4: "cdef", target: { id: "1", name: "News" }, free: true, buyers: "all", products: [], tags: {}, since: 1, connectedAt: 1 };
  redis.run(["SET", config, JSON.stringify(platform)]);
  await setEmailSyncRef(OWNER, { buyers: "all", products: [] });
  is("removed, then the store busy: a fault, never \"it was not saved\"", [answer(await busy(1, LONG, () => press("email-sync", { action: "disconnect" }))), redis.run(["GET", config])], [FAULT, null]);

  part("The store's photo");
  await shop();
  session = await openSession(OWNER);
  const photo = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]).toString("base64");
  is("control: one is put on", (await press("photo", { photo })).status, 200);
  const shown = async () => (await storeForEmail(OWNER))?.photoId ?? null;
  const first = await shown();
  is("busy before anything is written: busy", [answer(await busy(1, LONG, () => press("photo", { photo }))), await shown()], [BUSY, first]);
  for (const time of ["first", "second", "third"]) {
    // Long enough for the page's write to find the store busy, and free again for the photo to be taken away.
    is(`busy once the photo is kept, the ${time} time: busy, and the page as it was`, [answer(await busy(2, 1_200, () => press("photo", { photo }))), await shown()], [BUSY, first]);
  }
  is("no such try holds the next one off", (await storeForEmail(OWNER))?.photoLeft ?? null, null);
  const replaced = await busy(3, LONG, () => press("photo", { photo }));
  is("replaced, then busy: a fault, as the page shows the new one", [answer(replaced), (await shown()) !== first], [FAULT, true]);
  const now = await shown();
  is("deleted, then busy: a fault", [answer(await busy(1, LONG, () => press("photo", { remove: true }))), await shown()], [FAULT, now]);
  is("the next press finishes it", [(await press("photo", { remove: true })).status, await shown()], [200, null]);

  part("A person's own calendar, on a store with no numbers yet");
  await shop(false);
  session = await openSession(OWNER);
  const kept = JSON.parse(String(redis.run(["GET", await ownerKey(OWNER)]))) as Record<string, unknown>;
  delete kept.statsId;
  redis.run(["SET", await ownerKey(OWNER), JSON.stringify(kept)]);
  is("busy, never an unanswered request", answer(await busy(1, LONG, () => press("host-calendar", { action: "source", source: "none" }))), BUSY);

  part("A write whose answer was lost");
  await shop();
  session = await openSession(OWNER);
  const record = await ownerKey(OWNER);
  redis.pipeline = (async (commands: Commands) => {
    const replies = await original(commands);
    if (commands.some((c) => c[0] === "EVAL" && c.includes(record) && String(c[1]).includes("fenced-set"))) throw new Error("the answer was lost");
    return replies;
  }) as typeof redis.pipeline;
  const renamed = await press("rename", { handle: "busy-moved" });
  redis.pipeline = original;
  is("a fault, never \"it was not saved\"", answer(renamed), FAULT);
  is("and it is in the log", logged.some((line) => line.includes("failed")), true);
  done();
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
