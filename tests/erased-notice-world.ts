import type { Store } from "@/lib/store";

/** The signed-in owner's store, and what the deletion answers, in place of the session and of the erasure itself. */
export const world: { store: Store | null; notes: string[]; ok: boolean } = { store: null, notes: [], ok: true };

export function studioPath(store: Pick<Store, "sid">, query = "", page = ""): string {
  return `/studio${page ? `/${page}` : ""}?${[`store=${store.sid}`, query].filter(Boolean).join("&")}`;
}
export async function studioView() {
  return { ok: true as const, view: { store: world.store!, role: "owner" as const, stores: [], owned: true } };
}
export async function countStudio() {
  return { ok: true as const };
}
export async function guardStoreWrite(request: Request) {
  return { ok: true as const, store: world.store!, ref: world.store!.email, email: world.store!.email, role: "owner" as const, body: (await request.json()) as Record<string, unknown> };
}
export async function erasePerson() {
  return world.ok ? { ok: true as const, records: 1, notes: world.notes } : { ok: false as const, reason: "incomplete" as const, failed: ["lib/crm.ts"] };
}
