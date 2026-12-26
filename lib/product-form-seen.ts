/**
 * A save of the product form over a product that changed since the form was opened: in another tab, on another
 * device, by a team member, through the API. It used to be taken, and put back what the form had loaded: a yearly
 * price or a description saved in between was gone without a word.
 *
 * Asked under the store's lock, with the product as it is there (lib/store.ts editProduct). The save is refused only
 * when a field, or the description, changed since the form was opened and this save would put something else over it:
 * the same save sent again is still taken, whether its reply was lost or it stopped after some of its fields.
 */
import { createHash } from "node:crypto";
import type { Listing, Product } from "@/lib/catalog";
import { readAbout } from "@/lib/product-about";
import { productFormMark } from "@/lib/product-form-mark";
import type { Store } from "@/lib/store";

/** A description's mark, sent with its words when the form reads them. "" is no description. */
export function aboutMark(words: string): string {
  return words ? createHash("sha256").update(words).digest("hex").slice(0, 32) : "";
}

/** The one read a save of the form adds: the description as it is, to compare (tests/plan-cost-registry.ts). */
export const SEEN_ABOUT_READS = 1;

/** What the form says it was opened with: the fields' mark and, when it showed the description, that one's. */
export type SeenForm = { product: string; about?: string };

/** Read from a request: null when a screen older than this check sent nothing, "bad" when it is not one. */
export function readSeen(raw: unknown): SeenForm | null | "bad" {
  if (raw === undefined) return null;
  if (typeof raw !== "object" || raw === null) return "bad";
  const { product, about } = raw as Record<string, unknown>;
  if (typeof product !== "string" || (about !== undefined && typeof about !== "string")) return "bad";
  return about === undefined ? { product } : { product, about };
}

/** `unshown`: nothing changed, but the save would go over a description that could not be shown when the form was opened. */
export type ChangedSince = { product: Product; about: string; unshown: boolean };

/** A mark's fields, each as text; null when it is not one. */
function fieldsOf(mark: string): string[] | null {
  try {
    const fields = JSON.parse(mark) as unknown;
    return Array.isArray(fields) ? fields.map((field) => JSON.stringify(field)) : null;
  } catch {
    return null;
  }
}

/**
 * What is saved now when this save must not go over it, or null when it may. `writes` is what the save puts beside
 * the fields of `next`: undefined for what it leaves alone. A description that cannot be read throws: nothing is saved.
 */
export async function changedSince(
  seen: SeenForm,
  store: Pick<Store, "statsId">,
  now: Product,
  next: Product,
  writes: { intro?: Listing["intro"]; yearly?: Listing["yearly"]; about?: string },
): Promise<ChangedSince | null> {
  const { intro = now.intro, yearly = now.yearly } = writes;
  const opened = fieldsOf(seen.product);
  const left = fieldsOf(productFormMark({ ...next, intro, yearly }));
  const fields = fieldsOf(productFormMark(now))!.some((field, i) => field !== opened?.[i] && field !== left?.[i]);
  if (!fields && writes.about === undefined) return null;
  const about = now.about ? await readAbout(store.statsId, now.id) : "";
  // A form that could not read the description says nothing of it: over one that is there, it was never shown.
  const unshown = seen.about === undefined && about !== "";
  const words = writes.about !== undefined && about !== writes.about && (unshown || (seen.about !== undefined && aboutMark(about) !== seen.about));
  return fields || words ? { product: now, about, unshown: !fields && unshown } : null;
}
