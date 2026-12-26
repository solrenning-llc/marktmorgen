/**
 * The paces of a press of Play on a lesson video (app/api/store/course/play/route.ts). Each only refuses: a press
 * takes PLAY_REQUEST_UNITS of the store's public requests before its hold, and holds the plan's own hours
 * (lib/watch.ts, holdPlayback). Counted in windows of PLAY_WINDOW_SECONDS from a counter's first press.
 */
export const PLAY_WINDOW_SECONDS = 60 * 60;
/** Presses one connection may make in a window, every store and lesson together. */
export const PLAYS_PER_CONNECTION_WINDOW = 60;
/** Presses one signed-in person (a student or the store's own) may make in a window, in one store. */
export const PLAYS_PER_LEARNER_WINDOW = 20;
/** Presses of a free preview by people who are neither, in one store and window, all connections together. */
export const PREVIEW_PLAYS_PER_STORE_WINDOW = 30;
/**
 * The store's public requests one press is counted as: its reads of the store, the listing, the course, the access
 * and the gate, its three paces, the video's record, the hold and its give-back, and a ticket kept and taken, priced
 * at most at this many later pages (tests/plan-cost-registry.test.ts holds it).
 */
export const PLAY_REQUEST_UNITS = 2;
/** How long the ticket a press leaves for the page it sends the browser back to lasts; it is taken once. */
export const PLAY_TICKET_SECONDS = 2 * 60;
/** A token given again only while it has at least this long left. */
export const PLAY_REUSE_MIN_SECONDS = 2 * 60;
/**
 * One live hold a person a store: pressing lesson after lesson would otherwise hold the store's whole video time. A
 * signed-in person's press with no live token first claims their place for at most PLAY_CLAIM_SECONDS; a press that
 * finds it claimed waits for the other's token, PLAY_CLAIM_POLL_MS at a time and PLAY_CLAIM_WAIT_MS at most.
 */
export const PLAY_CLAIM_SECONDS = 60;
export const PLAY_CLAIM_POLL_MS = 250;
export const PLAY_CLAIM_WAIT_MS = 750;
export const PLAY_CLAIM_READS = PLAY_CLAIM_WAIT_MS / PLAY_CLAIM_POLL_MS;
/**
 * The most a press of Play holds and signs for (the owner's decision of 9 November 2026: a shorter time for each
 * lesson opened, with the worst month's cost and the visible hours unchanged). Asked for whole, one press of a
 * lesson of 3 h 45 min held the Store's month. At half an hour a lesson of up to 15 minutes, with its pauses, plays
 * whole on one press, and eight students can play at once in the Store's 4 hours.
 */
export const PLAY_BLOCK_SECONDS = 30 * 60;
