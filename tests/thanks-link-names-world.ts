/**
 * lib/upsell.ts as it is, except funnelView, which answers what the test says was taken after paying
 * (tests/thanks-link-names.test.ts) instead of asking Stripe. Test-only.
 */
import type { FunnelView } from "../lib/upsell";

export * from "../lib/upsell";

export const NOTHING_TAKEN: FunnelView = { offer: null, taken: [], notes: [], declined: [] };

let view = NOTHING_TAKEN;

export function answerFunnel(next: FunnelView): void {
  view = next;
}

export async function funnelView(): Promise<FunnelView> {
  return view;
}
