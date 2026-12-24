import { withinStoreWhy } from "@/lib/metered-limits";
import type { NextRequest } from "next/server";
import { preorderWords } from "@/lib/buyer-words/preorder";
import { type Listing, type Store, normaliseHandle, storeForHandle } from "@/lib/store";
import { readOrder } from "@/lib/store-checkout";
import { plain, serveFile, serveStamped } from "@/lib/serve-file";
import { offerRefunded, upsellDelivery } from "@/lib/upsell";
import { OrdersBusy, findPurchase } from "@/lib/buyer-orders";
import { stampedDelivery, wantsStamp } from "@/lib/pdf-stamp";
import { storeLiveFence } from "@/lib/store-live-cache";
import { givePublicRequests, holdPublicRequests } from "@/lib/traffic";
import type { CopyMeter } from "@/lib/stamp-cost-rules";
import { renewPath } from "@/lib/membership-access";
import { originFrom } from "@/lib/request-origin";
import type { ProductFile } from "@/lib/product-file";
import { BUMP_KEYS } from "@/lib/bundle-rules";
import { ordersWords } from "@/lib/buyer-words/orders";
import { unknownLimit } from "@/lib/request-guard";

/**
 * Hands the buyer the file they paid for.
 *
 * The only thing that opens this door is a Stripe session that Stripe itself
 * says is paid, checked on every request rather than written down here. The
 * blob's own URL never leaves the server, because a URL that works is a URL
 * that can be forwarded.
 *
 * A membership's file is handed over only while the membership runs, which is
 * read from Stripe in the same request; once it has ended the buyer is sent
 * to a page that says so and offers the way back (lib/membership-access.ts).
 *
 * A PDF on a product whose creator switched stamping on goes out with the
 * buyer's email on every page (lib/pdf-stamp.ts), and an EPUB with the same
 * line as an invisible mark inside the book (lib/epub-stamp.ts), which can
 * take a few seconds the first time for a big book: hence the longer time
 * limit.
 */
export const maxDuration = 60;

/**
 * How often one order's link may be opened in an hour. Each opening asks
 * Stripe about the order on the creator's own account and runs a function
 * here, and nothing else bounded it: a script looping on one link would run
 * up our bill and spend the creator's allowance of requests at Stripe. A
 * bundle of every file a store sells, downloaded twice, fits well inside it.
 */
const OPENS_PER_HOUR = 240;

/** The status of each answer to an order that is not paid; its words are the store's (lib/buyer-words/orders.ts). */
const STATUSES = {
  unpaid: 402,
  processing: 402,
  expired: 410,
  invalid: 404,
  unavailable: 503,
  error: 502,
  refunded: 410,
} as const;

/**
 * The store's public requests a stamped copy takes for what it spends beyond the download (lib/stamp-cost-rules.ts):
 * held from the buyer's share of the window at this moment, and given back from the same window. Held from the
 * store's window alone (`shared`), never from the asking connection's share of the day: a big file's hold is more
 * than that whole share, and a refused hold would stay on it and shut the buyer out of the store for the day.
 * OPENS_PER_HOUR bounds how often one order asks.
 */
function copyMeter(store: Store): CopyMeter {
  const now = Date.now();
  return {
    take: (units) => holdPublicRequests(store, units, now, "buyer", { shared: true }),
    give: (units) => givePublicRequests(store, units, now, { shared: true }),
  };
}

/**
 * The file, stamped with its buyer's email when the product asks for it (a PDF or an EPUB). A store with no room to
 * keep the copy sends one stamped on the fly; when that cannot be made now the buyer is asked to try again, never
 * handed the file unstamped (lib/serve-file.ts serveStamped).
 */
async function deliver(
  store: Store,
  product: Listing,
  file: ProductFile,
  sale: { reference: string; email: string | null; paidAt: number },
): Promise<Response> {
  if (wantsStamp(product.stamp, file) && sale.email) {
    const delivery = await stampedDelivery(file, { reference: sale.reference, email: sale.email, paidAt: sale.paidAt }, store, copyMeter(store), await storeLiveFence(store));
    return serveStamped(delivery, file, ordersWords(store.language).downloadProblems.stampNotReady);
  }
  return serveFile(file);
}

/**
 * One product of a bundle, asked for by its id (`pid`): only one the order's
 * own list names, and only as the store has it now (lib/bundles.ts).
 */
function pick(items: { items: Listing[] } | null | undefined, pid: string): Listing | null {
  if (!items || !pid) return null;
  return items.items.find((p) => p.id === pid) ?? null;
}

function toRenew(request: NextRequest, store: Store, product: Pick<Listing, "id">): Response {
  return new Response(null, {
    status: 303,
    headers: { Location: `${originFrom(request)}${renewPath(store, product)}`, "Cache-Control": "no-store" },
  });
}

export async function GET(request: NextRequest) {
  const handle = normaliseHandle(
    request.nextUrl.searchParams.get("handle") ?? "",
  );
  if (!handle) return plain(400, "Which store?");

  const store = await storeForHandle(handle);
  if (!store) return plain(404, "We could not find this store.");
  // Told in the store's own language from here on.
  const say = ordersWords(store.language).downloadProblems;

  // Asked for again from the emailed list of purchases: the link's address
  // must still have paid for this one, by Stripe's account of it right now.
  const token = request.nextUrl.searchParams.get("token");
  // Counted by the link, before anything is asked of Stripe.
  const link = token ? `t:${token}` : `s:${request.nextUrl.searchParams.get("session_id") ?? ""}`;
  const tooOften = () =>
    new Response(say.tooOften, {
      status: 429,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "600", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
    });
  // The short window's count unknown throws (withinLimit, #3067) and reads as "unknown" too (unknownLimit).
  const counted = await withinStoreWhy("download", `${store.handle}:${link}`, OPENS_PER_HOUR, 3600, store, "buyer").catch(unknownLimit);
  // A count that could not be made refuses as well, but says so, with a short wait: never "opened very many times".
  if (counted === "unknown") {
    return new Response(say.purchaseCheckFailed, {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Retry-After": "30", "Cache-Control": "no-store", "X-Robots-Tag": "noindex" },
    });
  }
  if (counted !== "ok") return tooOften();
  if (token) {
    // Only the purchase asked for is read, by its reference, paid for before each read (lib/buyer-orders.ts, findPurchase):
    // a store with no room left for it is answered as too often, and nothing more is asked of Stripe.
    let found;
    try {
      found = await findPurchase(store, token, request.nextUrl.searchParams.get("ref") ?? "", {
        pid: request.nextUrl.searchParams.get("pid") ?? "",
        // Only a key a product ticked at checkout goes under (lib/bundle-rules.ts, BUMP_KEYS); any other is not one.
        item: (BUMP_KEYS as readonly string[]).includes(request.nextUrl.searchParams.get("item") ?? "") ? request.nextUrl.searchParams.get("item") ?? "" : "",
      });
    } catch (error) {
      if (error instanceof OrdersBusy) return tooOften();
      console.error("looking up a purchase failed", error);
      return plain(502, say.purchaseCheckFailed);
    }
    if (!found) {
      return plain(410, say.linkExpired);
    }
    // The listing of what is handed over (stamped or not) is the one the lookup already read: nothing is read again.
    const { purchase, email, listing } = found;
    if (purchase.ended) return toRenew(request, store, { id: purchase.productId });
    // A product ticked at checkout is asked for by the key its order names it under.
    const asked = request.nextUrl.searchParams.get("item") ?? "";
    const bumped = (BUMP_KEYS as readonly string[]).includes(asked) ? purchase.added.find((added) => added.key === asked) ?? null : null;
    if ((BUMP_KEYS as readonly string[]).includes(asked) && !bumped) return plain(404, say.nothingToDownload);
    // A product of a bundle on this purchase, by its id.
    const pid = request.nextUrl.searchParams.get("pid") ?? "";
    if (pid) {
      const line = (bumped ? bumped.items : purchase.items)?.lines.find((l) => l.productId === pid) ?? null;
      if (!line || !line.delivery) return plain(404, say.nothingToDownload);
      if (!line.delivery.file) return plain(409, say.notADownloadPurchases);
      const item = await listing(line.productId);
      if (!item) return plain(404, say.nothingToDownload);
      return deliver(store, item, line.delivery.file, { reference: purchase.reference, email, paidAt: purchase.paidAt });
    }
    const delivery = bumped ? bumped.delivery : purchase.main;
    if (!delivery) return plain(404, say.nothingToDownload);
    if (!delivery.file) {
      return plain(409, say.notADownloadPurchases);
    }
    const owner = await listing(bumped ? bumped.id : purchase.productId);
    if (!owner) return serveFile(delivery.file);
    return deliver(store, owner, delivery.file, { reference: purchase.reference, email, paidAt: purchase.paidAt });
  }

  const sessionId = request.nextUrl.searchParams.get("session_id") ?? "";
  const order = await readOrder(store, sessionId || undefined);
  if (order.state !== "paid") {
    return plain(STATUSES[order.state], say[order.state]);
  }
  // A membership that has ended hands nothing over any more.
  if (order.membership === "ended") return toRenew(request, store, order.product);
  // A gift is its recipient's, opened from their own email (lib/gifts.ts).
  if (order.gift) return plain(403, say.gift);
  // Bought for several: each person opens it from their own place (lib/group-buy.ts).
  if (order.group) return plain(403, say.group);
  // A pre-order opens the day it comes out, from the email sent then (lib/preorders.ts).
  if (order.preorder) return plain(403, preorderWords(store.language).notYet);
  const sale = { reference: order.reference, email: order.email, paidAt: order.created };
  const pid = request.nextUrl.searchParams.get("pid") ?? "";

  // A product taken in one click after paying: only once Stripe said so.
  // `step` names which offer, and is left out for the first.
  if (request.nextUrl.searchParams.get("item") === "upsell") {
    const added = await upsellDelivery(
      store,
      request.nextUrl.searchParams.get("session_id") ?? "",
      request.nextUrl.searchParams.get("step") ?? "",
    );
    if (!added) return plain(404, say.nothingAdded);
    const inside = pid ? pick(added.items, pid) : null;
    if (pid && !inside) return plain(404, say.addedNoPart);
    // Its own payment, refunded in full since, hands nothing over any more.
    try {
      if (await offerRefunded(store, added.reference)) return plain(410, say.addedRefunded);
    } catch (error) {
      console.error("checking an added product failed", error);
      return plain(502, say.error);
    }
    const wanted = inside ?? added.product;
    if (!wanted.file) {
      return plain(wanted.link ? 409 : 404, wanted.link ? say.notADownloadOrder : say.noFile);
    }
    return deliver(store, wanted, wanted.file, { ...sale, reference: added.reference, paidAt: added.paidAt });
  }

  // A product added at checkout has its own file, asked for by the key the
  // order names it under (lib/bundle-rules.ts, BUMP_KEYS).
  const item = request.nextUrl.searchParams.get("item") ?? "";
  if ((BUMP_KEYS as readonly string[]).includes(item)) {
    const added = order.bumps.find((one) => one.key === item);
    if (!added) return plain(404, say.nothingAdded);
    if (pid) {
      const inside = pick(added.items, pid);
      if (!inside) return plain(404, say.addedToOrderNoPart);
      if (!inside.file) return plain(inside.link ? 409 : 404, inside.link ? say.notADownloadPurchases : say.noFile);
      return deliver(store, inside, inside.file, sale);
    }
    if (!added.file) {
      return plain(added.link ? 409 : 404, added.link ? say.notADownloadOrder : say.noFile);
    }
    return deliver(store, added.product, added.file, sale);
  }

  // One product of the bundle that was bought, by its id.
  if (request.nextUrl.searchParams.get("item") === "bundle") {
    const inside = pick(order.items, pid);
    if (!inside) return plain(404, say.noSuchProduct);
    if (!inside.file) return plain(inside.link ? 409 : 404, inside.link ? say.notADownloadPurchases : say.noFile);
    return deliver(store, inside, inside.file, sale);
  }

  // The file of the option that was bought, when the product has options, and
  // the product's own when it does not. Worked out once, in readOrder, so this
  // route and the page the buyer is looking at can never disagree.
  const file = order.file;
  if (!file) {
    // A product that delivers a link has nothing here to send. The buyer is
    // told where it actually is rather than that their purchase is missing.
    if (order.link) {
      return plain(409, say.productNotADownload);
    }
    return plain(404, say.noFile);
  }

  return deliver(store, order.product, file, sale);
}
