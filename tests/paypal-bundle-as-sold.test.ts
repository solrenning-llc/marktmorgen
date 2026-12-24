/**
 * A PayPal bundle hands over what the buyer paid for, not what the bundle holds later (#4351, Codex X5).
 *
 * The order kept only the bundle's id. A creator who swapped a product while a buyer was on PayPal's page changed what
 * that buyer got: an order opened for A and B gave A and C. A card checkout writes the bundle's products on its
 * session; now a PayPal order keeps them too, and the purchase, the courses, the webhook event and a deleted person's
 * take-back all read them. Bought again after it changed, the purchase holds what every payment that stands bought, and
 * a refund takes away only what none of them did (#6035). Synthetic only: PayPal is a stand-in for fetch, Redis is lib/redis-memory.ts.
 */
import { TEST_CONSENT } from "./digital-consent-fixture";
import { readListing } from "@/lib/catalog";
import { editCourse, emptyCourse, saveCourse } from "@/lib/course";
import { allowanceWindow } from "@/lib/allowance-window";
import { bundleFor, ordersLinkFor } from "@/lib/buyer-orders";
import { ORDERS_BUNDLE_UNITS } from "@/lib/buyer-orders-rules";
import { MAX_BUNDLE_ITEMS, MAX_PURCHASE_ITEMS } from "@/lib/bundle-rules";
import { grantImported, importedFor, importedKey, importedReference } from "@/lib/imported-purchases";
import { emailKey, paidCourses, recordOpenEnrollment, storeKey } from "@/lib/learn";
import { handOverPayPal, sweepPayPal } from "@/lib/paypal-delivery";
import { type Paid, captureOrder, openOrder, ownKey } from "@/lib/paypal-sales";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setPayPalSeller, setProductBundle, setProductCourse, setProductLink, setSubscription, storeFolder, storeForEmail } from "@/lib/store";
import { ownErasureField, suppressedKey } from "@/lib/suppression";
import { addEndpoint, recentMessages, setSendHooksForTests } from "@/lib/webhooks";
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
/** The captures PayPal says were given back in full. */
const refunded = new Set<string>();
globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.hostname === "api.resend.com") return json({ id: "e" });
  if (url.hostname !== "api-m.paypal.com") return json({ object: "list", data: [], has_more: false });
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname === "/v2/checkout/orders" && init?.method === "POST") {
    made += 1;
    const id = `5O190127TN36473${String(made).padStart(2, "0")}`;
    return json({ id, status: "PAYER_ACTION_REQUIRED", links: [{ href: `https://www.paypal.com/checkoutnow?token=${id}`, rel: "payer-action" }] });
  }
  const order = /^\/v2\/checkout\/orders\/([A-Z0-9]+)\/capture$/.exec(url.pathname)?.[1];
  if (order) {
    const capture = { id: `3C679366HH9089${order.slice(-2)}`, status: "COMPLETED", amount: { currency_code: "USD", value: "49.00" } };
    return json({ id: order, status: "COMPLETED", payer: { email_address: payer }, purchase_units: [{ payee: { merchant_id: SELLER }, payments: { captures: [capture] } }] }, 201);
  }
  const capture = /^\/v2\/payments\/captures\/([A-Z0-9]+)$/.exec(url.pathname)?.[1];
  if (capture) return json({ id: capture, status: refunded.has(capture) ? "REFUNDED" : "COMPLETED", amount: { currency_code: "USD", value: "49.00" } });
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

  part("The person deletes themselves: what is taken back is what was handed over");
  await hold([a, b]);
  const erased = await buy("erased@example.com", pack, () => hold([a, c]));
  is("before it, they are in B's course", await courses("erased@example.com"), [b]);
  const listId = (await fresh()).listId!;
  await redis.pipeline([["HSET", suppressedKey(listId), ownErasureField(listId, "erased@example.com"), String(erased.at)]]);
  await handOverPayPal(await fresh(), erased);
  is("after it, in none, with no purchase", [await courses("erased@example.com"), await granted("erased@example.com")], [[], "none"]);

  part("Bought twice, the bundle changed in between, and the first one is refunded");
  /** A payment refunded in full, and looked at now. */
  const giveBack = async (paid: Paid) => {
    refunded.add(paid.capture);
    await redis.pipeline([["ZADD", `nl:ppsell:watch:${statsId}`, "0", paid.order]]);
    await sweepPayPal(await fresh(), Date.now() + 10_000);
  };
  /** The payment that the purchase names. */
  const holder = async (email: string) => (JSON.parse(String((await redis.pipeline([["HGET", importedKey(statsId, email), pack]]))[0])) as { job: string }).job;
  const has = async (email: string) => [await granted(email), await courses(email)];
  const twice = async (email: string) => {
    await hold([a, b]);
    const first = await buy(email, pack, async () => undefined);
    await hold([a, c]);
    return [first, await buy(email, pack, async () => undefined)];
  };
  const [first, second] = await twice("twice@example.com");
  is("before the refund, the purchase holds what both bought (#6035)", await granted("twice@example.com"), [a, b, c]);
  const working = redis.pipeline.bind(redis);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (commands.some((command) => command[0] === "HDEL" && command[2] === b)) throw new Error("synthetic");
    return working(commands);
  }) as typeof redis.pipeline;
  await giveBack(first);
  redis.pipeline = working;
  is("a course that could not be taken away changes nothing yet", await has("twice@example.com"), [[a, b, c], [b, c]]);
  await giveBack(first);
  is("the buyer has what the one that stands bought, and only its course", await has("twice@example.com"), [[a, c], [c]]);
  await giveBack(second);
  is("that one refunded too, they have none of it", await has("twice@example.com"), ["none", []]);

  part("Bought three times: nothing another payment may hold is taken away");
  const [one, two] = await twice("thrice@example.com");
  await hold([a, b]);
  await buy("thrice@example.com", pack, async () => undefined);
  await giveBack(one);
  is("both courses stay", await courses("thrice@example.com"), [b, c]);
  is("and the purchase names the earliest payment that stands", await holder("thrice@example.com"), `paypal:${two.order}`);

  part("Bought twice, the bundle changed in between, and the second one is refunded (#6035)");
  const [early, later] = await twice("later@example.com");
  is("they had what both bought", await has("later@example.com"), [[a, b, c], [b, c]]);
  await giveBack(later);
  is("what only that one bought is taken back, and the first one's stays", await has("later@example.com"), [[a, b], [b]]);
  is("the purchase is still the first payment's", await holder("later@example.com"), `paypal:${early.order}`);

  part("Bought three times: what one of the two that stand bought too stays, whichever is refunded");
  const [begun, middle] = await twice("third@example.com");
  const last = await buy("third@example.com", pack, async () => undefined);
  await giveBack(middle);
  is("the last one bought it too", await has("third@example.com"), [[a, b, c], [b, c]]);
  is("the purchase still names the payment it is dated by", await holder("third@example.com"), `paypal:${begun.order}`);
  await giveBack(last);
  is("and once that one is refunded, nothing holds it", await has("third@example.com"), [[a, b], [b]]);

  part("The payment that the purchase names is too old for its record to be kept");
  const [aged, recent] = await twice("aged@example.com");
  await redis.pipeline([["DEL", `nl:ppsell:paid:${aged.order}`]]);
  await giveBack(recent);
  is("the one refunded beside it takes nothing away", [await has("aged@example.com"), await holder("aged@example.com")], [[[a, b, c], [b, c]], `paypal:${aged.order}`]);
  const [older, between] = await twice("older@example.com");
  await buy("older@example.com", pack, async () => undefined);
  await redis.pipeline([["DEL", `nl:ppsell:paid:${older.order}`]]);
  await giveBack(between);
  is("nor with a third that stands", [await has("older@example.com"), await holder("older@example.com")], [[[a, b, c], [b, c]], `paypal:${older.order}`]);

  part("A standing payment that does not read takes nothing away");
  const [, unsure] = await twice("unsure@example.com");
  await redis.pipeline([["SADD", ownKey(statsId, "unsure@example.com", pack), "not an order"]]);
  await giveBack(unsure);
  is("all of it stays", await has("unsure@example.com"), [[a, b, c], [b, c]]);

  part("More payments stand than a refund reads: nothing is taken away on a part of them");
  const [, many] = await twice("many@example.com");
  await hold([a, b]);
  for (let i = 0; i < 7; i += 1) await buy("many@example.com", pack, async () => undefined);
  await giveBack(many);
  is("all of it stays", await has("many@example.com"), [[a, b, c], [b, c]]);

  part("The purchase changes, or goes, while the second payment is added to it");
  /** Buys A and B, then A and C, with `meanwhile` run between the reading of the purchase and its writing. */
  const during = async (email: string, meanwhile: (key: string) => void) => {
    await hold([a, b]);
    await buy(email, pack, async () => undefined);
    await hold([a, c]);
    let left = 1;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const out = await working(commands);
      if (left && commands.length === 1 && commands[0][0] === "HGET" && commands[0][1] === importedKey(statsId, email) && commands[0][2] === pack) {
        left -= 1;
        meanwhile(importedKey(statsId, email));
      }
      return out;
    }) as typeof redis.pipeline;
    await buy(email, pack, async () => undefined);
    redis.pipeline = working;
    return left;
  };
  is("(control) it was changed there", await during("changed@example.com", (key) => redis.run(["HSET", key, pack, JSON.stringify({ at: 1, job: "paypal:5O190127TN3647399", items: ["other00001"] })])), 0);
  is("what was put there meanwhile stays, with what this one bought beside it", await granted("changed@example.com"), ["other00001", a, c]);
  is("(control) it was deleted there", await during("gone@example.com", (key) => redis.run(["HDEL", key, pack])), 0);
  is("a purchase deleted meanwhile is not made again", await granted("gone@example.com"), "none");

  part("A course of the refunded payment that the buyer has a group place in too");
  await hold([a, b]);
  await buy("grouped@example.com", pack, async () => undefined);
  await grantImported(statsId, `group:${"a".repeat(16)}`, [{ email: "grouped@example.com", productId: c, items: null }], 1_700_000_000, (await fresh()).sid!);
  await recordOpenEnrollment(await fresh(), "grouped@example.com", c, 1_700_000_000);
  await hold([a, c]);
  await giveBack(await buy("grouped@example.com", pack, async () => undefined));
  is("the purchase loses it", await granted("grouped@example.com"), [a, b]);
  is("the place still opens it", [...(await paidCourses(await fresh(), "grouped@example.com")).keys()].sort(), [b, c].sort());

  part("Two whole bundles, one product apart: more than one bundle holds, and still read");
  const full: string[] = [];
  for (let i = 0; i <= MAX_BUNDLE_ITEMS; i += 1) full.push(await product(`Guide ${i}`, false));
  await hold(full.slice(0, MAX_BUNDLE_ITEMS));
  await buy("full@example.com", pack, async () => undefined);
  await hold(full.slice(1));
  const over = await buy("full@example.com", pack, async () => undefined);
  const read = async (email: string) => (await importedFor({ ...(await fresh()), pastBuyers: true }, email)).map((p) => p.items);
  is("every product of both", await read("full@example.com"), [full]);
  const shop = { ...(await fresh()), pastBuyers: true };
  const link = (await ordersLinkFor(shop, "full@example.com", "https://marktmorgen.com"))!.split("token=")[1];
  const counted = `nl:traffic:r:${await storeFolder(OWNER)}:${allowanceWindow(shop)!.id}`;
  /** Shows the pack on the list of purchases: how many products, and the buyer requests it took. */
  const show = async () => {
    const before = Number(redis.run(["GET", counted]) ?? 0);
    const shown = await bundleFor(shop, link, importedReference(statsId, "full@example.com", pack), "main");
    return [shown?.items.lines.length, Number(redis.run(["GET", counted])) - before];
  };
  const [products, requests] = await show();
  is("all of them are shown", products, full.length);
  await giveBack(over);
  is("and what stands after the second is refunded", await read("full@example.com"), [full.slice(0, MAX_BUNDLE_ITEMS)]);
  const [fewer, least] = await show();
  is("a longer list is paid for as a second bundle's answer", [fewer, Number(requests) - Number(least)], [MAX_BUNDLE_ITEMS, ORDERS_BUNDLE_UNITS]);
  const most = Array.from({ length: MAX_PURCHASE_ITEMS }, (_, i) => `earlier${String(i).padStart(4, "0")}`);
  const put = (items: string[]) => redis.run(["HSET", importedKey(statsId, "most@example.com"), pack, JSON.stringify({ at: 1, job: "paypal:5O190127TN3647399", items })]);
  put(most);
  is("the most a purchase lists is read", await read("most@example.com"), [most]);
  await buy("most@example.com", pack, async () => undefined);
  is("past it, the last ones bought are kept, and it is still read", await read("most@example.com"), [[...most, ...full.slice(1)].slice(-MAX_PURCHASE_ITEMS)]);
  put([...most, "onemore01"]);
  is("a longer list is no purchase's", await read("most@example.com").catch((error: Error) => error.name), "UnknownReplyError");

  part("Held by something other than a PayPal payment: left as it was given");
  await hold([a, b]);
  await redis.pipeline([["HSET", importedKey(statsId, "gifted@example.com"), pack, JSON.stringify({ at: 1, job: `gift:${"a".repeat(16)}`, items: [a, b] })]]);
  await hold([a, c]);
  const beside = await buy("gifted@example.com", pack, async () => undefined);
  is("the gift is what it was", await granted("gifted@example.com"), [a, b]);
  await giveBack(beside);
  is("and stays when the payment is refunded", await granted("gifted@example.com"), [a, b]);

  part("Bought twice, the one that stands from before the products were kept");
  await hold([a, b]);
  const kept = await buy("before@example.com", pack, async () => undefined);
  const unkept = await buy("before@example.com", pack, async (order) => {
    const [raw] = await redis.pipeline([["GET", `nl:ppsell:o:${order}`]]);
    await redis.pipeline([["SET", `nl:ppsell:o:${order}`, JSON.stringify({ ...(JSON.parse(String(raw)) as object), b: undefined })]]);
  });
  is("its record has no list", "b" in unkept, false);
  let taken = 0;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    taken += commands.filter((command) => command[0] === "HDEL" && command[2] === b).length;
    return working(commands);
  }) as typeof redis.pipeline;
  await giveBack(kept);
  redis.pipeline = working;
  is("the purchase stays as it was", await has("before@example.com"), [[a, b], [b]]);
  is("a course both hold is never taken away and given again, which would move its start", taken, 0);

  part("An ordinary product that becomes a bundle while the buyer is on PayPal's page");
  await hold(null);
  await setProductLink(OWNER, pack, "https://example.com/pack");
  const grown = await buy("grown@example.com", pack, async () => {
    await setProductLink(OWNER, pack, "");
    await hold([a, b]);
  });
  is("the buyer has the product they paid for, with nothing more inside", [await granted("grown@example.com"), await courses("grown@example.com"), await told(grown)], [null, [], null]);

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
  is("a product that is no bundle holds nothing inside", [await granted("single@example.com", a), await told(single), single.b], [null, null, []]);
  done();
}
main().catch((error) => { console.log(error); process.exit(1); });
