/**
 * What a studio page says happened to money or to a payment account, believed only when one of our own routes said it
 * a moment ago (#4399). Those routes send the creator back with the outcome in the address (`?done=refunded`,
 * `?billing=on`), and an address can be typed or sent by anybody: read alone, it told a creator that a refund or a
 * payment change had happened when nothing had.
 *
 * So the redirect signs the outcome (lib/studio-route.ts away): the store it names, the outcomes and the second until
 * which they may be shown, under a key only this deployment has. A page shows the outcome only with that signature, for
 * the same store, before that time. The signature is made only by a route that just acted on that store for somebody
 * allowed to, so what it says is true for whoever opens it. Without it the page shows no outcome and goes on reading
 * the store's real state. Nothing is stored for it.
 *
 * A site not set up yet has no key to sign with, and neither its Stripe nor its PayPal is set up. There, the address alone may say
 * only that: something is not switched on, or there is no store yet. Neither says that anything happened.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { deriveKey } from "@/lib/secret-box";

/** The parameters that say what happened to money or to an account that takes it. */
export const SAID = ["assistant", "billing", "done", "paypal", "stripe", "withdraw"] as const;
export type Said = Partial<Record<(typeof SAID)[number], string>>;
/** How long an outcome may be shown after it happened, in seconds: a reload still says it, an old address does not. */
export const SAID_SECONDS = 600;
/** The parameter the signature travels in: when it ends, in seconds, and the signature. */
export const SAID_PARAM = "said";

/**
 * The site's own key for this. Where PayPal is set up before the site's secrets are, one made from PayPal's own secret:
 * so with no key at all, neither Stripe nor PayPal is set up (lib/paypal-sales.ts partner).
 */
function signingKey(): Buffer | null {
  const paypal = process.env.PAYPAL_PARTNER_SECRET?.trim();
  return deriveKey("said-here") ?? (paypal ? createHmac("sha256", paypal).update("said-here").digest() : null);
}

type Query = { [key: string]: string | string[] | undefined };

const signed = (key: Buffer, store: string, said: Said, until: number) =>
  createHmac("sha256", key).update(JSON.stringify([store, until, ...SAID.map((name) => said[name] ?? null)])).digest("hex").slice(0, 40);

/** The studio address a route sends the creator to, with its outcome signed; any other address as it is. */
export function withSaid(path: string, now = Date.now()): string {
  if (!/^\/studio(?:[/?#]|$)/.test(path)) return path;
  const [before, ...rest] = path.split("#");
  const query = new URLSearchParams(before.split("?").slice(1).join("?"));
  const said: Said = {};
  for (const name of SAID) {
    const value = query.get(name);
    if (value !== null) said[name] = value;
  }
  const key = signingKey();
  if (!key || !Object.keys(said).length) return path;
  const until = Math.floor(now / 1000) + SAID_SECONDS;
  const hash = rest.length ? `#${rest.join("#")}` : "";
  return `${before}&${SAID_PARAM}=${until}.${signed(key, query.get("store") ?? "", said, until)}${hash}`;
}

/**
 * The outcomes this address may say on a page drawn for `store` (its id, "" when it has none): all of them when they
 * are signed for that store and not too old, and none otherwise. With no key to sign with, only that something is not
 * switched on, or that there is no store yet on a page that has none.
 */
export function saidHere(query: Query, store: string, now = Date.now()): Said {
  const key = signingKey();
  const said: Said = {};
  for (const name of SAID) {
    const value = query[name];
    if (typeof value === "string" && (key || value === "unavailable" || (name === "stripe" && value === "nostore" && !store))) said[name] = value;
  }
  if (!key) return said;
  const proof = typeof query[SAID_PARAM] === "string" ? /^(\d{9,11})\.([0-9a-f]{40})$/.exec(query[SAID_PARAM]) : null;
  const until = Number(proof?.[1]);
  if (!proof || until < Math.floor(now / 1000)) return {};
  return timingSafeEqual(Buffer.from(signed(key, store, said, until)), Buffer.from(proof[2])) ? said : {};
}
