/**
 * An affiliate's own page across every store (added 13 October 2026): one
 * place, at marktmorgen.com/affiliate, for somebody who promotes several
 * creators here.
 *
 * Each store already has its affiliates' page (app/[handle]/affiliates):
 * their link, their numbers, what the creator paid them. An affiliate of
 * five creators had five pages and five emails to sign in from. What keeps
 * an affiliate on a platform rather than with one seller is that their work
 * lives in one place: the programs they are in, side by side, and the
 * directory of programs they could join (app/affiliate-programs) one click
 * away. So this keeps, for an address, which stores it is an affiliate of,
 * and nothing else: the status, the link and the numbers are each store's
 * own, read from the store when the page is opened, and each store's page
 * is opened from here with a sign-in made for that address on the spot.
 *
 * What is kept is the least that can do it, the same as a buyer's library
 * (lib/buyer-library.ts): for an address, read only as a one-way hash of it,
 * the ids of the stores it joined. Written whenever a store writes the
 * affiliate down (lib/affiliates.ts, writeAffiliate) and whenever they sign
 * in to a store's page, so somebody who joined before this existed is found
 * the next time they open any one of them.
 *
 * Signing in is the library's: the address is typed, and a link that opens
 * the page for a day is emailed to it. Nothing is sent to an address that is
 * nobody's affiliate, and the answer on the page is the same either way, so
 * the form cannot be used to learn who promotes whom.
 *
 *   nl:affhub:<quarter>:<hash of the address>   the stores it was noted an affiliate of in that quarter (a set of ids)
 *   nl:affhub:link:<hash of a token>            the address a link was sent to, for a day
 *
 * Since 18 October 2026 by the quarter, as a buyer's library is
 * (lib/joined-stores.ts): a store is on the page for at least three years
 * after it last noted the address, and a store that has closed is never
 * shown and runs out of it by itself. Until then one set held them all,
 * kept three years after the last, and is still read until it ends.
 */
import { afterAnswer } from "@/lib/after-answer";
import { type Store, storeForIdRef, storeIdCommand } from "@/lib/store";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { EMAIL_PATTERN, MAX_EMAIL_LENGTH, normaliseEmail } from "@/lib/auth";
import { isRedisConfigured, redisPipeline } from "@/lib/redis";
import { repliesFor, UnknownReplyError } from "@/lib/redis-reply";
import { essentialLimitState } from "@/lib/request-guard";
import { NIMBUS_FROM, isSenderConfigured, sendEmail } from "@/lib/email";
import { personKeys, personWrite } from "@/lib/joined-stores";

export const HUB_LINK_SECONDS = 24 * 60 * 60;
export const HUB_TOKEN = /^[0-9a-f]{64}$/;
/** The most stores one page lists. */
export const MAX_HUB_STORES = 100;
const STORE_ID = /^[0-9a-f]{32}$/;
/**
 * The most store records one ask for a link reads, to find one still open. An ask that finds none takes no store's
 * email, so nothing pays for it: with the MGET of the ids that is three commands, what it spent when it read the first
 * store alone and had already written the link. One that finds a store is inside the commands priced with its email.
 */
export const MAX_HUB_READS = 2;

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const HUB = "nl:affhub:";
const HUB_SALT = "nimbus-affhub";
const linkKey = (token: string) => `nl:affhub:link:${sha(`nimbus-affhub-link:${token}`).slice(0, 40)}`;

/** Notes that this address is an affiliate of the store with this id. Never throws. */
export async function rememberAffiliate(sid: string, email: string): Promise<void> {
  if (!STORE_ID.test(sid) || typeof email !== "string" || !EMAIL_PATTERN.test(normaliseEmail(email)) || !isRedisConfigured()) return;
  try {
    await redisPipeline(personWrite(HUB, HUB_SALT, email, sid));
  } catch (error) {
    console.error("noting an affiliate for their page failed", error);
  }
}

/** The ids of the stores an address is an affiliate of. */
export async function storesPromoted(email: string): Promise<string[]> {
  if (!isRedisConfigured()) return [];
  const [ids] = await redisPipeline([["SUNION", ...personKeys(HUB, HUB_SALT, email)]]);
  return Array.isArray(ids) ? [...new Set(ids.filter((id): id is string => typeof id === "string" && STORE_ID.test(id)))].slice(0, MAX_HUB_STORES) : [];
}

export type HubRequest = "sent" | "email" | "limited" | "error";

/**
 * Emails a link that opens the page. "sent" whether or not the address is
 * anybody's affiliate; nothing is sent to one that is not. Which stores it is
 * in, its link and its email come only after the answer (lib/after-answer.ts),
 * so neither the answer nor its time tells who promotes whom (#5949): the page
 * promises no email, and says what to do when none comes.
 */
export async function requestHubLink(input: { email: string; ip: string; origin: string }): Promise<HubRequest> {
  const raw = input.email.trim();
  if (!raw || raw.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(raw)) return "email";
  if (!isRedisConfigured() || !isSenderConfigured()) return "error";
  const email = normaliseEmail(raw);
  const byIp = await essentialLimitState("affhub-ip", input.ip, 10, 3_600);
  if (byIp !== "within") return byIp === "exceeded" ? "limited" : "error";
  const byAddress = await essentialLimitState("affhub-address", sha(email), 5, 3_600);
  if (byAddress !== "within") return byAddress === "exceeded" ? "limited" : "error";
  afterAnswer("sending an affiliate's page link", () => emailHubLink(email, input.origin));
  return "sent";
}

/** Emails an address the link to its page, when it is an affiliate of a store still open; throws what failed, for the log. */
async function emailHubLink(email: string, origin: string): Promise<void> {
  const stores = await storesPromoted(email);
  if (!stores.length) return;
  // One of the access emails of a store in the list still open (lib/store-allowance-rules.ts). A store that
  // closed leaves nothing under its id, so one command, however many stores there are, tells which to read.
  const refs = repliesFor(await redisPipeline([["MGET", ...stores.map((sid) => storeIdCommand(sid)[1])]]), 1)?.[0];
  if (!Array.isArray(refs) || refs.length !== stores.length) throw new UnknownReplyError("the stores behind an affiliate's ids");
  const there = stores.map((sid, i) => ({ sid, ref: refs[i] as unknown })).filter(({ ref }) => ref !== null);
  if (!there.length) {
    // MGET answers null for a key of another kind too, which is not a store that closed: said in the log.
    const kept = repliesFor(await redisPipeline([["EXISTS", ...stores.map((sid) => storeIdCommand(sid)[1])]]), 1)?.[0];
    if (kept !== 0) throw new UnknownReplyError("the stores behind an affiliate's ids");
    return;
  }
  // From anywhere in the list, so an id left with no store behind it never keeps the ones after it from being reached:
  // asking again looks elsewhere.
  const from = randomInt(there.length);
  let charged: Store | null = null;
  for (const { sid, ref } of [...there.slice(from), ...there.slice(0, from)].slice(0, MAX_HUB_READS)) if ((charged = await storeForIdRef(sid, ref).catch(() => null))) break;
  if (!charged) throw new Error("none of its stores could be read");
  const token = randomBytes(32).toString("hex");
  // The grant is the link: only a SET answered exactly "OK" is one (CX-123 rule 24), as in lib/buyer-library.ts. Any
  // other reply sends nothing and takes no store email.
  const written = repliesFor(await redisPipeline([["SET", linkKey(token), email, "EX", HUB_LINK_SECONDS]]), 1);
  if (!written || written[0] !== "OK") throw new UnknownReplyError("an affiliate link's grant");
  const link = `${origin}/affiliate?token=${token}`;
  const sent = await sendEmail({ meter: { by: "store", store: charged, kind: "transactional" },
    from: NIMBUS_FROM,
    to: email,
    subject: "Your affiliate programs on Marktmorgen",
    text: [
      "Here are the affiliate programs you are in on Marktmorgen, in one place:",
      "",
      link,
      "",
      "The link works for 24 hours. After that, ask for a new one at marktmorgen.com/affiliate.",
      "",
      "If you did not ask for this, you can ignore it: nobody can open the page without this email.",
    ].join("\n"),
  });
  if (!sent) throw new Error("the email was not sent");
}

/** The address a live link was sent to, or null. */
export async function hubOwner(token: string): Promise<string | null> {
  if (!HUB_TOKEN.test(token) || !isRedisConfigured()) return null;
  const [email] = await redisPipeline([["GET", linkKey(token)]]);
  return typeof email === "string" && email ? email : null;
}
