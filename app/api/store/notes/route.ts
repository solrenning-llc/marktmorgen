import type { NextRequest } from "next/server";
import { guardStoreWrite } from "@/lib/store-request";
import { ensureStatsId } from "@/lib/store";
import { NoteStoreGoneError, addNote, removeNote } from "@/lib/stats-notes";

/**
 * Notes on the numbers (lib/stats-notes.ts): `{ action: "add", day, text, op }`
 * puts one on a day, `{ action: "remove", id }` takes one away. For whoever
 * may see the numbers. Answers the list as it is after.
 */
export async function POST(request: NextRequest) {
  const guarded = await guardStoreWrite(request, "stats", 1_000);
  if (!guarded.ok) return guarded.response;
  const { body } = guarded;
  try {
    const store = guarded.store.statsId ? guarded.store : await ensureStatsId(guarded.ref);
    if (!store?.statsId) return Response.json({ ok: false, error: "unavailable" }, { status: 503 });
    if (body.action === "add") {
      // `op`: the studio's id for this note, the same on each of its tries (lib/stats-notes.ts, addNote).
      const notes = await addNote(store, body.day, body.text, Date.now(), body.op);
      if (!notes) return Response.json({ ok: false, error: "invalid" }, { status: 400 });
      return Response.json({ ok: true, notes }, { headers: { "Cache-Control": "no-store" } });
    }
    if (body.action === "remove") {
      return Response.json({ ok: true, notes: await removeNote(store.statsId, body.id) }, { headers: { "Cache-Control": "no-store" } });
    }
    return Response.json({ ok: false, error: "invalid" }, { status: 400 });
  } catch (error) {
    // The store went away or began its erasure while the note was in flight: an expected refusal, nothing written
    // (lib/stats-notes.ts ADD_NOTE_IF_LIVE), answered as the other erasure fences answer it, with no server error logged.
    if (error instanceof NoteStoreGoneError) {
      return Response.json({ ok: false, error: "gone", message: error.message }, { status: 410, headers: { "Cache-Control": "no-store" } });
    }
    console.error("changing a note on the numbers failed", error);
    return Response.json({ ok: false, error: "server_error" }, { status: 500 });
  }
}
