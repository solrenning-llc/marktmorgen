import { apiError, apiStore, takeMoreApi } from "@/lib/api-guard";
import { apiOkFields, badFields } from "@/lib/api-fields";
import { BOOKING_FIELDS, bookings } from "@/lib/api-read";

/**
 * GET /api/v1/bookings — paid calls and session seats, each at the time it is booked for now. With
 * Stripe connected it takes the further API requests its most costs, before reading (lib/api-read-rules.ts).
 * Only completed checkouts created within LOOKBACK_DAYS (lib/calls.ts) are read. `has_more` reports a page cut
 * within that window, not whether bookings paid for before it exist (issue #4049), and is left out when Stripe is not connected.
 */
export async function GET(request: Request) {
  const store = await apiStore(request);
  if (store instanceof Response) return store;
  // A `?fields=` that cannot be answered is refused before any further request is taken or anything read.
  const bad = badFields(request, BOOKING_FIELDS);
  if (bad) return bad;
  try {
    const found = await bookings(store, (more, taken) => takeMoreApi(store, more, taken));
    if (found instanceof Response) return found;
    return apiOkFields(request, { data: found.rows, has_more: found.hasMore });
  } catch (error) {
    console.error("api: bookings failed", error);
    return apiError(502, "unavailable", "Bookings could not be read just now. Try again in a moment.");
  }
}
