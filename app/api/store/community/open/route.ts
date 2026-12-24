import type { NextRequest } from "next/server";
import { originFrom } from "@/lib/request-origin";
import { storeForHandleExact } from "@/lib/store";
import { mintPass, passCookie, storeKey } from "@/lib/learn";
import { openCommunityLink, readCommunityLink } from "@/lib/community-access";
import { restingAway, takeBuyerReadExact } from "@/lib/buyer-actions";
import { askToSwitch } from "@/lib/pass-switch";
import { communityWords } from "@/lib/buyer-words/community";
import { limitUnknownResponse, unknownLimit } from "@/lib/request-guard";

/**
 * The link from the email. Whoever holds it has read that inbox, so this
 * browser is given the store's pass: the community, and every course the
 * address bought here, open on it for 90 days.
 */
export async function GET(request: NextRequest) {
  const seen: { language?: unknown } = {};
  try {
    return await open(request, seen);
  } catch (error) {
    // A count or a read Redis did not answer in its exact shape, or did not
    // answer: no pass is given and no cookie set, so nothing changed for the
    // person; never said as an expired link (CX-123 rule 24).
    console.error("opening a community link failed", error);
    return new Response(communityWords(seen.language).notices.error, {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
}

async function open(request: NextRequest, seen: { language?: unknown }): Promise<Response> {
  const origin = originFrom(request);
  const token = request.nextUrl.searchParams.get("token") ?? "";
  const grant = await readCommunityLink(token);
  const store = grant ? await storeForHandleExact(grant.h) : null;
  seen.language = store?.language;
  const gone = () =>
    new Response("This link has expired or was already used too many times. Open the community page and ask for a new one.", {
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
  const to = `${origin}/@${store.handle}/community`;
  const asked = await askToSwitch(request, store, grant.e, to);
  if (asked) return asked;
  if (!(await openCommunityLink(token))) return gone();
  const pass = await mintPass(store, grant.e, "all");
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", passCookie(store, pass, origin.startsWith("https://")));
  return new Response(null, { status: 303, headers });
}

/** The button of the page that asks first: the same link, opened. */
export const POST = GET;
