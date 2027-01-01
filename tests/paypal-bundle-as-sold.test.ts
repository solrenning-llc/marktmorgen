/**
 * A PayPal bundle hands over what the buyer paid for, not what the bundle holds later (#4351, Codex X5).
 *
 * The order kept only the bundle's id. A creator who swapped a product while a buyer was on PayPal's page changed what
 * that buyer got: an order opened for A and B gave A and C. A card checkout writes the bundle's products on its
 * session; now a PayPal order keeps them too, and the purchase, the courses, the webhook event and a deleted person's
 * take-back all read them. Synthetic only: PayPal is a stand-in for fetch, Redis is lib/redis-memory.ts.
 */
import { NextRequest } from "next/server";
import { POST as payPayPal } from "@/app/api/store/paypal/checkout/route";
import { TEST_CONSENT, withConsent } from "./digital-consent-fixture";
import { MAX_BUNDLE_ITEMS } from "@/lib/bundle-rules";
import { readListing } from "@/lib/catalog";
import { editCourse, emptyCourse, saveCourse } from "@/lib/course";
import { importedKey } from "@/lib/imported-purchases";
import { emailKey, storeKey } from "@/lib/learn";
import { handOverPayPal, sweepPayPal } from "@/lib/paypal-delivery";
import { ORDER_KEY_BYTES } from "@/lib/order-data";
import { type Paid, captureOrder, openOrder, paidKey, readPaidExact } from "@/lib/paypal-sales";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setPayPalSeller, setProductBundle, setProductCourse, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { ownErasureField, suppressedKey } from "@/lib/suppression";
import { addEndpoint, recentMessages, setSendHooksForTests } from "@/lib/webhooks";
import { channelCookieName, nextChannelCookie } from "@/lib/visit-channel";
import { FAMILIES } from "./store-data-registry";
import { PAYPAL_HAND_OVER_RETRY } from "./plan-cost-registry";
import { paidPeriod } from "./billing-period-fixture";
import { ROOM } from "./data-room";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const SELLER = "7KNGBPH2U58GQ";
const OWNER = "paypal-bundle@example.com";
process.env.PAYPAL_PARTNER_CLIENT_ID = "AZpartnerClientId0123456789";
process.env.PAYPAL_PARTNER_SECRET = "EPpartnerSecret0123456789";
process.env.PAYPAL_PARTNER_MERCHANT_ID = "PARTNERMERCH01";
process.env.PAYPAL_BN_CODE = "NimbusLabs_SP";
process.env.RESEND_API_KEY = "re_test_paypal_bundle";
delete process.env.PAYPAL_ENV;

let made = 0;
let payer = "";
/** How many times PayPal was asked to take a payment, and the payments that it says it gave back. */
let captures = 0;
const refunded = new Set<string>();
/** Whether the email service refuses the receipts. */
let refuses = false;
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.hostname === "api.resend.com") return refuses ? json({ name: "validation_error" }, 422) : json({ id: "e" });
  if (url.hostname !== "api-m.paypal.com") return json({ object: "list", data: [], has_more: false });
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname === "/v2/checkout/orders" && init?.method === "POST") {
    made += 1;
    const id = `5O190127TN36473${String(made).padStart(2, "0")}`;
    return json({ id, status: "PAYER_ACTION_REQUIRED", links: [{ href: `https://www.paypal.com/checkoutnow?token=${id}`, rel: "payer-action" }] });
  }
  const order = /^\/v2\/checkout\/orders\/([A-Z0-9]+)\/capture$/.exec(url.pathname)?.[1];
  if (order) {
    captures += 1;
    const capture = { id: `3C679366HH9089${order.slice(-2)}`, status: "COMPLETED", amount: { currency_code: "USD", value: "49.00" } };
    return json({ id: order, status: "COMPLETED", payer: { email_address: payer }, purchase_units: [{ payee: { merchant_id: SELLER }, payments: { captures: [capture] } }] }, 201);
  }
  const taken = /^\/v2\/payments\/captures\/([A-Z0-9]+)$/.exec(url.pathname)?.[1];
  if (taken) return json({ id: taken, status: refunded.has(taken) ? "REFUNDED" : "COMPLETED" });
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;
setSendHooksForTests({ fetch: { resolve: async () => [{ address: "127.0.0.1", family: 4 }] } });
console.error = () => {};

async function product(title: string, course: boolean): Promise<string> {
  const added = await addProduct(OWNER, title, "", "49", null);
  if (!added.ok) throw new Error("no product");
  if (!course) {
    await setProductLink(OWNER, added.product.id, "https://example.com/guide");
    return added.product.id;
  }
  const base = emptyCourse();
  const edit = editCourse(base, { op: "lesson-add", moduleId: base.modules[0].id, title: "One" });
  if (!edit.ok) throw new Error("no lesson");
  await saveCourse(edit.course, ROOM);
  if (!(await setProductCourse(OWNER, added.product.id, { id: edit.course.id, lessons: 1 })).ok) throw new Error("not a course");
  return added.product.id;
}

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "paypal-bundle-shop", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_PayPalBundle1", subscriptionId: "sub_PayPalBundle1", active: true, period: paidPeriod() });
  await setPayPalSeller(OWNER, SELLER);
  const [a, b, c] = [await product("Guide", false), await product("Bread course", true), await product("Cake course", true)];
  const d = await product("Notes", false);
  const added = await addProduct(OWNER, "The pack", "", "49", null);
  if (!added.ok) throw new Error("no pack");
  const pack = added.product.id;
  const fresh = async () => (await storeForEmail(OWNER))!;
  const hold = async (items: string[] | null) => {
    if (!(await setProductBundle(OWNER, pack, items)).ok) throw new Error("the bundle was not changed");
  };
  await addEndpoint(await fresh(), "https://hooks.example.net/in", ["sale.completed"]);

  /** Opens an order for `id` as `email`, runs `meanwhile`, then pays it and hands it over. */
  const buy = async (email: string, id: string, meanwhile: (order: string) => Promise<unknown>): Promise<Paid> => {
    payer = email;
    const opened = await openOrder(await fresh(), (await readListing(await fresh(), id))!, "https://marktmorgen.com", { digitalConsent: TEST_CONSENT });
    if (!opened.ok) throw new Error(`no order: ${opened.reason}`);
    await meanwhile(opened.order);
    const paid = await captureOrder(await fresh(), opened.order);
    if (!paid.ok) throw new Error(`not paid: ${paid.reason}`);
    await handOverPayPal(await fresh(), paid.paid);
    return paid.paid;
  };
  const statsId = (await fresh()).statsId!;
  const granted = async (email: string, id = pack) => {
    const [raw] = await redis.pipeline([["HGET", importedKey(statsId, email), id]]);
    return raw === null ? "none" : (JSON.parse(String(raw)) as { items: string[] | null }).items;
  };
  const courses = async (email: string) => {
    const [raw] = await redis.pipeline([["HKEYS", `nl:learn:enr:${storeKey(await fresh())}:${emailKey(email)}`]]);
    return [b, c].filter((id) => (raw as string[]).includes(id));
  };
  const told = async (paid: Paid) =>
    ((await recentMessages(await fresh(), "sale.completed", 50)).find((m) => (m.data as { paypal_order?: string }).paypal_order === paid.order)?.data as { bundle_items?: { id: string }[] | null } | undefined)?.bundle_items?.map((item) => item.id) ?? null;

  part("The bundle changes while the buyer is on PayPal's page");
  await hold([a, b]);
  const swapped = await buy("swapped@example.com", pack, () => hold([a, c]));
  is("the buyer has A and B, never C", await granted("swapped@example.com"), [a, b]);
  is("they are in B's course and not in C's", await courses("swapped@example.com"), [b]);
  is("the store's webhooks are told the same", await told(swapped), [a, b]);

  part("The bundle is an ordinary product again by the time the buyer pays");
  await hold([a, b]);
  await buy("undone@example.com", pack, async () => {
    await hold(null);
    await setProductLink(OWNER, pack, "https://example.com/pack");
  });
  is("the buyer still has what they paid for", [await granted("undone@example.com"), await courses("undone@example.com")], [[a, b], [b]]);
  await setProductLink(OWNER, pack, "");

  part("The same buyer pays for the bundle again after it changed");
  // The order of the review of #6328: both orders are paid after the change, and only the first was opened before it.
  await hold([a, b]);
  const twice = "twice@example.com";
  const first = await buy(twice, pack, () => hold([a, c]));
  is("the first payment gives A and B", await granted(twice), [a, b]);
  const second = await buy(twice, pack, async () => undefined);
  is("the second adds C, and its course", [await granted(twice), await courses(twice)], [[a, b, c], [b, c]]);
  const written = String((await redis.pipeline([["HGET", importedKey(statsId, twice), pack]]))[0]);
  let adds = 0;
  const plain = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    adds += commands.filter((c) => String(c[1]).startsWith("-- marktmorgen:order-write-if-same:")).length;
    return plain(commands);
  }) as typeof redis.pipeline;
  await handOverPayPal(await fresh(), second);
  redis.pipeline = plain as typeof redis.pipeline;
  is("handed over again: nothing more is written to it", [String((await redis.pipeline([["HGET", importedKey(statsId, twice), pack]]))[0]), adds], [written, 0]);
  const refund = async (paid: Paid) => {
    refunded.add(paid.capture);
    await redis.pipeline([["ZADD", `nl:ppsell:watch:${statsId}`, 0, paid.order]]);
    await sweepPayPal(await fresh(), Date.now() + 10_000);
  };
  await refund(first);
  is("the first is refunded: the second payment keeps what it bought", [(await granted(twice))?.includes(c), await courses(twice)], [true, [b, c]]);
  await refund(second);
  is("the second too: nothing is left", [await granted(twice), await courses(twice)], ["none", []]);
  // The first is refunded while the second is handed over: what the second adds, right before the first's look writes.
  const crossed = "crossed@example.com";
  await hold([a, b]);
  const early = await buy(crossed, pack, () => hold([a, c]));
  const late = await buy(crossed, pack, async () => undefined);
  const named = (items: string[]) => JSON.stringify({ at: early.at, job: `paypal:${early.order}`, items });
  await redis.pipeline([["HSET", importedKey(statsId, crossed), pack, named([a, b])]]);
  let between = false;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (!between && commands.some((command) => command.some((value) => String(value).startsWith("{") && String(value).includes(`paypal:${late.order}`)))) {
      between = true;
      await plain([["HSET", importedKey(statsId, crossed), pack, named([a, b, c])]]);
    }
    return plain(commands);
  }) as typeof redis.pipeline;
  await refund(early).finally(() => { redis.pipeline = plain as typeof redis.pipeline; });
  is("control: it was added between the look's read and its write", between, true);
  is("what the second payment added is not written over", await granted(crossed), [a, b, c]);
  const next = Number((await redis.pipeline([["ZSCORE", `nl:ppsell:watch:${statsId}`, early.order]]))[0]) - Date.now() / 1000;
  is("and the first is looked at again in a minute", next > 0 && next <= 60, true);
  await refund(early);
  const jobOf = async () => (JSON.parse(String((await redis.pipeline([["HGET", importedKey(statsId, crossed), pack]]))[0])) as { job: string }).job;
  is("then the purchase is the second payment's, whole", [await granted(crossed), await jobOf()], [[a, b, c], `paypal:${late.order}`]);
  // A single product bought with PayPal that is a bundle now: the purchase that lists nothing gets what was paid for.
  const grown = "grown@example.com";
  await hold(null);
  await setProductLink(OWNER, pack, "https://example.com/pack");
  await buy(grown, pack, async () => undefined);
  await setProductLink(OWNER, pack, "");
  await hold([a, b]);
  await buy(grown, pack, async () => undefined);
  is("bought alone, then as a bundle", await granted(grown), [a, b]);
  /** A second payment while the purchase is `kept` (a text, or null for none) or changes once it is read. */
  const again = async (email: string, kept: string | null, meanwhile: string | null = null) => {
    await redis.pipeline([kept === null ? ["HDEL", importedKey(statsId, email), pack] : ["HSET", importedKey(statsId, email), pack, kept]]);
    const real = redis.pipeline.bind(redis);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await real(commands);
      if (meanwhile !== null && commands.length === 1 && commands[0][0] === "HGET" && commands[0][1] === importedKey(statsId, email)) await real([["HSET", importedKey(statsId, email), pack, meanwhile]]);
      return replies;
    }) as typeof redis.pipeline;
    const got = await buy(email, pack, async () => undefined).then(() => "handed", () => "owed").finally(() => { redis.pipeline = real as typeof redis.pipeline; });
    return [got, String((await redis.pipeline([["HGET", importedKey(statsId, email), pack]]))[0])];
  };
  const imported = JSON.stringify({ at: 1, job: "0123456789abcdef01234567", items: [a, d] });
  is("the purchase is an import's: left as it is, as before", await again("imported@example.com", imported), ["handed", imported]);
  is("the purchase does not read: the order stays owed", await again("unread@example.com", "{"), ["owed", "{"]);
  const other = JSON.stringify({ at: 1, job: "paypal:5O190127TN3647399", items: [a, d] }), changed = JSON.stringify({ at: 2, job: "paypal:5O190127TN3647399", items: [d, c] });
  is("the purchase changes meanwhile: not written over, and the order stays owed", await again("changed@example.com", other, changed), ["owed", changed]);
  const full = JSON.stringify({ at: 1, job: "paypal:5O190127TN3647399", items: Array.from({ length: MAX_BUNDLE_ITEMS }, (_, i) => `old${i}`) });
  is("the purchase lists twenty others: no more than a purchase can list", await again("full@example.com", full), ["handed", full]);

  part("The person deletes themselves: what is taken back is what was handed over");
  await hold([a, b]);
  const erased = await buy("erased@example.com", pack, () => hold([a, c]));
  is("before it, they are in B's course", await courses("erased@example.com"), [b]);
  const listId = (await fresh()).listId!;
  await redis.pipeline([["HSET", suppressedKey(listId), ownErasureField(listId, "erased@example.com"), String(erased.at)]]);
  await handOverPayPal(await fresh(), erased);
  is("after it, in none, with no purchase", [await courses("erased@example.com"), await granted("erased@example.com")], [[], "none"]);

  /** Presses the page's own button, as a browser sends it, with everything the visit may carry at its longest. */
  const press = async (email: string, id: string): Promise<string> => {
    payer = email;
    const store = await fresh();
    const long = (letter: string) => letter.repeat(80);
    const earlier = nextChannelCookie(undefined, { source: long("f").slice(0, 60), medium: "", campaign: "" }, Date.now() / 1000);
    await payPayPal(new NextRequest("https://marktmorgen.com/api/store/paypal/checkout", {
      method: "POST",
      headers: {
        host: "marktmorgen.com",
        origin: "https://marktmorgen.com",
        "content-type": "application/x-www-form-urlencoded",
        "x-vercel-ip-country": "US",
        cookie: `${channelCookieName(store.handle)}=${earlier}`,
        referer: `https://marktmorgen.com/@${store.handle}/p/${id}?utm_source=${long("s")}&utm_medium=${long("m")}&utm_campaign=${long("c")}&utm_content=${long("t")}`,
      },
      body: withConsent(new URLSearchParams({ handle: store.handle, product: id, billing_country: "US" })).toString(),
    })).catch((error) => {
      // Outside Next's request scope, the visit's count that the route leaves for after its answer throws; the order is open by then.
      if (!/outside a request scope/.test(String(error))) throw error;
    });
    return `5O190127TN36473${String(made).padStart(2, "0")}`;
  };
  const record = async (key: string) => String((await redis.pipeline([["GET", key]]))[0]);

  part("A product that the page left out is not handed over, though it is whole again later");
  await hold([a, b, d]);
  await setProductLink(OWNER, d, "");
  const offered = await press("offered@example.com", pack);
  await setProductLink(OWNER, d, "https://example.com/notes");
  const bought = await captureOrder(await fresh(), offered);
  if (bought.ok) await handOverPayPal(await fresh(), bought.paid);
  is("the buyer has the two offered", [bought.ok, await granted("offered@example.com")], [true, [a, b]]);

  part("Products that do not read are unknown, never an order from before they were kept");
  await hold([a, b]);
  for (const [what, kept] of [["text", "damaged"], ["null", null], ["empty", []], ["a number among them", [a, 7]], ["no id", [a, "a b"]], ["one alone", [a]], ["the same twice", [a, a]], ["too many", Array.from({ length: 21 }, (_, i) => `id${i}`)]] as const) {
    const order = await press("damaged@example.com", pack);
    const opened = JSON.parse(await record(`nl:ppsell:o:${order}`)) as Record<string, unknown>;
    await redis.pipeline([["SET", `nl:ppsell:o:${order}`, JSON.stringify({ ...opened, b: kept })]]);
    const before = captures;
    is(`${what}: PayPal is not asked for the money`, [await captureOrder(await fresh(), order), captures - before], [{ ok: false, reason: "unknown" }, 0]);
    const paidOnce = JSON.parse(await record(paidKey(offered))) as Record<string, unknown>;
    await redis.pipeline([["SET", paidKey(order), JSON.stringify({ ...paidOnce, order, b: kept })]]);
    is(`${what}, on a paid order: unknown`, await readPaidExact(order), "unknown");
    is(`${what}, on a paid order whose buyer comes back: nothing is handed over on it`, await captureOrder(await fresh(), order), { ok: false, reason: "unknown" });
  }

  part("The records at their heaviest are inside what the registry prices");
  {
    const many: string[] = [];
    for (let i = 0; i < MAX_BUNDLE_ITEMS; i += 1) many.push(await product(`Part ${i + 1}`, false));
    await hold(many);
    const pressed = await press(`${"e".repeat(64)}@${"d".repeat(185)}.com`, pack);
    // The same visit with an affiliate's click that could not be read (via_pending, cut at 200 characters by cleanMeta).
    const { meta } = JSON.parse(await record(`nl:ppsell:o:${pressed}`)) as { meta: Record<string, string> };
    const again = await openOrder(await fresh(), (await readListing(await fresh(), pack))!, "https://marktmorgen.com", { digitalConsent: TEST_CONSENT, inside: many, meta: { ...meta, via_pending: "p".repeat(300) } });
    if (!again.ok) throw new Error(`no order: ${again.reason}`);
    const order = again.order;
    // What the stand-in's order does not have: a discount ("off" and "sale", or "fair"), and a longer name for the store.
    const BESIDE = 80;
    const paid = await captureOrder(await fresh(), order);
    is("an order for twenty products", [paid.ok, paid.ok && paid.paid.b?.length], [true, MAX_BUNDLE_ITEMS]);
    for (const [family, key] of [["nl:ppsell:o:", `nl:ppsell:o:${order}`], ["nl:ppsell:paid:", paidKey(order)]] as const) {
      const bytes = ORDER_KEY_BYTES + Buffer.byteLength(key) + Buffer.byteLength(await record(key));
      const priced = ((FAMILIES[`${family}@lib/paypal-sales.ts`] as { parts: { bytes: number }[] }).parts).map((one) => one.bytes);
      is(`${family} ${bytes} bytes, priced at ${priced.join(" and ")}`, priced.every((most) => bytes + BESIDE <= most), true);
    }
    await hold([a, b]);
  }

  part("What one try of a bundle's hand-over bills, as the registry says, while its receipt is refused");
  {
    const courseIds: string[] = [];
    for (let i = 0; i < MAX_BUNDLE_ITEMS; i += 1) courseIds.push(await product(`Course ${i + 1}`, true));
    refuses = true;
    const { commandsPerReceiptTry, commandsPerBundledCourse } = PAYPAL_HAND_OVER_RETRY as Record<string, number>;
    const most = commandsPerReceiptTry + MAX_BUNDLE_ITEMS * commandsPerBundledCourse;
    const billed = async (paid: Paid) => {
      const real = redis.pipeline.bind(redis);
      let count = 0;
      redis.pipeline = (async (commands: (string | number)[][]) => {
        const before = redis.scriptCalls;
        const replies = await real(commands);
        count += commands.length + redis.scriptCalls - before;
        return replies;
      }) as typeof redis.pipeline;
      try { await handOverPayPal(await fresh(), paid).catch(() => undefined); } finally { redis.pipeline = real as typeof redis.pipeline; }
      return count;
    };
    await hold(courseIds);
    const whole = await buy("tries@example.com", pack, async () => undefined);
    const kept = await billed(whole);
    await hold(null);
    await setProductLink(OWNER, pack, "https://example.com/pack");
    const undone = await billed(whole);
    await setProductLink(OWNER, pack, "");
    await hold(courseIds);
    const over = await billed(await buy("tries@example.com", pack, async () => undefined));
    console.log(`        twenty courses: ${kept}; the bundle undone since: ${undone}; its second payment: ${over}; priced ${most}`);
    for (const [what, count] of [["twenty courses", kept], ["the bundle undone since", undone], ["a second payment for it", over]] as const) is(`${what}: at most what is priced`, count > commandsPerReceiptTry && count <= most, true);
    refuses = false;
  }

  part("Controls");
  await hold([a, b]);
  const old = await buy("old@example.com", pack, async (order) => {
    // An order opened before the products were kept: its record without them.
    const key = `nl:ppsell:o:${order}`;
    const [raw] = await redis.pipeline([["GET", key]]);
    const { b: kept, ...before } = JSON.parse(String(raw)) as Record<string, unknown>;
    is("the order keeps the bundle's products", kept, [a, b]);
    await redis.pipeline([["SET", key, JSON.stringify(before)]]);
    await hold([a, c]);
  });
  is("an order opened before they were kept has the bundle as it is now, as before", [await granted("old@example.com"), await told(old)], [[a, c], [a, c]]);
  const single = await buy("single@example.com", a, async () => undefined);
  is("a product that is no bundle holds nothing inside", [await granted("single@example.com", a), await told(single), "b" in single], [null, null, false]);
  done();
}
main().catch((error) => { console.log(error); process.exit(1); });
