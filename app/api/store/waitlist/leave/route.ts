import type { NextRequest } from "next/server";
import { originFrom } from "@/lib/request-origin";
import { fromAnotherSite, limited } from "@/lib/request-guard";
import { WAIT_TOKEN, leaveWaitlist, readWaitToken } from "@/lib/waitlist";
import { storeForWork } from "@/lib/store-exact";

/**
 * Takes an address off a waitlist: from the button on the waitlist page, or
 * in one click from a mail app (List-Unsubscribe-Post), which sends the
 * token in the address.
 */
export async function POST(request: NextRequest) {
  const origin = originFrom(request);
  let token = request.nextUrl.searchParams.get("t") ?? "";
  const oneClick = Boolean(token);
  if (!oneClick) {
    if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });
    try {
      const form = await (await limited(request, 1_000)).formData();
      token = String(form.get("token") ?? "").slice(0, 60);
    } catch {
      return new Response("Bad request", { status: 400 });
    }
  }
  const grant = WAIT_TOKEN.test(token) ? await readWaitToken(token) : null;
  // The store's room gets the place back. A store renamed since is still found, also by an old address that it let go
  // of (storeForWork), and the person is sent to the page it has now. A store deleted or closed is not found: then the
  // place's room is not given back, which errs on the safe side (Claude 1 cloud on #2576).
  const found = grant ? await storeForWork(grant.h).catch(() => null) : null;
  const store = grant && found?.statsId === grant.s ? found : null;
  const done = grant ? await leaveWaitlist(token, store) : false;
  if (oneClick) return new Response(null, { status: 200 });
  const target = grant ? `${origin}/@${store?.handle ?? grant.h}/waitlist?product=${encodeURIComponent(grant.p)}&status=${done ? "left" : "expired"}` : `${origin}/`;
  return new Response(null, { status: 303, headers: { Location: target, "Cache-Control": "no-store" } });
}
