/**
 * On the help center, the pricing page and the checkout script's page, two links with the same name go to the same
 * place (WCAG 2.2 AAA 2.4.9, Link Purpose (Link Only); #4652). The help center had one "Copy a link to this answer"
 * and one "This answer on its own page" for each answer, all named alike, so in a screen reader's list of links
 * nothing told them apart. Each now has its question in its name.
 *
 * The real pages, drawn as the server draws them, and each link's name read as a browser computes it from
 * aria-labelledby, aria-label or its own words. Not a test with a real screen reader.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import CheckoutScriptPage from "@/app/developers/checkout-script/page";
import HelpPage from "@/app/help/page";
import PricingPage from "@/app/pricing/page";
import { HELP_SECTIONS } from "@/lib/help-content";
import { done, is, part } from "./check";

/** The text between the tags: every piece after a "<" starts with a tag's own end. */
const words = (html: string) =>
  `>${html}`.split("<").map((piece) => piece.slice(piece.indexOf(">") + 1)).join(" ").replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const attribute = (tag: string, name: string) => new RegExp(`\\s${name}="([^"]*)"`).exec(tag)?.[1] ?? null;
/** The words of the element with this id, or null when there is not exactly one. */
function named(html: string, id: string): string | null {
  const open = [...html.matchAll(/<([a-z][a-z0-9]*)\b[^<>]*>/g)].filter((m) => attribute(m[0], "id") === id);
  if (open.length !== 1) return null;
  const from = open[0].index + open[0][0].length;
  return words(html.slice(from, html.indexOf(`</${open[0][1]}>`, from)));
}
function links(html: string): { name: string; href: string }[] {
  return [...html.matchAll(/<a\b[^<>]*>[\s\S]*?<\/a>/g)].map(([all]) => {
    const tag = all.slice(0, all.indexOf(">") + 1);
    const by = attribute(tag, "aria-labelledby");
    const name = by ? by.split(" ").map((id) => named(html, id) ?? `(no single element ${id})`).join(" ") : (attribute(tag, "aria-label") ?? words(all));
    return { name, href: attribute(tag, "href") ?? "" };
  });
}
/** Names that lead to more than one place. */
function shared(html: string): string[] {
  const to = new Map<string, Set<string>>();
  for (const { name, href } of links(html)) to.set(name.toLowerCase(), (to.get(name.toLowerCase()) ?? new Set()).add(href));
  return [...to].filter(([, targets]) => targets.size > 1).map(([name, targets]) => `${name}: ${[...targets].slice(0, 3).join(", ")}`);
}

async function main(): Promise<void> {
  part("The help center");
  const help = renderToStaticMarkup(createElement(HelpPage));
  const answers = HELP_SECTIONS.flatMap((section) => section.items.map((item) => item.q));
  const names = new Set(links(help).map((link) => link.name));
  is("no two links of one name go to different places", shared(help), []);
  is("each answer's copy link has its visible words, then its question", answers.filter((q) => !names.has(`Copy a link to this answer ${q}`)), []);
  is("and so has the link to its own page", answers.filter((q) => !names.has(`This answer on its own page ${q}`)), []);
  is("control: there are answers", answers.length > 100, true);

  part("The pricing page and the checkout script's page");
  is("pricing: none", shared(renderToStaticMarkup(createElement(PricingPage))), []);
  is("checkout script: none", shared(renderToStaticMarkup(await CheckoutScriptPage())), []);

  part("Control: the check itself");
  is("two targets under one name are found", shared('<a href="/a">Same</a><a href="/b"><span>Same</span></a>'), ["same: /a, /b"]);
  is("and told apart by what they name", shared('<b id="x">One</b><b id="y">Two</b><a href="/a" aria-labelledby="x">Same</a><a href="/b" aria-labelledby="y">Same</a>'), []);
  done();
}

main().catch((error) => {
  console.log(error);
  process.exit(1);
});
