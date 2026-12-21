/**
 * A page of its own for each section and each answer of the help center
 * (lib/help-pages.ts, app/help/[section], app/help/[section]/[answer]; 564
 * [HC1], second complement; added 12 November 2026). Checked with the real
 * content and the real pages drawn on the server:
 *
 *   - every section and every answer has exactly one address, and the
 *     sitemap lists them all;
 *   - an answer page has the trail (Help center › section › the question,
 *     marked current), the question as its only h1, the answer word for word,
 *     its own title and description, and the other answers of its section;
 *   - a section page links every answer with its first line;
 *   - an unknown section or answer is "not found", never another page;
 *   - the summary is the answer's own first sentence, or its first words cut
 *     at a word, never longer than a search result shows;
 *   - each answer on /help links to its own page, and the old /help#id
 *     anchors stay;
 *   - "Copy link" and "Print" on an answer's page work once scripts run and
 *     are not offered before; printed, the answer stands alone.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { HELP_SECTIONS, answerId } from "@/lib/help-content";
import { SUMMARY_CHARS, answerDescription, answerSummary, helpAnswer, helpAnswerPath, helpPagePaths } from "@/lib/help-pages";
import HelpSectionPage, { generateMetadata as sectionMeta } from "@/app/help/[section]/page";
import HelpAnswerPage, { generateMetadata as answerMeta, generateStaticParams as answerParams } from "@/app/help/[section]/[answer]/page";
import * as sectionRoute from "@/app/help/[section]/page";
import * as answerRoute from "@/app/help/[section]/[answer]/page";
import HelpPage from "@/app/help/page";
import sitemap from "@/app/sitemap";
import { NotFoundError } from "./help-pages-navigation";
import { readFileSync } from "node:fs";
import Link from "next/link";
import { HelpAnswerTools } from "@/components/help-answer-tools";
import { HelpTopics } from "@/components/help-topics";
import { filterTopics } from "@/lib/help-topics-rules";
import { helpTopics } from "@/lib/help-pages";
import { HELP_AREAS } from "@/lib/help-areas";
import { SITE_OG_IMAGE } from "@/lib/site-og";
import { PLANS_ON_SALE } from "@/lib/opening";
import { find, mount, texts } from "./client-hooks";
import { done, is, part } from "./check";

// One pass, so "&amp;lt;" becomes "&lt;" and is never decoded twice.
const ENTITIES: Record<string, string> = { "&#x27;": "'", "&quot;": '"', "&amp;": "&", "&lt;": "<", "&gt;": ">" };
const decode = (html: string) => html.replace(/&(?:#x27|quot|amp|lt|gt);/g, (entity) => ENTITIES[entity]);

async function main(): Promise<void> {
  const answers = HELP_SECTIONS.flatMap((s) => s.items.map((item) => ({ section: s.id, id: answerId(item.q), item })));

  part("One address each, all in the sitemap");
  {
    const paths = helpPagePaths();
    is("a page per section and per answer", paths.length, HELP_SECTIONS.length + answers.length);
    is("no two answers share an address", new Set(answers.map((a) => helpAnswerPath(a.section, a.id))).size, answers.length);
    is("the static answer pages are exactly the answers", answerParams().length, answers.length);
    const urls = sitemap().map((entry) => entry.url);
    is("the sitemap lists every section page and every answer page", paths.filter((p) => !urls.some((u) => u.endsWith(p.answer ? `/help/${p.section}/${p.answer}` : `/help/${p.section}`))).length, 0);
    is("no section id takes an existing help page's address", HELP_SECTIONS.filter((s) => ["buyers", "zoom"].includes(s.id)).length, 0);
  }

  part("An answer's page");
  {
    const first = answers.find((a) => a.id === "can-i-sell-a-course")!;
    const html = decode(renderToStaticMarkup(await HelpAnswerPage({ params: Promise.resolve({ section: first.section, answer: first.id }) })));
    is("the trail: Help center, then the section, then the question marked current", [html.includes('<nav aria-label="Breadcrumb"'), html.includes('href="/help"'), html.includes(`href="/help/${first.section}"`), html.includes(`aria-current="page">${first.item.q}</li>`)], [true, true, true, true]);
    is("the question is the page's only h1", (html.match(/<h1/g) ?? []).length === 1 && html.includes(`>${first.item.q}</h1>`), true);
    is("the answer word for word", first.item.a.every((p) => html.includes(p)), true);
    const more = html.slice(html.indexOf('aria-labelledby="help-more-title"'), html.indexOf("</nav>", html.indexOf('aria-labelledby="help-more-title"')));
    is("the other answers of its section, linked, and not itself", [more.includes("More in "), more.includes(`href="${helpAnswerPath(first.section, first.id)}"`)], [true, false]);
    is("the side list marks this answer as the current page", html.includes(`aria-current="page" class="inline-flex min-h-11 items-center text-[0.9375rem] underline-offset-4 hover:underline font-semibold text-ink" href="${helpAnswerPath(first.section, first.id)}"`) || new RegExp(`href="${helpAnswerPath(first.section, first.id)}"[^>]*aria-current="page"|aria-current="page"[^>]*href="${helpAnswerPath(first.section, first.id)}"`).test(html), true);
    const meta = await answerMeta({ params: Promise.resolve({ section: first.section, answer: first.id }) });
    is("its own title, description and canonical address", [meta.title, meta.description, (meta.alternates as { canonical: string }).canonical], [`${first.item.q} — Marktmorgen Help`, answerDescription(first.item.q, first.item.a, HELP_SECTIONS.find((x) => x.id === first.section)!.title), helpAnswerPath(first.section, first.id)]);
  }

  part("A section's page");
  {
    const section = HELP_SECTIONS.find((s) => s.id === "delivery")!;
    const html = decode(renderToStaticMarkup(await HelpSectionPage({ params: Promise.resolve({ section: section.id }) })));
    is("every answer of the section linked, with its first line", section.items.every((item) => html.includes(`href="${helpAnswerPath(section.id, answerId(item.q))}"`) && html.includes(answerSummary(item.a))), true);
    is("the trail and the title", [html.includes(`aria-current="page">${section.title}</li>`), html.includes(`>${section.title}</h1>`)], [true, true]);
    const meta = await sectionMeta({ params: Promise.resolve({ section: section.id }) });
    is("its own title and description", [meta.title, meta.description], [`${section.title} · Help center — Marktmorgen`, section.blurb]);
  }

  part("Not found is not found");
  {
    is("Next serves only the enumerated help sections", Reflect.get(sectionRoute, "dynamicParams"), false);
    is("Next serves only the enumerated help answers", Reflect.get(answerRoute, "dynamicParams"), false);
    const missing = async (run: () => Promise<unknown>) => {
      try {
        await run();
        return "drawn";
      } catch (error) {
        return error instanceof NotFoundError ? "not found" : String(error);
      }
    };
    is("an unknown section", await missing(() => HelpSectionPage({ params: Promise.resolve({ section: "nope" }) })), "not found");
    is("an unknown answer", await missing(() => HelpAnswerPage({ params: Promise.resolve({ section: "money", answer: "nope" }) })), "not found");
    is("a real answer under the wrong section", await missing(() => HelpAnswerPage({ params: Promise.resolve({ section: "money", answer: "can-i-sell-a-course" }) })), "not found");
    is("and the rules say so", [helpAnswer("money", "can-i-sell-a-course"), helpAnswer("nope", "x")], [null, null]);
  }

  part("Summaries");
  {
    is("the first sentence when it fits", answerSummary(["Yes. Then more words follow here."]), "Yes.");
    const long = answerSummary(["A ".repeat(200)]);
    is(`never over ${SUMMARY_CHARS} characters, cut at a word`, [[...long].length <= SUMMARY_CHARS, long.endsWith("…")], [true, true]);
    is("every real answer's summary fits and is its own words", answers.every((a) => [...answerSummary(a.item.a)].length <= SUMMARY_CHARS && a.item.a[0].replace(/\s+/g, " ").startsWith(answerSummary(a.item.a).replace(/…$/, ""))), true);
  }

  part("Descriptions for search: each its own, saying what it is about, and never more than the answer says");
  {
    const whole = (a: readonly string[]) => a.join(" ").replace(/\s+/g, " ").trim();
    const titleOf = (section: string) => HELP_SECTIONS.find((x) => x.id === section)!.title;
    const describe = (a: (typeof answers)[number]) => answerDescription(a.item.q, a.item.a, titleOf(a.section));
    is("an answer that fits is its own description, whole", answerDescription("Can I?", ["Yes. Then more words follow here."], "Your store"), "Yes. Then more words follow here.");
    is("a longer one is never cut: its question, its section, and that the full answer is there", answerDescription("Can I put the buyer's email on a PDF?", ["Yes. " + "Every page is stamped. ".repeat(10), "But not a PDF over 50 MB."], "Your store"), "Can I put the buyer's email on a PDF? Your store, in Marktmorgen's help center: the full answer, with any conditions and limits.");
    is("a question too long for all of it keeps the question and the section", answerDescription("x".repeat(100) + "?", ["y ".repeat(100)], "Money, fees and payouts"), `${"x".repeat(100)}? Money, fees and payouts, in Marktmorgen's help center.`);
    const descriptions = answers.map(describe);
    is(`every real answer's description fits in ${SUMMARY_CHARS} characters`, answers.filter((a, i) => [...descriptions[i]].length > SUMMARY_CHARS).map((a) => a.id), []);
    // Review of #5805 (GPT-6.1 Terra, MÉDIO): a cut kept "every page" and dropped "a bigger one ... is handed over as uploaded".
    // So no description holds words of an answer unless it holds the whole answer.
    // Review of #5805, round 2 (GPT-6.1 Terra, N5, LEVE): an exact match against a closed list of forms, never a prefix,
    // so nothing can follow the question and the section.
    const allowedForms = (a: (typeof answers)[number]) => {
      const where = `${a.item.q} ${titleOf(a.section)}, in Marktmorgen's help center`;
      return [whole(a.item.a), `${where}: the full answer, with any conditions and limits.`, `${where}.`];
    };
    const allowed = (description: string, a: (typeof answers)[number]) => allowedForms(a).includes(description);
    const licenses = answers.find((a) => a.id === "can-i-sell-software-with-license-keys")!;
    is("a description with words of the answer after an allowed form is refused", allowed(`${allowedForms(licenses)[1]} Yes, on any paid product.`, licenses), false);
    is("every real answer's description is exactly one of its allowed forms: the whole answer, or its question and its section with no words of the answer", answers.filter((a, i) => !allowed(descriptions[i], a)).map((a) => a.id), []);
    const metaOf = async (id: string) => { const x = answers.find((a) => a.id === id)!; const m = await answerMeta({ params: Promise.resolve({ section: x.section, answer: x.id }) }); return [m.description, (m.openGraph as { description?: string }).description].map(String); };
    is("the PDF stamping page's description and share card do not promise every page", (await metaOf("can-i-put-the-buyers-email-on-a-pdf")).map((t) => /every page/i.test(t)), [false, false]);
    // Review of #5805, round 1 (GPT-6.1 Terra, N3, LEVE): "Does it work on a phone?" must say what "it" is.
    is("a question that says \"it\" is told what it is about, in the description and the share card", (await metaOf("does-it-work-on-a-phone")).map((t) => t.includes("Your store")), [true, true]);
    const seen = new Map<string, string>();
    is("no two answers share a description", answers.filter((a, i) => { const other = seen.get(descriptions[i]); seen.set(descriptions[i], a.id); return other !== undefined; }).map((a) => a.id), []);
    const first = answers.find((a) => a.id === "can-i-put-my-own-products-on-my-store")!;
    const meta = await answerMeta({ params: Promise.resolve({ section: first.section, answer: first.id }) });
    is("the page's description and its share card use it", [meta.description, (meta.openGraph as { description?: string }).description], [describe(first), describe(first)]);
    is("and not the bare first sentence", meta.description === "Yes.", false);
    // Issue #5809 (Gemini 4 Neon on #5808, PREEXISTENTE): the page's openGraph replaces the layout's, so it names the site picture and locale itself.
    const og = meta.openGraph as { images?: { url?: string }[]; locale?: string };
    is("the share card keeps the site picture and the locale", [og.images?.[0]?.url, og.locale], [SITE_OG_IMAGE.url, "en_US"]);
    // Review of #5802 (GPT-6.1 Terra, MÉDIO): with plans closed, no description or answer promises selling the same day.
    const open = answers.find((a) => a.id === "is-it-open-or-is-this-a-waiting-list")!;
    const openMeta = await answerMeta({ params: Promise.resolve({ section: open.section, answer: open.id }) });
    const sameDay = [openMeta.description, (openMeta.openGraph as { description?: string }).description, open.item.a.join(" ")].map((t) => /selling the same day/i.test(String(t)));
    is("with plans closed, the page, its description and its share card do not promise selling the same day", PLANS_ON_SALE ? true : sameDay.every((said) => !said), true);
    // Review of #5808 (GPT-6.1 Terra, LEVE): canSell needs an active plan, not PLANS_ON_SALE, so "it does not sell" is only true of a new store.
    const closedWords = open.item.a[0];
    is("with plans closed, the answer says a new store cannot sell yet, and that a store with an active plan keeps it", PLANS_ON_SALE ? true : [/a new store cannot sell yet/.test(closedWords), /only with an active plan/.test(closedWords), /already has one keeps it/.test(closedWords), /\bit does not sell yet\b/.test(closedWords)].join(), PLANS_ON_SALE ? true : "true,true,true,false");
  }

  part("Where to do it: the studio screen and the feature page");
  {
    const sectionOf = (id: string) => answers.find((a) => a.id === id)?.section ?? "";
    const id = "can-i-run-more-than-one-store-or-have-someone-help-me";
    const page = decode(renderToStaticMarkup(await HelpAnswerPage({ params: Promise.resolve({ section: sectionOf(id), answer: id }) })));
    const where = page.match(/<nav[^>]*data-help-where[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
    is("named by its own heading", /aria-labelledby="help-where-title"/.test(page) && where.includes('id="help-where-title"'), true);
    is("each link says where it goes", [...where.matchAll(/<a[^>]*href="([^"]+)"[^>]*>([^<]+)<\/a>/g)].map((m) => `${m[1]} ${m[2]}`), [
      "/studio/new Open \u201cA new store\u201d in your studio",
      "/studio/team Open \u201cTeam\u201d in your studio",
      "/studio/totals Open \u201cAll your stores\u201d in your studio",
      "/platform/teams-and-stores Read the \u201cTeam\u201d feature page",
    ]);
    is("and says the studio asks to sign in", where.includes("The studio asks you to sign in first."), true);
    const course = decode(renderToStaticMarkup(await HelpAnswerPage({ params: Promise.resolve({ section: sectionOf("can-i-sell-a-course"), answer: "can-i-sell-a-course" }) })));
    const courseWhere = course.match(/<nav[^>]*data-help-where[^>]*>([\s\S]*?)<\/nav>/)?.[1] ?? "";
    is("a feature page alone does not mention signing in", [courseWhere.includes("/platform/courses"), courseWhere.includes("sign in")], [true, false]);
    const plain = decode(renderToStaticMarkup(await HelpAnswerPage({ params: Promise.resolve({ section: "delivery", answer: "does-the-download-link-expire" }) })));
    is("an answer that is no area's main one has no such list", plain.includes("data-help-where"), false);
  }

  part("Copy link and Print");
  {
    const page = renderToStaticMarkup(await HelpAnswerPage({ params: Promise.resolve({ section: "delivery", answer: "does-the-download-link-expire" }) }));
    is("before scripts run, nothing that could not work is offered", page.includes("data-help-answer-tools"), false);
    const g = globalThis as unknown as { window?: unknown; navigator?: unknown };
    const copied: string[] = [];
    let printed = 0;
    g.window = { location: { origin: "https://marktmorgen.com", pathname: "/help/delivery/does-the-download-link-expire" }, print: () => (printed += 1) };
    Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async (t: string) => void copied.push(t) } }, configurable: true });
    const shown = await mount(HelpAnswerTools, {});
    const buttons = find(shown.tree(), (n) => n.type === "button");
    is("two buttons, named for what they do", buttons.map((b) => texts(b).join("").trim()), ["Copy link", "Print"]);
    await (buttons[0].props?.onClick as () => Promise<void>)();
    await shown.settle();
    is("Copy link copies the page's own address and says so", [copied, texts(find(shown.tree(), (n) => n.props?.role === "status")[0]).join("")], [["https://marktmorgen.com/help/delivery/does-the-download-link-expire"], "Link copied."]);
    (find(shown.tree(), (n) => n.type === "button")[1].props?.onClick as () => void)();
    is("Print opens the browser's print dialog", printed, 1);
    Object.defineProperty(globalThis, "navigator", { value: { clipboard: { writeText: async () => { throw new Error("denied"); } } }, configurable: true });
    const again = await mount(HelpAnswerTools, {});
    await (find(again.tree(), (n) => n.type === "button")[0].props?.onClick as () => Promise<void>)();
    await again.settle();
    is("a copy the browser refuses is said, with what to do", texts(find(again.tree(), (n) => n.props?.role === "status")[0]).join(""), "The link could not be copied here. Copy it from the address bar instead.");
    const source = readFileSync("app/help/[section]/[answer]/page.tsx", "utf8");
    is("printed, the answer stands alone: menus, footer, other answers and the tools are left out", [/<div className="print:hidden">\s*<SiteNav \/>/.test(source), /<div className="print:hidden">\s*<SiteFooter \/>/.test(source), source.includes('className="mt-12 max-w-3xl print:hidden"'), readFileSync("components/help-answer-tools.tsx", "utf8").includes("print:hidden")], [true, true, true, true]);
  }

  part("The side list of topics");
  {
    const topics = helpTopics();
    is("every studio area is a topic, each to its answer's page", [topics.length, topics.every((t) => answers.some((a) => t.href === helpAnswerPath(a.section, a.id)))], [HELP_AREAS.length, true]);
    is("the filter keeps names with every word typed, any case, with or without accents", [filterTopics([{ name: "Café menu", href: "/a" }, { name: "Funnels", href: "/b" }], "CAFE").map((t) => t.href), filterTopics(topics, "  ").length, filterTopics(topics, "your pa").map((t) => t.name)], [["/a"], topics.length, ["Your Path", "Your pages"].filter((n) => topics.some((t) => t.name === n)).sort((a, b) => a.localeCompare(b, "en-US"))]);
    const server = renderToStaticMarkup(createElement(HelpTopics, { topics }));
    is("before scripts run, the list is open, with no filter (not even a disabled one) and no fold button", [server.includes('class="block mt-3 lg:mt-0 lg:block"'), server.includes("<input"), server.includes("Filter by name"), server.includes("All help topics</button>")], [true, false, false, false]);
    is("it is a named navigation", server.includes('<nav aria-label="All help topics"'), true);
    const rows = [...server.matchAll(/<a [^>]*class="([^"]*)"[^>]*>/g)].map((m) => m[1].split(" "));
    is("every topic link is a whole row at least 44 px tall, so even a short name is a 44 by 44 target", rows.length === topics.length && rows.every((c) => c.includes("flex") && c.includes("w-full") && c.includes("min-h-11")), true);
    const shared = topics.filter((t) => t.href === topics.find((u) => topics.filter((v) => v.href === u.href).length > 1)?.href);
    const marked = renderToStaticMarkup(createElement(HelpTopics, { topics, current: shared[0]?.href }));
    is("areas sharing an answer: only the first is marked as the page you are on", [shared.length > 1, (marked.match(/aria-current="page"/g) ?? []).length], [true, 1]);
    const shown = await mount(HelpTopics, { topics });
    const tree = () => shown.tree();
    is("with scripts, the filter has its visible label", texts(find(tree(), (n) => n.type === "label")[0]).join("").trim(), "Filter by name");
    const button = find(tree(), (n) => n.type === "button")[0];
    is("with scripts: folded on a small screen behind All help topics", [texts(button).join(""), button.props?.["aria-expanded"], String(find(tree(), (n) => typeof n.props?.className === "string" && (n.props.className as string).includes("lg:block") && n.type === "div")[0]?.props?.className).startsWith("hidden")], ["All help topics", false, true]);
    (button.props?.onClick as () => void)();
    await shown.settle();
    is("pressing it opens the list", find(tree(), (n) => n.type === "button")[0].props?.["aria-expanded"], true);
    (find(tree(), (n) => n.type === "input")[0].props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "funn" } });
    await shown.settle();
    is("typing narrows the list and says how many", [find(tree(), (n) => n.type === Link).map((n) => texts(n).join("")), texts(find(tree(), (n) => n.props?.role === "status")[0]).join("")], [["Funnels"], "1 topic"]);
    (find(tree(), (n) => n.type === "input")[0].props?.onChange as (e: { target: { value: string } }) => void)({ target: { value: "zzzz" } });
    await shown.settle();
    is("nothing found is said", texts(find(tree(), (n) => n.props?.role === "status")[0]).join(""), "No topic has that in its name.");
  }

  part("Skip to content lands on the page, past the topics (review of #4191)");
  {
    const first = answers[0];
    for (const [what, page] of [
      ["an answer's page", await HelpAnswerPage({ params: Promise.resolve({ section: first.section, answer: first.id }) })],
      ["a section's page", await HelpSectionPage({ params: Promise.resolve({ section: first.section }) })],
    ] as const) {
      const html = renderToStaticMarkup(page);
      const main = html.slice(html.indexOf('<main id="content"'), html.indexOf("</main>"));
      is(`${what}: the main region holds the page's heading and not the topics`, [main.includes("<h1"), main.includes("data-help-topics"), html.indexOf("data-help-topics") < html.indexOf('<main id="content"')], [true, false, true]);
    }
  }

  part("From /help");
  {
    const html = renderToStaticMarkup(createElement(HelpPage));
    is("each answer links to its own page", answers.every((a) => html.includes(`href="${helpAnswerPath(a.section, a.id)}"`)), true);
    is("the old anchors stay", answers.every((a) => html.includes(`id="${a.id}"`)), true);
  }
  done();
}

void main();
