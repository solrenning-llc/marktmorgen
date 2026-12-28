/**
 * A short-window limit and a store's monthly figure, checked together
 * (added 17 October 2026). The short limit (lib/request-guard.ts,
 * withinLimit) keeps one connection or one loop from a burst; the figure is
 * what bounds the store's month, the one each plan's worst month prices
 * (tests/plan-cost-registry.ts):
 *
 *   withinStore    a public request a store answers: its cart, a search, a
 *                  download, the page after paying... counted with the pages
 *                  it draws (lib/traffic.ts, takePublicRequest).
 *   withinService  a call to another service made for a store: counted as
 *                  one of its "integration" figure (lib/store-allowance-rules.ts).
 *
 * The registry finds every scope used with either, so a public path or a
 * call out cannot be added without a figure.
 */
import { withinEssentialLimit, withinLimit } from "@/lib/request-guard";
import type { Store } from "@/lib/store";
import { takeAllowance } from "@/lib/store-allowance";
import { type RequestTake, takePublicRequestExact, takePublicRequestWhy, takeWholePublicRequests } from "@/lib/traffic";

/**
 * An unknown count throws UnknownReplyError, the short window's (withinLimit) or the store's public requests' (takePublicRequest),
 * never said as a spent window; callers read it with `.catch(unknownLimit)`.
 */
export async function withinStore(scope: string, who: string, limit: number, windowSeconds: number, store: Store, side: "public" | "buyer" = "public"): Promise<boolean> {
  if (!(await withinLimit(scope, who, limit, windowSeconds))) return false;
  return takePublicRequestExact(store, side);
}

/**
 * withinStore, said three ways (lib/traffic.ts, RequestTake): "over" for the short window or the store's figure,
 * "unknown" when the store's count could not be made, so a page says "not checked just now", never "too many". Both
 * refuse (outage drill, 13 November 2026).
 */
export async function withinStoreWhy(scope: string, who: string, limit: number, windowSeconds: number, store: Store, side: "public" | "buyer" = "public"): Promise<RequestTake> {
  if (!(await withinLimit(scope, who, limit, windowSeconds))) return "over";
  return takePublicRequestWhy(store, side);
}

/**
 * withinStoreWhy for work that is counted as `units` requests, taken whole before it or not at all (lib/traffic.ts,
 * takeWholePublicRequests): refused, nothing of the store's is counted (the press
 * still is, in the short window before it). A paid month that could not be set aside is "unknown" here.
 */
export async function withinStoreWhole(scope: string, who: string, limit: number, windowSeconds: number, store: Store, units: number, side: "public" | "buyer"): Promise<RequestTake> {
  if (!(await withinLimit(scope, who, limit, windowSeconds))) return "over";
  const taken = await takeWholePublicRequests(store, side, Date.now(), units);
  return taken === "store" || taken === "connection" ? "over" : taken;
}

/**
 * Why a call to another service for a store is refused, or null when it may go: "tries" for the short window, or
 * the store's "integration" figure's own reason with its words (used, no place this month, not counted just now).
 */
export type ServiceRefusal = { reason: "tries" } | { reason: "used" | "pool" | "unknown"; message: string };

/** `units`: how many of the figure the call takes, one unless it costs more than a call (a PayPal press, paypalPressUnits). */
export async function withinServiceWhy(scope: string, who: string, limit: number, windowSeconds: number, store: Store, units = 1): Promise<ServiceRefusal | null> {
  // A confirmed monthly allowance cannot repair an unknown short-window
  // counter. Refuse before taking that allowance or calling the provider.
  if (!(await withinEssentialLimit(scope, who, limit, windowSeconds))) return { reason: "tries" };
  const taken = await takeAllowance(store, "integration", units);
  return taken.ok ? null : { reason: taken.reason, message: taken.message };
}

export async function withinService(scope: string, who: string, limit: number, windowSeconds: number, store: Store): Promise<boolean> {
  return (await withinServiceWhy(scope, who, limit, windowSeconds, store)) === null;
}

/** A route that answers in JSON: the short window under its own code, the figure with its own words in `message`. */
export function serviceRefusedJson(refusal: ServiceRefusal, code: string): Response {
  return Response.json(refusal.reason === "tries" ? { ok: false, error: code } : { ok: false, error: code, message: refusal.message }, { status: 429 });
}

/** A route that sends the creator back to a page: the short window as `tries`, the figure as "allowance-<reason>". */
export function serviceRefusalCode(refusal: ServiceRefusal, tries: string): string {
  return refusal.reason === "tries" ? tries : `allowance-${refusal.reason}`;
}
