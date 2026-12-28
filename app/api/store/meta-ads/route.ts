import type { NextRequest } from "next/server";
import { guardStoreWrite } from "@/lib/store-request";
import { chooseAccount, isMetaConfigured, metaView, readMetaSpend } from "@/lib/meta-ads";
import { readSpendLines } from "@/lib/ad-spend";
import { UnknownReplyError } from "@/lib/redis-reply";
import { costsPaused } from "@/lib/plan-standing";
import { META_ACCOUNT_UNITS } from "@/lib/studio-allowance-rules";

/**
 * Which of the connected Meta ad accounts the numbers read
 * (lib/meta-ads.ts): `{ action: "account", id: "act_…" }`, for the owner and
 * Admins. It is read at once; answers the connection and every spend line as
 * they are after.
 */
export async function POST(request: NextRequest) {
  if (!isMetaConfigured()) return new Response("Not found.", { status: 404 });
  // Counted as META_ACCOUNT_UNITS studio requests, all taken first (issue #5894).
  const guarded = await guardStoreWrite(request, "settings", 1_000, undefined, META_ACCOUNT_UNITS);
  if (!guarded.ok) return guarded.response;
  const { body, store } = guarded;
  if (!store.statsId) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
  try {
    if (body.action !== "account") return Response.json({ ok: false, error: "invalid" }, { status: 400 });
    if (!(await chooseAccount(store.statsId, body.id))) return Response.json({ ok: false, error: "account" }, { status: 400 });
    // While the plan's costs are paused (232 [CA1] 4b3) the choice is saved and its read waits: readMetaSpend answers "paused".
    await readMetaSpend(store.statsId, store.currency).catch(() => "error");
    const [view, read] = await Promise.all([metaView(store.statsId, store.currency), readSpendLines(store.statsId)]);
    // Meta's lines that cannot be read just now are said to be unread (spendsUnread), never answered as none.
    return Response.json({ ok: true, meta: view ? { ...view, readPaused: costsPaused(store) } : view, spends: read.spends, spendsUnread: read.metaUnread }, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    if (error instanceof UnknownReplyError) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
    console.error("choosing the Meta ad account failed", error);
    return Response.json({ ok: false, error: "server_error" }, { status: 500 });
  }
}
