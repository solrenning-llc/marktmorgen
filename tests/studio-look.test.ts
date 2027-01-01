/**
 * The studio's look (795 [WB1], phase 7): app/studio/look.css gives the site's color tokens other values on the
 * studio's pages. Here: every token it changes goes back to the site's own value inside a creator's store, which a
 * preview draws, and each pair of text and ground the studio draws keeps 7:1 (WCAG 1.4.6).
 */
import { readFileSync } from "node:fs";
import { done, is, part } from "./check";

const look = readFileSync("app/studio/look.css", "utf8");
const site = readFileSync("app/globals.css", "utf8");
const tokensOf = (css: string, selector: string) => {
  const from = css.indexOf(`\n${selector} {`);
  const body = from === -1 ? "" : css.slice(from, css.indexOf("\n}", from)).replace(/\/\*[\s\S]*?\*\//g, "");
  return new Map([...body.matchAll(/(--[a-z0-9-]+):\s*([^;]+);/g)].map((m) => [m[1], m[2].trim()]));
};
const studio = tokensOf(look, "body:has([data-studio])");
const store = tokensOf(look, ":where(body:has([data-studio]) .st-page)");
const root = tokensOf(site, ":root");

part("A creator's store drawn in the studio keeps its own colors");
is("the two lists and the site's were read", [studio.size > 15, root.size > 40], [true, true]);
is("every token the studio changes is given back to a store", [...studio.keys()].filter((name) => store.get(name) !== root.get(name)), []);
is("and no other is touched there", [...store.keys()].filter((name) => !studio.has(name)), []);
is("its rule weighs nothing, so a creator's theme always wins", look.includes(":where(body:has([data-studio]) .st-page) {"), true);

part("Text keeps 7:1 on every ground the studio puts under it");
const channel = (v: number) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4);
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => channel(parseInt(hex.slice(i, i + 2), 16) / 255));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const ratio = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const value = (name: string) => (name.startsWith("#") ? name : (studio.get(name) ?? "#808080"));
const grounds = ["#ffffff", "--paper", "--sand", "--lilac", "--lilac-deep"];
const low = (texts: string[], on: string[], least: number) => texts.flatMap((text) => on.filter((ground) => ratio(value(text), value(ground)) < least).map((ground) => `${text} on ${ground}`));
is("words", low(["--ink", "--ink-soft", "--ink-mute", "--violet-deep", "--violet-ink"], grounds, 7), []);
is("links and small labels in the action color, on white and on the page", low(["--violet"], ["#ffffff", "--paper"], 7), []);
is("white on the action color", low(["#ffffff"], ["--violet", "--violet-deep", "--night"], 7), []);
const button = [...look.matchAll(/background-color: (#[0-9a-f]{6});/g)].map((m) => m[1]);
is("navy on the gold button, at rest and under the pointer", [button.length, low(["#12225c"], button, 7)], [2, []]);
is("an off control's edge keeps 3:1", low(["--line-off"], ["#ffffff", "--sand"], 3), []);

done();
