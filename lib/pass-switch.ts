/**
 * An emailed link gives the browser that opens it the pass of the address it was sent to (lib/learn.ts, mintPass). In a
 * browser that is already here as somebody else, that would change who they are at this store without a word: anyone
 * could send their own link to another person, who would then see the sender's purchases and post, write and type under
 * the sender's address (#4602). There the link asks first, and only a press on this site's own page changes it.
 *
 * A browser nobody is known in, or that is here as the same address, opens the link as before, with nothing to press.
 * The creator, signed in, stays the creator in their own store: taken to what the link opens, and given no pass, which
 * would make the browser the buyer's once they sign out. Asking spends none of the link's opens.
 */
import type { NextRequest } from "next/server";
import { passSwitchWords } from "@/lib/buyer-words/pass-switch";
import { normaliseEmail } from "@/lib/auth";
import { learnerFrom } from "@/lib/learn";
import type { Store } from "@/lib/store";
import { LANGUAGES, parseLanguage } from "@/lib/store-language";

const escape = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/**
 * What to answer instead of opening the link, or null when it may open. `email` is who the link was sent to, `to` the
 * address it opens. Throws when who the browser is here as cannot be read: that is not "nobody" (CX-123 rule 24).
 */
export async function askToSwitch(request: NextRequest, store: Store, email: string, to: string): Promise<Response | null> {
  // The button below. A press from another site never gets here (proxy.ts, guardApi).
  if (request.method === "POST") return null;
  const here = await learnerFrom(store, request.cookies, true);
  if (here?.owner) return new Response(null, { status: 303, headers: { Location: to, "Cache-Control": "no-store" } });
  if (!here || normaliseEmail(here.email) === normaliseEmail(email)) return null;
  const words = passSwitchWords(store.language);
  const html =
    `<!doctype html><html lang="${LANGUAGES[parseLanguage(store.language)].locale}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">` +
    `<meta name="robots" content="noindex"><title>${escape(words.title)}</title>` +
    `<style>:root{color-scheme:light dark}body{font:1.125rem/1.6 system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;background:#fff;color:#1d1b29;overflow-wrap:anywhere}` +
    `button,a{font:inherit;color:inherit;box-sizing:border-box;min-height:44px;padding:.5rem 1rem;border-radius:.6rem}button{background:#1d1b29;color:#fff;border:2px solid #1d1b29;cursor:pointer}` +
    `a{display:inline-block;margin-top:1rem;text-decoration:underline;text-underline-offset:.2em}button:focus-visible,a:focus-visible{outline:3px solid currentColor;outline-offset:3px}button:focus-visible{outline-color:#1d1b29}` +
    `@media (prefers-color-scheme:dark){body{background:#14121c;color:#f4f2fa}button{background:#f4f2fa;color:#14121c;border-color:#f4f2fa}button:focus-visible{outline-color:#f4f2fa}}</style></head>` +
    `<body><main><h1>${escape(words.title)}</h1><p>${escape(words.who(store.name, email, here.email))}</p><p>${escape(words.what(email))}</p>` +
    `<form method="post" action="${escape(request.nextUrl.pathname + request.nextUrl.search)}"><button>${escape(words.open(email))}</button></form>` +
    `<a href="/@${escape(store.handle)}">${escape(words.stay(here.email))}</a></main></body></html>`;
  // The link's token is in this page's own address: it is told to no other site. Not "no-referrer": a browser then
  // sends the button's press as "Origin: null", which is refused as another site's.
  return new Response(html, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Referrer-Policy": "same-origin" } });
}
