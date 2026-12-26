// "See campaign results" in the promotion planner did nothing when the period had no campaign results: it scrolled to
// #numbers-posts, which components/campaign-results.tsx does not draw then. It now moves
// there and focuses the heading when the section is drawn, and says so plainly when it is not.
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { PromotionPlanner } from "@/components/promotion-planner";
import * as jump from "@/lib/campaign-results-jump";
import { CAMPAIGN_RESULTS_ID, NO_CAMPAIGN_RESULTS, showCampaignResults } from "@/lib/campaign-results-jump";
import type { StatsData } from "@/lib/stats";
import { done, is } from "./check";

const calls: string[] = [];
const heading = {
  scrollIntoView: (options: ScrollIntoViewOptions) => calls.push("scroll:" + options.behavior + ":" + options.block),
  focus: (options?: FocusOptions) => calls.push("focus:" + String(options?.preventScroll)),
};
const asked: string[] = [];
is("with the section drawn, it is found", showCampaignResults((id) => { asked.push(id); return heading; }, false), true);
is("it looks for the Campaigns section's heading", asked, [CAMPAIGN_RESULTS_ID]);
is("it scrolls there and puts the focus on the heading", calls, ["scroll:smooth:start", "focus:true"]);
calls.length = 0;
showCampaignResults(() => heading, true);
is("with reduced motion, it jumps without animating", calls[0], "scroll:auto:start");
calls.length = 0;
is("without the section, it says it was not found", showCampaignResults(() => null, false), false);
is("and nothing is scrolled or focused", calls, []);
is("the words say there are no campaign results yet, in plain words", NO_CAMPAIGN_RESULTS.startsWith("No campaign results for this period yet."), true);

// The section's heading is the target and can take the focus.
const results = readFileSync("components/campaign-results.tsx", "utf8");
is("the Campaigns heading carries the id and can be focused", results.includes(`<h3 id="${CAMPAIGN_RESULTS_ID}" tabIndex={-1}`), true);
// The planner wires the button to it and keeps a status line for the answer, empty until pressed.
const planner = readFileSync("components/promotion-planner.tsx", "utf8");
is("the button uses showCampaignResults and says why when it is not found", planner.includes("setNoResults(!showCampaignResults(") && planner.includes("noResults ? CAMPAIGN_RESULTS_WORDS[results]"), true);
// Why the section is not drawn, asked as components/stats-panel.tsx draws it: the ad spend does not read, some payments
// did not (one of them may be a campaign's, with no visit counted), or there is nothing yet. Never "none yet" on a guess.
const named = jump as unknown as { campaignResultsState?: (data: unknown, range: "d7", spends: unknown[] | null) => string; CAMPAIGN_RESULTS_WORDS?: Record<string, string> };
const days = [{ date: "2026-10-16" }];
const quiet = { sales: "ok", partial: false, days, posts: { d7: [], d30: [], d90: [] } };
const post = { campaign: "launch", views: 3, sales: 0, cents: 0, sources: [] };
const spend = { id: "s1", channel: "x", campaign: "launch", from: "2026-10-16", to: "2026-10-16", cents: 500 };
const words = (data: unknown, spends: unknown[] | null) => { const state = named.campaignResultsState?.(data, "d7", spends) ?? ""; return named.CAMPAIGN_RESULTS_WORDS?.[state] ?? null; };
is("nothing yet: it says so", words(quiet, []), NO_CAMPAIGN_RESULTS);
is("a campaign with visits is drawn, so there is nothing to say", words({ ...quiet, posts: { ...quiet.posts, d7: [post] } }, []), "");
is("so is an ad recorded for one", words(quiet, [spend]), "");
is("or for none", words(quiet, [{ ...spend, campaign: "" }]), "");
is("with the ad spend unread it says so, with the way to see them", /ad spend could not be read in full\. Reload/.test(words({ ...quiet, posts: { ...quiet.posts, d7: [post] } }, null) ?? ""), true);
for (const [what, data] of [["not all read", { ...quiet, partial: true }], ["not read at all", { ...quiet, sales: "error" }]] as const)
  is(`with payments ${what} it does not say there are none`, /payments could (not be read in full|be read, so some may be missing)/.test(words(data, []) ?? ""), true);
is("read in part, as on every reload of a store with more than one reading takes, it does not say to reload", /Reload/.test(words({ ...quiet, partial: true }, []) ?? "Reload"), false);
is("not read at all, it does", /Reload to try again/.test(words({ ...quiet, sales: "error" }, []) ?? ""), true);
is("a store that takes no payments yet has none to read", words({ ...quiet, sales: "none" }, []), NO_CAMPAIGN_RESULTS);
const panel = readFileSync("components/stats-panel.tsx", "utf8");
is("the numbers page asks it with what it draws the section with", [/<PromotionPlanner [^>]*results=\{campaignResultsState\(data, range, spendsKnown\)\}/.test(panel), /spendsKnown \? <CampaignResultsPanel data=\{data\} range=\{range\} spends=\{spendsKnown\}/.test(panel)], [true, true]);
is("the planner no longer scrolls to the id on its own", planner.includes('getElementById("numbers-posts")?.scrollIntoView'), false);
const row = { views: 100, sales: 1, cents: 12345, checkouts: 2 };
const data = { sales: "ok", partial: false, currency: "usd", days: [{ date: "2026-10-16" }], products: [{ id: "a", title: "A", d7: row, d30: row, d90: row }], channels: { d7: [], d30: [], d90: [] } } as unknown as StatsData;
const html = renderToStaticMarkup(createElement(PromotionPlanner, { data, range: "d7", products: [{ id: "a", title: "A", url: "https://shop.example/p/a" }] }));
const status = html.match(/<p id="([^"]+-results-status)"[^>]*role="status"[^>]*>([^<]*)<\/p>/);
is("the status line is drawn, empty before the button is pressed", status ? status[2] : null, "");
is("the button is described by that status line", Boolean(status && html.includes(`aria-describedby="${status[1]}">See campaign results`)), true);
done();
