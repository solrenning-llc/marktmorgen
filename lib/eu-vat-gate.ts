/**
 * EU VAT under art. 9a, part 2 of the build, unit 10c: the one call a checkout route makes before it opens a session.
 * It reads the request's two items of location evidence (lib/eu-vat-evidence.ts: the IP country Vercel's edge sets and
 * the billing country the buyer chose), what the product is (lib/eu-vat-supply.ts) and the EU record's treatment
 * (lib/eu-vat-checkout.ts), and answers "go on", with the VAT to add when it is collected, or a refusal with the plain
 * sentence the buyer reads. Pure; nothing is opened, written or asked here.
 *
 * Nothing calls it yet: the routes and the billing-country field are wired in a later unit, once the coordinator says
 * so, and sales stay closed by lib/opening.ts regardless (PLANS_ON_SALE false, DEEMED_SUPPLIER_RECORDS empty).
 */
import { type EuSupplyFields, REFUSED_PLACES, euSupplyOf } from "@/lib/eu-vat-supply";
import { BILLING_COUNTRY_FIELD, checkoutEvidence } from "@/lib/eu-vat-evidence";
import { type EuVatRate, type VatOnTop } from "@/lib/eu-vat-amount";
import { type EuCheckoutRefusal, euCheckout } from "@/lib/eu-vat-checkout";
import { SHIP_COUNTRIES } from "@/lib/shipping";

/** Said when the two items of evidence are missing or name different countries (docs/art9a-sources-and-build-spec, 2.3). */
export const EU_PLACE_REFUSED =
  "We could not confirm which country you are buying from. Check that the billing country you chose is where you are, and try again.";

/** Said when the buyer is in the EU and this product cannot be sold there today. */
export const EU_SALE_REFUSED = "This product can't be bought from a country in the European Union.";

export type EuGate =
  | { ok: true; vat: VatOnTop | null }
  | { ok: false; reason: EuCheckoutRefusal | "business"; message: string };

export function euCheckoutGate(input: {
  product: EuSupplyFields;
  members?: ReadonlyMap<string, EuSupplyFields>;
  headers: Headers;
  form: URLSearchParams | FormData;
  rates?: readonly EuVatRate[];
  records?: unknown;
}): EuGate {
  const supply = euSupplyOf(input.product, input.members);
  const items = checkoutEvidence(input.headers, input.form);
  // A free product is no supply for consideration: no EU VAT and no evidence needed, wherever the buyer is.
  if (supply === "free") return { ok: true, vat: null };
  const answer = euCheckout({ supply, priceCents: input.product.priceCents, items, rates: input.rates, records: input.records });
  if (answer.kind === "outside" || answer.kind === "free") return { ok: true, vat: null };
  if (answer.kind === "collect") return { ok: true, vat: answer.vat };
  // This gate passes no business, so a reverse charge cannot come back; if it did, it is refused, never sold untaxed.
  if (answer.kind === "reverse-charge") return { ok: false, reason: "business", message: EU_SALE_REFUSED };
  return { ok: false, reason: answer.reason, message: answer.reason === "place" ? EU_PLACE_REFUSED : EU_SALE_REFUSED };
}

/**
 * The places whose consumers are refused at checkout: defined beside the Member States (lib/eu-vat-supply.ts), so the
 * shipping lock reads the same set without this module (lib/eu-vat-goods.ts, 789 [IV1] unit 1).
 */
export { REFUSED_PLACES };

/** Said when a paid product electronically supplied, or a physical one, is asked for from the EU or the UK. */
export const EU_UK_REFUSED =
  "This product can't be bought from the European Union or the United Kingdom yet, because we can't charge the VAT those countries require on it. Nothing was charged.";

/** Said when the checkout was sent without the country the buyer is buying from. */
export const BILLING_COUNTRY_NEEDED = "Choose the country you're buying from, then try again.";

export type ConsumerGate = { ok: true } | { ok: false; reason: "refused" | "billing"; message: string };

/** Whether a product delivers nothing but a service a person gives live: itself, or each member of its bundle. */
function onlyHuman(product: EuSupplyFields, members?: ReadonlyMap<string, EuSupplyFields>): boolean {
  if (product.bundle === null || product.bundle === undefined) return euSupplyOf(product, members) === "human";
  if (!Array.isArray(product.bundle) || !members) return false;
  return product.bundle.every((id) => {
    const member = typeof id === "string" ? members.get(id) : undefined;
    return member !== undefined && euSupplyOf({ ...member, priceCents: Math.max(1, member.priceCents) }) === "human";
  });
}

/**
 * Names a buyer or a header may give for a place REFUSED_PLACES writes otherwise: UK for the United Kingdom (GB) and
 * EL, Greece's VAT prefix, for Greece (GR). Read before REFUSED_PLACES, so neither escapes the refusal (Codex X3 on
 * #4820: billing_country=UK with a US IP went on).
 */
const PLACE_ALIASES: Readonly<Record<string, string>> = { UK: "GB", EL: "GR" };
const place = (value: string | null): string | null => (value === null ? null : (PLACE_ALIASES[value] ?? value));

/**
 * The countries the billing field offers (lib/shipping.ts SHIP_COUNTRIES, the list components/billing-country-field.tsx
 * draws), Kosovo (XK) among them (Claude 7 on #4572). A billing country is given only when it is one of these, so a
 * code the field never offers is asked for again, never read as a country outside the EU and the UK.
 */
const OFFERED: ReadonlySet<string> = new Set(SHIP_COUNTRIES);

/**
 * The checkout's question before any charge (C2-20261113-1320-ABRIR-1, 2b): may this buyer go on to pay for this
 * product? A free product, and a service a person gives live, go on wherever the buyer is (no electronically supplied
 * service, so not art. 9a). Anything else paid (a download, a course, a membership, a key, physical goods, or a
 * product whose kind does not read) is refused when EITHER the IP's country or the billing country the buyer chose is
 * in REFUSED_PLACES: the reading that protects the company, so a VPN either way is refused. With neither there, it
 * goes on when the billing country was given; without one (missing, or not a country), the buyer is asked for it,
 * unless the IP already places them where the sale is refused. A business with an EU or UK VAT number is refused the
 * same way until the reverse charge is built with the "collect" treatment (2c).
 */
export function consumerGate(input: {
  product: EuSupplyFields;
  members?: ReadonlyMap<string, EuSupplyFields>;
  /**
   * The checkout boxes the buyer ticked (lib/store-checkout.ts), each its own line of the same order: the order is
   * read whole, so a download in a box beside a bundle of calls is gated as a download (Claude 7 on #4572).
   */
  boxes?: readonly { product: EuSupplyFields; members?: ReadonlyMap<string, EuSupplyFields> }[];
  headers: Headers;
  form: URLSearchParams | FormData;
}): ConsumerGate {
  // A free line, or a live service, goes on wherever the buyer is; a bundle goes on as one only when every member is
  // one (euSupplyOf ranks a bundle by its "worst" member, so a download beside a call would otherwise pass as the call).
  // The order goes on that way only when every line of it does.
  const exempt = (line: { product: EuSupplyFields; members?: ReadonlyMap<string, EuSupplyFields> }): boolean => {
    const supply = euSupplyOf(line.product, line.members);
    return supply === "free" || (supply === "human" && onlyHuman(line.product, line.members));
  };
  if ([{ product: input.product, members: input.members }, ...(input.boxes ?? [])].every(exempt)) return { ok: true };
  const items = checkoutEvidence(input.headers, input.form);
  const ip = place(items.ip);
  const billing = place(items.billing);
  if ((ip !== null && REFUSED_PLACES.has(ip)) || (billing !== null && REFUSED_PLACES.has(billing))) {
    return { ok: false, reason: "refused", message: EU_UK_REFUSED };
  }
  if (billing === null || !OFFERED.has(billing)) return { ok: false, reason: "billing", message: BILLING_COUNTRY_NEEDED };
  return { ok: true };
}

/** What a buyer's press sent, as consumerGate reads it (lib/eu-vat-evidence.ts): the request's headers and its form. */
export type PressEvidence = { headers: Headers; form: URLSearchParams | FormData };

/**
 * consumerGate for a button that opens one product's checkout from an email's page (the welcome offer, the come-back
 * offer, a moved member's invitation; Claude 1 coord's MEDIUM, 6809): null when the press may go on, otherwise the
 * status the other routes send back to the page, "abroad" for the EU or the UK and "country" when the billing country
 * is missing. Asked before an order is counted or marked, or Stripe asked. A press with no evidence at all is read as
 * one that names no country: a free product or a live service goes on as consumerGate lets it, and anything else is
 * "country", never let through, so a caller that forgets the evidence opens nothing.
 *
 * At the opening (789 [IV1]) these three buttons keep refusing the EU and the UK even where the card checkout collects
 * the VAT on top (lib/eu-vat-collect.ts euSaleGate): they pass no `euVat` to createCheckout, so a buyer there is sent
 * back rather than charged without it, the safe side (Claude 1 coord, 20th audit batch on #5121). Collecting on them
 * is its own later change.
 *
 * A bundle is asked about without reading its members: one holds only files, links and courses (lib/bundle-rules.ts
 * canBeInBundle refuses a call), so none is a live service that would go on wherever the buyer is.
 */
export function pressGate(product: EuSupplyFields, evidence: PressEvidence | undefined): "abroad" | "country" | null {
  const { headers, form } = evidence ?? { headers: new Headers(), form: new URLSearchParams() };
  const gate = consumerGate({ product, headers, form });
  return gate.ok ? null : gate.reason === "refused" ? "abroad" : "country";
}

/**
 * The billing country a refused press named, put back in its form so it is not chosen twice (WCAG 3.3.7), as the tip's
 * page does: only when the refusal was not about where the buyer is ("abroad" or "country" ask for another country),
 * and only a code the field lists; null otherwise.
 */
export function pressCountryKept(form: URLSearchParams | FormData, status: string): string | null {
  if (status === "abroad" || status === "country") return null;
  const raw = form.get(BILLING_COUNTRY_FIELD);
  return typeof raw === "string" && /^[A-Z]{2}$/.test(raw) && (SHIP_COUNTRIES as readonly string[]).includes(raw) ? raw : null;
}
