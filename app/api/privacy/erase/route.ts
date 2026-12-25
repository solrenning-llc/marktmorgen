import type { NextRequest } from "next/server";
import { linkOrigin, originFrom } from "@/lib/request-origin";
import { clientAddress, fromAnotherSite, limited } from "@/lib/request-guard";
import { askErasureLink, confirmErasure } from "@/lib/erasure-request";
import { makeErasureReceipt } from "@/lib/erasure-receipt";
import { handleProblem } from "@/lib/store";

/**
 * A person deleting themselves (lib/erasure-request.ts): plain forms, so it
 * works without JavaScript, answered by going back to /privacy/delete. The
 * address typed never goes in a URL.
 *
 *   action=ask, email, store (a store's address, or empty for every store)
 *   action=confirm, token (from the emailed link)
 */
export async function POST(request: NextRequest) {
  const origin = originFrom(request);
  if (fromAnotherSite(request)) return new Response("forbidden", { status: 403 });
  const away = (query: string) => new Response(null, { status: 303, headers: { Location: `${origin}/privacy/delete?${query}`, "Cache-Control": "no-store" } });
  let form: FormData;
  try {
    form = await (await limited(request, 2_000)).formData();
  } catch {
    return new Response("Bad request", { status: 400 });
  }
  const action = String(form.get("action") ?? "");
  const handle = String(form.get("store") ?? "").trim().toLowerCase().slice(0, 60);
  const scope = String(form.get("scope") ?? "");
  // Back to that store's form, with the choice that was made there, so asking again asks for the same.
  const back = handle && !handleProblem(handle) ? `&store=${encodeURIComponent(handle)}${scope === "all" ? "&scope=all" : ""}` : "";
  try {
    if (action === "ask") {
      // A field no person can see: whatever filled it in is told it worked, and nothing is sent.
      if (String(form.get("website") ?? "").trim()) return away(`status=sent${back}`);
      const asked = await askErasureLink({
        email: String(form.get("email") ?? "").slice(0, 300),
        ip: clientAddress(request),
        origin: linkOrigin(request),
        handle: scope === "store" && back ? handle : undefined,
      });
      // Asked from one store that has no room: the first whole day (UTC) it can be asked for again.
      // Asked for every store the answer is always "sent" (lib/erasure-request.ts), so nothing is added.
      const opens = asked.status === "full" && asked.opens ? `&opens=${new Date(asked.opens).toISOString().slice(0, 10)}` : "";
      return away(`status=${asked.status}${opens}${back}`);
    }
    if (action === "confirm") {
      const token = String(form.get("token") ?? "").slice(0, 80);
      const done = await confirmErasure(token);
      if (done.state === "gone" && !done.deleted.length) return away("status=expired");
      // Used up in another tab, or its hour over, while this press deleted from some: said with what it did.
      const state = done.rest ? "part" : done.state === "gone" ? "more" : done.state;
      const receipt = makeErasureReceipt(state, done.deleted.length, token);
      const result = receipt ? `&receipt=${encodeURIComponent(receipt)}` : "";
      if (state === "more") return away(`status=more&token=${encodeURIComponent(token)}${result}`);
      return away(`status=${state}${result}`);
    }
    return new Response("Bad request", { status: 400 });
  } catch (error) {
    console.error("a deletion request failed", error);
    return away(`status=error${back}`);
  }
}
