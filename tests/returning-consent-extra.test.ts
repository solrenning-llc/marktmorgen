/**
 * The returning-buyer link survives the consent box asked for by a digital extra on a shipped product (#4742).
 *
 * A shipped product does not ask for the box at the first check; its digital extra (an order bump) asks for it when
 * the checkout is built (DigitalConsentMissing). The buyer is sent back to the product page with the link still in it,
 * so checking the box and trying again opens the checkout with the discount. The same for a billing country not
 * given yet, and a bundle's choice that is short. Fixture copied from
 * tests/returning-code.test.ts (that file is untouched); synthetic Stripe, email and Redis, the real route handler,
 * with "next/server" from tests/next-server-after-world.ts (tests/aliases/returning-consent-extra.test.ts.json).
 */
import { NextRequest } from "next/server";
import { afterTasks } from "./next-server-after-world";
import { addProduct, claimHandle, ensureStatsId, ensureStoreId, setHasDiscounts, setProductBundle, setProductExtras, setProductLink, setProductShipping, setReturningCodes, setStoreSale, setStripeAccount, setSubscription, storeForEmail } from "@/lib/store";
import { readProduct } from "@/lib/catalog";
import { POST as checkoutRoute } from "@/app/api/store/checkout/route";
import { type ReturningCode } from "@/lib/returning-code-rules";
import { sendReturningLink } from "@/lib/returning-code";
import { setSoon } from "@/lib/waitlist";
import { setExpectedDay } from "@/lib/preorders";
import { createHash } from "node:crypto";
import { withConsent } from "./digital-consent-fixture";
import { HOLDS_PER_ADDRESS } from "@/lib/stock";
import { store as redis } from "./redis-stub";
import { EuVatCollectRefused } from "@/lib/eu-vat-collect";
import { done, is, part } from "./check";
import { paidPeriod } from "./billing-period-fixture";

process.env.STRIPE_SECRET_KEY = "sk_test_returning_code_only";
process.env.RESEND_API_KEY = "re_test_returning_code_only";
process.env.NIMBUS_DATA_KEY ??= "tests-only-not-a-real-deployment-secret";

const OWNER = "returning.owner@example.com";
const PAST = "past.buyer@example.com";
let pastProduct = "";

const opened: URLSearchParams[] = [];
const mails: string[] = [];

const charge = () => ({ id: "ch_ReturnPast001", object: "charge", refunded: false, amount_refunded: 0, disputed: false });
const session = () => ({
  id: "cs_test_returningearlier1", object: "checkout.session", status: "complete", payment_status: "paid", mode: "payment", amount_total: 900, customer: null,
  metadata: { store: "returnshop", product: pastProduct },
  payment_intent: { id: "pi_ReturnPast0001", object: "payment_intent", status: "succeeded", latest_charge: charge() },
});

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input instanceof Request ? input.url : input));
  const path = url.pathname.replace(/^\/v1/, "");
  const method = init?.method ?? "GET";
  const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
  if (url.hostname === "api.resend.com") {
    mails.push(String(init?.body ?? ""));
    return answer({ id: `00000000-0000-4000-8000-${String(mails.length).padStart(12, "0")}` });
  }
  if (url.hostname !== "api.stripe.com") throw new Error(`unexpected ${url}`);
  if (path === "/checkout/sessions" && method === "POST") {
    const body = new URLSearchParams(String(init?.body));
    opened.push(body);
    return answer({ id: `cs_test_${"r".repeat(24)}`, url: "https://checkout.stripe.com/c/pay/test" });
  }
  if (path === "/checkout/sessions" && method === "GET") {
    const email = url.searchParams.get("customer_details[email]");
    return answer({ object: "list", data: email === PAST ? [session()] : [], has_more: false });
  }
  if (path === "/promotion_codes" && method === "GET") return answer({ object: "list", data: [], has_more: false });
  return answer({ error: { message: `no stand-in for ${method} ${path}` } }, 404);
}) as typeof fetch;

const VIP: ReturningCode = { code: "THANKYOU", coupon: "cpn_ReturnThanks01", off: { kind: "percent", percent: 20 }, endsAt: null, createdAt: 1_790_000_000 };

/** The claim that a use of a link holds while it opens its checkout (lib/returning-code.ts). */
const CLAIM = (token: string) => `nl:rcode:link:${createHash("sha256").update(`nimbus-rcode:${token}`).digest("hex").slice(0, 40)}:claim`;

/** The email the link would go in, captured instead of sent (the provider is not reachable from tests). */
const captured: { to: string; text: string }[] = [];
const capture = (async (message: { to: unknown; text: string }) => {
  captured.push({ to: String(message.to), text: message.text });
  return true;
}) as unknown as Parameters<typeof sendReturningLink>[6];
async function linkFor(email: string, id: string): Promise<string> {
  const store = (await storeForEmail(OWNER))!;
  const product = (await readProduct(store, id))!;
  await sendReturningLink(store, id, product.title, store.returningCodes[0], email, "https://marktmorgen.com", capture);
  return /rtoken=([a-f0-9]{64})/.exec(captured.at(-1)?.text ?? "")?.[1] ?? "";
}

async function runAfter(): Promise<void> {
  while (afterTasks.length) {
    const task = afterTasks.shift();
    if (typeof task === "function") await task();
  }
}


async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "returnshop", "Return Shop", "Synthetic store.");
  await ensureStatsId(OWNER);
  await ensureStoreId(OWNER);
  await setStripeAccount(OWNER, "acct_1TestReturn01", true);
  await setSubscription(OWNER, { customerId: "cus_Return000001", subscriptionId: "sub_Return000001", active: true, tier: "creator", period: paidPeriod() });
  await setHasDiscounts(OWNER, true);
  const made = await addProduct(OWNER, "Starter pack", "", "9", null);
  if (!made.ok) throw new Error("could not make the digital fixture");
  pastProduct = made.product.id;
  await setProductLink(OWNER, pastProduct, `https://example.com/${pastProduct}`);
  await setReturningCodes(OWNER, [VIP]);

  part("A digital extra on a shipped order keeps the returning link through the consent box");
  const shipped = await addProduct(OWNER, "Printed cookbook", "", "39", null);
  if (!shipped.ok) throw new Error("could not make the shipped fixture");
  const shippedId = shipped.product.id;
  is("the shipped product takes its shipping", (await setProductShipping(OWNER, shippedId, { cents: 500, region: "custom", countries: ["US"], note: "" })).ok, true);
  is("the shipped product takes its digital extra", (await setProductExtras(OWNER, shippedId, { bump: { productId: pastProduct, priceCents: 500, pitch: "Digital guide" }, slot: 0 })).ok, true);
  const store = (await storeForEmail(OWNER))!;
  is("the shipped product reads back with its bump", (await readProduct(store, shippedId))?.bumps.map((bump) => bump.productId), [pastProduct]);
  const token = await linkFor(PAST, shippedId);
  is("the shipped product has its own returning link", token.length, 64);

  const noBox = new FormData();
  noBox.set("handle", "returnshop");
  noBox.set("product", shippedId);
  noBox.set("bump", pastProduct);
  noBox.set("rtoken", token);
  // A sale outside the EU and the UK, said by its billing country, as main's EU VAT gate asks first (lib/eu-vat-gate.ts).
  noBox.set("billing_country", "US");
  const before = opened.length;
  const boxed = await checkoutRoute(new NextRequest("https://marktmorgen.com/api/store/checkout", { method: "POST", body: noBox, headers: { host: "marktmorgen.com", "x-forwarded-for": "198.51.100.53" } }));
  await runAfter();
  is("sent back for the box with the link kept, and no checkout opened",
    [boxed.headers.get("location"), opened.length - before],
    [`https://marktmorgen.com/@returnshop/p/${shippedId}?consent=needed&rtoken=${token}#returning`, 0]);

  for (const [what, extra] of [["the product and its extra", true], ["the product alone", false]] as const) {
    const noCountry = new FormData();
    noCountry.set("handle", "returnshop");
    noCountry.set("product", extra ? shippedId : pastProduct);
    if (extra) noCountry.set("bump", pastProduct);
    noCountry.set("rtoken", token);
    const asked = await checkoutRoute(new NextRequest("https://marktmorgen.com/api/store/checkout", { method: "POST", body: withConsent(noCountry), headers: { host: "marktmorgen.com", "x-forwarded-for": "198.51.100.55" } }));
    await runAfter();
    is(`asked for the billing country, ${what}: the link is kept, no checkout opened`,
      [asked.headers.get("location"), opened.length - before],
      [`https://marktmorgen.com/@returnshop/p/${extra ? shippedId : pastProduct}?status=country&rtoken=${token}#buy`, 0]);
  }

  const renewing = new FormData();
  for (const [name, value] of [["handle", "returnshop"], ["product", pastProduct], ["rtoken", token], ["from", "renew"], ["billing_country", "US"]]) renewing.set(name, value);
  const renewed = await checkoutRoute(new NextRequest("https://marktmorgen.com/api/store/checkout", { method: "POST", body: renewing, headers: { host: "marktmorgen.com", "x-forwarded-for": "198.51.100.57" } }));
  is("a form of another page goes back to that page, as before", renewed.headers.get("location"), `https://marktmorgen.com/@returnshop/renew/${pastProduct}?consent=needed`);

  const parts: string[] = [];
  for (const title of ["Guide one", "Guide two", "Guide three"]) {
    const part = await addProduct(OWNER, title, "", "9", null);
    if (!part.ok) throw new Error("could not make a bundle's part");
    await setProductLink(OWNER, part.product.id, `https://example.com/${part.product.id}`);
    parts.push(part.product.id);
  }
  const bundle = await addProduct(OWNER, "Any two guides", "", "15", null);
  if (!bundle.ok || !(await setProductBundle(OWNER, bundle.product.id, parts, 2)).ok) throw new Error("could not make the bundle");
  const oneOnly = new FormData();
  oneOnly.set("handle", "returnshop");
  oneOnly.set("product", bundle.product.id);
  oneOnly.append("pick", parts[0]);
  oneOnly.set("rtoken", token);
  oneOnly.set("billing_country", "US");
  const short = await checkoutRoute(new NextRequest("https://marktmorgen.com/api/store/checkout", { method: "POST", body: withConsent(oneOnly), headers: { host: "marktmorgen.com", "x-forwarded-for": "198.51.100.56" } }));
  is("one chosen of the two a bundle asks: sent back to choose with the link kept",
    [short.headers.get("location"), opened.length - before],
    [`https://marktmorgen.com/@returnshop/p/${bundle.product.id}?pick=count&rtoken=${token}#buy`, 0]);

  part("The code's own answers keep the link while it may still work");
  const press = async (id: string, link: string, ip: string, more: [string, string][] = [], boxChecked = true) => {
    const form = new FormData();
    for (const [name, value] of [["handle", "returnshop"], ["product", id], ["rtoken", link], ["billing_country", "US"], ...more]) name === "pick" ? form.append(name, value) : form.set(name, value);
    const answer = await checkoutRoute(new NextRequest("https://marktmorgen.com/api/store/checkout", { method: "POST", body: boxChecked ? withConsent(form) : form, headers: { host: "marktmorgen.com", "x-forwarded-for": ip } }));
    await runAfter();
    return answer.headers.get("location")?.replace("https://marktmorgen.com/@returnshop/p/", "");
  };
  const alone = await linkFor(PAST, pastProduct);
  const gift: [string, string] = ["gift_to", "friend@example.com"];
  for (const [what, link, more, back] of [
    ["the product alone", "", [], "?consent=needed#buy"],
    ["a gift", "", [gift], "?consent=needed&gift=consent#gift"],
    ["a group", "", [["people", "3"]], "?consent=needed&group=consent#group"],
    ["the product alone, with a link", alone, [], `?consent=needed&rtoken=${alone}#returning`],
  ] as [string, string, [string, string][], string][]) {
    is(`the box not checked for ${what}: back to its own place`, await press(pastProduct, link, "198.51.100.70", more, false), `${pastProduct}${back}`);
  }
  for (const more of [gift, ["people", "3"], ["pay", "plan"], ["preorder", "yes"]] as [string, string][]) {
    is(`a member price asked with ${more[0]}: told, and the link is not kept`, await press(pastProduct, alone, "198.51.100.71", [["member", "10"], more]), `${pastProduct}?member=alone#buy`);
  }
  for (const more of [["people", "3"], ["preorder", "yes"]] as [string, string][]) {
    is(`${more[0]} on the form: told, with the link kept`, await press(pastProduct, alone, "198.51.100.72", [more]), `${pastProduct}?returning=other&rtoken=${alone}#returning`);
  }
  is("the country asked on another page: back to that page", await press(pastProduct, "", "198.51.100.73", [["from", "renew"], ["billing_country", ""]]), `https://marktmorgen.com/@returnshop/renew/${pastProduct}?status=country`);
  is("the two a bundle asks are not sent back to choose", await press(bundle.product.id, "", "198.51.100.74", parts.slice(0, 2).map((one) => ["pick", one] as [string, string])), "https://checkout.stripe.com/c/pay/test");
  opened.pop();
  const whole = await addProduct(OWNER, "All three guides", "", "20", null);
  if (!whole.ok || !(await setProductBundle(OWNER, whole.product.id, parts)).ok) throw new Error("could not make the whole bundle");
  is("a bundle with nothing to choose is not sent back to choose", await press(whole.product.id, "", "198.51.100.75"), "https://checkout.stripe.com/c/pay/test");
  opened.pop();
  is("a gift on the form: told, with the link kept", await press(pastProduct, alone, "198.51.100.61", [["gift_to", "friend@example.com"]]), `${pastProduct}?returning=other&rtoken=${alone}#returning`);
  const line = redis.pipeline;
  redis.pipeline = (async (commands: (string | number)[][]) => (commands[0][0] === "SET" && commands[0].includes("NX") && commands.length === 1 && String(commands[0][1]).startsWith("nl:rcode:link:") ? ["odd"] : line(commands))) as typeof redis.pipeline;
  is("an answer that did not come: told, with the link kept", await press(pastProduct, alone, "198.51.100.62"), `${pastProduct}?returning=unknown&rtoken=${alone}#returning`);
  redis.pipeline = line;
  redis.run(["SET", CLAIM(alone), "1", "EX", 60]);
  is("another use of it under way: told, with the link kept", await press(pastProduct, alone, "198.51.100.63"), `${pastProduct}?returning=busy&rtoken=${alone}#returning`);
  redis.run(["DEL", CLAIM(alone)]);
  const gone = "0".repeat(64);
  is("a link that is not there: told, and not kept", await press(pastProduct, gone, "198.51.100.64"), `${pastProduct}?returning=link#returning`);
  is("none of them opened a checkout", opened.length - before, 0);
  is("a member price asked with a box checked: told, and the link is not kept", await press(shippedId, token, "198.51.100.66", [["member", "10"], ["bump", pastProduct]]), `${shippedId}?member=alone#buy`);
  const answering = globalThis.fetch;
  globalThis.fetch = (async () => { throw new EuVatCollectRefused("synthetic"); }) as typeof fetch;
  is("a sale refused for its EU VAT after the link was claimed: told, with the link kept", await press(pastProduct, alone, "198.51.100.77"), `${pastProduct}?status=abroad&rtoken=${alone}#buy`);
  globalThis.fetch = answering;
  is("and the link still opens one", await press(pastProduct, alone, "198.51.100.65"), "https://checkout.stripe.com/c/pay/test");
  opened.pop();

  part("A discount the buyer cannot take off lets the next try buy");
  const second = await linkFor(PAST, pastProduct);
  const now = Math.floor(Date.now() / 1000);
  await setStoreSale(OWNER, { name: "Spring", percent: 10, starts: now - 60, ends: now + 3_600, all: true, products: [], coupon: "cpn_Spring10" });
  is("a sale across the store: told, and the link is not kept", await press(pastProduct, second, "198.51.100.67"), `${pastProduct}?returning=other#returning`);
  await setStoreSale(OWNER, { name: "", percent: 0, starts: 0, ends: 0, all: true, products: [], coupon: "" });

  part("A pre-order goes back to its own place");
  const early = await addProduct(OWNER, "Spring course notes", "", "12", null);
  if (!early.ok) throw new Error("could not make the pre-order fixture");
  await setProductLink(OWNER, early.product.id, `https://example.com/${early.product.id}`);
  await setSoon((await storeForEmail(OWNER))!, early.product.id, true);
  await setExpectedDay((await storeForEmail(OWNER))!, early.product.id, new Date((now + 30 * 86_400) * 1000).toISOString().slice(0, 10));
  for (const more of [[], [gift], [["people", "3"]]] as [string, string][][]) {
    is(`the box not checked for a pre-order${more.length ? ` with ${more[0][0]}` : ""}: back to the pre-order`,
      await press(early.product.id, "", "198.51.100.76", [["preorder", "yes"], ...more], false), `${early.product.id}?consent=needed#preorder`);
  }

  part("No hold for a limited product lets go of the link's claim");
  const few = await addProduct(OWNER, "Signed copy", "", "12", null);
  if (!few.ok || !(await setProductExtras(OWNER, few.product.id, { stock: 50 })).ok) throw new Error("could not make the limited fixture");
  await setProductLink(OWNER, few.product.id, `https://example.com/${few.product.id}`);
  const third = await linkFor(PAST, few.product.id);
  const claims = async () => redis.run(["EXISTS", CLAIM(third)]);
  for (const [what, answer, status] of [["the most holds a connection may start", HOLDS_PER_ADDRESS + 1, "slow"], ["a count that could not be read", null, "error"]] as const) {
    redis.pipeline = (async (commands: (string | number)[][]) => {
      const replies = await line.call(redis, commands);
      return replies.map((reply, i) => (commands[i][0] === "INCR" && String(commands[i][1]).startsWith("nl:rl:stock-hold:") ? answer : reply));
    }) as typeof redis.pipeline;
    const sent = await press(few.product.id, third, "198.51.100.68");
    redis.pipeline = line;
    is(`${what}: sent back, and the link can be used again`, [sent, await claims()], [`https://marktmorgen.com/@returnshop?status=${status}`, 0]);
  }
  let whileOpening: unknown = null;
  const stripe = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "POST") whileOpening = await claims();
    return stripe(input, init);
  }) as typeof fetch;
  is("the link then opens the checkout", await press(few.product.id, third, "198.51.100.69"), "https://checkout.stripe.com/c/pay/test");
  globalThis.fetch = stripe;
  is("and is held while it does", whileOpening, 1);
  opened.pop();

  const withBox = new FormData();
  withBox.set("handle", "returnshop");
  withBox.set("product", shippedId);
  withBox.set("bump", pastProduct);
  withBox.set("rtoken", token);
  withBox.set("billing_country", "US");
  const retried = await checkoutRoute(new NextRequest("https://marktmorgen.com/api/store/checkout", { method: "POST", body: withConsent(withBox), headers: { host: "marktmorgen.com", "x-forwarded-for": "198.51.100.54" } }));
  await runAfter();
  const session = opened.at(-1)!;
  is("with the box checked, the same link opens the checkout", [retried.headers.get("location"), opened.length - before], ["https://checkout.stripe.com/c/pay/test", 1]);
  is("with the discount, for that address, and the digital extra", [session.get("discounts[0][coupon]"), session.get("customer_email"), session.get("metadata[bump]")], [VIP.coupon, PAST, pastProduct]);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
