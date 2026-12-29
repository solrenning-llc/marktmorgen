/**
 * A call turned off takes its package with it (#6042).
 *
 * A creator sells a weekly call, also as a package of sessions, then turns the call off and sells the product as a
 * link. The package's settings stayed on the record, where no page of the studio shows them, and four places went on
 * reading them alone: the product could not be put in a cart, sold before it is out, listed for shopping assistants
 * or copied with the store, and for the EU and UK VAT it was still a live service. A record saved before this change reads the same way, without being written again.
 * What a buyer already bought does not depend on it: each package has its own record (lib/call-packages.ts).
 */
import { projectAgentCatalogEntry } from "@/lib/agentic-catalog";
import { cartable } from "@/lib/cart-rules";
import { readListing, readProduct } from "@/lib/catalog";
import { boughtByToken, packageState, recordPackage } from "@/lib/call-packages";
import type { CallSetup } from "@/lib/call-setup";
import { BILLING_COUNTRY_FIELD } from "@/lib/eu-vat-evidence";
import { consumerGate } from "@/lib/eu-vat-gate";
import { euSupplyOf } from "@/lib/eu-vat-supply";
import { preorderProblem } from "@/lib/preorder-rules";
import { skipReason } from "@/lib/store-copy-rules";
import { addProduct, claimHandle, ensureStatsId, ownerKey, setCallPackage, setProductCall, setProductLink, setProductPublication, setSubscription, storeForEmail, storeRef } from "@/lib/store";
import { paidPeriod } from "./billing-period-fixture";
import { done, is, part } from "./check";
import { store as redis } from "./redis-stub";

const OWNER = "owner@example.com";
const PACK = { sessions: 5, priceCents: 50_000, days: 90 };
const PAID = `cs_test_${"q".repeat(24)}`;
const weekly = {
  kind: "weekly", minutes: 60, tz: "America/New_York", weekly: [[], [[540, 1020]], [], [], [], [], []], noticeHours: 12, horizonDays: 30,
  bufferMinutes: 0, room: "https://example.com/room", video: false, meet: null, seats: 1, sessions: [],
} as unknown as CallSetup;

globalThis.fetch = (async (input: string | URL | Request) => {
  const path = new URL(String(input)).pathname;
  if (path.includes("/checkout/sessions/")) {
    return Response.json({ id: PAID, status: "complete", payment_status: "paid", payment_intent: { latest_charge: { refunded: false, amount: 50_000, amount_refunded: 0, disputed: false } } });
  }
  return Response.json({ id: "e" });
}) as typeof fetch;

/** What the four places say of the product: in a cart, before it is out, for shopping assistants, in a copied store. */
async function said(id: string) {
  const store = (await storeForEmail(OWNER))!;
  const product = (await readListing(store, id))!;
  const record = (await readProduct(store, id))!;
  const context = { optedIn: true, storePublished: true, checkoutReady: true, currency: "usd", productBase: "https://marktmorgen.com/@harbor/p/", terms: "terms", refunds: "refunds" };
  return {
    pack: record.callPackage ?? null,
    cart: cartable(product),
    early: preorderProblem(record),
    assistants: projectAgentCatalogEntry({ ...product, hidden: false, summary: "What it is" }, context, { known: true, left: null }) !== null,
    copy: skipReason(record),
    vat: euSupplyOf(record),
  };
}

/** Leaves a package beside a product whose call is off, as a product saved before this change has it: on its own record and in the store's. */
function leftBehind(id: string): void {
  let places = 0;
  for (const key of redis.keys()) {
    if (!key.startsWith("nl:")) continue;
    let value: { id?: unknown; catalog?: { head?: { id: string; callPackage: unknown }[] } } | null = null;
    try { value = JSON.parse(String(redis.run(["GET", key]))); } catch { continue; }
    const own = key.startsWith("nl:catalog:") && key.endsWith(`:l:${id}`) ? value : value?.catalog?.head?.find((one) => one.id === id);
    if (!own) continue;
    Object.assign(own, { callPackage: PACK });
    redis.run(["SET", key, JSON.stringify(value)]);
    places += 1;
  }
  is("control: the package is in both places", places, 2);
}

async function main(): Promise<void> {
  redis.clear();
  process.env.STRIPE_SECRET_KEY = "sk_test_call_off_only";
  process.env.RESEND_API_KEY = "re_test_packages_only";
  await claimHandle(OWNER, "harbor", "Harbor Kitchen", "");
  await ensureStatsId(OWNER);
  await setSubscription(OWNER, { customerId: "cus_Owner00001", subscriptionId: "sub_Owner00001", active: true, period: paidPeriod() });
  const added = await addProduct(OWNER, "Coaching", "", "120");
  if (!added.ok) throw new Error("no product");
  const id = added.product.id;
  await setProductLink(OWNER, id, "https://example.com/guide");
  const plain = await said(id);
  is("before any call, the product is an ordinary one", [plain.pack, plain.cart, plain.early, plain.assistants, plain.copy, plain.vat], [null, true, null, true, null, "ess"]);


  part("Sold as a package of calls, one of them bought");
  await setProductLink(OWNER, id, null);
  is("the call is on, with its package", [(await setProductCall(OWNER, id, weekly)).ok, (await setCallPackage(OWNER, id, PACK)).ok], [true, true]);
  const sold = await said(id);
  is("each place knows it for a call", [sold.pack, sold.cart, sold.early, sold.assistants, sold.copy, sold.vat], [PACK, false, "call", false, "call", "human"]);
  const shop = (await storeForEmail(OWNER))!;
  const listed = (await readListing(shop, id))!;
  const session = { id: PAID, status: "complete", payment_status: "paid", created: Math.floor(Date.now() / 1000), amount_total: 50_000, currency: "usd", metadata: { store: "harbor", product: id, kind: "package", sessions: "5", days: "90" }, customer_details: { email: "dana@example.com" } };
  const bought = await recordPackage({ store: shop, session, product: listed, base: "https://marktmorgen.com/@harbor", from: "Harbor" } as Parameters<typeof recordPackage>[0]);
  if (!bought) throw new Error("the package was not recorded");

  part("A setting of the call saved again keeps the package");
  is("other minutes, same package", [(await setProductCall(OWNER, id, { ...weekly, minutes: 45 } as CallSetup)).ok, (await said(id)).pack], [true, PACK]);

  part("Turned off");
  const off = await setProductCall(OWNER, id, null);
  is("the answer itself carries no package", off.ok && [off.product.call, off.product.callPackage], [null, null]);
  await setProductLink(OWNER, id, "https://example.com/guide");
  is("an ordinary product again in each place", await said(id), plain);
  is("what the buyer bought is still theirs", [(await boughtByToken(bought.token))?.checkout, (await packageState(bought)).left], [PAID, 5]);
  await setProductLink(OWNER, id, null);
  await setProductCall(OWNER, id, weekly);
  is("turned on again, it has no package until the creator asks for one", (await said(id)).pack, null);

  part("A record saved before this change");
  await setCallPackage(OWNER, id, PACK);
  const key = redis.keys().find((one) => one.startsWith("nl:catalog:") && one.endsWith(`:l:${id}`))!;
  const kept = JSON.parse(String(redis.run(["GET", key])));
  is("what is kept holds the call and its package", [kept.call.kind, kept.callPackage], ["weekly", PACK]);
  await setProductCall(OWNER, id, null);
  await setProductLink(OWNER, id, "https://example.com/guide");
  leftBehind(id);
  const before = redis.run(["GET", key]);
  is("its call off and its package left behind, it reads as an ordinary product", await said(id), plain);
  is("nothing was written to read it so", redis.run(["GET", key]), before);
  redis.run(["SET", key, JSON.stringify({ ...kept, call: { kind: "weekly" } })]);
  is("a call that is there and does not read is not one turned off: its package still reads, until the product is saved again without it", (await said(id)).pack, PACK);

  part("For VAT in the EU and the UK (#6033)");
  const other = await addProduct(OWNER, "Template", "", "30");
  if (!other.ok) throw new Error("no template");
  const two = other.product.id;
  const now = async () => (await readListing((await storeForEmail(OWNER))!, two))!;
  const link = async (at: string | null) => (await setProductLink(OWNER, two, at)).ok;
  const answer = async (value: boolean) => (await setProductPublication(OWNER, two, value)).ok;
  const buys = async (country: string) =>
    consumerGate({ product: await now(), headers: new Headers({ "x-vercel-ip-country": country }), form: new URLSearchParams({ [BILLING_COUNTRY_FIELD]: country }) }).ok;
  const everywhere = async () => [await buys("DE"), await buys("GB"), await buys("US")];
  is("sold as a call and a package, it goes on from everywhere", [
    (await setProductCall(OWNER, two, weekly)).ok, (await setCallPackage(OWNER, two, PACK)).ok, await everywhere()], [true, true, [true, true, true]]);
  is("a download since then, it is refused there as any download is", [
    (await setProductCall(OWNER, two, null)).ok, await link("https://example.com/template"), await everywhere()], [true, true, [false, false, true]]);
  is("answered not to be a publication, it stays answered, also with a new link", [
    await answer(false), await link("https://example.com/template-2"), (await now()).publication], [true, true, false]);
  is("told again that it is no call, it keeps the answer", [(await setProductCall(OWNER, two, null)).ok, (await now()).publication], [true, false]);
  is("a call again: the question is open again", [await link(null), (await setProductCall(OWNER, two, weekly)).ok, (await now()).publication], [true, true, undefined]);
  is("answered as a call with a package, it is kept; then turned off: open again", [
    (await setCallPackage(OWNER, two, PACK)).ok, await answer(false), (await now()).publication, (await setProductCall(OWNER, two, null)).ok, (await now()).publication], [true, true, false, true, undefined]);

  part("A record saved before this change, answered before its call");
  is("answered as a download", [await link("https://example.com/book"), await answer(false)], [true, true]);
  const old = redis.keys().find((one) => one.startsWith("nl:catalog:") && one.endsWith(`:l:${two}`))!;
  const saved = JSON.parse(String(redis.run(["GET", old])));
  is("the answer is kept on its record", saved.publication, false);
  leftBehind(two);
  is("beside a package left behind, the answer is not read", [(await now()).publication, (await now()).callPackage], [undefined, null]);
  is("answered now, it is", [await answer(false), (await now()).publication], [true, false]);
}

main().then(done, (error) => { console.error(error); process.exit(1); });
