import { readDealExact, readStages } from "@/lib/crm";
import { DEAL_ID } from "@/lib/crm-rules";
import { can, type Role } from "@/lib/team-roles";

/**
 * What a deal's "Request payment" fills the payment requests page in with (components/deals-board.tsx), read here on
 * the server from the deal's opaque id, never from the URL (#4407): an address, a deal's text or an amount in a URL
 * stays in the browser's history and in request logs (as app/api/store/free/route.ts says of an address).
 *
 * Only for a role that may send payment requests ("send": the owner and Admins, who see every pipeline, so no deal is
 * shown to someone a pipeline is hidden from); only a deal that names a person. Anything else fills nothing in: the
 * form opens empty, as it does from the studio's own link. "unread" when the deal could not be read, and "gone" when it
 * is no longer there, or names nobody any more: the page says each.
 */
export async function dealRequestPrefill(statsId: string | null, role: Role, id: string): Promise<{ email: string; text: string; cents: number } | "unread" | "gone" | null> {
  if (!statsId || !can(role, "send") || !DEAL_ID.test(id)) return null;
  try {
    const { deal, raw } = await readDealExact(statsId, id, await readStages(statsId));
    if (raw === null) return "gone";
    // A record that is there and does not read as this deal is not "no such deal": as the board has it, one that names
    // another deal is not read, and never fills in the other deal's person. Nor is an address that does not read "no person".
    if (!deal || deal.id !== id) throw new Error("a deal's record does not read");
    const kept = (JSON.parse(raw) as { email?: unknown }).email;
    if (kept !== undefined && (typeof kept !== "string" || kept.trim().toLowerCase() !== deal.email)) throw new Error("a deal's address does not read");
    if (!deal.email) return "gone";
    return { email: deal.email, text: deal.title, cents: deal.cents };
  } catch (error) {
    console.error("reading a deal to fill a payment request in failed", error);
    return "unread";
  }
}
