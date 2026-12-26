/** Stands in for lib/auto-captions.ts: what ordering AI captions answered, and what it was asked for. Synthetic data only. */
export const world: { answer: Record<string, unknown>; asked: unknown[][] } = { answer: { ok: false, reason: "off" }, asked: [] };

export async function requestAutoCaptions(_store: unknown, pathname: string, spoken: string, also: string[]): Promise<Record<string, unknown>> {
  world.asked.push([pathname, spoken, also]);
  return world.answer;
}

export async function autoQuote(): Promise<null> {
  return null;
}

export async function autoWriting(): Promise<string[]> {
  return [];
}
