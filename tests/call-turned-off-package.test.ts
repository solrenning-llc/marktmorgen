/**
 * A call turned off takes its package with it (#6042).
 *
 * A creator sells a weekly call, also as a package of sessions, then turns the call off and sells the product as a
 * link. The package's settings stayed on the record, where no page of the studio shows them, and four places went on
 * reading them alone: the product could not be put in a cart, sold before it is out, listed for shopping assistants
 * or copied with the store, and for the EU and UK VAT it was still a live service.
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
import { addProduct, claimHandle, ensureListId, ensureStatsId, ownerKey, setCallPackage, setProductCall, setProductLink, setProductPublication, setSubscription, storeForEmail, storeRef } from "@/lib/store";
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
  is("and then it has it", [(await setCallPackage(OWNER, id, PACK)).ok, (await said(id)).pack], [true, PACK]);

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

  part("Turned off before this, so its package and its old answer are still on the record");
  /** Writes these fields on the saved product, in the store's own record and in the product's, as another day left them. */
  const old = async (fields: Record<string, unknown>) => {
    const own = await ownerKey(storeRef((await storeForEmail(OWNER))!));
    const listing = redis.keys().find((key) => key.endsWith(`:l:${two}`))!;
    const [store, product] = [own, listing].map((key) => JSON.parse(String(redis.run(["GET", key]))));
    const head = store.catalog.head as { id: string }[];
    if (!head.some((one) => one.id === two)) throw new Error("the store's record does not hold the product");
    store.catalog.head = head.map((one) => (one.id === two ? { ...one, ...fields } : one));
    redis.run(["SET", own, JSON.stringify(store)]);
    redis.run(["SET", listing, JSON.stringify({ ...product, ...fields })]);
  };
  await link("https://example.com/template");
  await old({ call: null, callPackage: PACK, publication: false });
  is("read as the ordinary product it is: no package, no answer, and refused in the EU and the UK until it is asked again", [
    (await said(two)).pack, (await now()).publication, (await said(two)).cart, (await said(two)).vat, await everywhere()], [null, undefined, true, "ess", [false, false, true]]);
  is("answered again, the answer is kept", [await answer(false), (await now()).publication], [true, false]);
  await old({ call: { kind: "weekly", minutes: "sixty" }, callPackage: PACK, publication: false });
  is("a call that does not read is not one turned off: its package and its answer stay", [(await said(two)).pack, (await now()).publication], [PACK, false]);
  await ensureListId(OWNER);
  is("also after the store and the product are saved again, twice", [
    await link("https://example.com/three"), await link("https://example.com/four"), (await said(two)).pack, (await now()).publication, (await said(two)).vat], [true, true, PACK, false, "human"]);
  is("turned off by the creator then, its package and its answer go", [(await setProductCall(OWNER, two, null)).ok, (await said(two)).pack, (await now()).publication, (await said(two)).vat], [true, null, undefined, "ess"]);
}

main().then(done, (error) => { console.error(error); process.exit(1); });
