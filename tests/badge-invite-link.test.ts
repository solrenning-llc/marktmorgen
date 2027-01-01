/**
 * The "Made with Marktmorgen" link at the foot of a store page carries the
 * creator's invite code (14 [D11], the owner's complement of 8 November
 * 2026), and only under its locks:
 *
 *   1. while the invite programme is paused, or sales are closed, the link
 *      is the plain one, Marktmorgen's home page, and no code is read for it;
 *   2. with both open and a valid code, the link is the invite page with
 *      that code and nothing else (no email, name or internal id);
 *   3. a code that is not a valid one is never put in it;
 *   4. opening the store writes nothing in the visitor's browser for it: the
 *      invite cookie is born only on the invite page (app/invite/[code]/accept);
 *   5. the link is never prefetched, so a visit sends no extra request;
 *   6. a store whose plan lets it take the badge off, and that did, shows
 *      nothing at all.
 *
 * The code is read without ever being made (existingInviteCode): a store page
 * must not write. Synthetic stores only, against the in-memory Redis.
 */
import { SITE_URL } from "@/lib/site-url";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StoreResting } from "@/components/store-resting";
import { claimHandle, storeForEmail } from "@/lib/store";
import { BADGE_HOME, INVITE_BADGE_LINK_ON, badgeHref, badgeInviteCode } from "@/lib/badge-link";
import { existingInviteCode, inviteCode, myCodeKey } from "@/lib/creator-invites";
import { INVITE_PROGRAM_OPEN } from "@/lib/creator-invite-rules";
import { PLANS_ON_SALE } from "@/lib/opening";
import { COMMANDS } from "./traffic-cost";
import { store as redis } from "./redis-stub";
import { done, is, part } from "./check";

const SID = "0123456789abcdef0123456789abcdef";
const OTHER = "fedcba9876543210fedcba9876543210";

/** Every command sent to the database, counted as the pipeline is called. */
let sent = 0;
const pipeline = redis.pipeline.bind(redis);
redis.pipeline = (commands: (string | number)[][]) => {
  sent += commands.length;
  return pipeline(commands);
};

async function main(): Promise<void> {
  redis.clear();

  part("1. Programme paused or sales closed: the plain link, and no code read for it");
  is("the switch is both locks together, and both are off today", INVITE_BADGE_LINK_ON, INVITE_PROGRAM_OPEN && PLANS_ON_SALE);
  is("off today", INVITE_BADGE_LINK_ON, false);
  is("off: the plain link even with a valid code", badgeHref("abcdefgh", false), BADGE_HOME);
  // Absolute, so a store on its own domain still sends the visitor to Marktmorgen and not back to itself (Codex X6's
  // LOW on #3429, #5285 row #3429): "/" on a creator's domain is that creator's own page.
  is("the plain link is Marktmorgen's home page, absolute", BADGE_HOME, `${SITE_URL}/`);
  // The browser journey of a new store looks for exactly this link, and may not run on a pull request: held here too.
  is("the browser journey looks for this same link", readFileSync("tests/e2e/accessibility-signup-actions.mjs", "utf8").includes(`a.st-footer-link[href="${BADGE_HOME}"]`), true);
  const code = await inviteCode(SID);
  is("a synthetic store has a code", typeof code === "string", true);
  const before = sent;
  is("off: no code is read for the link", await badgeInviteCode(SID, false), null);
  is("off: not one command sent", sent - before, 0);

  part("2. Both open and a valid code: the invite page with that code and nothing else");
  is("on: the invite page with the code, absolute on Marktmorgen", badgeHref("abcdefgh", true), `${SITE_URL}/invite/abcdefgh`);
  is("on: the store's own code, read back", await badgeInviteCode(SID, true), code);
  const href = badgeHref(code, true);
  // Read through URL, never a pattern built from SITE_URL by hand (CodeQL alert 262, Claude 3 ynux's LEVE on #5304).
  const url = new URL(href);
  is("only the code is in it: no query, no fragment", [url.origin === SITE_URL, /^\/invite\/[a-hj-km-np-z2-9]{8}$/.test(url.pathname), url.search, url.hash], [true, true, "", ""]);
  is("both links leave a creator's own domain for Marktmorgen's", [BADGE_HOME, href].every((link) => new URL(link).origin === SITE_URL), true);

  part("3. A code that is not a valid one is never put in it");
  for (const bad of ["", "ABCDEFGH", "abcdefg", "abcdefghi", "abcdefg1", "a@b.co12", "../admin", "abcdefgi", null]) {
    is(`on: ${JSON.stringify(bad)} gives the plain link`, badgeHref(bad as string | null, true), BADGE_HOME);
  }
  redis.run(["SET", myCodeKey(OTHER), "not-a-code"]);
  is("on: a stored value that is not a code is not used", await badgeInviteCode(OTHER, true), null);
  is("on: a store with no code yet gets none, and none is made", await existingInviteCode("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"), null);
  is("and nothing was written for it", redis.run(["GET", myCodeKey("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")]), null);
  is("a store id of another shape reads nothing", await existingInviteCode("not-a-sid"), null);

  const asked = redis.pipeline;
  redis.pipeline = async () => [5] as never;
  is("on: a number reply gives the plain link with no error", badgeHref(await badgeInviteCode(SID, true), true), BADGE_HOME);
  redis.pipeline = () => Promise.reject(new Error("database down"));
  is("on: a rejected pipeline gives the plain link with no error", badgeHref(await badgeInviteCode(SID, true), true), BADGE_HOME);
  redis.pipeline = asked;

  part("4. Opening the store writes nothing in the visitor's browser for it");
  const page = readFileSync("app/[handle]/page.tsx", "utf8");
  const badge = page.slice(page.indexOf("Our name at the foot of the page"), page.indexOf("<StoreTracking"));
  is("the badge's part of the page sets no cookie and stores nothing", /cookies\(\)|document\.cookie|localStorage|sessionStorage|\.set\(/.test(badge), false);
  is("the code is only read, never made, on the page", /\binviteCode\(/.test(page), false);
  is("the page reads the code through the locked helper", /badgeInviteCode\(store\.sid\)/.test(page), true);

  part("5. The link the page draws is the one above, and is never prefetched");
  is("the open page's badge takes its address from badgeHref, with the code read", [...page.matchAll(/\bbadgeLink = (.*)/g)].map((m) => m[1]), ["badgeHref(badgeRead ? await badgeRead : null);"]);
  is("the badge's link says prefetch={false}", /<Link href=\{badgeLink\} prefetch=\{false\}/.test(badge), true);
  is("and so does a resting store's", /<Link href=\{BADGE_HOME\} prefetch=\{false\}/.test(readFileSync("components/store-resting.tsx", "utf8")), true);

  part("6. A store that may take the badge off and did shows nothing");
  is("the badge is shown only when kept on or when the plan does not allow it off", /\{showBadge \? \(/.test(badge), true);
  is("and the code is read only when the badge is shown", /const showBadge = store\.look\.badge \|\| !canUse\(store, "branding"\);/.test(page) && /showBadge \? badgeInviteCode\(store\.sid\) : null/.test(page), true);

  part("7. A resting or switched-off store's page leaves for Marktmorgen too (Claude 6's LEVE on #5304)");
  // On a creator's own domain app/[handle]/page.tsx renders StoreResting for a resting or switched-off store: "/" there
  // is that creator's page, so the badge must be absolute on Marktmorgen. "/studio" is sent on there (proxy.ts).
  await claimHandle("resting-badge@example.com", "resting-badge-shop", "Resting Badge", "");
  const resting = (await storeForEmail("resting-badge@example.com"))!;
  for (const suspended of [false, true]) {
    const html = renderToStaticMarkup(createElement(StoreResting, { store: resting, suspended }));
    const hrefs = [...html.matchAll(/href="([^"]*)"/g)].map((m) => m[1].replace(/&amp;/g, "&"));
    const label = suspended ? "switched off" : "resting";
    is(`${label}: "Made with Marktmorgen" links to Marktmorgen's home page, absolute`, hrefs.includes(BADGE_HOME), true);
    is(`${label}: no bare "/" left on the page`, hrefs.filter((h) => h === "/"), []);
  }

  part("Cost: one command more on the front page only while the link is on");
  is("the front page's commands", COMMANDS.frontPage, 4 + (INVITE_BADGE_LINK_ON ? 1 : 0));

  done();
}

main();
