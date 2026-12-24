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
import { addProduct, claimHandle, ensureStatsId, setCallPackage, setProductCall, setProductLink, storeForEmail } from "@/lib/store";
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
  is("the package's settings stay, for buyers who paid for one", (await now()).callPackage, { sessions: 5, priceCents: 50000, days: 90 });
  is("with nothing handed over, it is refused there", [euSupplyOf(await now()), await gate("DE"), await gate("GB")], ["unknown", false, false]);

  part("It becomes a link to download");
  is("the link is set", (await setProductLink(OWNER, id, "https://example.com/guide")).ok, true);
  is("it is an electronic service, refused from the EU and the UK", [euSupplyOf(await now()), await gate("DE"), await gate("GB")], ["ess", false, false]);
  is("control: a buyer elsewhere still buys it", await gate("US"), true);

  part("It is a call again");
  is("only once the link is gone", [(await setProductCall(OWNER, id, weekly)).ok, (await setProductLink(OWNER, id, null)).ok, (await setProductCall(OWNER, id, weekly)).ok], [false, true, true]);
  is("a person delivers it again", [euSupplyOf(await now()), await gate("DE")], ["human", true]);
  is("and a link cannot be put beside it", (await setProductLink(OWNER, id, "https://example.com/guide")).ok, false);
  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
