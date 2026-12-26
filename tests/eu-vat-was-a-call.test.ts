/**
 * A download that used to be a call sold as a package is a download for EU and UK VAT (#6033). Turning a call off leaves
 * the package's settings on the product (lib/store.ts, setProductCall), and lib/eu-vat-supply.ts read those settings
 * alone as a service delivered by a person, which consumerGate lets go on wherever the buyer is. The real setters write
 * the product on the memory Redis, and the real gate reads it back. Synthetic only.
 */
import { BILLING_COUNTRY_FIELD } from "@/lib/eu-vat-evidence";
import { consumerGate } from "@/lib/eu-vat-gate";
import { euSupplyOf } from "@/lib/eu-vat-supply";
import { readListing } from "@/lib/catalog";
import type { CallSetup } from "@/lib/call-setup";
import { addOption, addProduct, claimHandle, editProduct, ensureStatsId, removeOption, removeProduct, setCallPackage, setProductBundle, setProductCall, setProductLink, setProductPublication, storeForEmail } from "@/lib/store";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const OWNER = "was-a-call@example.com";
const weekly = {
  kind: "weekly",
  minutes: 60,
  tz: "America/New_York",
  weekly: [[], [[540, 1020]], [], [], [], [], []],
  noticeHours: 12,
  horizonDays: 30,
  bufferMinutes: 0,
  room: "https://example.com/room",
  video: false,
  meet: null,
  seats: 1,
  sessions: [],
} as unknown as CallSetup;
const from = (country: string) => ({
  headers: new Headers({ "x-vercel-ip-country": country }),
  form: new URLSearchParams({ [BILLING_COUNTRY_FIELD]: country }),
});

async function main(): Promise<void> {
  redis.clear();
  await claimHandle(OWNER, "wasacall", "Was a Call", "");
  await ensureStatsId(OWNER);
  const made = await addProduct(OWNER, "Coaching", "", "120", null);
  if (!made.ok) throw new Error("no product");
  const id = made.product.id;
  const now = async () => (await readListing((await storeForEmail(OWNER))!, id))!;
  const gate = async (country: string) => consumerGate({ product: await now(), ...from(country) }).ok;

  part("While it is a call, sold as a package too");
  is("set up", [(await setProductCall(OWNER, id, weekly)).ok, (await setCallPackage(OWNER, id, { sessions: 5, priceCents: 50000, days: 90 })).ok], [true, true]);
  is("a person delivers it: it goes on from the EU and the UK", [euSupplyOf(await now()), await gate("DE"), await gate("GB")], ["human", true, true]);

  part("The call is turned off");
  is("turned off", (await setProductCall(OWNER, id, null)).ok, true);
  is("the package's settings stay on the product when its call is turned off", (await now()).callPackage, { sessions: 5, priceCents: 50000, days: 90 });
  is("with nothing handed over, it is refused there", [euSupplyOf(await now()), await gate("DE"), await gate("GB")], ["unknown", false, false]);

  part("It becomes a link to download");
  is("the link is set", (await setProductLink(OWNER, id, "https://example.com/guide")).ok, true);
  is("it is an electronic service, refused from the EU and the UK", [euSupplyOf(await now()), await gate("DE"), await gate("GB")], ["ess", false, false]);
  is("control: a buyer elsewhere still buys it", await gate("US"), true);

  part("It is a call again");
  is("only once the link is gone", [(await setProductCall(OWNER, id, weekly)).ok, (await setProductLink(OWNER, id, null)).ok, (await setProductCall(OWNER, id, weekly)).ok], [false, true, true]);
  is("a person delivers it again", [euSupplyOf(await now()), await gate("DE")], ["human", true]);
  is("and a link cannot be put beside it", (await setProductLink(OWNER, id, "https://example.com/guide")).ok, false);

  part("What it answered about being a publication is about what it delivered then (review of #6036)");
  const template = await addProduct(OWNER, "Template", "", "30", null);
  if (!template.ok) throw new Error("no template");
  const other = template.product.id;
  const link = async (at: string | null) => (await setProductLink(OWNER, other, at)).ok;
  const said = async () => (await readListing((await storeForEmail(OWNER))!, other))!.publication;
  is("answered before it delivers anything", [(await setProductPublication(OWNER, other, false)).ok, await link("https://example.com/template"), await said()], [true, true, false]);
  is("its link changed for another, the next version: still answered", [await link("https://example.com/template-2"), await said()], [true, false]);
  is("sold as a call with a package: not answered", [await link(null), (await setProductCall(OWNER, other, weekly)).ok, (await setCallPackage(OWNER, other, { sessions: 5, priceCents: 50000, days: 90 })).ok, await said()], [true, true, true, undefined]);
  is("answered as a call", [(await setProductPublication(OWNER, other, false)).ok, await said()], [true, false]);
  is("the call turned off, and a link to an e-book put there: not answered", [(await setProductCall(OWNER, other, null)).ok, await link("https://example.com/book"), await said()], [true, true, undefined]);
  is("a yes goes the same way, with the link", [(await setProductPublication(OWNER, other, true)).ok, await said(), await link(null), await said()], [true, true, true, undefined]);
  const parts: string[] = [];
  for (const title of ["Part one", "Part two"]) {
    const part = await addProduct(OWNER, title, "", "10", null);
    if (part.ok && (await setProductLink(OWNER, part.product.id, "https://example.com/part")).ok) parts.push(part.product.id);
  }
  is("a bundle's too, once it is none", [
    (await setProductBundle(OWNER, other, parts)).ok, (await setProductPublication(OWNER, other, false)).ok, await said(),
    (await setProductBundle(OWNER, other, null)).ok, await said(),
  ], [true, true, false, true, undefined]);
  is("nor once all it held were removed from the store", [
    (await setProductBundle(OWNER, other, parts)).ok, (await setProductPublication(OWNER, other, false)).ok,
    (await removeProduct(OWNER, parts[0])).ok, await said(), (await removeProduct(OWNER, parts[1])).ok, (await readListing((await storeForEmail(OWNER))!, other))!.bundle, await said(),
  ], [true, true, true, false, true, null, undefined]);
  is("a link to an e-book put there then: still not answered", [await link("https://example.com/book"), await said(), await link(null)], [true, undefined, true]);
  const option = await addOption(OWNER, other, "Printable", "12");
  const its = option.ok ? option.store.catalog.items.find((item) => item.id === other)!.options[0] : "";
  is("and what an option delivers counts: its link taken off", [
    (await setProductLink(OWNER, its, "https://example.com/printable")).ok, (await setProductPublication(OWNER, other, false)).ok, await said(),
    (await setProductLink(OWNER, its, null)).ok, await said(),
  ], [true, true, false, true, undefined]);
  is("and an option taken away with its link", [
    (await setProductLink(OWNER, its, "https://example.com/printable")).ok, (await setProductPublication(OWNER, other, false)).ok, await said(),
    (await removeOption(OWNER, its)).ok, await said(),
  ], [true, true, false, true, undefined]);
  const club = await addProduct(OWNER, "Club", "", "20", { interval: "month" } as never);
  if (!club.ok) throw new Error("no club");
  const access = club.product.id;
  const ofClub = async () => (await readListing((await storeForEmail(OWNER))!, access))!.publication;
  const sold = async (recurring: unknown) => (await editProduct(OWNER, access, "Club", "", "20", recurring as never)).ok;
  is("a subscription's answer is about its access: not kept once it is sold once, nor with a link then", [
    (await setProductPublication(OWNER, access, false)).ok, await ofClub(), await sold(null), await ofClub(), (await setProductLink(OWNER, access, "https://example.com/book")).ok, await ofClub(),
  ], [true, false, true, undefined, true, undefined]);
  is("the same link sold once or by the month is the same thing: still answered", [
    (await setProductPublication(OWNER, access, false)).ok, await sold({ interval: "month" }), await ofClub(), await sold(null), await ofClub(),
  ], [true, true, false, true, false]);
  is("and a link put on a subscription's access is another: not answered", [
    (await setProductLink(OWNER, access, null)).ok, await sold({ interval: "month" }), (await setProductPublication(OWNER, access, false)).ok, await ofClub(), (await setProductLink(OWNER, access, "https://example.com/magazine")).ok, await ofClub(),
  ], [true, true, true, false, true, undefined]);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
