/**
 * What the product form shows of a product, as one text: two readings with the same mark have the same words and
 * prices in the form. The studio sends the mark of what it opened, so a save over something it never showed is
 * refused (lib/product-form-seen.ts). The long description has a mark of its own, read with it. Pure: the form and
 * the server make it the same way.
 */
import type { Listing } from "@/lib/catalog";

export type FormProduct = Pick<Listing, "title" | "summary" | "priceCents" | "recurring" | "intro" | "yearly" | "pwyw">;

export function productFormMark(product: FormProduct): string {
  const { recurring, intro, yearly, pwyw } = product;
  return JSON.stringify([
    product.title,
    product.summary,
    product.priceCents,
    recurring ? [recurring.interval, recurring.every ?? 1, recurring.trialDays, recurring.payments] : null,
    intro ? [intro.cents, intro.count] : null,
    yearly ? yearly.cents : null,
    pwyw ? pwyw.suggestedCents : null,
  ]);
}
