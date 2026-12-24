import type { Metadata } from "next";
import "../home.css";
import { MorningHeader } from "@/components/morning-header";
import { MORNING_FONTS } from "@/components/morning-fonts";
import { SiteFooter } from "@/components/site-footer";
import { StartQuiz } from "@/components/start-quiz";
import { quizFacts } from "@/lib/start-quiz-facts";

export const metadata: Metadata = {
  title: "Where should I start? — Marktmorgen",
  description: "Three short questions about what you sell, and the pages, the template and the plan to start with. Nothing you choose is sent or kept.",
  alternates: { canonical: "/start-here" },
};

/**
 * "Where should I start?" (562 [QZ1], unit 1): three questions answered in the browser (components/start-quiz.tsx,
 * lib/start-quiz.ts), with the pages, the template and the plan to start from. No email, no cookie, nothing sent.
 */
export default function StartHerePage() {
  return (
    <div className={`${MORNING_FONTS} hm hm-page`}>
      <MorningHeader />
      <main id="content" tabIndex={-1} className="mx-auto max-w-6xl px-4 pb-20 pt-8 sm:px-8">
        <header className="max-w-3xl">
          <h1 className="t-h1">Where should I start?</h1>
          <p className="mt-3 max-w-[46ch] text-lg">Three short questions about what you sell. The answer shows the pages to read, the template to start from and the plan that has it.</p>
          <p className="mt-2">No email needed. Your answers stay in this browser: they are not sent or kept.</p>
        </header>
        <StartQuiz facts={quizFacts()} />
      </main>
      <div className="hm-foot"><SiteFooter morning /></div>
    </div>
  );
}
