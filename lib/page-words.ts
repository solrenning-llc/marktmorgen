/**
 * The words of an email somebody else wrote as a page, for a message this site sends on (lib/inbound-mail.ts). None of
 * their page goes on: no link dressed as something else, picture fetched from their server, form or style. A link keeps
 * its label with the address it really leads to written after it; a picture is its own description.
 *
 * One pass, each character read a fixed number of times, whatever is sent: a page of a million "<" costs what a letter does.
 */

/** What is inside these is not words. */
const SILENT = new Set(["script", "style", "title", "template"]);
const LINES = new Set(["address", "article", "blockquote", "br", "dd", "div", "dl", "dt", "footer", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "li", "main", "ol", "p", "pre", "section", "table", "tr", "ul"]);
/** The names of the characters 160 to 255, in their order. */
const LATIN = (
  "nbsp iexcl cent pound curren yen brvbar sect uml copy ordf laquo not shy reg macr " +
  "deg plusmn sup2 sup3 acute micro para middot cedil sup1 ordm raquo frac14 frac12 frac34 iquest " +
  "Agrave Aacute Acirc Atilde Auml Aring AElig Ccedil Egrave Eacute Ecirc Euml Igrave Iacute Icirc Iuml " +
  "ETH Ntilde Ograve Oacute Ocirc Otilde Ouml times Oslash Ugrave Uacute Ucirc Uuml Yacute THORN szlig " +
  "agrave aacute acirc atilde auml aring aelig ccedil egrave eacute ecirc euml igrave iacute icirc iuml " +
  "eth ntilde ograve oacute ocirc otilde ouml divide oslash ugrave uacute ucirc uuml yacute thorn yuml"
).split(" ");
/** The character references mail programs write; a number is read as the character it is. Any other is left as it was written. */
const NAMED: Record<string, string> = {
  ...Object.fromEntries(LATIN.map((name, i) => [name, String.fromCodePoint(160 + i)])),
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", sbquo: "‚", ldquo: "“", rdquo: "”", bdquo: "„",
  lsaquo: "‹", rsaquo: "›", bull: "•", trade: "™", euro: "€", larr: "←", rarr: "→", minus: "−", OElig: "Œ", oelig: "œ", Scaron: "Š", scaron: "š", Yuml: "Ÿ",
  ensp: " ", emsp: " ", thinsp: " ", zwnj: "", zwj: "", shy: "",
};
/** Marks that turn the direction of what follows, and are not seen: an address could be made to read backward. */
const TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

function decoded(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z][a-z0-9]{1,7}));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return Object.hasOwn(NAMED, name) ? NAMED[name] : NAMED[name.toLowerCase()] ?? whole;
    const code = decimal ? Number(decimal) : parseInt(hex ?? "", 16);
    if (code === 9 || code === 10 || code === 13) return String.fromCodePoint(code);
    // Not a character (or half of one, or a control): left out.
    return code < 32 || (code >= 127 && code < 160) || (code >= 0xd800 && code < 0xe000) || code > 0x10ffff ? " " : String.fromCodePoint(code);
  });
}
/** Words as they are shown. */
const shown = (text: string) => decoded(text).replace(TURNS, "");

type Tag = { name: string; ending: boolean; end: number; href: string; alt: string };

/**
 * The tag that opens at `open`, read as a browser reads it: a ">" inside a quoted value does not end it, words inside
 * a value are no attribute, and of two attributes with one name the first counts. Null for one cut in half.
 */
function tagAt(html: string, open: number): Tag | null {
  const ending = html[open + 1] === "/";
  const until = (stop: RegExp, from: number) => {
    stop.lastIndex = from;
    return stop.exec(html)?.index ?? html.length;
  };
  const start = open + (ending ? 2 : 1);
  let at = until(/[\s/>]/g, start);
  const tag: Tag = { name: html.slice(start, at).toLowerCase(), ending, end: 0, href: "", alt: "" };
  const seen = new Set<string>();
  for (;;) {
    at = until(/[^\s/]/g, at);
    if (at >= html.length) return null;
    if (html[at] === ">") return { ...tag, end: at + 1 };
    const from = at;
    at = until(/[\s/>=]/g, at + 1);
    const name = html.slice(from, at).toLowerCase();
    const next = until(/\S/g, at);
    let value = "";
    if (html[next] === "=") {
      at = until(/\S/g, next + 1);
      const quote = html[at];
      if (quote === '"' || quote === "'") {
        const close = html.indexOf(quote, at + 1);
        if (close < 0) return null;
        value = html.slice(at + 1, close);
        at = close + 1;
      } else {
        const first = at;
        at = until(/[\s>]/g, at);
        value = html.slice(first, at);
      }
    }
    if ((name === "href" || name === "alt") && !seen.has(name)) {
      seen.add(name);
      tag[name] = value;
    }
  }
}

/** Where a link leads, written as a browser would open it, with no name before the site's (https://bank.example@other.example); "" when nowhere. */
function destination(href: string): string {
  // A browser drops the line breaks and tabs inside an address, and what is not seen around it.
  const to = decoded(href).replace(/[\t\r\n]/g, "").replace(/^[\0-\x20]+|[\0-\x20]+$/g, "");
  if (/^(?:mailto|tel):/i.test(to)) return to.replace(/[^\x21-\x7e]/g, "");
  try {
    // "//site" and "\\site" are a site too, by the page's own scheme.
    const url = new URL(/^[\\/]{2}/.test(to) ? `https:${to}` : to);
    if (url.protocol !== "https:" && url.protocol !== "http:") return "";
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return "";
  }
}

export function pageWords(html: string): string {
  let out = "";
  let link: { to: string; from: number } | null = null;
  const endLink = () => {
    if (!link) return;
    const label = out.slice(link.from).trim();
    // Said once when the label is the address itself.
    if (![link.to, link.to.replace(/\/$/, ""), link.to.replace(/^(?:mailto|tel):/i, "")].includes(label)) out += ` (${link.to}) `;
    link = null;
  };
  /** How many <pre> are open: inside one the lines are the writer's own. */
  let kept = 0;
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    const piece = html.slice(at, open < 0 ? html.length : open);
    out += kept ? shown(piece).replace(/\r\n?/g, "\n") : shown(piece.replace(/\s+/g, " ")).replace(/[\t\r\n]/g, " ");
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      // "<!-->" is one that ends as it opens.
      const end = html.indexOf("-->", open + 2);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    if (!/[a-z/!?]/i.test(html[open + 1] ?? "")) {
      out += "<";
      at = open + 1;
      continue;
    }
    // A "<!doctype>", "<?xml>" or "</ >" says nothing, up to its first ">".
    if (!/^<\/?[a-z]/i.test(html.slice(open, open + 3))) {
      const close = html.indexOf(">", open);
      if (close < 0) break;
      at = close + 1;
      continue;
    }
    const tag = tagAt(html, open);
    // A tag cut in half: nothing after it is words.
    if (!tag) break;
    at = tag.end;
    const { name, ending } = tag;
    if (SILENT.has(name) && !ending) {
      const over = new RegExp(`</${name}(?=[\\s/>])`, "gi");
      over.lastIndex = at;
      const end = over.exec(html)?.index ?? -1;
      if (end < 0) break;
      at = end;
    } else if (name === "a") {
      endLink();
      const to = ending ? "" : destination(tag.href);
      if (to) link = { to, from: out.length };
    } else if (name === "img") {
      const alt = shown(tag.alt).replace(/\s+/g, " ").trim();
      if (alt) out += ` [${alt}] `;
    } else if (LINES.has(name)) {
      if (name === "pre") kept = Math.max(0, kept + (ending ? -1 : 1));
      out += name === "li" && !ending ? "\n- " : "\n";
    } else if (name === "td" || name === "th") {
      out += " ";
    }
  }
  endLink();
  return out
    .split("\n")
    .map((line) => line.replace(/[ \t\u00a0]+/g, " ").trim())
    .filter((line) => line !== "-")
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
