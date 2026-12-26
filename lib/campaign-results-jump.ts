/**
 * "See campaign results" in the promotion planner (components/promotion-planner.tsx) moves to the Campaigns section
 * (components/campaign-results.tsx, #numbers-posts). That section is drawn only when the period has a campaign row or a
 * recorded ad; before, with none, the button did nothing at all. Now it either moves there
 * and puts the focus on the section's heading, so a keyboard or screen-reader user lands there too (2.4.3), or says
 * plainly that there are no campaign results for this period yet.
 */
import type { AdSpend } from "@/lib/ad-spend-rules";
import { campaignResultsFrom } from "@/lib/campaign-results";
import type { StatsData } from "@/lib/stats";

export const CAMPAIGN_RESULTS_ID = "numbers-posts";

export const NO_CAMPAIGN_RESULTS = "No campaign results for this period yet. They show up below once a visit or a payment comes from one of your campaign links.";

/**
 * The section is also left out while the ad spend does not read (components/stats-panel.tsx draws it only with the
 * spend known): the campaigns may have visits and payments then, so "none yet" would be untrue. Nor is it known while
 * the period's payments did not all read: one of them may have come from a campaign with no visit counted. The planner
 * says these instead, with the way to see them when there is one: a store with more payments than one reading takes
 * (lib/stats.ts) is in part on every reload.
 */
export const CAMPAIGN_RESULTS_HIDDEN = "Campaign results are not shown while ad spend could not be read in full. Reload to try again.";
export const CAMPAIGN_PAYMENTS_UNREAD = "No campaign results to show: this period's payments could not be read in full, so some may be missing. Reload to try again.";
export const CAMPAIGN_PAYMENTS_PART = "No campaign results to show: only part of this period's payments could be read, so some may be missing.";

/** Whether the Campaigns section is drawn for this period and, when it is not, why. `spends` is null while they do not read. */
export type CampaignResultsState = "drawn" | "spend" | "payments" | "part" | "none";

export function campaignResultsState(data: Pick<StatsData, "sales" | "partial" | "posts" | "days">, range: "d7" | "d30" | "d90", spends: AdSpend[] | null): CampaignResultsState {
  if (!spends) return "spend";
  const report = campaignResultsFrom(data, range, spends);
  if (report && (report.rows.length || report.unassignedAds)) return "drawn";
  if (data.sales === "error") return "payments";
  return data.partial ? "part" : "none";
}

/** What the planner says when the section is not on the page; nothing once it is. */
export const CAMPAIGN_RESULTS_WORDS: Record<CampaignResultsState, string> = {
  drawn: "",
  spend: CAMPAIGN_RESULTS_HIDDEN,
  payments: CAMPAIGN_PAYMENTS_UNREAD,
  part: CAMPAIGN_PAYMENTS_PART,
  none: NO_CAMPAIGN_RESULTS,
};

type Heading = { scrollIntoView(options: ScrollIntoViewOptions): void; focus(options?: FocusOptions): void };

/** Moves to the Campaigns section when it is on the page; false when it is not, so the caller says so. */
export function showCampaignResults(find: (id: string) => Heading | null, reduceMotion: boolean): boolean {
  const heading = find(CAMPAIGN_RESULTS_ID);
  if (!heading) return false;
  heading.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
  heading.focus({ preventScroll: true });
  return true;
}
