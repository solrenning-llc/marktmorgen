import { serviceRefusedJson, withinServiceWhy } from "@/lib/metered-limits";
import { StoreFullError } from "@/lib/store-full";
import type { NextRequest } from "next/server";
import { guardStoreWrite } from "@/lib/store-request";
import { ensureStatsId } from "@/lib/store";
import { studioPath } from "@/lib/studio-route";
import { addPersonNote, findToken, findTokenState, keepErasedAnswer, readAddress, removePersonNote } from "@/lib/buyer-profile";
import { type ErasureNote, erasePerson } from "@/lib/person-erasure";
import { UnknownReplyError } from "@/lib/redis-reply";

/** How many addresses one store may look up in an hour: each look reads Stripe. */
const FINDS_PER_HOUR = 200;

/**
 * A buyer's page in the studio (lib/buyer-profile.ts), for whoever may read
 * orders with the buyer's address (lib/team-roles.ts, "orders"):
 *
 *   { action: "find", email }            → the address of its page, which carries a token, never the address
 *   { action: "note", person, text }     → adds a note about that person; answers the notes
 *   { action: "unnote", person, id }     → takes one away; answers the notes
 *   { action: "erase", token, confirm }  → deletes the person the page's token found, and
 *                                          everything the store keeps about them
 *                                          (lib/person-erasure.ts); "erase" permission only
 */
export async function POST(request: NextRequest) {
  const guarded = await guardStoreWrite(request, (body) => (body.action === "erase" ? "erase" : "orders"), 2_000);
  if (!guarded.ok) return guarded.response;
  const { body } = guarded;
  const noStore = { headers: { "Cache-Control": "no-store" } };
  try {
    if (body.action === "find") {
      const email = readAddress(body.email);
      if (!email) return Response.json({ ok: false, error: "email" }, { status: 400 });
      const refused = await withinServiceWhy("person-find", guarded.store.sid || guarded.store.handle, FINDS_PER_HOUR, 60 * 60, guarded.store);
      if (refused) return serviceRefusedJson(refused, "limited");
      const token = await findToken(guarded.store, email);
      if (!token) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
      return Response.json({ ok: true, href: studioPath(guarded.store, `p=${token}`, "people") }, noStore);
    }

    if (body.action === "erase") {
      // Typed by whoever presses, so a slip of the mouse deletes nobody.
      if (body.confirm !== "DELETE") return Response.json({ ok: false, error: "confirm" }, { status: 400 });
      const token = typeof body.token === "string" ? body.token : "";
      const state = await findTokenState(guarded.store, token);
      const erased = (records: number, notes: ErasureNote[]) => {
        const left = notes.includes("discord-roles") ? "&discord=1" : "";
        return Response.json({ ok: true, records, notes, href: studioPath(guarded.store, `erased=1${left}`, "people") }, noStore);
      };
      // Erased already by this token (Claude 3's two LOWs on #4868): the same answer again, without running the erasure
      // twice, and the token holds no address any more. What the person did in the store since is not deleted by it: a
      // new search finds that.
      if (state.kind === "erased") return erased(state.records, state.notes);
      if (state.kind !== "address") return Response.json({ ok: false, error: "expired" }, { status: 410 });
      const result = await erasePerson(guarded.store, state.email, { kind: "team", who: guarded.email, role: guarded.role });
      if (result.ok) {
        // The search token holds the address (#4800): the erasure's answer, without the address, is written over it in
        // one step. Not confirmed, the erasure is not finished, answered as its own unfinished parts are; a press again
        // then reads this answer where the write went through, or the address, and erases, where it did not.
        try {
          await keepErasedAnswer(guarded.store, token, { records: result.records, notes: result.notes });
        } catch (error) {
          console.error("replacing a buyer page's search token after an erasure was not confirmed", error);
          return Response.json({ ok: false, error: "incomplete", failed: ["lib/buyer-profile.ts"] }, { status: 503 });
        }
        return erased(result.records, result.notes);
      }
      if (result.reason === "incomplete") return Response.json({ ok: false, error: "incomplete", failed: result.failed }, { status: 503 });
      if (result.reason === "limit") return Response.json({ ok: false, error: "limited", message: result.message }, { status: 429 });
      // No place this month, or not counted: the store's own words, where the erasure gave them. "unavailable" comes
      // before the first step that deletes (lib/person-erasure.ts), so it says that nothing was.
      const own = "message" in result && typeof result.message === "string" ? result.message : null;
      const words = own ?? (result.reason === "unavailable" ? "This press deleted nothing: what your store holds about this person could not be read just now. Try again in a moment." : null);
      const said = words ? { message: words } : {};
      return Response.json({ ok: false, error: result.reason, ...said }, { status: result.reason === "email" ? 400 : 503 });
    }

    const store = guarded.store.statsId ? guarded.store : await ensureStatsId(guarded.ref);
    if (!store?.statsId) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
    const person = typeof body.person === "string" ? body.person : "";
    if (body.action === "note") {
      const notes = await addPersonNote(store.statsId, person, guarded.email, body.text, store);
      if (!notes) return Response.json({ ok: false, error: "invalid" }, { status: 400 });
      return Response.json({ ok: true, notes }, noStore);
    }
    if (body.action === "unnote") {
      return Response.json({ ok: true, notes: await removePersonNote(store.statsId, person, body.id, store) }, noStore);
    }
    return Response.json({ ok: false, error: "invalid" }, { status: 400 });
  } catch (error) {
    // What does not fit in the store's data room is not written (lib/store-data.ts).
    if (error instanceof StoreFullError) return Response.json({ ok: false, error: "store_full" }, { status: 409 });
    // The notes could not be read exactly (rule 24): a note may have been written before it, so never "did not save".
    if (error instanceof UnknownReplyError) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
    console.error("a buyer's page could not do that", error);
    return Response.json({ ok: false, error: "server_error" }, { status: 500 });
  }
}
