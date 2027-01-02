/**
 * The Firewall's rate rules in the cost model (docs/security-audit-2026-10-18.md, MM-SA-11): the host charges each
 * request a rule counts and lets through, so a month's worst requests are priced on a line of their own. What they come
 * to is added up here again, apart from the model, from the figures the code keeps.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { STORE_PAGE_SIZE } from "@/lib/catalog";
import { imageUrl } from "@/lib/product-image";
import { photoUrl } from "@/lib/photo-limits";
import { TIERS, monthlyEmails } from "@/lib/plan";
import { STORE_ALLOWANCES } from "@/lib/store-allowance-rules";
import { EXTRA_REQUESTS, VISITS_INCLUDED } from "@/lib/traffic-rules";
import { COST_LINES, firewallRulesCost, nonPayingWorst } from "./plan-cost-registry";
import { RULED_A_PUBLIC_REQUEST, RULED_REQUEST, ruledOwnerRoomRequests, ruledRequestsAVisit } from "./traffic-cost";
import { done, is, part } from "./check";

const near = (a: number, b: number) => Math.abs(a - b) < 1e-9;
const read = (file: string) => readFileSync(join(process.cwd(), file), "utf8");
const audit = read("docs/security-audit-2026-10-18.md");
const RATE = 0.8 / 1e6;

part("The rules, and what they count");
is("the dearest region's price, US$0.80 a million", near(RULED_REQUEST * 1e6, 0.8), true);
is("the audit names the three paths", ["/api/store/", "/api/image/", "/api/photo/"].filter((path) => !audit.includes(`| \`${path}\` |`)), []);
is("a product's picture and the creator's photo are on two of them", [
  imageUrl({ path: "images/a.webp" } as never).startsWith("/api/image/"),
  photoUrl("a").startsWith("/api/photo/"),
], [true, true]);

part("A visit and a public request");
// Three pages counted, the photo, a full page of pictures and four on each of two more: 36. Ten minutes of a talking
// room are 120 looks and the leave to look, counted as 2.6 visits: 46.5 each, which is more.
is("a visitor's own requests are fewer than a visit's worth of the live room", 3 + 1 + STORE_PAGE_SIZE + 8 < 121 / 2.6, true);
is("a visit is taken at the live room's", near(ruledRequestsAVisit(), 121 / 2.6), true);
is("a public request: itself, the count and four pictures", RULED_A_PUBLIC_REQUEST, 6);

is("the creator's own room, eight hours every day: 121 requests each ten minutes", ruledOwnerRoomRequests(32), 32 * 8 * 6 * 121);

part("The month");
for (const tier of TIERS) {
  const figures = STORE_ALLOWANCES[tier];
  const none = { ...figures };
  for (const kind of Object.keys(none) as (keyof typeof none)[]) none[kind] = 0;
  const units = Object.values(figures).reduce((sum, n) => sum + n, 0);
  const still = firewallRulesCost(0, 0, none, 0);
  const line = COST_LINES.find((entry) => entry.id === "firewall-rules")!.monthlyUsd(tier);
  // One request in eight of the three a visit may make is read once more, at the public pages' 95% (lib/page-read.ts).
  is(`${tier}: every visit, with its readings`, firewallRulesCost(VISITS_INCLUDED[tier], 0, none, 0) - still >= VISITS_INCLUDED[tier] * (121 / 2.6 + 3 * 6 + (3 / 8) * 0.9) * RATE, true);
  is(`${tier}: every public request past them`, firewallRulesCost(0, EXTRA_REQUESTS[tier], none, 0) - still >= EXTRA_REQUESTS[tier] * 6 * RATE, true);
  // A studio page counts four units and may show the pictures of fifty products.
  is(`${tier}: every unit of every figure, and the pictures of the products on the studio's pages`, near(firewallRulesCost(0, 0, figures, 0) - still, (units + (figures.studio / 4) * 50) * RATE), true);
  is(`${tier}: the six pictures that the text of each monthly email may hold`, near(firewallRulesCost(0, 0, none, monthlyEmails(tier)) - still, monthlyEmails(tier) * 6 * RATE), true);
  // With no visit at all: four answers an hour of the calendar, the studio's never-paused requests, and the creator's own room.
  is(`${tier}: the calendar's answers, the never-paused requests and the creator's own room`, still > (31 * 24 * 4 + 32 * 8 * 6 * 121) * RATE && still < 300_000 * RATE, true);
  is(`${tier}: the line is all of them (US$${line.toFixed(3)} a month)`, near(line, firewallRulesCost(VISITS_INCLUDED[tier], EXTRA_REQUESTS[tier], figures, monthlyEmails(tier))), true);
}
is("a store that pays nothing has them too, at the trial's figures", [nonPayingWorst() > 0, read("tests/plan-cost-registry.ts").includes("+ firewallRulesCost(TRIAL_VISITS, TRIAL_EXTRA_REQUESTS, allowances, TRIAL_MONTHLY_EMAILS)")], [true, true]);

done();
