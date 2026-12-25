/**
 * The words of an email somebody else wrote as a page, for a message this site sends on (lib/inbound-mail.ts). None of
 * their page goes on: no link dressed as something else, picture fetched from their server, form or style. A link keeps
 * its label with the address it really leads to written after it; a picture is its own description.
 *
 * One pass, each character read a fixed number of times, whatever is sent: a page of a million "<" costs what a letter does.
 */

/** What is inside these is not words. */
const SILENT = new Set(["script", "style", "title", "template"]);
const LINES = new Set([
  "address", "article", "aside", "blockquote", "br", "caption", "center", "dd", "details", "dialog", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "hr", "legend", "li", "main", "menu", "nav", "ol", "p", "pre", "search", "section", "summary", "table", "textarea", "tr", "ul",
]);
/** What stands beside its neighbor with a space between. */
const SPACED = new Set(["button", "option", "select", "td", "th"]);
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
  // The signs of a keyboard, which can be what an address is made of.
  Tab: "\t", NewLine: "\n", excl: "!", num: "#", dollar: "$", percnt: "%", lpar: "(", rpar: ")", ast: "*", midast: "*", plus: "+", comma: ",", period: ".", sol: "/", colon: ":", semi: ";",
  equals: "=", quest: "?", commat: "@", lsqb: "[", lbrack: "[", bsol: "\\", rsqb: "]", rbrack: "]", Hat: "^", lowbar: "_", UnderBar: "_", grave: "`", DiacriticalGrave: "`",
  lcub: "{", lbrace: "{", verbar: "|", vert: "|", VerticalLine: "|", rcub: "}", rbrace: "}",
};
/** Marks that turn the direction of what follows, and are not seen: an address could be made to read backward. */
const TURNS = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Those a browser reads without the ";" too, "&copy 2026" as "© 2026". */
const BARE = new Set([...LATIN, "amp", "lt", "gt", "quot", "AMP", "LT", "GT", "QUOT", "COPY", "REG"]);
const bareStart = (name: string) => {
  for (let size = Math.min(name.length, 6); size > 1; size -= 1) if (BARE.has(name.slice(0, size))) return name.slice(0, size);
  return "";
};

/** The character of a number. Not one (half of one, a control, past the last): a space. 128 to 159 are read as browsers do, as old Windows wrote them. */
function numbered(code: number): string {
  if (code === 9 || code === 10 || code === 13) return String.fromCodePoint(code);
  if (code >= 128 && code < 160) {
    const old = new TextDecoder("windows-1252").decode(Uint8Array.of(code));
    return old >= "\u00a0" ? old : " ";
  }
  return code < 32 || code === 127 || (code >= 0xd800 && code < 0xe000) || code > 0x10ffff ? " " : String.fromCodePoint(code);
}

/**
 * The character references of words, or of an `address`, as a browser reads them: a number of any length, and some names,
 * need no ";". In an address a name counts as it is written, and one with no ";" before "=", a letter or a digit is
 * part of the address ("?a=1&copy=2"). In words, a name in the wrong capitals is read too ("&NBSP;").
 */
function decoded(text: string, address = false): string {
  return text.replace(/&(?:#(\d+);?|#x([0-9a-f]+);?|([a-z][a-z0-9]*)(;?))/gi, (whole: string, decimal: string | undefined, hex: string | undefined, name: string | undefined, semi: string, at: number) => {
    if (name === undefined) return numbered(decimal === undefined ? parseInt(hex ?? "", 16) : Number(decimal));
    if (semi && Object.hasOwn(NAMED, name)) return NAMED[name];
    const bare = bareStart(name);
    if (bare && !(address && (bare !== name || (!semi && text[at + whole.length] === "=")))) return (NAMED[bare] ?? NAMED[bare.toLowerCase()]) + whole.slice(1 + bare.length + (bare === name ? semi.length : 0));
    const small = name.toLowerCase();
    return semi && !address && Object.hasOwn(NAMED, small) ? NAMED[small] : whole;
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

/** Said in place of an address written with something only a browser reads. */
const UNREAD = "address could not be read";

/** Where a link leads, written as a browser would open it, with no name before the site's (https://bank.example@other.example); "" when nowhere. */
function destination(href: string): string {
  // A browser drops the line breaks and tabs inside an address, and what is not seen around it (URL, those after it).
  const to = decoded(href, true).replace(/[\t\r\n]/g, "").replace(/^[\0-\x20]+/, "");
  if (/^(?:mailto|tel):/i.test(to)) return to.replace(/[^\x21-\x7e]/g, "");
  // A reference left before the path, one of the many names not known here, could be the "/", ":" or "@" that decides
  // which site it is.
  const unread = /^[^/?#]*&/.test(to) ? UNREAD : "";
  try {
    // "//site" and "\\site" are a site too, by the page's own scheme.
    const url = new URL(/^[\\/]{2}/.test(to) ? `https:${to}` : to);
    if (url.protocol !== "https:" && url.protocol !== "http:") return unread;
    if (/[&;]/.test(url.host)) return UNREAD;
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return unread;
  }
}

/** Where the comment that opens at `open` ends, or -1: "<!-->" ends as it opens, and "--!>" ends one that has begun. */
function commentEnd(html: string, open: number): number {
  const over = /--!?>/g;
  over.lastIndex = open + 2;
  for (let found = over.exec(html); found; found = over.exec(html)) if (found[0] === "-->" || found.index >= open + 4) return over.lastIndex;
  return -1;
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
      const end = commentEnd(html, open);
      if (end < 0) break;
      at = end;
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
    } else if (SPACED.has(name)) {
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
