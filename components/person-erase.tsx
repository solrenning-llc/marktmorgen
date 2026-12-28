"use client";

import { useState } from "react";
import { keptLines, linesOf } from "@/lib/person-data";

const ERRORS: Record<string, string> = {
  confirm: "Type DELETE in capital letters to confirm.",
  expired: "This page's search ran out. If you pressed Delete before, the person may already be deleted. Find them again to check, then delete what is left.",
  incomplete: "Part of it could not be deleted just now. They are already kept from your emails. Press Delete again in a moment to finish; nothing is deleted twice.",
  limited: "This press deleted nothing: your store's studio requests are used until its allowance opens again.",
  unavailable: "We could not tell just now whether anything was deleted. Press Delete again in a moment; nothing is deleted twice.",
  email: "This person's address could not be read. Nothing was deleted.",
};

/** Codes of an answer given before anything is deleted (lib/studio-route.ts, lib/store-request.ts), for the ones that bring no words of their own. */
const TURNED_DOWN: ReadonlySet<string> = new Set(["forbidden", "role", "signed_out", "two_step_required", "store_gone", "none", "invalid"]);
const NOT_BEGUN = "This press deleted nothing. Reload this page, then try again.";

/**
 * "Delete this person" on a buyer's page (lib/person-erasure.ts), for the
 * owner and admins. It says, before anything happens, exactly what goes,
 * what stays and why, from the registry the erasure itself runs from
 * (lib/person-data.ts), and asks for DELETE to be typed.
 */
export function PersonErase({ token, email }: { token: string; email: string }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function erase() {
    setBusy(true);
    setError("");
    try {
      const response = await fetch("/api/store/person", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "erase", token, confirm: typed.trim() }),
      });
      const answer = (await response.json().catch(() => ({}))) as { ok?: boolean; href?: string; error?: string; message?: string };
      if (answer.ok && answer.href) {
        window.location.assign(answer.href);
        return;
      }
      const code = answer.error ?? "";
      setError(answer.message || ERRORS[code] || (TURNED_DOWN.has(code) ? NOT_BEGUN : ERRORS.unavailable));
    } catch {
      setError("We got no answer. They may already be deleted. Check your connection, then press Delete again; nothing is deleted twice.");
    } finally {
      setBusy(false);
    }
  }

  const deleted = linesOf("erased", "team");
  const fingerprint = linesOf("suppression")[0] ?? "";
  const kept = keptLines("team");
  const notYet = linesOf("open");

  return (
    <div>
      {!open ? (
        <button type="button" className="btn btn-danger btn-sm mt-4" onClick={() => setOpen(true)} aria-expanded={false} aria-controls="erase-panel">
          Delete this person
        </button>
      ) : (
        <div id="erase-panel" className="mt-4 rounded-2xl border-2 border-pink-brand/30 bg-white p-5" role="region" aria-labelledby="erase-heading">
          <h3 id="erase-heading" className="text-base font-semibold text-ink [overflow-wrap:anywhere]">{`Delete ${email} from your store`}</h3>
          <p className="mt-2 text-sm text-ink-soft">This cannot be undone. It happens at once, for your whole team.</p>

          <h4 className="mt-4 text-sm font-semibold text-ink">Deleted</h4>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-soft">
            {deleted.map((line) => (
              <li key={line}>{line}.</li>
            ))}
          </ul>

          <h4 className="mt-4 text-sm font-semibold text-ink">Kept, and why</h4>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-soft">
            <li>{fingerprint}</li>
            {kept.map((line) => (
              <li key={line.what}>{`${line.what}. ${line.why}`}</li>
            ))}
          </ul>

          {notYet.length ? (
            <>
              <h4 className="mt-4 text-sm font-semibold text-ink">Not deleted by this</h4>
              <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-ink-soft">
                {notYet.map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
            </>
          ) : null}

          <p className="mt-4 text-sm text-ink-soft">
            Links already emailed to them stop working. If you also keep them somewhere else, such as a connected email platform or your own files, delete them there too.
          </p>

          <label htmlFor="erase-confirm" className="field-label mt-4 block">
            Type DELETE to confirm
          </label>
          <input
            id="erase-confirm"
            className="field mt-2 max-w-xs"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            aria-describedby={error ? "erase-error" : undefined}
          />
          {error ? (
            <p id="erase-error" className="notice notice-error mt-3" role="alert">
              {error}
            </p>
          ) : null}
          <div className="mt-4 flex flex-wrap gap-2">
            <button type="button" className="btn btn-danger-solid btn-sm" disabled={busy || typed.trim() !== "DELETE"} aria-busy={busy} onClick={() => void erase()}>
              {busy ? "Deleting…" : "Delete this person"}
            </button>
            <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => { setOpen(false); setTyped(""); setError(""); }}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
