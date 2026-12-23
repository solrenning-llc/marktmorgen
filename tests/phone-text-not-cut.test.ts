/**
 * WCAG 1.4.10 (Reflow) and 1.4.12 (Text Spacing), #4815, #4817 and #4818: at 320 px, words longer than the line, a
 * line that may not wrap and a tag that may not wrap were cut off by a box that clips, or made the page scroll
 * sideways. Measured in Chromium on every page of the sitemap, with the page's own spacing and with 1.4.12's.
 *
 * What holds it: the text breaks a long word where it has to (`wrap-anywhere`, which also lets a grid column be
 * narrower than its longest word), the tags wrap (`.tag-wrap`), and the article's plate grows with its lines.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { HELP_SECTIONS } from "@/lib/help-content";

const read = (path: string) => readFileSync(path, "utf8");
/** The classes of every element that draws `shown`, in the file. */
function classesOf(source: string, shown: string): string[] {
  const out: string[] = [];
  for (let at = source.indexOf(shown); at >= 0; at = source.indexOf(shown, at + 1)) {
    const before = source.slice(0, at);
    const opened = before.slice(before.lastIndexOf("className="));
    out.push(/^className=(?:"([^"]*)"|\{`([^`]*)`\})/.exec(opened)?.slice(1).find(Boolean) ?? "");
  }
  return out;
}
const breaks = (cls: string) => /(?<![\w-])wrap-anywhere\b|\[overflow-wrap:anywhere\]/.test(cls);

test("why: the help center holds words longer than a 320 px line", () => {
  const longest = Math.max(...HELP_SECTIONS.flatMap((s) => s.items.flatMap((i) => i.a.flatMap((p) => p.split(/\s+/).map((w) => w.length)))));
  assert.ok(longest >= 30, String(longest));
});

test("text that may hold a long word breaks it", () => {
  const places: [string, string, number][] = [
    ["app/help/page.tsx", "{item.q}\n                        <span aria-hidden", 1],
    ["app/help/page.tsx", "{paragraph}\n", 1],
    ["app/help/[section]/page.tsx", "{item.q}\n", 1],
    ["app/help/[section]/[answer]/page.tsx", "{found.q}</h1>", 1],
    ["app/help/[section]/[answer]/page.tsx", "{paragraph}\n", 1],
    ["app/help/[section]/[answer]/page.tsx", "{t.meaning}", 1],
    ["app/help/[section]/[answer]/page.tsx", "{item.q}\n", 1],
    ["components/feature-catalogue.tsx", "{p.label}</span>", 1],
    ["components/feature-catalogue.tsx", "{p.description}</span>", 1],
    ["components/topic-page.tsx", "{row[0]}</p>", 1],
    ["components/topic-page.tsx", "{row[1]}</dd>", 1],
    ["components/topic-page.tsx", "{row[2]}</dd>", 1],
  ];
  for (const [file, shown, count] of places) {
    const found = classesOf(read(file), shown);
    assert.equal(found.length, count, `${file}: ${shown}`);
    for (const cls of found) assert.ok(breaks(cls), `${file}: ${shown} (${cls})`);
  }
  // The numbered steps and the list of a topic page.
  const topic = read("components/topic-page.tsx");
  const steps = topic.slice(topic.indexOf('case "how":'), topic.indexOf("</ol>", topic.indexOf('case "how":')));
  assert.ok(["{item.title}</h3>", "{item.body}</p>"].every((shown) => classesOf(steps, shown).every(breaks) && steps.includes(shown)));
  assert.ok(breaks(classesOf(topic, "{item.title}\n                      {item.href ?")[0] ?? ""));
});

test("a tag beside other things wraps, its height a minimum", () => {
  const rule = /\n\.tag-wrap \{([^}]*)\}/.exec(read("app/globals.css"))?.[1] ?? "";
  for (const line of ["height: auto;", "white-space: normal;"]) assert.ok(rule.includes(line), line);
  const css = read("app/globals.css");
  assert.ok(css.indexOf("\n.tag-wrap {") > css.indexOf("\n.tag {"), "after .tag, so it wins");
  for (const [file, shown] of [
    ["components/topic-page.tsx", "{page.badge.label}</span>"],
    ["components/topic-page.tsx", "{PLAN_LINE[page.plan]}</span>"],
    ["components/feature-catalogue.tsx", "{p.statusLabel}</span>"],
  ]) {
    const found = classesOf(read(file), shown);
    assert.ok(found.length === 1 && /\btag-wrap min-h-\[26px\]/.test(found[0]), `${file}: ${shown} (${found})`);
  }
});

test("the picture of where a sale's money goes fits its window, and its lines wrap", () => {
  const source = read("components/feature-visuals.tsx");
  const start = source.indexOf("function StripeVisual()");
  const body = source.slice(start, source.indexOf("\nfunction ", start + 10));
  assert.match(/<div className="(grid\b[^"]*)">/.exec(body)?.[1] ?? "", /(?<![\w-])grid-cols-1\b/);
  const rows = [...body.matchAll(/<Row\b[^>]*\/>/g)].map((row) => row[0]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => /\bwrap\b/.test(row)));
});

test("an article's plate shows its whole line and grows with it", () => {
  const source = read("components/post-cover.tsx");
  const listed = source.slice(source.indexOf("{listed ? ("), source.indexOf(") : (", source.indexOf("{listed ? (")));
  const line = classesOf(listed, "{post.kicker}")[0] ?? "";
  assert.ok(breaks(line) && !/\btruncate\b/.test(line), line);
  assert.ok(!/<div className="[^"]*\babsolute\b/.test(listed), "in the flow, so the plate can grow");
  assert.match(source, /listed \? "grid overflow-clip" : "overflow-hidden"/);
});
