/**
 * A payment PayPal confirms after the store took the product down (lib/paypal-delivery.ts, toldGone). Before, the order
 * left the list with a line in the log: the buyer had paid, got nothing and was told by the page that it was "being
 * handed over", and the creator was never asked to refund it. Real stores, sweep and page; PayPal and the sender are
 * stand-ins in memory.
 */
import { importedKey } from "@/lib/imported-purchases";
import { renderToReadableStream } from "react-dom/server";
import ThanksPage from "@/app/[handle]/thanks/page";
import { TEST_CONSENT } from "./digital-consent-fixture";
import { addProduct, claimHandle, ensureStatsId, removeProduct, setLanguage, setPayPalSeller, setProductLink, setSubscription, storeForEmail } from "@/lib/store";
import { readListing } from "@/lib/catalog";
import { captureOrder, handOverKey, openOrder } from "@/lib/paypal-sales";
import { deletionListId, sweepPayPal } from "@/lib/paypal-delivery";
import { suppressedKey, suppressionPrint } from "@/lib/suppression";
import { thanksWords } from "@/lib/buyer-words/thanks";
import { PAYPAL_CANCEL_WORDS } from "@/lib/buyer-words/paypal-cancel";
import { goneBuyerNotice } from "@/lib/paypal-cancel";
import { answering } from "./security/next-headers";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";
import { PAYPAL_HAND_OVER_RETRY } from "./plan-cost-registry";

const SELLER = "7KNGBPH2U58GQ";
const orders = new Map<string, Record<string, unknown>>();
const emails: { to: string[]; subject: string; text: string; html?: string }[] = [];
let captureWith: (order: string) => Record<string, unknown> = () => ({});
let made = 0;
/** Every address the sender was asked for, and those it refuses now. */
const asked: string[] = [];
const refuses = new Set<string>();
/** The sender's own answer, in place of taking the email. */
let answers: (() => Response) | null = null;
const orderId = (n: number) => `7E190127TN36471${String(n).padStart(2, "0")}`;

function pending(order: string, email: string | null): Record<string, unknown> {
  return {
    id: order,
    status: "COMPLETED",
    ...(email ? { payer: { email_address: email } } : {}),
    purchase_units: [{ payee: { merchant_id: SELLER }, payments: { captures: [{ id: `5C679366HH9087${order.slice(-2)}`, status: "PENDING", amount: { currency_code: "USD", value: "49.00" } }] } }],
  };
}

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
  if (url.hostname === "api.resend.com") {
    const mail = JSON.parse(String(init?.body)) as (typeof emails)[number];
    asked.push(mail.to[0]);
    if (answers) return answers();
    if (refuses.has(mail.to[0])) return json({ name: "validation_error" }, 422);
    emails.push(mail);
    return json({ id: `e${emails.length}` });
  }
  if (url.hostname !== "api-m.paypal.com") return json({ error: "unexpected" }, 404);
  const method = init?.method ?? "GET";
  if (url.pathname === "/v1/oauth2/token") return json({ access_token: "A21AApartner", token_type: "Bearer", expires_in: 32400 });
  if (url.pathname === "/v2/checkout/orders" && method === "POST") {
    made += 1;
    const id = orderId(made);
    orders.set(id, { id, status: "PAYER_ACTION_REQUIRED" });
    return json({ id, status: "PAYER_ACTION_REQUIRED", links: [{ href: `https://www.paypal.com/checkoutnow?token=${id}`, rel: "payer-action" }] });
  }
  const capture = /^\/v2\/checkout\/orders\/([A-Z0-9]+)\/capture$/.exec(url.pathname)?.[1];
  if (capture && method === "POST") {
    const body = captureWith(capture);
    orders.set(capture, body);
    return json(body, 201);
  }
  const read = /^\/v2\/checkout\/orders\/([A-Z0-9]+)$/.exec(url.pathname)?.[1];
  if (read && method === "GET") return orders.has(read) ? json(orders.get(read)) : json({ name: "RESOURCE_NOT_FOUND" }, 404);
  return json({ name: "RESOURCE_NOT_FOUND" }, 404);
}) as typeof fetch;

async function page(order: string): Promise<string> {
  answering(new Request(`https://marktmorgen.com/@harbor/thanks?paypal=${order}`, { headers: { "x-forwarded-for": "203.0.113.9" } }));
  const outer = (await ThanksPage({ params: Promise.resolve({ handle: "@harbor" }), searchParams: Promise.resolve({ paypal: order }) })) as { type: (p: unknown) => Promise<unknown>; props: unknown };
  const tree = await outer.type(outer.props);
  const stream = await renderToReadableStream(tree as React.ReactElement, { onError: () => {} });
  await stream.allReady;
  return new Response(stream).text();
}

const to = (address: string) => emails.filter((e) => e.to.includes(address));
const KEY = "re_test_paypal_sales";

const realNow = Date.now.bind(Date);
let ahead = 0;
Date.now = () => realNow() + ahead;

async function main(): Promise<void> {
  redis.clear();
  console.error = () => {};
  delete process.env.PAYPAL_ENV;
  process.env.RESEND_API_KEY = KEY;
  process.env.STRIPE_SECRET_KEY = "sk_test_synthetic_only";
  process.env.PAYPAL_PARTNER_CLIENT_ID = "AZpartnerClientId0123456789";
  process.env.PAYPAL_PARTNER_SECRET = "EPpartnerSecret0123456789";
  process.env.PAYPAL_PARTNER_MERCHANT_ID = "PARTNERMERCH01";
  process.env.PAYPAL_BN_CODE = "NimbusLabs_SP";

  part("Every language says everything English says");
  for (const code of Object.keys(PAYPAL_CANCEL_WORDS)) {
    const notice = goneBuyerNotice({ language: code, storeName: "Shop9", money: "Money9", order: "Order9" });
    const text = [notice.subject, notice.heading, ...notice.paragraphs].join("\n");
    is(`${code}: the store, the money and the order are placed`, [notice.paragraphs.length, ["Shop9", "Money9", "Order9", "Marktmorgen"].every((v) => text.includes(v)), code === "en" || notice.heading !== PAYPAL_CANCEL_WORDS.en.goneHeading], [4, true, true]);
  }

  const OWNER = "owner@example.com";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  await setPayPalSeller(OWNER, SELLER);
  await setLanguage(OWNER, "de");
  const fresh = async () => (await storeForEmail(OWNER))!;
  const statsId = (await fresh()).statsId!;
  captureWith = (order) => pending(order, `buyer${Number(order.slice(-2))}@example.com`);
  /** An order PayPal holds, its product taken down, then confirmed by PayPal: owed its hand-over at the next sweep. */
  const confirmed = async (options: { keeps?: boolean; again?: { id: string; buyer: string } } = {}) => {
    const added = options.again ? { ok: true as const, product: { id: options.again.id } } : await addProduct(OWNER, "Sourdough Guide", "", "49", null);
    if (!added.ok) throw new Error("no product");
    await setProductLink(OWNER, added.product.id, "https://example.com/guide");
    const store = await fresh();
    const opened = await openOrder(store, (await readListing(store, added.product.id))!, "https://marktmorgen.com", { digitalConsent: TEST_CONSENT });
    if (!opened.ok) throw new Error(`no order: ${opened.reason}`);
    const { order } = opened;
    const buyer = options.again?.buyer ?? `buyer${Number(order.slice(-2))}@example.com`;
    captureWith = () => pending(order, buyer);
    const held = await captureOrder(store, order);
    if (held.ok || held.reason !== "pending") throw new Error("not held");
    if (!options.keeps) await removeProduct(OWNER, added.product.id);
    const body = orders.get(order) as { purchase_units: { payments: { captures: { status: string }[] } }[] };
    body.purchase_units[0].payments.captures[0].status = "COMPLETED";
    return { order, id: added.product.id, buyer };
  };
  let most = 0;
  const sweep = async (hours = 1) => {
    ahead += hours * 3_600_000;
    asked.length = 0;
    // As the five-minute job does: a store whose sweep throws is swept again the next time (lib/checkout-sweep.ts).
    const was = redis.pipeline;
    let sent = 0;
    redis.pipeline = (async (commands: (string | number)[][]) => ((sent += commands.length), was.call(redis, commands))) as typeof redis.pipeline;
    await sweepPayPal(await fresh(), Date.now() + 10_000).catch(() => undefined);
    redis.pipeline = was;
    most = Math.max(most, sent);
    return [...asked].sort();
  };
  const owed = async (order: string) => ((await redis.pipeline([["ZSCORE", handOverKey(statsId), order]]))[0] === null ? "" : "owed");

  part("PayPal confirms the payment after the product was removed");
  const one = await confirmed();
  is("the buyer and the creator are each told once, and the order leaves the list", [await sweep(), await owed(one.order)], [[one.buyer, OWNER], ""]);
  is("no sweep after it says it again", [await sweep(), await sweep(24)], [[], []]);
  const [mine] = to(one.buyer);
  const [theirs] = to(OWNER);
  is("the buyer's is in the store's language: what happened, the money, the order, who to ask", [mine.subject, mine.text.includes("49"), mine.text.includes(one.order), mine.text.includes("Harbor Kitchen"), mine.html?.includes('<html lang="de')], [PAYPAL_CANCEL_WORDS.de.goneSubject("Harbor Kitchen"), true, true, true, true]);
  is("the creator's asks for the refund and names the order", [theirs.subject, theirs.text.includes(one.order), theirs.text.includes("$49")], ["Please refund a PayPal payment: its product was removed", true, true]);
  const html = await page(one.order);
  is("the page says so in German, and never that it is being handed over", [html.includes(PAYPAL_CANCEL_WORDS.de.goneHeading), html.includes(thanksWords("de").ppHandingOver)], [true, false]);

  is("the whole sweep sends fewer commands than one try of a receipt is priced at", most > 0 && most <= PAYPAL_HAND_OVER_RETRY.commandsPerReceiptTry, true);

  part("(control) The product is there: handed over, nobody is told it is gone");
  const kept = await confirmed({ keeps: true });
  emails.length = 0;
  await sweep();
  is("a receipt and no refund notice", [to(kept.buyer).length, to(OWNER).filter((e) => e.subject.startsWith("Please refund")).length], [1, 0]);
  is("the page shows the purchase", (await page(kept.order)).includes(PAYPAL_CANCEL_WORDS.de.goneHeading), false);

  part("The sender refuses one of the two");
  for (const side of ["buyer", "creator"] as const) {
    const again = await confirmed();
    emails.length = 0;
    refuses.add(side === "buyer" ? again.buyer : OWNER);
    await sweep();
    is(`${side}: the other one is told, and the order stays`, [to(again.buyer).length, to(OWNER).length, await owed(again.order)], side === "buyer" ? [0, 1, "owed"] : [1, 0, "owed"]);
    refuses.clear();
    await sweep(5);
    is(`${side}: told later, the other not twice, and the order leaves`, [to(again.buyer).length, to(OWNER).length, await owed(again.order)], [1, 1, ""]);
  }
  const never = await confirmed();
  refuses.add(never.buyer);
  await sweep();
  for (let n = 0; n < 5; n += 1) await sweep(5);
  is("refused for the whole window: no longer tried", [await owed(never.order), await sweep(5)], ["", []]);
  refuses.clear();

  part("Nobody is told what is not so");
  const bought = await confirmed({ keeps: true });
  refuses.add(bought.buyer);
  await sweep();
  is("(handed over, its receipt refused: still on the list)", await owed(bought.order), "owed");
  await removeProduct(OWNER, bought.id);
  refuses.clear();
  is("the product removed after the hand-over: no notice, and the order leaves", [await sweep(5), await owed(bought.order)], [[], ""]);
  is("and the page never says the buyer did not get it", (await page(bought.order)).includes(PAYPAL_CANCEL_WORDS.de.goneHeading), false);
  const left = await confirmed();
  const store = await fresh();
  const listId = await deletionListId(store);
  await redis.pipeline([["HSET", suppressedKey(listId), suppressionPrint(listId, left.buyer), String(Math.floor(Date.now() / 1000) + 7_200)]]);
  emails.length = 0;
  is("a buyer deleted from the store since is not written to; the creator still is, and is told so", [await sweep(), to(OWNER)[0].text.includes("We email the buyer"), to(OWNER)[0].text.includes("we do not email them")], [[OWNER], false, true]);
  const real = redis.pipeline.bind(redis);
  const unread = await confirmed();
  redis.pipeline = (async (commands: (string | number)[][]) => (commands.length === 1 && commands[0][0] === "HGET" && String(commands[0][1]).startsWith("nl:imp:buy:") ? [["odd"]] : real(commands))) as typeof redis.pipeline;
  is("whether it was handed over is not known: nobody is told, and the order stays", [await sweep(), await owed(unread.order)], [[], "owed"]);
  redis.pipeline = real;
  is("known later: both are told", [await sweep(), await owed(unread.order)], [[unread.buyer, OWNER], ""]);

  part("Paid for a second time by a buyer who already had it");
  const first = await confirmed({ keeps: true });
  await sweep();
  const second = await confirmed({ again: first });
  await removeProduct(OWNER, first.id);
  emails.length = 0;
  is("both are told, and the order leaves", [await sweep(), await owed(second.order)], [[first.buyer, OWNER], ""]);
  const words = PAYPAL_CANCEL_WORDS.de;
  const did = words.gone("Harbor Kitchen", "").slice(-30);
  is("the buyer is told where to ask for a refund, not that they do not have it", [to(first.buyer)[0].text.includes(second.order), to(first.buyer)[0].text.includes(words.goneRefund("Harbor Kitchen")), to(first.buyer)[0].text.includes(did), mine.text.includes(did)], [true, true, false, true]);
  const shown = await page(second.order);
  is("and so does the page", [shown.includes(words.goneHeading), shown.includes(did)], [true, false]);
  is("the page of the one they got does not", (await page(first.order)).includes(words.goneHeading), false);

  const twice = await confirmed({ keeps: true });
  await sweep();
  const given = await confirmed({ again: twice, keeps: true });
  await sweep();
  await removeProduct(OWNER, twice.id);
  is("nor the page of a second payment handed over before the product went", (await page(given.order)).includes(words.goneHeading), false);
  ahead += 8 * 86_400_000;
  is("nor eight days later, when nothing kept says it was handed over", (await page(given.order)).includes(words.goneHeading), false);

  part("Handed over with its receipt owed, then the buyer had themselves deleted and the product went");
  const had = await confirmed({ keeps: true });
  refuses.add(had.buyer);
  await sweep();
  await redis.pipeline([["HDEL", importedKey(statsId, had.buyer), had.id]]);
  await removeProduct(OWNER, had.id);
  const goneTo = async (order: string) => { const html = await page(order); return [html.includes(words.goneHeading), html.includes(did)]; };
  is("the page never says they did not get it", await goneTo(had.order), [true, false]);
  refuses.clear();
  is("the creator is never told the buyer did not get it", [await sweep(5), await owed(had.order)], [[], ""]);

  const lateReader = await confirmed();
  await sweep();
  is("(control) one who did not get it is told so", await goneTo(lateReader.order), [true, true]);
  ahead += 8 * 86_400_000;
  is("eight days later it is not known, and not said", await goneTo(lateReader.order), [true, false]);

  part("The database fails around one side's notice");
  /** Fails every command that names `key`, with it done or not, `times` times. */
  const failing = (key: string, landed: boolean, times: number) => {
    redis.pipeline = (async (commands: (string | number)[][]) => {
      if (!times || !commands.some((c) => (c[0] === "SET" || c[0] === "GET") && String(c[1]).endsWith(key))) return real(commands);
      times -= 1;
      if (landed) await real(commands);
      throw new Error("synthetic: timed out");
    }) as typeof redis.pipeline;
  };
  for (const landed of [true, false]) {
    const lost = await confirmed();
    failing(":gone:buyer", landed, 1);
    const at = await sweep();
    redis.pipeline = real;
    is(`the claim ${landed ? "lands and its answer is lost" : "does not land"}: the buyer is told once, and the creator once`, [[...at, ...(await sweep())].sort(), await owed(lost.order)], [[lost.buyer, OWNER], ""]);
  }
  const dark = await confirmed();
  failing(":gone:buyer", false, 2);
  is("the claim and its reading back both fail: that side is not written to on a guess", await sweep(), [OWNER]);
  redis.pipeline = real;
  is("it is told at the next sweep", [await sweep(), await owed(dark.order)], [[dark.buyer], ""]);
  // Refused, and the claim cannot be let go of at the first try: the second one does, so the notice is not lost.
  const stuck = await confirmed();
  refuses.add(stuck.buyer);
  let fails = 1;
  redis.pipeline = (async (commands: (string | number)[][]) => {
    if (fails && commands.some((c) => c[0] === "EVAL" && c.some((part) => String(part).endsWith(":gone:buyer")))) {
      fails -= 1;
      throw new Error("synthetic: timed out");
    }
    return real(commands);
  }) as typeof redis.pipeline;
  await sweep();
  redis.pipeline = real;
  refuses.clear();
  is("a refused side whose claim is let go of at the second try is told later", [fails, await sweep(5), await owed(stuck.order)], [0, [stuck.buyer], ""]);
  const unanswered = await confirmed();
  answers = () => new Response("{}", { status: 500 });
  is("(an answer from the sender that is not known)", await sweep(), [unanswered.buyer, OWNER]);
  answers = null;
  is("may have gone: not sent again", [await sweep(5), await owed(unanswered.order)], [[], ""]);
  done();
}

void main().catch((error) => {
  console.error(error);
  process.exit(1);
});
