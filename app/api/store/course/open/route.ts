import type { NextRequest } from "next/server";
import { originFrom } from "@/lib/request-origin";
import { storeForHandleExact } from "@/lib/store";
import { mintPass, openCourseLink, passCookie, readCourseLink, storeKey } from "@/lib/learn";
import { readListing } from "@/lib/catalog";
import { restingAway, takeBuyerReadExact } from "@/lib/buyer-actions";
import { askToSwitch } from "@/lib/pass-switch";
import { limitUnknownResponse, unknownLimit } from "@/lib/request-guard";

/**
 * The link from the email. Whoever holds it has read that inbox, so this
 * browser is let into every course the address bought from this store.
 */
export async function GET(request: NextRequest) {
  try {
    return await open(request);
  } catch (error) {
    // A read that did not answer, or not in its exact shape: no pass given and no cookie set, never said as an expired link (CX-123 rule 24).
    console.error("opening a course link failed", error);
    return limitUnknownResponse();
  }
}

async function open(request: NextRequest): Promise<Response> {
  const origin = originFrom(request);
  const token = request.nextUrl.searchParams.get("token") ?? "";
  const grant = await readCourseLink(token);
  const store = grant ? await storeForHandleExact(grant.h) : null;
  const gone = () =>
    new Response("This link has expired or was already used too many times. Open the course page and ask for a new one.", {
      status: 410,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  if (!grant || !store || storeKey(store) !== grant.k) return gone();
  // One of the store's public requests on the buyers' side (lib/buyer-actions.ts).
  const taken = await takeBuyerReadExact(store).catch(unknownLimit);
  // A count that could not be read is never "resting" or "too many" (rule 24): it could not be checked just now.
  if (taken === "unknown") return limitUnknownResponse();
  if (!taken) return restingAway(origin, store);
  // A browser that is here as somebody else is asked first (lib/pass-switch.ts).
  const product = await readListing(store, grant.p);
  const to = `${origin}/@${store.handle}${product ? `/course/${product.id}` : ""}`;
  const asked = await askToSwitch(request, store, grant.e, to);
  if (asked) return asked;
  if (!(await openCourseLink(token))) return gone();
  const pass = await mintPass(store, grant.e, "all");
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", passCookie(store, pass, origin.startsWith("https://")));
  return new Response(null, { status: 303, headers });
}

/** The button of the page that asks first: the same link, opened. */
export const POST = GET;
