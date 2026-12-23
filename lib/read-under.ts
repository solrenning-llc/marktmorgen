/**
 * Whose money a kept reading is.
 *
 * A store's figures read from its Stripe account are kept a few minutes, or a day, under the store's own numbers id,
 * which stays the same when the creator connects another Stripe account or changes the store's currency. So each copy
 * says which account and currency it was read under, and is a copy only for that same pair: any other, or one that does
 * not say, is none at all, and is read again under the rules of a copy that is not there (#4694, #4701, #4707).
 *
 * The mark is in the copy, not in its key, so an erasure still finds every copy by its one key.
 */
import { UnknownReplyError } from "@/lib/redis-reply";
import type { Store } from "@/lib/store";

export type MoneyStore = Partial<Pick<Store, "stripeAccountId" | "currency">>;

/** The account and the currency a store's money is read under now. */
export const readUnder = (store: MoneyStore): string => JSON.stringify([store.stripeAccountId ?? "", store.currency ?? ""]);

/** A reading as text to keep, saying what it was read under. */
export const underText = (store: MoneyStore, value: object): string => JSON.stringify({ ...value, under: readUnder(store) });

/** What a kept text holds, without its mark; null when it was read under another account or currency, or does not say. Throws when it is not a JSON object. */
export function keptUnder(store: MoneyStore, text: string): Record<string, unknown> | null {
  const parsed: unknown = JSON.parse(text);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new UnknownReplyError("a kept reading");
  const { under, ...value } = parsed as Record<string, unknown>;
  return under === readUnder(store) ? value : null;
}
