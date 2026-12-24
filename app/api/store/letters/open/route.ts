import type { NextRequest } from "next/server";
import { originFrom } from "@/lib/request-origin";
import { type ExactStore, storeForHandleExactly } from "@/lib/store-exact";
import { mintPass, passCookie, storeKey } from "@/lib/learn";
import { readLetterGrant, spendLetterOpen } from "@/lib/letter-access";
import { letterWords } from "@/lib/buyer-words/letters";
import { restingAway, takeBuyerReadExact } from "@/lib/buyer-actions";
import { askToSwitch } from "@/lib/pass-switch";
import { limitUnknownResponse, unknownLimit } from "@/lib/request-guard";

/** The browser's first language, as a store language code ("es" from "es-MX,es;q=0.9"); the default when it names none of them. */
function browserLanguage(request: NextRequest): string {
  return (request.headers.get("accept-language") ?? "").split(",")[0].trim().slice(0, 2).toLowerCase();
}

/**
 * The link from the email. Whoever holds it has read that inbox, so this
 * browser is given the store's pass, as the community's link gives it
 * (lib/learn.ts): the email, and whatever else the address holds here, open
 * on it for 90 days, each still asked about on every page.
 *
 * The link is only read first; the store it names counts this as one of its
 * public requests before the link's open is spent, and a token that is not
 * a link writes nothing.
 */
export async function GET(request: NextRequest) {
  const origin = originFrom(request);
  const token = request.nextUrl.searchParams.get("token") ?? "";
  const busy = (language: unknown) =>
    new Response(letterWords(language).linkBusy, {
      status: 503,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store", "Retry-After": "30" },
    });
  // The link's grant read only in its exact shape (rule 24): an unknown reply is "try again", never "expired".
  let grant: Awaited<ReturnType<typeof readLetterGrant>>;
  try {
    grant = await readLetterGrant(token);
  } catch (error) {
    console.error("reading an emailed link's grant failed", error);
    return busy(browserLanguage(request));
  }
  // The store the link names, read exactly too (Claude 1 and H2 on #3779): a handle gone is "expired", but a reply lost
  // or in another shape is "try again", never "expired" and never a bare server error.
  let found: ExactStore | null = null;
  try {
    found = grant ? await storeForHandleExactly(grant.h) : null;
  } catch (error) {
    console.error("reading the store of an emailed link failed", error);
    return busy(browserLanguage(request));
  }
  if (found === "unknown") return busy(browserLanguage(request));
  const store = found === "none" ? null : found;
  const gone = (language: unknown) =>
    new Response(letterWords(language).linkGone, {
      status: 410,
      headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
    });
  if (!grant || !store || storeKey(store) !== grant.k) return gone(browserLanguage(request));
  // One of the store's public requests on the buyers' side (lib/buyer-actions.ts).
  const taken = await takeBuyerReadExact(store).catch(unknownLimit);
  // A count that could not be read is never "resting" or "too many" (rule 24): it could not be checked just now.
  if (taken === "unknown") return limitUnknownResponse();
  if (!taken) return restingAway(origin, store);
  // A browser that is here as somebody else is asked first (lib/pass-switch.ts).
  const to = `${origin}/@${store.handle}/letters/${grant.l}`;
  const asked = await askToSwitch(request, store, grant.e, to).catch((error: unknown) => {
    console.error("reading who a browser is here as failed", error);
    return busy(store.language);
  });
  if (asked) return asked;
  // The link's count of opens read only in its exact shape (CX-123 rule 24): an unknown count lets no browser in, and
  // the buyer is told in the store's words to try again, never shown a bare server error.
  let spent: boolean;
  try {
    spent = await spendLetterOpen(token);
  } catch (error) {
    console.error("counting an emailed link's opens failed", error);
    return busy(store.language);
  }
  if (!spent) return gone(store.language);
  const pass = await mintPass(store, grant.e, "all");
  const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
  headers.append("Set-Cookie", passCookie(store, pass, origin.startsWith("https://")));
  return new Response(null, { status: 303, headers });
}

/** The button of the page that asks first: the same link, opened. */
export const POST = GET;
