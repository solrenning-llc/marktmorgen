import type { Metadata } from "next";
import Link from "next/link";
import { Icon, iconFor } from "@/components/icons";
import { RevealOnScroll } from "@/components/home-parts";
import { SiteFooter } from "@/components/site-footer";
import { SiteNav } from "@/components/site-nav-server";
import { HelpSearch } from "@/components/help-search";
import { CopyLink } from "@/components/copy-link";
import { HELP_SECTIONS, answerId } from "@/lib/help-content";
import { HELP_AREAS } from "@/lib/help-areas";
import { datedAnswers, helpAnswerPath, helpDay, newestAnswers, recentlyUpdated } from "@/lib/help-pages";
import { HELP_DATES } from "@/lib/help-dates";

export const metadata: Metadata = {
  title: "Help center — Marktmorgen",
  description:
    "Straight answers about the store, the money, the files and what the subscription buys. If an answer is “not yet,” it says not yet.",
};

/** Each answer's question by its id, for the area links. */
const questionOf = new Map(HELP_SECTIONS.flatMap((section) => section.items.map((item) => [answerId(item.q), item.q] as const)));

export default function HelpPage() {
  return (
    <div className="flex min-h-screen flex-col bg-paper text-ink">
      <RevealOnScroll />
      <SiteNav />

      <main id="content" className="flex-1">
        {/*
          A help centre opens in daylight. Somebody who is here is stuck, and
          a dark, ceremonial banner is the wrong greeting for that; the search
          field is what they need, so it is the largest thing on the screen.
        */}
        <section className="surface-dawn border-b border-line">
          <div className="container-page py-14 sm:py-18">
            <p className="eyebrow">Help center</p>
            <h1 className="t-h1 mt-4">
              How can we <span className="serif font-normal text-violet-deep">help?</span>
            </h1>
            <p className="t-lead mt-5 max-w-2xl text-ink-soft">
              Every answer here is about the product as it is today. Where the answer is &ldquo;not yet,&rdquo; it says
              not yet.
            </p>
            <p className="mt-3">
              Bought something from a creator here?{" "}
              <Link href="/help/buyers" className="link font-medium">Help for buyers</Link>
            </p>
            <p className="mt-3">
              Publication checks, buyer reviews and reporting:{" "}
              <Link href="/help/trust-and-safety" className="link font-medium">Trust and safety</Link>
            </p>
            <HelpSearch />
          </div>
        </section>

        {/*
          One link per area of the studio (564 [HC1]), each to the answer for its main task, so a creator who knows where they
          are in the studio finds its help without guessing a search word. The list comes from lib/help-areas.ts, which a test
          keeps in step with the studio's own screens; the link says the area and the question, so it makes sense on its own.
        */}
        <nav aria-labelledby="help-areas-title" className="container-page pt-14 sm:pt-18" data-help-areas>
          <h2 id="help-areas-title" className="t-section">Help for each part of your studio</h2>
          <ul className="mt-5 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
            {[...HELP_AREAS]
              .filter((area) => questionOf.has(area.answer))
              .sort((a, b) => a.name.localeCompare(b.name, "en-US"))
              .map((area) => (
              <li key={area.folder} className="min-w-0">
                <a
                  href={`#${area.answer}`}
                  className="flex min-h-11 items-start gap-3 rounded-[var(--r-md)] border border-line bg-white px-4 py-3 hover:border-line-strong"
                >
                  <Icon name={area.icon} size={20} className="mt-0.5 shrink-0 text-violet-deep" />
                  <span className="flex min-w-0 flex-col">
                    <span className="font-semibold text-ink">{area.name}</span>
                    <span className="text-sm text-ink-soft">{questionOf.get(area.answer)}</span>
                  </span>
                </a>
              </li>
            ))}
          </ul>
        </nav>

        {/* What is new in the help center, and what changed (564 [HC1]): the dates come from lib/help-dates.ts, never from a guess. */}
        <div className="container-page grid gap-8 pt-12 sm:grid-cols-2" data-help-recent>
          {[
            { id: "help-new-title", title: "New answers", rows: newestAnswers(datedAnswers(HELP_DATES)), day: "created" as const },
            { id: "help-updated-title", title: "Recently updated", rows: recentlyUpdated(datedAnswers(HELP_DATES)), day: "updated" as const },
          ].map((list) =>
            list.rows.length ? (
              <section key={list.id} aria-labelledby={list.id}>
                <h2 id={list.id} className="t-section">{list.title}</h2>
                <ul className="mt-3 space-y-1">
                  {list.rows.map((row) => (
                    <li key={row.id} className="flex flex-wrap items-baseline gap-x-3">
                      <Link href={helpAnswerPath(row.section, row.id)} className="inline-flex min-h-11 items-center text-ink underline underline-offset-4 hover:text-violet-deep">
                        {row.q}
                      </Link>
                      <time dateTime={row[list.day]} className="text-sm text-ink-soft">{helpDay(row[list.day])}</time>
                    </li>
                  ))}
                </ul>
              </section>
            ) : null,
          )}
        </div>

        <div className="container-page grid gap-10 py-14 sm:py-20 lg:grid-cols-[15rem_1fr] lg:gap-16">
          <nav aria-label="Help sections" className="min-w-0 lg:sticky lg:top-24 lg:self-start">
            <p className="text-[0.8125rem] font-semibold uppercase tracking-[0.14em] text-ink-mute">Sections</p>
            <ul className="mt-3 flex gap-2 overflow-x-auto pb-2 lg:block lg:space-y-1 lg:overflow-visible lg:pb-0">
              {HELP_SECTIONS.map((section) => (
                <li key={section.id} className="shrink-0">
                  <a
                    href={`#${section.id}`}
                    className="flex min-h-[44px] items-center gap-2.5 rounded-[var(--r-md)] border border-line bg-white px-3 text-[0.9375rem] font-medium text-ink-soft transition-colors hover:border-line-strong hover:text-ink lg:border-transparent lg:bg-transparent lg:hover:bg-white"
                  >
                    <Icon name={iconFor(section.emoji)} size={18} className="text-violet-deep" />
                    {section.title}
                  </a>
                </li>
              ))}
            </ul>
          </nav>

          <div className="min-w-0 space-y-16">
            {HELP_SECTIONS.map((section) => (
              <section key={section.id} id={section.id} data-help-section className="reveal scroll-mt-24">
                <div className="flex items-start gap-4">
                  <span className="icon-tile">
                    <Icon name={iconFor(section.emoji)} size={22} />
                  </span>
                  <div>
                    <h2 className="t-section">{section.title}</h2>
                    <p className="mt-1 text-ink-soft">{section.blurb}</p>
                  </div>
                </div>

                <div className="mt-6 divide-y divide-line overflow-hidden rounded-[var(--r-lg)] border border-line bg-white">
                  {section.items.map((item) => (
                    <details key={item.q} id={answerId(item.q)} data-help-item className="group scroll-mt-24">
                      <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-6 px-5 py-5 font-semibold text-ink hover:bg-paper focus-visible:[outline-offset:-3px]! sm:px-6 [&::-webkit-details-marker]:hidden">
                        <span id={`${answerId(item.q)}-q`}>{item.q}</span>
                        <span aria-hidden="true" className="grid h-8 w-8 shrink-0 place-items-center rounded-full border border-line text-ink-soft group-open:border-violet-brand group-open:text-violet-deep">
                          <Icon name="plus" size={16} className="group-open:hidden" />
                          <Icon name="minus" size={16} className="hidden group-open:block" />
                        </span>
                      </summary>
                      <div className="space-y-3 px-5 pb-6 sm:px-6">
                        {item.a.map((paragraph) => (
                          <p key={paragraph} className="leading-relaxed text-ink-soft">
                            {paragraph}
                          </p>
                        ))}
                        <p className="flex flex-wrap items-center gap-x-4">
                          <CopyLink id={answerId(item.q)} />
                          <Link
                            href={helpAnswerPath(section.id, answerId(item.q))}
                            // The question is part of the name, so a list of links tells them apart (WCAG 2.4.9; #4652).
                            id={`${answerId(item.q)}-page`}
                            aria-labelledby={`${answerId(item.q)}-page ${answerId(item.q)}-q`}
                            className="inline-flex min-h-11 items-center text-sm font-medium text-violet-deep underline underline-offset-4"
                          >
                            This answer on its own page
                          </Link>
                        </p>
                      </div>
                    </details>
                  ))}
                </div>
              </section>
            ))}

            <section className="reveal card flex flex-col gap-6 p-7 sm:flex-row sm:items-center sm:justify-between sm:p-9">
              <div>
                <h2 className="t-section">Still stuck?</h2>
                <p className="mt-2 max-w-md text-ink-soft">
                  Write to us. A person reads it, and you will get an answer even if the answer is that we have not built
                  that part yet.
                </p>
                <p className="mt-4 text-sm text-ink-mute">
                  Looking for the rules instead?{" "}
                  <Link href="/terms" className="link font-medium">
                    Terms
                  </Link>
                  ,{" "}
                  <Link href="/privacy" className="link font-medium">
                    Privacy
                  </Link>{" "}
                  and{" "}
                  <Link href="/refunds" className="link font-medium">
                    Refunds
                  </Link>
                  .
                </p>
              </div>
              <a href="mailto:support@marktmorgen.com" className="btn btn-primary shrink-0">
                <Icon name="mail" size={18} />
                Email support
              </a>
            </section>
          </div>
        </div>
      </main>

      <SiteFooter />
    </div>
  );
}
