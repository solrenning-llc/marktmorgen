import { consumerGate } from "@/lib/eu-vat-gate";
import { EuVatCollectRefused, euSaleGate } from "@/lib/eu-vat-collect";
import { startGift } from "@/lib/gifts";
import { OrdersPausedError } from "@/lib/order-admission";
import { startGroup } from "@/lib/group-buy";
import { preorderDay, soonOne } from "@/lib/preorders";
import { type NextRequest, after } from "next/server";
import { linkOrigin, originFrom } from "@/lib/request-origin";
import { normaliseHandle, storeForHandle, syncTakesBuyer } from "@/lib/store";
import { BoxesRefused, ReturningCodeRefused, canSellProduct, createCheckout } from "@/lib/store-checkout";
import { RETURNING_TRIES, RETURNING_TRIES_SECONDS, otherDiscountWins, redeemReturningLink, releaseReturningLink, requestReturningLink, spendReturningLink } from "@/lib/returning-code";
import type { ReturningCode } from "@/lib/returning-code-rules";
import { countHit } from "@/lib/visit";
import { giveBackHold, holdAdmission, refusedBeforeStripe, releaseStockHold, withStockHold } from "@/lib/stock";
import { activePlan, bumpTargets, limitedStock } from "@/lib/product-extras";
import { activeFunnel, funnelProductIds } from "@/lib/funnel";
import { affiliateCookieName, attributionOrPending, pendingChannel } from "@/lib/affiliates";
import { viaCookieName } from "@/lib/affiliate-setting";
import { UPSELL_COOKIE, newUpsellKey } from "@/lib/upsell";
import { HOLD_SECONDS } from "@/lib/stripe-account";
import { BUYER_COOKIE, BUYER_COOKIE_SECONDS, newBuyerKey } from "@/lib/learn";
import { canWrite } from "@/lib/mail";
import { outOfKeys } from "@/lib/licence-keys";
import { clientAddress, fromAnotherSite, limited, withinLimit, unknownLimit } from "@/lib/request-guard";
import { readListings, readProduct } from "@/lib/catalog";
import { bundleReady, chosenItems, deliverableItems, picks } from "@/lib/bundle-rules";
import { cameFrom } from "@/lib/came-from";
import { channelOfRequest } from "@/lib/visit-channel";
import { adsCheckout } from "@/lib/ad-events";
import { codeCookieName, readLinkCode } from "@/lib/code-link";
import { AB_COOKIE, abMeta, count as countTest, expectedShareB, readBucket, readCounts, versionFor, winner } from "@/lib/headline-test";
import { readPage } from "@/lib/sales-page-store";
import { readCountry } from "@/lib/fair-price";
import { memberClaim, readMemberClaim } from "@/lib/member-price";
import { pageShown, runningTest, declaredMeasure } from "@/lib/sales-page";
import { noteCheckoutTrouble } from "@/lib/checkout-trouble";
import { chargesOffAfterRefusal } from "@/lib/stripe-charges";
import { markFromReferer } from "@/lib/page-funnel";
import { funnelHere } from "@/lib/page-funnel-store";
import { listedReturn, listedSite } from "@/lib/embed-sites";
import { assistReminderOffered, keepAssistReminder } from "@/lib/assistant-reminder";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { type DigitalConsent, DigitalConsentMissing, consentFromForm, deliversDigitally } from "@/lib/digital-consent";
import { ACCESS_END_FIELD, readCourseForSale, readShownAccessEnd } from "@/lib/course-access-end";
import { accessEndForSale } from "@/lib/course";

/** The checkout this browser last opened for a limited product. */
const HOLD_COOKIE = "nl_stock_hold";

/**
 * Starts a purchase.
 *
 * The buy button is a plain HTML form, so a store page sells with JavaScript
 * turned off. Nothing here trusts the price or the title the form sends: the
 * product is looked up by id in the store's own record, and the charge is
 * built from that. A form posted from anywhere else can name a product, but
 * never its price.
 */
export async function POST(request: NextRequest) {
  const origin = originFrom(request);

  // Refused before anything else is read: another site, by Origin or by
  // Sec-Fetch-Site (lib/request-guard.ts).
  if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });

  const away = (path: string) =>
    new Response(null, {
      status: 303,
      headers: { Location: `${origin}${path}`, "Cache-Control": "no-store" },
    });

  let handle = "";
  let productId = "";
  let optionId = "";
  // The products whose boxes the buyer checked (lib/product-extras.ts).
  let bumps: string[] = [];
  // For a bundle the buyer builds: the products they ticked (lib/bundle-rules.ts).
  let picked: string[] = [];
  let plan = false;
  let yearly = false;
  let news = false;
  let clicks = false;
  // Bought for somebody else (lib/gifts.ts): who, from whom, and a message.
  let giftTo = "";
  let giftFrom = "";
  let giftMessage = "";
  // Bought for several people at once (lib/group-buy.ts): how many.
  let people = "";
  // The buyer pressed a pre-order's button (lib/preorders.ts).
  let wantsPreorder = false;
  // Opened by the checkout script on the creator's own site (lib/embed-sites.ts):
  // which site, and where to send the buyer back to. Checked against the
  // store's list below; never trusted as sent.
  let siteAsked = "";
  let returnAsked = "";
  // The Store assistant's box for one reminder if the buyer does not finish
  // (lib/assistant-reminder.ts): checked, the address typed beside it, and
  // the version of the sentence the page showed. Never inferred from anything else.
  let remind = false;
  let remindEmail = "";
  let remindVersion = "";
  // The box to start access at once, which loses the right to cancel once
  // it starts (lib/digital-consent.ts): only the checked box, with the
  // version of the sentence this code shows. Checked again where the charge
  // is built, so nothing digital is opened without it.
  let digitalConsent: DigitalConsent | null = null;
  // The member price the page showed (lib/member-price.ts), as a percentage;
  // 0 for none. Never trusted: proved again below for this browser's address.
  let memberAsked = 0;
  // A code only for people who already bought here, and the email it is for
  // (lib/returning-code.ts): read only when a code was typed; never kept.
  let typedCode = "";
  let typedEmail = "";
  // Or the link emailed to that address, which alone opens the checkout with the code.
  let linkToken = "";
  // The page the form was on, when it is not the product's own (renew, course): only those two words count.
  let from: "renew" | "course" | "" = "";
  // The form as sent, for the billing country the EU VAT gate reads (lib/eu-vat-gate.ts consumerGate).
  let sent: FormData = new FormData();
  // The course's end the page showed beside this form (24 [E7], lib/course-access-end.ts): undefined when the form
  // drew none (the sale then carries no end), null for "none", or the end; "bad" for any other value.
  let shownEnd: number | null | undefined | "bad" = undefined;
  try {
    const form = await (await limited(request, 8_000)).formData();
    sent = form;
    digitalConsent = consentFromForm(form);
    const sentFrom = form.get("from");
    from = sentFrom === "renew" || sentFrom === "course" ? sentFrom : "";
    const h = form.get("handle");
    const p = form.get("product");
    // An id, and only an id. The amount that goes to Stripe is read from the
    // option the creator saved, never from this form.
    const o = form.get("option");
    handle = typeof h === "string" ? normaliseHandle(h) : "";
    productId = typeof p === "string" ? p : "";
    optionId = typeof o === "string" ? o : "";
    // Only a ticked box counts. What each addition costs is read from the store.
    picked = form.getAll("pick").filter((value): value is string => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value)).slice(0, 21);
    bumps = form.getAll("bump").filter((value): value is string => typeof value === "string" && /^(yes|[a-z0-9]{6,40})$/.test(value)).slice(0, 4);
    // Paying in instalments only when the buyer picked it.
    plan = form.get("pay") === "plan";
    yearly = form.get("billing") === "year";
    // Only a box the buyer ticked, and only on a store that can write to them.
    news = form.get("news") === "yes";
    // Its own box, allowing their link use in sequences to be seen; only with the first (lib/mail-clicks.ts).
    clicks = news && form.get("clicks") === "yes";
    const read = (name: string, max: number) => {
      const value = form.get(name);
      return typeof value === "string" ? value.slice(0, max) : "";
    };
    giftTo = read("gift_to", 300);
    giftFrom = read("gift_from", 200);
    giftMessage = read("gift_message", 2_000);
    people = read("people", 12);
    wantsPreorder = form.get("preorder") === "yes";
    siteAsked = read("site", 300);
    returnAsked = read("return", 700);
    remind = form.get("remind") === "yes";
    remindEmail = remind ? normaliseEmail(read("remind_email", MAX_EMAIL_LENGTH + 1)) : "";
    remindVersion = remind ? read("remind_v", 40) : "";
    memberAsked = readMemberClaim(form.get("member"));
    shownEnd = readShownAccessEnd(form.get(ACCESS_END_FIELD));
    // Only the field's own "Email me the link" button asks for a link (rask);
    // a code left typed in the field never stops the buy button from buying.
    typedCode = form.get("rask") === "1" ? read("rcode", 40).trim() : "";
    typedEmail = typedCode ? read("remail", MAX_EMAIL_LENGTH + 1) : "";
    linkToken = read("rtoken", 80).trim();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  if (!handle || !productId || shownEnd === "bad") return new Response("Bad request", { status: 400 });

  const store = await storeForHandle(handle);
  if (!store) return new Response("No such store.", { status: 404 });

  // In full: the checkout asks its questions and may be followed by offers.
  const product = await readProduct(store, productId);
  if (!product) return away(`/@${store.handle}`);

  // Each press opens a checkout on the creator's Stripe account and may hold
  // a limited unit for half an hour, so one connection gets twenty in ten
  // minutes per store: far past any buyer, and short of a script holding
  // every unit to keep real buyers out.
  const room = await withinLimit("checkout", `${clientAddress(request)}|${store.handle}`, 20, 600).catch(unknownLimit);
  // A count that could not be read is never "a lot of tries" (rule 24): the payment page did not open.
  if (room === "unknown") return away(`/@${store.handle}?status=error`);
  if (!room) {
    return away(`/@${store.handle}?status=slow`);
  }

  // Coming soon: its page takes a waitlist sign-up, and no checkout opens
  // (lib/waitlist.ts) — unless it takes pre-orders and that is what was
  // pressed (lib/preorders.ts). A pre-order is sold before there is anything
  // to hand over: it is handed over the day the product comes out.
  const coming = await soonOne(store, product.id).catch(() => null);
  if (!coming) return away(`/@${store.handle}?status=error`);
  const preorder = coming.soon && wantsPreorder && preorderDay(store, product, coming.soon, coming.day) !== null;
  if (coming.soon && !preorder) return away(`/@${store.handle}/p/${product.id}#waitlist`);
  // Every way back to the product's page to change something and try again keeps the link the buyer came with, except a
  // member price's, below, so the
  // next try still has its discount (#4742): the box to start access at once, the billing country, a bundle's choice,
  // a course's new end date, and the code's own answers while the link may still work (backToField).
  const linkBack = linkToken && !from ? `&rtoken=${encodeURIComponent(linkToken)}` : "";
  // Refused here rather than at Stripe, so a buyer never reaches a card form
  // for something that could not have been delivered anyway.
  if (!preorder && !canSellProduct(store, product)) return away(`/@${store.handle}`);
  // A bundle that holds too little that can be handed over right now is not sold.
  if (product.bundle) {
    const pool = deliverableItems(product, await readListings(store, product.bundle));
    if (!bundleReady(product, pool.length)) return away(`/@${store.handle}`);
    // A bundle the buyer builds: exactly as many as it asks, from its list,
    // or back to its page to choose again.
    const pick = picks(product);
    if (pick && !chosenItems(pool, picked, pick)) return away(`/@${store.handle}/p/${product.id}?pick=count${linkBack}#buy`);
  }
  // A call is booked for a time on its own page, never bought without one.
  if (product.call) return away(`/@${store.handle}/book/${product.id}`);
  // EU VAT art. 9a (lib/eu-vat-gate.ts consumerGate): before anything is held, written or charged, a paid sale to
  // the EU or the UK is refused, and a sale without the billing country asks for it. A bundle is read by its members.
  const members = product.bundle ? new Map((await readListings(store, product.bundle)).map((listing) => [listing.id, listing])) : undefined;
  // Since 789 [IV1] step 3 (lib/eu-vat-collect.ts euSaleGate): exactly consumerGate while the EU record is not "collect"
  // or the switch is off, as today; with both on, an EU buyer whose evidence agrees has the VAT collected on top.
  const gate = euSaleGate({ product, members, headers: request.headers, form: sent });
  if (!gate.ok) {
    const status = gate.reason === "refused" ? "abroad" : "country";
    return away(from ? `/@${store.handle}/${from}/${product.id}?status=${status}` : `/@${store.handle}/p/${product.id}?status=${status}${linkBack}#buy`);
  }
  // Every license key in the pool is given: nobody is charged for one that
  // does not exist. The creator was emailed when the pool ran low. A count
  // that could not be read is unknown, never "some left": nothing opens and
  // the buyer is told plainly (SG2, finding 11).
  const noKeys = await outOfKeys(store, product).then(
    (out) => out,
    () => null,
  );
  if (noKeys === null) return away(`/@${store.handle}?status=error`);
  if (noKeys) return away(`/@${store.handle}?status=soldout`);

  // A member price is for the member's own purchase of this product alone
  // (lib/member-price.ts): a claim with a payment plan, a box ticked, a gift,
  // places for others or a pre-order goes back to the page before anything
  // is written down or charged.
  if (memberAsked && (plan || bumps.length > 0 || giftTo.trim() || people.trim() || wantsPreorder)) return away(`/@${store.handle}/p/${product.id}?member=alone#buy`);
  // A code only for people who already bought here (554 [DS1], unit 2;
  // lib/returning-code.ts), handled before anything is written down or held.
  // A typed code and email only ask for a link, answered "sent" the same for
  // every address; asking is not buying, so it comes before the box to start
  // access at once. The emailed link alone opens the checkout with the code,
  // for that address, after that box like any purchase. Every other answer
  // goes back to the field with its reason; nothing is charged, and the
  // buyer can still buy without it.
  let returning: { code: ReturningCode; email: string } | null = null;
  // The link stays with the buyer while it may still work: another use of it under way, too many tries, an answer that
  // did not come, or something on the form to take off (`onForm`). One that is spent, or whose code ended, is not
  // kept. Nor is one that loses to a discount the buyer cannot take off (a sale across the store, a fair price, a member
  // price, which goes with the form in a field nobody sees): with it still on the page, every next try would be sent
  // back too, and nothing could be bought.
  const backToField = (status: string, onForm = false) =>
    away(`/@${store.handle}/p/${product.id}?returning=${status}${onForm || status === "busy" || status === "unknown" ? linkBack : ""}#returning`);
  if (linkToken || typedCode) {
    // Another discount wins this checkout (a sale across the store, a fair price here, an introductory price or a
    // price the buyer names): the code could never go on, so nothing is read, held or emailed for it.
    if (otherDiscountWins(store, product, readCountry(request.headers.get("x-vercel-ip-country")), undefined, { plan: plan && activePlan(product) !== null })) return backToField("other");
    // A member price claimed on the same form (lib/member-price.ts): one discount at a time, and the member's checkout
    // opens for the proved address alone, so the pair is refused before the link is read, used or sent (Claude 1
    // cloud, money review on #2999). otherDiscountWins does not count the member price: this check is what keeps
    // the two apart here, and lib/store-checkout.ts refuses a code that did not go on as a second guard.
    if (memberAsked) return backToField("other");
    // Each try may read the creator's Stripe account or use a link: a few per connection.
    if (!(await withinLimit("returning-code", `${clientAddress(request)}|${store.handle}`, RETURNING_TRIES, RETURNING_TRIES_SECONDS))) return backToField("busy");
    // For a purchase of the buyer's own, at the price set: never a gift, a group or a pre-order.
    if (giftTo.trim() || people.trim() || wantsPreorder) return backToField("other", true);
    if (!linkToken) return backToField(await requestReturningLink({ store, productId: product.id, productTitle: product.title, code: typedCode, email: typedEmail, origin: linkOrigin(request, store) }));
  }

  // Asked before a gift or a group is written down, so a refused yes leaves
  // nothing behind; the charge itself checks again, with what was added.
  // Sent back for the box, a buyer who came from the emailed link keeps it, so the code still goes on: at this first
  // check and at the second, when a digital extra on a shipped product asks for the box (DigitalConsentMissing, #4742).
  const consentBack = linkBack
    ? `/@${store.handle}/p/${product.id}?consent=needed${linkBack}#returning`
    : from
      ? `/@${store.handle}/${from}/${product.id}?consent=needed`
      : `/@${store.handle}/p/${product.id}?consent=needed${giftTo.trim() && !preorder ? "&gift=consent#gift" : people.trim() && !preorder ? "&group=consent#group" : preorder ? "#preorder" : "#buy"}`;
  if (!digitalConsent && deliversDigitally(product, optionId || null)) return away(consentBack);

  // A course's end date (24 [E7]): only a buyer who was shown it is held to it. A form that drew the date sends the
  // end it showed; the course is read again, exactly, and a sale whose end is no longer the one shown is refused, back
  // to the page, before anything is written down or held. The one shown is stamped on the Stripe session, which the
  // learner's gate reads (lib/learn.ts courseAccess). A gift, a group, a pre-order, a membership and a purchase paid
  // through the payment plan carry none: like a membership, a plan is open while it is paid (C6's M-P on #3445).
  let accessEnd: number | null = null;
  const payingInPlan = plan && activePlan(product) !== null;
  if (shownEnd !== undefined && product.course && !product.recurring && !payingInPlan && !giftTo.trim() && !people.trim() && !preorder) {
    const read = await readCourseForSale(product.course.id);
    if (read.unread) return away(`/@${store.handle}?status=error`);
    accessEnd = read.course ? accessEndForSale(read.course) : null;
    if (accessEnd !== shownEnd) {
      return away(from === "course" ? `/@${store.handle}/course/${product.id}?terms=changed` : `/@${store.handle}/p/${product.id}?terms=changed${linkBack}#buy`);
    }
  }

  // Claimed only once nothing is left on the form that sends the buyer back to change it and try again with the same link.
  if (linkToken) {
    const redeemed = await redeemReturningLink(store, product.id, linkToken);
    if (!redeemed.ok) return backToField(redeemed.reason);
    returning = redeemed;
  }

  // A gift: written down before its checkout opens, and its checkout is one
  // plain payment with nothing added and no offer after it.
  let gift: string | undefined;
  if (giftTo.trim() && !preorder) {
    const started = await startGift(store, product, { to: giftTo, from: giftFrom, message: giftMessage }, optionId).catch(() => null);
    if (!started) return away(`/@${store.handle}?status=error`);
    if (!started.ok) return away(`/@${store.handle}/p/${product.id}?gift=${started.reason}#gift`);
    gift = started.gift.id;
  }

  // For several people: written down before its checkout opens, like a gift.
  // The number typed is checked here and never corrected: a buyer who typed
  // one that cannot be sold is told on the page, not charged for another.
  let group: { id: string; people: number } | undefined;
  if (!gift && !preorder && people.trim()) {
    const started = await startGroup(store, product, people, optionId).catch(() => null);
    if (!started) return away(`/@${store.handle}?status=error`);
    if (!started.ok) return away(`/@${store.handle}/p/${product.id}?group=${started.reason}#group`);
    group = { id: started.group.id, people: started.group.people };
  }

  // Opened from a step of a funnel of pages: carried to the thank-you page,
  // only for a funnel that is on and has this product as a step.
  const mark = markFromReferer(request.headers.get("referer"), new URL(origin).hostname);
  const funnel = mark ? ((await funnelHere(store, mark, "product", product.id).catch(() => null))?.funnel.id ?? null) : null;

  // Whether this press took a hold count (holdAdmission), given back when no unit stays held.
  let charged = false;
  try {
    // A buyer who went back from Stripe's page hands back the unit they held
    // before holding another.
    const previous = request.cookies.get(HOLD_COOKIE)?.value ?? "";
    const handedBack = previous ? await releaseStockHold(store, product, previous).catch(() => false) : false;
    // A limited unit is held for the checkout's whole life, so holding has its own, smaller bound per connection
    // (lib/stock.ts, HOLDS_PER_ADDRESS). Charged here, after every way back that holds nothing (consent, waitlist,
    // bundle choice, gift or group), and not for a press that just handed back its own unit; a count that cannot be
    // read holds nothing (tests/checkout-stock-hold-per-address.test.ts).
    charged = limitedStock(product) !== null && !handedBack;
    if (charged) {
      const admitted = await holdAdmission(store, clientAddress(request));
      // No checkout opens: the link's claim is let go, so it can be used again.
      if (returning && (admitted === "unknown" || admitted === "exceeded")) await releaseReturningLink(linkToken);
      if (admitted === "unknown") return away(`/@${store.handle}?status=error`);
      if (admitted === "exceeded") return away(`/@${store.handle}?status=slow`);
    }

    // When offers follow the payment, this browser gets a secret, and only
    // its fingerprint travels with the charge.
    const inPlan = !gift && !group && !preorder && plan && activePlan(product) !== null;
    const upsell = !gift && !group && !preorder && !inPlan && !store.tax.enabled && activeFunnel(await readListings(store, funnelProductIds(product.funnel)), product) ? newUpsellKey() : null;
    // Sent by an affiliate within the store's window: credited to them. A
    // lookup that does not answer never stops the sale: the click rides on the
    // order as pending and is credited once a later read answers (owner's
    // decision 6, lib/affiliates.ts notePendingLinks).
    const credit = await attributionOrPending(store, product.id, {
      via: request.cookies.get(viaCookieName(store.handle))?.value,
      session: request.cookies.get(affiliateCookieName(store.handle))?.value,
    }, [product.id, ...bumpTargets(product)]);
    const via = credit.known ? credit.via : null;
    // A course opens right away in the browser that paid for it.
    // So does a course in a bundle.
    const buyer = !gift && !group && !preorder && (product.course || product.bundle) ? newBuyerKey() : null;
    // A checkout opened from a page running a test — a second headline or a
    // second version of the whole page — is counted for the version this
    // visitor was shown, and carries it to Stripe, so a paid sale counts for
    // it too (lib/headline-test.ts). Read only for a product with a page, and
    // only for a visitor with a group.
    const bucket = readBucket(request.cookies.get(AB_COOKIE)?.value);
    let abTest = "";
    let ab: string | undefined;
    if (product.page && bucket !== null && !gift && !group) {
      // A page whose read is not known never blocks the sale, and no version is claimed for it: the buyer goes on to
      // Stripe with no metadata[ab], and the test counts nothing (C4-20261106-2610-C6-153, unit B;
      // tests/checkout-ab-page-unknown.test.ts).
      const page = await readPage(store.statsId, product.id).catch(() => null);
      const test = page ? runningTest(page) : null;
      if (page && test && pageShown(page)) {
        const counts = await readCounts(store.statsId, product.id, test).catch(() => null);
        if (counts && !winner(counts, product.priceCents > 0 ? "money" : "checkouts", { declared: declaredMeasure(page), shareB: expectedShareB(test) })) {
          abTest = test;
          ab = abMeta(test, versionFor(bucket, test));
        }
      }
    }
    // A member price the page showed: charged only when it is exactly what
    // this address is proved to get now, for the member's own purchase of
    // this product alone (not a payment plan, a box ticked, a gift, places
    // for others or a pre-order); otherwise back to the page, with nothing
    // charged, rather than a price it did not show. The checkout opens with
    // the proved address fixed, so it is the member's purchase.
    let member: { percent: number; email: string } | undefined;
    if (memberAsked) {
      const claim = await memberClaim(store, product, memberAsked, request.cookies);
      if (!claim.ok) return away(`/@${store.handle}/p/${product.id}?member=changed#buy`);
      member = { percent: claim.member, email: claim.email };
    }
    // The buyer's request is kept for advertising only once nothing above can refuse the checkout: a member claim
    // that no longer holds keeps nothing of it (Codex P's MEDIUM on #3021).
    const ads = await adsCheckout(request, store);
    // Only where the box was offered, for a purchase of the buyer's own, with an address that is one.
    const reminding = remind && !gift && !group && !preorder && remindEmail.length <= MAX_EMAIL_LENGTH && EMAIL_PATTERN.test(remindEmail) && assistReminderOffered(store, product);
    const held = await withStockHold(store, product, (holding) =>
      createCheckout(store, product, linkOrigin(request, store), optionId, {
        bumps,
        picked,
        // The boxes the buyer ticked go through the same EU VAT gate as the product, as one order.
        gateBoxes: (boxes) => consumerGate({ product, members, boxes, headers: request.headers, form: sent }),
        // Only when the EU gate said to collect (never while nothing collects): the VAT on top, or a refusal before Stripe.
        ...(gate.collect ? { euVat: { country: gate.collect.country } } : {}),
        held: holding,
        upsellKey: upsell?.fingerprint,
        plan: inPlan,
        yearly,
        buyerKey: buyer?.fingerprint,
        // Kept only where the box was offered: the creator writes to their
        // list here, or sends this product's buyers to their email platform.
        news: news && (canWrite(store) || syncTakesBuyer(store, product.id)),
        remind: reminding,
        // Only where the creator writes to their list here: that is where it is counted.
        clicks: clicks && canWrite(store),
        via,
        gift,
        group,
        preorder,
        // Which of the creator's links this sale came from, read off the page
        // the button was pressed on (lib/came-from.ts). Nothing is stored and
        // nobody is identified: the tag rides to Stripe with the payment.
        cameFrom: cameFrom(request.headers.get("referer"), new URL(origin).hostname),
        // The channel this sale is credited to: the page's own tags, else the
        // one remembered for this visitor (lib/visit-channel.ts), else direct.
        // And, with the buyer's yes to ad measurement, where the request that
        // opened it is kept, so the purchase is sent to the creator's ad
        // platforms when it is paid (lib/ad-events.ts).
        //
        // With them, the course's end the buyer was shown (24 [E7]): written on the session as metadata, as these are.
        // A membership never carries one (above), so it never reaches a subscription either.
        channel: {
          ...channelOfRequest(request, store.handle, new URL(origin).hostname, Date.now() / 1000, store.attributionDays),
          ...ads,
          ...pendingChannel(credit),
          ...(accessEnd !== null ? { [ACCESS_END_FIELD]: String(accessEnd) } : {}),
          ...pendingChannel(credit),
        },
        // A code that came in a link to this store (lib/code-link.ts), applied
        // by Stripe only if it is one of the creator's live codes.
        code: readLinkCode(request.cookies.get(codeCookieName(store.handle))?.value) || undefined,
        // Where the buyer's connection is, for a fair price for that country
        // (lib/fair-price.ts), the same header the page read to show it.
        country: readCountry(request.headers.get("x-vercel-ip-country")),
        member,
        // A funnel of pages this product is a step of, read off the page the
        // button was pressed on like the tags above (lib/page-funnel.ts).
        funnel: funnel ?? undefined,
        ab,
        embedSite: listedReturn(store.embedSites, returnAsked) ?? listedSite(store.embedSites, siteAsked) ?? undefined,
        digitalConsent,
        // Checked above against what this email bought here before: the
        // code's coupon, and the checkout opens for that email.
        ...(returning ? { returning: returning.code, email: returning.email } : {}),
      }),
      // A refused returning code made no checkout: either refused before Stripe
      // was asked, or Stripe's 400 on the code's coupon. Its unit comes back at
      // once, as the hold count does below, so a refused code holds nothing.
      // So does a sale whose EU VAT could not be put on it (lib/eu-vat-collect.ts), refused before Stripe is asked
      // (Claude 5's LOW on #4975).
      (error) => refusedBeforeStripe(error) || error instanceof ReturningCodeRefused || error instanceof EuVatCollectRefused,
    );
    if (!held.ok) {
      if (charged) await giveBackHold(store, clientAddress(request));
      // No checkout opened: the link's claim is let go, so it can be used again.
      if (returning) await releaseReturningLink(linkToken);
      return away(`/@${store.handle}?status=${held.reason}`);
    }
    // The link is spent only once its checkout exists: going back from Stripe's
    // page and pressing buy again before that still has it.
    if (returning) await spendReturningLink(linkToken);
    // A plan, or a membership that ends after a set number of payments, was
    // written down to be given its end by createCheckout itself (rememberPlan),
    // as for every other door that opens a checkout.
    // The buyer's yes, kept with the sentence, its version and the time, before they leave for Stripe.
    if (reminding) await keepAssistReminder({ store, session: held.value.id, email: remindEmail, version: remindVersion });
    // Counted once the buyer is on their way, so the count never slows them.
    after(() => countHit(request, store, { kind: "checkout", id: product.id }));
    if (abTest && bucket !== null) after(() => countTest(store.statsId, product.id, abTest, "c", versionFor(bucket, abTest)));
    const headers = new Headers({ Location: held.value.url, "Cache-Control": "no-store" });
    const secure = origin.startsWith("https://") ? "; Secure" : "";
    if (product.stock !== null) {
      headers.append("Set-Cookie", `${HOLD_COOKIE}=${held.value.id}; Path=/api/store/checkout; Max-Age=${HOLD_SECONDS}; HttpOnly; SameSite=Lax${secure}`);
    }
    if (upsell) {
      headers.append("Set-Cookie", `${UPSELL_COOKIE}=${upsell.secret}; Path=/; Max-Age=7200; HttpOnly; SameSite=Lax${secure}`);
    }
    if (buyer) {
      headers.append("Set-Cookie", `${BUYER_COOKIE}=${buyer.secret}; Path=/api/store/course; Max-Age=${BUYER_COOKIE_SECONDS}; HttpOnly; SameSite=Lax${secure}`);
    }
    return new Response(null, { status: 303, headers });
  } catch (error) {
    // Refused before a checkout opened (Stripe not asked, or its 400 refusal of the code's coupon): no unit stays
    // held, so the hold count is given back.
    if (charged && (error instanceof OrdersPausedError || error instanceof DigitalConsentMissing || error instanceof ReturningCodeRefused || error instanceof EuVatCollectRefused)) await giveBackHold(store, clientAddress(request));
    // No checkout opened: the link's claim is let go, so it can be used again.
    if (returning) await releaseReturningLink(linkToken);
    // The store's orders for the month are reached (lib/order-admission.ts): said plainly, nothing charged.
    if (error instanceof OrdersPausedError) return away(`/@${store.handle}?status=${error.reason === "paused" ? "paused" : "error"}`);
    // The box was not checked, or the page was from before its words
    // changed: back to the form it belongs to, said beside the box. Refused
    // before Stripe is reached, so nothing is charged and no unit is held.
    if (error instanceof DigitalConsentMissing) return away(consentBack);
    // The EU VAT this sale needs could not be put on it (lib/eu-vat-collect.ts): refused as an EU sale is today.
    if (error instanceof EuVatCollectRefused) {
      return away(from ? `/@${store.handle}/${from}/${product.id}?status=abroad` : `/@${store.handle}/p/${product.id}?status=abroad${linkBack}#buy`);
    }
    // The code's coupon is used up or gone on the creator's account: said on the form, never a checkout at the full price.
    // A ticked box the EU VAT gate refuses for this order: back to the page, as for the product itself.
    if (error instanceof BoxesRefused) {
      const status = error.reason === "refused" ? "abroad" : "country";
      return away(from ? `/@${store.handle}/${from}/${product.id}?status=${status}` : `/@${store.handle}/p/${product.id}?status=${status}${linkBack}#buy`);
    }
    if (error instanceof ReturningCodeRefused) return backToField(error.reason);
    console.error("checkout failed", error);
    // A checkout Stripe would not open: counted, and the creator told (lib/checkout-trouble.ts).
    after(() => noteCheckoutTrouble(store, error).catch(() => {}));
    // Stripe says the account cannot take card payments: written down, and said, since trying again will not help.
    if (await chargesOffAfterRefusal(store, error)) return away(`/@${store.handle}?status=nocharges`);
    return away(`/@${store.handle}?status=error`);
  }
}
