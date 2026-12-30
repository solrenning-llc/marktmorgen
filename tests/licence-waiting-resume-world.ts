/** Only the signed-in studio boundary is synthetic; the route, store, catalog and key delivery run unchanged. */
import type { NextRequest } from "next/server";
export const owner = "keys-resume@example.test";
export async function guardStoreWrite(request: NextRequest) {
  return { ok: true as const, ref: owner, body: await request.json() };
}
export function text(value: unknown, most: number): string {
  return typeof value === "string" ? value.slice(0, most) : "";
}
export async function jsonAccess(): Promise<Response> {
  throw new Error("This test only exercises the signed-in upload POST");
}
