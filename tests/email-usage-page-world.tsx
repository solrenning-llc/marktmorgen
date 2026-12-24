import type { ReactNode } from "react";

/** Synthetic page boundaries, not a Next/auth/provider integration certificate. */
export const world: { used: unknown; throws: boolean; window: string | null; redis: boolean; list: string | null; reads: number; args: unknown[] } = {
  used: 0, throws: false, window: "synthetic-period", redis: true, list: "synthetic-list", reads: 0, args: [],
};
export function reset() { Object.assign(world, { used: 0, throws: false, window: "synthetic-period", redis: true, list: "synthetic-list", reads: 0, args: [] }); }
export function agreementsAllowed() { return false; }
export function requestsOpen() { return false; }
export const MAIL_TEMPLATES = [];
export function serializeMailBlocks() { return ""; }
export function storeBase() { return "https://example.com"; }
export function starterFlows() { return []; }
export function sellsSomething() { return false; }
export function windowId() { return world.window; }
/** The renewal words beside the month's count (357 [ES3]): the synthetic store has no renewing period, so none are drawn. */
export function allowanceWindow() { return null; }
export function opensAgainWords() { return ""; }
export const WHO = [];
export function lookColours() { return { accent: "#000000" }; }
export function aiAvailableFor() { return false; }
export async function aiLeft() { throw Error("AI must not be read in this proof"); }
export function productLink() { return ""; }
export function idsOfKind() { return []; }
export async function readTitles() { return new Map(); }
export async function cookies() { return {}; }
export function redirect() { throw Error("unexpected redirect"); }
export const PLANS_ON_SALE = false;
export function studioPath() { return "/studio"; }
/** Main's email page pays its studio requests before it reads the broadcast heads; both are synthetic here. */
export async function countStudio() { return { ok: true as const }; }
export const viewMay = () => true;
export async function studioView() {
  return { ok: true, view: { role: "editor", stores: [], owned: [], email: "owner@example.com", store: {
    sid: "synthetic-store", listId: world.list, statsId: "synthetic-stats", handle: "harbor", name: "Harbor",
    mail: null, email: "owner@example.com", tier: "pro", subscriptionActive: true, currency: "usd", look: {},
  } } };
}
export function StudioHeader() { return null; }
export function StudioStorePin({ children }: { children: ReactNode }) { return <>{children}</>; }
/** Main's automation draft box (#3458) on the Email page, drawn as nothing here: this world checks the usage line only. */
export function AutomationDraftBox() { return null; }
export function EmailStudio({ used, monthKnown }: { used: number | null; monthKnown: boolean }) {
  return <div id="synthetic-composer" data-used={used === null ? "unknown" : used} data-month-known={String(monthKnown)}>Draft editor preserved</div>;
}
export async function listCounts() { return { total: 0, agreed: 0, left: 0, mailable: 0 }; }
export async function listBroadcastsStrict() { return []; }
export async function readBroadcastHeads() { return { ok: true as const, heads: [] }; }
export function letterIdFor() { return ""; }
export async function publishedLetters() { return new Map(); }
export function broadcastMoney() { return null; }
export function flowMoney() { return null; }
export async function readMailRevenue() { throw Error("no sent email, no revenue read"); }
export async function readMailVisits() { return null; }
export async function readFlowStatsStrict() { return new Map(); }
export async function readFlowListStrict() { return []; }
export function inTrial() { return false; }
export function monthlyAllowance() { return 10_000; }
export function isRedisConfigured() { return world.redis; }
export async function usedThisMonthExact(...args: unknown[]) { world.reads++; world.args = args; if (world.throws) throw Error("synthetic unread counter"); return world.used; }
export function healthId() { return "synthetic-health"; }
export async function listHealth() { return null; }
// #2314's exact read and its table (lib/list-health-read.ts, components/list-health-table.tsx): nothing is read here.
export async function listHealthExact() { return null; }
export function ListHealthTable() { return null; }
export function ListHealthUnread() { return null; }
export async function pauseForSending() { return null; }
export function pauseWords() { return ""; }
export async function pausedFor() { return null; }
export const HEALTH_NOTE = "";
export function healthAdvice() { return null; }
export function healthLevels() { return null; }
export function healthLine() { return ""; }
export const PLAN_TITLES = { creator: "Store", pro: "Studio", scale: "Scale" } as const;
export const PRO_MONTHLY_EMAILS = 10_000, SCALE_MONTHLY_EMAILS = 20_000, TRIAL_MONTHLY_EMAILS = 100, TRIAL_DAYS = 14;
export const PRO_ON_SALE = false;
export function hasPro() { return true; }
export function publishedPriceWords() { return "synthetic price"; }
export function publishedYearSaving() { return 0; }
export function emailEquivalence() { return ""; }
export async function readForms() { return []; }
export async function readFields() { return []; }
export async function readPipelines() { return []; }
export function labeledStages() { return []; }
export async function listDraftsStrict() { return []; }
export function can() { return false; }
export function isBillingConfigured() { return false; }
export function trialOffered() { return false; }
export function planDisputed() { return false; }
export async function listSegments() { return []; }
// The real constants: this proof does not swap them, and the page prints them. A star re-export keeps the stub
// compiling when the page imports another flow-limits constant (MAX_WAIT_DAYS_PER_STEP, #3416); the two limits
// declared below shadow the star export, so the proof still sets them.
export * from "../lib/flow-limits";
export function activeFlowLimit() { return 1; }
export function dailyRunLimit() { return 1; }
export async function listHeld() { return []; }
export async function runsToday() { return null; }
export async function readTeam() { return { members: [] }; }
