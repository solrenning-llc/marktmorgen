/**
 * What a save of the studio's product form says of the form as it was opened (issue #4165; lib/store.ts, ProductEditBase):
 * the fields as they were, and `tried`, those that this save changes or that an earlier save of the product changed
 * without the creator being told how it ended. That one may have been written, so a field typed back as it was opened
 * is then a change. A save that was refused wrote nothing, and leaves nothing to remember.
 */
export function editBase(payload: Record<string, unknown>, opened: Record<string, unknown>, untold: ReadonlySet<string> = new Set()): Record<string, unknown> & { tried: string[] } {
  const changed = Object.keys(payload).filter((field) => JSON.stringify(payload[field]) !== JSON.stringify(opened[field]));
  return { ...opened, tried: [...new Set([...untold, ...changed])] };
}

/** How a save ended for the form: written, refused with nothing written, or not known. */
export type SaveEnd = "saved" | "refused" | "unknown";

/**
 * Read from the answer (app/api/store/product/route.ts). Refused only when the server says why, and does not say that
 * part of the save was written (`partly`): any other answer, and none at all, leaves the product's state unknown.
 */
export function saveEnd(status: number, data: { ok?: unknown; error?: unknown; partly?: unknown } | null): SaveEnd {
  if (data?.ok === true) return "saved";
  return status >= 400 && status < 500 && typeof data?.error === "string" && data.partly !== true ? "refused" : "unknown";
}

/**
 * Keeps, by product, the fields of saves whose end is not known: until a save that sends them is confirmed, and past
 * the form being closed and opened again, since what it shows may be older than what was written.
 */
export function noteSave(untold: Map<string, Set<string>>, id: string, payload: Record<string, unknown>, tried: readonly string[], end: SaveEnd): void {
  if (end === "refused") return;
  const left = end === "unknown" ? tried : [...(untold.get(id) ?? [])].filter((field) => !(field in payload));
  if (left.length > 0) untold.set(id, new Set(left));
  else untold.delete(id);
}
