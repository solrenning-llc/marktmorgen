// The studio's menu in a real browser (795 [WB1]; AX274): the mark follows the part of the page that is open, also one
// that Next's own links open; "More" closes with Escape, a click elsewhere and a place chosen; the bar of a phone keeps
// its room at 320 px and with letters at 150% and 200%, covers no control that has the focus, and scrolls with a low
// window; the mark has a border in forced colors, and nothing moves with reduced motion.
// The real component and app/studio/menu.css, in a synthetic page; Next's router is a stand-in, so what its refresh does
// to the address is not seen here. tests/e2e/page-editor-actions.mjs runs it, in the three browsers.
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { build } from "esbuild";

const root = resolve(".");

/** `driver` is a browser of playwright-core; `is(name, got, want)` counts a check. */
export async function studioMenuParts(driver, options, css, is) {
  const bundle = await build({
    entryPoints: [join(root, "tests/e2e/studio-menu-harness.tsx")],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    logLevel: "error",
    alias: { "@": root, "next/link": join(root, "tests/next-link-world.tsx") },
    define: { "process.env.NODE_ENV": '"production"' },
    plugins: [{
      name: "next-navigation",
      setup(b) {
        b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: "next-navigation", namespace: "stand-in" }));
        b.onLoad({ filter: /.*/, namespace: "stand-in" }, () => ({
          // useSearchParams draws its caller again when "moved" is said, as Next's does when one of its links changes the address.
          contents: "import { useEffect, useState } from 'react'; export const usePathname = () => window.place ?? '/studio'; export const useSearchParams = () => { const [n, next] = useState(0); useEffect(() => { const go = () => next((v) => v + 1); addEventListener('moved', go); return () => removeEventListener('moved', go); }, []); return n; };",
          resolveDir: root,
        }));
      },
    }],
  });
  const script = bundle.outputFiles[0].text;
  const style = css + readFileSync(join(root, "app/studio/menu.css"), "utf8");
  const html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Studio menu check</title><style>/*css*/</style></head><body><div id="root"></div><script src="/menu.js"></script></body></html>';
  const browser = await driver.launch(options);
  const errors = [];
  const open = async (width, height, more = {}) => {
    const context = await browser.newContext({ viewport: { width, height }, serviceWorkers: "block", ...more });
    const page = await context.newPage();
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.route("**/*", (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/menu.js") return route.fulfill({ contentType: "text/javascript", body: script });
      return pathname === "/studio" ? route.fulfill({ contentType: "text/html", body: html.replace("/*css*/", () => style) }) : route.fulfill({ status: 404, body: "" });
    });
    await page.goto("http://localhost:41905/studio?store=s1");
    await page.locator("[data-studio-menu]").waitFor();
    return page;
  };
  const marked = (page) => page.locator("[data-studio-menu] [aria-current]:visible").evaluateAll((all) => all.map((one) => `${one.textContent} ${one.getAttribute("aria-current")}`));
  const entry = (page, name) => page.locator("[data-studio-menu] a:visible", { hasText: name });
  try {
    const wide = await open(1280, 800);
    is("the menu: the studio home is marked as the page", await marked(wide), ["Home page"]);
    await entry(wide, "Orders").click();
    is("the menu: a part opened from it is marked", [await marked(wide), new URL(wide.url()).hash], [["Orders true"], "#sales"]);
    is("and the address is told to Next, in the same entry of the history", await wide.evaluate(() => { const was = history.length; let said = null; const real = history.replaceState; history.replaceState = (...args) => { said = args[2]; }; dispatchEvent(new HashChangeEvent("hashchange")); history.replaceState = real; return [said === location.href, history.length === was]; }), [true, true]);
    await wide.evaluate(() => { history.pushState(null, "", "#look"); dispatchEvent(new Event("moved")); });
    await wide.waitForFunction(() => document.querySelector("[data-studio-menu] [aria-current]")?.textContent === "Store").catch(() => {});
    is("the menu: a part that a link of Next opened is marked too", await marked(wide), ["Store true"]);
    await wide.evaluate(() => { window.place = "/studio/community"; window.draw("editor"); dispatchEvent(new Event("moved")); });
    await wide.waitForFunction(() => document.querySelector("[data-studio-menu] [aria-current]")?.textContent === "Home").catch(() => {});
    is("the menu: a screen whose place the role may not open is marked under Home, not as the page", await marked(wide), ["Home true"]);

    const phone = await open(390, 844);
    const more = phone.locator("[data-studio-menu] summary");
    const isOpen = () => phone.locator("[data-studio-menu] details").evaluate((box) => box.open);
    await more.click();
    is("More opens", await isOpen(), true);
    await phone.keyboard.press("Escape");
    is("Escape closes it, and the focus is on it", [await isOpen(), await phone.evaluate(() => document.activeElement?.tagName)], [false, "SUMMARY"]);
    await more.click();
    await phone.locator("main h2").first().click();
    is("a click elsewhere closes it", await isOpen(), false);
    await more.click();
    await entry(phone, "Insights").click();
    is("a place chosen closes it, and More is marked for it", [await isOpen(), await marked(phone)], [false, ["More true"]]);

    // Nothing of the menu is cut, at the width of a small phone and with larger letters. The widths of a style sheet
    // follow the letters that the browser is set to: 390 px with letters at 150% and 200% are 260 and 195 px of it.
    for (const [what, width, height, fixed] of [["at 320 px", 320, 700, true], ["with letters at 134%, the largest that keep the bar", 291, 630, true], ["with letters at 150%", 260, 563, false], ["with letters at 200%", 195, 422, false], ["at 320 by 256 px", 320, 256, false]]) {
      const page = await open(width, height);
      const seen = await page.evaluate(() => {
        const menu = document.querySelector("[data-studio-menu]");
        const cut = [...menu.querySelectorAll(".sm-link, .sm-link span")].filter((one) => one.getClientRects().length && (one.getBoundingClientRect().right > innerWidth + 0.5 || one.getBoundingClientRect().left < -0.5)).map((one) => one.textContent);
        return [getComputedStyle(menu).position === "fixed", cut, document.documentElement.scrollWidth <= innerWidth, getComputedStyle(document.documentElement).scrollPaddingBottom.startsWith("80")];
      });
      is(`the menu ${what}: ${fixed ? "a bar" : "scrolls with the page, which keeps no room for it"}, and nothing is cut`, seen, [fixed, [], true, fixed]);
      await page.context().close();
    }

    // The focus goes down a page: no control that gets it is under the bar.
    const buttons = phone.locator("main button");
    const under = [];
    for (let i = 0; i < await buttons.count(); i += 1) {
      await buttons.nth(i).focus();
      // The page may glide to it.
      await buttons.nth(i).evaluate(async (one) => { for (let was = NaN; was !== one.getBoundingClientRect().top;) { was = one.getBoundingClientRect().top; await new Promise((done) => setTimeout(done, 120)); } });
      if (await buttons.nth(i).evaluate((one) => one.getBoundingClientRect().bottom > document.querySelector("[data-studio-menu]").getBoundingClientRect().top)) under.push(i);
    }
    is("no control with the focus is under the bar of a phone", under, []);

    const plain = await open(1280, 800, { reducedMotion: "reduce", forcedColors: "active" });
    is("the mark has a border in forced colors, and nothing moves with reduced motion", await plain.evaluate(() => [...document.querySelectorAll("[data-studio-menu] a.sm-link")].filter((one) => one.getClientRects().length).slice(0, 2).map((one) => [getComputedStyle(one).borderTopWidth, parseFloat(getComputedStyle(one).transitionDuration) < 0.01])), [["2px", true], ["0px", true]]);
    is("the menu: no error on the page", errors, []);
  } finally {
    await browser.close();
  }
}
