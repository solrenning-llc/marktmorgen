/**
 * A long daily walk that ends in time and goes on the next day (#4583): the places are visited in order from just
 * after `after`, the last place an earlier run reached, wrapping round to the start, until `until` has passed. Each
 * place is visited at most once a run, and `last` is the one to go on from. `places` is sorted; `visit` keeps its own
 * errors. A place that is no longer in the list is fine: the walk goes on from the first one after it.
 */
export type WalkedOn = { reached: number; of: number; last: string | null };

export async function walkOn(places: readonly string[], after: string | null, until: number, visit: (place: string) => Promise<void>): Promise<WalkedOn> {
  const from = after === null ? 0 : Math.max(0, places.findIndex((place) => place > after));
  let reached = 0;
  let last: string | null = null;
  while (reached < places.length && Date.now() < until) {
    last = places[(from + reached) % places.length];
    reached += 1;
    await visit(last);
  }
  return { reached, of: places.length, last };
}
