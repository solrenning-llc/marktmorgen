/**
 * A PayPal order whose bundle was given other products while its buyer was on PayPal's page (#4351, Codex X5; #6349).
 *
 * The order kept only the bundle's id, and the hand-over gives what the bundle holds by then: a creator who swapped a
 * product in between changed what the buyer got for their money. An order now keeps a print of the products its bundle
 * had. A return that reads other products there does not ask PayPal for the payment, and marks the order, which is kept
 * for thirty days from its opening: no later return asks either. Through the two real routes.
 * Synthetic only: PayPal is a stand-in for fetch, Redis is lib/redis-memory.ts.
 */
import { NextRequest } from "next/server";
import { POST as payPayPal } from "@/app/api/store/paypal/checkout/route";
import { GET as comeBack } from "@/app/api/store/paypal/return/route";
import { withConsent } from "./digital-consent-fixture";
import { wordsIn } from "@/lib/buyer-words";
import { importedKey } from "@/lib/imported-purchases";
import { ORDER_KEY_BYTES } from "@/lib/order-data";
import { LANGUAGES, type LanguageCode } from "@/lib/store-language";
import { addProduct, claimHandle, ensureListId, ensureStatsId, setPayPalSeller, setProductBundle, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { channelCookieName, nextChannelCookie } from "@/lib/visit-channel";
import { productIds } from "@/lib/catalog";
import { COMMAND, ORDER_COMPUTE, PAYPAL_CAPTURE_WATCH } from "./plan-cost-registry";
import { FAMILIES } from "./store-data-registry";
import { paidPeriod } from "./billing-period-fixture";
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
/** How many times PayPal was asked to take a payment, and whether it says no. */
let captures = 0;
let declines = false;
/** Whether PayPal's answers about an order are lost on the way. */
let lost = false;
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
    captures += 1;
    if (lost) throw new TypeError("fetch failed");
    if (declines) return json({ name: "UNPROCESSABLE_ENTITY", details: [{ issue: "INSTRUMENT_DECLINED" }] }, 422);
    const capture = { id: `3C679366HH9089${order.slice(-2)}`, status: "COMPLETED", amount: { currency_code: "USD", value: "49.00" } };
    return json({ id: order, status: "COMPLETED", payer: { email_address: `buyer${order.slice(-2)}@example.com` }, purchase_units: [{ payee: { merchant_id: SELLER }, payments: { captures: [capture] } }] }, 201);
  }
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;
console.error = () => {};

async function product(title: string): Promise<string> {
  const added = await addProduct(OWNER, title, "", "49", null);
  if (!added.ok) throw new Error("no product");
  await setProductLink(OWNER, added.product.id, "https://example.com/guide");
  return added.product.id;
}

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "paypal-bundle-shop", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await ensureListId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_PayPalBundle1", subscriptionId: "sub_PayPalBundle1", active: true, period: paidPeriod() });
  await setPayPalSeller(OWNER, SELLER);
  const [a, b, c] = [await product("Guide"), await product("Notes"), await product("Cards")];
  const added = await addProduct(OWNER, "The pack", "", "49", null);
  if (!added.ok) throw new Error("no pack");
  const pack = added.product.id;
  const fresh = async () => (await storeForEmail(OWNER))!;
  const hold = async (items: string[] | null) => {
    if (!(await setProductBundle(OWNER, pack, items)).ok) throw new Error("the bundle was not changed");
  };
  const statsId = (await fresh()).statsId!;
  const record = async (order: string) => String((await redis.pipeline([["GET", `nl:ppsell:o:${order}`]]))[0]);

  /** Presses "Pay with PayPal" on the product's page, with the longest tags a visit may carry; the order PayPal opened. */
  const press = async (id: string): Promise<string> => {
    const store = await fresh();
    const before = made;
    const long = (letter: string) => letter.repeat(80);
    const earlier = nextChannelCookie(undefined, { source: long("f").slice(0, 60), medium: "", campaign: "" }, Date.now() / 1000);
    await payPayPal(new NextRequest("https://marktmorgen.com/api/store/paypal/checkout", {
      method: "POST",
      headers: {
        host: "marktmorgen.com",
        "x-real-ip": `192.0.2.${made + 1}`, // a connection each: the route takes 20 checkouts from one in ten minutes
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
    if (made !== before + 1) throw new Error("PayPal opened no order");
    return `5O190127TN36473${String(made).padStart(2, "0")}`;
  };
  /** The buyer comes back from PayPal: what the page says, how many times PayPal was asked, and what they were given. */
  const back = async (order: string, id = pack) => {
    const before = captures;
    const answer = await comeBack(new NextRequest(`https://marktmorgen.com/api/store/paypal/return?store=paypal-bundle-shop&token=${order}`, { headers: { host: "marktmorgen.com", "x-real-ip": `192.0.2.${Number(order.slice(-2))}` } }));
    const where = new URL(answer.headers.get("location") ?? "https://none.example");
    const [raw] = await redis.pipeline([["HGET", importedKey(statsId, `buyer${order.slice(-2)}@example.com`), id]]);
    return { said: where.searchParams.get("status") ?? where.pathname.split("/").pop(), asked: captures - before, given: raw === null ? "nothing" : (JSON.parse(String(raw)) as { items: string[] | null }).items };
  };
  const refused = { said: "paypal-changed", asked: 0, given: "nothing" };
  const waiting = async () => (await redis.pipeline([["ZCARD", `nl:ppsell:pending:${statsId}`]]))[0];

  part("Control: the bundle as it was offered");
  await hold([a, b]);
  is("paid, and handed over", await back(await press(pack)), { said: "thanks", asked: 1, given: [a, b] });
  let order = await press(pack);
  await hold([b, a]);
  is("the same products in another order are the same bundle", await back(order), { said: "thanks", asked: 1, given: [b, a] });

  part("Was RED: the bundle changes while the buyer is on PayPal's page");
  for (const [what, items] of [["a product swapped", [a, c]], ["one more", [a, b, c]], ["an ordinary product again", null]] as const) {
    await hold([a, b]);
    order = await press(pack);
    await hold(items === null ? null : [...items]);
    is(what, await back(order), refused);
    is(`${what}: nothing is left waiting on PayPal`, await waiting(), 0);
    is(`${what}: four more returns`, [await back(order), await back(order), await back(order), await back(order)], [refused, refused, refused, refused]);
  }
  await hold([a, b, c]);
  order = await press(pack);
  await hold([a, b]);
  is("one less", await back(order), refused);
  await hold([a, b, c]);
  is("put back as it was offered: the order was refused already, and stays so", await back(order), refused);
  is("a new one is paid", await back(await press(pack)), { said: "thanks", asked: 1, given: [a, b, c] });
  const alone = await product("Alone");
  order = await press(alone);
  await setProductLink(OWNER, alone, "");
  if (!(await setProductBundle(OWNER, alone, [a, b])).ok) throw new Error("not a bundle");
  is("an ordinary product that became a bundle (#6349)", await back(order, alone), refused);

  part("Two returns at the same moment");
  const plain = redis.pipeline.bind(redis);
  /** Comes back, and does `first` right before this return sends its command that begins with `words`. */
  const meanwhile = async (what: string, words: string[], first: () => Promise<void>) => {
    let met = false;
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!met && words.every((word, i) => String(commands[0]?.[i]).startsWith(word))) {
        met = true;
        await first();
      }
      return plain(commands);
    }) as typeof redis.pipeline;
    const said = await back(what);
    redis.pipeline = plain;
    is("the other return came in between", met, true);
    return said;
  };
  await hold([a, b]);
  order = await press(pack);
  await hold([a, c]);
  let other: unknown;
  is("this one finds the change, and the other, which read the bundle as it was offered, takes the payment", await meanwhile(order, ["SET", `nl:ppsell:o:${order}`], async () => {
    await hold([a, b]);
    other = await back(order);
  }), { said: "thanks", asked: 1, given: [a, b] });
  is("the other took the payment", other, { said: "thanks", asked: 1, given: [a, b] });
  await hold([a, b]);
  order = await press(pack);
  await hold([a, c]);
  let unmarked = 0;
  const unmarkFails = redis.pipeline;
  is("the same, and the mark does not go: paid all the same", await meanwhile(order, ["SET", `nl:ppsell:o:${order}`], async () => {
    await hold([a, b]);
    other = await back(order);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] === "SET" && String(commands[0][1]) === `nl:ppsell:o:${order}` && (unmarked += 1) > 0) throw new TypeError("fetch failed");
      return plain(commands);
    }) as typeof redis.pipeline;
  }), { said: "thanks", asked: 1, given: [a, b] });
  redis.pipeline = unmarkFails;
  is("control: it was tried once", unmarked, 1);
  await hold([a, b]);
  order = await press(pack);
  is("this one read the bundle as it was offered, and takes the payment while the other finds the change", await meanwhile(order, ["ZADD", "nl:ppsell:pending:"], async () => {
    await hold([a, c]);
    other = await back(order);
  }), { said: "thanks", asked: 1, given: [a, b] });
  is("the other is told that its own page did not", other, refused);
  for (const wrong of [["x", null], [null, "x"], [null], "the database does not answer"]) {
    await hold([a, b]);
    order = await press(pack);
    await hold([a, c]);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await plain(commands);
      if (commands[0]?.[0] === "ZSCORE" && typeof wrong === "string") throw new TypeError("fetch failed");
      return commands[0]?.[0] === "ZSCORE" ? (wrong as unknown[]) : replies;
    }) as typeof redis.pipeline;
    is(`where it stands answers ${JSON.stringify(wrong)}: PayPal is not asked either, and nothing is said of it`, await back(order), { said: "paypal-error", asked: 0, given: "nothing" });
    redis.pipeline = plain;
    is("and the order keeps no mark", (JSON.parse(await record(order)) as { x?: unknown }).x, undefined);
  }
  const unsaid = { said: "paypal-error", asked: 0, given: "nothing" };
  for (const wrong of ["the database does not answer", null, "QUEUED"]) {
    await hold([a, b]);
    order = await press(pack);
    await hold([a, c]);
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (commands[0]?.[0] !== "SET" || !String(commands[0][2]).includes('"x":1')) return plain(commands);
      if (wrong === "the database does not answer") throw new TypeError("fetch failed");
      return [wrong];
    }) as typeof redis.pipeline;
    is(`the mark is not confirmed (${wrong}), at each of five returns: the same is said at each, and PayPal is never asked`, [await back(order), await back(order), await back(order), await back(order), await back(order)], [unsaid, unsaid, unsaid, unsaid, unsaid]);
    redis.pipeline = plain;
  }
  await hold([a, b]);
  order = await press(pack);
  await hold([a, c]);
  is("the order's record goes, with its buyer deleted, before the mark: it is not made again", [await meanwhile(order, ["SET", `nl:ppsell:o:${order}`], async () => void (await plain([["DEL", `nl:ppsell:o:${order}`]]))), await record(order)], [unsaid, "null"]);

  await hold([a, b]);
  order = await press(pack);
  await hold([a, c]);
  await back(order);
  const [left] = await plain([["TTL", `nl:ppsell:o:${order}`]]);
  is("a refused order is kept for thirty days from its opening", Number(left) > 30 * 86_400 - 60 && Number(left) <= 30 * 86_400, true);
  const words = async (...answers: unknown[]) => [...answers, await back(order)].map((one) => (one as { said: string }).said);
  await hold([a, b]);
  order = await press(pack);
  await hold([a, c]);
  lost = true;
  let mine: unknown = await meanwhile(order, ["SET", `nl:ppsell:o:${order}`], async () => {
    await hold([a, b]);
    other = await back(order);
  });
  lost = false;
  is("the other asks PayPal right before this one's mark, and the answer is lost: both wait on PayPal, and so does the next", await words(mine, other), ["thanks", "thanks", "thanks"]);
  await hold([a, b]);
  order = await press(pack);
  lost = true;
  mine = await meanwhile(order, ["ZADD", "nl:ppsell:pending:"], async () => {
    await hold([a, c]);
    other = await back(order);
  });
  lost = false;
  is("this one asks PayPal right after the other's mark, and the answer is lost: it waits, and so does the next", await words(mine, other), ["thanks", "paypal-changed", "thanks"]);

  part("An order from before, and a product that is no bundle, are paid as before");
  await hold([a, b]);
  order = await press(pack);
  const { b: print, ...old } = JSON.parse(await record(order)) as Record<string, unknown>;
  is("the print is sixteen characters", typeof print === "string" && /^[0-9a-f]{16}$/.test(print), true);
  await redis.pipeline([["SET", `nl:ppsell:o:${order}`, JSON.stringify(old)]]);
  await hold([a, c]);
  is("an order with no print", await back(order), { said: "thanks", asked: 1, given: [a, c] });
  is("a product that is no bundle", await back(await press(a), a), { said: "thanks", asked: 1, given: null });

  part("After a try that PayPal was asked for");
  await hold([a, b]);
  order = await press(pack);
  declines = true;
  is("PayPal says no", await back(order), { said: "paypal-declined", asked: 1, given: "nothing" });
  declines = false;
  await hold([a, c]);
  is("approved again after the bundle changed: PayPal is not asked", await back(order), refused);
  await hold([a, b]);
  order = await press(pack);
  await plain([["DEL", `nl:ppsell:pending:${statsId}`]]);
  lost = true;
  is("PayPal's answer is lost: it may have taken the payment", [await back(order), await waiting()], [{ said: "thanks", asked: 1, given: "nothing" }, 1]);
  lost = false;
  await hold([a, c]);
  const marks: string[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    marks.push(...commands.filter((command) => String(command[2]).includes('"x":1')).map(String));
    return plain(commands);
  }) as typeof redis.pipeline;
  is("the next return asks for nothing, and still waits on PayPal", [await back(order), await waiting()], [{ said: "thanks", asked: 0, given: "nothing" }, 1]);
  redis.pipeline = plain;
  is("and never marks it as changed", marks, []);

  part("The notice, and the record's weight");
  is("the notice is there in every language", (Object.keys(LANGUAGES) as LanguageCode[]).every((lang) => Boolean(wordsIn(lang).notices["paypal-changed"]?.title)), true);
  is("and each speaks of the buyer's PayPal account", (Object.keys(LANGUAGES) as LanguageCode[]).filter((lang) => (wordsIn(lang).notices["paypal-changed"]?.body ?? "").split("PayPal").length !== 3), []);
  is("and it does not say that nothing was charged, which one return cannot know", wordsIn("en").notices["paypal-changed"]?.body.includes("Nothing was charged"), false);
  const key = `nl:ppsell:o:${await press(pack)}`;
  const bytes = ORDER_KEY_BYTES + Buffer.byteLength(key) + Buffer.byteLength(await record(key.slice("nl:ppsell:o:".length)));
  const priced = (FAMILIES["nl:ppsell:o:@lib/paypal-sales.ts"] as { parts: { bytes: number }[] }).parts.map((one) => one.bytes);
  is(`${bytes} bytes, priced at ${priced.join(" and ")}`, priced.every((most) => bytes <= most), true);

  part("A store too long for its own record: the bundle's own record is read, once a return");
  await hold(null);
  for (let i = 0; i < 25; i += 1) await product(`Later ${i + 1}`);
  const held = (await fresh()).catalog;
  const far = productIds(await fresh()).filter((id) => !held.head.some((listing) => listing.id === id)).at(-1)!;
  const sell = async (items: string[]) => {
    await setProductLink(OWNER, far, "");
    if (!(await setProductBundle(OWNER, far, items)).ok) throw new Error("the bundle was not changed");
  };
  await sell([a, b]);
  order = await press(far);
  const away = (command: (string | number)[]) => command[0] === "GET" && String(command[1]).endsWith(`:l:${far}`);
  let wrong: unknown;
  let sent: string[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    const replies = await plain(commands);
    sent.push(...commands.map((command) => (away(command) ? "the bundle" : String(command[1]).split(":").slice(0, 3).join(":"))));
    return replies.map((reply, i) => (wrong !== undefined && away(commands[i]) ? wrong : reply));
  }) as typeof redis.pipeline;
  for (wrong of [7, "", "{}"]) {
    order = await press(far);
    // Read again by the hand-over, which has rules of its own for what does not read.
    is(`its record answers ${JSON.stringify(wrong)}: PayPal is asked, as before`, (await back(order, far)).asked, 1);
  }
  order = await press(far);
  wrong = null;
  is("its record is gone, deleted: PayPal is not asked", await back(order, far), refused);
  wrong = undefined;
  order = await press(far);
  sent = [];
  is("one that reads: paid", await back(order, far), { said: "thanks", asked: 1, given: [a, b] });
  is("the bundle read once between counting the try and putting the order in pending", sent.slice(sent.indexOf("nl:ppsell:try"), sent.indexOf("nl:ppsell:pending")).filter((key) => key === "the bundle").length, PAYPAL_CAPTURE_WATCH.bundleReadsPerTryAtMost);
  redis.pipeline = plain;
  await sell([a, b]);
  order = await press(far);
  await sell([a, c]);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    sent.push(...commands.map((command) => (away(command) ? "the bundle" : `${command[0]} ${String(command[1]).split(":").slice(0, 3).join(":")}`)));
    return plain(commands);
  }) as typeof redis.pipeline;
  sent = [];
  const first = order;
  is("it changed", await back(order, far), refused);
  redis.pipeline = plain;
  const ofOrder = () => sent.filter((one) => one === "the bundle" || one.includes(" nl:ppsell:"));
  is("the order's commands: whether it is paid, its record and count, the try counted, the bundle, where it stands, the mark, and where it stands", ofOrder(), ["GET nl:ppsell:paid", "GET nl:ppsell:o", "GET nl:ppsell:try", "INCR nl:ppsell:try", "EXPIREAT nl:ppsell:try", "the bundle", "ZSCORE nl:ppsell:pending", "GET nl:ppsell:paid", "SET nl:ppsell:o", "ZSCORE nl:ppsell:pending", "GET nl:ppsell:paid"]);
  await sell([a, b]);
  order = await press(far);
  await sell([a, c]);
  redis.pipeline = (async (commands: (string | number)[][]) => {
    sent.push(...commands.map((command) => (away(command) ? "the bundle" : `${command[0]} ${String(command[1]).split(":").slice(0, 3).join(":")}`)));
    return commands[0]?.[0] === "SET" && String(commands[0][2]).includes('"x":1') ? [null] : plain(commands);
  }) as typeof redis.pipeline;
  const beyond: number[] = [];
  for (let i = 0; i < 3; i += 1) {
    sent = [];
    await back(order, far);
    beyond.push(ofOrder().length - 3);
  }
  is("the mark never confirmed: what each of its three tries sends besides those reads, which the registry prices with one more for a mark that goes", beyond, Array(3).fill(PAYPAL_CAPTURE_WATCH.refusedCommandsPerTryAtMost - 1));
  is("the three together inside a fifth of the order's own work", PAYPAL_CAPTURE_WATCH.capturesAskedPerOrderAtMost * PAYPAL_CAPTURE_WATCH.refusedCommandsPerTryAtMost * COMMAND < ORDER_COMPUTE / 5, true);
  order = first;
  const each: number[] = [];
  redis.pipeline = (async (commands: (string | number)[][]) => {
    sent.push(...commands.map((command) => (away(command) ? "the bundle" : `${command[0]} ${String(command[1]).split(":").slice(0, 3).join(":")}`)));
    return plain(commands);
  }) as typeof redis.pipeline;
  for (let i = 0; i < 6; i += 1) {
    sent = [];
    is("the same is said", await back(order, far), refused);
    each.push(ofOrder().length);
  }
  redis.pipeline = plain;
  is("every return after it sends only the three reads that any return begins with", each, [3, 3, 3, 3, 3, 3]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
