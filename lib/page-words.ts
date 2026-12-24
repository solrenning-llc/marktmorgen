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
/** The character references mail programs write; a number is read as the character it is. Any other is left as it was written. */
const NAMED: Record<string, string> = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ", hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’",
  ldquo: "“", rdquo: "”", laquo: "«", raquo: "»", bull: "•", middot: "·", copy: "©", reg: "®", trade: "™", euro: "€", pound: "£", zwnj: "", zwj: "", shy: "",
};

function decoded(text: string): string {
  return text.replace(/&(?:#(\d{1,7})|#x([0-9a-f]{1,6})|([a-z]{2,8}));/gi, (whole, decimal?: string, hex?: string, name?: string) => {
    if (name) return NAMED[name.toLowerCase()] ?? whole;
    const code = decimal ? Number(decimal) : parseInt(hex ?? "", 16);
    // Not a character (or half of one, or a control): left out.
    return code < 32 || (code >= 127 && code < 160) || (code >= 0xd800 && code < 0xe000) || code > 0x10ffff ? " " : String.fromCodePoint(code);
  });
}

/** The value of one attribute of a tag, or "". */
function attribute(tag: string, name: "href" | "alt"): string {
  const found = (name === "href" ? /\shref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i : /\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i).exec(tag);
  return decoded(found?.[1] ?? found?.[2] ?? found?.[3] ?? "").replace(/\s+/g, " ").trim();
}

/** Where a link leads, written as a browser would open it, with no name before the site's (https://bank.example@other.example); "" when nowhere. */
function destination(tag: string): string {
  const to = attribute(tag, "href");
  if (/^(?:mailto|tel):/i.test(to)) return to.replace(/[^\x21-\x7e]/g, "");
  if (!/^https?:\/\//i.test(to)) return "";
  try {
    const url = new URL(to);
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return "";
  }
}

export function pageWords(html: string): string {
  // The same length as `html`: toLowerCase makes some letters longer, and every place in it is a place in the other.
  const lower = html.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
  let out = "";
  let link: { to: string; from: number } | null = null;
  const endLink = () => {
    if (!link) return;
    const label = out.slice(link.from).trim();
    // Said once when the label is the address itself.
    if (![link.to, link.to.replace(/\/$/, ""), link.to.replace(/^(?:mailto|tel):/i, "")].includes(label)) out += ` (${link.to}) `;
    link = null;
  };
  let at = 0;
  while (at < html.length) {
    const open = html.indexOf("<", at);
    out += decoded(html.slice(at, open < 0 ? html.length : open).replace(/\s+/g, " "));
    if (open < 0) break;
    if (html.startsWith("<!--", open)) {
      const end = html.indexOf("-->", open + 4);
      if (end < 0) break;
      at = end + 3;
      continue;
    }
    if (!/[a-z/!?]/i.test(html[open + 1] ?? "")) {
      out += "<";
      at = open + 1;
      continue;
    }
    const close = html.indexOf(">", open);
    // A tag cut in half: nothing after it is words.
    if (close < 0) break;
    at = close + 1;
    const tag = html.slice(open, at);
    const [, ending, name] = /^<(\/?)([a-z][a-z0-9]*)/.exec(lower.slice(open, Math.min(at, open + 16))) ?? [];
    if (!name) continue;
    if (SILENT.has(name) && !ending) {
      const end = lower.indexOf(`</${name}`, at);
      if (end < 0) break;
      at = end;
    } else if (name === "a") {
      endLink();
      const to = ending ? "" : destination(tag);
      if (to) link = { to, from: out.length };
    } else if (name === "img") {
      const alt = attribute(tag, "alt");
      if (alt) out += ` [${alt}] `;
    } else if (LINES.has(name)) {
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
