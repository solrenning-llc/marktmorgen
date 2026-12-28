/**
 * How the studio's requests are counted against a store's window
 * (lib/store-allowance-rules.ts, kind "studio"; lib/studio-route.ts).
 *
 * A request from the studio's own code is one; a page of the studio drawn
 * reads far more (the store, its plan, its products, its numbers) and is
 * STUDIO_PAGE_UNITS. What the owner needs to pay, leave or take their data
 * away is never refused by the window's figure: moving to a larger plan,
 * cancelling, deleting the store, downloading its data, and leaving a team
 * or choosing a store in the switcher. Those have ESSENTIAL_PER_DAY a store
 * a day instead, which tests/plan-cost-registry.ts prices with the rest.
 */
import type { Need } from "@/lib/studio-route";

export const STUDIO_PAGE_UNITS = 4;
/**
 * A search of the studio's one search box (766 [STN13]; app/api/store/studio-search) is this many of the store's
 * studio requests, taken before it reads: the request itself and one exact read of every product's name, up to
 * MAX_PRODUCTS of them, with its two counters (held in tests/stn13-studio-search.test.ts and
 * tests/plan-cost-registry.ts, line studio).
 */
export const STUDIO_SEARCH_UNITS = 2;
/**
 * Studio requests choosing another Meta ad account is counted as, all taken with the first before anything is read
 * (guardStoreWrite's `units`; issue #5894): the choice, the read of the new account it starts at once, and the view and
 * the spend lines answered after it: 41 commands, sent and run inside their scripts, with the take and lockedUntil a
 * studio request carries (50 pressed by someone on the team, with their line in the activity log,
 * which is priced apart), held in tests/studio-route-units.test.ts. It takes no store lock
 * (the choice is a script, and the read's own mark answers "busy" at once, with no wait), so no lock's wait is left
 * out; the test counts the store's lock taken 0 times. One studio request prices 27 commands
 * (tests/plan-cost-registry.ts UNIT_COST.studio); two price 54. Its bytes are not held here: an account with many
 * campaigns moves more than the 50 kB a studio request prices (issue #6060).
 */
export const META_ACCOUNT_UNITS = 2;
export const ESSENTIAL_NEEDS: readonly Need[] = ["billing", "delete", "export", "member"];
export const ESSENTIAL_PER_DAY = 10;
