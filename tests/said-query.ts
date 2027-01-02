/**
 * The query a studio page gets when one of our own routes sends the creator there with these outcomes for this store:
 * signed by the real lib/said-here.ts, as `away` does (lib/studio-route.ts). For tests that draw a page after an action.
 */
import { withSaid } from "@/lib/said-here";

export const saidQuery = (query: Record<string, string>, store: string): Record<string, string> =>
  Object.fromEntries(new URL(withSaid(`/studio?${new URLSearchParams({ ...query, ...(store ? { store } : {}) })}`), "https://marktmorgen.com").searchParams);
