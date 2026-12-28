/**
 * Example text inside an input is never faded below 7:1 (WCAG 1.4.6 Contrast (Enhanced), AAA; #4597, Claude 6). The
 * product editor's price boxes and "None" boxes and the store-address rename box drew it in --ink-soft at half
 * opacity on white: 2.69:1, under even 1.4.3's 4.5:1. The community's search box drew it at 60% of the bar's own text
 * color. The first now use --ink-mute whole, as every other studio field does, and the second the bar's text color
 * whole, as the store's own fields do.
 *
 * Read in the sources of every page and component, so a new faded placeholder fails here. Not checked: a real
 * browser's rendering.
 */
import { readFileSync, readdirSync } from "node:fs";
import { done, is, part } from "./check";

/** WCAG relative luminance and contrast, the W3C formula. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
const contrast = (a: string, b: string) => {
  const [x, y] = [luminance(a), luminance(b)].sort((m, n) => n - m);
  return (x + 0.05) / (y + 0.05);
};

part("No faded placeholder on any page or component");
const sources = ["app", "components"].flatMap((folder) => readdirSync(folder, { recursive: true, encoding: "utf8" }).map((name) => `${folder}/${name}`).filter((name) => name.endsWith(".tsx")));
is("the sources are read", sources.length > 300, true);
is("no placeholder color with an opacity, and no placeholder opacity", sources.flatMap((file) => (readFileSync(file, "utf8").match(/placeholder:(?:text-[\w[\]#.-]+\/[\w[\].]+|opacity-[\w[\].]+)/g) ?? []).map((found) => `${file}: ${found}`)), []);
const css = readFileSync("app/globals.css", "utf8");
const home = readFileSync("app/home.css", "utf8");
is("no other style sheet of the site has one", readdirSync("app", { recursive: true, encoding: "utf8" }).filter((name) => name.endsWith(".css") && readFileSync(`app/${name}`, "utf8").includes("::placeholder")).sort(), ["globals.css", "home.css"]);
const rules = [...(css + home).matchAll(/([^{}]*)::placeholder\s*\{([^}]*)\}/g)].map(([, selector, body]) => ({ selector: selector.trim().split("\n").at(-1), opacity: /opacity:\s*([\d.]+)/.exec(body)?.[1] ?? "none said" }));
is("the style sheets' own placeholders are read", rules.map((rule) => rule.selector).sort(), [".cm-search", ".field", ".hm-claim-input", ".st-field"]);
is("each at full opacity, said (a browser may fade it by itself)", rules.filter((rule) => rule.opacity !== "1"), []);

part("The boxes that were faded use the color every studio field uses, at least 7:1 on the white card");
const uses = (file: string) => (readFileSync(file, "utf8").match(/placeholder:text-ink-mute(?![\w/-])/g) ?? []).length;
is("the product editor's price, suggested price and two \"None\" boxes", uses("components/product-editor.tsx"), 4);
is("the store-address rename box", uses("components/rename-form.tsx"), 1);
const mute = /--ink-mute:\s*(#[0-9a-fA-F]{6})/.exec(css)?.[1] ?? "";
is(`--ink-mute (${mute}) on #ffffff`, contrast(mute, "#ffffff") >= 7, true);

done();
