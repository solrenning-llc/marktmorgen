/**
 * WCAG 2.2 2.5.5 Target Size (Enhanced), AAA (274 [AX1]), the two LEVE notes left open on #3746 (owner's item 4, board
 * #5285): app/globals.css gives a store page's stand-alone way back a 44 px box with `.st-page :is(div, nav) >
 * a.st-footer-link`, and two things rested on reading by hand.
 *
 * 1. That every <div> or <nav> holding such a link directly holds no words beside it (a link inside a sentence keeps
 *    its line, which 2.5.5 exempts): read here, for every .tsx under app/ and components/.
 * 2. That a stand-alone link the rule does not reach (its parent is not a <div> or <nav>, as on the embed pages) has
 *    a 44 px box of its own: it did not on app/embed/[handle]/join (inline-block text-sm, about 20 px) nor on the
 *    community page's way back to the store (app/[handle]/community/about). Both now carry min-h-11, and every such
 *    link must carry a height of its own, or be one 2.5.5 exempts (a quote's caption, a summary).
 *
 * Static: the JSX is read with the TypeScript parser; nothing is drawn. What the box measures in a browser is held by
 * the classes and by the rule's own test (tests/store-back-links-target.test.ts).
 */
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { done, is, part } from "./check";

type Hit = { where: string; parent: string; className: string; words: string[] };

const LINKS = new Set(["a", "Link", "NewTabLink"]);
const nameOf = (n: ts.Node): string | null =>
  ts.isJsxElement(n) ? n.openingElement.tagName.getText() : ts.isJsxSelfClosingElement(n) ? n.tagName.getText() : null;
const classOf = (n: ts.Node): string => {
  const open = ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null;
  const attribute = open?.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === "className");
  return attribute ? attribute.getText() : "";
};
/** Whether an expression in braces can put words on the page: anything but elements, conditions that choose between them, lists of them, and nothing. */
const saysWords = (e: ts.Expression): boolean => {
  if (ts.isParenthesizedExpression(e)) return saysWords(e.expression);
  if (ts.isConditionalExpression(e)) return saysWords(e.whenTrue) || saysWords(e.whenFalse);
  if (ts.isBinaryExpression(e) && e.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) return saysWords(e.right);
  if (ts.isStringLiteral(e) || ts.isNoSubstitutionTemplateLiteral(e)) return e.text.trim() !== "";
  if (ts.isCallExpression(e) && ts.isPropertyAccessExpression(e.expression) && e.expression.name.text === "map") return false;
  return !(ts.isJsxElement(e) || ts.isJsxSelfClosingElement(e) || ts.isJsxFragment(e) || e.kind === ts.SyntaxKind.NullKeyword || e.getText() === "undefined");
};
/** Words written straight into a parent: JSX text, or an expression in braces that can be words, as this site writes almost all of them ({w.backTo(…)}). */
const wordsOf = (parent: ts.JsxElement): string[] =>
  parent.children.flatMap((c) =>
    ts.isJsxText(c) && c.getText().trim() ? [c.getText().trim()] : ts.isJsxExpression(c) && c.expression && saysWords(c.expression) ? [c.expression.getText()] : []);

function hits(): Hit[] {
  const out: Hit[] = [];
  for (const root of ["app", "components"]) {
    for (const f of readdirSync(root, { recursive: true, encoding: "utf8" })) {
      if (!f.endsWith(".tsx")) continue;
      const file = `${root}/${f}`;
      const text = readFileSync(file, "utf8");
      if (!text.includes("st-footer-link")) continue;
      const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
      const walk = (node: ts.Node, parent: ts.JsxElement | null) => {
        const tag = nameOf(node);
        if (tag && LINKS.has(tag) && classOf(node).includes("st-footer-link")) {
          out.push({
            where: `${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`,
            parent: parent ? nameOf(parent) ?? "?" : "none",
            className: classOf(node),
            words: parent ? wordsOf(parent) : [],
          });
        }
        ts.forEachChild(node, (child) => walk(child, ts.isJsxElement(node) ? node : parent));
      };
      walk(source, null);
    }
  }
  return out;
}

/** A height of its own: min-h-11 (2.75rem), min-h-[44px], or py-3 with text-sm (24 + 20 px). */
const ownHeight = (className: string) => /(^|[\s"`])min-h-(11|\[44px\]|\[2\.75rem\])(?=[\s"`]|$)/.test(className) || (/\bpy-3\b/.test(className) && /\btext-sm\b/.test(className));

async function main(): Promise<void> {
  const found = hits();
  part("Every link styled as a store's way back is found");
  is("there are such links to check", found.length > 40, true);

  part("1. A <div> or <nav> the 44 px rule reaches holds no words beside its link");
  const inRule = found.filter((h) => h.parent === "div" || h.parent === "nav");
  is("links the rule reaches", inRule.length > 30, true);
  is("none has words beside it in the same parent", inRule.filter((h) => h.words.length).map((h) => `${h.where} ${JSON.stringify(h.words)}`), []);

  part("2. A stand-alone link the rule does not reach has a 44 px box of its own, or is exempt");
  // In a <p> or <span> that has words, a link sits in a sentence (exempt); alone in one, it stands alone. A quote's
  // caption is not a way back (exempt by the rule's design).
  // The store's front page has a rule of its own for all of them ([data-store-layout] in app/globals.css).
  const outside = found.filter((h) => !h.where.startsWith("app/[handle]/page.tsx") && !["div", "nav", "figcaption"].includes(h.parent) && !(["p", "span"].includes(h.parent) && h.words.length));
  is("each carries its own height", outside.filter((h) => !ownHeight(h.className)).map((h) => `${h.where} parent=${h.parent}`), []);
  is("the embed form's way back is one of them", outside.some((h) => h.where.startsWith("app/embed/[handle]/join/page.tsx")), true);
  is("and the community page's way back to the store", outside.some((h) => h.where.startsWith("app/[handle]/community/about/page.tsx")), true);

  done();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
