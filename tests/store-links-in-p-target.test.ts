/**
 * A store page's way back that is alone in its paragraph or list item is a 44 px target (#4613; AX274 Part A,
 * WCAG 2.5.5 Target Size (Enhanced), AAA).
 *
 * app/globals.css makes a `.st-footer-link` 44 px tall when it sits directly in a <div> or a <nav> of a store page, and
 * leaves a <p> out on purpose, so a link inside a sentence keeps its line (tests/store-back-links-target.test.ts). But a
 * paragraph or an item that opens with such a link and has no words before it is the same way back: "Back to the store"
 * under a Discord invitation, "Manage" under a membership, "See all reviews". They measured 20 px. Each says its height
 * itself, as the others of these pages do.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { done, is, part } from "./check";

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? tsxFiles(path) : path.endsWith(".tsx") ? [path] : [];
  });
}

// The store's front page carries data-store-layout, whose own rule makes these 44 px.
const FRONT = join("app", "[handle]", "page.tsx");
/** A <p> or <li> that opens with a link or a button drawn as a footer link. */
const OPENS = /<(p|li)\b[^>]*>\s*<(?:Link|a|button)\b(?:=>|[^>])*?\bclassName="([^"]*\bst-footer-link\b[^"]*)"/g;

part("A link that opens its paragraph or its list item is a 44 px target");
const found: string[] = [];
const small: string[] = [];
/** Those whose words are only a name that the creator gave, which may be one letter. */
const named: string[] = [];
const narrow: string[] = [];
for (const file of [...tsxFiles(join("app", "[handle]")), ...tsxFiles("components")].filter((f) => f !== FRONT)) {
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(OPENS)) {
    const where = `${file}:${source.slice(0, match.index).split("\n").length}`;
    found.push(where);
    const classes = match[2].split(/\s+/);
    if (!["inline-flex", "min-h-11", "items-center"].every((c) => classes.includes(c))) small.push(where);
    if (/^[^>]*>\s*\{(?:store\.name|product\.title)\}\s*<\//.test(source.slice(match.index! + match[0].length))) {
      named.push(where);
      if (!classes.includes("min-w-11")) narrow.push(where);
    }
  }
}
is("control: they are found, a button and a list item among them", [found.length >= 20, found.some((f) => f.startsWith("components/store-pixels.tsx")), found.some((f) => f.includes("community/about"))], [true, true, true]);
is("each one is", small, []);
is("and one whose words are only a name is 44 px wide too, however short the name", [named.length, narrow], [3, []]);
done();
