/**
 * WCAG 2.4.12 (Focus Not Obscured, Enhanced), #4805: in a row that scrolls sideways on a phone, a link reached by
 * Tab stayed mostly cut off at the row's edge, with its focus ring. Every such row of links or buttons now brings
 * the focused one wholly into view (components/reveal-focus.ts), for keyboard focus only.
 */
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FocusRevealList } from "@/components/focus-reveal-list";
import { revealFocused } from "@/components/reveal-focus";
import { StudioNav } from "@/components/studio-start";

function tsxFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? tsxFiles(path) : path.endsWith(".tsx") ? [path] : [];
  });
}

test("every sideways row of links or buttons reveals the focused one", () => {
  const rows: string[] = [];
  const bare: string[] = [];
  for (const file of [...tsxFiles("app"), ...tsxFiles("components")]) {
    const source = readFileSync(file, "utf8");
    // The opening tag: its attributes may hold arrow functions, so it is read up to the classes and then a little on.
    for (const at of source.matchAll(/<(ul|ol|div|nav|FocusRevealList)\b[^<]*?className="[^"]*\boverflow-x-auto\b[^"]*"/g)) {
      const after = source.slice(at.index + at[0].length, at.index + at[0].length + 900);
      const place = `${file}:${source.slice(0, at.index).split("\n").length}`;
      // A table or a figure to scroll by itself is a stop of its own (tabIndex), or holds nothing to press.
      if (/tabIndex/.test(at[0]) || /^[^<]*tabIndex/.test(after) || /^[^<]*>\s*<table\b/.test(after)) continue;
      if (!/<(Link|a|button)\b/.test(after)) continue;
      rows.push(place);
      if (at[1] !== "FocusRevealList" && !/onFocus=\{revealFocused\}/.test(after.slice(0, 200))) bare.push(place);
    }
  }
  // The community's row takes its scrolling from the stylesheet (.cm-chips).
  assert.match(readFileSync("app/[handle]/community/page.tsx", "utf8"), /className="cm-chips [^"]*">\s*<FocusRevealList /);
  assert.ok(rows.length >= 8, `rows found: ${rows.join(", ")}`);
  assert.deepEqual(bare, []);
});

const calls: unknown[] = [];
const control = (name: string, shown: boolean) =>
  ({ matches: (selector: string) => selector === ":focus-visible" && shown, scrollIntoView: (how: unknown) => calls.push([name, how]) }) as unknown as HTMLElement;
const focus = (target: HTMLElement, currentTarget: HTMLElement) => revealFocused({ target, currentTarget } as unknown as React.FocusEvent<HTMLElement>);

test("a control reached by keyboard is scrolled the least distance; a pressed one and the row itself are not", () => {
  const row = control("row", true);
  focus(control("link", true), row);
  assert.deepEqual(calls.splice(0), [["link", { block: "nearest", inline: "nearest" }]]);
  // A press gives focus the browser does not show: the row stays still under the pointer, so the click is kept.
  focus(control("pressed", false), row);
  focus(row, row);
  assert.deepEqual(calls, []);
});

test("the list carries the handler, and the studio's section row keeps clear of its fade", () => {
  const list = FocusRevealList({ className: "a", children: null });
  assert.deepEqual([list.type, list.props.className, list.props.onFocus], ["ul", "a", revealFocused]);
  const row = (StudioNav({ items: [] }).props.children as React.ReactElement<{ className: string }>[])[0];
  assert.equal(row.type, FocusRevealList);
  // The fade is 3rem wide on a phone and there is none from sm up.
  assert.match(row.props.className, /#000_calc\(100%-3rem\)/);
  assert.match(row.props.className, /(?<![\w:-])pr-12\b.*sm:pr-0\b/, "room after the last one");
  assert.match(row.props.className, /(?<![\w:-])scroll-pr-12\b.*sm:scroll-pr-0\b.*sm:\[mask-image:none\]/);
});
