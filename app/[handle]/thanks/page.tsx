import { withinStore } from "@/lib/metered-limits";
import { placeLine } from "@/lib/call-place";
import { bookingWords } from "@/lib/buyer-words/booking";
import { DigitalConsentBox } from "@/components/digital-consent-box";
import { consentKind, deliversDigitally } from "@/lib/digital-consent";
import { isDiscordConfigured } from "@/lib/discord";
import { discordFor } from "@/lib/discord-store";
import { discordWords } from "@/lib/buyer-words/discord";
import { recordPackage } from "@/lib/call-packages";
import { readGift } from "@/lib/gifts";
import { ThanksNoteView } from "@/components/thanks-note-view";
import { readThanksNote } from "@/lib/thanks-note-store";
import { soonOne } from "@/lib/preorders";
import { preorderWords } from "@/lib/buyer-words/preorder";
import { groupLink, readGroup } from "@/lib/group-buy";
import { peopleWords } from "@/lib/group-rules";
import { GroupLinkBox } from "@/components/group-link-box";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { type Listing, ensureStoreId, normaliseHandle, storeForPage, storeRef } from "@/lib/store";
import { formatMoney, toMajor } from "@/lib/money";
import { linkHost } from "@/lib/product-link";
import { DOWNLOAD_WINDOW_SECONDS, type Order, readOrder } from "@/lib/store-checkout";
import { unpaidNotice } from "@/lib/checkout-return";
import { noteKept } from "@/lib/move-members";
import { lookStyle } from "@/lib/store-look";
import { canManage } from "@/lib/membership-manage";
import { canMove, chargedIn, confirmBooking, moveLink, packageOf, paidCall } from "@/lib/calls";
import { type DueInPerson, dueLines } from "@/lib/call-deposit";
import type { CancelPromise } from "@/lib/call-setup";
import { readableTime, zoneName } from "@/lib/call-setup";
import { isVideoRoom, roomLabel, roomOf, videoRoomNote } from "@/lib/call-rooms";
import { SITE_URL } from "@/lib/site-url";
import { StoreTracking } from "@/components/store-tracking";
import { ClearCart } from "@/components/store-cart";
import { confirmCartStock, confirmStock } from "@/lib/stock";
import { finishPlan } from "@/lib/plans";
import { cookies, headers } from "next/headers";
import { clientAddress, unknownLimit } from "@/lib/request-guard";
import { isStorePeople } from "@/lib/visit";
import { funnelMark } from "@/lib/page-funnel";
import { countFunnelDone, funnelHere, funnelVisitor } from "@/lib/page-funnel-store";
import { funnelWords } from "@/lib/buyer-words/funnel";
import { UPSELL_COOKIE, cardCountryOf, funnelView, settleUpsells } from "@/lib/upsell";
import { cartOfferFrom } from "@/lib/cart-offers";
import { imageUrl } from "@/lib/product-image";
import { buyersJoin, noteSession } from "@/lib/affiliates";
import { recordEnrollment } from "@/lib/learn";
import { orderRoom, upsertContact } from "@/lib/contacts";
import { listOrder } from "@/lib/buyer-list";
import { rememberBuyers } from "@/lib/buyer-library";
import { canRecover, ordersLinkFor } from "@/lib/buyer-orders";
import { PENDING_GIVE_UP_SECONDS, canceledFor, readPaid, stillPending } from "@/lib/paypal-sales";
import { paypalCancelWords } from "@/lib/buyer-words/paypal-cancel";
import { handOverBegun, RECEIPT_MARK_SECONDS } from "@/lib/paypal-delivery";
import { paypalHandedOver } from "@/lib/paypal-handed";
import { saleClock } from "@/lib/store-sale";
import { readListing, readListingExactly } from "@/lib/catalog";
import type { Store } from "@/lib/store";
import { after } from "next/server";
import { CONFIRM_WITHIN_SECONDS, canConfirm, confirmPurchase, firstChargeSaid, fromStore, introOf, storeBase, type SessionRecord } from "@/lib/purchase-email";
import { firstChargeCents } from "@/lib/yearly-price";
import { readConfig } from "@/lib/community";
import { type SaleKey, activeKeys, keyForSale } from "@/lib/licence-keys";
import { renewPath } from "@/lib/membership-access";
import { LicenceKeyBox } from "@/components/licence-key-box";
import { reviewable } from "@/lib/review-proof";
import { DEMO_BOOKED_NOTE, isHouseStore, takesReviews } from "@/lib/house-store";
import { type Review, readReview, reviewId } from "@/lib/reviews";
import { REVIEW_NOTICES, ReviewForm } from "@/components/review-form";
import { type SaleRecord, noteSale } from "@/lib/sale-events";
import { BundleDelivery } from "@/components/bundle-delivery";
import type { BundleContents } from "@/lib/bundles";
import { thanksWords } from "@/lib/buyer-words/thanks";
import { PaymentReceived } from "@/components/payment-received";
import { shippingWords } from "@/lib/buyer-words/shipping";
import { shippingAddressOf, wasShipped } from "@/lib/shipping-address";
import { activeShipping } from "@/lib/shipping";
import { ordersWords } from "@/lib/buyer-words/orders";
import { givingWords, groupLinkBoxWords, licenceKeyBoxWords } from "@/lib/buyer-words/giving";
import { everyPhrase, speech } from "@/lib/buyer-words";
import { paidEveryOf } from "@/lib/recurring-every-rules";
import { LANGUAGES } from "@/lib/store-language";
import { HeardAsk } from "@/components/heard-ask";
import { heardOff } from "@/lib/heard";
import { listedReturn, listedSite, purchaseReturn } from "@/lib/embed-sites";
import { eventIdFor } from "@/lib/webhooks";
import { adEventId, adEventRelay } from "@/lib/ad-events";
import { Suspense } from "react";
import { NextOfferCard } from "@/components/next-offer-card";
import { NewTab } from "@/components/new-tab";
import { orderCourses } from "@/lib/order-courses";

export async function generateMetadata({ params }: Pick<Params, "params">): Promise<Metadata> {
  const { handle } = await params;
  const decoded = decodeURIComponent(handle);
  const store = decoded.startsWith("@") ? await storeForPage(normaliseHandle(decoded)).catch(() => null) : null;
  return { title: `${thanksWords(store?.language).pageTitle} — Marktmorgen`, robots: { index: false, follow: false } };
}

/** Openings of this page with an order in it, from one connection to one store, in ten minutes. */
const VIEWS_PER_TEN_MINUTES = 60;

type Params = {
  params: Promise<{ handle: string }>;
  searchParams: Promise<{ [key: string]: string | string[] | undefined }>;
};

/**
 * What the buyer's answer to an offer after paying came to, as
 * /api/store/upsell reports it (lib/upsell.ts, TakeResult). A reason whose
 * outcome this page already shows from the order itself (what was added,
 * what is still being checked, what was turned down) is said only when the
 * page would otherwise say nothing.
 */
const UPSELL_NOTES: Record<string, { always: boolean }> = {
  done: { always: false },
  declined: { always: true },
  failed: { always: false },
  checking: { always: false },
  busy: { always: true },
  unavailable: { always: true },
  changed: { always: true },
};

/**
 * The reminders a booking gets, as lib/call-records.ts plans them: each only
 * when it is still at least an hour away when the booking is confirmed.
 */
function reminderWords(store: Pick<Store, "language">, start: number, now = Date.now()): string {
  const t = thanksWords(store.language);
  const ahead = start - now;
  if (ahead >= 25 * 3600_000) return t.remindDayHour;
  if (ahead >= 2 * 3600_000) return t.remindHour;
  return "";
}

/**
 * Where a buyer lands after paying.
 *
 * It says what was bought and gives the file, and it says nothing it has not
 * confirmed with Stripe first. Landing here is not proof of payment, so this
 * page never treats it as such.
 */
export default async function ThanksPage({ params, searchParams }: Params) {
  const { handle: raw } = await params;
  const decoded = decodeURIComponent(raw);
  if (!decoded.startsWith("@")) notFound();
  const store = await storeForPage(normaliseHandle(decoded));
  if (!store) notFound();
  const t = thanksWords(store.language);
  const locale = LANGUAGES[store.language].locale;
  const lang = locale;
  const money = (cents: number, currency: string) => formatMoney(cents, currency, locale);
  const longDate = (seconds: number) =>
    new Date(seconds * 1000).toLocaleDateString(locale, { month: "long", day: "numeric", year: "numeric", timeZone: "UTC" });
  const o = ordersWords(store.language);
  const dw = discordWords(store.language);

  const query = await searchParams;
  // Paid with PayPal (lib/paypal-sales.ts): a page of its own.
  if (typeof query.paypal === "string" && query.paypal) return <PayPalThanks store={store} order={query.paypal.slice(0, 40)} />;
  const sessionId =
    typeof query.session_id === "string" ? query.session_id : undefined;
  // Each opening with an order in it asks the creator's Stripe account, so
  // one connection gets 60 in ten minutes per store: far more than a buyer
  // reloading, sharing and coming back ever makes, and short of a script
  // spending the creator's allowance with Stripe on made-up order numbers.
  // A count that could not be read is not known (rule 24): never "too many", and never the error page after a payment
  // (PF1, Claude 2 on #3068): the page says it could not check this order just now.
  const allowed = sessionId
    ? await withinStore("thanks-view", `${clientAddress({ headers: await headers() })}|${store.handle}`, VIEWS_PER_TEN_MINUTES, 600, store, "buyer").catch(unknownLimit)
    : true;
  const order: Order | { state: "slow" } = allowed === "unknown" ? { state: "error" } : allowed ? await readOrder(store, sessionId) : { state: "slow" };

  // A member moved from another platform kept their membership: the studio's count says so (lib/move-members.ts).
  if (order.state === "paid" && order.product.recurring && (order.record.metadata as Record<string, string> | null)?.moved === "yes") {
    const paidBy = (order.record.customer_details as { email?: unknown } | null)?.email;
    if (typeof paidBy === "string") after(() => noteKept(store, paidBy, order.product.id).catch((error) => console.error("noting a kept membership failed", error)));
  }

  // A package of calls (lib/call-packages.ts): written down once, with the
  // link that books its sessions, shown here and emailed.
  const packageMeta = order.state === "paid" ? ((order.record.metadata ?? {}) as Record<string, string>) : {};
  if (order.state === "paid" && packageMeta.kind === "package" && sessionId) {
    const bought = await recordPackage({ store, session: order.record as Parameters<typeof recordPackage>[0]["session"], product: order.product, base: storeBase(store), from: fromStore(store) }).catch(() => null);
    const record = order.record as SaleRecord;
    after(() => noteSale(store, record).catch((error) => console.error("telling about a sale failed", error)));
    await noteSession(store, order.record as Parameters<typeof noteSession>[1]).catch((error) => console.error("noting an affiliate sale failed", error));
    const book = bought ? `/@${store.handle}/book/${order.product.id}?pkg=${bought.token}` : null;
    return (
      <div lang={LANGUAGES[store.language].locale} className={`st-page st-theme-${store.look.theme} relative min-h-screen overflow-hidden`} style={lookStyle(store.look) as React.CSSProperties}>
        <main id="content" className="relative mx-auto max-w-xl px-4 py-16">
          <div className="st-card p-7 sm:p-10">
            {order.amount > 0 ? <PaymentReceived label={t.paymentReceived} /> : <p className="st-price text-sm">{t.paid}</p>}
            <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{t.sessionsReady(Number(bought?.total ?? packageMeta.sessions))}</h1>
            <p className="st-muted mt-4 text-lg">
              {t.youBought}
              <strong style={{ color: "var(--st-text)" }}>{order.product.title}</strong>
              {t.packageBought(Number(bought?.total ?? packageMeta.sessions), store.name, money(order.amount, order.currency))}
            </p>
            {bought?.until ? (
              <p className="st-muted mt-3">{t.bookBy(longDate(bought.until))}</p>
            ) : null}
            {book ? (
              // A full page load, not Next's client move: the link names the package's token,
              // and this page's ad scripts would count a history change as a view of it.
              <a href={book} className="btn st-btn btn-lg mt-7">{t.bookFirst}</a>
            ) : (
              <p className="st-note mt-6 text-sm">{t.noBookingLink}</p>
            )}
            <p className="st-muted mt-5 text-sm">{t.packageSameLink(order.email ?? t.theAddressYouPaidWith)}</p>
            <StoreTracking
              store={store}
              event={{ type: "purchase", id: adEventId(sessionId), relay: adEventRelay(sessionId, store.handle), value: toMajor(order.amount, order.currency), currency: order.currency, productId: order.product.id, title: order.product.title }}
            />
          </div>
        </main>
      </div>
    );
  }

  // A pre-order: nothing is handed over here. The sale is counted as any
  // other, its receipt is sent once, and the day the product comes out it is
  // handed over and emailed (lib/preorders.ts). This page says when.
  if (order.state === "paid" && order.preorder && sessionId) {
    const record = order.record as SaleRecord;
    after(() => noteSale(store, record).catch((error) => console.error("telling about a sale failed", error)));
    if (order.record.metadata) {
      await noteSession(store, order.record as Parameters<typeof noteSession>[1]).catch((error) =>
        console.error("noting an affiliate sale failed", error),
      );
    }
    if (order.news && order.email && store.listId) {
      await upsertContact(store.listId, order.email, {
        agreed: true,
        explicit: true,
        at: new Date(order.created * 1000).toISOString(),
        source: "buyer",
      }, orderRoom(store)).catch((error) => console.error("adding a buyer to a list failed", error));
    }
    if (canConfirm(store)) {
      after(() => confirmPurchase(store, sessionId).catch((error) => console.error("confirming a pre-order failed", error)));
    }
    const coming = await soonOne(store, order.product.id).catch(() => ({ soon: true, day: null }));
    const p = preorderWords(store.language);
    const day = coming.day ? longDate(Date.parse(`${coming.day}T00:00:00Z`) / 1000) : null;
    return (
      <div lang={LANGUAGES[store.language].locale} className={`st-page st-theme-${store.look.theme} relative min-h-screen overflow-hidden`} style={lookStyle(store.look) as React.CSSProperties}>
        <main id="content" className="relative mx-auto max-w-xl px-4 py-16">
          <div className="st-card p-7 sm:p-10">
            {order.amount > 0 ? <PaymentReceived label={t.paymentReceived} /> : <p className="st-price text-sm">{t.paid}</p>}
            <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{p.thanksTitle}</h1>
            <p className="st-muted mt-4 text-lg">{p.thanksBought(order.product.title, store.name, money(order.amount, order.currency))}</p>
            <p className="mt-4">
              {!coming.soon ? p.thanksOut : day ? (order.email ? p.thanksWhen(day, order.email) : p.thanksWhenAddress(day)) : p.receiptLater}
            </p>
            <p className="st-muted mt-4 text-sm">{p.refund(store.name)}</p>
            {order.email ? <p className="st-muted mt-4 text-sm">{t.receiptTo(order.email)}</p> : null}
            <div className="mt-8">
              <a href={`/@${store.handle}`} className="st-footer-link inline-flex min-h-11 items-center text-sm font-semibold">
                {t.backTo(store.name)}
              </a>
              <StoreTracking
                store={store}
                event={{
                  type: "purchase",
                  id: adEventId(sessionId),
                  relay: adEventRelay(sessionId, store.handle),
                  value: toMajor(order.amount, order.currency),
                  currency: order.currency,
                  productId: order.product.id,
                  title: order.product.title,
                }}
              />
            </div>
          </div>
        </main>
      </div>
    );
  }

  // Bought for somebody else: nothing is handed over here. The sale is
  // counted as any other, the gift goes to its recipient (lib/gifts.ts,
  // through the confirmation, once), and this page says where it went.
  if (order.state === "paid" && order.gift && sessionId) {
    const gift = await readGift(order.gift);
    const record = order.record as SaleRecord;
    after(() => noteSale(store, record).catch((error) => console.error("telling about a sale failed", error)));
    if (order.product.stock !== null) {
      await confirmStock(store, order.product, sessionId).catch((error) => console.error("confirming stock failed", error));
    }
    if (order.record.metadata) {
      await noteSession(store, order.record as Parameters<typeof noteSession>[1]).catch((error) =>
        console.error("noting an affiliate sale failed", error),
      );
    }
    if (order.news && order.email && store.listId) {
      await upsertContact(store.listId, order.email, {
        agreed: true,
        explicit: true,
        at: new Date(order.created * 1000).toISOString(),
        source: "buyer",
      }, orderRoom(store)).catch((error) => console.error("adding a buyer to a list failed", error));
    }
    if (canConfirm(store)) {
      after(() => confirmPurchase(store, sessionId).catch((error) => console.error("delivering a gift failed", error)));
    }
    return (
      <div lang={LANGUAGES[store.language].locale} className={`st-page st-theme-${store.look.theme} relative min-h-screen overflow-hidden`} style={lookStyle(store.look) as React.CSSProperties}>
        <main id="content" className="relative mx-auto max-w-xl px-4 py-16">
          <div className="st-card p-7 sm:p-10">
            {order.amount > 0 ? <PaymentReceived label={t.paymentReceived} /> : <p className="st-price text-sm">{t.paid}</p>}
            <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{t.giftOnWay}</h1>
            <p className="st-muted mt-4 text-lg">
              {t.youBought}
              <strong style={{ color: "var(--st-text)" }}>{order.option ? `${order.product.title} (${order.option.label})` : order.product.title}</strong>
              {gift ? t.giftBoughtFor(store.name, money(order.amount, order.currency), gift.to) : t.giftBought(store.name, money(order.amount, order.currency))}
            </p>
            <p className="st-muted mt-4">
              {isHouseStore(store)
                ? t.giftDemo
                : gift
                ? t.giftEmailing(gift.to, gift.from ?? "", Boolean(gift.message))
                : t.giftToAddress}
            </p>
            {order.email ? <p className="st-muted mt-4 text-sm">{t.receiptTo(order.email)}</p> : null}
            <div className="mt-8">
              <a href={`/@${store.handle}`} className="st-footer-link inline-flex min-h-11 items-center text-sm font-semibold">
                {t.backTo(store.name)}
              </a>
              <StoreTracking
                store={store}
                event={{
                  type: "purchase",
                  id: adEventId(sessionId),
                  relay: adEventRelay(sessionId, store.handle),
                  value: toMajor(order.amount, order.currency),
                  currency: order.currency,
                  productId: order.product.id,
                  title: order.product.title,
                }}
              />
            </div>
          </div>
        </main>
      </div>
    );
  }

  // Bought for several people: nothing is handed over here either. The sale
  // is counted as any other, and this page shows the one link that hands out
  // the places (lib/group-buy.ts). It is marked as paid before the link is
  // shown, so the link works the moment it is passed on.
  if (order.state === "paid" && order.group && sessionId) {
    const record = order.record as SaleRecord;
    after(() => noteSale(store, record).catch((error) => console.error("telling about a sale failed", error)));
    if (order.record.metadata) {
      await noteSession(store, order.record as Parameters<typeof noteSession>[1]).catch((error) =>
        console.error("noting an affiliate sale failed", error),
      );
    }
    if (order.news && order.email && store.listId) {
      await upsertContact(store.listId, order.email, {
        agreed: true,
        explicit: true,
        at: new Date(order.created * 1000).toISOString(),
        source: "buyer",
      }, orderRoom(store)).catch((error) => console.error("adding a buyer to a list failed", error));
    }
    if (canConfirm(store)) {
      await confirmPurchase(store, sessionId).catch((error) => console.error("opening the places of a purchase failed", error));
    }
    const group = await readGroup(order.group).catch(() => null);
    const ready = Boolean(group?.paid && !group.revoked);
    return (
      <div lang={LANGUAGES[store.language].locale} className={`st-page st-theme-${store.look.theme} relative min-h-screen overflow-hidden`} style={lookStyle(store.look) as React.CSSProperties}>
        <main id="content" className="relative mx-auto max-w-xl px-4 py-16">
          <div className="st-card p-7 sm:p-10">
            {order.amount > 0 ? <PaymentReceived label={t.paymentReceived} /> : <p className="st-price text-sm">{t.paid}</p>}
            <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">
              {group ? t.placesReadyCount(group.people) : t.placesReady}
            </h1>
            <p className="st-muted mt-4 text-lg">
              {t.youBought}
              <strong style={{ color: "var(--st-text)" }}>{order.option ? `${order.product.title} (${order.option.label})` : order.product.title}</strong>
              {group ? t.groupBoughtFor(store.name, peopleWords(group.people, store.language), money(order.amount, order.currency)) : t.groupBought(store.name, money(order.amount, order.currency))}
            </p>
            {group && ready ? (
              <>
                <GroupLinkBox link={groupLink(storeBase(store), group.id)} words={groupLinkBoxWords(store.language)} />
                <p className="st-muted mt-5">
                  {t.groupSend(order.product.title)}
                </p>
                <p className="st-muted mt-3">
                  {t.groupTakeOne(group.people)}
                </p>
              </>
            ) : isHouseStore(store) ? (
              <p className="st-note mt-6 text-sm">{t.groupDemo}</p>
            ) : (
              <p className="st-note mt-6 text-sm">{t.noGroupLink}</p>
            )}
            {order.email && !isHouseStore(store) ? <p className="st-muted mt-5 text-sm">{t.groupReceipt(order.email)}</p> : null}
            <div className="mt-8">
              <a href={`/@${store.handle}`} className="st-footer-link inline-flex min-h-11 items-center text-sm font-semibold">
                {t.backTo(store.name)}
              </a>
              <StoreTracking
                store={store}
                event={{
                  type: "purchase",
                  id: adEventId(sessionId),
                  relay: adEventRelay(sessionId, store.handle),
                  value: toMajor(order.amount, order.currency),
                  currency: order.currency,
                  productId: order.product.id,
                  title: order.product.title,
                }}
              />
            </div>
          </div>
        </main>
      </div>
    );
  }

  // A paid call: the time is written down and the two emails go out, once,
  // however many times this page is opened. Confirmed before its link is
  // read, because confirming is what makes a Google Meet or Zoom meeting for
  // it (lib/meet-links.ts), and this page shows that meeting's link.
  // In person: what is left to pay there and a code taken off the whole price, read from the sale
  // (lib/call-deposit.ts); undefined when it could not be read, so the confirmation tries again.
  // The cancellation deadline promised when paying is read with it, from the same sale, for every paid call: a
  // deadline the creator turned off after the sale is still the promise the buyer paid under.
  const sale =
    sessionId && order.state === "paid" && order.call
      ? await paidCall(store, sessionId).then((call) => call, () => undefined)
      : null;
  const due: DueInPerson | null | undefined = sale === undefined ? undefined : sale?.due ?? null;
  const cancel: CancelPromise | null | undefined = sale === undefined ? undefined : sale?.cancel ?? null;
  if (sessionId && order.state === "paid" && order.call && order.product.call) {
    await confirmBooking({
      store,
      product: { ...order.product, call: order.product.call },
      session: sessionId,
      start: order.call.start,
      end: order.call.end,
      buyerEmail: order.email,
      buyerTz: order.call.buyerTz,
      moves: order.call.moves,
      answers: order.answers,
      amountCents: order.amount,
      currency: order.record.currency,
      lead: order.call.lead,
      pi: order.call.pi,
      // A session from a package is written down with it (lib/call-packages.ts).
      fromPackage: packageOf(order.record.metadata),
      due,
      cancel,
      origin: SITE_URL,
    }).catch((error) => console.error("confirming a booking failed", error));
  }
  const booked =
    order.state === "paid" && order.call && order.product.call
      ? {
          ...order.call,
          setup: order.product.call,
          // In person (lib/call-place.ts): no link, not even a room kept from when it was online.
          room:
            sessionId && !order.product.call.place
              ? await roomOf(store.callsId, {
                  product: order.product.id,
                  setup: order.product.call,
                  session: sessionId,
                  start: order.call.start,
                  end: order.call.end,
                })
              : null,
          minutes: Math.round((order.call.end - order.call.start) / 60_000),
        }
      : null;

  // A payment plan, or a membership with a set number of payments, is given
  // its end the moment its buyer is back; the daily job does the same for
  // anyone who never came back.
  if (order.state === "paid" && sessionId && (order.plan || order.endsAfter > 0) && store.stripeAccountId) {
    await finishPlan(store.stripeAccountId, sessionId).catch((error) => console.error("finishing a plan failed", error));
  }

  // What a bundle bought or ticked at checkout hands over, each product as if
  // bought on its own (lib/bundles.ts).
  const bundled: Listing[] =
    order.state === "paid" ? [...(order.items?.items ?? []), ...order.bumps.flatMap((added) => added.items?.items ?? [])] : [];

  // A course is written down as bought, so the student list and the emails
  // about modules opening know about this student from today — a course in
  // a bundle, or anywhere in a cart, as much as one bought on its own (lib/order-courses.ts).
  if (order.state === "paid" && order.email) {
    for (const course of orderCourses(order)) {
      await recordEnrollment(store, order.email, course.id, order.created).catch((error) =>
        console.error("recording a course purchase failed", error),
      );
    }
  }

  // A buyer who ticked the box joins the creator's list, what they bought is
  // noted against them, and any sequence that starts with joining or with
  // one of these products starts for them — once per checkout, whichever of
  // this page and the five-minute job gets there first (lib/buyer-list.ts).
  // The store goes in the buyer's library of everything they bought here (lib/buyer-library.ts).
  // Never the demo store's, whose checkout takes any address (lib/house-store.ts).
  if (order.state === "paid" && order.email && !order.gift && !order.group && !isHouseStore(store)) {
    // A store made before stores had ids is given its own now.
    const sid = store.sid || (await ensureStoreId(storeRef(store)).catch(() => null))?.sid || "";
    await rememberBuyers(sid, [order.email]);
  }
  if (order.state === "paid" && order.email && store.listId) {
    await listOrder(store, {
      sessionId: order.reference,
      email: order.email,
      news: order.news,
      clicks: order.clicks,
      created: order.created,
      products: [order.product, ...order.bumps.map((added) => added.product), ...bundled].map((p) => ({ id: p.id, title: p.title })),
    });
  }

  // The buyer's confirmation email, sent once whichever of this page and the
  // five-minute job gets there first (lib/purchase-email.ts). After the page
  // is on its way, so it never waits on the sender. A booked call has its own.
  const confirming =
    order.state === "paid" &&
    !booked &&
    canConfirm(store) &&
    Boolean(order.email) &&
    // How old the order is, from what readOrder already worked out.
    DOWNLOAD_WINDOW_SECONDS - order.secondsLeft <= CONFIRM_WITHIN_SECONDS;
  if (confirming && sessionId) {
    after(() =>
      confirmPurchase(store, sessionId).catch((error) => console.error("sending a purchase confirmation failed", error)),
    );
  }

  // The creator's phone and email platform hear of the sale, once, after the
  // page is on its way (lib/sale-events.ts); the five-minute job does the
  // same for a buyer who never comes back here.
  if (order.state === "paid") {
    const record = order.record as SaleRecord;
    after(() => noteSale(store, record).catch((error) => console.error("telling about a sale failed", error)));
  }

  // A limited product's unit becomes a sale the moment its buyer is back.
  if (order.state === "paid" && sessionId && order.product.stock !== null) {
    await confirmStock(store, order.product, sessionId).catch((error) => console.error("confirming stock failed", error));
  }
  // So does each limited product of a cart after its first (lib/stock.ts; 513 [PF1], unit 3). A box at checkout never offers a limited one.
  if (order.state === "paid" && sessionId && order.bumps.some((added) => added.product.stock !== null)) {
    await confirmCartStock(store, order.bumps.map((added) => added.product), sessionId).catch((error) => console.error("confirming a cart's stock failed", error));
  }

  // A sale through an affiliate's link is written down for them, once,
  // with what was paid before tax (the five-minute job does the same for a
  // buyer who never comes back here).
  if (order.state === "paid" && order.record.metadata) {
    await noteSession(store, order.record as Parameters<typeof noteSession>[1]).catch((error) =>
      console.error("noting an affiliate sale failed", error),
    );
  }

  // The offers after paying: any still waiting on an answer are settled
  // first — the bank asked the buyer to confirm one, or Stripe's reply was
  // lost — then the one the buyer is at is shown only to the browser that
  // paid, within the hour, and only after an order paid in one go with a
  // card it can be charged to.
  if (order.state === "paid" && sessionId) await settleUpsells(store, sessionId);
  const upsellSecret = (await cookies()).get(UPSELL_COOKIE)?.value;
  const funnel =
    order.state === "paid" && sessionId
      ? await funnelView({
          store,
          session: sessionId,
          product: order.product,
          // What a bundle held is owned too: it is never offered again.
          alsoOwned: [...order.bumps.map((added) => added.product.id), ...bundled.map((p) => p.id)],
          // Paid in one go, in the store's currency, with a method a one-click
          // charge can reach again (a saved card, Apple Pay, Google Pay):
          // anything else — Klarna, iDEAL and the like — skips the offers.
          eligible: order.amount > 0 && !order.plan && order.reusable && order.currency === store.currency,
          created: order.created,
          secret: upsellSecret,
          upsellKey: order.upsellKey,
          // Paid for from the cart: the offers of the product its checkout
          // named, passing over what the buyer already has (lib/cart-offers.ts).
          cart: (order.record.metadata as Record<string, string> | null)?.cart === "yes"
            ? { offerFrom: cartOfferFrom(order.record.metadata as Record<string, string> | null), email: order.email }
            : undefined,
          // The EU VAT gate's evidence (lib/upsell.ts, offerGate): this request's IP country, which refuses an EU or UK
          // place, and the order's two items, its billing country and its card's, read here only to decide whether the
          // offer is drawn; never shown or kept.
          evidence: {
            headers: await headers(),
            billing: (order.record.customer_details as { address?: { country?: unknown } } | null)?.address?.country,
            card: cardCountryOf(order.record.payment_intent),
          },
        })
      : null;
  // A store switched off after a report (lib/takedown.ts) sells nothing: no offer after paying, no next step of a funnel,
  // no Renew, no affiliate link and no review (its review page is closed then); what was bought stays.
  const offer = store.suspended ? null : funnel?.offer ?? null;

  // A purchase that opens the creator's community says so, with the way in —
  // counting what was ticked at checkout and what was added after paying, as
  // the community's own door does (lib/community-access.ts).
  const community =
    order.state === "paid" && store.community?.on
      ? await readConfig(store.community.id).catch(() => null)
      : null;
  const opensCommunity =
    order.state === "paid" && community !== null && order.membership !== "ended" &&
    [
      order.product.id,
      ...order.bumps.map((added) => added.product.id),
      ...bundled.map((p) => p.id),
      ...(funnel?.taken ?? []).flatMap((added) => [added.product.id, ...(added.items?.items ?? []).map((p) => p.id)]),
    ].some(
      (id) => community.access.includes(id),
    );

  // A purchase that gives roles in the creator's Discord server says so, with
  // the way in (lib/discord-rules.ts); which roles is read again on the way back.
  const discordProducts =
    order.state === "paid" && order.membership !== "ended" && !order.gift && !order.group && isDiscordConfigured()
      ? await discordFor(store).catch(() => null)
      : null;
  const opensDiscord = Boolean(
    discordProducts &&
      [
        order.state === "paid" ? order.product.id : "",
        ...(order.state === "paid" ? order.bumps.map((added) => added.product.id) : []),
        ...bundled.map((p) => p.id),
        ...(funnel?.taken ?? []).flatMap((added) => [added.product.id, ...(added.items?.items ?? []).map((p) => p.id)]),
      ].some((id) => discordProducts.has(id)),
  );

  // A membership that has ended hands nothing over, here or anywhere else.
  const ended = order.state === "paid" && order.membership === "ended";
  // The creator's own note after paying, read only for a product that has one (lib/thanks-note.ts).
  const thanksNote = order.state === "paid" && order.product.note ? await readThanksNote(store.statsId, order.product.id).catch(() => null) : null;
  // How often a membership charges as it was bought, read from the order: a monthly one may have been paid yearly
  // (lib/yearly-price.ts), and one charged every few months is said so, "every 3 months" (609 [WP8]), even if the
  // product changed while the checkout was open.
  const paidAs = order.state === "paid" && order.product.recurring ? paidEveryOf((order.record.metadata ?? {}) as Record<string, string>, order.product.recurring) : null;
  const paidPhrase = paidAs ? everyPhrase(store, paidAs.interval, paidAs.count) : speech(store).w.every("month");
  // How often a membership charges as it was bought: a monthly one may have been paid yearly (lib/yearly-price.ts).
  const paidEvery = order.state === "paid" && order.product.recurring ? (((order.record.metadata ?? {}) as Record<string, string>).every === "year" ? "year" : order.product.recurring.interval) : "month";
  // The first charge after a free trial or a move, as the checkout made it: the year's price when paid yearly.
  const firstCents = order.state === "paid" && order.product.recurring ? firstChargeCents(order.product, order.option, paidEvery, store.tiers) : null;
  // A membership's introductory price, as its checkout carried it (lib/intro-price.ts).
  const introPaid = order.state === "paid" && order.product.recurring ? introOf((order.record.metadata ?? {}) as Record<string, string>) : null;
  // A membership whose discount came off its first charge, said as the confirmation email says it, never "$10 a month"
  // when only the first charge was $10 (rule 27; lib/purchase-email.ts, firstChargeSaid); "unread" names no price.
  const firstChargeLine = order.state === "paid" && order.product.recurring && !introPaid ? firstChargeSaid(store, order.record as SessionRecord, order.product) : null;
  // A paid call's amounts in person, only in the currency Stripe charged, read exactly (lib/calls.ts, chargedIn).
  const dueIn = order.state === "paid" ? chargedIn(order.record.currency) : null;

  // Each license key this order earns: given here if the five-minute job
  // that sends the confirmation has not given it already. A sale only ever
  // gets one key, however many times this page is opened.
  const keyOf = async (product: Listing, reference: string): Promise<SaleKey | null | "error"> => {
    if (order.state !== "paid" || ended || !activeKeys(product)) return null;
    try {
      return await keyForSale(store, product, reference, order.email ?? "");
    } catch (error) {
      console.error("giving a license key failed", error);
      return "error";
    }
  };
  const [mainKey, ...otherKeys] =
    order.state === "paid"
      ? await Promise.all([
          keyOf(order.product, order.reference),
          ...order.bumps.map((added) => keyOf(added.product, order.reference)),
          ...(funnel?.taken ?? []).map((added) => keyOf(added.product, added.reference)),
        ])
      : [null];
  // The keys of what was ticked at checkout, in the order of the boxes, then those of the offers taken after.
  const bumpKeys = order.state === "paid" ? otherKeys.slice(0, order.bumps.length) : [];
  const takenKeys = order.state === "paid" ? otherKeys.slice(order.bumps.length) : [];
  const upsellKey = takenKeys.some((found) => found !== null);
  // The key of each product of a bundle, each its own, under the order (or
  // the offer's own payment) that paid for it.
  const bundleKeys = new Map<string, SaleKey | null | "error">();
  if (order.state === "paid") {
    const wanted = [
      ...(order.items?.items ?? []).map((p) => ({ scope: "main", product: p, reference: order.reference })),
      ...order.bumps.flatMap((added) => (added.items?.items ?? []).map((p) => ({ scope: added.key, product: p, reference: order.reference }))),
      ...(funnel?.taken ?? []).flatMap((added) =>
        (added.items?.items ?? []).map((p) => ({ scope: added.reference, product: p, reference: added.reference })),
      ),
    ];
    const found = await Promise.all(wanted.map((w) => keyOf(w.product, w.reference)));
    wanted.forEach((w, i) => bundleKeys.set(`${w.scope}|${w.product.id}`, found[i]));
  }
  const keyBox = (found: SaleKey | null | "error", title?: string) =>
    found === null ? null : (
      <LicenceKeyBox
        title={title}
        storeName={store.name}
        value={found !== "error" && found.state === "issued" ? found.key : null}
        revoked={found !== "error" && found.state === "issued" && found.revoked}
        waiting={found !== "error" && found.state === "waiting"}
        words={licenceKeyBoxWords(store.language, store.name, title)}
      />
    );

  // What this order can be reviewed for, from right here: what was paid
  // for, by this checkout, with money (lib/review-proof.ts has the rule the
  // form is checked against again when it is sent).
  const toReview =
    order.state === "paid" && sessionId && !booked && !ended && order.amount > 0 && order.email && takesReviews(store) && !store.suspended
      ? [order.product, ...order.bumps.map((added) => added.product), ...bundled]
          .filter(reviewable)
          .filter((p, i, all) => all.findIndex((q) => q.id === p.id) === i)
      : [];
  // A review of theirs that could not be read is unknown (CX-123 rule 24, inventory R24 item 13): the section says so
  // instead of a blank form that would post over the review they already wrote.
  const reviewed = new Map<string, Review | null | "unknown">();
  if (toReview.length && store.statsId && order.state === "paid" && order.email) {
    const statsId = store.statsId;
    const email = order.email;
    await Promise.all(
      toReview.map(async (p) => {
        reviewed.set(p.id, await readReview(statsId, p.id, reviewId(statsId, p.id, email)).catch(() => "unknown" as const));
      }),
    );
  }
  const reviewedKnown = (id: string): Review | null => {
    const review = reviewed.get(id);
    return review === "unknown" ? null : (review ?? null);
  };
  const giving = givingWords(store.language);
  const reviewStatus = typeof query.review === "string" && REVIEW_NOTICES[query.review] ? query.review : "";
  const reviewProduct = typeof query.product === "string" ? query.product : "";

  // One bundle's products, each with its own download, link or course, and key.
  const contents = (items: BundleContents | null | undefined, scope: string, download: (id: string) => string, heading?: string) =>
    items && order.state === "paid" ? (
      <BundleDelivery
        storeName={store.name}
        missing={items.missing}
        heading={heading}
        words={{
          openCourse: o.openCourse,
          startCourse: o.startCourse,
          openIt: o.openIt,
          keptOn: o.keptOn("{host}", "{link}"),
          downloadIt: o.downloadIt,
          nothingAttached: o.nothingAttached(store.name),
          missing: items.missing > 0 ? o.bundleMissing(items.missing, store.name) : null,
        }}
        lines={items.items.map((p) => ({
          product: p,
          download: p.file && p.options.length === 0 ? download(p.id) : null,
          course: p.course
            ? { action: "/api/store/course/start", fields: { handle: store.handle, session_id: sessionId ?? "", product: p.id } }
            : null,
          keyBox: keyBox(bundleKeys.get(`${scope}|${p.id}`) ?? null, p.title),
        }))}
      />
    ) : null;
  const downloadAt = (extra: Record<string, string>) => (id: string) =>
    `/api/store/download?${new URLSearchParams({ handle: store.handle, session_id: sessionId ?? "", ...extra, pid: id })}`;

  // An unpaid checkout is said "not charged" only with proof in the session (648 [WG8], lib/checkout-return.ts).
  const notice = order.state !== "paid" ? t.notices[order.state === "unpaid" ? unpaidNotice(order.proof) : order.state] : null;
  // Asked once a paid order is shown, unless the creator switched it off.
  const askHeard = order.state === "paid" && Boolean(sessionId) && !booked && !(await heardOff(store.handle).catch(() => true));
  const upsellAnswer = typeof query.upsell === "string" && Object.hasOwn(UPSELL_NOTES, query.upsell) ? UPSELL_NOTES[query.upsell] : null;
  const upsellNote =
    order.state === "paid" && upsellAnswer && (upsellAnswer.always || (!funnel?.taken.length && !funnel?.notes.length))
      ? t.upsellNotes[query.upsell as string]
      : null;
  const hours = order.state === "paid" ? Math.floor(order.secondsLeft / 3600) : 0;

  // Bought from a step of a funnel of pages (lib/page-funnel.ts): once what was
  // bought is handed over and every offer after paying is answered, the way on
  // to the next step. The purchase is counted for that step, once per person.
  const funnelMarkPaid = order.state === "paid" && sessionId && !ended ? funnelMark(((order.record.metadata ?? {}) as Record<string, string>).funnel) : "";
  const funnelHereNow = funnelMarkPaid && order.state === "paid" ? await funnelHere(store, funnelMarkPaid, "product", order.product.id).catch(() => null) : null;
  if (funnelHereNow && store.statsId) {
    const asker = { cookies: await cookies(), headers: await headers() };
    const statsId = store.statsId;
    after(async () => {
      if (await isStorePeople(asker, store)) return;
      await countFunnelDone(statsId, funnelHereNow.funnel, funnelHereNow.index, funnelVisitor(statsId, funnelHereNow.funnel.id, clientAddress(asker), asker.headers.get("user-agent") ?? ""));
    });
  }
  const funnelNext = funnelHereNow?.next && !offer && !store.suspended ? funnelHereNow.next : null;

  // Bought through the checkout script on one of the creator's own sites
  // (lib/embed-sites.ts): the way back there, with the mark that lets the
  // script on that page say a purchase was made, and the order's id, which is
  // the sale.completed webhook's. Only to a site still on the store's list.
  const embedMeta = order.state === "paid" ? (((order.record.metadata ?? {}) as Record<string, string>).embed_site ?? "") : "";
  const embedTo = embedMeta ? listedReturn(store.embedSites, embedMeta) ?? listedSite(store.embedSites, embedMeta) : null;
  const embedBack =
    embedTo && order.state === "paid" && sessionId && store.statsId && !offer
      ? purchaseReturn(embedTo.includes("/", 8) ? embedTo : `${embedTo}/`, order.product.id, eventIdFor(store.statsId, "sale.completed", sessionId))
      : null;

  return (
    <div
      lang={lang}
      className={`st-page st-theme-${store.look.theme} relative min-h-screen overflow-hidden`}
      style={lookStyle(store.look) as React.CSSProperties}
    >
      <main id="content" className="relative mx-auto max-w-xl px-4 py-16">
        <div className="st-card p-7 sm:p-10">
          {order.state === "paid" ? (
            <>
              {/* A payment Stripe confirmed, of an amount, gets the drawn mark (654 [WG14]); a trial, a moved membership or
                  a free order keeps its words, since no payment was received. */}
              {!(order.product.recurring && (order.firstChargeAt > 0 || order.trialDays > 0)) && order.amount > 0 ? (
                <PaymentReceived label={t.paymentReceived} />
              ) : (
                <p className="st-price text-sm">
                  {order.product.recurring && order.firstChargeAt > 0 ? t.movedStarted : order.product.recurring && order.trialDays > 0 ? t.trialStarted : t.paid}
                </p>
              )}
              <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">
                {booked ? t.youAreBooked : t.thankYou}
              </h1>
              <p className="st-muted mt-4 text-lg">
                {order.product.recurring
                  ? order.trialDays > 0 && !order.firstChargeAt
                    ? t.startedTrialOf
                    : t.subscribedTo
                  : booked
                    ? t.youBooked
                    : t.youBought}
                <strong style={{ color: "var(--st-text)" }}>
                  {order.option
                    ? `${order.product.title} (${order.option.label})`
                    : order.product.title}
                </strong>
                {order.bumps.map((added, at) => (
                  <span key={added.key}>
                    {at === order.bumps.length - 1 ? (order.bumps.length > 1 ? t.andMany : t.andTwo) : t.listComma}
                    <strong style={{ color: "var(--st-text)" }}>{added.product.title}</strong>
                  </span>
                ))}
                {t.fromStore(store.name)}
                {order.product.recurring && (order.trialDays > 0 || order.firstChargeAt > 0)
                  ? t.nothingChargedToday
                  : booked && order.record.metadata && (order.record.metadata as Record<string, string>).package
                    ? t.oneSessionOfPackage
                  : firstChargeLine !== null ? "" : t.forPrice(
                      order.product.recurring
                        ? introPaid
                          ? speech(store).w.introThen(
                              money(introPaid.cents, order.currency),
                              introPaid.count,
                              order.product.recurring.interval,
                              t.priceEvery(money(introPaid.regular, order.currency), paidPhrase),
                            )
                          : t.priceEvery(money(order.amount, order.currency), paidPhrase)
                        : order.plan
                          ? t.priceToday(money(order.amount, order.currency))
                          : money(order.amount, order.currency),
                    )}
                {t.sentenceEnd}
              </p>
              {order.product.recurring && order.firstChargeAt > 0 && !ended && firstCents !== null ? (
                <p
                  className="mt-3 rounded-2xl px-4 py-3 text-sm"
                  style={{ background: "var(--st-accent-soft)", color: "var(--st-text)" }}
                >
                  {t.movedNote(
                    money(firstCents, order.currency),
                    store.tax.enabled && !store.tax.included,
                    longDate(order.firstChargeAt),
                  )}
                </p>
              ) : order.product.recurring && order.trialDays > 0 && !ended && firstCents !== null ? (
                <p
                  className="mt-3 rounded-2xl px-4 py-3 text-sm"
                  style={{ background: "var(--st-accent-soft)", color: "var(--st-text)" }}
                >
                  {t.trialNote(
                    money(firstCents, order.currency),
                    store.tax.enabled && !store.tax.included,
                    order.trialDays,
                    longDate(order.created + order.trialDays * 86400),
                  )}
                </p>
              ) : null}
              {firstChargeLine && firstChargeLine !== "unread" && !ended ? (
                <p
                  className="mt-3 rounded-2xl px-4 py-3 text-sm"
                  style={{ background: "var(--st-accent-soft)", color: "var(--st-text)" }}
                  data-first-charge=""
                >
                  {firstChargeLine}
                </p>
              ) : null}
              {order.plan ? (
                <p
                  className="mt-3 rounded-2xl px-4 py-3 text-sm"
                  style={{ background: "var(--st-accent-soft)", color: "var(--st-text)" }}
                >
                  {t.planNote(order.plan.payments, order.plan.interval === "week", store.name)}
                </p>
              ) : null}
              {order.product.recurring && !ended ? (
                <p
                  className="mt-3 rounded-2xl px-4 py-3 text-sm"
                  style={{ background: "var(--st-accent-soft)", color: "var(--st-text)" }}
                >
                  {canManage(store) ? (
                    <>
                      {order.endsAfter > 0
                        ? t.renewsForSelf(paidPhrase, order.endsAfter)
                        : t.renewsUntilSelf(paidPhrase)}
                      <Link href={`/@${store.handle}/manage`} className="font-semibold underline underline-offset-4">
                        {t.manageMembership}
                      </Link>
                      {t.withEmailPaid}
                    </>
                  ) : (
                    order.endsAfter > 0
                      ? t.renewsForReply(paidPhrase, order.endsAfter, store.name)
                      : t.renewsUntilReply(paidPhrase, store.name)
                  )}
                </p>
              ) : null}

              {ended ? (
                <div className="st-note mt-7" role="status">
                  <p className="font-bold" style={{ color: "var(--st-text)" }}>{t.endedTitle}</p>
                  <p className="mt-1 text-sm">
                    {store.suspended ? o.endedClosedNote : t.endedBody}
                  </p>
                  {store.suspended ? null : (
                    <Link href={renewPath(store, order.product)} className="btn st-btn mt-4">
                      {t.renew}
                    </Link>
                  )}
                </div>
              ) : booked ? (
                <>
                  <div
                    className="mt-6 rounded-2xl px-5 py-4"
                    style={{ background: "var(--st-accent-soft)", color: "var(--st-text)" }}
                  >
                    <p className="text-lg font-semibold">{readableTime(booked.start, booked.buyerTz, locale)}</p>
                    <p className="mt-1 text-sm">
                      {o.callLength(zoneName(booked.start, booked.buyerTz, locale), booked.minutes)}
                    </p>
                  </div>
                  <div className="mt-6 flex flex-wrap items-center gap-3">
                    {booked.room ? (
                      <a
                        href={booked.room}
                        rel="noopener noreferrer nofollow"
                        target="_blank"
                        className="btn st-btn"
                      >
                        {roomLabel(booked.room, store.language)}
                      <NewTab language={store.language} /></a>
                    ) : null}
                    <a
                      href={`/api/store/ics?handle=${encodeURIComponent(store.handle)}&session_id=${encodeURIComponent(sessionId ?? "")}`}
                      className="btn btn-secondary"
                    >
                      {t.addToCalendar}
                    </a>
                  </div>
                  {/* In person (lib/call-place.ts): where, as text the buyer can copy, and no link. */}
                  {booked.setup.place ? (
                    <p className="mt-5 text-sm" data-call-place="">{bookingWords(store.language).whereAt(placeLine(booked.setup.place))}</p>
                  ) : null}
                  {/* The code and what is left to pay in person, as Stripe's page said before paying (lib/call-deposit.ts). */}
                  {(dueIn ? dueLines(bookingWords(store.language), due ?? null, { currency: dueIn, locale, storeName: store.name }) : []).map((line) => (
                    <p key={line} className="mt-2 text-sm" data-call-due="">{line}</p>
                  ))}
                  {/* The cancellation deadline promised when paying (lib/call-setup.ts, readCancelPromise). */}
                  {cancel ? (
                    <p className="mt-2 text-sm" data-call-cancel="">
                      {cancel.late ? bookingWords(store.language).cancelTooLate(cancel.hours, store.name) : bookingWords(store.language).cancelPolicy(cancel.hours, store.name)}
                    </p>
                  ) : null}
                  {isHouseStore(store) && booked.room ? (
                    // The demo writes to nobody, so it promises no email (lib/house-store.ts).
                    <p className="st-muted mt-5 text-sm">{DEMO_BOOKED_NOTE}</p>
                  ) : booked.setup.place && !order.email ? null : (
                    <p className="st-muted mt-5 text-sm">
                      {booked.setup.place
                        ? ""
                        : booked.room
                          ? t.joinWithLink
                          : t.willSendLink(store.name)}
                      {isVideoRoom(booked.room) ? ` ${videoRoomNote(store.language)}` : ""}
                      {order.email ? ` ${t.confirmationOnWay(order.email, reminderWords(store, booked.start), store.name)}` : ""}
                    </p>
                  )}
                  {sessionId && canMove(booked.setup, booked.start, booked.moves) ? (
                    <p className="st-muted mt-3 text-sm">
                      {t.needAnotherTime}
                      <a
                        href={moveLink("", store, order.product.id, sessionId)}
                        className="font-semibold underline underline-offset-4"
                        style={{ color: "var(--st-text)" }}
                      >
                        {t.moveBooking}
                      </a>
                      {t.upToBefore(Math.max(booked.setup.noticeHours, 1))}
                    </p>
                  ) : null}
                </>
              ) : order.items ? (
                <>
                  {contents(order.items, "main", downloadAt({ item: "bundle" }), o.whatIsInside)}
                  <p className="st-muted mt-5 text-sm">
                    {t.bundleDownloads(hours, store.name)}
                  </p>
                </>
              ) : order.product.podcast ? (
                <>
                  <form action="/api/store/podcast/open" method="post">
                    <input type="hidden" name="handle" value={store.handle} />
                    <input type="hidden" name="session_id" value={sessionId ?? ""} />
                    <button type="submit" className="btn st-btn btn-lg mt-7">{t.addPodcastApp}</button>
                  </form>
                  <p className="st-muted mt-5 text-sm">
                    {t.podcastFeedNote(store.name, order.email ?? t.theAddressYouPaidWith)}
                  </p>
                </>
              ) : order.product.course ? (
                <>
                  <form action="/api/store/course/start" method="post">
                    <input type="hidden" name="handle" value={store.handle} />
                    <input type="hidden" name="session_id" value={sessionId ?? ""} />
                    <button type="submit" className="btn st-btn btn-lg mt-7">{t.startCourse}</button>
                  </form>
                  <p className="st-muted mt-5 text-sm">
                    {t.courseDeviceNote(store.name, order.email ?? t.theAddressYouPaidWith)}
                  </p>
                </>
              ) : wasShipped(order.record) ? (
                /* A physical product the creator ships (lib/shipping.ts): where it is going, and who sends it. */
                <div className="mt-7 rounded-2xl px-5 py-4 text-sm" style={{ background: "var(--st-accent-soft)", color: "var(--st-text)" }} data-ship-to="">
                  <p className="font-bold">{shippingWords(store.language).goingTo}</p>
                  {(() => {
                    const to = shippingAddressOf(order.record as Record<string, unknown>, speech(store).lang.locale);
                    return to ? (
                      <address className="mt-1 not-italic leading-relaxed">
                        {[to.name, ...to.lines].filter(Boolean).map((line, i) => (
                          <span key={i} className="block">{line}</span>
                        ))}
                      </address>
                    ) : null;
                  })()}
                  <p className="st-muted mt-3">{shippingWords(store.language).shipsBy(store.name)}</p>
                </div>
              ) : order.link ? (
                <>
                  {/* Shown rather than followed. A buyer who has paid should
                      see where they are about to go before they go there, and
                      this address belongs to the creator, not to us. */}
                  <a
                    href={order.link}
                    rel="noopener noreferrer nofollow"
                    target="_blank"
                    className="btn st-btn btn-lg mt-7"
                  >
                    {t.openWhatYouBought}
                  <NewTab language={store.language} /></a>
                  <p className="st-muted mt-5 text-sm">
                    {t.keptOnBy(linkHost(order.link), store.name)}
                    <span className="break-all font-semibold" style={{ color: "var(--st-text)" }}>
                      {order.link}
                    </span>
                  </p>
                </>
              ) : order.file ? (
                <>
                  <a
                    href={`/api/store/download?handle=${encodeURIComponent(
                      store.handle,
                    )}&session_id=${encodeURIComponent(sessionId ?? "")}`}
                    className="btn st-btn btn-lg mt-7"
                  >
                    {t.downloadIt}
                  </a>

                  <p className="st-muted mt-5 text-sm">{t.fileLinkWorks(hours, store.name)}</p>
                </>
              ) : (
                /*
                  Paid, and there is nothing behind it: the creator took the
                  option away between the payment and this page. Saying so,
                  with the address to write to, is the only honest answer —
                  the money reached the creator's own account, so the creator
                  is who can fix it.
                */
                <p className="mt-7 rounded-2xl bg-danger-soft px-4 py-3 text-sm text-ink">
                  <strong>{t.nothingAttachedStrong}</strong> {t.nothingAttachedRest(store.name)}
                </p>
              )}
              {/* A course or podcast bought at one of several prices: the price
                  chosen may include something more, a file or a link, handed over
                  here beside the way in. */}
              {(order.product.course || order.product.podcast) && order.option && (order.file || order.link) ? (
                <div className="mt-6 rounded-2xl px-5 py-4" style={{ border: "1px solid var(--st-line)" }}>
                  <p className="st-label">{t.alsoIn(order.option.label)}</p>
                  {order.link ? (
                    <>
                      <a href={order.link} rel="noopener noreferrer nofollow" target="_blank" className="link mt-1 inline-block font-semibold">
                        {t.openIt}
                      <NewTab language={store.language} /></a>
                      <p className="st-muted mt-1 text-sm">
                        {t.keptOnSave(linkHost(order.link), store.name)}
                        <span className="break-all font-semibold" style={{ color: "var(--st-text)" }}>{order.link}</span>
                      </p>
                    </>
                  ) : (
                    <>
                      <a
                        href={`/api/store/download?handle=${encodeURIComponent(store.handle)}&session_id=${encodeURIComponent(sessionId ?? "")}`}
                        className="link mt-1 inline-block font-semibold"
                      >
                        {t.downloadIt}
                      </a>
                      <p className="st-muted mt-1 text-sm">
                        {t.optionLinkWorks(hours, Boolean(order.product.course))}
                      </p>
                    </>
                  )}
                </div>
              ) : null}
              {/* What is theirs first — the product, what was ticked at checkout and
                  what was added after paying, each with its key — then the way into
                  the community, and only then the next offer. */}
              {keyBox(mainKey, bumpKeys.some(Boolean) || upsellKey ? order.product.title : undefined)}
              {order.bumps.map((added, at) => (
                <div key={added.key} className="mt-6 rounded-2xl px-5 py-4" style={{ border: "1px solid var(--st-line)" }}>
                  <p className="st-label">{t.alsoYours}</p>
                  <p id={`also-${added.key}`} className="mt-1 font-semibold">{added.product.title}</p>
                  {added.items ? (
                    contents(added.items, added.key, downloadAt({ item: added.key }), t.insideIt)
                  ) : added.product.course ? (
                    /* A course anywhere in a cart opens as the first one does (lib/order-courses.ts). */
                    <form action="/api/store/course/start" method="post">
                      <input type="hidden" name="handle" value={store.handle} />
                      <input type="hidden" name="session_id" value={sessionId ?? ""} />
                      <input type="hidden" name="product" value={added.product.id} />
                      {/* Several courses in one cart: each button is told apart by its course's title. */}
                      <button type="submit" className="btn st-btn mt-3" aria-describedby={`also-${added.key}`}>{t.startCourse}</button>
                      {/* How to open it on another device, said once, unless the product bought already said it. */}
                      {!order.product.course && order.bumps.find((other) => other.product.course && !other.items)?.key === added.key ? (
                        <p className="st-muted mt-3 text-sm">{t.courseDeviceNote(store.name, order.email ?? t.theAddressYouPaidWith)}</p>
                      ) : null}
                    </form>
                  ) : wasShipped(order.record) && activeShipping(added.product) ? (
                    /* A second product shipped in a cart's order: it goes to the address shown above (lib/cart-shipping.ts, shippedFirst). */
                    <p className="st-muted mt-2 text-sm">{shippingWords(store.language).alsoShips(store.name)}</p>
                  ) : added.link ? (
                    <>
                      <a
                        href={added.link}
                        rel="noopener noreferrer nofollow"
                        target="_blank"
                        className="btn st-btn mt-3"
                      >
                        {t.openIt}
                      <NewTab language={store.language} /></a>
                      <p className="st-muted mt-3 break-all text-sm">{added.link}</p>
                    </>
                  ) : added.file ? (
                    <a
                      href={`/api/store/download?handle=${encodeURIComponent(store.handle)}&session_id=${encodeURIComponent(
                        sessionId ?? "",
                      )}&item=${added.key}`}
                      className="btn st-btn mt-3"
                    >
                      {t.downloadIt}
                    </a>
                  ) : (
                    <p className="st-muted mt-2 text-sm">
                      {o.nothingAttached(store.name)}
                    </p>
                  )}
                  {keyBox(bumpKeys[at] ?? null, added.product.title)}
                </div>
              ))}
              {funnel?.taken.map((added, index) => (
                <div
                  key={added.slot || "first"}
                  className="mt-6 rounded-2xl px-5 py-4"
                  style={{ border: "1px solid var(--st-line)" }}
                >
                  <p className="st-label">{t.alsoYours}</p>
                  <p className="mt-1 font-semibold">{added.product.title}</p>
                  {added.items ? (
                    contents(added.items, added.reference, downloadAt({ item: "upsell", ...(added.slot ? { step: added.slot } : {}) }), t.insideIt)
                  ) : added.product.link ? (
                    <>
                      <a href={added.product.link} rel="noopener noreferrer nofollow" target="_blank" className="btn st-btn mt-3">
                        {t.openIt}
                      <NewTab language={store.language} /></a>
                      <p className="st-muted mt-3 break-all text-sm">{added.product.link}</p>
                    </>
                  ) : added.product.file ? (
                    <a
                      href={`/api/store/download?handle=${encodeURIComponent(store.handle)}&session_id=${encodeURIComponent(
                        sessionId ?? "",
                      )}&item=upsell${added.slot ? `&step=${added.slot}` : ""}`}
                      className="btn st-btn mt-3"
                    >
                      {t.downloadIt}
                    </a>
                  ) : null}
                  {keyBox(takenKeys[index] ?? null, added.product.title)}
                </div>
              ))}
              {opensCommunity && community ? (
                <div className="mt-6 rounded-2xl px-5 py-4" style={{ border: "1px solid var(--st-line)" }}>
                  <p className="st-label">{t.alsoYours}</p>
                  <p className="mt-1 font-semibold">{community.name}</p>
                  <p className="st-muted mt-1 text-sm">
                    {t.communityOpens(store.name, order.email ?? t.theAddressYouPaidWith)}
                  </p>
                  <Link href={`/@${store.handle}/community`} className="btn st-btn mt-3">
                    {t.goCommunity}
                  </Link>
                </div>
              ) : null}
              {opensDiscord ? (
                <div className="mt-6 rounded-2xl px-5 py-4" style={{ border: "1px solid var(--st-line)" }}>
                  <p className="st-label">{t.alsoYours}</p>
                  <p className="mt-1 font-semibold">Discord</p>
                  <p className="st-muted mt-1 text-sm">{dw.thanksNote(store.name)}</p>
                  <form action="/api/store/discord/join" method="post">
                    <input type="hidden" name="handle" value={store.handle} />
                    <input type="hidden" name="session_id" value={sessionId ?? ""} />
                    <button type="submit" className="btn st-btn mt-3">{dw.joinButton}</button>
                  </form>
                </div>
              ) : null}
              {upsellNote ? (
                <p className="st-note mt-6 text-sm" role="status">
                  {upsellNote}
                </p>
              ) : null}
              {offer && sessionId ? (
                <section
                  aria-labelledby="offer-title"
                  className="mt-7 overflow-hidden rounded-2xl"
                  style={{ background: "var(--st-accent-soft)", color: "var(--st-text)" }}
                >
                  {offer.image ? (
                    // eslint-disable-next-line @next/next/no-img-element
                    <img
                      src={imageUrl(offer.image)}
                      alt={offer.image.alt}
                      width={offer.image.width}
                      height={offer.image.height}
                      className="aspect-[16/9] w-full object-cover"
                    />
                  ) : null}
                  <form action="/api/store/upsell" method="post" className="px-5 py-5 sm:px-6">
                    <input type="hidden" name="handle" value={store.handle} />
                    <input type="hidden" name="session_id" value={sessionId} />
                    <input type="hidden" name="step" value={offer.ref} />
                    <p className="st-label">{offer.afterNo ? t.beforeYouGo : t.oneMoreThing}</p>
                    <h2 id="offer-title" className="mt-1 text-xl font-semibold leading-snug tracking-[-0.01em]">
                      {offer.step.headline || t.titleFor(offer.target.title, money(offer.step.priceCents, store.currency))}
                    </h2>
                    {offer.step.headline ? (
                      <p className="mt-1 text-sm font-semibold">
                        {t.titleFor(offer.target.title, money(offer.step.priceCents, store.currency))}
                      </p>
                    ) : null}
                    {offer.step.text ? <p className="mt-2 text-sm leading-relaxed">{offer.step.text}</p> : null}
                    {offer.step.priceCents < offer.target.priceCents ? (
                      <p className="st-muted mt-1 text-xs">{t.onItsOwn(money(offer.target.priceCents, store.currency))}</p>
                    ) : null}
                    {/* Its own contract, so its own box to start access at once (lib/digital-consent.ts); "No thanks" never needs it. */}
                    {deliversDigitally(offer.target) ? (
                      <DigitalConsentBox id={`dc-offer-${offer.step.id}`} kind={consentKind(offer.target)} lang={store.language} refused={query.upsell === "consent"} className="mt-4" />
                    ) : null}
                    <div className="mt-4 flex flex-wrap items-center gap-x-4 gap-y-2">
                      <button type="submit" name="answer" value="yes" className="btn st-btn">
                        {t.yesAdd(money(offer.step.priceCents, store.currency))}
                      </button>
                      <button
                        type="submit"
                        name="answer"
                        value="no"
                        formNoValidate
                        className="st-footer-link inline-flex min-h-11 items-center px-1 text-sm font-semibold"
                      >
                        {t.noThanks}
                      </button>
                    </div>
                    <p className="st-muted mt-3 text-xs">
                      {t.offerNote(store.name)}
                    </p>
                  </form>
                </section>
              ) : null}
              {/* The Store assistant's one next product (lib/next-offer.ts): never while an
                  offer after paying, or the next step of a funnel of pages, waits on the
                  buyer; streamed in after the rest, so nothing here waits on it. */}
              {sessionId && !offer && !funnelNext && !ended && order.email ? (
                <Suspense fallback={null}>
                  <NextOfferCard
                    store={store}
                    session={sessionId}
                    email={order.email}
                    bought={[order.product, ...order.bumps.map((added) => added.product)]}
                    alsoOwned={[
                      ...bundled.map((p) => p.id),
                      ...(funnel?.taken ?? []).flatMap((added) => [added.product.id, ...(added.items?.items ?? []).map((p) => p.id)]),
                    ]}
                    declined={funnel?.declined ?? []}
                  />
                </Suspense>
              ) : null}
              {funnel?.notes.map((note) => (
                <p key={`${note.state}-${note.title}`} className="st-note mt-6 text-sm" role="status">
                  {note.state === "checking"
                    ? t.stillHearing(note.title)
                    : note.state === "unconfirmed"
                      ? t.bankNotConfirmed(note.title)
                      : t.notChargedCard(note.title)}
                </p>
              ))}
              {confirming && order.email ? (
                <p className="st-muted mt-2 text-sm">
                  {t.confirmationFrom(store.name, order.email)}
                </p>
              ) : order.email ? (
                <p className="st-muted mt-2 text-sm">
                  {t.filedUnder(order.email, store.name)}
                </p>
              ) : null}
            </>
          ) : (
            <>
              <h1 className="font-display text-3xl font-semibold leading-tight sm:text-4xl">
                {notice?.title ?? t.notices.invalid.title}
              </h1>
              <p className="st-muted mt-4 text-lg" role="status">
                {notice?.body ?? t.checkLink}
              </p>
              {order.state === "expired" && canRecover(store) ? (
                <Link href={`/@${store.handle}/orders`} className="btn st-btn btn-lg mt-7">
                  {t.getAgain}
                </Link>
              ) : null}
            </>
          )}

          {embedBack ? (
            <a href={embedBack} className="btn st-btn mt-8">
              {t.backTo(new URL(embedBack).hostname)}
            </a>
          ) : null}
          <div className="mt-8">
            {/* Paid for from the cart: it is emptied (components/store-cart.tsx). */}
            {order.state === "paid" && (order.record.metadata as Record<string, string> | null)?.cart === "yes" ? <ClearCart handle={store.handle} /> : null}
            <a
              href={`/@${store.handle}`}
              className="st-footer-link inline-flex min-h-11 items-center text-sm font-semibold"
            >
              {t.backTo(store.name)}
            </a>
            <StoreTracking
              store={store}
              event={
                order.state === "paid" && sessionId
                  ? {
                      type: "purchase",
                      id: adEventId(sessionId),
                      relay: adEventRelay(sessionId, store.handle),
                      value: toMajor(order.amount, order.currency),
                      currency: order.currency,
                      productId: order.product.id,
                      title: order.product.title,
                    }
                  : null
              }
            />
          </div>
        </div>

        {funnelNext ? (
          <section aria-labelledby="funnel-next" className="st-card mt-6 p-7 sm:p-10">
            <p id="funnel-next" className="st-label">{funnelWords(store.language).nextLabel}</p>
            <Link href={funnelNext} className="btn st-btn btn-lg mt-3">
              {funnelWords(store.language).next}
            </Link>
            <p className="st-muted mt-4 text-sm">{funnelWords(store.language).keptAbove}</p>
          </section>
        ) : null}

        {/* The creator's own note after paying (lib/thanks-note.ts). */}
        {thanksNote ? <ThanksNoteView note={thanksNote} heading={t.noteFrom(store.name)} lang={store.language} /> : null}

        {/* One question, skippable: where they heard of the store (lib/heard.ts). */}
        {askHeard && sessionId ? <HeardAsk handle={store.handle} session={sessionId} storeName={store.name} lang={store.language} /> : null}

        {toReview.length > 0 && sessionId ? (
          <section id="review" aria-labelledby="review-title" className="st-card mt-6 scroll-mt-6 p-7 sm:p-10">
            <h2 id="review-title" className="font-display text-2xl font-semibold leading-tight tracking-[-0.02em]">
              {toReview.length === 1 ? t.howIs(toReview[0].title) : t.howIsWhat}
            </h2>
            <p className="st-muted mt-2 text-sm leading-relaxed">
              {t.reviewWhenever(store.name)}
            </p>
            <div className="mt-6 space-y-10">
              {toReview.map((product) =>
                reviewed.get(product.id) === "unknown" ? (
                  <p key={product.id} role="status" className="st-note text-sm">
                    {giving.reviewUnread(product.title)}
                  </p>
                ) : (
                  <ReviewForm
                    key={product.id}
                    handle={store.handle}
                    door={{ session_id: sessionId }}
                    product={{ id: product.id, title: product.title }}
                    existing={reviewedKnown(product.id)}
                    storeName={store.name}
                    back="thanks"
                    notice={reviewProduct === product.id ? reviewStatus || null : null}
                    lang={store.language}
                  />
                ),
              )}
            </div>
          </section>
        ) : null}

        {/* The store lets buyers take their own affiliate link (lib/affiliates.ts, joinAsBuyer). */}
        {order.state === "paid" && sessionId && buyersJoin(store) && !store.suspended ? (
          <section aria-labelledby="share-title" className="st-card mt-6 p-7 sm:p-10">
            <h2 id="share-title" className="font-display text-2xl font-semibold leading-tight tracking-[-0.02em]">
              {t.earnBy(store.affiliates.percent, store.name)}
            </h2>
            <p className="st-muted mt-2 text-sm leading-relaxed">
              {t.earnHow(store.affiliates.percent, store.name)}
            </p>
            {/* A full page load, not Next's client move: the affiliate page takes the order only
                in its address, and this page's ad scripts would count a history change as a view of it. */}
            <a href={`/@${store.handle}/affiliates?order=${encodeURIComponent(sessionId)}`} className="btn st-btn mt-6">
              {t.getMyLink}
            </a>
          </section>
        ) : null}
      </main>
    </div>
  );
}

/**
 * After paying with PayPal: what was bought and the way to open it, or, while
 * PayPal has not confirmed the payment, that it is waited on. The order's id
 * comes back from PayPal to the buyer's browser; this page opens the list of
 * purchases from it for a day, as the Stripe page does with its order.
 */
async function PayPalThanks({ store, order }: { store: Store; order: string }) {
  const limit = await withinStore("thanks-view", `${clientAddress({ headers: await headers() })}|${store.handle}`, VIEWS_PER_TEN_MINUTES, 600, store, "buyer").catch(unknownLimit);
  const allowed = limit === true;
  // A record, a mark or the views' count that could not be read is unknown, never "not found", never "too many" and
  // never the error page (PF1; Claude 2 on #3068): the buyer is told the payment could not be checked just now.
  let unread = limit === "unknown";
  const paid = allowed
    ? await readPaid(order).catch(() => {
        unread = true;
        return null;
      })
    : null;
  const ours = paid && paid.store === store.statsId ? paid : null;
  // Handed over only when the buyer's grant proves it (lib/paypal-handed.ts): this order's own, or, when the address
  // already held the product (a repeat purchase, a gift: the record keeps the first grant), this order standing behind
  // it (the Claude 4 team's re-review of #2911), which proves the payment and the access but not this order's receipt. The pending mark is no proof:
  // settle() in lib/paypal-sales.ts clears it before anything is handed over (Claude 5's MEDIUM on #2911), so a paid
  // order without its grant is still being handed over (the sweep running, or a hand-over that failed), and a grant
  // that cannot be read is unknown: never a link to the purchase or a purchase event for the creator's pixels.
  const handed = ours ? await paypalHandedOver(ours).catch(() => "unknown" as const) : false;
  if (handed === "unknown") unread = true;
  // "owned": a repeat purchase (or one after a gift) whose buyer already holds the product through another grant. The
  // purchase, its link and the event are shown (paid, and the access is real), but the receipt is promised only when
  // this order's own hand-over is proven (Claude 5's LOW on #2911).
  const delivered = ours !== null && (handed === true || handed === "owned");
  const ownReceipt = ours !== null && handed === true;
  const handing = ours !== null && handed === false;
  // Nothing will be handed over for a product the store took down (lib/paypal-delivery.ts, toldGone): said so, never
  // "being handed over". One that cannot be read is not said to be gone. The same for a second payment of a product the
  // buyer already had, unless its own hand-over ran.
  const removed = ours !== null && (handing || handed === "owned") && (await readListingExactly(store, ours.product).catch(() => "unknown" as const)) === null;
  // Its hand-over's mark is kept RECEIPT_MARK_SECONDS: past that, one not there says nothing, and nobody is told they
  // did not get it. Nor is a buyer who got it and was deleted from the store since.
  const neverHanded = removed && saleClock() < ours.at + RECEIPT_MARK_SECONDS && !(await handOverBegun(order).catch(() => true));
  const gone = removed && (handing || neverHanded);
  // Refunded in full by PayPal and taken back by the refund watch: said so, with no link, no purchase event and no
  // hand-over or receipt promised (the Claude 4 team's second money review of #2911).
  // Taken back by another way than a refund (reversed, failed or declined): the same, in words true of it, never
  // "refunded" (pre-review MEDIUM on C4-13).
  const reversed = ours !== null && handed === "reversed";
  const refunded = (ours !== null && handed === "refunded") || reversed;
  // A product that cannot be read (or is gone) never sends a paid buyer to the error page or to "not found"
  // (Claude 5's LOW 2 on #2911): the page then says it was paid and opens the list of purchases.
  const product = delivered ? await readListing(store, ours.product).catch(() => null) : null;
  const waiting =
    !ours && allowed && !unread
      ? await stillPending(store, order).catch(() => {
          unread = true;
          return false;
        })
      : false;
  // Canceled because PayPal never confirmed the payment (lib/paypal-sales.ts, cancelOrder): said so, also to a buyer
  // PayPal gave no address for. A mark that cannot be read is unknown, never "not found".
  const canceled =
    !ours && allowed && !unread && !waiting
      ? await canceledFor(store, order).catch(() => {
          unread = true;
          return null;
        })
      : null;
  const fresh = ours ? saleClock() - ours.at < DOWNLOAD_WINDOW_SECONDS : false;
  const link = ours && delivered && fresh ? await ordersLinkFor(store, ours.email, storeBase(store)).catch(() => null) : null;
  const t = thanksWords(store.language);
  const money = (cents: number, currency: string) => formatMoney(cents, currency, LANGUAGES[store.language].locale);
  return (
    <div lang={LANGUAGES[store.language].locale} className={`st-page st-theme-${store.look.theme} relative min-h-screen overflow-hidden`} style={lookStyle(store.look) as React.CSSProperties}>
      <main id="content" className="relative mx-auto max-w-xl px-4 py-16">
        <div className="st-card p-7 sm:p-10">
          {ours && refunded ? (
            <>
              <p className="st-price text-sm">{t.paidWithPayPal}</p>
              <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{reversed ? t.ppTakenBack : t.ppRefunded}</h1>
              <p className="st-muted mt-4">{reversed ? t.ppTakenBackBody : t.ppRefundedBody}</p>
              <p className="st-muted mt-3 text-sm">{t.ppPaidTo(store.name)}</p>
            </>
          ) : ours && gone ? (
            <>
              <p className="st-price text-sm">{t.paidWithPayPal}</p>
              <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{paypalCancelWords(store.language).goneHeading}</h1>
              {handing && neverHanded ? <p className="st-muted mt-4">{paypalCancelWords(store.language).gone(store.name, money(ours.cents, ours.currency))}</p> : null}
              <p className="st-muted mt-3">{paypalCancelWords(store.language).goneRefund(store.name)}</p>
            </>
          ) : ours && handing ? (
            <>
              <p className="st-price text-sm">{t.paidWithPayPal}</p>
              <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{t.ppHandingOver}</h1>
              <p className="st-muted mt-4">{t.ppHandingOverBody(ours.email)}</p>
              <p className="st-muted mt-3 text-sm">{t.ppPaidTo(store.name)}</p>
            </>
          ) : ours && delivered && product ? (
            <>
              <p className="st-price text-sm">{t.paidWithPayPal}</p>
              <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{t.thankYou}</h1>
              <p className="st-muted mt-4 text-lg">
                {t.youBought}
                <strong style={{ color: "var(--st-text)" }}>{product.title}</strong>
                {t.boughtFrom(store.name, money(ours.cents, ours.currency))}
              </p>
              {link ? (
                <a href={link} className="btn st-btn btn-lg mt-7">
                  {product.course ? t.openCourse : t.openWhatYouBought}
                </a>
              ) : (
                <Link href={`/@${store.handle}/orders`} className="btn st-btn btn-lg mt-7">
                  {t.openPurchases}
                </Link>
              )}
              {ownReceipt ? <p className="st-muted mt-5 text-sm">{t.ppReceipt(ours.email)}</p> : null}
              <p className={`st-muted ${ownReceipt ? "mt-3" : "mt-5"} text-sm`}>{t.ppPaidTo(store.name)}</p>
              <StoreTracking
                store={store}
                event={{ type: "purchase", id: adEventId(order), value: toMajor(ours.cents, ours.currency), currency: ours.currency, productId: product.id, title: product.title }}
              />
            </>
          ) : ours && delivered ? (
            <>
              <p className="st-price text-sm">{t.paidWithPayPal}</p>
              <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{t.thankYou}</h1>
              {link ? (
                <a href={link} className="btn st-btn btn-lg mt-7">
                  {t.openPurchases}
                </a>
              ) : (
                <Link href={`/@${store.handle}/orders`} className="btn st-btn btn-lg mt-7">
                  {t.openPurchases}
                </Link>
              )}
              {ownReceipt ? <p className="st-muted mt-5 text-sm">{t.ppReceipt(ours.email)}</p> : null}
              <p className={`st-muted ${ownReceipt ? "mt-3" : "mt-5"} text-sm`}>{t.ppPaidTo(store.name)}</p>
            </>
          ) : unread ? (
            <>
              <h1 className="font-display text-3xl font-semibold leading-tight sm:text-4xl">{t.ppCouldNotCheck}</h1>
              <p className="st-muted mt-4">{t.ppCouldNotCheckBody}</p>
            </>
          ) : canceled ? (
            <>
              <h1 className="font-display text-3xl font-semibold leading-tight sm:text-4xl">{paypalCancelWords(store.language).heading}</h1>
              <p className="st-muted mt-4">{paypalCancelWords(store.language).pageBody(Math.round(PENDING_GIVE_UP_SECONDS / 86_400))}</p>
              <p className="st-muted mt-3">{canceled.charged === "none" ? paypalCancelWords(store.language).notCharged : paypalCancelWords(store.language).pagePending(store.name)}</p>
            </>
          ) : waiting ? (
            <>
              <p className="st-price text-sm">{t.waitingPayPal}</p>
              <h1 className="font-display mt-5 text-3xl font-semibold leading-tight sm:text-4xl">{t.ppNotYet}</h1>
              <p className="st-muted mt-4">
                {t.ppNotYetBody}
              </p>
            </>
          ) : (
            <>
              <h1 className="font-display text-3xl font-semibold leading-tight sm:text-4xl">{allowed ? t.notices.invalid.title : t.tooManyTries}</h1>
              <p className="st-muted mt-4">
                {allowed
                  ? t.ppWrite(store.name)
                  : t.waitFew}
              </p>
            </>
          )}
          <div className="mt-8">
            <a href={`/@${store.handle}`} className="st-footer-link inline-flex min-h-11 items-center text-sm font-semibold">
              {t.backTo(store.name)}
            </a>
          </div>
        </div>
      </main>
    </div>
  );
}
