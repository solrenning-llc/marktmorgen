/**
 * The plan a creator is offered is named by PLAN_TITLES wherever it is chosen
 * (#4499, Codex X5; Claude 4 3Kc's LEVE on #5287): the public platform pages'
 * plan tag and the studio's card that starts a plan read PLAN_TITLES.pro, so
 * they say "Studio", as the pricing page, the privacy policy and the two FAQs
 * do, and never "Pro",
 * which stays the internal billing id. Checked on the source of the two
 * places, since the studio page needs a signed-in store to draw.
 */
import { readFileSync } from "node:fs";
import { communityWords } from "@/lib/buyer-words/community";
import { PLAN_TITLES } from "@/lib/plan";
import { LANGUAGE_CODES } from "@/lib/store-language";
import { done, is } from "./check";

const topic = readFileSync("components/topic-page.tsx", "utf8");
const privacy = readFileSync("app/privacy/page.tsx", "utf8");
const studio = readFileSync("app/studio/page.tsx", "utf8");
const from = studio.indexOf("{PRO_ON_SALE ? (");
const card = from < 0 ? "" : studio.slice(from, studio.indexOf("{/* Said, not sold", from));

is("the plan is called Studio, not Pro (the name these places read)", PLAN_TITLES.pro, "Studio");
is("the platform pages' plan tag reads PLAN_TITLES.pro, never a typed \"Pro\"", [/>Pro</.test(topic), topic.includes('tag tag-brand">{PLAN_TITLES.pro}<')], [false, true]);
is("the studio's start-a-plan card was found", card.length > 200, true);
is("the studio's start-a-plan card heads and labels the plan with PLAN_TITLES.pro, never a typed \"Pro\"", [/\bPro\b/.test(card.replace(/PLAN_TITLES\.pro/g, "")), (card.match(/PLAN_TITLES\.pro/g) ?? []).length >= 3], [false, true]);

is("the privacy policy names the plan with PLAN_TITLES.pro, never a typed \"Pro\" (Claude 4 AC's LEVE on #5287)", [/\bPro\b/.test(privacy.replace(/PLAN_TITLES\.pro/g, "")), (privacy.match(/PLAN_TITLES\.pro/g) ?? []).length >= 2], [false, true]);

// Everywhere else the studio, the emails' notes and the terms spoke of "Pro" (#5010, row 166): no word a person reads
// there names the plan so. Comments are left out, and so is the billing identity (PLAN_NAMES, on Stripe's invoice).
const read = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
for (const file of [
  "app/studio/page.tsx",
  "app/studio/email/page.tsx",
  "app/terms/page.tsx",
  "app/privacy/page.tsx",
  "components/community-studio.tsx",
  "components/domain-editor.tsx",
  "components/email-studio.tsx",
  "components/look-editor.tsx",
  "components/outreach-studio.tsx",
  "components/plan-fit-calculator.tsx",
  "components/product-update-box.tsx",
  "components/review-studio.tsx",
  "components/topic-page.tsx",
  "lib/broadcasts.ts",
  "lib/buyer-words/community.ts",
  "lib/checkup-rules.ts",
  "lib/community-mail.ts",
  "lib/product-updates.ts",
]) {
  is(`${file} never calls the plan "Pro"`, read(file).match(/.{0,40}(?<![\w$.])Pro(?![\w]).{0,40}/g) ?? [], []);
}

// The community's own words, read by the store's owner in every language: typed there, so held to the plans' titles.
for (const code of LANGUAGE_CODES) {
  const words = communityWords(code);
  is(`${code}: emailing an announcement is part of the plans by their titles`, [words.emailNeedsPro, words.notices.noemail].map((text) => [PLAN_TITLES.pro, PLAN_TITLES.scale].every((title) => text.includes(title))), [true, true]);
}

done();
