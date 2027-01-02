import type { NextRequest } from "next/server";
import { normaliseHandle, storeForHandle } from "@/lib/store";
import { takePublicRequestExact } from "@/lib/traffic";
import { readOrder } from "@/lib/store-checkout";
import { buyerNote, callInvite, callOver } from "@/lib/calls";
import { roomOf } from "@/lib/call-rooms";
import { bookingWords } from "@/lib/buyer-words/booking";
import { linkUpdates } from "@/lib/meet-links";
import { limitUnknownResponse, unknownLimit } from "@/lib/request-guard";

/**
 * The calendar file for a booked call, for the "Add to your calendar" button.
 *
 * The session id is the key, exactly as on the thanks page, and it is checked
 * against Stripe before anything is handed over. It is also linked from the
 * reminder emails, so it answers until the call is over, at the time the
 * booking has now if its buyer moved it.
 */
export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const handle = normaliseHandle(url.searchParams.get("handle") ?? "");
  const sessionId = url.searchParams.get("session_id") ?? "";
  const store = handle ? await storeForHandle(handle) : null;
  if (!store) return new Response("Not found.", { status: 404 });
  // One of the store's public requests for its window (lib/traffic.ts).
  const taken = await takePublicRequestExact(store, "buyer").catch(unknownLimit);
  // A count that could not be read is never "resting" or "too many" (rule 24): it could not be checked just now.
  if (taken === "unknown") return limitUnknownResponse();
  if (!taken) return new Response("Please try again later.", { status: 429, headers: { "Cache-Control": "no-store" } });

  const order = await readOrder(store, sessionId);
  if (order.state !== "paid" || !order.call || !order.product.call) {
    return new Response("Not found.", { status: 404, headers: { "Cache-Control": "no-store" } });
  }
  const room = order.product.call.place ? null : await roomOf(store.callsId, {
    product: order.product.id,
    setup: order.product.call,
    session: sessionId,
    start: order.call.start,
    end: order.call.end,
  });
  const words = bookingWords(store.language);
  // In person (lib/call-place.ts): the address is where it is, and there is no link.
  const place = order.product.call.place ?? null;
  const ics = callInvite({
    // A link replaced after a failure counts, like a move (lib/meet-links.ts).
    sequence: order.call.moves + (await linkUpdates(store.callsId, { session: sessionId, product: order.product.id, start: order.call.start })),
    uid: sessionId,
    start: order.call.start,
    end: order.call.end,
    title: order.product.title,
    storeName: store.name,
    room,
    place,
    // A buyer's file, in the store's language (lib/buyer-words/booking.ts).
    note: buyerNote(words, store, room, place, callOver(order.call.end)),
    words,
  });
  return new Response(ics, {
    headers: {
      "Content-Type": "text/calendar; charset=utf-8",
      "Content-Disposition": 'attachment; filename="call.ics"',
      "Cache-Control": "private, no-store",
      "X-Robots-Tag": "noindex",
    },
  });
}
