import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

/*
 * WCAG 2.2 1.4.8 Visual Presentation, AAA (274 [AX1], #4653): no line of text on the site's own pages is longer than
 * 80 characters.
 *
 * Found by a browser audit (24 December 2026, Chromium, 1920 px, characters counted on each rendered line, 35 pages):
 * the line above every page ("Marktmorgen is still being built...") ran 129, the answers of the feature pages up to
 * 139, their lists up to 131, the plan steps of /grow-without-switching up to 119 and the help center's own answer
 * pages up to 102. With the caps below none ran over 80. This reads the source; the browser audit is the evidence.
 */
const read = (file: string) => readFileSync(file, "utf8");
const cap = (text: string): number => Number(/max-w(?:idth:\s*|-\[)(\d+(?:\.\d+)?)ch/.exec(text)?.[1] ?? 999);
/** The opening tag, from the last `<name ` before `marker` to its end. */
const tagOf = (source: string, name: string, marker: string): string => {
  const at = source.indexOf(marker);
  assert.ok(at > 0, marker);
  const open = source.lastIndexOf(`<${name} `, at);
  return source.slice(open, source.indexOf(">", open) + 1);
};
const ruleOf = (css: string, selector: string): string => {
  const at = css.indexOf(`${selector} {`);
  assert.ok(at >= 0, selector);
  return css.slice(at, css.indexOf("}", at));
};

test("the line above every page is at most 50ch, on the site's header and on the home page's", () => {
  assert.ok(cap(tagOf(read("components/site-nav.tsx"), "p", "{PREVIEW_LINE}")) <= 50);
  assert.ok(cap(ruleOf(read("app/home.css"), ".hm-topbar p")) <= 50);
});

test("the site's own pages hold their words at 46ch, outside the layers, so a wider width of a block does not win", () => {
  const css = read("app/globals.css");
  const selector = ".words-measure :where(p:not(.flex, .grid), dd, blockquote, figcaption, span.block, li > span:not([class]))";
  assert.ok(cap(ruleOf(css, selector)) <= 46);
  const before = css.slice(0, css.indexOf(selector)).replace(/\/\*[\s\S]*?\*\//g, "");
  assert.equal(before.split("{").length, before.split("}").length, "the rule is inside no other block");
  for (const file of ["components/topic-page.tsx", "app/platform/page.tsx", "app/grow-without-switching/page.tsx"]) {
    assert.match(/<main [^>]*>/.exec(read(file))?.[0] ?? "", /className="words-measure /, file);
  }
});

test("a question that Tab reached is scrolled whole into sight on those pages, as in the help center", () => {
  const css = read("app/globals.css");
  const help = read("app/help/focus-scroll.css");
  const room = (rule: string): string => /scroll-(?:padding-bottom|margin-block): ([^;]+);/.exec(rule)?.[1] ?? "";
  assert.equal(room(ruleOf(css, "html:has(.words-measure)")), room(ruleOf(help, "html:has([data-help-section])")));
  assert.equal(room(ruleOf(css, ".words-measure summary")), room(ruleOf(help, "[data-help-section] summary")));
  assert.equal(room(ruleOf(css, ".words-measure summary")), "3rem");
});

test("the list items of the plan steps, which hold their words themselves, are at most 46ch", () => {
  const items = read("app/grow-without-switching/page.tsx").match(/<li\b[^>]*>/g) ?? [];
  const wide = items.filter((tag) => cap(tag) > 46);
  // The three plans' prices: one short line each.
  assert.deepEqual([items.length, wide], [5, ["<li key={plan.tier}>"]]);
});

test("the help center's section and answer pages, and the three questions' lead, are at most 46ch", () => {
  assert.ok(cap(tagOf(read("app/help/[section]/page.tsx"), "p", "{answerSummary(item.a)}")) <= 46);
  const answer = read("app/help/[section]/[answer]/page.tsx");
  for (const [name, marker] of [["p", "key={paragraph} className"], ["dd", "{t.meaning}"], ["p", "The studio asks you to sign in first."]]) assert.ok(cap(tagOf(answer, name, marker)) <= 46, marker);
  for (const file of ["app/blog/page.tsx", "app/blog/[slug]/page.tsx", "app/start-here/page.tsx"]) assert.ok(cap(tagOf(read(file), "p", ">Three short questions")) <= 46, file);
  // Read before review: and every paragraph of the answer that those questions give.
  const quiz = read("components/start-quiz.tsx");
  const answers = quiz.slice(quiz.indexOf("-result-title`} className"));
  assert.match(answers.slice(0, answers.indexOf(">")), /\[&_p\]:max-w-\[46ch\]/);
  assert.equal(quiz.split("<p ").length + quiz.split("<p>").length - 2, answers.split("<p ").length + answers.split("<p>").length - 2, "no paragraph of the questions is outside it");
});
