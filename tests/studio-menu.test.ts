/**
 * The studio's menu (795 [WB1], phase 7): lib/studio-menu.ts, components/studio-menu.tsx and app/studio/menu.css.
 * The browser's part (the room it takes, "More", the keyboard) is measured by hand on the built site; here, the
 * places, who sees each, where each goes, and that no studio screen is left out of it.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { createElement } from "react";
import { PathnameContext } from "next/dist/shared/lib/hooks-client-context.shared-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { StudioFocusClear } from "@/components/studio-focus-clear";
import { StudioMenu } from "@/components/studio-menu";
import { BAR_PLACES, NO_MENU, STUDIO_MENU, menuFor, placeOf } from "@/lib/studio-menu";
import { studioPath } from "@/lib/studio-route";
import { type Role, can } from "@/lib/team-roles";
import { done, is, part } from "./check";
import { mount } from "./client-hooks";

const linksOf = (role: Role) => menuFor((permission) => can(role, permission), (segment) => studioPath({ sid: "s1" }, "", segment));

part("Every studio screen has one place");
const hasPage = (dir: string): boolean =>
  existsSync(`${dir}/page.tsx`) || readdirSync(dir, { withFileTypes: true }).some((entry) => entry.isDirectory() && hasPage(`${dir}/${entry.name}`));
const folders = readdirSync("app/studio", { withFileTypes: true }).filter((entry) => entry.isDirectory() && hasPage(`app/studio/${entry.name}`)).map((entry) => entry.name);
const placed = STUDIO_MENU.flatMap((place) => place.screens);
is("the studio's folders were found", folders.length > 40, true);
is("each folder is in one place, or in NO_MENU with why", folders.filter((name) => placed.filter((s) => s === name).length + (name in NO_MENU ? 1 : 0) !== 1), []);
is("and no place names a screen that is not there", [...placed, ...Object.keys(NO_MENU)].filter((name) => !folders.includes(name)), []);
is("a screen in NO_MENU really draws no studio header", Object.keys(NO_MENU).filter((name) => readFileSync(`app/studio/${name}/page.tsx`, "utf8").includes("StudioHeader")), []);

part("The places of each role, always in the same order");
is("the owner's seven", linksOf("owner").map((link) => link.label), ["Home", "Products", "Orders", "Customers", "Store", "Insights", "Settings"]);
is("an editor has no orders and no customers", linksOf("editor").map((link) => link.id), ["home", "products", "store", "insights", "settings"]);
is("support has no products, store or insights", linksOf("support").map((link) => link.id), ["home", "orders", "customers", "settings"]);
is("every link stays on the store that is open", linksOf("owner").every((link) => link.href.includes("?store=s1")), true);

part("Every part a place opens is on the studio home");
const drawn = ["app/studio/page.tsx", "components/api-key-editor.tsx", "components/webhook-editor.tsx", "components/calendar-editor.tsx", "components/payments-panel.tsx"].map((file) => readFileSync(file, "utf8")).join("\n");
const parts = STUDIO_MENU.flatMap((place) => [...(place.anchor ? [place.anchor] : []), ...place.parts]);
is("no part is in two places", new Set(parts).size, parts.length);
is("each opened part is drawn under its id", STUDIO_MENU.filter((place) => place.anchor && !drawn.includes(`id="${place.anchor}"`)).map((place) => place.id), []);
const home = readFileSync("app/studio/page.tsx", "utf8");
is("Orders and Insights are there even with nothing to list, for the roles that see them", [/\) : may\("orders"\) \? \(\s*<section id="sales"/.test(home), /\) : may\("stats"\) \? \(\s*<section id="numbers"/.test(home)], [true, true]);

part("Where the person is");
is("the studio home", placeOf("/studio", ""), "home");
is("a part of it", ["#products", "#sales", "#look", "#links", "#numbers", "#stripe", "#account"].map((hash) => placeOf("/studio", hash)), ["products", "orders", "store", "store", "insights", "settings", "settings"]);
is("a part the menu does not know is the home", placeOf("/studio", "#content"), "home");
is("a screen, and a screen under it", [placeOf("/studio/people", ""), placeOf("/studio/course/p1", ""), placeOf("/studio/email/links", "")], ["customers", "products", "customers"]);
is("a screen with a hash of its own keeps its place", placeOf("/studio/people", "#products"), "customers");
is("outside the studio, nowhere", placeOf("/pricing", ""), null);

part("What is drawn");
const html = renderToStaticMarkup(createElement(StudioMenu, { links: linksOf("owner") }));
is("named for a screen reader", html.startsWith('<nav aria-label="Studio" data-studio-menu="">'), true);
const bar = html.slice(0, html.indexOf("<details>"));
const more = html.slice(html.indexOf("<details>"));
is("a phone's bar holds the first four", (bar.match(/<li>/g) ?? []).length, BAR_PLACES);
is("and More the other three", ["Store", "Insights", "Settings"].every((label) => more.includes(`<span>${label}</span>`)), true);
const five = renderToStaticMarkup(createElement(StudioMenu, { links: linksOf("editor") }));
is("the studio's header draws it", /<StudioMenu links=\{menuFor\(/.test(readFileSync("components/studio-header.tsx", "utf8")), true);
const drawnAt = (path: string) => renderToStaticMarkup(createElement(PathnameContext.Provider, { value: path }, createElement(StudioMenu, { links: linksOf("owner") })));
const hrefs = (path: string) => [...drawnAt(path).slice(0, drawnAt(path).indexOf("<details>")).matchAll(/class="sm-link"[^>]*href="([^"]*)"|href="([^"]*)"[^>]*class="sm-link"|<a class="sm-link"[^>]*href="([^"]*)"/g)].map((m) => m[1] ?? m[2] ?? m[3]);
is("on the studio home, Home is its top and the others its parts, so the browser says the address changed", [hrefs("/studio")[0], hrefs("/studio")[1]], ["#top", "#products"]);
is("on another screen they are the studio's address, on the same store", [hrefs("/studio/people")[0], hrefs("/studio/people")[1]], ["/studio?store=s1", "/studio?store=s1#products"]);
is("the place the person is in says so", [/aria-current="page"[^>]*>(?:(?!<\/a>).)*<span>Home</.test(drawnAt("/studio")), /aria-current="true"[^>]*>(?:(?!<\/a>).)*<span>Customers</.test(drawnAt("/studio/people"))], [true, true]);
is("five places fit without More", [five.includes("<details>"), five.includes("sm-rest")], [false, false]);

part("The room it takes and its targets");
const css = readFileSync("app/studio/menu.css", "utf8");
is("44 by 44 px", /\.sm-link \{[^}]*min-width: 44px;[^}]*min-height: 44px;/.test(css), true);
for (const width of ["6.5rem", "15rem"]) is(`the page is moved by the column's own ${width}`, css.split(`width: ${width};`).length === 2 && css.split(`padding-left: ${width};`).length === 2, true);
const luminance = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a: string, b: string) => {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};
const color = (name: string) => new RegExp(`--sm-${name}: (#[0-9a-f]{6})`).exec(css)?.[1] ?? "#808080";
const rule = (selector: string, property: string) => {
  const from = css.indexOf(`\n${selector} {`);
  const body = from === -1 ? "" : css.slice(from, css.indexOf("}", from));
  const said = new RegExp(`\\s${property}: ([^;]+);`).exec(body)?.[1] ?? "";
  return said.startsWith("var(--sm-") ? color(said.slice(9, -1)) : said || "#808080";
};
is("its words keep 7:1 at rest, under the pointer and on the place the person is in", [contrast(rule("[data-studio-menu]", "color"), rule("[data-studio-menu]", "background")), ...[".sm-link:hover", ".sm-link[aria-current]"].map((of) => contrast(rule(of, "color"), rule(of, "background")))].every((ratio) => ratio >= 7), true);

const site = readFileSync("app/globals.css", "utf8");
is("the two longest buttons of the studio take a second line beside the menu, with letters spaced out (1.4.12)", ["components/funnel-starter-gallery.tsx", "components/email-studio.tsx"].map((file) => readFileSync(file, "utf8").split("btn-sm btn-wrap").length - 1), [1, 1]);
is("by a rule of the same weight that comes after the one that keeps a button on one line", [site.lastIndexOf("white-space: nowrap", site.indexOf("\n.btn-wrap {")) > site.indexOf("\n.btn {"), /\n\.btn-wrap \{[^}]*white-space: normal;/.test(site)], [true, true]);

part("The focus going down the menu moves no page");
{
  // The header and the section bar stuck at the top, down to 124 px, and a control at 66 px: in the menu beside the
  // page, which they never cover, or in the page, which they do.
  class Box {
    constructor(readonly top: number, readonly bottom: number, readonly menu = false) {}
    getBoundingClientRect = () => ({ top: this.top, bottom: this.bottom, width: 90, height: this.bottom - this.top });
    contains = (other: unknown) => other === this;
    closest = (selector: string) => (this.menu && selector === "[data-studio-menu]" ? this : null);
  }
  const on = new Map<string, (event: unknown) => void>();
  const moves: number[] = [];
  const was = { Element: globalThis.Element, document: globalThis.document, window: globalThis.window, getComputedStyle: globalThis.getComputedStyle };
  Object.assign(globalThis, {
    Element: Box,
    document: { addEventListener: (type: string, run: (event: unknown) => void) => on.set(type, run), removeEventListener() {}, querySelectorAll: () => [new Box(0, 64), new Box(64, 124)] },
    window: { scrollBy: ({ top }: { top: number }) => moves.push(top) },
    getComputedStyle: (bar: Box) => ({ position: "sticky", top: `${bar.top}px` }),
  });
  mount(StudioFocusClear, {});
  on.get("focusin")?.({ target: new Box(66, 110, true) });
  is("in the menu, nothing moves", moves, []);
  on.get("focusin")?.({ target: new Box(66, 110) });
  is("in the page, it still comes clear of the bars", moves, [-70]);
  Object.assign(globalThis, was);
}
done();
