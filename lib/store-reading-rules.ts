/**
 * The figures of a store's readings of its own numbers (lib/store-readings.ts),
 * with nothing that reads: so the help and the pages that say them can import
 * them without the database.
 */

/** Readings a store may take in a UTC day, every page and kind together. */
export const STORE_READINGS_PER_DAY = 8;
/**
 * Of them, the heavy ones: its sales (every PayPal sale and refund record read,
 * lib/read-ceilings.ts SALES_READ_SHAPE). The rest of the day's readings are
 * light. The most the first-payment refund the owner funds allowed
 * (tests/plan-margin.test.ts, sized under US$ 65; inbox C4-18, C4-33), held
 * there: one more a day would pass it. The US$ 66 of 6 November 2026
 * (C4-20261106-2640-DONO-156) is room for picture uploads, not for more of these.
 */
export const HEAVY_READINGS_PER_DAY = 2;
/** How long a reading is shown as it is before it is read again. */
export const READING_FRESH_SECONDS = 600;

/** The rule in plain words, for the help (inbox C4-33 (5)). */
export const READINGS_RULE_WORDS = `Your numbers are read again when you open your studio, at most once every ${READING_FRESH_SECONDS / 60} minutes and up to ${STORE_READINGS_PER_DAY} times a day (UTC), ${HEAVY_READINGS_PER_DAY} of them with your sales. Between readings your studio shows the last one, with the time it was read, unless you changed your Stripe account since, and “Update now” reads them again while the day has a reading left. Once a day's readings are used, your numbers update again at 00:00 UTC; your studio also says when that is on your own clock.`;

/**
 * Whether figures kept from Stripe are of the account the store is on now (#4694): a store that changes its account
 * keeps its statsId, and so its kept figures. One read with no account (null) has none of another's: only what the store
 * sells by PayPal. A copy from before the account was written down says nothing, and is taken as it was: the last of
 * them goes in a day.
 */
export const ofThisAccount = (kept: { account?: unknown } | null, store: { stripeAccountId?: string | null }): boolean =>
  kept?.account == null || kept.account === store.stripeAccountId;
